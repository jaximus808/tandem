/**
 * The pane's rendering: a PaneState (state.ts) into lines of text.
 *
 * Pure functions only. Nothing here touches the terminal, reads a file or looks
 * at the clock: "now" comes from the options (default: when the state was read).
 * The live screen draws what this returns.
 *
 * Every line fits `width` in visible columns, so the terminal never wraps one.
 * The question card wraps its text over more lines itself; anything else that
 * is too long is cut with an ellipsis. With `color` on, the escape sequences
 * do not count toward the width.
 */
import path from "node:path";

import { strongestVerdict, type Rule, type Verdict } from "../decisions.js";
import { checkSubject, fromWords, gateSubject, type DecisionQuestion, type GateFrom, type RuleFire } from "../vcs.js";
import type { PaneMarks } from "./alert.js";
import { matchWords, previewAnswer, ruleScope, rulesNear, type AnswerPreview } from "./answer.js";
import { filterRules, ruleConsequence, ruleList, type RuleRow } from "./rules.js";
import { fireKey, type PaneRetiredRule, type PaneRule, type PaneRules, type PaneState, type PaneWorkingRow } from "./state.js";

/** The pane's sections, top to bottom: what `section` can focus. */
export const PANE_SECTIONS = ["waiting", "working", "recent", "rules"] as const;
export type PaneSection = (typeof PANE_SECTIONS)[number];

export type RenderOptions = {
  /** Columns. No line is ever longer. */
  width: number;
  /** Rows. Absent: as many lines as the state needs. */
  height?: number;
  /** The focused section. Default "waiting". */
  section?: PaneSection;
  /**
   * Index of the selected row in the focused section. Default 0. In "waiting"
   * that is the approval rows under the card, not the card's lines.
   */
  selected?: number;
  /** Index of the question card on screen (questionCards). Default 0. */
  card?: number;
  /** Index of the one line on the card the answer keys act on; absent: all of them. */
  picked?: number;
  /** Why the answer keys do nothing here; the card's key line says it instead of the keys. */
  answerBlocked?: string;
  /** ANSI colors. Default false. */
  color?: boolean;
  /** What is marked "new" (alert.ts): cards, working rows, rule fires. */
  fresh?: PaneMarks;
  /** What relative times are measured from. Default: the state's `readAt`. */
  now?: Date | number | string;
  /** The owner's rules, for the question card (CardOptions.rules). Absent: the state's (`state.rules.rules`). */
  rules?: Rule[];
  /** Why the rules file cannot be read (CardOptions.rulesError). Absent: the state's (`state.rules.error`). */
  rulesError?: string;
  /** Key hints. False for a snapshot (`--once`): no key works there. Default true. */
  keys?: boolean;
  /**
   * With "rules" focused, the selected rule is always shown in full under the
   * list (renderRuleView), tightened on a short screen. True (`i`): at its
   * fullest, the list giving way to a few rows around the selected one.
   */
  ruleFull?: boolean;
  /** The text "Your rules" is filtered by (the prompt's, while it is typed). Absent or empty: every rule. */
  ruleFilter?: string;
  /** The live screen's board feed, one dim word after the board name: `live` or `polling`. Absent (a snapshot): none. */
  feed?: "live" | "polling";
};

// ── width and color ─────────────────────────────────────────────────────────

const ESC = "\x1b";
const SGR = /\x1b\[[0-9;]*m/g;
const SGR_AT = /\x1b\[[0-9;]*m/y;
const RESET = `${ESC}[0m`;
const ELLIPSIS = "…";

const STYLE = {
  bold: "1",
  dim: "2",
  red: "31",
  green: "32",
  yellow: "33",
  magenta: "35",
  cyan: "36",
  /** The name of each new thing on a card: the one bold, bright colour there. */
  name: "1;93",
  /** A repo, everywhere a card names one. */
  repo: "94",
  allow: "1;32",
  deny: "1;31",
  /** An ask verdict where it is the thing to read: bold yellow. */
  ask: "1;33",
} as const;
type Style = keyof typeof STYLE;

type Paint = (style: Style, text: string) => string;
const painter = (color: boolean): Paint =>
  color ? (style, text) => (text ? `${ESC}[${STYLE[style]}m${text}${RESET}` : text) : (_style, text) => text;

/**
 * Columns a line takes, escape sequences not counted. One column per code
 * point: wide characters (CJK, most emoji) are undercounted.
 */
export function visibleWidth(s: string): number {
  return [...s.replace(SGR, "")].length;
}

/** The line cut to `width` visible columns, ending in an ellipsis when cut. */
export function fit(s: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(s) <= width) return s;
  let out = "";
  let used = 0;
  let styled = false;
  for (let i = 0; i < s.length && used < width - 1; ) {
    if (s[i] === ESC) {
      SGR_AT.lastIndex = i;
      const m = SGR_AT.exec(s);
      if (m) {
        out += m[0];
        styled = true;
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    used += 1;
    i += ch.length;
  }
  return `${out}${ELLIPSIS}${styled ? RESET : ""}`;
}

/**
 * Text from a file or an agent, made safe for one line: control characters
 * (escape sequences included) and runs of whitespace become one space.
 */
function clean(s: string | undefined): string {
  return (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Plain text cut to `width` at the last whole word, with an ellipsis. */
function cutAtWord(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const head = fit(text, width).slice(0, -ELLIPSIS.length);
  const space = head.lastIndexOf(" ");
  // A word too long to keep whole is cut inside it rather than leave the line near empty.
  return space > width / 2 ? `${head.slice(0, space)} ${ELLIPSIS}` : `${head}${ELLIPSIS}`;
}

/** Words laid out on at most `maxLines` lines of `width`; the last is cut when there is more. */
function wrapWords(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = "";
  const words = text.split(" ").filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (visibleWidth(next) <= width || !line) {
      line = next;
      continue;
    }
    if (lines.length === maxLines - 1) {
      lines.push(cutAtWord(`${line} ${words.slice(i).join(" ")}`, width));
      return lines;
    }
    lines.push(fit(line, width));
    line = words[i];
  }
  if (line) lines.push(fit(line, width));
  return lines;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));

function toMs(t: Date | number | string | undefined): number {
  if (t instanceof Date) return t.getTime();
  if (typeof t === "number") return t;
  return t ? Date.parse(t) : NaN;
}

/** "just now", "4m ago", "2h ago", "3d ago"; "?" when either time is unreadable. */
function ago(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return "?";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// ── counts ──────────────────────────────────────────────────────────────────

/** Proposed tasks NOT under a proposed epic: those are one approval each. */
function looseProposedTasks(state: PaneState): number {
  const listed = state.waitingOnYou.proposedTickets;
  if (listed) return listed.length;
  const underEpics = state.epics
    .filter((e) => e.state === "proposed")
    .reduce((n, e) => n + (e.counts.proposed ?? 0), 0);
  return Math.max(0, state.waitingOnYou.proposedTasks - underEpics);
}

/** Things the owner has to act on: questions, epics to approve, loose tasks to approve. */
function waitingCount(state: PaneState): number {
  return state.waitingOnYou.questions.length + state.waitingOnYou.proposedEpics + looseProposedTasks(state);
}

// ── sections ────────────────────────────────────────────────────────────────

const repoName = (q: DecisionQuestion) => path.basename(q.repo || "") || q.repo || "?";
const ticketRef = (t: { taskId: string; ticketId?: string }) => t.ticketId ?? t.taskId.slice(0, 8);

/**
 * One ticket's open questions, answered together: what the pane shows one at a
 * time. A question from `tandem-mcp check` has no ticket: its card is the open
 * questions of one repo and one branch.
 */
export type QuestionCard = {
  /** The card's identity (cardKey): the task id, or for a ticketless card "check:<repo>|<branch>". */
  taskId: string;
  /** "TDM-8", or the task id's start for a ticket without a number; ticketless: "shop on main". */
  ref: string;
  /** The ticket's title; "" for a ticketless card. */
  title: string;
  /** The repo's folder name, not its path. */
  repo: string;
  /** Ticketless only: the branch, and what the checks that asked compared, in the order first asked. */
  check?: { branch: string; from: GateFrom[] };
  /** In the order the questions file holds them. */
  questions: DecisionQuestion[];
};

/**
 * Which card a question is on: its ticket's, else its repo and branch's. The
 * same key across reloads, so the selection and the "new" mark stay with it.
 */
export const cardKey = (q: DecisionQuestion): string => q.ticket?.taskId || `check:${q.repo}|${q.branch}`;

/** The open questions grouped by ticket (or repo and branch), in the order each first asked. */
export function questionCards(questions: DecisionQuestion[]): QuestionCard[] {
  const cards = new Map<string, QuestionCard>();
  for (const q of questions) {
    const key = cardKey(q);
    let card = cards.get(key);
    if (!card) {
      card = q.ticket
        ? { taskId: key, ref: clean(ticketRef(q.ticket)), title: clean(q.ticket.title), repo: clean(repoName(q)), questions: [] }
        : { taskId: key, ref: clean(checkSubject(q.repo, q.branch)), title: "", repo: clean(repoName(q)), check: { branch: clean(q.branch), from: [] }, questions: [] };
      cards.set(key, card);
    }
    if (card.check && q.from && !card.check.from.some((f) => f.kind === q.from!.kind && f.range === q.from!.range)) card.check.from.push(q.from);
    card.questions.push(q);
  }
  return [...cards.values()];
}

/** What the checks behind a ticketless card compared: "uncommitted work", "a commit being made (staged)". */
function checkedWords(card: QuestionCard): string {
  const from = card.check?.from ?? [];
  if (!from.length) return "from a check";
  return listJoin(from.map((f) => clean(f.kind === "staged" ? `${fromWords(f)} (staged)` : fromWords(f))));
}

/** How many loose proposed tickets get a row of their own; the rest are counted under them. */
export const PANE_TICKETS_SHOWN = 8;

/**
 * One row of the waiting section below the cards. A proposed epic and a
 * proposed ticket can be approved from the pane (`A`); the `count` row stands
 * for loose tickets whose ids could not be read, and cannot.
 */
export type ApprovalRow =
  | { kind: "epic"; id: string; title: string; /** Its tickets still proposed. */ proposed: number }
  | { kind: "ticket"; id: string; /** "TDM-7", or the id's start. */ ref: string; title: string }
  | { kind: "count"; count: number };

/** The rows of the waiting section that j/k move over, top to bottom: the proposed epics, then the loose tickets. */
export function approvalRows(state: PaneState): ApprovalRow[] {
  const rows: ApprovalRow[] = state.epics
    .filter((e) => e.state === "proposed")
    .map((e) => ({ kind: "epic", id: e.id, title: clean(e.title), proposed: e.counts.proposed ?? 0 }));
  const listed = state.waitingOnYou.proposedTickets;
  if (listed) {
    for (const t of listed.slice(0, PANE_TICKETS_SHOWN)) rows.push({ kind: "ticket", id: t.id, ref: clean(ticketRef({ taskId: t.id, ticketId: t.ticketId })), title: clean(t.title) });
  } else {
    const loose = looseProposedTasks(state);
    if (loose) rows.push({ kind: "count", count: loose });
  }
  return rows;
}

/** The number of rows j/k move over in the waiting section. */
export function waitingRows(state: PaneState): number {
  return approvalRows(state).length;
}

/** The words for what a detector found: one, and many. */
const KIND_WORDS: Record<string, [string, string]> = {
  env: ["a new secret", "new secrets"],
  dependency: ["a new dependency", "new dependencies"],
  datastore: ["a new datastore or service", "new datastores or services"],
};
const kindWords = (kind: string): [string, string] => KIND_WORDS[kind] ?? [`a new ${clean(kind)}`, `new ${clean(kind)} findings`];

const listJoin = (parts: string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;

/**
 * What the ticket wants, in plain words: "Pro plan checkout wants a new
 * secret." A question one of the owner's rules raised is that rule's own
 * sentence instead.
 */
export function cardWants(card: QuestionCard): string[] {
  const who = card.title || card.ref;
  const counts = new Map<string, number>();
  const says: string[] = [];
  for (const q of card.questions) {
    const say = clean(q.about.say);
    if (say) {
      if (!says.includes(say)) says.push(say);
    } else {
      counts.set(q.about.kind, (counts.get(q.about.kind) ?? 0) + 1);
    }
  }
  const parts = [...counts].map(([kind, n]) => (n === 1 ? kindWords(kind)[0] : `${n} ${kindWords(kind)[1]}`));
  const lines = parts.length ? [`${who} wants ${listJoin(parts)}.`] : [];
  says.forEach((say, i) => lines.push(!parts.length && i === 0 ? `${who} hit your rule: "${say}"` : `Your rule: "${say}"`));
  return lines;
}

/** Abbreviations whose period does not end a sentence. */
const NOT_AN_END = /\b(e\.g|i\.e|etc|vs|cf|approx|incl)\.$/i;

/**
 * The first sentence of the agent's reason. A reason with no sentence end that
 * is as long as the landing keeps (240) was cut there, likely mid-word: it is
 * cut back to its last whole word, with an ellipsis.
 */
export function firstSentence(reason: string | undefined, kept = 240): string {
  const text = clean(reason);
  const end = /[.!?](?=\s|$)/g;
  for (let m = end.exec(text); m; m = end.exec(text)) {
    const head = text.slice(0, m.index + 1);
    if (!NOT_AN_END.test(head)) return head;
  }
  if (text.length < kept) return text;
  const space = text.lastIndexOf(" ");
  return `${space > 0 ? text.slice(0, space) : text} ${ELLIPSIS}`;
}

export type CardOptions = {
  width: number;
  /** Index of the card on screen. Default 0. */
  card?: number;
  /** Index of the one line the answer keys act on; absent: every line on the card. */
  picked?: number;
  /** Why the answer keys do nothing in this process; the choices say it instead. */
  answerBlocked?: string;
  color?: boolean;
  /** Tickets whose card holds a question the owner has not had on screen yet. */
  fresh?: string[];
  /**
   * The owner's rules, as the rules file holds them: what the choices preview
   * their rules against (an existing rule can outrank an answer) and what
   * "Your rules near this" lists. Absent: none.
   */
  rules?: Rule[];
  /** Why the rules file cannot be read: then no answer can be saved, and the choices say so. */
  rulesError?: string;
  /** Key letters and the navigation line. False for a snapshot (`--once`), where no key works. Default true. */
  keys?: boolean;
  /** How much the card leaves out to fit a short screen: 0 (nothing) to CARD_LEVELS - 1. */
  level?: number;
  /** What "asked 4m ago" is measured from (ms). Absent: no age. */
  now?: number;
};

/**
 * The card's levels of detail, fullest first. A short screen takes the first
 * that fits: the rules near this go first, then what the repo already has,
 * then the reason shrinks to its first sentence and goes, then the blank lines
 * between blocks, then the navigation line. The heading, what is new and the
 * choices always stay.
 */
export const CARD_LEVELS = 7;

/** The plain kind word a thing gets on the card, one and many. */
const KIND_NAME: Record<string, [string, string]> = {
  dependency: ["package", "packages"],
  deps: ["package", "packages"],
  imports: ["import", "imports"],
  datastore: ["service or datastore", "services or datastores"],
  hosts: ["host", "hosts"],
  paths: ["path", "paths"],
  lines: ["line", "lines"],
};
function kindName(q: DecisionQuestion): [string, string] {
  if (q.about.kind === "env") return q.about.source === "detector" ? ["secret", "secrets"] : ["env var", "env vars"];
  return KIND_NAME[q.about.kind] ?? [clean(q.about.kind), `${clean(q.about.kind)} findings`];
}

/** The longest reason the landing keeps: one this long with no sentence end was cut there. */
const REASON_KEPT = 240;

/** The agent's whole reason; one the landing cut mid-word ends at its last whole word, with an ellipsis. */
function wholeReason(reason: string | undefined): string {
  const text = clean(reason);
  if (text.length < REASON_KEPT || /[.!?)"'`]$/.test(text)) return text;
  const space = text.lastIndexOf(" ");
  return `${space > 0 ? text.slice(0, space) : text} ${ELLIPSIS}`;
}

/** One choice's block, built from the rules `previewAnswer` says the answer would write. */
function choiceBlock(
  verdict: "allow" | "deny",
  targets: DecisionQuestion[],
  others: DecisionQuestion[],
  rules: Rule[],
  wrap: (text: string, indent: number, max?: number, style?: Style) => string[],
  paint: Paint,
  card: QuestionCard
): string[] {
  const previews = previewAnswer(targets, { verdict }, rules);
  // A ticketless card: no ticket lands or is refused, the next check passes or is refused.
  const check = card.check;
  const saved = previews.filter((p): p is AnswerPreview & { rule: Rule } => !!p.rule);
  const stuck = previews.filter((p) => !p.rule).map((p) => clean(p.question.about.name));
  const out: string[] = [];
  const outranked = (names: string[]) =>
    `A rule you already have outranks any rule this answer can write for ${listJoin(names)}, so ${names.length === 1 ? "it" : "they"} would still wait. Edit the rules file by hand.`;
  if (!saved.length) return wrap(outranked(stuck), 2);

  out.push(...wrap(saved.length === 1 ? "Saves this rule:" : `Saves ${saved.length} rules:`, 2));
  for (const p of saved) out.push(...wrap(`"${clean(p.rule.say)}"`, 4));

  // Where: one line when every rule has the same scope, else each scope with its names.
  const scopes = new Map<string, string[]>();
  for (const p of saved) {
    const s = ruleScope(p.rule) ?? "";
    scopes.set(s, [...(scopes.get(s) ?? []), clean(p.question.about.name)]);
  }
  const where = (s: string) => (s ? `in ${paint("repo", clean(s))} only` : "in every repo");
  const applies =
    scopes.size === 1
      ? where([...scopes.keys()][0])
      : listJoin([...scopes].map(([s, names]) => `${where(s)} (${listJoin(names)})`));
  out.push(...wrap(`${paint("dim", "Applies")} ${applies}, for every agent and every later ${check ? "check and ticket" : "ticket"}.`, 2));

  const names = saved.map((p) => clean(p.question.about.name));
  // Only range checks: no commit and no turn waits on it, the range is checked again.
  const rangesOnly = !!check?.from.length && check.from.every((f) => f.kind === "range");
  const nextCheck = rangesOnly
    ? `The next check of ${listJoin(check!.from.map((f) => clean(f.range ?? "the range")))} passes.`
    : "The next check passes: the commit goes through, or the agent's turn can end.";
  if (verdict === "allow") {
    out.push(...wrap(`${paint("dim", "Matches")} ${saved.flatMap((p) => matchWords(p.rule.match)).map(clean).join("; ")}.`, 2));
    if (stuck.length) out.push(...wrap(outranked(stuck), 2));
    else if (others.length) {
      const rest = others.map((q) => clean(q.about.name));
      const then = check ? "the next check passes" : "this ticket lands";
      out.push(...wrap(`${listJoin(rest)} still ${rest.length === 1 ? "waits" : "wait"} on you; ${then} once ${rest.length === 1 ? "it is" : "they are"} answered.`, 2));
    } else out.push(...wrap(check ? nextCheck : "This ticket lands on its next try.", 2));
  } else {
    const sentence = saved.length === 1 ? "this sentence" : "these sentences";
    out.push(
      ...wrap(
        check
          ? `The check refuses it until ${listJoin(names)} ${names.length === 1 ? "is" : "are"} taken out, and whoever runs it is shown ${sentence}.`
          : `This ticket is refused until the agent takes ${listJoin(names)} out, and the agent is shown ${sentence}.`,
        2
      )
    );
    if (stuck.length) out.push(...wrap(outranked(stuck), 2));
  }
  return out;
}

/**
 * The card on screen, in labelled blocks from the top: the heading (which
 * decision, the ticket, the repo, how long it has waited), what is new (each
 * thing by kind, name and file:line, with the line the diff added), the
 * agent's reason, what the repo already has, the owner's rules near this, and
 * the choices: for `y` and `n`, the rule that answer would save (from
 * `previewAnswer`, so from the same `ruleForAnswer` the write calls), where it
 * applies and what happens to this ticket; for Enter, what a typed answer
 * does. Last, the navigation keys. `level` leaves blocks out to fit.
 */
export function renderCard(cards: QuestionCard[], opts: CardOptions): string[] {
  const { width } = opts;
  if (!cards.length) return [];
  const paint = painter(opts.color === true);
  const keys = opts.keys !== false;
  const level = clamp(opts.level ?? 0, 0, CARD_LEVELS - 1);
  const at = clamp(opts.card ?? 0, 0, cards.length - 1);
  const card = cards[at];
  const rules = opts.rules ?? [];
  const inner = Math.max(1, width - 4);
  /** Text wrapped inside the card at `indent`, never cut short of its end unless past `max` lines. */
  const wrap = (text: string, indent: number, max = 12, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const label = (text: string, style: Style = "dim") => paint(style, text);
  const blocks: string[][] = [];

  // 1. The heading: which decision, "new" marks, the ticket, the repo and the wait.
  const fresh = new Set(opts.fresh ?? []);
  const behind = cards.filter((c, i) => i !== at && fresh.has(c.taskId)).length;
  const news = [fresh.has(card.taskId) ? paint("magenta", "new") : "", behind ? paint("magenta", `+${behind} new`) : ""].filter(Boolean);
  const asked = card.questions.map((q) => q.askedAt).sort()[0];
  const age = opts.now !== undefined && asked ? ago(asked, opts.now) : "";
  const waited = age && age !== "?" ? paint("dim", ` · asked ${age}`) : "";
  // A ticket card: the ticket, then its repo. A ticketless card: the repo and branch, then what was checked.
  const subject = card.check
    ? card.check.branch === "HEAD" || !card.check.branch
      ? paint("bold", card.ref)
      : `${paint("repo", card.repo)} on ${paint("bold", card.check.branch)}`
    : `${paint("bold", card.ref)}${card.title ? ` ${card.title}` : ""}`;
  blocks.push([
    `${paint("bold", "DECISION")} ${paint("cyan", `${at + 1} of ${cards.length}`)}  ${news.map((n) => `${n}  `).join("")}${subject}`,
    card.check ? `${checkedWords(card)}${waited}` : `in ${paint("repo", card.repo)}${waited}`,
  ]);

  // 2. What is new: kind, name and file:line in aligned columns, the added line under each.
  const several = card.questions.length > 1;
  const kinds = card.questions.map((q) => kindName(q)[0]);
  const kindWidth = Math.max(...kinds.map(visibleWidth));
  const numWidth = several ? String(card.questions.length).length + 2 : 0;
  const lead = 2 + numWidth; // the mark, then the number
  const names = card.questions.map((q) => clean(q.about.name));
  // The names are what is being decided: they keep their width, and the file is cut first.
  const nameWidth = Math.min(Math.max(8, inner - lead - kindWidth - 2 - 2 - 8), Math.max(...names.map(visibleWidth)));
  const wheres = card.questions.map((q) => clean(q.about.line ? `${q.about.file}:${q.about.line}` : q.about.file));
  // When a file:line does not fit beside its name, every file goes on its own line under the name.
  const below = wheres.some((w) => lead + kindWidth + 2 + nameWidth + 2 + visibleWidth(w) > inner);
  const what = [label(several ? `WHAT IS NEW  ${card.questions.length} things` : "WHAT IS NEW")];
  card.questions.forEach((q, i) => {
    const mark = opts.picked === i ? paint("cyan", "› ") : "  ";
    const num = several ? pad(paint("bold", String(i + 1)), numWidth) : "";
    const name = paint("name", below ? fit(names[i], nameWidth) : pad(fit(names[i], nameWidth), nameWidth));
    what.push(`${mark}${num}${pad(kinds[i], kindWidth)}  ${name}${below ? "" : `  ${paint("dim", wheres[i])}`}`);
    if (below) what.push(...wrap(wheres[i], lead + kindWidth + 2, 2, "dim"));
    const added = clean(q.about.text);
    if (added) what.push(...wrap(`+ ${added}`, lead + kindWidth + 2, 2, "green"));
    const say = clean(q.about.say);
    if (say) what.push(...wrap(`${paint("dim", "asked by your rule")} "${say}"`, lead + kindWidth + 2, 3));
  });
  blocks.push(what);

  // 3. The agent's reason: all of it, or its first sentence on a short screen. A diff from a check has none: no block.
  const rawReason = card.check ? undefined : card.questions.find((q) => clean(q.reason))?.reason;
  if (rawReason && level < 4) {
    const reason = level < 3 ? wholeReason(rawReason) : firstSentence(rawReason);
    blocks.push([label("THE AGENT'S REASON"), ...wrap(reason, 2, level < 3 ? 10 : 3)]);
  }

  // 4. What the repo already has of each kind on the card.
  if (level < 2) {
    const has = new Map<string, Set<string>>();
    for (const q of card.questions) {
      if (!q.has) continue;
      const kind = kindName(q)[1];
      const set = has.get(kind) ?? new Set<string>();
      for (const h of q.has) set.add(clean(h));
      has.set(kind, set);
    }
    if (has.size) {
      const lines = [label("ALREADY IN THIS REPO")];
      for (const [kind, set] of has) {
        const list = [...set].filter(Boolean);
        lines.push(...wrap(list.length ? `${kind} (${list.length}): ${list.join(", ")}` : `${kind}: none yet`, 2, 2));
      }
      blocks.push(lines);
    }
  }

  // 5. The owner's rules that name the same things, in any repo.
  if (level < 1) {
    const near: Rule[] = [];
    for (const q of card.questions) for (const r of rulesNear(q, rules)) if (!near.includes(r)) near.push(r);
    if (near.length) {
      const RULES_SHOWN = 4;
      const style = (v: string): Style => (v === "deny" ? "red" : v === "allow" ? "green" : "yellow");
      const lines = [label("YOUR RULES NEAR THIS")];
      for (const r of near.slice(0, RULES_SHOWN)) {
        const s = ruleScope(r);
        lines.push(...wrap(`${paint(style(r.verdict), r.verdict)} ${s ? `in ${paint("repo", clean(s))}` : "in every repo"}: "${clean(r.say)}"`, 2, 2));
      }
      if (near.length > RULES_SHOWN) lines.push(`  ${paint("dim", `and ${near.length - RULES_SHOWN} more`)}`);
      blocks.push(lines);
    }
  }

  // 6. The choices, each its own block.
  const picked = opts.picked !== undefined ? card.questions[opts.picked] : undefined;
  const targets = picked ? [picked] : card.questions;
  const others = picked ? card.questions.filter((q) => q !== picked) : [];
  const key = (k: string) => (keys ? `${paint("bold", k)}  ` : "");
  const only = picked ? paint("dim", `  ${clean(picked.about.name)} only`) : "";
  if (opts.answerBlocked && keys) {
    blocks.push(wrap(`Answering is off here: ${clean(opts.answerBlocked)}. Answer from your own terminal.`, 0, 3, "yellow"));
  } else if (opts.rulesError) {
    blocks.push(wrap(`No answer can be saved: the rules file cannot be read. ${clean(opts.rulesError)}`, 0, 4, "yellow"));
  } else {
    blocks.push([`${key("y")}${label("ALLOW", "allow")}${only}`, ...choiceBlock("allow", targets, others, rules, wrap, paint, card)]);
    blocks.push([`${key("n")}${label("DENY", "deny")}${only}`, ...choiceBlock("deny", targets, others, rules, wrap, paint, card)]);
    blocks.push([`${key("enter")}${label("YOUR WORDS", "bold")}`, ...wrap("What you type becomes the rule's sentence, word for word.", 2)]);
  }

  // 7. Navigation, on the card's last line.
  const body = blocks.flatMap((b, i) => (i > 0 && level < 5 ? ["", ...b] : b));
  if (!keys) body.push(...(level < 5 ? [""] : []), paint("dim", "Answer it in the live pane: tandem-mcp pane"));
  else if (level < 6) {
    const nav = (k: string, what: string) => `${paint("bold", k)} ${paint("dim", what)}`;
    const n = card.questions.length;
    const parts = [
      cards.length > 1 ? nav("←/→", "next decision") : "",
      opts.answerBlocked ? "" : picked ? nav("esc", n === 2 ? "back to both" : `back to all ${n}`) : several ? nav(`1-${Math.min(9, n)}`, "pick one line") : "",
      nav("i", "details"),
      opts.answerBlocked ? "" : nav("u", "undo"),
    ].filter(Boolean);
    // As many lines as the width needs: a key is never cut off.
    const sep = paint("dim", " · ");
    const rows: string[] = [];
    for (const p of parts) {
      const last = rows.length - 1;
      if (last >= 0 && visibleWidth(rows[last] + sep + p) <= inner) rows[last] += sep + p;
      else rows.push(p);
    }
    body.push(...(level < 5 ? [""] : []), ...rows);
  }
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), width));
}

function heading(title: string, detail: string, focused: boolean, paint: Paint): string {
  const mark = focused ? paint("cyan", "▸ ") : "  ";
  return `${mark}${paint("bold", title)}${detail ? `  ${paint("dim", detail)}` : ""}`;
}

function rowMark(selected: boolean, paint: Paint): string {
  return selected ? paint("cyan", "› ") : "  ";
}

/**
 * The line under the approval rows: the key, when a row here can be approved
 * from the pane; else "Approve on the board.", with the reason when the
 * terminal check is what refuses.
 */
function approveHint(rows: ApprovalRow[], blocked: string | undefined, keys: boolean, paint: Paint): string {
  const approvable = rows.some((r) => r.kind !== "count");
  if (!keys) return paint("dim", "Approve on the board.");
  if (approvable && blocked) return paint("dim", `Approve on the board. Approving here is off: ${clean(blocked)}.`);
  if (!approvable) return paint("dim", "Approve on the board.");
  return `${paint("bold", "A")} ${paint("dim", "approves the selected one, after a y · or approve on the board")}`;
}

/** What the waiting section counts: questions, epics to approve, loose tickets to approve. Zero parts left out. */
function waitingParts(state: PaneState): string[] {
  const { questions, proposedEpics } = state.waitingOnYou;
  const loose = looseProposedTasks(state);
  return [
    // How many tickets they come from is the card's "n of m".
    questions.length ? plural(questions.length, "question") : "",
    proposedEpics ? `${plural(proposedEpics, "epic")} to approve` : "",
    loose ? `${plural(loose, "task")} to approve` : "",
  ].filter(Boolean);
}

function waitingSection(state: PaneState, opts: RenderOptions, paint: Paint, level = 0): string[] {
  const { width } = opts;
  const focused = (opts.section ?? "waiting") === "waiting";
  const cards = questionCards(state.waitingOnYou.questions);
  const parts = waitingParts(state);
  const lines = [fit(heading("Waiting on you", parts.join(" · "), focused, paint), width)];
  if (!parts.length) {
    lines.push(fit(`  ${paint("dim", "Nothing.")}`, width));
    return lines;
  }
  const now = toMs(opts.now ?? state.readAt);
  lines.push(
    ...renderCard(cards, {
      width,
      card: opts.card,
      picked: opts.picked,
      answerBlocked: opts.answerBlocked,
      color: opts.color,
      fresh: opts.fresh?.cards,
      rules: opts.rules ?? state.rules?.rules,
      rulesError: opts.rulesError ?? state.rules?.error,
      keys: opts.keys,
      level,
      ...(Number.isFinite(now) ? { now } : {}),
    })
  );
  // The approval rows below the card are what j/k select in this section.
  const rows = approvalRows(state);
  const selected = focused ? clamp(opts.selected ?? 0, 0, Math.max(0, rows.length - 1)) : -1;
  rows.forEach((r, i) => {
    const mark = rowMark(i === selected, paint);
    if (r.kind === "epic") {
      lines.push(fit(`${mark}${paint("dim", "epic")}  ${r.title || r.id}${r.proposed ? paint("dim", `  ${plural(r.proposed, "task")}`) : ""}`, width));
    } else if (r.kind === "ticket") {
      lines.push(fit(`${mark}${paint("dim", "task")}  ${paint("bold", r.ref)}  ${r.title}`, width));
    } else {
      lines.push(fit(`${mark}${paint("dim", "task")}  ${plural(r.count, "task")} outside an epic`, width));
    }
  });
  const hidden = (state.waitingOnYou.proposedTickets?.length ?? 0) - PANE_TICKETS_SHOWN;
  if (hidden > 0) lines.push(fit(`  ${paint("dim", `and ${hidden} more`)}`, width));
  if (rows.length) lines.push(fit(`  ${approveHint(rows, opts.answerBlocked, opts.keys !== false, paint)}`, width));
  return lines;
}

function workingSection(state: PaneState, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  const focused = opts.section === "working";
  const rows = state.working;
  const stalled = rows.filter((r) => r.stalled).length;
  const live = rows.length - stalled;
  const detail = [live ? `${live} working` : "", stalled ? `${stalled} stalled` : ""].filter(Boolean).join(" · ");
  const lines = [fit(heading("Working", detail, focused, paint), width)];
  if (!rows.length) {
    lines.push(fit(`  ${paint("dim", state.offline ? "Unknown: the board is offline." : "Nothing in flight.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, rows.length - 1) : -1;
  const refWidth = Math.max(...rows.map((r) => visibleWidth(clean(workingRef(r)))));
  const holderWidth = Math.min(18, Math.max(...rows.map((r) => visibleWidth(clean(r.holder)))));
  const minWidth = Math.max(...rows.map((r) => minutes(r).length));
  rows.forEach((r, i) => {
    const note = clean(r.lastProgress);
    const isNew = opts.fresh?.working.includes(r.taskId) ? paint("magenta", "new") + "  " : "";
    const mark = isNew + (r.stalled ? paint("yellow", "stalled") + "  " : "");
    const what = [clean(r.title), note ? paint("dim", note) : r.stalled ? paint("dim", "no report") : ""].filter(Boolean).join(paint("dim", " · "));
    const row =
      rowMark(i === selected, paint) +
      `${paint("bold", pad(clean(workingRef(r)), refWidth))}  ` +
      `${pad(fit(clean(r.holder), holderWidth), holderWidth)}  ` +
      `${pad(minutes(r), minWidth)}  ` +
      mark +
      what;
    lines.push(fit(row, width));
  });
  return lines;
}

const workingRef = (r: PaneWorkingRow) => r.ticketId ?? r.taskId.slice(0, 8);
const minutes = (r: PaneWorkingRow) => (typeof r.minutesHeld === "number" ? `${r.minutesHeld}m` : "");

// ── Recent ──────────────────────────────────────────────────────────────────

/**
 * One landing as Recent shows it: every rule that fired on one ticket at one
 * landing moment (the gate writes them with the same time), as one row.
 */
export type RecentRow = {
  /** The fires in it, in the order the fires file holds them. */
  fires: RuleFire[];
  at: string;
  /** Absent for a ticketless check's fires, which carry the branch instead. */
  taskId?: string;
  ticketId?: string;
  branch?: string;
  /** A ticketless check's: what it compared, and the range for a range check. */
  from?: GateFrom["kind"];
  range?: string;
  repo: string;
  /** What happened to the landing: the strongest verdict among its fires (deny refused it, ask parked it). */
  outcome: Verdict;
  /** The rules that gave that outcome, by id, in file order. */
  deciding: string[];
  /** Rules with a weaker verdict that matched too, by id. */
  others: string[];
};

/** The word for what happened: "refused", "asked", "allowed". */
export const OUTCOME_WORD: Record<Verdict, string> = { deny: "refused", ask: "asked", allow: "allowed" };

/**
 * The rule fires as Recent rows, newest first. Consecutive fires for the same
 * ticket at the same moment are one landing and one row, worded by its outcome.
 */
export function recentRows(fires: RuleFire[]): RecentRow[] {
  const groups: RuleFire[][] = [];
  const same = (a: RuleFire, b: RuleFire) =>
    a.at === b.at && a.taskId === b.taskId && (a.taskId ? true : a.branch === b.branch && a.repo === b.repo && a.from === b.from && a.range === b.range);
  for (const f of fires) {
    const last = groups.at(-1);
    if (last && same(last[0], f)) last.push(f);
    else groups.push([f]);
  }
  return groups
    .map((g) => {
      const outcome = strongestVerdict(g) ?? g[0].verdict;
      const ids = (v: (f: RuleFire) => boolean) => [...new Set(g.filter(v).map((f) => f.ruleId))];
      return {
        fires: g,
        at: g[0].at,
        ...(g[0].taskId ? { taskId: g[0].taskId } : {}),
        ...(g[0].ticketId ? { ticketId: g[0].ticketId } : {}),
        ...(g[0].branch && !g[0].taskId ? { branch: g[0].branch } : {}),
        ...(g[0].from && !g[0].taskId ? { from: g[0].from } : {}),
        ...(g[0].range && !g[0].taskId ? { range: g[0].range } : {}),
        repo: g[0].repo,
        outcome,
        deciding: ids((f) => f.verdict === outcome),
        others: ids((f) => f.verdict !== outcome),
      };
    })
    .reverse();
}

/**
 * What a row or a fire is about, where a ticket ref goes: the ticket, else
 * what the check refused or asked about and on which branch ("commit on main",
 * "uncommitted work on main", "range main..feature").
 */
export function fireSubject(x: { taskId?: string; ticketId?: string; branch?: string; from?: GateFrom["kind"]; range?: string }): string {
  if (x.taskId || x.ticketId) return gateSubject(x);
  const what = fromWords({ kind: x.from, range: x.range }, false);
  return x.from === "range" && x.range ? what : x.branch ? `${what} on ${x.branch}` : what;
}

/** What Recent counts: "3 landings", "2 checks", "1 landing · 2 checks". */
function recentCount(rows: RecentRow[]): string {
  const checks = rows.filter((r) => !r.taskId).length;
  const landings = rows.length - checks;
  return [landings ? plural(landings, "landing") : "", checks ? plural(checks, "check") : ""].filter(Boolean).join(" · ");
}

/** What the pane knows of a rule id: its sentence while active, its sentence or nothing once retired, nothing once gone. */
export type RuleLookup =
  | { status: "active"; say: string; rule: PaneRule }
  | { status: "retired"; say?: string; retiredAt?: string }
  | { status: "gone" }
  /** The rules could not be read: whether it still exists is unknown. */
  | { status: "unknown" };

export function lookupRule(rules: PaneRules | undefined, id: string): RuleLookup {
  if (!rules || rules.error) return { status: "unknown" };
  const rule = rules.active.find((r) => r.id === id);
  if (rule) return { status: "active", say: rule.say, rule };
  const old = [...rules.retired].reverse().find((r) => r.id === id);
  if (old) return { status: "retired", ...(old.say ? { say: old.say } : {}), ...(old.retiredAt ? { retiredAt: old.retiredAt } : {}) };
  return { status: "gone" };
}

/**
 * A rule named by its sentence in quotes, or by its id when the sentence is
 * unknown, with "(retired)" or "(gone)" in front when it is no longer active:
 * in front, so cutting a long sentence never cuts the mark.
 */
export function ruleWords(rules: PaneRules | undefined, id: string): string {
  const found = lookupRule(rules, id);
  const name = "say" in found && found.say ? `"${clean(found.say)}"` : clean(id);
  return found.status === "retired" ? `(retired) ${name}` : found.status === "gone" ? `(gone) ${name}` : name;
}

/** Recent rows go on two lines (the sentence under the rest) below this width. */
const RECENT_ONE_LINE = 80;
/** Where the sentence starts on a row's second line. */
const RECENT_INDENT = 4;

/** Text cut to `width`; a quoted sentence is cut inside its quotes, so it still ends with one. */
function cutQuoted(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const q = text.lastIndexOf('"');
  if (q > 0 && width > 4 && text.indexOf('"') < q) {
    // `(retired) "sentence"`: what comes after the closing quote is kept; the sentence gives way.
    const after = text.slice(q + 1);
    return `${fit(text.slice(0, q), width - 1 - visibleWidth(after))}"${after}`;
  }
  return fit(text, width);
}

const outcomeStyle = (v: Verdict): Style => (v === "deny" ? "deny" : v === "ask" ? "ask" : "green");

/** The heading line of Recent, alone: what a section without the focus shrinks to. */
function recentHeading(state: PaneState, opts: RenderOptions, paint: Paint): string {
  return fit(heading("Recent", recentCount(recentRows(state.fires)), opts.section === "recent", paint), opts.width);
}

function recentSection(state: PaneState, opts: RenderOptions, paint: Paint, maxLines: number): string[] {
  const { width } = opts;
  const focused = opts.section === "recent";
  const now = toMs(opts.now ?? state.readAt);
  const all = recentRows(state.fires);
  const twoLines = width < RECENT_ONE_LINE;
  // Newest first, and only as many as there is room for.
  const rows = all.slice(0, Math.max(1, Math.floor(maxLines / (twoLines ? 2 : 1))));
  const hidden = all.length - rows.length;
  const lines = [fit(heading("Recent", hidden > 0 ? `${hidden} older not shown` : "", focused, paint), width)];
  if (!all.length) {
    lines.push(fit(`  ${paint("dim", "No rule has fired.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, rows.length - 1) : -1;
  const ages = rows.map((r) => ago(r.at, now));
  const ageWidth = Math.max(0, ...ages.map((a) => a.length));
  const refs = rows.map((r) => clean(fireSubject(r)));
  const refWidth = Math.max(0, ...refs.map(visibleWidth));
  const repos = rows.map((r) => (r.repo ? clean(path.basename(r.repo)) : ""));
  const repoWidth = Math.min(16, Math.max(0, ...repos.map(visibleWidth)));
  // A column for "new" only while a row on screen has the mark; a row is new when any of its fires is.
  const fresh = new Set(opts.fresh?.fires ?? []);
  const isNew = rows.map((r) => r.fires.some((f) => fresh.has(fireKey(f))));
  const newCol = isNew.some(Boolean);
  const wordWidth = Math.max(...rows.map((r) => OUTCOME_WORD[r.outcome].length));
  rows.forEach((r, i) => {
    const loud = r.outcome !== "allow";
    // One rule: its sentence. Several: an allow says how many; a refusal or an ask quotes the first and counts the rest.
    const n = r.deciding.length;
    const what =
      n === 1 ? ruleWords(state.rules, r.deciding[0]) : loud ? `${ruleWords(state.rules, r.deciding[0])} and ${n - 1} more` : `by ${n} of your rules`;
    const weaker = r.fires.filter((f) => f.verdict !== r.outcome).map((f) => f.verdict);
    const alsoText = weaker.length ? ` · also ${listJoin([...new Set(weaker)].map((v) => plural(weaker.filter((w) => w === v).length, `${v} rule`)))}` : "";
    /** The rule words in `room` columns, a sentence cut inside its quotes; the "also" note goes first when room is short. */
    const tail = (room: number) => {
      const keepAlso = alsoText && room - visibleWidth(alsoText) >= 16;
      const said = cutQuoted(what, Math.max(1, room - (keepAlso ? visibleWidth(alsoText) : 0)));
      return `${loud ? said : paint("dim", said)}${keepAlso ? paint("dim", alsoText) : ""}`;
    };
    const head =
      rowMark(i === selected, paint) +
      `${paint("dim", pad(ages[i], ageWidth))}  ` +
      (newCol ? (isNew[i] ? `${paint("magenta", "new")}  ` : "     ") : "") +
      `${paint(outcomeStyle(r.outcome), pad(OUTCOME_WORD[r.outcome], wordWidth))}  ` +
      `${loud ? paint("bold", pad(refs[i], refWidth)) : pad(refs[i], refWidth)}` +
      (repoWidth ? `  ${paint("repo", pad(fit(repos[i], repoWidth), repoWidth))}` : "");
    if (!twoLines) lines.push(fit(`${head}  ${tail(width - visibleWidth(head) - 2)}`, width));
    else {
      lines.push(fit(head.trimEnd(), width));
      lines.push(fit(`${" ".repeat(RECENT_INDENT)}${tail(width - RECENT_INDENT)}`, width));
    }
  });
  return lines;
}

// ── Your rules ──────────────────────────────────────────────────────────────

/** Rows the rules section shows without the focus; the rest are counted. */
export const RULES_SUMMARY_ROWS = 3;

const VERDICT_STYLE: Record<Verdict, Style> = { deny: "deny", ask: "ask", allow: "allow" };

/** "2 hits", "1 hit". */
const hitsWord = (n: number) => plural(n, "hit");

/**
 * The heading of the rules section: its counts by verdict, then the retired
 * ones, each in its colour. With a filter (only with the focus): the filter
 * and how many rules it leaves of how many, "filter: resend · 2 of 10".
 */
function rulesHeading(state: PaneState, focused: boolean, paint: Paint, width: number, filter = ""): string {
  const book = state.rules;
  const mark = focused ? paint("cyan", "▸ ") : "  ";
  const title = `${mark}${paint("bold", "Your rules")}`;
  if (!book) return fit(title, width);
  if (book.error) return fit(`${title}  ${paint("yellow", "cannot be read")}`, width);
  const f = clean(filter);
  if (focused && f) {
    const all = ruleList(book);
    const left = filterRules(all, f).length;
    return fit(`${title}  ${paint("cyan", `filter: ${f}`)}${paint("dim", ` · ${left} of ${all.length}`)}`, width);
  }
  const count = (v: Verdict) => book.active.filter((r) => r.verdict === v).length;
  const parts = (["deny", "ask", "allow"] as const)
    .filter((v) => count(v))
    .map((v) => paint(v === "deny" ? "red" : v === "ask" ? "yellow" : "green", `${count(v)} ${v}`));
  if (book.retired.length) parts.push(paint("dim", `${book.retired.length} retired`));
  return fit(`${title}${parts.length ? `  ${parts.join(paint("dim", " · "))}` : ""}`, width);
}

/** What one row of the list shows, active or retired. */
type ListRow = { verdict?: Verdict; say: string; scope?: string; hits?: number; retired: boolean };

const listRowOf = (row: RuleRow): ListRow => {
  if (row.kind === "active") return { verdict: row.rule.verdict, say: row.rule.say, scope: row.rule.scope, hits: row.rule.hits, retired: false };
  const r = row.retired;
  return { verdict: r.rule?.verdict ?? r.verdict, say: r.rule?.say ?? r.say ?? r.id, scope: r.rule?.scope ?? r.scope, retired: true };
};

/**
 * Rule rows: verdict, the sentence in quotes cut to fit, where it applies, and
 * hits (an active rule only). The columns line up over `all`. A retired row is
 * dim throughout.
 */
function ruleRows(rows: ListRow[], all: ListRow[], selected: ListRow | undefined, width: number, paint: Paint): string[] {
  const where = (r: ListRow) => clean(r.scope ?? "every repo");
  const scopeWidth = Math.min(16, Math.max(...all.map((r) => visibleWidth(where(r)))));
  const hitsWidth = Math.max(0, ...all.filter((r) => !r.retired).map((r) => hitsWord(r.hits ?? 0).length));
  // As wide as the longest sentence needs, and no wider: the columns after it stay close.
  const longest = Math.max(...all.map((r) => visibleWidth(clean(r.say)) + 2));
  const sayWidth = Math.min(longest, Math.max(8, width - 2 - 5 - 2 - 2 - scopeWidth - 2 - hitsWidth));
  return rows.map((r) => {
    const say = clean(r.say);
    const quoted = visibleWidth(say) + 2 <= sayWidth ? `"${say}"` : `"${fit(say, sayWidth - 2)}"`;
    const scope = pad(fit(where(r), scopeWidth), scopeWidth);
    const verdict = pad(r.verdict ?? "?", 5);
    const line = r.retired
      ? paint("dim", `${verdict}  ${pad(quoted, sayWidth)}  ${scope}`)
      : `${paint(VERDICT_STYLE[r.verdict!], verdict)}  ` +
        `${pad(quoted, sayWidth)}  ` +
        `${r.scope ? paint("repo", scope) : paint("dim", scope)}  ` +
        paint(r.hits ? "bold" : "dim", hitsWord(r.hits ?? 0));
    return fit(`${rowMark(r === selected, paint)}${line}`.trimEnd(), width);
  });
}

/** How much the rule view leaves out to fit: 0 (blank lines between blocks) or 1 (none). */
export const RULE_VIEW_LEVELS = 2;

const day = (at: string) => (/^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : at);
/** What each verdict does to a landing, under the rule's sentence. */
const VERDICT_MEANS: Record<Verdict, string> = {
  deny: "refuses a landing it matches, and the agent is shown this sentence",
  ask: "parks a landing it matches until you answer",
  allow: "lets what it matches land without asking you",
};
const FIRE_DONE: Record<Verdict, string> = { deny: "stopped", ask: "asked about", allow: "let through" };

export type RuleViewOptions = {
  width: number;
  color?: boolean;
  now?: number;
  level?: number;
  /** The rule is retired: when (the day), and whether an active rule holds its id. Absent: it is active. */
  retired?: { retiredAt?: string; clash?: boolean };
  /** Key hints: false for a snapshot (`--once`), where the last block names the command instead. Default true. */
  keys?: boolean;
  /** Why `x` does nothing in this process (the terminal check); the last block says it. */
  blocked?: string;
};

/** Plain words for a day: "2026-11-28 (1d ago)", or the day alone when no age can be told. */
const dayAgo = (at: string, now?: number) => {
  const age = now !== undefined ? ago(at, now) : "?";
  return age === "?" ? clean(day(at)) : `${clean(day(at))} (${age})`;
};

/** What answer wrote the rule: ", answering TDM-8", or ", answering a commit check on main in shop"; "" when unknown. */
function writtenFor(rule: PaneRule, paint: Paint): string {
  const p = rule.provenance;
  if (!p) return "";
  if (p.ticket) return `, answering ${paint("bold", clean(p.ticket))}`;
  if (!p.branch) return "";
  const what = p.from === "staged" ? "a commit check" : p.from === "worktree" ? "an uncommitted-work check" : p.from === "range" ? "a range check" : "a check";
  const repo = rule.repos.length === 1 ? ` in ${paint("repo", clean(rule.repos[0]))}` : "";
  return `, answering ${what} on ${paint("bold", clean(p.branch))}${repo}`;
}

/**
 * The last block of the rule view: what `x` does to this rule, before he
 * presses it. Retire an active rule (and what then happens to what it
 * matches), or bring back a retired one, with the command that does the same
 * from a terminal. Where the key does nothing, why.
 */
function changeBlock(rule: PaneRule, opts: RuleViewOptions, wrap: (text: string, indent: number, max?: number, style?: Style) => string[], paint: Paint): string[] {
  const restoring = !!opts.retired;
  const label = paint("dim", restoring ? "TO BRING BACK" : "TO RETIRE");
  const command = `tandem-mcp rules ${restoring ? "restore" : "drop"} ${clean(rule.id)}`;
  if (opts.retired?.clash) {
    return [label, ...wrap(`An active rule has the id ${clean(rule.id)}, so this one cannot come back until that one is retired.`, 2, 4, "yellow")];
  }
  const target = { action: restoring ? "restore" : "retire", id: rule.id, verdict: rule.verdict, say: rule.say, ...(rule.scope ? { scope: rule.scope } : {}) } as const;
  const lines = [label];
  const keys = opts.keys !== false;
  if (keys && opts.blocked) lines.push(...wrap(`x is off here: ${clean(opts.blocked)}.`, 2, 3, "yellow"));
  else if (keys) lines.push(...wrap(`${paint("bold", "x")} ${restoring ? "brings it back" : "retires it"}, after a ${paint("bold", "y")}.`, 2));
  lines.push(...wrap(ruleConsequence(target), 2, 4));
  lines.push(...wrap(`${keys && !opts.blocked ? "or in a terminal" : "In your own terminal"}: ${command}`, 2, 3, "dim"));
  return lines;
}

/**
 * One rule in full, in labelled blocks like the decision card: the sentence
 * in quotes, the verdict (or, for a retired rule, when it was retired and that
 * it is not enforced), APPLIES, MATCHES, EXAMPLE, WRITTEN, FIRED, and last
 * TO RETIRE or TO BRING BACK: what `x` does, and the command that does it.
 * Every line fits `width`.
 */
export function renderRuleView(rule: PaneRule, opts: RuleViewOptions): string[] {
  const paint = painter(opts.color === true);
  const level = clamp(opts.level ?? 0, 0, RULE_VIEW_LEVELS - 1);
  const inner = Math.max(1, opts.width - 4);
  const wrap = (text: string, indent: number, max = 6, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const label = (text: string) => paint("dim", text);
  const blocks: string[][] = [];

  // The verdict in its colour, and what it does to a landing beside it. Retired: what it did, dim.
  const means = (word: string, style: Style | undefined, text: string) =>
    wrapWords(text, Math.max(1, inner - word.length - 2), 3).map((l, i) => `${i === 0 ? (style ? paint(style, word) : word) : " ".repeat(word.length)}  ${paint("dim", l)}`);
  if (opts.retired) {
    // The file keeps the day only, so the day is all it says.
    const when = opts.retired.retiredAt ? ` on ${clean(day(opts.retired.retiredAt))}` : "";
    blocks.push([
      ...wrap(`"${clean(rule.say)}"`, 0, 6),
      ...wrap(`${paint("yellow", "RETIRED")}${when}. Not enforced: the gate does not read it.`, 0, 3),
      ...means(`was ${rule.verdict}`, "dim", VERDICT_MEANS[rule.verdict]),
    ]);
  } else {
    blocks.push([...wrap(`"${clean(rule.say)}"`, 0, 6, "bold"), ...means(rule.verdict.toUpperCase(), VERDICT_STYLE[rule.verdict], VERDICT_MEANS[rule.verdict])]);
  }

  const repos = rule.repos.map((r) => paint("repo", clean(r)));
  const applies = [...wrap(repos.length ? `in ${listJoin(repos)} only, for every agent` : "in every repo, for every agent", 2)];
  if (rule.paths.length) applies.push(...wrap(`only to ${listJoin(rule.paths.map(clean))}`, 2, 3));
  if (rule.except.length) applies.push(...wrap(`never to ${listJoin(rule.except.map(clean))}`, 2, 3));
  blocks.push([label("APPLIES"), ...applies]);

  blocks.push([label("MATCHES"), ...rule.matches.flatMap((m) => wrap(clean(m), 2, 3))]);

  // As the card shows an added line: the file, then the line, green.
  blocks.push([
    label("EXAMPLE"),
    ...(rule.example.file ? wrap(clean(rule.example.file), 2, 2, "dim") : []),
    ...wrap(`+ ${clean(rule.example.text)}`, 2, 3, "green"),
  ]);

  const p = rule.provenance;
  const now = opts.now;
  blocks.push([
    label("WRITTEN"),
    ...wrap(p ? `by ${clean(p.by)} on ${dayAgo(p.at, now)}${writtenFor(rule, paint)}` : "by hand: the file does not say who or when", 2),
  ]);

  const lastWhen = (at: string) => {
    const age = now !== undefined ? ago(at, now) : "?";
    return age === "?" ? `on ${clean(day(at))}` : `${age} (${clean(day(at))})`;
  };
  const f = rule.lastFire;
  const fired = !rule.hits || !f
    ? ["never yet"]
    : [
        `${plural(rule.hits, "time")}, last ${lastWhen(f.at)}`,
        `last ${FIRE_DONE[f.verdict]} ${f.taskId ? "" : f.from === "worktree" ? "" : f.from === "range" ? "the " : "a "}${paint("bold", clean(fireSubject(f)))}${f.repo ? ` in ${paint("repo", clean(path.basename(f.repo)))}` : ""}`,
      ];
  blocks.push([label("FIRED"), ...fired.flatMap((t) => wrap(t, 2))]);

  blocks.push(changeBlock(rule, opts, wrap, paint));

  const body = blocks.flatMap((b, i) => (i > 0 && level < 1 ? ["", ...b] : b));
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

/**
 * A retired entry that no longer parses as a rule (edited by hand): what it
 * said, as far as it goes, and that it cannot come back from the pane.
 */
function retiredEntryView(r: PaneRetiredRule, opts: RuleViewOptions): string[] {
  const paint = painter(opts.color === true);
  const inner = Math.max(1, opts.width - 4);
  const wrap = (text: string, style?: Style) => wrapWords(text, inner, 4).map((l) => (style ? paint(style, l) : l));
  const when = r.retiredAt ? ` on ${clean(day(r.retiredAt))}` : "";
  const body = [
    ...wrap(r.say ? `"${clean(r.say)}"` : clean(r.id)),
    ...wrap(`${paint("yellow", "RETIRED")}${when}. Not enforced: the gate does not read it.`),
    ...wrap(`This entry is no longer a valid rule, so it cannot be brought back from here. Edit the rules file by hand.`, "dim"),
  ];
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

/** One row of "Your rules" in full: the rule view, for an active rule or a retired one. */
export function renderRuleRowView(row: RuleRow, opts: Omit<RuleViewOptions, "retired">): string[] {
  if (row.kind === "active") return renderRuleView(row.rule, opts);
  const r = row.retired;
  if (!r.rule) return retiredEntryView(r, opts);
  return renderRuleView(r.rule, { ...opts, retired: { ...(r.retiredAt ? { retiredAt: r.retiredAt } : {}), clash: row.clash } });
}

/**
 * The rules section. Without the focus: the heading and the first few active
 * rows. With it: the active rules, then the retired ones under their own dim
 * heading, both narrowed by the filter (a window around the selected row when
 * they do not fit), then the selected rule in full, in `maxLines` lines when
 * given. `selected` indexes the rows the filter leaves, active then retired.
 */
function rulesSection(state: PaneState, opts: RenderOptions, paint: Paint, maxLines = Infinity): string[] {
  const { width } = opts;
  const focused = opts.section === "rules";
  const filter = focused ? clean(opts.ruleFilter) : "";
  const lines = [rulesHeading(state, focused, paint, width, filter)];
  const book = state.rules;
  if (book?.error) {
    lines.push(...wrapWords("The rules file cannot be read, so every landing is refused until it is fixed. What is wrong is at the top.", Math.max(1, width - 2), 3).map((l) => fit(`  ${paint("yellow", l)}`, width)));
    return lines;
  }
  const active = book?.active ?? [];
  const everyRow = ruleList(book);
  if (!everyRow.length) {
    lines.push(fit(`  ${paint("dim", "No rules yet. Each question you answer writes one.")}`, width));
    return lines;
  }
  if (!focused) {
    if (!active.length) {
      lines.push(fit(`  ${paint("dim", `No active rules. ${plural(everyRow.length, "retired rule")}${opts.keys === false ? "" : " · tab here to see them"}`)}`, width));
      return lines;
    }
    const all = active.map((r) => listRowOf({ kind: "active", id: r.id, rule: r }));
    lines.push(...ruleRows(all.slice(0, RULES_SUMMARY_ROWS), all, undefined, width, paint));
    const more = active.length - RULES_SUMMARY_ROWS;
    if (more > 0) lines.push(fit(`  ${paint("dim", `and ${more} more${opts.keys === false ? "" : " · tab here to see them all"}`)}`, width));
    return lines;
  }

  const shown = filterRules(everyRow, filter);
  if (!shown.length) {
    lines.push(fit(`  ${paint("dim", `No rule mentions "${filter}". Esc clears the filter.`)}`, width));
    return lines;
  }
  const list = shown.map(listRowOf);
  const allRows = everyRow.map(listRowOf);
  const selected = clamp(opts.selected ?? 0, 0, shown.length - 1);

  // The list's lines, each with the row it shows (-1: a heading or a note).
  const display: { line: string; row: number }[] = [];
  const firstRetired = shown.findIndex((r) => r.kind === "retired");
  const activeCount = firstRetired < 0 ? shown.length : firstRetired;
  if (!activeCount && !filter) display.push({ line: fit(`  ${paint("dim", "No active rules.")}`, width), row: -1 });
  ruleRows(list.slice(0, activeCount), allRows, list[selected], width, paint).forEach((line, i) => display.push({ line, row: i }));
  if (firstRetired >= 0) {
    const n = shown.length - firstRetired;
    display.push({ line: fit(`  ${paint("dim", `Retired  ${n} · not enforced`)}`, width), row: -1 });
    ruleRows(list.slice(firstRetired), allRows, list[selected], width, paint).forEach((line, i) => display.push({ line, row: firstRetired + i }));
  }

  const now = toMs(opts.now ?? state.readAt);
  const view = (level: number) => [
    "",
    ...renderRuleRowView(shown[selected], {
      width,
      color: opts.color,
      level,
      keys: opts.keys,
      ...(opts.answerBlocked ? { blocked: opts.answerBlocked } : {}),
      ...(Number.isFinite(now) ? { now } : {}),
    }),
  ];
  const room = maxLines - lines.length;
  // A few lines around the selected row are always kept.
  const fewest = Math.min(display.length, 3);
  // Without `ruleFull`: every row, with the view as spacious as still fits. With it (i):
  // the spacious view, with as many rows as still fit. Either way the tight view and
  // the fewest rows when nothing else does.
  const tries: [number, boolean][] = opts.ruleFull
    ? [[0, true], [0, false], [RULE_VIEW_LEVELS - 1, false]]
    : [[0, true], [RULE_VIEW_LEVELS - 1, true], [RULE_VIEW_LEVELS - 1, false]];
  let detail = view(0);
  for (const [level, allLines] of tries) {
    detail = view(level);
    if ((allLines ? display.length : fewest) + detail.length <= room) break;
  }
  const lineRoom = Math.max(fewest, room - detail.length);
  let from = 0;
  let to = display.length;
  if (display.length > lineRoom) {
    // The window holds the selected row; a line each goes to "more above" and "more below" when there are some.
    const at = Math.max(0, display.findIndex((d) => d.row === selected));
    let fitLines = Math.max(1, lineRoom - 1);
    from = clamp(at - Math.floor(fitLines / 2), 0, display.length - fitLines);
    if (from > 0 && from + fitLines < display.length) {
      fitLines = Math.max(1, lineRoom - 2);
      from = clamp(at - Math.floor(fitLines / 2), 0, display.length - fitLines);
    }
    to = from + fitLines;
  }
  const rowsIn = (part: { row: number }[]) => part.filter((d) => d.row >= 0).length;
  const above = rowsIn(display.slice(0, from));
  const below = rowsIn(display.slice(to));
  if (above > 0) lines.push(fit(`  ${paint("dim", `↑ ${above} more`)}`, width));
  lines.push(...display.slice(from, to).map((d) => d.line));
  if (below > 0) lines.push(fit(`  ${paint("dim", `↓ ${below} more`)}`, width));
  lines.push(...detail);
  return lines;
}

function header(state: PaneState, paint: Paint, feed?: "live" | "polling"): string {
  // With no canvas there is no board feed to name.
  const word = feed ? paint("dim", `  ${feed}`) : "";
  if (state.canvas) {
    const name = clean(state.canvas.name) || "canvas";
    return `${paint("bold", "Tandem")}  ${name}${state.canvas.code ? paint("dim", ` · ${clean(state.canvas.code)}`) : ""}${word}`;
  }
  if (state.code) return `${paint("bold", "Tandem")}  ${paint("dim", clean(state.code))}${word}`;
  return `${paint("bold", "Tandem")}  ${paint("dim", "no canvas for this folder")}`;
}

function isEmpty(state: PaneState): boolean {
  const rules = state.rules;
  const hasRules = !!rules && (rules.active.length > 0 || rules.retired.length > 0 || !!rules.error);
  return !state.offline && !waitingCount(state) && !state.working.length && !state.fires.length && !state.problems.length && !hasRules;
}

// ── the screen ──────────────────────────────────────────────────────────────

/**
 * The pane's lines, top to bottom: a header, an offline banner and any file
 * problems, then "Waiting on you", "Working", "Recent" and "Your rules". With
 * `height`, the rules give way to their heading first, then the oldest rule
 * fires, then the screen is cut with a count. With "rules" focused, the rules
 * take the screen and the other sections shrink to their heading lines.
 */
export function renderPane(state: PaneState, opts: RenderOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color === true);
  const lines: string[] = [fit(header(state, paint, opts.feed), width)];

  if (state.offline) {
    const why = clean(state.boardError) || "the board could not be read";
    // Why it is offline is the fix ("Start it: ..."), so it is read in full.
    wrapWords(why, Math.max(1, width - 9), 3).forEach((l, j) => lines.push(fit(`${j === 0 ? paint("red", "OFFLINE") : " ".repeat(7)}  ${l}`, width)));
    lines.push(fit(paint("dim", "Showing local questions and rule fires only."), width));
  }
  // A problem names the file and what in it is wrong (a bad rule by its id): wrapped, not cut.
  for (const p of state.problems) {
    wrapWords(clean(p), Math.max(1, width - 2), 4).forEach((l, j) => lines.push(fit(`${j === 0 ? paint("yellow", "!") : " "} ${l}`, width)));
  }

  if (isEmpty(state)) {
    lines.push("");
    lines.push(fit("Nothing waiting on you, nothing in flight.", width));
    const watching = state.canvas
      ? `Watching ${clean(state.canvas.name) || "the board"}${state.canvas.code ? ` (${clean(state.canvas.code)})` : ""} and your decision questions.`
      : "Watching your decision questions and rule fires. Link a canvas: tandem-mcp init";
    lines.push(fit(paint("dim", watching), width));
    return cut(lines, opts.height, width, paint);
  }

  const working = workingSection(state, opts, paint);
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);

  if (opts.section === "rules") {
    lines.push("", fit(heading("Waiting on you", waitingParts(state).join(" · "), false, paint), width), working[0], recentHeading(state, opts, paint), "");
    lines.push(...rulesSection(state, opts, paint, h === undefined ? Infinity : h - lines.length));
    return cut(lines, h, width, paint);
  }

  const rulesFull = rulesSection(state, opts, paint);
  const rulesShort = [rulesHeading(state, false, paint, width)];
  if (h === undefined) {
    lines.push("", ...waitingSection(state, opts, paint), "", ...working, "", ...recentSection(state, opts, paint, Infinity), "", ...rulesFull);
    return lines;
  }
  // A short screen: the card first. Working, Recent and Your rules shrink to
  // their heading line (while Waiting on you has the focus), then the card
  // leaves blocks out.
  const compact = ["", working[0], recentHeading(state, opts, paint), rulesShort[0]];
  const shrink = (opts.section ?? "waiting") === "waiting" && state.waitingOnYou.questions.length > 0;
  // The lines one Recent row takes, when there is one.
  const need = state.fires.length ? (width < RECENT_ONE_LINE ? 2 : 1) : 0;
  for (let level = 0; level < CARD_LEVELS; level++) {
    const waiting = waitingSection(state, opts, paint, level);
    // Lines left for Recent's rows, with the full rules summary below, else its heading alone.
    const base = h - lines.length - 1 - waiting.length - 1 - working.length - 2 - 1;
    let rules = rulesFull;
    let room = base - rules.length;
    if (room < need) {
      rules = rulesShort;
      room = base - rules.length;
    }
    const last = level === CARD_LEVELS - 1;
    if ((room >= need && (level === 0 || !shrink)) || (!shrink && last)) {
      lines.push("", ...waiting, "", ...working, "", ...recentSection(state, opts, paint, Math.max(1, room)), "", ...rules);
      return cut(lines, h, width, paint);
    }
    if (shrink && (lines.length + 1 + waiting.length + compact.length <= h || last)) {
      // Still a line short at the tightest card: the rules heading goes before the card is cut.
      const tail = lines.length + 1 + waiting.length + compact.length > h ? compact.slice(0, -1) : compact;
      lines.push("", ...waiting, ...tail);
      return cut(lines, h, width, paint);
    }
  }
  return cut(lines, h, width, paint);
}

/** At most `height` lines; the last one says how many were cut. */
function cut(lines: string[], height: number | undefined, width: number, paint: Paint): string[] {
  if (height === undefined) return lines;
  const h = Math.floor(height);
  if (h <= 0) return [];
  if (lines.length <= h) return lines;
  const kept = lines.slice(0, h - 1);
  return [...kept, fit(paint("dim", `… ${lines.length - kept.length} more lines`), width)];
}

/**
 * One short line for a status bar: "2 waiting on you · 3 working · 1 stalled".
 * Zero parts are left out; "" when there is nothing to report. `working`
 * counts the claims still reporting, `stalled` the rest.
 */
export function renderLine(state: PaneState): string {
  const waiting = waitingCount(state);
  const stalled = state.working.filter((r) => r.stalled).length;
  const working = state.working.length - stalled;
  return [
    state.offline ? "board offline" : "",
    waiting ? `${waiting} waiting on you` : "",
    working ? `${working} working` : "",
    stalled ? `${stalled} stalled` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
