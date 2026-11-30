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

import type { Rule } from "../decisions.js";
import type { DecisionQuestion, RuleFire } from "../vcs.js";
import type { PaneMarks } from "./alert.js";
import { matchWords, previewAnswer, ruleScope, rulesNear, type AnswerPreview } from "./answer.js";
import { fireKey, type PaneState, type PaneWorkingRow } from "./state.js";

/** The pane's sections, top to bottom: what `section` can focus. */
export const PANE_SECTIONS = ["waiting", "working", "recent"] as const;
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
  /** The owner's rules, for the question card (CardOptions.rules). Absent: none. */
  rules?: Rule[];
  /** Why the rules file cannot be read (CardOptions.rulesError). */
  rulesError?: string;
  /** Key hints. False for a snapshot (`--once`): no key works there. Default true. */
  keys?: boolean;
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

/** One ticket's open questions, answered together: what the pane shows one at a time. */
export type QuestionCard = {
  taskId: string;
  /** "TDM-8", or the task id's start for a ticket without a number. */
  ref: string;
  title: string;
  /** The repo's folder name, not its path. */
  repo: string;
  /** In the order the questions file holds them. */
  questions: DecisionQuestion[];
};

/** The open questions grouped by ticket, in the order each ticket first asked. */
export function questionCards(questions: DecisionQuestion[]): QuestionCard[] {
  const cards = new Map<string, QuestionCard>();
  for (const q of questions) {
    const key = q.ticket?.taskId || q.id;
    let card = cards.get(key);
    if (!card) {
      card = { taskId: key, ref: clean(ticketRef(q.ticket)), title: clean(q.ticket?.title), repo: clean(repoName(q)), questions: [] };
      cards.set(key, card);
    }
    card.questions.push(q);
  }
  return [...cards.values()];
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
  paint: Paint
): string[] {
  const previews = previewAnswer(targets, { verdict }, rules);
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
  out.push(...wrap(`${paint("dim", "Applies")} ${applies}, for every agent and every later ticket.`, 2));

  const names = saved.map((p) => clean(p.question.about.name));
  if (verdict === "allow") {
    out.push(...wrap(`${paint("dim", "Matches")} ${saved.flatMap((p) => matchWords(p.rule.match)).map(clean).join("; ")}.`, 2));
    if (stuck.length) out.push(...wrap(outranked(stuck), 2));
    else if (others.length) {
      const rest = others.map((q) => clean(q.about.name));
      out.push(...wrap(`${listJoin(rest)} still ${rest.length === 1 ? "waits" : "wait"} on you; this ticket lands once ${rest.length === 1 ? "it is" : "they are"} answered.`, 2));
    } else out.push(...wrap("This ticket lands on its next try.", 2));
  } else {
    out.push(
      ...wrap(
        `This ticket is refused until the agent takes ${listJoin(names)} out, and the agent is shown ${saved.length === 1 ? "this sentence" : "these sentences"}.`,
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
  blocks.push([
    `${paint("bold", "DECISION")} ${paint("cyan", `${at + 1} of ${cards.length}`)}  ${news.map((n) => `${n}  `).join("")}${paint("bold", card.ref)}${card.title ? ` ${card.title}` : ""}`,
    `in ${paint("repo", card.repo)}${age && age !== "?" ? paint("dim", ` · asked ${age}`) : ""}`,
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

  // 3. The agent's reason: all of it, or its first sentence on a short screen.
  const rawReason = card.questions.find((q) => clean(q.reason))?.reason;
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
    blocks.push([`${key("y")}${label("ALLOW", "allow")}${only}`, ...choiceBlock("allow", targets, others, rules, wrap, paint)]);
    blocks.push([`${key("n")}${label("DENY", "deny")}${only}`, ...choiceBlock("deny", targets, others, rules, wrap, paint)]);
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

function waitingSection(state: PaneState, opts: RenderOptions, paint: Paint, level = 0): string[] {
  const { width } = opts;
  const focused = (opts.section ?? "waiting") === "waiting";
  const { questions, proposedEpics } = state.waitingOnYou;
  const loose = looseProposedTasks(state);
  const cards = questionCards(questions);
  const parts = [
    // How many tickets they come from is the card's "n of m".
    questions.length ? plural(questions.length, "question") : "",
    proposedEpics ? `${plural(proposedEpics, "epic")} to approve` : "",
    loose ? `${plural(loose, "task")} to approve` : "",
  ].filter(Boolean);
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
      rules: opts.rules,
      rulesError: opts.rulesError,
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

function recentSection(state: PaneState, opts: RenderOptions, paint: Paint, maxRows: number): string[] {
  const { width } = opts;
  const focused = opts.section === "recent";
  const now = toMs(opts.now ?? state.readAt);
  // Newest first, and only as many as there is room for.
  const fires = [...state.fires].reverse().slice(0, Math.max(0, maxRows));
  const hidden = state.fires.length - fires.length;
  const lines = [fit(heading("Recent", hidden > 0 ? `${hidden} older not shown` : "", focused, paint), width)];
  if (!state.fires.length) {
    lines.push(fit(`  ${paint("dim", "No rule has fired.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, Math.max(0, fires.length - 1)) : -1;
  const ages = fires.map((f) => ago(f.at, now));
  const ageWidth = Math.max(0, ...ages.map((a) => a.length));
  const ruleWidth = Math.min(24, Math.max(0, ...fires.map((f) => visibleWidth(clean(f.ruleId)))));
  // A column for "new" only while a fire on screen has the mark.
  const fresh = new Set(opts.fresh?.fires ?? []);
  const newCol = fires.some((f) => fresh.has(fireKey(f)));
  fires.forEach((f, i) => {
    const row =
      rowMark(i === selected, paint) +
      `${paint("dim", pad(ages[i], ageWidth))}  ` +
      (newCol ? (fresh.has(fireKey(f)) ? `${paint("magenta", "new")}  ` : "     ") : "") +
      `${paint(verdictStyle(f), pad(clean(f.verdict), 5))}  ` +
      `${pad(fit(clean(f.ruleId), ruleWidth), ruleWidth)}  ` +
      `${paint("bold", clean(f.ticketId ?? f.taskId.slice(0, 8)))}` +
      (f.repo ? `  ${paint("dim", clean(path.basename(f.repo)))}` : "");
    lines.push(fit(row, width));
  });
  return lines;
}

const verdictStyle = (f: RuleFire): Style => (f.verdict === "deny" ? "red" : f.verdict === "allow" ? "green" : "yellow");

function header(state: PaneState, paint: Paint): string {
  if (state.canvas) {
    const name = clean(state.canvas.name) || "canvas";
    return `${paint("bold", "Tandem")}  ${name}${state.canvas.code ? paint("dim", ` · ${clean(state.canvas.code)}`) : ""}`;
  }
  if (state.code) return `${paint("bold", "Tandem")}  ${paint("dim", clean(state.code))}`;
  return `${paint("bold", "Tandem")}  ${paint("dim", "no canvas for this folder")}`;
}

function isEmpty(state: PaneState): boolean {
  return !state.offline && !waitingCount(state) && !state.working.length && !state.fires.length && !state.problems.length;
}

// ── the screen ──────────────────────────────────────────────────────────────

/**
 * The pane's lines, top to bottom: a header, an offline banner and any file
 * problems, then "Waiting on you", "Working" and "Recent". With `height`, the
 * oldest rule fires give way first, then the screen is cut with a count.
 */
export function renderPane(state: PaneState, opts: RenderOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color === true);
  const lines: string[] = [fit(header(state, paint), width)];

  if (state.offline) {
    const why = clean(state.boardError) || "the board could not be read";
    // Why it is offline is the fix ("Start it: ..."), so it is read in full.
    wrapWords(why, Math.max(1, width - 9), 3).forEach((l, j) => lines.push(fit(`${j === 0 ? paint("red", "OFFLINE") : " ".repeat(7)}  ${l}`, width)));
    lines.push(fit(paint("dim", "Showing local questions and rule fires only."), width));
  }
  for (const p of state.problems) lines.push(fit(`${paint("yellow", "!")} ${clean(p)}`, width));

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
  if (opts.height === undefined) {
    lines.push("", ...waitingSection(state, opts, paint), "", ...working, "", ...recentSection(state, opts, paint, state.fires.length));
    return lines;
  }
  // A short screen: the card first. Working and Recent shrink to their heading
  // line (while Waiting on you has the focus), then the card leaves blocks out.
  const h = Math.floor(opts.height);
  const compact = ["", working[0], fit(heading("Recent", state.fires.length ? plural(state.fires.length, "rule fire") : "", opts.section === "recent", paint), width)];
  const shrink = (opts.section ?? "waiting") === "waiting" && state.waitingOnYou.questions.length > 0;
  for (let level = 0; level < CARD_LEVELS; level++) {
    const waiting = waitingSection(state, opts, paint, level);
    const room = h - lines.length - 1 - waiting.length - 1 - working.length - 2;
    const last = level === CARD_LEVELS - 1;
    if ((room >= Math.min(1, state.fires.length) && (level === 0 || !shrink)) || (!shrink && last)) {
      lines.push("", ...waiting, "", ...working, "", ...recentSection(state, opts, paint, Math.max(1, room)));
      return cut(lines, h, width, paint);
    }
    if (shrink && (lines.length + 1 + waiting.length + compact.length <= h || last)) {
      lines.push("", ...waiting, ...compact);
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
