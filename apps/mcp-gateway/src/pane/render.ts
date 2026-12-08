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

import { reviewPlan, WARNING_LABEL, WARNING_ORDER, type PlanReview, type TicketReview } from "@agentcanvas/shared/ticket-quality";

import { strongestVerdict, type ProposalReason, type Rule, type Verdict } from "../decisions.js";
import { pairStatecharts, parseStatecharts, renderStatechart, renderStatechartDiff, type Statechart, type StatechartPairing } from "../statechart.js";
import { checkSubject, fromWords, gateSubject, type DecisionQuestion, type GateFrom, type RuleFire } from "../vcs.js";
import type { PaneMarks } from "./alert.js";
import { FLEET_SETTLE_MS, heldWords, launchLogDetail, launchLogLines, launchViews, renderFleet, ticketLaunch, type FleetEvent, type FleetRenderView, type LaunchLogData, type TicketLaunch } from "./fleet.js";
import { paintUsage, usageWords } from "./room.js";
import type { BoardFlash } from "./live.js";
import { watchDetail, watchLines, type WatchData } from "./watch.js";
import { canSaveRules, heldByWords, heldRules, heldSentence, matchWords, previewAnswer, ruleScope, rulesNear, type AnswerPreview, type HeldTicket } from "./answer.js";
import { caughtLine } from "../decisions-cli.js";
import { filterRules, ruleKeys, ruleList, SUGGESTIONS_SHOWN, type RuleRow, type RuleTarget } from "./rules.js";
import { suggestionMatches, type Suggestion } from "../suggest.js";
import { proposalKeys, proposalRows, proposalsElsewhere, proposalView, type PaneProposal } from "./proposed.js";
import { BOX_INSET, ELLIPSIS, FRAME_CHARS, STATE_TONE, box, dot, dropColumns, fit, joinColumns, padTo, painter, rule, spread, visibleWidth, type Color, type Paint, type Tone } from "./theme.js";
import {
  checkNotOnOwnLine,
  doneWhenOf,
  fireKey,
  firstParagraph,
  type PaneRetiredRule,
  type PaneRule,
  type PaneRules,
  type PaneBoardEntry,
  type PaneBoardList,
  type PaneState,
  type PaneTicket,
  type PaneTicketError,
  type PaneTicketRow,
  type PaneWorkingRow,
  type PlanDecisions,
  type PlanEpicRead,
  type PlanHit,
  type PlanRead,
} from "./state.js";
import { POLICY_WORDS, type PolicyOffer } from "./settings.js";
import { planChartLines, planChartParts, progressWords, type PlanChartTicket } from "./appview.js";
import { chartStages, drawStatechart, shortChart, STAGE_LEGEND } from "./chartdraw.js";
import type { StoredAppChart } from "../appchart.js";
import { paneUpdateText } from "../update-check.js";
import { flowLines, flowModel, type FlowTask } from "./flow.js";
import { orderGate, type OrderTask } from "../order.js";

/** The pane's sections, top to bottom: what `section` can focus. */
export const PANE_SECTIONS = ["waiting", "board", "behave", "working", "recent", "rules"] as const;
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
  /** Proposed ticket rows under Waiting on you picked with space, by id: `A` and `X` act on all of them. */
  marked?: string[];
  /** The offer of approve by exception (settings.ts offerFor), as one row under Waiting on you. Absent: not shown. */
  offer?: PolicyOffer;
  /** ANSI colors. Default false. */
  color?: Color;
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
   * fullest, the list giving way to a few rows around the selected one. With
   * "waiting" focused and a proposed rule's row selected there, true (`i`):
   * that proposal in full, in Waiting's place (waitingRuleSection).
   */
  ruleFull?: boolean;
  /** The text "Your rules" is filtered by (the prompt's, while it is typed). Absent or empty: every rule. */
  ruleFilter?: string;
  /** The live screen's board feed, one dim word after the board name: `live` or `polling`. Absent (a snapshot): none. */
  feed?: "live" | "polling";
  /** The Board's selection, filter, folds and open ticket, as keys.ts keeps them. Absent: the default selection, nothing open. */
  board?: BoardRenderView;
  /** Filled in by renderPane for the live screen: how far the open ticket can scroll at this size. */
  layout?: PaneLayout;
  /** A proposed epic's plan, shown in place of the focused section ("waiting" or "board"). Absent: none open. */
  plan?: PlanRenderView;
  /**
   * The live screen's look: the header as one bar, each section in a rounded
   * box, a section shrunk to its heading as one rule line. Default false: the
   * flat lines a snapshot (`--once`) prints.
   */
  frames?: boolean;
  /** Set by renderPane when it draws the sections inside frames: the columns the frame takes, so a section still knows the screen's width. */
  inset?: number;
  /** The live screen's Fleet: the facts it has seen, when each arrived, the selected card. Absent: the state's facts, all history. */
  fleet?: FleetRenderView;
  /** Ticket rows marked for a moment (live.ts createBoardFlashes), by ticket id: drawn for FLEET_SETTLE_MS after they arrived. Absent: none. */
  flashes?: ReadonlyMap<string, BoardFlash>;
  /** An agent's session open over the Fleet (watch.ts): drawn in the Fleet's place while Working has the focus. Absent: none. */
  watch?: { data: WatchData; scroll: number };
  /** A launched process's log open over the Fleet (fleet.ts launchLogLines): drawn in the Fleet's place while Working has the focus. Absent: none. */
  launchLog?: { data: LaunchLogData; scroll: number };
  /**
   * "Behaviour": the machines of one plan drawn on the main view, one at a
   * time (behaveSection). The live screen always passes it; absent (a
   * snapshot, an older caller): the section is not drawn.
   */
  behave?: BehaveRenderView;
  /**
   * The number keys' meaning now (keys.ts numberKeys), and so which headings
   * show their number, dim, before the name: `sections`, each section's
   * heading (1 Waiting to 6 Rules); `plan`, each block head of the plan open
   * in full. Absent (a snapshot, or a number meaning something else): none.
   */
  numbers?: "sections" | "plan";
  /**
   * Set by renderPane on the main column when the side column (SIDE_BLOCKS)
   * is drawn beside it: a section the side column shows is its heading line
   * here unless it has the focus, and the two-column screen is not used.
   */
  side?: boolean;
  /**
   * Set by renderPane on the main view when the strip (stripLines) is drawn
   * under it: Recent and a Fleet shrunk to its heading are not drawn here, and
   * Behaviour only as its machine, never as its heading line alone.
   */
  strip?: boolean;
  /** The terminal's rows, the footer's included: the strip's size goes by them. Absent: `height`. */
  screenRows?: number;
};

/** What renderPane reports back about the frame it drew. */
export type PaneLayout = {
  /** With a ticket open on the Board (or from a plan): the largest scroll that still shows its last line. */
  ticketScrollMax?: number;
  /** The Fleet drawn needs another frame soon (fleet.ts fleetNeedsTick): a spinner, or a line settling; or a Board row is marked. */
  fleetTick?: boolean;
  /** The header's activity strip changes in this many ms (a bucket ages out). Absent: it is empty and waits for an event. */
  wakeInMs?: number;
  /** With a session open over the Fleet: the largest scroll that still moves its view. */
  watchScrollMax?: number;
  /** With a launched process's log open over the Fleet: the largest scroll that still moves its view. */
  launchLogScrollMax?: number;
  /** With a document tab open (`d`): the largest scroll that still means something (docs.ts noteSelection). */
  docScrollMax?: number;
  /** With a document tab open: the selected note, the one `e` edits. */
  docNoteId?: string;
  /** With the settings open (`s`): the largest scroll that still moves the view. */
  settingsScrollMax?: number;
  /** With the app chart open (`c`): the largest scroll of its diagram, or of a ticket opened from its legend. */
  appScrollMax?: number;
  /** With the repos open (`v`): the largest scroll of the selected repo's "In this repo now". */
  reposScrollMax?: number;
  /**
   * With a plan open at a landmark, or at its top taller than the view: how
   * many lines of that block are still below the view (`more`), and how far
   * one j scrolls (`step`, one line). j scrolls through the block before it
   * moves on (keys.ts withPlanBlock). At the top also `into`, the scroll the
   * screen drew, kept within the top's lines.
   */
  planBlock?: { more: number; step: number; into?: number };
  /** With Behaviour focused: the largest scroll that still shows the machine's last line (0 when it fits). */
  behaveScrollMax?: number;
  /** With a question card under Waiting on one column: how much of it was left out (CARD_LEVELS) and whether the screen cut it. */
  card?: { level: number; cut: boolean };
};

// ── width and color ─────────────────────────────────────────────────────────

// The palette, the colour depth and the width helpers live in theme.ts; these
// names are what every call site here has always painted with.
type Style = Tone;
export { fit, visibleWidth };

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
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));

export function toMs(t: Date | number | string | undefined): number {
  if (t instanceof Date) return t.getTime();
  if (typeof t === "number") return t;
  return t ? Date.parse(t) : NaN;
}

/** "just now", "4m ago", "2h ago", "3d ago"; "?" when either time is unreadable. */
export function ago(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return "?";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// ── counts ──────────────────────────────────────────────────────────────────

/** Proposed tasks NOT under a proposed epic, and not held back (those are cards): one approval each. */
function looseProposedTasks(state: PaneState): number {
  const listed = state.waitingOnYou.proposedTickets;
  if (listed) return listed.filter((t) => !t.held).length;
  const underEpics = state.epics
    .filter((e) => e.state === "proposed")
    .reduce((n, e) => n + (e.counts.proposed ?? 0), 0);
  return Math.max(0, state.waitingOnYou.proposedTasks - underEpics);
}

/** Things the owner has to act on: questions, held-back decisions (one per epic, or per ticket), epics to approve, loose tasks to approve. */
function waitingCount(state: PaneState): number {
  return state.waitingOnYou.questions.length + heldEntries(state).length + state.waitingOnYou.proposedEpics + looseProposedTasks(state) + (state.rules?.proposed?.length ?? 0);
}

/** Proposed tickets that asked for their own approval: the proposal check held them back. */
const heldCount = (state: PaneState): number => (state.waitingOnYou.proposedTickets ?? []).filter((t) => t.held).length;

/**
 * The held-back tickets as their cards show them, in the order the board
 * lists them: each with the reasons worked out again on the board read
 * (state.ts `withHeldReasons`) and the repo they were worked out against.
 */
export function heldTickets(state: PaneState): HeldTicket[] {
  return (state.waitingOnYou.proposedTickets ?? [])
    .filter((t) => t.held)
    .map((t) => ({
      id: t.id,
      ref: clean(ticketRef({ taskId: t.id, ticketId: t.ticketId })),
      title: clean(t.title),
      body: t.body ?? "",
      ...(state.repoRoot ? { repo: state.repoRoot } : {}),
      ...(state.heldReasons?.[t.id] ? { reasons: state.heldReasons[t.id] } : {}),
    }));
}

/** The held-back tickets of one epic, as their one card shows them. */
export type HeldGroup = {
  epicId: string;
  title: string;
  /** The epic's state word, as the server sent it. */
  state: string;
  /** The first paragraph of the epic's body, when the board read has it. */
  intro?: string;
  tickets: HeldTicket[];
};

/** One held-back decision: a ticket by itself, or every held-back ticket of one epic. */
export type HeldEntry = { kind: "ticket"; ticket: HeldTicket } | { kind: "epic"; group: HeldGroup };

/**
 * The held-back tickets as the decisions the owner makes: two or more under
 * one epic on the board are ONE entry, answered by approving that epic (the
 * server then releases every proposed ticket under it); any other is its own.
 * In board order, a group where its first ticket is.
 */
export function heldEntries(state: PaneState): HeldEntry[] {
  const listed = (state.waitingOnYou.proposedTickets ?? []).filter((t) => t.held);
  if (!listed.length) return [];
  const cards = new Map(heldTickets(state).map((t) => [t.id, t]));
  const epics = new Map(state.epics.map((e) => [e.id, e]));
  const under = new Map<string, HeldTicket[]>();
  for (const t of listed) {
    if (!t.epicId || !epics.has(t.epicId)) continue;
    under.set(t.epicId, [...(under.get(t.epicId) ?? []), cards.get(t.id)!]);
  }
  const out: HeldEntry[] = [];
  const done = new Set<string>();
  for (const t of listed) {
    const group = t.epicId ? under.get(t.epicId) : undefined;
    if (!group || group.length < 2) {
      out.push({ kind: "ticket", ticket: cards.get(t.id)! });
      continue;
    }
    if (done.has(t.epicId!)) continue;
    done.add(t.epicId!);
    const e = epics.get(t.epicId!)!;
    const intro = state.tickets?.epics.find((x) => x.id === e.id)?.intro;
    out.push({ kind: "epic", group: { epicId: e.id, title: clean(e.title), state: clean(e.state), ...(intro ? { intro } : {}), tickets: group } });
  }
  return out;
}

// ── sections ────────────────────────────────────────────────────────────────

const repoName = (q: DecisionQuestion) => path.basename(q.repo || "") || q.repo || "?";
const ticketRef = (t: { taskId: string; ticketId?: string }) => t.ticketId ?? t.taskId.slice(0, 8);

/**
 * One ticket's open questions, answered together: what the pane shows one at a
 * time. A question from `tdmcli check` has no ticket: its card is the open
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
 * for loose tickets whose ids could not be read, and cannot. A `rule` row is a
 * rule an agent proposed (proposed.ts): `a` saves it, `x` dismisses it.
 */
export type ApprovalRow =
  | { kind: "epic"; id: string; title: string; /** Its tickets still proposed. */ proposed: number; /** Their refs, when the asker has them: a held-back epic's card, which lists them. */ refs?: string[] }
  | { kind: "ticket"; id: string; /** "TDM-7", or the id's start. */ ref: string; title: string; /** Assigned to the owner: an agent proposed it for him. */ yours?: true }
  | { kind: "count"; count: number }
  | { kind: "rule"; /** The proposed rule's id. */ id: string; proposal: PaneProposal };

/** The rows of the waiting section that j/k move over, top to bottom: the proposed rules (right under the questions), then the proposed epics, then the loose tickets. */
export function approvalRows(state: PaneState): ApprovalRow[] {
  const rows: ApprovalRow[] = (state.rules?.proposed ?? []).map((proposal) => ({ kind: "rule", id: proposal.rule.id, proposal }));
  for (const e of state.epics) if (e.state === "proposed") rows.push({ kind: "epic", id: e.id, title: clean(e.title), proposed: e.counts.proposed ?? 0 });
  const listed = state.waitingOnYou.proposedTickets;
  if (listed) {
    for (const t of listed.filter((x) => !x.held).slice(0, PANE_TICKETS_SHOWN)) rows.push({ kind: "ticket", id: t.id, ref: clean(ticketRef({ taskId: t.id, ticketId: t.ticketId })), title: clean(t.title), ...(t.yours ? { yours: true as const } : {}) });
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
  says.forEach((say, i) => lines.push(!parts.length && i === 0 ? `${who} hit a rule: "${say}"` : `Rule: "${say}"`));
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
  color?: Color;
  /** Tickets whose card holds a question the owner has not had on screen yet. */
  fresh?: string[];
  /**
   * The owner's rules, as the rules file holds them: what the choices preview
   * their rules against (an existing rule can outrank an answer) and what
   * "Rules near this" lists. Absent: none.
   */
  rules?: Rule[];
  /** Why the rules file cannot be read: then no answer can be saved, and the choices say so. */
  rulesError?: string;
  /** Key letters and the navigation line. False for a snapshot (`--once`), where no key works. Default true. */
  keys?: boolean;
  /**
   * The card is drawn in the live pane while another section has the focus, so
   * none of its keys work: no key letters, and the last line says to tab here.
   */
  elsewhere?: boolean;
  /** How much the card leaves out to fit a short screen: 0 (nothing) to CARD_LEVELS - 1. */
  level?: number;
  /** What "asked 4m ago" is measured from (ms). Absent: no age. */
  now?: number;
  /** How many cards are in the one sequence the owner flips through (landing questions, then held-back tickets). Default: `cards.length`. */
  of?: number;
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
  blocks: ["block", "blocks"],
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

/** Where a question's thing is: "src/pane/render.ts:3542", or the file alone. */
const placeOf = (q: DecisionQuestion) => clean(q.about.line ? `${q.about.file}:${q.about.line}` : q.about.file);

/** What a question is about, as the card names it: the place of a line a line pattern caught, else the thing's name. */
const shownName = (q: DecisionQuestion) => (caughtLine(q) ? placeOf(q) : clean(q.about.name));

/** At most `width` columns of `text`, cut at the start, so a path keeps its file name and line number. */
function cutStart(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  return `${ELLIPSIS}${text.slice(text.length - Math.max(0, width - 1))}`;
}

/**
 * `y` (allow) and `n` (deny) on a landing card: this one landing, and no rule.
 * The answer is kept on the question and holds for this ticket and this diff only.
 */
function onceBlock(
  verdict: "allow" | "deny",
  others: DecisionQuestion[],
  wrap: (text: string, indent: number, max?: number, style?: Style) => string[],
  card: QuestionCard
): string[] {
  const check = !!card.check;
  if (verdict === "deny") return wrap(check ? "Refuses this diff at the next check. No rule is saved." : "Refuses this landing. No rule is saved.", 2);
  const out = wrap(check ? "Lets this diff through the next check. No rule is saved." : "Lets this landing through. No rule is saved.", 2);
  if (others.length) {
    const rest = others.map(shownName);
    const then = check ? "the next check passes" : "this ticket lands";
    out.push(...wrap(`${listJoin(rest)} still ${rest.length === 1 ? "waits" : "wait"}; ${then} once ${rest.length === 1 ? "it is" : "they are"} answered.`, 2));
  }
  return out;
}

/** One choice's block, built from the rules `previewAnswer` says the answer would write. */
function choiceBlock(
  verdict: "allow" | "deny",
  targets: DecisionQuestion[],
  others: DecisionQuestion[],
  rules: Rule[],
  wrap: (text: string, indent: number, max?: number, style?: Style) => string[],
  paint: Paint,
  card: QuestionCard,
  level = 0
): string[] {
  const previews = previewAnswer(targets, { verdict }, rules);
  // A ticketless card: no ticket lands or is refused, the next check passes or is refused.
  const check = card.check;
  const saved = previews.filter((p): p is AnswerPreview & { rule: Rule } => !!p.rule);
  const stuck = previews.filter((p) => !p.rule).map((p) => shownName(p.question));
  const out: string[] = [];
  const outranked = (names: string[]) =>
    `An existing rule outranks any rule this answer can write for ${listJoin(names)}, so ${names.length === 1 ? "it" : "they"} would still wait. Edit the rules file by hand.`;
  if (!saved.length) return wrap(outranked(stuck), 2);

  // A short screen: the sentences on as few lines as fit, then only how many and where.
  if (level >= 3) {
    const scope = [...new Set(saved.map((p) => ruleScope(p.rule) ?? ""))];
    const where = scope.length === 1 ? (scope[0] ? ` in ${paint("repo", clean(scope[0]))} only` : " in every repo") : "";
    const count = saved.length === 1 ? "Saves a rule" : `Saves ${saved.length} rules`;
    if (level >= 5) return wrap(`${count}${where}.`, 2, 1);
    return wrap(`${count}${where}: ${saved.map((p) => `"${clean(p.rule.say)}"`).join(" ")}`, 2, 2);
  }

  out.push(...wrap(saved.length === 1 ? "Saves this rule:" : `Saves ${saved.length} rules:`, 2));
  for (const p of saved) out.push(...wrap(`"${clean(p.rule.say)}"`, 4));

  // Where: one line when every rule has the same scope, else each scope with its names.
  const scopes = new Map<string, string[]>();
  for (const p of saved) {
    const s = ruleScope(p.rule) ?? "";
    scopes.set(s, [...(scopes.get(s) ?? []), shownName(p.question)]);
  }
  const where = (s: string) => (s ? `in ${paint("repo", clean(s))} only` : "in every repo");
  const applies =
    scopes.size === 1
      ? where([...scopes.keys()][0])
      : listJoin([...scopes].map(([s, names]) => `${where(s)} (${listJoin(names)})`));
  out.push(...wrap(`${paint("dim", "Applies")} ${applies}, for every agent and every later ${check ? "check and ticket" : "ticket"}.`, 2));

  const names = saved.map((p) => shownName(p.question));
  // Only range checks: no commit and no turn waits on it, the range is checked again.
  const rangesOnly = !!check?.from.length && check.from.every((f) => f.kind === "range");
  const nextCheck = rangesOnly
    ? `The next check of ${listJoin(check!.from.map((f) => clean(f.range ?? "the range")))} passes.`
    : "The next check passes: the commit goes through, or the agent's turn can end.";
  if (verdict === "allow") {
    out.push(...wrap(`${paint("dim", "Matches")} ${saved.flatMap((p) => matchWords(p.rule.match)).map(clean).join("; ")}.`, 2));
    if (stuck.length) out.push(...wrap(outranked(stuck), 2));
    else if (others.length) {
      const rest = others.map(shownName);
      const then = check ? "the next check passes" : "this ticket lands";
      out.push(...wrap(`${listJoin(rest)} still ${rest.length === 1 ? "waits" : "wait"}; ${then} once ${rest.length === 1 ? "it is" : "they are"} answered.`, 2));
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
  const paint = painter(opts.color);
  const keys = opts.keys !== false && !opts.elsewhere;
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
    // CODE: about code that exists, a landing or a check. A held-back ticket's card says PLAN.
    `${paint("bold", "CODE DECISION")} ${paint("cyan", `${at + 1} of ${Math.max(cards.length, opts.of ?? 0)}`)}  ${news.map((n) => `${n}  `).join("")}${subject}`,
    card.check ? `${checkedWords(card)}${waited}` : `in ${paint("repo", card.repo)}${waited}`,
  ]);

  // 2. What is new: kind, name and file:line in aligned columns, the added line under each.
  const several = card.questions.length > 1;
  const kinds = card.questions.map((q) => kindName(q)[0]);
  const kindWidth = Math.max(...kinds.map(visibleWidth));
  const numWidth = several ? String(card.questions.length).length + 2 : 0;
  const lead = 2 + numWidth; // the mark, then the number
  // A line a line pattern caught is named by its place, file and line number, with the whole line under it:
  // the fragment the pattern matched names nothing.
  const caught = card.questions.map(caughtLine);
  const names = card.questions.map((q) => clean(q.about.name));
  const named = names.filter((_, i) => !caught[i]);
  // The names are what is being decided: they keep their width, and the file is cut first.
  const nameWidth = Math.min(Math.max(8, inner - lead - kindWidth - 2 - 2 - 8), Math.max(0, ...named.map(visibleWidth)));
  const wheres = card.questions.map(placeOf);
  // When a file:line does not fit beside its name, every file goes on its own line under the name.
  const below = wheres.some((w, i) => !caught[i] && lead + kindWidth + 2 + nameWidth + 2 + visibleWidth(w) > inner);
  const allCaught = caught.every(Boolean);
  const heading = allCaught ? "CAUGHT" : "NEW";
  const count = allCaught ? `${card.questions.length} lines` : `${card.questions.length} things`;
  const what = [label(several ? `${heading}  ${count}` : heading)];
  card.questions.forEach((q, i) => {
    const mark = opts.picked === i ? paint("cyan", "› ") : "  ";
    const num = several ? pad(paint("bold", String(i + 1)), numWidth) : "";
    if (caught[i]) {
      const room = Math.max(1, inner - lead - kindWidth - 2);
      what.push(`${mark}${num}${pad(kinds[i], kindWidth)}  ${paint("name", cutStart(wheres[i], room))}`);
      const added = clean(q.about.text);
      if (added) what.push(`${" ".repeat(lead + kindWidth + 2)}${paint("green", fit(`+ ${added}`, room))}`);
      const say = clean(q.about.say);
      if (say) what.push(...wrap(`${paint("dim", `rule ${clean(q.about.ruleId)}`)} "${say}"`, lead + kindWidth + 2, 3));
      return;
    }
    const name = paint("name", below ? fit(names[i], nameWidth) : pad(fit(names[i], nameWidth), nameWidth));
    what.push(`${mark}${num}${pad(kinds[i], kindWidth)}  ${name}${below ? "" : `  ${paint("dim", wheres[i])}`}`);
    if (below) what.push(...wrap(wheres[i], lead + kindWidth + 2, 2, "dim"));
    const added = clean(q.about.text);
    if (added) what.push(...wrap(`+ ${added}`, lead + kindWidth + 2, 2, "green"));
    const say = clean(q.about.say);
    if (say) what.push(...wrap(`${paint("dim", "asked by rule")} "${say}"`, lead + kindWidth + 2, 3));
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
      const lines = [label("RULES NEAR THIS")];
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
  const only = picked ? paint("dim", `  ${shownName(picked)} only`) : "";
  if (opts.answerBlocked && keys) {
    blocks.push(wrap(`Answering is off here: ${clean(opts.answerBlocked)}. Answer from the owner's terminal.`, 0, 3, "yellow"));
  } else if (opts.rulesError) {
    blocks.push(wrap(`No answer can be saved: the rules file cannot be read. ${clean(opts.rulesError)}`, 0, 4, "yellow"));
  } else {
    // y and n: this one landing, no rule. Y and N save a rule, listed only where one can be saved: not outranked
    // by an existing rule, and never built from a fragment of a line a line pattern caught.
    const saveAllow = canSaveRules(targets, "allow", rules);
    const saveDeny = canSaveRules(targets, "deny", rules);
    blocks.push([`${key("y")}${label("ALLOW ONCE", "allow")}${only}`, ...onceBlock("allow", others, wrap, card)]);
    if (saveAllow) blocks.push([`${key("Y")}${label("ALLOW, SAVE A RULE", "allow")}${only}`, ...choiceBlock("allow", targets, others, rules, wrap, paint, card, level)]);
    blocks.push([`${key("n")}${label("DENY", "deny")}${only}`, ...onceBlock("deny", others, wrap, card)]);
    if (saveDeny) blocks.push([`${key("N")}${label("DENY, SAVE A RULE", "deny")}${only}`, ...choiceBlock("deny", targets, others, rules, wrap, paint, card, level)]);
    if (saveAllow || saveDeny) blocks.push([`${key("enter")}${label("OWN WORDS", "bold")}`, ...wrap("The typed text becomes the rule's sentence, word for word.", 2)]);
  }

  // 7. Navigation, on the card's last line.
  const body = blocks.flatMap((b, i) => (i > 0 && level < 5 ? ["", ...b] : b));
  const away = opts.answerBlocked ? `Answering is off here: ${clean(opts.answerBlocked)}.` : "Tab here to answer it.";
  if (opts.elsewhere) body.push(...(level < 5 ? [""] : []), ...wrap(away, 0, 3, "dim"));
  else if (!keys) body.push(...(level < 5 ? [""] : []), paint("dim", "Answer it in the live pane: tdmcli pane"));
  else if (level < 6) {
    const nav = (k: string, what: string) => `${paint("bold", k)} ${paint("dim", what)}`;
    const n = card.questions.length;
    const parts = [
      Math.max(cards.length, opts.of ?? 0) > 1 ? nav("←/→", "next decision") : "",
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

/** The trip in a few words: the rule's id and sentence, or the detector's finding by kind; `the epic's text` first for a trip in the epic. */
function trippedWords(r: ProposalReason & { epic?: true }): string {
  const lead = r.epic ? "the epic's text, " : "";
  if (r.source === "rule") return `${lead}rule ${clean(r.ruleId ?? "?")}: "${clean(r.say)}"`;
  const kindWords = r.kind === "dependency" ? "a new dependency" : r.kind === "datastore" ? "a new datastore or service" : r.kind === "env" ? "a new secret" : `a new ${clean(r.kind)}`;
  return `${lead}names ${kindWords}: ${clean(r.name)}${r.ruleId ? `, rule ${clean(r.ruleId)}` : ""}`;
}

/**
 * HELD BY, the lead of a held decision (TDM-97): the rule or detector that
 * held it and its verdict, the sentence in quotes, then the ticket (or the
 * epic) and the line of its text that matched. The trips after the first are
 * one line each, at most `others`, then a count. Empty for no trip.
 */
function heldByLines(
  trips: { trip: { source?: string; kind?: string; ruleId?: string; say?: string; reason?: string; verdict: string; text: string }; who: string }[],
  width: number,
  paint: Paint,
  opts: { short?: boolean; others?: number } = {}
): string[] {
  if (!trips.length) return [];
  const [{ trip, who }, ...rest] = trips;
  const inner = Math.max(1, width);
  const wrap = (text: string, indent: number, max: number, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const verdict = paint(trip.verdict === "deny" ? "deny" : "ask", trip.verdict);
  const head = fit(`${paint("bold", "HELD BY")}  ${clean(heldByWords(trip))} (${verdict})`, inner);
  const said = `"${clean(heldSentence(trip))}"`;
  const line = clean(trip.text);
  if (opts.short) return [head, fit(`  ${paint("bold", who)}  ${line ? `"${line}"` : said}`, inner)];
  const shown = rest.slice(0, opts.others ?? 3);
  return [
    head,
    ...wrap(said, 2, 4),
    ...(line ? wrap(`${who} matched "${line}"`, 2, 4) : [fit(`  ${paint("bold", who)}`, inner)]),
    ...shown.map((x) => fit(`  ${paint("dim", "also")} ${paint("bold", x.who)}  ${clean(heldByWords(x.trip))} (${x.trip.verdict})`, inner)),
    ...(rest.length > shown.length ? [fit(`  ${paint("dim", `+${rest.length - shown.length} more`)}`, inner)] : []),
  ];
}

/** The plain kind word for what the repo already has of a detector's kind. */
const HAS_WORDS: Record<string, string> = { dependency: "packages", datastore: "services or datastores", env: "secrets" };

/** Lines of a body as the card shows them: blank runs kept to one, the rest wrapped. */
function bodyExcerpt(body: string, width: number, max: number): string[] {
  const lines = body.split(/\r?\n/).map((l) => clean(l));
  const out: string[] = [];
  for (const l of lines) {
    if (!l && (!out.length || out[out.length - 1] === "")) continue;
    out.push(...(l ? wrapWords(l, width, 4) : [""]));
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.length > max ? [...out.slice(0, max - 1), cutAtWord(`${out[max - 1]} ${ELLIPSIS}`, width)] : out;
}

/**
 * A held-back ticket's card, in the landing card's form: the heading (PLAN,
 * which of the sequence, the ticket), HELD BY (each rule id and sentence or
 * detector finding with the line of ticket text it was found in), what the
 * repo already has, then the choices: y approve (a confirm, then a second
 * y), n reject (the prompt for a reason), and Y and N, which also save a rule
 * per thing (`heldRules`, so the sentence shown is the one saved). When
 * nothing can be worked out again, it says the ticket asked for approval and
 * shows its body. `level` leaves blocks out to fit, as the landing card; from
 * level 5 the things that tripped and the rule sentences shrink to a line
 * each and a count, so a short screen never cuts the choices.
 */
export function renderHeldCard(t: HeldTicket, opts: CardOptions & { at: number; of: number }): string[] {
  const { width } = opts;
  const paint = painter(opts.color);
  const keys = opts.keys !== false && !opts.elsewhere;
  const level = clamp(opts.level ?? 0, 0, CARD_LEVELS - 1);
  const inner = Math.max(1, width - 4);
  const wrap = (text: string, indent: number, max = 12, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const label = (text: string, style: Style = "dim") => paint(style, text);
  const blocks: string[][] = [];
  const repo = t.repo ? path.basename(t.repo) : "";
  const fresh = (opts.fresh ?? []).includes(t.id) ? `${paint("magenta", "new")}  ` : "";

  // 1. The heading: TICKET DECISION, so y reads as "let the work start", not "let the code land".
  blocks.push([
    `${paint("bold", "TICKET DECISION")} ${paint("cyan", `${opts.at + 1} of ${opts.of}`)}  ${fresh}${paint("bold", t.ref)}${t.title ? ` ${t.title}` : ""}`,
    `held back before any work${repo ? ` · in ${paint("repo", clean(repo))}` : ""} · nothing is written yet`,
  ]);

  // 2. Each thing that tripped, with the line of the ticket it was found in. On a short screen each is one line, then the
  // first two and a count: the choices under it stay on screen (i shows every one in full).
  const reasons = t.reasons ?? [];
  if (reasons.length) {
    const lines = [label(reasons.length > 1 ? `HELD BY  ${reasons.length} things` : "HELD BY")];
    const listed = level < 6 ? reasons : reasons.slice(0, 2);
    for (const r of listed) {
      const verdict = r.verdict === "deny" ? paint("deny", "deny") : `${paint("ask", "ask")} `;
      const said = level < 5 ? wrapWords(trippedWords(r), Math.max(1, inner - 8), 3) : [fit(trippedWords(r), Math.max(1, inner - 8))];
      lines.push(`  ${verdict}  ${said[0] ?? ""}`, ...said.slice(1).map((l) => `        ${l}`));
      if (clean(r.text) && level < 5) lines.push(...wrap(`in "${clean(r.text)}"`, 8, level < 4 ? 2 : 1, "dim"));
    }
    if (listed.length < reasons.length) lines.push(`  ${paint("dim", `+${reasons.length - listed.length} more`)}`);
    blocks.push(lines);
  } else {
    blocks.push([
      label("HELD BY"),
      ...wrap("It asked for approval, and nothing in the rules or this repo gives the reason now: the rules may have changed since, or this pane is not in its repo.", 2, 4),
    ]);
    const body = bodyExcerpt(t.body, Math.max(1, inner - 2), level < 2 ? 10 : 4);
    if (body.length) blocks.push([label("THE TICKET"), ...body.map((l) => `  ${l}`)]);
  }

  // 3. What the repo already has of each detector kind.
  if (level < 1) {
    const has = new Map<string, string[]>();
    for (const r of reasons) if (r.source === "detector" && r.has) has.set(HAS_WORDS[r.kind] ?? clean(r.kind), r.has.map(clean).filter(Boolean));
    if (has.size) {
      const lines = [label("ALREADY IN THIS REPO")];
      for (const [kind, list] of has) lines.push(...wrap(list.length ? `${kind} (${list.length}): ${list.join(", ")}` : `${kind}: none yet`, 2, 2));
      blocks.push(lines);
    }
  }

  // 4. The choices: y and n answer this ticket alone; Y and N also save a rule per thing.
  const key = (k: string) => (keys ? `${paint("bold", k)}  ` : "");
  const rules = opts.rules ?? [];
  if (opts.answerBlocked && keys) {
    blocks.push(wrap(`Answering is off here: ${clean(opts.answerBlocked)}. Answer from the owner's terminal, or on the board.`, 0, 3, "yellow"));
  } else {
    const choice = (k: string, word: string, style: Style, what: string) =>
      level < 3 ? [`${key(k)}${label(word, style)}`, ...wrap(what, 2)] : [`${key(k)}${label(word, style)}`];
    blocks.push([
      ...choice("y", "APPROVE", "allow", `${t.ref} goes to the ready queue and an agent can start it. No rule is saved.`),
      ...choice("n", "REJECT", "deny", `Asks for a reason; the agent that proposed ${t.ref} gets it back with it. No rule is saved.`),
    ]);
    const allow = heldRules(t, "allow", undefined, rules);
    const names = listJoin(allow.names.map(clean));
    if (allow.rules.length && !opts.rulesError) {
      // On a short screen the sentences go first (one, then none, with a count), then N's account: Y and N keep their line.
      const sentences = level < 5 ? allow.rules : level < 6 ? allow.rules.slice(0, 1) : [];
      const unshown = allow.rules.length - sentences.length;
      blocks.push([
        `${key("Y")}${label("APPROVE, ALWAYS ALLOW", "allow")}`,
        ...wrap(`Approves ${t.ref} and saves ${allow.rules.length === 1 ? "this rule" : `${allow.rules.length} rules`}, in ${paint("repo", clean(repo))} only${sentences.length ? ":" : "."}`, 2),
        ...sentences.flatMap((r) => wrap(`"${clean(r.say)}"`, 4, 2)),
        ...(sentences.length && unshown ? [`    ${paint("dim", `+${unshown} more`)}`] : []),
        ...(level < 2 ? wrap(`A later ticket that names ${names} is not held back for it.`, 2) : []),
      ]);
      blocks.push([
        `${key("N")}${label("REJECT, ALWAYS DENY", "deny")}`,
        ...(level < 5 ? wrap(`Asks for a reason, rejects ${t.ref}, and saves the reason as a deny rule for ${names} in ${paint("repo", clean(repo))}.`, 2) : []),
        ...(level < 2 ? wrap("A later ticket that names it is held back, and its landing refused with that reason.", 2) : []),
      ]);
    } else if (reasons.length && level < 4) {
      const why = opts.rulesError ? "the rules file cannot be read" : !t.repo ? "this pane is not in the ticket's repo" : "an existing rule outranks any rule the pane can write";
      blocks.push(wrap(`No "always" answer here: ${why}.`, 0, 2, "dim"));
    }
  }

  // 5. Navigation, as the landing card.
  const body = blocks.flatMap((b, i) => (i > 0 && level < 5 ? ["", ...b] : b));
  if (opts.elsewhere) body.push(...(level < 5 ? [""] : []), ...wrap(opts.answerBlocked ? `Answering is off here: ${clean(opts.answerBlocked)}.` : "Tab here to answer it.", 0, 3, "dim"));
  else if (!keys) body.push(...(level < 5 ? [""] : []), paint("dim", "Answer it in the live pane: tdmcli pane"));
  else if (level < 6) {
    const nav = (k: string, what: string) => `${paint("bold", k)} ${paint("dim", what)}`;
    const parts = [opts.of > 1 ? nav("←/→", "next decision") : "", nav("i", "details")].filter(Boolean);
    body.push(...(level < 5 ? [""] : []), parts.join(paint("dim", " · ")));
  }
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), width));
}

/** Why one held-back ticket of a group waits, in a few words: what tripped, else that its proposer asked. */
function heldWhy(t: HeldTicket, paint: Paint): string {
  const reasons = t.reasons ?? [];
  if (!reasons.length) return paint("dim", "its proposer asked");
  const r = reasons[0];
  const verdict = r.verdict === "deny" ? paint("deny", "deny") : paint("ask", "ask");
  return `${verdict} ${trippedWords(r)}${reasons.length > 1 ? paint("dim", ` +${reasons.length - 1} more`) : ""}`;
}

/**
 * The card for every held-back ticket of one epic: ONE decision. The heading
 * (PLAN, which of the sequence, the epic), what the epic is for, each ticket
 * with why it waits, then the one choice: y approves the epic, which releases
 * them all. One ticket is approved or rejected by itself in the plan (`i`).
 * `level` leaves lines out to fit, as the other cards.
 */
export function renderHeldGroupCard(g: HeldGroup, opts: CardOptions & { at: number; of: number }): string[] {
  const { width } = opts;
  const paint = painter(opts.color);
  const keys = opts.keys !== false && !opts.elsewhere;
  const level = clamp(opts.level ?? 0, 0, CARD_LEVELS - 1);
  const inner = Math.max(1, width - 4);
  const wrap = (text: string, indent: number, max = 12, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const label = (text: string, style: Style = "dim") => paint(style, text);
  const n = g.tickets.length;
  const fresh = g.tickets.some((t) => (opts.fresh ?? []).includes(t.id)) ? `${paint("magenta", "new")}  ` : "";
  const blocks: string[][] = [];

  // 1. The heading: the epic, not a ticket. Then, in the same block, the trip before the plan (TDM-97): the rule or
  // detector, the sentence, the ticket and the line it matched.
  const trips = g.tickets.flatMap((t) => (t.reasons ?? []).map((r) => ({ trip: r, who: r.epic ? "the epic" : t.ref, key: `${r.epic ? "" : t.id}:${r.source}:${r.ruleId ?? r.kind}:${r.name}` })));
  const once = trips.filter((x, i) => trips.findIndex((y) => y.key === x.key) === i);
  blocks.push([
    `${paint("bold", "EPIC DECISION")} ${paint("cyan", `${opts.at + 1} of ${opts.of}`)}  ${fresh}${paint("bold", g.title || g.epicId.slice(0, 8))}`,
    `${plural(n, "ticket")} held back before any work · the epic is ${g.state || "?"} · nothing is written yet`,
    ...(once.length && level < 6 ? heldByLines(once, inner, paint, { short: level >= 4, others: level < 2 ? 3 : 1 }) : []),
  ]);

  // 2. What the epic is for, in its own words.
  if (g.intro && level < 4) {
    const said = bodyExcerpt(g.intro, Math.max(1, inner - 2), level < 2 ? 6 : 2);
    if (said.length) blocks.push([label("DESCRIPTION"), ...said.map((l) => `  ${l}`)]);
  }

  // 3. Each ticket and why it waits. A short screen lists fewer and counts the rest.
  const shown = level < 1 ? n : level < 3 ? Math.min(n, 8) : level < 5 ? Math.min(n, 3) : 0;
  const refWidth = Math.max(0, ...g.tickets.map((t) => visibleWidth(t.ref)));
  const lines = [label(`HELD BACK  ${plural(n, "ticket")}`)];
  for (const t of g.tickets.slice(0, shown)) {
    lines.push(fit(`  ${paint("bold", pad(t.ref, refWidth))}  ${t.title}`, inner));
    if (level < 3) lines.push(fit(`  ${" ".repeat(refWidth)}  ${heldWhy(t, paint)}`, inner));
  }
  const refs = (list: HeldTicket[]) => listJoin(list.map((t) => t.ref));
  if (shown < n) lines.push(`  ${paint("dim", shown ? `+${n - shown} more: ${refs(g.tickets.slice(shown))}` : refs(g.tickets))}`);
  blocks.push(lines.map((l) => fit(l, inner)));

  // 4. The one choice.
  const key = (k: string) => (keys ? `${paint("bold", k)}  ` : "");
  if (opts.answerBlocked && keys) {
    blocks.push(wrap(`Answering is off here: ${clean(opts.answerBlocked)}. Answer from the owner's terminal, or on the board.`, 0, 3, "yellow"));
  } else {
    blocks.push([
      `${key("y")}${label("APPROVE THE EPIC", "allow")}`,
      ...(level < 3 ? wrap(`Approves the epic: ${n === 1 ? "its ticket goes" : `all ${n} go`} to the ready queue and agents can start them. No rule is saved.`, 2) : []),
      ...(level < 4 ? wrap(`To approve or reject one ticket by itself, open the epic (${keys ? "i" : "in the live pane"}) and use A or X on it.`, 2, 2, "dim") : []),
    ]);
  }

  // 5. Navigation, as the other cards.
  const body = blocks.flatMap((b, i) => (i > 0 && level < 5 ? ["", ...b] : b));
  if (opts.elsewhere) body.push(...(level < 5 ? [""] : []), ...wrap(opts.answerBlocked ? `Answering is off here: ${clean(opts.answerBlocked)}.` : "Tab here to answer it.", 0, 3, "dim"));
  else if (!keys) body.push(...(level < 5 ? [""] : []), paint("dim", "Answer it in the live pane: tdmcli pane"));
  else if (level < 6) {
    const nav = (k: string, what: string) => `${paint("bold", k)} ${paint("dim", what)}`;
    const parts = [opts.of > 1 ? nav("←/→", "next decision") : "", nav("i", "the epic")].filter(Boolean);
    body.push(...(level < 5 ? [""] : []), parts.join(paint("dim", " · ")));
  }
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), width));
}

/**
 * A section's heading: two blank columns, the title in bold, the detail dim.
 * The focus has no mark of its own: the section's frame takes the accent, so
 * the row cursor stays the one `›` on screen. `focused` is kept for callers.
 */
export function heading(title: string, detail: string, _focused: boolean, paint: Paint, num?: number): string {
  return `  ${numberMark(num, paint)}${paint("bold", title)}${detail ? `  ${paint("dim", detail)}` : ""}`;
}

/** A heading's number key, dim, and a space before the name; none without one. */
function numberMark(num: number | undefined, paint: Paint): string {
  return num ? `${paint("dim", String(num))} ` : "";
}

/** The number key of `section`'s heading while number keys jump to sections (RenderOptions `numbers`): its place in PANE_SECTIONS. */
function sectionNum(opts: RenderOptions, section: PaneSection): number | undefined {
  return opts.numbers === "sections" ? PANE_SECTIONS.indexOf(section) + 1 : undefined;
}

export function rowMark(selected: boolean, paint: Paint): string {
  return selected ? paint("cyan", "› ") : "  ";
}

/**
 * The line under the approval rows: the key, when a row here can be approved
 * from the pane; else "Approve on the board.", with the reason when the
 * terminal check is what refuses.
 */
function approveHint(rows: ApprovalRow[], blocked: string | undefined, keys: boolean, paint: Paint, focused: boolean, selected?: ApprovalRow): string {
  const approvable = rows.some((r) => r.kind === "epic" || r.kind === "ticket");
  if (!keys) return paint("dim", "Approve on the board.");
  if (approvable && blocked) return paint("dim", `Approve on the board. Approving here is off: ${clean(blocked)}.`);
  if (!approvable) return paint("dim", "Approve on the board.");
  // `A` only works with this section focused: elsewhere the hint says how to get here.
  if (!focused) return paint("dim", "tab: approve one, or approve on the board");
  if (selected?.kind === "epic") return `${paint("bold", "A")} ${paint("dim", "approves the selected one, after a y ·")} ${paint("bold", "i")} ${paint("dim", "opens it in full")}`;
  if (selected?.kind === "ticket") return `${paint("bold", "A")} ${paint("dim", "approves the selected one, after a y ·")} ${paint("bold", "space")} ${paint("dim", "picks several")}`;
  return `${paint("bold", "A")} ${paint("dim", "approves the selected one, after a y · or approve on the board")}`;
}

/** Lines of its description under a proposed epic's row in "Waiting". */
const EPIC_ROW_INTRO_LINES = 2;

/** The held-back count: `3 held back`, and with tickets grouped under their epic, `1 epic with 17 held back`. */
function heldPart(state: PaneState): string {
  const entries = heldEntries(state);
  const plans = entries.filter((e) => e.kind === "epic");
  const alone = entries.length - plans.length;
  const grouped = plans.reduce((sum, e) => sum + (e.kind === "epic" ? e.group.tickets.length : 0), 0);
  return [plans.length ? `${plural(plans.length, "epic")} with ${grouped} held back` : "", alone ? `${alone} held back` : ""].filter(Boolean).join(" · ");
}

/** What the waiting section counts: questions, rules proposed, epics to approve, loose tickets to approve. Zero parts left out. */
function waitingParts(state: PaneState): string[] {
  const { questions, proposedEpics } = state.waitingOnYou;
  const loose = looseProposedTasks(state);
  const rules = state.rules?.proposed?.length ?? 0;
  return [
    // How many tickets they come from is the card's "n of m".
    questions.length ? plural(questions.length, "question") : "",
    heldPart(state),
    rules ? `${plural(rules, "rule")} proposed` : "",
    proposedEpics ? `${plural(proposedEpics, "epic")} to approve` : "",
    loose ? `${plural(loose, "task")} to approve` : "",
  ].filter(Boolean);
}

/** The settings' words for the offer, kept here so render.ts needs settings.ts for types only. */
const OFFER_TITLE = "Approve by exception";
const OFFER_SENTENCE = "agents start at once, and a ticket waits only when it trips a rule or names something new.";

/**
 * The offer of approve by exception, under Waiting on you: what it does, then
 * its keys where they work (focused, keys on, not refused here).
 */
function offerLines(_offer: PolicyOffer, opts: RenderOptions, paint: Paint, focused: boolean, ruleSelected = false): string[] {
  const inner = Math.max(1, opts.width - 4);
  const words = wrapWords(`${OFFER_TITLE}: ${OFFER_SENTENCE}`, inner, 3);
  const lines = words.map((l, i) => fit(`  ${i === 0 ? `${paint("cyan", "◆")} ${paint("bold", l.slice(0, OFFER_TITLE.length))}${l.slice(OFFER_TITLE.length)}` : `  ${l}`}`, opts.width));
  // With a proposed rule selected, `x` dismisses that rule (keys.ts), not this.
  const keys =
    opts.keys === false
      ? paint("dim", "s then P in the live pane changes the policy.")
      : !focused
        ? paint("dim", "tab: switch this board, or hide this")
        : opts.answerBlocked
          ? paint("dim", `Switching here is off: ${clean(opts.answerBlocked)}.`)
          : ruleSelected
            ? `${paint("bold", "P")} ${paint("dim", "switches to it, after auto is typed")}`
            : `${paint("bold", "P")} ${paint("dim", "switches to it, after auto is typed ·")} ${paint("bold", "x")} ${paint("dim", "hides this")}`;
  return [...lines, fit(`    ${keys}`, opts.width)];
}

function waitingSection(state: PaneState, opts: RenderOptions, paint: Paint, level = 0): string[] {
  const { width } = opts;
  const focused = (opts.section ?? "waiting") === "waiting";
  const rows = approvalRows(state);
  const selected = focused ? clamp(opts.selected ?? 0, 0, Math.max(0, rows.length - 1)) : -1;
  const pick = rows[selected];
  // The offer goes last, under everything that waits on the owner now.
  const offer = opts.offer ? offerLines(opts.offer, opts, paint, focused, pick?.kind === "rule") : [];
  const cards = questionCards(state.waitingOnYou.questions);
  const parts = waitingParts(state);
  // Picks count only for rows still listed (a read may have taken one away before the keys catch up).
  const listedIds = new Set(rows.flatMap((r) => (r.kind === "ticket" ? [r.id] : [])));
  const marked = new Set((opts.marked ?? []).filter((id) => listedIds.has(id)));
  const picked = marked.size ? paint("ask", `${marked.size} picked`) : "";
  // The picks first: on a narrow column the heading is cut from the end.
  const lines = [fit(heading("Waiting", [picked, ...parts].filter(Boolean).join(" · "), focused, paint, sectionNum(opts, "waiting")), width)];
  if (!parts.length) {
    lines.push(fit(`  ${paint("dim", "Nothing.")}`, width), ...offer);
    return lines;
  }
  const now = toMs(opts.now ?? state.readAt);
  // One sequence: the landing questions first (they hold work in flight), then the held-back tickets.
  const held = heldEntries(state);
  const of = cards.length + held.length;
  const at = of ? clamp(opts.card ?? 0, 0, of - 1) : 0;
  const cardOpts: CardOptions = {
    width,
    card: at,
    picked: opts.picked,
    answerBlocked: opts.answerBlocked,
    color: opts.color,
    fresh: opts.fresh?.cards,
    rules: opts.rules ?? state.rules?.rules,
    rulesError: opts.rulesError ?? state.rules?.error,
    keys: opts.keys,
    // Focused elsewhere, the card's keys do nothing: drawn without them.
    ...(opts.keys !== false && !focused ? { elsewhere: true } : {}),
    level,
    ...(Number.isFinite(now) ? { now } : {}),
    of,
  };
  if (at < cards.length) lines.push(...renderCard(cards, cardOpts));
  else if (held.length) {
    const entry = held[at - cards.length];
    const heldOpts = { ...cardOpts, fresh: opts.fresh?.board, at, of };
    lines.push(...(entry.kind === "epic" ? renderHeldGroupCard(entry.group, heldOpts) : renderHeldCard(entry.ticket, heldOpts)));
  }
  // The rows below the card are what j/k select in this section: the proposed rules first, drawn by proposed.ts.
  // A plan or ticket that rang (Alerts) is marked `new` until a key is pressed.
  const freshRow = (id: string) => (opts.fresh?.board.includes(id) ? `${paint("magenta", "new")}  ` : "");
  // While any ticket is picked, each ticket row says whether it is: a filled dot in the accent, or a hollow one.
  const pickMark = (r: ApprovalRow) => (!marked.size ? "" : r.kind !== "ticket" ? "  " : marked.has(r.id) ? `${paint("ask", "●")} ` : `${paint("dim", "○")} `);
  const proposals = rows.flatMap((r) => (r.kind === "rule" ? [r.proposal] : []));
  lines.push(...proposalRows(proposals, selected, width, paint, (on) => rowMark(on, paint) + (marked.size ? "  " : ""), marked.size ? 4 : 2));
  rows.forEach((r, i) => {
    if (r.kind === "rule") return;
    const mark = rowMark(i === selected, paint) + pickMark(r);
    if (r.kind === "epic") {
      lines.push(fit(`${mark}${paint("dim", "epic")}  ${freshRow(r.id)}${r.title || r.id}${r.proposed ? paint("dim", `  ${plural(r.proposed, "task")}`) : ""}`, width));
      // What it is for, under its title: the start of its description, so the row is never a title alone. `i` opens the plan.
      const intro = clean(state.tickets?.epics.find((e) => e.id === r.id)?.intro ?? "");
      if (intro) lines.push(...wrapWords(intro, Math.max(1, width - 10), EPIC_ROW_INTRO_LINES).map((l) => fit(`        ${paint("dim", l)}`, width)));
    } else if (r.kind === "ticket") {
      // A ticket an agent proposed for the owner himself says so: approving it puts it in his todos, not the agents' queue.
      lines.push(fit(`${mark}${paint("dim", r.yours ? "todo" : "task")}  ${freshRow(r.id)}${paint("bold", r.ref)}  ${r.title}${r.yours ? paint("dim", "  for the owner") : ""}`, width));
    } else {
      lines.push(fit(`${mark}${paint("dim", "task")}  ${plural(r.count, "task")} outside an epic`, width));
    }
  });
  const hidden = (state.waitingOnYou.proposedTickets?.filter((t) => !t.held).length ?? 0) - PANE_TICKETS_SHOWN;
  if (hidden > 0) lines.push(fit(`  ${paint("dim", `and ${hidden} more`)}`, width));
  const keysHere = focused && opts.keys !== false && !opts.answerBlocked;
  if (keysHere && marked.size) {
    // With picks, `A` and `X` act on all of them.
    const n = marked.size;
    lines.push(fit(`  ${paint("bold", "A")} ${paint("dim", `approves the ${n} picked ·`)} ${paint("bold", "X")} ${paint("dim", `rejects ${n === 1 ? "it" : "them"}, with one reason`)}`, width));
    lines.push(fit(`  ${paint("bold", "space")} ${paint("dim", "picks or un-picks ·")} ${paint("bold", "esc")} ${paint("dim", "drops every pick")}`, width));
    return [...lines, ...offer];
  }
  // A proposed rule selected: its keys. Else the approval rows' hint, when there are any.
  const approvals = rows.filter((r) => r.kind !== "rule");
  if (pick?.kind === "rule" && opts.keys !== false) lines.push(fit(`  ${proposalKeys(pick.proposal, opts.answerBlocked, paint)}`, width));
  else if (approvals.length) lines.push(fit(`  ${approveHint(approvals, opts.answerBlocked, opts.keys !== false, paint, focused, pick)}`, width));
  // `X` where it works: focused, keys on, answering not blocked, and an epic or ticket selected.
  if (keysHere && (pick?.kind === "epic" || pick?.kind === "ticket")) {
    lines.push(fit(`  ${paint("bold", "X")} ${paint("dim", "rejects the selected one, with a reason, after a y")}`, width));
  }
  return [...lines, ...offer];
}

/** The proposed rule `i` opened under Waiting: Waiting focused, `ruleFull`, no plan open there, and that rule's row selected. */
function waitingRuleOpen(state: PaneState, opts: RenderOptions): PaneProposal | undefined {
  if ((opts.section ?? "waiting") !== "waiting" || !opts.ruleFull || opts.plan) return undefined;
  const rows = approvalRows(state);
  const row = rows[clamp(opts.selected ?? 0, 0, Math.max(0, rows.length - 1))];
  return row?.kind === "rule" ? row.proposal : undefined;
}

/**
 * Waiting with a proposed rule open in full (`i` on its row): the heading, the
 * proposed rules' rows, then the selected one's full view (proposed.ts
 * `proposalView`, the view the Rules section drew), spacious when it fits in
 * `maxLines`, else tight; the other rows give way to the selected one before
 * the view is cut.
 */
function waitingRuleSection(state: PaneState, opts: RenderOptions, paint: Paint, open: PaneProposal, maxLines = Infinity): string[] {
  const { width } = opts;
  const proposals = approvalRows(state).flatMap((r) => (r.kind === "rule" ? [r.proposal] : []));
  const selected = Math.max(0, proposals.indexOf(open));
  const head = fit(heading("Waiting", waitingParts(state).join(" · "), true, paint, sectionNum(opts, "waiting")), width);
  const list = proposalRows(proposals, selected, width, paint, (on) => rowMark(on, paint));
  const view = (level: number) => ["", ...proposalView(open, { width, color: opts.color, level, keys: opts.keys, ...(opts.answerBlocked ? { blocked: opts.answerBlocked } : {}) })];
  let detail = view(0);
  if (1 + list.length + detail.length > maxLines) detail = view(RULE_VIEW_LEVELS - 1);
  const rows = 1 + list.length + detail.length <= maxLines ? list : [list[selected]];
  return [head, ...rows, ...detail];
}

function workingSection(state: PaneState, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  const focused = opts.section === "working";
  const rows = state.working;
  const stalled = rows.filter((r) => r.stalled).length;
  const live = rows.length - stalled;
  const detail = [live ? `${live} working` : "", stalled ? `${stalled} stalled` : ""].filter(Boolean).join(" · ");
  const lines = [fit(heading("Working", detail, focused, paint, sectionNum(opts, "working")), width)];
  if (!rows.length) {
    lines.push(fit(`  ${paint("dim", state.reading ? "Reading the board…" : state.offline ? "Unknown: the board is offline." : "Nothing in flight.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, rows.length - 1) : -1;
  const refWidth = Math.max(...rows.map((r) => visibleWidth(clean(workingRef(r)))));
  const holderWidth = Math.min(18, Math.max(...rows.map((r) => visibleWidth(clean(r.holder)))));
  // Held minutes, quiet minutes from 5 and `slow` (fleet.ts `heldWords`); an older server's board: the minutes alone.
  const held = rows.map((r) => heldWords(r, paint));
  const minWidth = Math.max(...held.map(visibleWidth));
  rows.forEach((r, i) => {
    const note = clean(r.lastProgress);
    const isNew = opts.fresh?.working.includes(r.taskId) ? paint("magenta", "new") + "  " : "";
    const mark = isNew + (r.stalled ? paint("yellow", "stalled") + "  " : "");
    const what = [clean(r.title), note ? paint("dim", note) : r.stalled ? paint("dim", "no report") : ""].filter(Boolean).join(paint("dim", " · "));
    const row =
      rowMark(i === selected, paint) +
      `${paint("bold", pad(clean(workingRef(r)), refWidth))}  ` +
      `${pad(fit(clean(r.holder), holderWidth), holderWidth)}  ` +
      `${pad(held[i], minWidth)}  ` +
      mark +
      what;
    lines.push(fit(row, width));
  });
  return lines;
}

const workingRef = (r: PaneWorkingRow) => r.ticketId ?? r.taskId.slice(0, 8);

/** The Fleet as a section, drawn: its heading, the cards, what was left out, and whether it animates. */
type FleetSection = { lines: string[]; footer?: string; cards: number; animating: boolean };

/**
 * The live screen's Fleet (fleet.ts), where Working is on a snapshot: its
 * heading with the counts, then one card per agent. `maxRows`: the rows its box
 * may take, borders included; when not even one card line fits, the heading
 * alone. `fill`: the Fleet takes the screen and its cards grow.
 */
function fleetSection(state: PaneState, opts: RenderOptions, paint: Paint, maxRows?: number, fill = false, share = false): FleetSection {
  const focused = opts.section === "working";
  const at = toMs(opts.now ?? state.readAt);
  const draw = renderFleet(state, {
    width: opts.width,
    ...(maxRows !== undefined ? { maxRows: maxRows - 2 } : {}),
    now: Number.isFinite(at) ? at : Date.parse(state.readAt),
    paint,
    fill,
    share,
    // The selected card's border takes the accent only while the Fleet has the focus.
    view: { ...opts.fleet, selected: focused ? opts.fleet?.selected : undefined },
  });
  // A keeper that needs the owner is said first, in the warning colour, so a narrow heading keeps it (fleet.ts `alert`).
  const num = sectionNum(opts, "working");
  const said = draw.alert ? `${heading("Fleet", "", focused, paint, num)}  ${paint("yellow", draw.alert)}${draw.detail ? paint("dim", ` · ${draw.detail}`) : ""}` : heading("Fleet", draw.detail, focused, paint, num);
  const head = fit(said, opts.width);
  // A launched process with no card is a row of the Fleet as a card is: the section is not empty with one.
  const rows = draw.rows ?? 0;
  if (!draw.cards && !rows) {
    const why = state.reading ? "Reading the board…" : state.offline ? "Unknown: the board is offline." : "No agent has worked on this board in the last 30 minutes.";
    return { lines: [head, fit(`  ${paint("dim", why)}`, opts.width)], cards: 0, animating: false };
  }
  if (!draw.lines.length) return { lines: [head], cards: draw.cards + rows, animating: false };
  return { lines: [head, ...draw.lines], ...(draw.more ? { footer: paint("dim", `and ${draw.more} more`) } : {}), cards: draw.cards + rows, animating: draw.animating };
}

/**
 * An agent's session open over the Fleet, as a section in `maxRows` rows
 * (borders included, as fleetSection counts them): its heading, then the
 * watch's lines (watch.ts). Reports how far it can scroll in `opts.layout`.
 */
function watchSection(opts: RenderOptions, paint: Paint, maxRows: number | undefined): string[] {
  const w = opts.watch!;
  const head = fit(heading("Session", watchDetail(w.data, w.scroll), true, paint), opts.width);
  const rows = maxRows === undefined ? 40 : Math.max(1, maxRows - 2);
  const body = watchLines(w.data, { width: opts.width, rows, scroll: w.scroll, paint });
  if (opts.layout) opts.layout.watchScrollMax = body.scrollMax;
  return [head, ...body.lines];
}

/**
 * A launched process's log open over the Fleet, as a section in `maxRows` rows
 * (borders included, as fleetSection counts them): its heading, then the
 * log's lines (fleet.ts). Reports how far it can scroll in `opts.layout`.
 */
function launchLogSection(state: PaneState, opts: RenderOptions, paint: Paint, maxRows: number | undefined): string[] {
  const log = opts.launchLog!;
  const head = fit(heading("Log", launchLogDetail(log.data, log.scroll), true, paint), opts.width);
  const rows = maxRows === undefined ? 40 : Math.max(1, maxRows - 2);
  const at = toMs(opts.now ?? state.readAt);
  const view = launchViews(state, Number.isFinite(at) ? { now: at } : {}).find((v) => v.launch.name === log.data.name);
  const body = launchLogLines(log.data, { width: opts.width, rows, scroll: log.scroll, paint, ...(view ? { view } : {}) });
  if (opts.layout) opts.layout.launchLogScrollMax = body.scrollMax;
  return [head, ...body.lines];
}

/** What is open over the Fleet while Working has the focus, drawn in its place: a launched process's log, or an agent's session. Undefined: the Fleet itself. */
function overFleet(state: PaneState, opts: RenderOptions, paint: Paint): ((o: RenderOptions, maxRows: number | undefined) => string[]) | undefined {
  if (opts.section !== "working") return undefined;
  if (opts.launchLog) return (o, maxRows) => launchLogSection(state, o, paint, maxRows);
  if (opts.watch) return (o, maxRows) => watchSection(o, paint, maxRows);
  return undefined;
}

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

/** A ticket the server failed for going quiet (TDM-66), as Recent lists it: `TDM-7 stopped: no report for 30m`. */
export type RecentStop = { taskId: string; ticketId?: string; title: string; at: string; minutes: number; holder?: string };

/** One Recent row: a landing or a check (its rule fires), or a ticket stopped for going quiet. */
export type RecentEntry = { kind: "landing"; row: RecentRow } | { kind: "stopped"; stop: RecentStop };

/** The tickets on the board the server failed for going quiet, newest first: when it last wrote one is when it stopped it. */
function recentStops(state: Pick<PaneState, "tickets">): RecentStop[] {
  const all = [...(state.tickets?.epics ?? []).flatMap((e) => e.tickets), ...(state.tickets?.loose ?? [])];
  return all
    .filter((t) => t.state === "failed" && t.stopped)
    .map((t) => ({
      taskId: t.id,
      ...(t.ticketId ? { ticketId: t.ticketId } : {}),
      title: t.title,
      at: t.updatedAt ?? "",
      minutes: t.stopped!.minutes,
      ...(t.stopped!.holder ? { holder: t.stopped!.holder } : {}),
    }))
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}

/**
 * Recent's rows, newest first: the landings and checks the rules fired on
 * (`recentRows`) and the tickets stopped for going quiet, by time. A board with
 * no stopped ticket lists exactly `recentRows`.
 */
export function recentEntries(state: Pick<PaneState, "fires" | "tickets">): RecentEntry[] {
  const landings = recentRows(state.fires);
  const stops = recentStops(state);
  if (!stops.length) return landings.map((row) => ({ kind: "landing", row }));
  const out: RecentEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < landings.length || j < stops.length) {
    const takeStop = j < stops.length && (i >= landings.length || (Date.parse(stops[j].at) || 0) >= (Date.parse(landings[i].at) || 0));
    out.push(takeStop ? { kind: "stopped", stop: stops[j++] } : { kind: "landing", row: landings[i++] });
  }
  return out;
}

/** Recent's counts: "3 landings", "2 checks", "1 landing · 2 checks", "1 stopped". */
function recentCount(entries: RecentEntry[]): string {
  const rows = entries.flatMap((e) => (e.kind === "landing" ? [e.row] : []));
  const stopped = entries.length - rows.length;
  const checks = rows.filter((r) => !r.taskId).length;
  const landings = rows.length - checks;
  return [landings ? plural(landings, "landing") : "", checks ? plural(checks, "check") : "", stopped ? `${stopped} stopped` : ""].filter(Boolean).join(" · ");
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
  return fit(heading("Recent", recentCount(recentEntries(state)), opts.section === "recent", paint, sectionNum(opts, "recent")), opts.width);
}

function recentSection(state: PaneState, opts: RenderOptions, paint: Paint, maxLines: number, oneLine = false): string[] {
  const { width } = opts;
  const focused = opts.section === "recent";
  const now = toMs(opts.now ?? state.readAt);
  const all = recentEntries(state);
  // The screen's width decides it, not the frame's inside; `oneLine` (the strip): one line a row at any width.
  const twoLines = !oneLine && width + (opts.inset ?? 0) < RECENT_ONE_LINE;
  // Newest first, and only as many as there is room for.
  const entries = all.slice(0, Math.max(1, Math.floor(maxLines / (twoLines ? 2 : 1))));
  const hidden = all.length - entries.length;
  const lines = [fit(heading("Recent", hidden > 0 ? `${hidden} older not shown` : "", focused, paint, sectionNum(opts, "recent")), width)];
  if (!all.length) {
    lines.push(fit(`  ${paint("dim", "No rule has fired.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, entries.length - 1) : -1;
  const ages = entries.map((e) => ago(e.kind === "landing" ? e.row.at : e.stop.at, now));
  const ageWidth = Math.max(0, ...ages.map((a) => a.length));
  const rows = entries.flatMap((e) => (e.kind === "landing" ? [e.row] : []));
  const refWidth = Math.max(0, ...rows.map((r) => visibleWidth(clean(fireSubject(r)))));
  const repoWidth = Math.min(16, Math.max(0, ...rows.map((r) => visibleWidth(r.repo ? clean(path.basename(r.repo)) : ""))));
  // A column for "new" only while a row on screen has the mark; a row is new when any of its fires is.
  const fresh = new Set(opts.fresh?.fires ?? []);
  const isNew = entries.map((e) => e.kind === "landing" && e.row.fires.some((f) => fresh.has(fireKey(f))));
  const newCol = isNew.some(Boolean);
  const wordWidth = Math.max(0, ...rows.map((r) => OUTCOME_WORD[r.outcome].length));
  entries.forEach((entry, i) => {
    const lead = rowMark(i === selected, paint) + `${paint("dim", pad(ages[i], ageWidth))}  ` + (newCol ? "     " : "");
    if (entry.kind === "stopped") {
      // A ticket the server failed for going quiet: one line, in plain words, its title after when there is room.
      const s = entry.stop;
      const said = `${paint("bold", clean(s.ticketId ?? s.taskId.slice(0, 8)))} ${paint("failed", "stopped")}: no report for ${s.minutes}m`;
      const title = clean(s.title);
      lines.push(fit(`${lead}${said}${title ? paint("dim", `  ${title}`) : ""}`, width));
      return;
    }
    const r = entry.row;
    const ref = clean(fireSubject(r));
    const repo = r.repo ? clean(path.basename(r.repo)) : "";
    const loud = r.outcome !== "allow";
    // One rule: its sentence. Several: an allow says how many; a refusal or an ask quotes the first and counts the rest.
    const n = r.deciding.length;
    const what =
      n === 1 ? ruleWords(state.rules, r.deciding[0]) : loud ? `${ruleWords(state.rules, r.deciding[0])} and ${n - 1} more` : `by ${n} rules`;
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
      `${loud ? paint("bold", pad(ref, refWidth)) : pad(ref, refWidth)}` +
      (repoWidth ? `  ${paint("repo", pad(fit(repo, repoWidth), repoWidth))}` : "");
    if (!twoLines) lines.push(fit(`${head}  ${tail(width - visibleWidth(head) - 2)}`, width));
    else {
      lines.push(fit(head.trimEnd(), width));
      lines.push(fit(`${" ".repeat(RECENT_INDENT)}${tail(width - RECENT_INDENT)}`, width));
    }
  });
  return lines;
}

// ── Rules ───────────────────────────────────────────────────────────────────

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
function rulesHeading(state: PaneState, focused: boolean, paint: Paint, width: number, filter = "", num?: number): string {
  const book = state.rules;
  const title = `  ${numberMark(num, paint)}${paint("bold", "Rules")}`;
  if (!book) return fit(title, width);
  if (book.error) return fit(`${title}  ${paint("yellow", "cannot be read")}`, width);
  const f = clean(filter);
  if (focused && f) {
    const all = ruleList(book, state.suggestions);
    const left = filterRules(all, f).length;
    return fit(`${title}  ${paint("cyan", `filter: ${f}`)}${paint("dim", ` · ${left} of ${all.length}`)}`, width);
  }
  const count = (v: Verdict) => book.active.filter((r) => r.verdict === v).length;
  const parts = (["deny", "ask", "allow"] as const)
    .filter((v) => count(v))
    .map((v) => paint(v === "deny" ? "red" : v === "ask" ? "yellow" : "green", `${count(v)} ${v}`));
  if (book.proposed?.length) parts.unshift(paint("accent", `${book.proposed.length} proposed`));
  const suggested = Math.min(state.suggestions?.length ?? 0, SUGGESTIONS_SHOWN);
  if (suggested) parts.push(paint("dim", `${suggested} suggested`));
  if (book.retired.length) parts.push(paint("dim", `${book.retired.length} retired`));
  if (book.elsewhere) parts.push(paint("dim", `${book.elsewhere} in other repos`));
  return fit(`${title}${parts.length ? `  ${parts.join(paint("dim", " · "))}` : ""}`, width);
}

/** What one row of the list shows, active, suggested or retired. */
type ListRow = { verdict?: Verdict; say: string; scope?: string; hits?: number; retired: boolean; suggested?: true };

const listRowOf = (row: RuleRow): ListRow => {
  if (row.kind === "active") return { verdict: row.rule.verdict, say: row.rule.say, scope: row.rule.scope, hits: row.rule.hits, retired: false };
  if (row.kind === "suggested") return { verdict: "ask", say: row.suggestion.rule.say, scope: ruleScope(row.suggestion.rule), retired: false, suggested: true };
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
  const hitsWidth = Math.max(0, ...all.filter((r) => !r.retired && !r.suggested).map((r) => hitsWord(r.hits ?? 0).length));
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
      : r.suggested
        ? `${paint("dim", verdict)}  ${pad(quoted, sayWidth)}  ${paint("dim", scope)}`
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
  ask: "parks a landing it matches until it is answered",
  allow: "lets a landing it matches through without asking",
};
const FIRE_DONE: Record<Verdict, string> = { deny: "stopped", ask: "asked about", allow: "let through" };

export type RuleViewOptions = {
  width: number;
  color?: Color;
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

/** What `x` acts on in this rule's view: retiring it, or bringing a retired one back. */
const viewTarget = (rule: PaneRule, opts: RuleViewOptions): RuleTarget => ({
  action: opts.retired ? "restore" : "retire",
  id: rule.id,
  verdict: rule.verdict,
  say: rule.say,
  ...(rule.scope ? { scope: rule.scope } : {}),
});

/**
 * The lines directly under a rule's verdict line: the keys that act on it
 * (rules.ts `ruleKeys`), one per key, the key in bold and what it does beside
 * it: on an ask or deny rule in force, `f` with the verdict it switches to,
 * then `x` with what retiring it does; on an allow rule `x` alone; on a
 * retired rule `x`, which brings it back. Off in this process: one yellow
 * line naming the keys it stops. A retired rule whose id an active rule
 * holds: the reason it cannot come back. A snapshot (`keys: false`): none.
 */
function ruleViewKeys(rule: PaneRule, opts: RuleViewOptions, inner: number, paint: Paint): string[] {
  // A key's line, and under it, indented past the key, the rest of what it does.
  const hang = (text: string, max: number, style?: Style) =>
    wrapWords(text, Math.max(1, inner - 4), max).map((l, i) => `${" ".repeat(i === 0 ? 2 : 4)}${style ? paint(style, l) : l}`);
  if (opts.retired?.clash) return hang(`An active rule has the id ${clean(rule.id)}, so this one cannot come back until that one is retired.`, 4, "yellow");
  if (opts.keys === false) return [];
  const keys = ruleKeys(viewTarget(rule, opts));
  if (opts.blocked) {
    const named = keys.length === 1 ? `${keys[0].key} is` : `${keys.slice(0, -1).map((k) => k.key).join(", ")} and ${keys[keys.length - 1].key} are`;
    return hang(`${named} off here: ${clean(opts.blocked)}.`, 3, "yellow");
  }
  return keys.flatMap((k) => hang(`${paint("bold", k.key)} ${k.does}`, 4));
}

/**
 * The rule view's last line, dim: the command that does what `x` does, from a
 * terminal. A snapshot, or a process the keys are off in, also says what the
 * command does, since no key line does. None for a retired rule that cannot
 * come back.
 */
function ruleViewCommand(rule: PaneRule, opts: RuleViewOptions, wrap: (text: string, indent: number, max?: number, style?: Style) => string[]): string[] {
  if (opts.retired?.clash) return [];
  const command = `tdmcli rules ${opts.retired ? "restore" : "drop"} ${clean(rule.id)}`;
  if (opts.keys !== false && !opts.blocked) return wrap(`In a terminal: ${command}`, 0, 3, "dim");
  return wrap(`In the owner's terminal: ${command} ${opts.retired ? "brings it back" : "retires it"}.`, 0, 3, "dim");
}

/**
 * One rule in full, in labelled blocks like the decision card: the sentence
 * in quotes, the verdict (or, for a retired rule, when it was retired and that
 * it is not enforced), and directly under that the keys that act on it
 * (`ruleViewKeys`); then APPLIES, MATCHES, EXAMPLE, WRITTEN, FIRED, and last
 * one dim line: the terminal command. Every line fits `width`.
 */
export function renderRuleView(rule: PaneRule, opts: RuleViewOptions): string[] {
  const paint = painter(opts.color);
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
      ...ruleViewKeys(rule, opts, inner, paint),
    ]);
  } else {
    blocks.push([
      ...wrap(`"${clean(rule.say)}"`, 0, 6, "bold"),
      ...means(rule.verdict.toUpperCase(), VERDICT_STYLE[rule.verdict], VERDICT_MEANS[rule.verdict]),
      ...ruleViewKeys(rule, opts, inner, paint),
    ]);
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

  const command = ruleViewCommand(rule, opts, wrap);
  if (command.length) blocks.push(command);

  const body = blocks.flatMap((b, i) => (i > 0 && level < 1 ? ["", ...b] : b));
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

/**
 * A suggested rule in full: its sentence, that it is an ask rule not saved yet,
 * why it is suggested (what the repo has), what it matches, its example, and
 * what `a` and `x` do: each at once, with no `y`; `u` puts a dismissal back.
 */
function suggestionView(s: Suggestion, opts: Omit<RuleViewOptions, "retired">): string[] {
  const paint = painter(opts.color);
  const level = clamp(opts.level ?? 0, 0, RULE_VIEW_LEVELS - 1);
  const inner = Math.max(1, opts.width - 4);
  const wrap = (text: string, indent: number, max = 4, style?: Style) =>
    wrapWords(text, Math.max(1, inner - indent), max).map((l) => `${" ".repeat(indent)}${style ? paint(style, l) : l}`);
  const label = (text: string) => paint("dim", text);
  const r = s.rule;
  const blocks: string[][] = [
    [...wrap(`"${clean(r.say)}"`, 0, 6, "bold"), ...wrap(`${paint("ask", "SUGGESTED ASK")}  ${paint("dim", "not saved: it would park a landing that adds something it matches until it is answered")}`, 0, 3)],
    [label("REASON"), ...wrap(`${s.where ? clean(s.where) : "This repo"} has exactly one of this kind: ${paint("name", clean(s.found))}, in ${clean(s.foundIn)}.`, 2, 3)],
    [label("MATCHES"), ...wrap(`${r.match.paths ? "adding any of" : "adding to a manifest any of"} ${clean(suggestionMatches(s, 8))}`, 2, 3)],
    [label("EXAMPLE"), ...(r.example.file ? wrap(clean(r.example.file), 2, 2, "dim") : []), ...wrap(`+ ${clean(r.example.text.trim())}`, 2, 2, "green")],
    [
      label("KEYS"),
      ...(opts.keys === false
        ? wrap("Take it or dismiss it under Rules in the live pane.", 2, 2)
        : opts.blocked
          ? wrap(`a and x are off here: ${clean(opts.blocked)}.`, 2, 3, "yellow")
          : wrap("a saves it at once. x dismisses it in this repo at once, and u puts it back.", 2, 2)),
    ],
  ];
  const body = blocks.flatMap((b, i) => (i > 0 && level < 1 ? ["", ...b] : b));
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

/**
 * A retired entry that no longer parses as a rule (edited by hand): what it
 * said, as far as it goes, and that it cannot come back from the pane.
 */
function retiredEntryView(r: PaneRetiredRule, opts: RuleViewOptions): string[] {
  const paint = painter(opts.color);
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

/** One row of "Rules" in full: the rule view, for an active rule or a retired one. */
export function renderRuleRowView(row: RuleRow, opts: Omit<RuleViewOptions, "retired">): string[] {
  if (row.kind === "active") return renderRuleView(row.rule, opts);
  if (row.kind === "suggested") return suggestionView(row.suggestion, opts);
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
  const lines = [rulesHeading(state, focused, paint, width, filter, sectionNum(opts, "rules"))];
  const book = state.rules;
  if (book?.error) {
    lines.push(...wrapWords("The rules file cannot be read, so every landing is refused until it is fixed. The fault is at the top.", Math.max(1, width - 2), 3).map((l) => fit(`  ${paint("yellow", l)}`, width)));
    return lines;
  }
  const active = book?.active ?? [];
  const everyRow = ruleList(book, state.suggestions);
  const suggested = everyRow.filter((r) => r.kind === "suggested").length;
  // Proposed rules wait on the owner, so they are rows under Waiting: here, the heading's count and this line.
  const proposed = book?.proposed?.length ?? 0;
  if (proposed) lines.push(fit(`  ${proposalsElsewhere(proposed, paint)}`, width));
  // Rules and proposals for other repos are counted, not listed (state.ts `withRulesHere`).
  const elsewhere = book?.elsewhere ?? 0;
  const elsewhereLine = fit(`  ${paint("dim", `${plural(elsewhere, "more rule")} in other repos`)}`, width);
  if (!everyRow.length) {
    lines.push(fit(`  ${paint("dim", elsewhere ? `No rules for this repo. ${plural(elsewhere, "rule")} in other repos.` : "No rules yet. Each answered question writes one.")}`, width));
    return lines;
  }
  if (!focused) {
    if (!active.length) {
      const retired = everyRow.length - suggested;
      if (!retired && !suggested) return lines;
      const what = [suggested ? plural(suggested, "suggested rule") : "", retired ? plural(retired, "retired rule") : ""].filter(Boolean).join(", ");
      lines.push(fit(`  ${paint("dim", `No active rules. ${what}${opts.keys === false ? "" : " · tab: all"}`)}`, width));
      if (elsewhere) lines.push(elsewhereLine);
      return lines;
    }
    const all = active.map((r) => listRowOf({ kind: "active", id: r.id, rule: r }));
    lines.push(...ruleRows(all.slice(0, RULES_SUMMARY_ROWS), all, undefined, width, paint));
    const more = active.length - RULES_SUMMARY_ROWS;
    if (more > 0) lines.push(fit(`  ${paint("dim", `and ${more} more${opts.keys === false ? "" : " · tab: all"}`)}`, width));
    if (suggested) lines.push(fit(`  ${paint("dim", `${plural(suggested, "suggested rule")} from this repo${opts.keys === false ? "" : " · tab: all"}`)}`, width));
    if (elsewhere) lines.push(elsewhereLine);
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
  const firstSuggested = shown.findIndex((r) => r.kind === "suggested");
  const endActive = firstSuggested >= 0 ? firstSuggested : firstRetired;
  const activeCount = endActive < 0 ? shown.length : endActive;
  if (activeCount === 0 && !filter) display.push({ line: fit(`  ${paint("dim", "No active rules.")}`, width), row: -1 });
  ruleRows(list.slice(0, activeCount), allRows, list[selected], width, paint).forEach((line, i) => display.push({ line, row: i }));
  if (firstSuggested >= 0) {
    const end = firstRetired < 0 ? shown.length : firstRetired;
    const how = opts.keys === false || opts.answerBlocked ? "" : " · a takes one, x dismisses it";
    display.push({ line: fit(`  ${paint("dim", `Suggested  ${end - firstSuggested} · from this repo${how}`)}`, width), row: -1 });
    ruleRows(list.slice(firstSuggested, end), allRows, list[selected], width, paint).forEach((line, i) => display.push({ line, row: firstSuggested + i }));
  }
  if (firstRetired >= 0) {
    const n = shown.length - firstRetired;
    display.push({ line: fit(`  ${paint("dim", `Retired  ${n} · not enforced`)}`, width), row: -1 });
    ruleRows(list.slice(firstRetired), allRows, list[selected], width, paint).forEach((line, i) => display.push({ line, row: firstRetired + i }));
  }
  if (elsewhere && !filter) display.push({ line: elsewhereLine, row: -1 });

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

// ── Board ───────────────────────────────────────────────────────────────────

/** The ticket states the pane knows, in the order a count lists them. Any other word the server sends follows them, as sent. */
export const TICKET_STATES = ["proposed", "approved", "executing", "done", "rejected", "failed"] as const;

/** One fixed colour per state, everywhere in the pane (theme.ts STATE_TONE). A state word not listed is printed plain. */
const STATE_STYLE: Record<string, Style> = STATE_TONE;

/** States no one works again: an epic whose tickets are all in one of them is finished. */
const FINISHED = new Set(["done", "rejected", "failed"]);

/** `text` (default: the state word) in the state's colour. */
function paintState(paint: Paint, state: string, text: string = state): string {
  const style = Object.hasOwn(STATE_STYLE, state) ? STATE_STYLE[state] : undefined;
  return style ? paint(style, text) : text;
}

/**
 * Where a ticket stands, in the words the pane shows. They are the server's
 * state words, except `approved`, which the pane says as what it means for the
 * work: `ready` (an agent can take it now), `waits on TDM-n` (its `After:`
 * lines name a ticket that is not done), `blocked by TDM-n` (one that never
 * will be), or `todo` (the owner's own task, which no agent takes). `group` is
 * the word a count uses (`2 waiting`); `tone` its colour, none for a state the
 * pane does not know.
 */
export type Standing = { word: string; group: string; tone?: Style };

/** The standing of `t` as the Board model has it (`waits` set by `boardModel`). `todo`: it is one of the owner's own tasks. */
export function standingOf(t: Pick<PaneTicketRow, "state" | "waits">, todo = false): Standing {
  const st = clean(t.state) || "?";
  if (st !== "approved") return { word: st, group: st, ...(Object.hasOwn(STATE_STYLE, st) ? { tone: STATE_STYLE[st] } : {}) };
  if (todo) return { word: "todo", group: "todo", tone: STATE_STYLE.approved };
  if (t.waits) {
    const refs = t.waits.refs.length > 1 ? `${t.waits.refs[0]} +${t.waits.refs.length - 1}` : (t.waits.refs[0] ?? "another ticket");
    return t.waits.kind === "blocked" ? { word: `blocked by ${refs}`, group: "blocked", tone: "ask" } : { word: `waits on ${refs}`, group: "waiting", tone: "dim" };
  }
  return { word: "ready", group: "ready", tone: STATE_STYLE.approved };
}

/** A standing's word (or `text` in its place) in its colour. */
const paintStanding = (paint: Paint, s: Standing, text: string = s.word): string => (s.tone ? paint(s.tone, text) : text);

/** A standing as a chip, `● ready`: the dot and the word in its colour; a state the pane does not know gets a dim dot and stays plain. */
const standingChip = (paint: Paint, s: Standing, text: string = s.word): string => (s.tone ? `${paint(s.tone, "●")} ${paint(s.tone, text)}` : `${paint("dim", "●")} ${text}`);

/** The words a count lists first, in this order; any other follows them, alphabetically. */
const STANDING_ORDER = ["proposed", "ready", "waiting", "blocked", "executing", "done", "rejected", "failed"];

/**
 * How an epic's heading names where it stands. The server's word, except
 * `approved`, which is said as what is happening: `in motion` (a ticket of it
 * is executing), `finished` (every ticket is), or `ready`.
 */
export function epicStanding(e: BoardEpic): Standing {
  const st = clean(e.state) || "?";
  if (st !== "approved") return { word: st, group: st, ...(Object.hasOwn(STATE_STYLE, st) ? { tone: STATE_STYLE[st] } : {}) };
  if (e.drained) return { word: "finished", group: "finished", tone: STATE_STYLE.done };
  if (e.tickets.some((t) => t.state === "executing")) return { word: "in motion", group: "in motion", tone: STATE_STYLE.executing };
  return { word: "ready", group: "ready", tone: STATE_STYLE.approved };
}

/** One epic as the Board draws it. */
export type BoardEpic = {
  id: string;
  title: string;
  state: string;
  /** Every ticket in it is finished (the rollup's `drained`, or all its tickets done, rejected or failed). */
  drained: boolean;
  tickets: PaneTicketRow[];
  /** The first paragraph of its body, who proposed it and when, as the board state has them. */
  intro?: string;
  /** How many statecharts its body carries, as the board state counted them. */
  charts?: number;
  proposedBy?: string;
  createdAt?: string;
  /** What the batch delivered (its `summary`), and when it finished, as the board state has them. */
  summary?: string;
  drainedAt?: string;
  /** A proposed epic's decision hits, when the read counted them (the snapshot). */
  decisionHits?: { deny: number; ask: number };
};

/**
 * What the Board holds: the owner's own todos (every one, finished included),
 * the epics in board order with their tickets, and the tickets outside an
 * epic. `boardRows` says where each is listed. Everything counted for the
 * agents (`allTickets`) leaves the todos out.
 */
export type BoardModel = { epics: BoardEpic[]; loose: PaneTicketRow[]; todos?: PaneTicketRow[] };

/** A Board with nothing on it: before the first read. */
export const EMPTY_BOARD: BoardModel = Object.freeze({ epics: [], loose: [] }) as BoardModel;

/**
 * Where an epic stands, as the Board orders them: 0 in motion (a ticket of it
 * is executing), 1 proposed and waiting on the owner, 2 approved with work not
 * finished (started or not: one with some tickets done and none executing is
 * here, since nobody is on it now), 3 finished, 4 rejected. A rejected, a
 * finished and a proposed epic keep their rank whatever their tickets say.
 */
export function epicRank(e: BoardEpic): 0 | 1 | 2 | 3 | 4 {
  if (e.state === "rejected") return 4;
  if (e.drained) return 3;
  if (e.state === "proposed") return 1;
  return e.tickets.some((t) => t.state === "executing") ? 0 : 2;
}

/** An agent is working a ticket of this epic right now: the epics the Board lists before everything else. */
const inMotion = (e: BoardEpic): boolean => epicRank(e) === 0;

/** The epics in the Board's order: by `epicRank`, and within one rank in the order the board read gave them. */
function byProgress(epics: BoardEpic[]): BoardEpic[] {
  return epics.map((e, i) => ({ e, i, rank: epicRank(e) })).sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.e);
}

/** A ticket as order.ts takes it: its `After:` refs and positions as the one line they were read from, and its epic, which the positions count in. */
const asOrderTask = (t: PaneTicketRow): OrderTask => ({ id: t.id, ...(t.ticketId ? { ticketId: t.ticketId } : {}), state: clean(t.state), title: clean(t.title), ...(t.after?.length ? { body: `After: ${t.after.join(", ")}` } : {}), ...(t.epicId ? { epicId: t.epicId } : {}) });

/**
 * The approved agent tickets the gateway keeps out of the ready queue, by id:
 * what each waits on, or is blocked by, from its `After:` lines (order.ts
 * `orderGate`, the same split `queue_next` makes). Predecessors are looked up
 * over every ticket on the board, the owner's todos included.
 */
function waitingTickets(agents: PaneTicketRow[], todos: PaneTicketRow[]): Map<string, NonNullable<PaneTicketRow["waits"]>> {
  const out = new Map<string, NonNullable<PaneTicketRow["waits"]>>();
  const candidates = agents.filter((t) => t.state === "approved" && t.after?.length);
  if (!candidates.length) return out;
  const gate = orderGate(candidates.map(asOrderTask), [...agents, ...todos].map(asOrderTask));
  for (const h of gate.held) out.set(h.task.id, { kind: "held", refs: h.waitsOn.map((p) => clean(p.ref)) });
  for (const b of gate.blocked) out.set(b.task.id, { kind: "blocked", refs: b.blockedBy.map((p) => clean(p.ref)) });
  return out;
}

/** The Board of `state`. A state read before the board carried tickets has none. An approved ticket its `After:` lines hold back carries `waits`. */
export function boardModel(state: PaneState): BoardModel {
  const tickets = state.tickets ?? { epics: [], loose: [] };
  const rollup = new Map(state.epics.map((e) => [e.id, e]));
  const waiting = waitingTickets([...tickets.epics.flatMap((e) => e.tickets), ...tickets.loose], state.todos ?? []);
  // The rows as read, unless one of them waits: then that row with what it waits on.
  const marked = (rows: PaneTicketRow[]): PaneTicketRow[] => (rows.some((t) => waiting.has(t.id)) ? rows.map((t) => (waiting.has(t.id) ? { ...t, waits: waiting.get(t.id)! } : t)) : rows);
  return {
    epics: byProgress(tickets.epics.map((e) => ({
      id: e.id,
      title: e.title,
      state: e.state,
      drained: rollup.get(e.id)?.drained === true || (e.tickets.length > 0 && e.tickets.every((t) => FINISHED.has(t.state))),
      tickets: marked(e.tickets),
      ...(e.intro ? { intro: e.intro } : {}),
      ...(e.charts ? { charts: e.charts } : {}),
      ...(e.proposedBy ? { proposedBy: e.proposedBy } : {}),
      ...(e.createdAt ? { createdAt: e.createdAt } : {}),
      ...(e.summary ? { summary: e.summary } : {}),
      ...(e.drainedAt ? { drainedAt: e.drainedAt } : {}),
      ...(e.decisionHits ? { decisionHits: e.decisionHits } : {}),
    }))),
    loose: marked(tickets.loose),
    ...(state.todos?.length ? { todos: state.todos } : {}),
  };
}

/** How the Board is looked at: the filter, the epics folded or unfolded by hand, the selected row. */
export type BoardView = {
  /** Text the tickets are filtered by (ref, title, holder). Absent or empty: every ticket. */
  filter?: string;
  /** Epics folded (true) or unfolded (false) by hand with `i`. Wins over the default. */
  folds?: Record<string, boolean>;
  /** The selected row, by `boardRowKey`. */
  selected?: string;
};

/** The Board as the live screen holds it: the view, and the ticket opened in full. */
export type BoardRenderView = BoardView & {
  /** The ticket opened in place of the list: its id, what reading it returned (absent: still reading), and how far it is scrolled. */
  open?: { id: string; read?: PaneTicket | PaneTicketError; scroll?: number };
};

/** One row `j` and `k` move over: an epic heading, or a ticket. */
export type BoardRow =
  | { kind: "epic"; id: string; epic: BoardEpic; folded: boolean; /** Its tickets the filter leaves. */ tickets: PaneTicketRow[] }
  | { kind: "ticket"; id: string; ticket: PaneTicketRow; /** Absent for a ticket outside an epic. */ epicId?: string; /** One of the owner's own todos, listed in their group under the epics in motion. */ todo?: true };

/** A row's identity across reloads: "epic:<id>" or "ticket:<id>". */
export const boardRowKey = (r: { kind: "epic" | "ticket"; id: string }): string => `${r.kind}:${r.id}`;

/** "TDM-32", or the id's start for a ticket without a number. */
export const ticketRefOf = (t: { id: string; ticketId?: string }): string => clean(t.ticketId) || clean(t.id).slice(0, 8);

/** The ticket's ref, title or holder holds `filter`, ignoring case. */
export function ticketMatches(t: PaneTicketRow, filter: string | undefined): boolean {
  const f = clean(filter).toLowerCase();
  if (!f) return true;
  return [ticketRefOf(t), clean(t.title), clean(t.holder)].some((s) => s.toLowerCase().includes(f));
}

/**
 * The rows of the Board, top to bottom: the epics in motion (`epicRank` 0),
 * then the owner's open todos, then every other epic, then the tickets outside
 * an epic. What is being worked now is above the owner's own list, and the
 * todos are above the work that waits or is finished; with no epic in motion
 * the todos are the first rows. An epic is its heading, then its tickets
 * unless it is folded. A finished epic is folded unless the selection is on it
 * or inside it; `i` folds or unfolds one by hand, which wins. With a filter,
 * only matching tickets are listed (todos included), an epic with none is left
 * out, and nothing is folded but by hand.
 */
export function boardRows(model: BoardModel, view: BoardView = {}): BoardRow[] {
  const f = clean(view.filter);
  const out: BoardRow[] = [];
  const epicRowsOf = (e: BoardEpic) => {
    const tickets = f ? e.tickets.filter((t) => ticketMatches(t, f)) : e.tickets;
    if (f && !tickets.length) return;
    const here = view.selected === `epic:${e.id}` || tickets.some((t) => view.selected === `ticket:${t.id}`);
    const byHand = view.folds && Object.hasOwn(view.folds, e.id) ? view.folds[e.id] : undefined;
    const folded = byHand ?? (!f && e.drained && !here);
    out.push({ kind: "epic", id: e.id, epic: e, folded, tickets });
    if (!folded) for (const t of tickets) out.push({ kind: "ticket", id: t.id, ticket: t, epicId: e.id });
  };
  // Asked of each epic, not read off the model's order: a model built by hand may not be sorted.
  for (const e of model.epics) if (inMotion(e)) epicRowsOf(e);
  // The owner's own todos: the unfinished ones (the finished are only counted).
  for (const t of openTodos(model)) if (ticketMatches(t, f)) out.push({ kind: "ticket", id: t.id, ticket: t, todo: true });
  for (const e of model.epics) if (!inMotion(e)) epicRowsOf(e);
  for (const t of model.loose) if (ticketMatches(t, f)) out.push({ kind: "ticket", id: t.id, ticket: t });
  return out;
}

/**
 * Where the selection starts: the first executing ticket of the first epic in
 * motion (its heading when that epic is folded by hand). With none in motion,
 * the first unfinished epic, so never a todo while one exists. With a filter,
 * the first ticket listed. Else the first row.
 */
export function defaultBoardKey(model: BoardModel, view: BoardView = {}): string | undefined {
  const rows = boardRows(model, { ...view, selected: undefined });
  const moving = rows.find((r) => r.kind === "epic" && inMotion(r.epic));
  const working = moving && rows.find((r) => r.kind === "ticket" && r.epicId === moving.id && r.ticket.state === "executing");
  const first = clean(view.filter) ? rows.find((r) => r.kind === "ticket") : (working ?? moving ?? rows.find((r) => r.kind === "epic" && !r.epic.drained));
  const row = first ?? rows[0];
  return row ? boardRowKey(row) : undefined;
}

/** Every agent ticket on the Board: what its counts count. The owner's todos are not in it. */
const allTickets = (model: BoardModel): PaneTicketRow[] => [...model.epics.flatMap((e) => e.tickets), ...model.loose];

/**
 * The agents' open ticket created longest ago, as the web's Oldest open ranks
 * them (lib/oldestOpen.ts): open is any state but done, failed and rejected;
 * age is from createdAt; a tie goes to the lower ticket number. The owner's
 * todos are left out, as from every count in the heading.
 */
export function oldestOpen(model: BoardModel): PaneTicketRow | undefined {
  const num = (t: PaneTicketRow) => Number(/(\d+)$/.exec(t.ticketId ?? "")?.[1] ?? Infinity);
  let best: PaneTicketRow | undefined;
  let bestAt = Infinity;
  for (const t of allTickets(model)) {
    if (FINISHED.has(t.state)) continue;
    const at = Date.parse(t.createdAt ?? "");
    if (!Number.isFinite(at)) continue;
    if (at < bestAt || (at === bestAt && best && num(t) < num(best))) {
      best = t;
      bestAt = at;
    }
  }
  return best;
}

/** The owner's todos the Board lists: every one not finished. */
const openTodos = (model: BoardModel): PaneTicketRow[] => (model.todos ?? []).filter((t) => !FINISHED.has(t.state));

/** Every ticket on the Board, the owner's todos included: what an action on a row looks in. */
export const everyBoardTicket = (model: BoardModel): PaneTicketRow[] => [...allTickets(model), ...(model.todos ?? [])];

/** The ticket with this id, wherever it is on the Board. */
export function findBoardTicket(model: BoardModel, id: string): PaneTicketRow | undefined {
  return everyBoardTicket(model).find((t) => t.id === id);
}

/** The todos group's heading: `Todos`, how many are open and how many done. */
function todosHeading(model: BoardModel, paint: Paint, width: number): string {
  const all = model.todos ?? [];
  const open = openTodos(model).length;
  const finished = all.length - open;
  const counts = [open ? `${open} open` : "none open", ...(finished ? [`${finished} finished`] : [])].join(" · ");
  return fit(`${" ".repeat(BOARD_LEAD)}${paint("bold", "Todos")}  ${paint("dim", `${counts} · for the owner`)}`, width);
}

/** Tickets per server state, for the bar: the known states in TICKET_STATES order, then any other word, alphabetically. */
function stateCounts(tickets: PaneTicketRow[]): [string, number][] {
  const m = new Map<string, number>();
  for (const t of tickets) {
    const s = clean(t.state) || "?";
    m.set(s, (m.get(s) ?? 0) + 1);
  }
  const known: string[] = [...TICKET_STATES];
  return [...known.filter((s) => m.has(s)), ...[...m.keys()].filter((s) => !known.includes(s)).sort()].map((s) => [s, m.get(s)!]);
}

/** Tickets per standing (`standingOf`'s `group`): the known words in STANDING_ORDER, then any other, alphabetically. */
function standingCounts(tickets: PaneTicketRow[]): { standing: Standing; n: number }[] {
  const m = new Map<string, { standing: Standing; n: number }>();
  for (const t of tickets) {
    const s = standingOf(t);
    const at = m.get(s.group);
    if (at) at.n += 1;
    else m.set(s.group, { standing: s, n: 1 });
  }
  return [...STANDING_ORDER.filter((g) => m.has(g)), ...[...m.keys()].filter((g) => !STANDING_ORDER.includes(g)).sort()].map((g) => m.get(g)!);
}

/** "3 done", "1 executing", "2 ready", "1 waiting", each in its colour. */
const countParts = (tickets: PaneTicketRow[], paint: Paint) => standingCounts(tickets).map(({ standing, n }) => paintStanding(paint, standing, `${n} ${standing.group}`));

/** Parts laid out over as many lines of `room` as they need, `sep` between the parts on a line. */
function flow(parts: string[], sep: string, room: number): string[] {
  const rows: string[] = [];
  for (const p of parts) {
    const last = rows.length - 1;
    if (last >= 0 && visibleWidth(rows[last] + sep + p) <= room) rows[last] += sep + p;
    else rows.push(p);
  }
  return rows;
}

/** Cells in an epic's progress bar. */
export const BAR_CELLS = 10;

/**
 * The bar's segments in the order they are drawn, each state with its own
 * block, so the segments are told apart without colour too. A state word the
 * pane does not know comes last, as `?`.
 */
export const BAR_BLOCKS: readonly (readonly [string, string])[] = [
  ["done", "█"],
  ["executing", "▓"],
  ["approved", "▒"],
  ["proposed", "░"],
  ["failed", "▚"],
  ["rejected", "·"],
];

/** One run of an epic's bar: a state, how many cells, and its block. */
export type BarSegment = { state: string; cells: number; block: string };

/**
 * An epic's bar as runs of cells, one per state that has tickets, in
 * BAR_BLOCKS order: widths in proportion to the tickets, summing exactly to
 * `cells`, and at least one cell for any state with a ticket (when there are
 * no more states than cells).
 */
export function barSegments(tickets: { state: string }[], cells = BAR_CELLS): BarSegment[] {
  const counts = stateCounts(tickets as PaneTicketRow[]);
  const known = new Map(BAR_BLOCKS.map(([s, b], i) => [s, { b, i }]));
  const runs = counts
    .map(([state, n]) => ({ state, n, block: known.get(state)?.b ?? "?", at: known.get(state)?.i ?? BAR_BLOCKS.length }))
    .sort((a, b) => a.at - b.at)
    .slice(0, Math.max(0, cells));
  const total = runs.reduce((s, r) => s + r.n, 0);
  if (!total || cells <= 0) return [];
  const exact = runs.map((r) => (r.n / total) * cells);
  const out = exact.map((x) => Math.max(1, Math.floor(x)));
  let sum = out.reduce((s, n) => s + n, 0);
  // Over (the one-cell floor): take from the run given the most over its share. Under: give to the largest remainder, the earlier on a tie.
  while (sum > cells) {
    let at = -1;
    for (let i = 0; i < out.length; i++) if (out[i] > 1 && (at < 0 || out[i] - exact[i] > out[at] - exact[at])) at = i;
    if (at < 0) break;
    out[at]--;
    sum--;
  }
  while (sum < cells) {
    let at = 0;
    for (let i = 1; i < out.length; i++) if (exact[i] - out[i] > exact[at] - out[at]) at = i;
    out[at]++;
    sum++;
  }
  return runs.map((r, i) => ({ state: r.state, cells: out[i], block: r.block }));
}

/** The segmented bar, BAR_CELLS wide: each state's run in its block and its colour (an unknown state dim). */
function progressBar(tickets: PaneTicketRow[], paint: Paint): string {
  return barSegments(tickets)
    .map((s) => paint(Object.hasOwn(STATE_STYLE, s.state) ? STATE_STYLE[s.state] : "dim", s.block.repeat(s.cells)))
    .join("");
}

/** Done out of total: "3/6", with the segmented bar in front when `bar`. Green when every ticket is done. */
function progressFigure(tickets: PaneTicketRow[], paint: Paint, bar: boolean): string {
  const total = tickets.length;
  const done = tickets.filter((t) => t.state === "done").length;
  const figure = paint(total && done === total ? "green" : "dim", `${done}/${total}`);
  if (!bar || !total) return figure;
  return `${progressBar(tickets, paint)} ${figure}`;
}

/** "12m", "2h 5m", "3d 4h". */
function heldFor(minutes: number | undefined): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return "";
  const m = Math.max(0, Math.floor(minutes));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

/** Where a row's text starts after the selection mark and the fold glyph or the ticket indent. */
const BOARD_LEAD = 4;

/** "3d", "5h", "12m", "<1m": how long ago `at` was, short, for a heading. Empty when either time is unreadable. */
export function shortAge(at: string | undefined, now: number): string {
  const ms = now - Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

/** The first line of an epic's summary, whitespace and control characters folded. */
const summaryLine = (summary: string | undefined): string => clean((summary ?? "").split("\n").find((l) => l.trim()) ?? "");

/** A finished epic's when and what: "drained 2d ago", then its summary's first line, or "no summary". */
function drainedParts(e: BoardEpic, now: number): { when: string; what: string } {
  const age = e.drainedAt && Number.isFinite(now) ? ago(e.drainedAt, now) : "";
  return { when: age ? `drained ${age}` : "", what: summaryLine(e.summary) };
}

/** The summary lines an unfolded finished epic shows under its counts. */
export const EPIC_SUMMARY_LINES = 6;

/**
 * An epic heading. Folded: one line, its title, state and done out of total;
 * a finished epic adds, dim, when it drained and its summary's first line (or
 * `no summary`), cut to the line. Open: the title in bold over two lines at
 * most with its state after it, under it the progress figure and the count per
 * ticket state; a finished epic adds when it drained to the counts, and its
 * summary in full under them (EPIC_SUMMARY_LINES at most).
 */
function epicLines(row: Extract<BoardRow, { kind: "epic" }>, selected: boolean, width: number, paint: Paint, now = NaN): string[] {
  const e = row.epic;
  const mark = rowMark(selected, paint);
  const glyph = paint("dim", row.folded ? "▹ " : "▾ ");
  const title = clean(e.title) || clean(e.id).slice(0, 8);
  const state = `  ${paintStanding(paint, epicStanding(e))}`;
  const finished = e.drained ? drainedParts(e, now) : undefined;
  if (row.folded) {
    const tail = `${state}  ${progressFigure(e.tickets, paint, false)}`;
    const room = Math.max(8, width - BOARD_LEAD - visibleWidth(tail));
    const line = `${mark}${glyph}${fit(title, room)}${tail}`;
    const left = width - visibleWidth(line) - 2;
    if (!finished || left < 6) return [fit(line, width)];
    const said = [finished.when, finished.what || "no summary"].filter(Boolean).join(" · ");
    return [fit(`${line}  ${paint("dim", fit(said, left))}`, width)];
  }
  const titleLines = wrapWords(title, Math.max(8, width - BOARD_LEAD - visibleWidth(state)), 2);
  const out = titleLines.map((l, i) => `${i === 0 ? mark + glyph : " ".repeat(BOARD_LEAD)}${paint("bold", l)}${i === titleLines.length - 1 ? state : ""}`);
  const room = width - BOARD_LEAD;
  // The progress figure after the state when it fits there, else first on the counts line.
  const figure = progressFigure(e.tickets, paint, room >= 40);
  const parts = countParts(e.tickets, paint);
  if (!e.tickets.length) parts.push(paint("dim", "no tickets"));
  if (finished?.when) parts.push(paint("dim", finished.when));
  if (finished && !e.summary?.trim()) parts.push(paint("dim", "no summary"));
  const last = out.length - 1;
  if (visibleWidth(out[last]) + 2 + visibleWidth(figure) <= width) out[last] += `  ${figure}`;
  else parts.unshift(figure);
  out.push(...flow(parts, paint("dim", " · "), room).map((l) => `${" ".repeat(BOARD_LEAD)}${l}`));
  if (finished && e.summary?.trim()) out.push(...wrapWords(clean(e.summary), Math.max(8, room), EPIC_SUMMARY_LINES).map((l) => `${" ".repeat(BOARD_LEAD)}${l}`));
  return out.map((l) => fit(l, width));
}

/** A done ticket's mark for its planned chart against the one its result states. */
const BUILT_WORD = { same: "chart matches", differs: "chart differs", not_stated: "chart not stated" } as const;

/** Columns a state chip's dot and space take before its word. */
const CHIP_DOT = 2;

/** Column widths shared by the ticket rows on screen. */
type TicketCols = { ref: number; state: number };

/**
 * A ticket row: the ref, the state word in its colour, the title. An open
 * ticket's title wraps over two lines; a finished one's is one line. Executing:
 * the holder and how long, and STALLED when the claim outlived its lease. A
 * ticket that needs its own approval says so. Done, on a wide screen: the first
 * line of its result, dim. When the title would have too little room beside
 * the ref and state, it goes on the lines under them.
 */
function ticketLines(t: PaneTicketRow, selected: boolean, cols: TicketCols, width: number, paint: Paint, flash?: BoardFlash, fresh = false, todo = false): string[] {
  const st = clean(t.state) || "?";
  const shown = standingOf(t, todo);
  // Marked: the ref and title in the new state's colour, the marker word against the right edge.
  const tone = flash ? flashTone(flash) : undefined;
  // Where it stands as a chip, `● executing`, `● ready`: the dot and the word in one colour. An owner's todo has a box before its ref.
  const head = `${rowMark(selected, paint)}${todo ? `${paint("bold", "□")} ` : "  "}${paint(tone ?? "bold", pad(ticketRefOf(t), cols.ref))}  ${standingChip(paint, shown, pad(shown.word, cols.state))}  `;
  const lead = BOARD_LEAD + cols.ref + 2 + CHIP_DOT + cols.state + 2;
  const title = clean(t.title) || "(no title)";
  const finished = FINISHED.has(st);
  const narrow = width - lead < 16;
  const indent = narrow ? BOARD_LEAD + 2 : lead;
  const titleRoom = Math.max(1, width - indent);
  // A done ticket on a wide screen keeps room for its result.
  const result = st === "done" ? clean(t.resultLine) : "";
  const withResult = !!result && !narrow && titleRoom >= 60;
  const titleWidth = withResult ? Math.min(visibleWidth(title), Math.floor(titleRoom * 0.55)) : titleRoom;
  const titleLines = (finished ? [cutAtWord(title, titleWidth)] : wrapWords(title, titleRoom, 2)).map((l) => (tone ? paint(tone, l) : l));
  const lines = narrow
    ? [head.trimEnd(), ...titleLines.map((l) => `${" ".repeat(indent)}${l}`)]
    : titleLines.map((l, i) => `${i === 0 ? head : " ".repeat(indent)}${l}`);

  const sep = paint("dim", " · ");
  const extrasWith = (holderRoom: number) => {
    const extras: string[] = [];
    if (st === "executing") {
      extras.push(fit(clean(t.holder) || "agent", holderRoom));
      if (heldFor(t.minutesHeld)) extras.push(paint("dim", heldFor(t.minutesHeld)));
      if (t.stalled) extras.push(paint("ask", "STALLED"));
    }
    if (t.requiresApproval && !finished) extras.push(paint("yellow", "needs its own approval"));
    if (st === "done" && t.built) extras.push(t.built === "same" ? paint("dim", BUILT_WORD.same) : paint("yellow", BUILT_WORD[t.built]));
    return extras.filter(Boolean).join(sep);
  };
  let extra = extrasWith(24);
  if (extra) {
    const last = lines.length - 1;
    if (visibleWidth(lines[last]) + 2 + visibleWidth(extra) <= width) lines[last] += `  ${extra}`;
    else {
      // On its own line under the title: the holder's name gives way first, so the age and STALLED are not cut.
      const over = indent + visibleWidth(extra) - width;
      if (over > 0 && st === "executing") extra = extrasWith(Math.max(6, Math.min(24, visibleWidth(clean(t.holder) || "agent")) - over));
      lines.push(`${" ".repeat(indent)}${extra}`);
    }
  }
  if (withResult) {
    const room = width - visibleWidth(lines[0]) - 2;
    if (room >= 16) lines[0] += `  ${paint("dim", fit(result, room))}`;
  }
  // The marker on the first line, so the row keeps its height and nothing under it moves.
  if (flash && tone) lines[0] = spread(lines[0], paint(tone, clean(flash.marker)), width);
  // Once the marker has settled, a row that rang (a failed or proposed ticket) says `new` there until a key is pressed.
  else if (fresh) lines[0] = spread(lines[0], paint("magenta", "new"), width);
  return lines.map((l) => fit(l, width));
}

/** A marked row's colour: its new state's, or the accent for one parked on a question. */
function flashTone(flash: BoardFlash): Tone {
  return Object.hasOwn(STATE_STYLE, flash.state) ? STATE_STYLE[flash.state] : "accent";
}

/** The mark on this ticket's row while it settles at `now`: FLEET_SETTLE_MS after it arrived. */
function flashOf(opts: RenderOptions, id: string, now: number): BoardFlash | undefined {
  const f = opts.flashes?.get(id);
  return f && now >= f.at && now - f.at < FLEET_SETTLE_MS ? f : undefined;
}

/**
 * The Board's heading. Without a filter: how many epics, and how many of the
 * tickets are done, and how many claims are stalled. With one (focused): the
 * filter and how many tickets it leaves. With a ticket open: its ref.
 */
function boardHeading(model: BoardModel, focused: boolean, paint: Paint, width: number, filter = "", open?: string, now = NaN, num?: number): string {
  const title = `  ${numberMark(num, paint)}${paint("bold", "Board")}`;
  const all = allTickets(model);
  const f = focused ? clean(filter) : "";
  const parts: string[] = [];
  if (open) parts.push(`${paint("bold", clean(open))} ${paint("dim", "in full")}`);
  if (f) parts.push(`${paint("cyan", `filter: ${f}`)}${paint("dim", ` · ${all.filter((t) => ticketMatches(t, f)).length} of ${plural(all.length, "ticket")}`)}`);
  if (!open && !f) {
    const done = all.filter((t) => t.state === "done").length;
    const epics = paint("dim", `${plural(model.epics.length, "epic")} · `);
    parts.push(`${epics}${paint("dim", `${done}/${plural(all.length, "ticket")} done`)}`);
    const stalled = all.filter((t) => t.state === "executing" && t.stalled).length;
    if (stalled) parts.push(paint("yellow", `${stalled} stalled`));
    const oldest = oldestOpen(model);
    const age = oldest ? shortAge(oldest.createdAt, now) : "";
    if (oldest && age) {
      parts.push(paint("dim", `oldest open ${ticketRefOf(oldest)} ${age}`));
      // Too long for the line (set in a frame's border it has 2 columns less): the epic count gives way, not the oldest ticket.
      if (visibleWidth(`${title}  ${parts.join(" · ")}`) > width - 2) parts[0] = parts[0].replace(epics, "");
    }
  }
  return fit(`${title}  ${parts.join(paint("dim", " · "))}`, width);
}

/** Open epics the Board lists without the focus; the rest are counted. */
export const BOARD_SUMMARY_EPICS = 6;

/**
 * The Board without the focus: its heading, one line per unfinished epic with
 * its count per ticket state, the line counting the owner's todos under the
 * last epic in motion (first when none is), and a dim line counting the
 * finished epics and the open tickets outside an epic. Nothing at all when
 * the board has no epic and no ticket (no canvas, offline, or an empty board).
 */
function boardSummary(state: PaneState, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  const model = boardModel(state);
  if (!model.epics.length && !model.loose.length && !model.todos?.length) return [];
  const lines = [boardHeading(model, false, paint, width, "", undefined, toMs(opts.now ?? state.readAt), sectionNum(opts, "board"))];
  const open = model.epics.filter((e) => !e.drained);
  const shown = open.slice(0, BOARD_SUMMARY_EPICS);
  // The todos' one line goes where the focused Board has their group: under the last epic in motion listed here.
  const todosAfter = shown.filter(inMotion).length;
  const todosLine = (n: number) => {
    if (model.todos?.length && n === todosAfter) lines.push(todosHeading(model, paint, width));
  };
  const sep = paint("dim", " · ");
  const titleOf = (e: BoardEpic) => clean(e.title) || clean(e.id).slice(0, 8);
  /** A proposed epic's plan, when the read counted its decisions: how many of the owner's rules it touches. */
  const countsOf = (e: BoardEpic): string[] => {
    const parts = e.tickets.length ? countParts(e.tickets, paint) : [paint("dim", "no tickets")];
    const hits = e.state === "proposed" && e.decisionHits ? e.decisionHits.deny + e.decisionHits.ask : undefined;
    if (hits !== undefined) parts.push(paint(e.decisionHits!.deny ? "deny" : hits ? "ask" : "dim", hits ? plural(hits, "decision") : "no decisions"));
    return parts;
  };
  if (opts.inset !== undefined) {
    // The live screen: each epic's title, then its bar and done out of total in one column, then the counts.
    // When any epic's counts do not fit beside its bar, every epic's go on the line under it.
    const titleCol = Math.min(Math.max(...shown.map((e) => visibleWidth(titleOf(e))), 0), Math.max(8, Math.floor((width - BOARD_LEAD) * 0.4)));
    const lead = (e: BoardEpic) => `${" ".repeat(BOARD_LEAD)}${pad(fit(titleOf(e), titleCol), titleCol)}  ${e.tickets.length ? progressFigure(e.tickets, paint, true) : ""}`;
    const beside = shown.every((e) => visibleWidth(lead(e)) + 2 + visibleWidth(countsOf(e).join(sep)) <= width);
    const under = BOARD_LEAD + titleCol + 2;
    const now = toMs(opts.now ?? state.readAt);
    for (const [n, e] of shown.entries()) {
      todosLine(n);
      const parts = countsOf(e);
      const first = lines.length;
      if (!e.tickets.length) lines.push(fit(`${lead(e)}${parts.join(sep)}`, width));
      else if (beside) lines.push(fit(`${lead(e)}  ${parts.join(sep)}`, width));
      else {
        lines.push(fit(lead(e), width));
        lines.push(...flow(parts, sep, Math.max(8, width - under)).map((l) => fit(`${" ".repeat(under)}${l}`, width)));
      }
      // A ticket of it marked right now: its ref and marker against the right edge of the epic's line, the newest one.
      const marked = e.tickets
        .map((t) => ({ t, f: flashOf(opts, t.id, now) }))
        .filter((x): x is { t: PaneTicketRow; f: BoardFlash } => !!x.f)
        .sort((a, b) => b.f.at - a.f.at)[0];
      if (marked) {
        if (opts.layout) opts.layout.fleetTick = true;
        const tone = flashTone(marked.f);
        lines[first] = spread(lines[first], `${paint(tone, ticketRefOf(marked.t))} ${paint(tone, clean(marked.f.marker))}`, width);
      }
    }
  } else {
    for (const [n, e] of shown.entries()) {
      todosLine(n);
      const title = titleOf(e);
      const parts = countsOf(e);
      const counts = parts.join(sep);
      const room = width - BOARD_LEAD - 2 - visibleWidth(counts);
      // The counts beside the title when the title keeps some room, else under it, over as many lines as they need.
      if (room >= 16) lines.push(fit(`${" ".repeat(BOARD_LEAD)}${fit(title, room)}  ${counts}`, width));
      else {
        lines.push(fit(`${" ".repeat(BOARD_LEAD)}${title}`, width));
        lines.push(...flow(parts, sep, width - BOARD_LEAD - 2).map((l) => fit(`${" ".repeat(BOARD_LEAD + 2)}${l}`, width)));
      }
    }
  }
  todosLine(shown.length);
  const finished = model.epics.length - open.length;
  const looseOpen = model.loose.filter((t) => !FINISHED.has(t.state)).length;
  const tail = [
    open.length > BOARD_SUMMARY_EPICS ? `and ${open.length - BOARD_SUMMARY_EPICS} more open` : "",
    finished ? plural(finished, "finished epic") : "",
    looseOpen ? `${plural(looseOpen, "open ticket")} outside an epic` : "",
  ].filter(Boolean);
  if (opts.keys !== false) tail.push("tab: every ticket");
  lines.push(fit(`${" ".repeat(BOARD_LEAD)}${paint("dim", tail.join(" · "))}`, width));
  return lines;
}

/**
 * The lines of `blocks` that fit `room`: the selected row's block, and as many
 * blocks around it as fit, with "↑ N more" and "↓ N more" counting the rows
 * left out above and below.
 */
export function windowBlocks(blocks: { lines: string[]; row: number }[], at: number, room: number, width: number, paint: Paint): string[] {
  const all = blocks.flatMap((b) => b.lines);
  if (all.length <= room) return all;
  const sel = Math.max(0, blocks.findIndex((b) => b.row === at));
  const marks = (from: number, to: number) => (from > 0 ? 1 : 0) + (to < blocks.length ? 1 : 0);
  let from = sel;
  let to = sel + 1;
  let used = blocks[sel].lines.length;
  for (let grew = true; grew; ) {
    grew = false;
    if (to < blocks.length && used + blocks[to].lines.length + marks(from, to + 1) <= room) {
      used += blocks[to++].lines.length;
      grew = true;
    }
    if (from > 0 && used + blocks[from - 1].lines.length + marks(from - 1, to) <= room) {
      used += blocks[--from].lines.length;
      grew = true;
    }
  }
  const rowsIn = (part: { row: number }[]) => new Set(part.filter((b) => b.row >= 0).map((b) => b.row)).size;
  const above = rowsIn(blocks.slice(0, from));
  const below = rowsIn(blocks.slice(to));
  const shown = blocks.slice(from, to).flatMap((b) => b.lines);
  while (shown.length && shown[0] === "") shown.shift();
  return [
    ...(above ? [fit(`  ${paint("dim", `↑ ${above} more`)}`, width)] : []),
    ...shown,
    ...(below ? [fit(`  ${paint("dim", `↓ ${below} more`)}`, width)] : []),
  ].slice(0, Math.max(1, room));
}

/**
 * The Board with the focus: the rows of `boardRows` in its order (the epics in
 * motion, the owner's todos under `Todos`, every other epic, the tickets
 * outside an epic), scrolled to keep the selected row in view.
 * With a ticket open, that ticket in full instead (renderTicketView).
 *
 * `focused` false (the two-column screen, where the Board has room without the
 * focus): the same list with no selection mark, no filter and no ticket open,
 * scrolled to where the selection is.
 */
function boardSection(state: PaneState, opts: RenderOptions, paint: Paint, maxLines = Infinity, focused = true): string[] {
  const { width } = opts;
  const model = boardModel(state);
  const view: BoardRenderView = focused ? (opts.board ?? {}) : { ...opts.board, filter: undefined, open: undefined };
  const filter = clean(view.filter);
  if (view.open) return openTicketSection(state, model, opts, paint, maxLines);
  const lines = [boardHeading(model, focused, paint, width, filter, undefined, toMs(opts.now ?? state.readAt), sectionNum(opts, "board"))];
  if (!model.epics.length && !model.loose.length && !model.todos?.length) {
    const why = state.reading
      ? "Reading the board…"
      : state.offline
        ? "Unknown: the board is offline."
        : state.code
          ? "No tickets on this board yet."
          : "No canvas for this folder: b lists the boards.";
    lines.push(fit(`  ${paint("dim", why)}`, width));
    // Tandem has no model in it, so an empty board says which program fills it.
    if (!state.reading && !state.offline && state.code) lines.push(fit(`  ${paint("dim", "An agent session files them: tell the agent to use Tandem.")}`, width));
    return lines;
  }
  const key = view.selected ?? defaultBoardKey(model, view);
  const rows = boardRows(model, { ...view, selected: key });
  if (!rows.length) {
    lines.push(fit(`  ${paint("dim", `No ticket matches "${filter}". Esc clears the filter.`)}`, width));
    return lines;
  }
  const at = Math.max(0, rows.findIndex((r) => boardRowKey(r) === key));
  const now = toMs(opts.now ?? state.readAt);
  const tickets = rows.flatMap((r) => (r.kind === "ticket" ? [r.ticket] : []));
  const cols: TicketCols = {
    ref: Math.max(0, ...tickets.map((t) => visibleWidth(ticketRefOf(t)))),
    // As wide as the longest word shown: `waits on TDM-53` is longer than any state.
    state: Math.max(0, ...rows.map((r) => (r.kind === "ticket" ? visibleWidth(standingOf(r.ticket, r.todo).word) : 0))),
  };
  const blocks: { lines: string[]; row: number }[] = [];
  let lastOpen = false;
  let looseHeading = false;
  // The owner's todos under their own heading, even when every one is finished (then the heading alone counts them).
  // It goes where `boardRows` lists them: under the last epic in motion, so before the first row that is not one's.
  const moving = new Set(rows.flatMap((r) => (r.kind === "epic" && inMotion(r.epic) ? [r.id] : [])));
  const hasTodos = !!model.todos?.length && (!filter || rows.some((r) => r.kind === "ticket" && r.todo));
  const afterMoving = rows.findIndex((r) => !moving.has(r.kind === "epic" ? r.id : (r.epicId ?? "")));
  const todosAt = afterMoving < 0 ? rows.length : afterMoving;
  const todosBlock = () => {
    if (blocks.length) blocks.push({ lines: [""], row: -1 });
    blocks.push({ lines: [todosHeading(model, paint, width)], row: -1 });
    lastOpen = true;
  };
  rows.forEach((r, i) => {
    if (hasTodos && i === todosAt) todosBlock();
    if (r.kind === "ticket" && r.todo) {
      blocks.push({ lines: ticketLines(r.ticket, focused && i === at, cols, width, paint, undefined, false, true), row: i });
      return;
    }
    if (r.kind === "epic") {
      // A blank line around an open epic; folded ones stack.
      if (blocks.length && (lastOpen || !r.folded)) blocks.push({ lines: [""], row: -1 });
      blocks.push({ lines: epicLines(r, focused && i === at, width, paint, now), row: i });
      lastOpen = !r.folded;
      return;
    }
    if (!r.epicId && !looseHeading) {
      const n = rows.filter((x) => x.kind === "ticket" && !x.epicId).length;
      if (blocks.length) blocks.push({ lines: [""], row: -1 });
      blocks.push({ lines: [fit(`    ${paint("bold", "Outside an epic")}  ${paint("dim", plural(n, "ticket"))}`, width)], row: -1 });
      looseHeading = true;
    }
    const flash = flashOf(opts, r.ticket.id, now);
    if (flash && opts.layout) opts.layout.fleetTick = true;
    blocks.push({ lines: ticketLines(r.ticket, focused && i === at, cols, width, paint, flash, !!opts.fresh?.board.includes(r.ticket.id)), row: i });
  });
  // Every row is an epic in motion's: the heading closes the list.
  if (hasTodos && todosAt === rows.length) todosBlock();
  lines.push(...windowBlocks(blocks, at, maxLines - lines.length, width, paint));
  return lines;
}

/** The ticket view's `launch` for a held ticket's row: its launched process, when one has a usage read. */
function heldLaunch(state: PaneState, row: PaneTicketRow | undefined): { launch?: TicketLaunch } {
  if (row?.state !== "executing" || !clean(row.holder)) return {};
  const launch = ticketLaunch(state, row.id, row.holder);
  return launch ? { launch } : {};
}

/** The Board with a ticket open: the heading names it, and the ticket's view scrolls under it. */
function openTicketSection(state: PaneState, model: BoardModel, opts: RenderOptions, paint: Paint, maxLines: number): string[] {
  const { width } = opts;
  const open = opts.board!.open!;
  const row = findBoardTicket(model, open.id);
  const epic = row?.epicId ? model.epics.find((e) => e.id === row.epicId) : undefined;
  const ref = row ? ticketRefOf(row) : open.read?.ok ? ticketRefOf(open.read) : clean(open.id).slice(0, 8);
  const lines = [boardHeading(model, true, paint, width, clean(opts.board?.filter), ref, NaN, sectionNum(opts, "board"))];
  const now = toMs(opts.now ?? state.readAt);
  const body = renderTicketView(row, open.read, {
    width,
    color: opts.color,
    ...(Number.isFinite(now) ? { now } : {}),
    ...(epic ? { epicTitle: epic.title } : {}),
    ...(row && model.todos?.some((t) => t.id === row.id) ? { todo: true } : {}),
    ...heldLaunch(state, row),
  });
  return [...lines, ...scrolledView(body, maxLines - lines.length, open.scroll ?? 0, opts, paint)];
}

/** A ticket's view in `room` lines, scrolled `scroll` lines down, with "↑/↓ N more lines"; reports the largest scroll in `opts.layout`. */
function scrolledView(body: string[], room: number, scroll: number, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  if (body.length <= room) {
    if (opts.layout) opts.layout.ticketScrollMax = 0;
    return body;
  }
  // The last scroll shows "↑ N more lines" and then the view's last line at the bottom.
  const max = Math.max(0, body.length - Math.max(1, room - 1));
  if (opts.layout) opts.layout.ticketScrollMax = max;
  const from = clamp(scroll, 0, max);
  let take = Math.max(1, room - 1);
  if (from > 0 && from + take < body.length) take = Math.max(1, room - 2);
  const below = body.length - from - take;
  const lines: string[] = [];
  if (from > 0) lines.push(fit(`  ${paint("dim", `↑ ${plural(from, "more line")}`)}`, width));
  lines.push(...body.slice(from, from + take));
  if (below > 0) lines.push(fit(`  ${paint("dim", `↓ ${plural(below, "more line")} · j scrolls`)}`, width));
  return lines;
}

/** The body's lines, each made safe, runs of blank lines kept as one, the `Check:` line left out (CHECK shows it). */
function bodyLines(body: string, dropCheck: boolean): string[] {
  const out: string[] = [];
  let checkDropped = !dropCheck;
  for (const raw of body.split(/\r?\n/)) {
    if (!checkDropped && /^\s*check:\s*`[^`\n]+`/i.test(raw)) {
      checkDropped = true;
      continue;
    }
    const line = clean(raw);
    if (!line && (!out.length || out[out.length - 1] === "")) continue;
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

// ── statecharts in a body (statechart.ts parses and draws them) ──

/** The charts in a body read in full, parsed once per read (a read is a new object). */
const chartsRead = new WeakMap<object, Statechart[]>();
function chartsOf(read: { body: string } | undefined): Statechart[] {
  if (!read) return [];
  let charts = chartsRead.get(read);
  if (!charts) {
    charts = parseStatecharts(read.body);
    chartsRead.set(read, charts);
  }
  return charts;
}

const chartErrors = (charts: Statechart[]) => charts.reduce((n, c) => n + c.problems.filter((p) => p.level === "error").length, 0);
const chartProblems = (charts: Statechart[]) => charts.reduce((n, c) => n + c.problems.length, 0);

/** "chart error", "2 chart errors": the mark that finds a broken chart from a list. */
const chartErrorWord = (n: number) => (n === 1 ? "chart error" : `${n} chart errors`);

/**
 * Every chart as `renderStatechart` draws it at `width - indent`, moved `indent`
 * right. A blank line in the drawing (between charts, before its problems) is
 * `indent` spaces, not empty, so a plan entry stays one run of lines: the plan
 * scrolls by cutting at empty lines, between entries.
 */
function chartLines(charts: Statechart[], indent: number, width: number, color: boolean): string[] {
  const lead = " ".repeat(indent);
  return charts.flatMap((c, i) => [...(i > 0 ? [""] : []), ...renderStatechart(c, { width: Math.max(1, width - indent), color })]).map((l) => lead + l);
}

/** A finished ticket's planned charts paired with the ones its result states, once per read. */
const pairingsRead = new WeakMap<object, StatechartPairing>();
function pairingOf(read: PaneTicket, planned: Statechart[]): StatechartPairing {
  let p = pairingsRead.get(read);
  if (!p) {
    p = pairStatecharts(planned, parseStatecharts(read.result));
    pairingsRead.set(read, p);
  }
  return p;
}

/**
 * Each planned chart against its built one as `renderStatechartDiff` draws it
 * (kept, missing, added), or one line when the result states none for it; then
 * the built charts no plan names. Indented 2, fitting `width`.
 */
function builtLines(pairing: StatechartPairing, width: number, color: boolean, paint: Paint): string[] {
  const out: string[] = [];
  const name = (c: Statechart) => (clean(c.name) ? `"${clean(c.name)}"` : "(unnamed)");
  const say = (text: string) => wrapWords(text, Math.max(1, width - 2), 3).map((l) => `  ${paint("yellow", l)}`);
  for (const [i, p] of pairing.pairs.entries()) {
    if (i > 0) out.push("  ");
    if (p.diff) out.push(...renderStatechartDiff(p.diff, { width: Math.max(1, width - 2), color }).map((l) => `  ${l}`));
    else out.push(...say(`The result states no chart for ${name(p.planned)}.`));
  }
  for (const c of pairing.extra) out.push(...say(`The result also states ${name(c)}, which the ticket does not name.`));
  return out;
}

/** Why a body with a `Check:` in it has no check: it is not at the start of its line. */
const CHECK_NOT_OWN_LINE = "no check: a Check: must start its own line, so the gate will not run this one";

/** Progress entries the ticket view lists, newest first; the older ones are counted. */
export const TICKET_PROGRESS_SHOWN = 12;
/** Lines of a linked note's or item's body the ticket in full shows; the rest is on the board's documents. */
const LINKED_BODY_LINES = 3;
/** Edit history entries the ticket in full shows, newest first (the server keeps 20). */
const TICKET_AUDIT_SHOWN = 8;

export type TicketViewOptions = {
  width: number;
  color?: Color;
  /** What "12m ago" is measured from (ms). Absent: no ages. */
  now?: number;
  /** The title of the epic the ticket is under, when the full read has not said it yet. */
  epicTitle?: string;
  /** It is one of the owner's own todos: approved, it reads TODO, since no agent takes it. */
  todo?: boolean;
  /** The launched process working it (fleet.ts `ticketLaunch`): one line under HELD BY with its memory and CPU. */
  launch?: TicketLaunch;
};

/** A held ticket's process under its holder: `tdm-9-claude-bd7f  473 MB  10%`, or `… ended · peak 473 MB`; the name goes first when it does not fit. */
function ticketLaunchLine(l: TicketLaunch, inner: number, paint: Paint): string {
  // Ended: the peak alone, not the last sample or the run's average CPU.
  const usage = l.alive ? l.usage : { peakRssMb: l.usage.peakRssMb, wallSec: l.usage.wallSec, ...(l.usage.limit ? { limit: l.usage.limit } : {}) };
  const said = `${l.alive ? "" : "ended · peak "}${usageWords(usage)}`;
  const name = clean(l.name);
  const lead = visibleWidth(`  ${name}  ${said}`) <= inner ? `  ${paint("dim", name)}  ` : "  ";
  return fit(`${lead}${l.alive ? "" : paint("dim", "ended · peak ")}${paintUsage(usage, paint)}`, inner);
}

/**
 * One ticket in full, in labelled blocks like the decision card. First what
 * the eye lands on: the ref, the state in its colour, the title in bold, the
 * epic. Then CAME BACK, loudly, when it was rejected or sent back for rework,
 * with the reason; HELD BY while executing, with how long, STALLED, and what
 * the holder last said; ASKS, the body wrapped, its "Done when" line in
 * bold; CHECK, the command; RESULT; PROGRESS, newest first, each with who and
 * how long ago; LINKS; who proposed and approved it. Before the full read
 * returns (`read` absent) it shows what the board row knows and "reading the
 * ticket…"; a read that failed says why in one sentence. Every line fits `width`.
 */
export function renderTicketView(row: PaneTicketRow | undefined, read: PaneTicket | PaneTicketError | undefined, opts: TicketViewOptions): string[] {
  const paint = painter(opts.color);
  const inner = Math.max(1, opts.width - 4);
  /** Text wrapped at `indent`; the lines after the first indented `hang` more (a list item's text). */
  const wrap = (text: string, indent: number, max = 400, style?: Style, hang = 0) =>
    wrapWords(text, Math.max(1, inner - indent - hang), max).map((l, i) => `${" ".repeat(indent + (i ? hang : 0))}${style ? paint(style, l) : l}`);
  const label = (text: string, style: Style = "dim") => paint(style, text);
  const full = read?.ok ? read : undefined;
  const failed = read && !read.ok ? read : undefined;
  const state = clean(full?.state ?? row?.state) || "?";
  const standing = standingOf({ state, ...(row?.waits ? { waits: row.waits } : {}) }, opts.todo === true);
  const ref = full ? ticketRefOf(full) : row ? ticketRefOf(row) : clean(read?.id).slice(0, 8);
  const when = (at: string | undefined) => {
    const age = at && opts.now !== undefined ? ago(at, opts.now) : "?";
    return age === "?" ? "" : age;
  };
  const blocks: string[][] = [];

  // 1. The ref, the state, the title, the epic.
  const own = full ? full.requiresApproval : row?.requiresApproval;
  const head = [
    // Where it stands, as its row says it: an approved ticket is READY, or WAITS ON what its After: lines name (the row has that), or the owner's TODO.
    `${paint("bold", ref)}  ${paintStanding(paint, standing, standing.word.toUpperCase())}${own && !FINISHED.has(state) ? `  ${paint("yellow", "needs its own approval")}` : ""}`,
    ...wrap(clean(full?.title ?? row?.title) || "(no title)", 0, 4, "bold"),
  ];
  const epicTitle = clean(full?.epic?.title) || clean(opts.epicTitle);
  if (epicTitle) head.push(...wrap(`${paint("dim", "epic:")} ${epicTitle}`, 0, 2));
  if (!read) head.push(paint("dim", "reading the ticket…"));
  if (failed) head.push(...wrap(`Could not read the whole ticket: ${firstSentence(failed.error)}`, 0, 3, "yellow"));
  blocks.push(head);

  // 2. It came back: rejected, or sent back for rework.
  const review = full?.review;
  if (review) {
    const word = review.outcome === "rejected" ? "REJECTED" : review.outcome === "rework" ? "SENT BACK FOR REWORK" : clean(review.outcome).toUpperCase();
    const who = [review.by ? `by ${clean(review.by)}` : "", when(review.at)].filter(Boolean).join(" · ");
    const reason = clean(review.reason);
    blocks.push([
      `${label("CAME BACK", "deny")}  ${paint("deny", word)}${who ? `  ${paint("dim", who)}` : ""}`,
      ...(reason ? wrap(reason, 2, 40, "bold") : [`  ${paint("dim", "No reason was given.")}`]),
    ]);
  }

  // 3. Who holds it, while executing.
  if (state === "executing" && clean(row?.holder)) {
    const held = heldFor(row?.minutesHeld);
    const out = [label("HELD BY"), ...wrap(`${paint("bold", clean(row!.holder))}${held ? ` for ${held}` : ""}`, 2, 2)];
    if (opts.launch) out.push(ticketLaunchLine(opts.launch, inner, paint));
    if (row?.stalled) out.push(...wrap(`${paint("ask", "STALLED")}  the claim outlived its lease with no heartbeat`, 2, 2));
    const last = full?.progress[0];
    if (last) out.push(...wrap(`${paint("dim", `last said${when(last.at) ? ` ${when(last.at)}` : ""}:`)} ${clean(last.note)}`, 2, 3));
    blocks.push(out);
  }

  // 4. What it asks.
  const asks = [label("ASKS")];
  if (full) {
    const body = bodyLines(full.body, !!full.check);
    if (!body.length) asks.push(`  ${paint("dim", "The ticket has no body.")}`);
    for (const line of body) {
      if (!line) {
        asks.push("");
        continue;
      }
      const item = /^([-*•]|\d+[.)])\s/.exec(line);
      asks.push(...wrap(line, 2, 400, /^done when\b/i.test(line) ? "bold" : undefined, item ? item[0].length : 0));
    }
  } else if (row?.doneWhen) {
    asks.push(...wrap(clean(row.doneWhen), 2, 8, "bold"));
  } else {
    asks.push(`  ${paint("dim", read ? "Not read." : "…")}`);
  }
  blocks.push(asks);

  // 4b. Its statecharts, drawn; the block lines stay in the body text above.
  const charts = chartsOf(full);
  if (charts.length) {
    const errors = chartErrors(charts);
    blocks.push([
      `${label("STATECHART")}${charts.length > 1 ? `  ${paint("dim", `${charts.length} charts`)}` : ""}${errors ? `  ${paint("yellow", chartErrorWord(errors))}` : ""}`,
      ...chartLines(charts, 2, inner, !!opts.color),
    ]);
  } else if (!read && row?.charts) {
    blocks.push([label("STATECHART"), `  ${paint("dim", "…")}`]);
  }

  // 4c. Done: the plan against the chart the result states, which is the agent's word, not a reading of the code.
  if (full && state === "done" && charts.length) {
    blocks.push([`${label("TICKET AGAINST BUILT")}  ${paint("dim", "as the agent states it")}`, ...builtLines(pairingOf(full, charts), inner, !!opts.color, paint)]);
  }

  // 4d. What it links: each note or roadmap item, its kind and title, the first lines of its body.
  if (full?.linked?.length) {
    const out = [`${label("LINKED")}  ${paint("dim", plural(full.linked.length, "item"))}`];
    for (const l of full.linked) {
      const status = clean(l.status);
      const title = clean(l.title);
      const kind = clean(l.kind) || "item";
      const rest = [title ? paint("bold", title) : "", status ? paint("dim", status) : ""].filter(Boolean).join(paint("dim", " · "));
      // The kind, then the title and status beside it, wrapped under the title.
      const beside = rest ? wrap(rest, 2, 2, undefined, kind.length + 2) : [""];
      out.push(`  ${paint("dim", kind)}${rest ? `  ${beside[0].trimStart()}` : ""}`, ...beside.slice(1));
      const lines = l.body.split("\n").map((x) => clean(x)).filter(Boolean);
      for (const line of lines.slice(0, LINKED_BODY_LINES)) out.push(...wrap(line, 4, 2));
      if (lines.length > LINKED_BODY_LINES) out.push(`    ${paint("dim", "…")}`);
      if (!lines.length) out.push(`    ${paint("dim", "empty")}`);
    }
    blocks.push(out);
  }

  // 4e. Its edit history, newest first: who, when, what changed, and whether it cost the approval.
  if (full?.audit?.length) {
    const n = full.audit.length;
    const out = [`${label("CHANGED")}  ${paint("dim", `${plural(n, "edit")}, newest first`)}`];
    for (const e of full.audit.slice(0, TICKET_AUDIT_SHOWN)) {
      const actor = clean(e.actor);
      const meta = [!actor || actor === "unknown" ? "someone" : actor, when(e.at)].filter(Boolean).join(" · ");
      out.push(`  ${paint("dim", meta)}${e.reverted ? `  ${paint("yellow", "reverted")}` : ""}`);
      const summary = clean(e.summary) || [e.change.join(", "), e.fromState && e.toState ? `${clean(e.fromState)} → ${clean(e.toState)}` : ""].filter(Boolean).join(": ");
      if (summary) out.push(...wrap(summary, 4, 3));
    }
    if (n > TICKET_AUDIT_SHOWN) out.push(`  ${paint("dim", `and ${n - TICKET_AUDIT_SHOWN} older`)}`);
    blocks.push(out);
  }

  // 5. The check command the gate runs.
  if (full?.check) blocks.push([label("CHECK"), ...wrap(clean(full.check), 2, 8, "bold")]);
  else if (full && checkNotOnOwnLine(full.body)) blocks.push([label("CHECK"), ...wrap(CHECK_NOT_OWN_LINE, 2, 3, "yellow")]);

  // 6. The result.
  const result = full ? full.result : row?.resultLine;
  if (result) blocks.push([label("RESULT"), ...bodyLines(result, false).flatMap((l) => (l ? wrap(l, 2) : [""]))]);

  // 7. Progress, newest first.
  if (full?.progress.length) {
    const n = full.progress.length;
    const out = [`${label("PROGRESS")}  ${paint("dim", `${plural(n, "entry", "entries")}, newest first`)}`];
    for (const p of full.progress.slice(0, TICKET_PROGRESS_SHOWN)) {
      const meta = [when(p.at), clean(p.by)].filter(Boolean).join(" · ");
      if (meta) out.push(`  ${paint("dim", meta)}`);
      out.push(...wrap(clean(p.note), 4, 6));
    }
    if (n > TICKET_PROGRESS_SHOWN) out.push(`  ${paint("dim", `and ${n - TICKET_PROGRESS_SHOWN} older`)}`);
    blocks.push(out);
  }

  // 8. Links, and who proposed and approved it.
  if (full?.links.length) blocks.push([label("LINKS"), ...full.links.map((l) => `  ${paint("repo", fit(clean(l), inner - 2))}`)]);
  const who = [full?.proposedBy ? `proposed by ${clean(full.proposedBy)}` : "", full?.approvedBy ? `approved by ${clean(full.approvedBy)}` : ""].filter(Boolean).join(" · ");
  if (who) blocks.push(wrap(who, 0, 2, "dim"));

  const body = blocks.flatMap((b, i) => (i > 0 ? ["", ...b] : b));
  return body.map((l, i) => fit(`  ${paint("dim", i === 0 ? "┌ " : i === body.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), opts.width));
}

// ── Plan ────────────────────────────────────────────────────────────────────
//
// A proposed epic read as one list: what it is, the decisions hiding in its
// text that the owner's rules have an opinion on, the tickets in order with
// their done conditions and checks, and what `A` will do. It is the epic's
// approval shown whole; approving is still `A`, then `y`, through approve.ts.

/** A plan as the live screen holds it: which epic, the selected ticket, what was read, and what `A` did. */
export type PlanRenderView = {
  epicId: string;
  /** Index of the selected ticket in the plan's list. Default 0. */
  selected?: number;
  /** Where the view is (keys.ts PanePlan `at`): absent, the plan's top; a landmark; or `tickets`, following the selected ticket. */
  at?: PlanStop;
  /** At a landmark: how many lines the view is scrolled into that block (a block taller than the view). Default 0. */
  into?: number;
  /** The epic and its tickets read whole (state.ts `loadPlan`); absent while reading. */
  read?: PlanRead;
  /** The owner's rules over that text (state.ts `planDecisions`); absent while reading. */
  decisions?: PlanDecisions;
  /**
   * The server approved it from this pane: `reading` until a board read made
   * after the approval is on screen, then `read`, when the plan shows what the
   * server now says for each ticket.
   */
  approved?: "reading" | "read";
  /** The plan of an epic that started without the owner (keys.ts startedKey, yieldBoardPlan): the action block says what started. */
  started?: true;
  /** A ticket of the plan opened in full: its id, its read, how far it is scrolled. */
  open?: { id: string; read?: PaneTicket | PaneTicketError; scroll?: number };
  /** The board's app chart (appview.ts), read when the plan opened and a ticket of it carries a chart; absent: not read. */
  appChart?: StoredAppChart;
};

/** Lines a ticket's done condition may take in the plan; its check, and the title. */
const PLAN_DONE_LINES = 3;
const PLAN_CHECK_LINES = 2;
const PLAN_TITLE_LINES = 2;
/** Lines the epic's description may take, its heading aside. */
const PLAN_INTRO_LINES = 12;

/**
 * An epic's body as the plan describes it: its paragraphs, each on one line,
 * without the statechart blocks (HOW IT WILL BEHAVE draws those) and without
 * fenced code.
 */
export function planDescription(body: string | undefined): string[] {
  return (body ?? "")
    .replace(/```[\s\S]*?```/g, "")
    .split(/\r?\n[ \t]*\r?\n/)
    .filter((p) => !/^\s*state[\s-]?chart\s*:/i.test(p))
    .map((p) => clean(p.replace(/\s+/g, " ")).trim())
    .filter(Boolean);
}

/** The words a plan uses for a verdict, in its colour. */
const verdictWord = (paint: Paint, v: Verdict) => paint(v === "deny" ? "deny" : "ask", v.toUpperCase());

/** "TDM-41, TDM-43 and TDM-44". */
const refList = (tickets: PaneTicketRow[]) => listJoin(tickets.map(ticketRefOf));

/** What a plan ticket's entry is built from. */
type PlanTicketCtx = {
  t: PaneTicketRow;
  read?: PaneTicket | PaneTicketError;
  /** Its place in the list, from 1, padded to the widest number. */
  num: string;
  refWidth: number;
  selected: boolean;
  /** Its decision hits, deny first. */
  hits: PlanHit[];
  /** Where the lines under the head start, and the width they all fit (inside the box). */
  indent: number;
  width: number;
  wrap: (text: string, indent: number, max?: number, style?: Style, hang?: number) => string[];
  /** `prefix` kept whole (its spaces too) at `indent`, then `text` wrapped beside it, the next lines under the text. */
  lead: (prefix: string, text: string, indent: number, max?: number, style?: Style) => string[];
  paint: Paint;
  /** ANSI colour on: what `renderStatechart` is told. */
  color: boolean;
  /** What the ticket-quality contract reads in it (its surfaces, its warnings); absent until its body is read. */
  review?: TicketReview;
};

/** The head: the mark, the number, the ref and the title, wrapped; a ticket with a hit gets the hit's glyph at the end. */
function planTicketHead(c: PlanTicketCtx): string[] {
  const { t, paint } = c;
  const title = clean(c.read?.ok ? c.read.title : t.title) || "(no title)";
  const lines = c.lead(`${rowMark(c.selected, paint)}${paint("bold", c.num)}  ${paint("bold", pad(ticketRefOf(t), c.refWidth))}  `, title, 0, PLAN_TITLE_LINES, "bold");
  // The marks after the title when they fit there, else on the lines under it.
  const marks = planMarkParts(c);
  const last = lines.length - 1;
  if (!marks.length) return lines;
  const joined = marks.join(paint("dim", " · "));
  if (visibleWidth(lines[last]) + 2 + visibleWidth(joined) <= c.width) lines[last] += `  ${joined}`;
  else lines.push(...c.wrap(joined, c.indent, 2));
  return lines;
}

/** The marks on a ticket's head: its decision hits (the glyph the decisions block uses), its own approval, a state other than proposed. */
function planMarkParts(c: PlanTicketCtx): string[] {
  const { t, paint } = c;
  const parts: string[] = [];
  const deny = c.hits.filter((h) => h.verdict === "deny").length;
  const ask = c.hits.length - deny;
  if (deny) parts.push(paint("deny", `◆ ${deny > 1 ? `${deny} DENY` : "DENY"}`));
  if (ask) parts.push(paint("ask", `◆ ${ask > 1 ? `${ask} ASK` : "ASK"}`));
  const errors = c.read?.ok ? chartErrors(chartsOf(c.read)) : 0;
  if (errors) parts.push(paint("yellow", chartErrorWord(errors)));
  const own = c.read?.ok ? c.read.requiresApproval : t.requiresApproval;
  const state = clean(c.read?.ok ? c.read.state : t.state) || "?";
  if (own && !FINISHED.has(state)) parts.push(paint("yellow", "needs its own approval"));
  if (state !== "proposed") parts.push(paintStanding(paint, standingOf({ state, ...(t.waits ? { waits: t.waits } : {}) })));
  return parts;
}

/** A read of the ticket that failed, under its head. */
function planTicketUnread(c: PlanTicketCtx): string[] {
  return c.read && !c.read.ok ? c.wrap(`could not read it: ${firstSentence(c.read.error)}`, c.indent, 2, "yellow") : [];
}

/** Its done condition: the "Done when" sentence, or `no done condition` in the warning colour. */
function planTicketDone(c: PlanTicketCtx): string[] {
  const done = c.read?.ok ? doneWhenOf(c.read.body) : c.t.doneWhen;
  return done ? c.wrap(clean(done), c.indent, PLAN_DONE_LINES) : c.wrap("no done condition", c.indent, 1, "yellow");
}

/** Its check command, or `no check` in the warning colour. */
function planTicketCheck(c: PlanTicketCtx): string[] {
  const check = c.read?.ok ? c.read.check : c.t.check;
  const misplaced = c.read?.ok ? checkNotOnOwnLine(c.read.body) : c.t.checkNotOwnLine;
  if (!check) return misplaced ? c.wrap(CHECK_NOT_OWN_LINE, c.indent, 2, "yellow") : c.wrap("no check", c.indent, 1, "yellow");
  return c.wrap(`${c.paint("dim", "check")} ${clean(check)}`, c.indent, PLAN_CHECK_LINES, undefined, 6);
}

/** How many surfaces a ticket's entry names before it counts the rest, as the web's card does. */
const PLAN_SURFACES_SHOWN = 2;

/**
 * What the ticket-quality contract reads in it, once its body is in: the
 * surfaces it names (2, then `+N`), and its warnings in the warning colour.
 * `no done condition` is left to the done line above, which already says it,
 * and the check command to the check line.
 */
function planTicketReview(c: PlanTicketCtx): string[] {
  const r = c.review;
  if (!r) return [];
  const out: string[] = [];
  // The check command is on the line above: not counted again as something it touches.
  const check = c.read?.ok ? c.read.check : c.t.check;
  const surfaces = r.surfaces.filter((x) => x !== check);
  if (surfaces.length) {
    const shown = surfaces.slice(0, PLAN_SURFACES_SHOWN).map(clean);
    const more = surfaces.length - PLAN_SURFACES_SHOWN;
    const tail = more > 0 ? ` ${c.paint("dim", `+${more}`)}` : "";
    const label = `${c.paint("dim", "touches")} `;
    const room = Math.max(1, c.width - c.indent);
    const one = `${label}${shown.join(", ")}${tail}`;
    // On one line when they fit; else one surface a line under the label, a long path cut at the edge.
    const lines = visibleWidth(one) <= room ? [one] : shown.map((x, i) => `${i ? " ".repeat(8) : label}${x}${i === shown.length - 1 ? tail : ""}`);
    out.push(...lines.map((l) => `${" ".repeat(c.indent)}${fit(l, room)}`));
  }
  const saysNoDone = !(c.read?.ok ? doneWhenOf(c.read.body) : c.t.doneWhen);
  const words = WARNING_ORDER.filter((code) => r.warnings.some((w) => w.code === code) && !(code === "no_done_condition" && saysNoDone)).map((code) => WARNING_LABEL[code]);
  if (words.length) out.push(...c.wrap(words.join(" · "), c.indent, 2, "yellow"));
  return out;
}

/** Its statecharts, drawn with their problems; before the body is read, one dim line saying they are coming. */
function planTicketChart(c: PlanTicketCtx): string[] {
  if (c.read?.ok) return chartLines(chartsOf(c.read), c.indent, c.width, c.color);
  if (c.read || !c.t.charts) return [];
  return c.wrap(c.t.charts === 1 ? "a statechart, reading it…" : `${c.t.charts} statecharts, reading them…`, c.indent, 1, "dim");
}

/**
 * A ticket's entry in the plan, part by part, top to bottom. A part returns
 * its lines (none to leave it out); a new block under each ticket is a new
 * part here, and the list around it does not change.
 */
const PLAN_TICKET_PARTS: ((c: PlanTicketCtx) => string[])[] = [planTicketHead, planTicketUnread, planTicketDone, planTicketCheck, planTicketReview, planTicketChart];

/** The last review worked out, by the read it came from: a frame redrawn with the same read does not run the rules again. */
let lastReview: { read: PlanRead; ids: string; review: PlanReview } | undefined;

/**
 * The plan read by the ticket-quality contract (`reviewPlan`, the code
 * epic_propose and the web's plan review run), over every ticket of the epic
 * whose body is read, in plan order. Undefined until the bodies are in.
 */
function planReviewOf(tickets: PaneTicketRow[], read: PlanRead | undefined): PlanReview | undefined {
  if (!read) return undefined;
  const ids = tickets.map((t) => t.id).join(",");
  if (lastReview?.read === read && lastReview.ids === ids) return lastReview.review;
  const batch = tickets.flatMap((t) => {
    const r = read.tickets[t.id];
    return r?.ok ? [{ id: t.id, title: r.title, body: r.body, linked: !!r.linksContext }] : [];
  });
  const review = reviewPlan(batch, !!(read.epic.ok && read.epic.linksContext));
  lastReview = { read, ids, review };
  return review;
}

/**
 * The plan's heading lines from its review: the packages the whole plan names,
 * and how many tickets carry each kind of warning (the warning colour), or that
 * every ticket names a surface and states a done condition. None before the
 * bodies are read.
 */
function planReviewLines(review: PlanReview | undefined, wrap: PlanTicketCtx["wrap"], paint: Paint, width: number): string[] {
  if (!review || !review.total) return [];
  const codes = WARNING_ORDER.filter((c) => (review.counts.get(c) ?? 0) > 0);
  // Each kind kept whole on its line, as the Board's counts are.
  const warnings = codes.length
    ? flow(codes.map((c) => paint("yellow", `${review.counts.get(c)} ${WARNING_LABEL[c]}`)), paint("dim", " · "), width).slice(0, 3)
    : wrap("Every ticket names a surface and states a done condition.", 0, 2, "dim");
  // What the plan touches is its own block (TOUCHES), not a line here.
  return warnings;
}

/** What `A` will do, said before it is pressed; or, once it was, what the server now says for each ticket. */
function planActionLines(epic: BoardEpic, view: PlanRenderView, opts: RenderOptions, wrap: PlanTicketCtx["wrap"], paint: Paint): string[] {
  const tickets = epic.tickets;
  /** One line per ticket: its state as the board has it now, and what that means for the work. */
  const ticketsNow = (): string[] => {
    const lines: string[] = [];
    const refWidth = Math.max(0, ...tickets.map((t) => visibleWidth(ticketRefOf(t))));
    const stateWidth = Math.max(0, ...tickets.map((t) => visibleWidth(standingOf(t).word)));
    for (const t of tickets) {
      const st = clean(t.state) || "?";
      const shown = standingOf(t);
      const said =
        st === "proposed"
          ? paint("yellow", "still waits for its own approval")
          : st === "approved"
            ? t.waits
              ? "released; starts once that ticket is done"
              : "released to agents"
            : st === "executing"
              ? `taken by ${clean(t.holder) || "an agent"}`
              : st === "done"
                ? "done"
                : paintState(paint, st);
      // One line each, never wrapped: the meaning for the work is cut at the edge.
      lines.push(fit(`  ${paint("bold", pad(ticketRefOf(t), refWidth))}  ${paintStanding(paint, shown, pad(shown.word, stateWidth))}  ${said}`, Math.max(1, (opts.width ?? 80) - 4)));
    }
    if (!tickets.length) lines.push(...wrap("The epic has no tickets.", 2, 1, "dim"));
    return lines;
  };
  if (view.approved) {
    const out = [`${paint("allow", "APPROVED")}  ${paint("dim", "as the server has it now")}`];
    // The board on screen is from before the approval until the next board read lands.
    if (view.approved === "reading") return [...out, ...wrap("Reading the board again…", 2, 1, "dim")];
    return [...out, ...ticketsNow()];
  }
  if (view.started && epic.state === "approved") {
    // Born approved: nothing was asked. What started is said, and what of it does wait, if anything.
    const waits = tickets.filter((t) => t.state === "proposed");
    const out = [
      `${paint("allow", "STARTED")}  ${waits.length ? paint("yellow", `${plural(waits.length, "ticket")} waiting`) : paint("dim", "nothing waiting")}`,
      ...ticketsNow(),
    ];
    if (waits.length && opts.keys !== false && !opts.answerBlocked) out.push(...wrap(`A approves ${waits.length === 1 ? "it" : "them"}, after a y: ${refList(waits)}.${waits.length > 1 ? " i on one, then A, approves that one alone." : ""}`, 2, 3));
    return out;
  }
  if (epic.state === "rejected") {
    // Rejecting an epic moves the epic alone (the server's RejectAction): its tickets keep their states.
    const still = tickets.filter((t) => t.state === "proposed");
    const out = [`${paintState(paint, "rejected", "REJECTED")}  ${paint("dim", "as the server has it now")}`];
    out.push(
      ...wrap(
        still.length
          ? `Its tickets were not touched: ${refList(still)} ${still.length === 1 ? "is" : "are"} still proposed, each waiting for its own approval.`
          : "Its tickets were not touched.",
        2,
        4
      )
    );
    return out;
  }
  // Nothing to approve: no pinned block (the key hints are in the footer).
  if (epic.state !== "proposed") return [];

  const proposed = tickets.filter((t) => t.state === "proposed");
  const go = proposed.filter((t) => !t.requiresApproval);
  const wait = proposed.filter((t) => t.requiresApproval);
  const denied = new Set((view.decisions?.hits ?? []).filter((h) => h.verdict === "deny" && h.taskId).map((h) => h.taskId));
  const refused = tickets.filter((t) => denied.has(t.id));
  const out = [paint("bold", "IF APPROVED")];
  out.push(...wrap(go.length ? `${plural(go.length, "ticket goes", "tickets go")} to agents now: ${refList(go)}.` : "No ticket goes to agents now.", 2, 3));
  if (wait.length) out.push(...wrap(`${paint("yellow", `${plural(wait.length, "ticket")} still ${wait.length === 1 ? "waits" : "wait"} for ${wait.length === 1 ? "its" : "their"} own approval`)}: ${refList(wait)}.`, 2, 3));
  if (refused.length) {
    out.push(
      ...wrap(
        `${paint("deny", `${plural(refused.length, "ticket")} with a deny hit`)} ${refused.length === 1 ? "is" : "are"} refused when ${refused.length === 1 ? "it lands" : "they land"} unless ${refused.length === 1 ? "it is" : "they are"} changed: ${refList(refused)}.`,
        2,
        3
      )
    );
  }
  if (opts.keys === false) return [...out, ...wrap("Approve it in the live pane, or on the board.", 2, 1, "dim")];
  if (opts.answerBlocked) return [...out, ...wrap(`Approving here is off: ${clean(opts.answerBlocked)}. Approve on the board.`, 2, 3, "yellow")];
  const nav = (k: string, what: string) => `${paint("bold", k)} ${paint("dim", what)}`;
  out.push(
    "",
    ...flow(
      [nav("A", "approves the epic, after a y"), nav("X", "rejects it, with a reason"), nav("j/k", "move"), nav("i", "opens a ticket"), nav("esc", "back")],
      paint("dim", " · "),
      Math.max(1, (opts.width ?? 80) - 4)
    )
  );
  return out;
}

/** The tickets a plan lists, and the epic it is: from the Board, in ticket order. */
function planEpicOf(model: BoardModel, id: string): BoardEpic | undefined {
  return model.epics.find((e) => e.id === id);
}

// ── the plan's blocks ──
//
// A plan is a document of blocks, top to bottom, each drawn by one function
// from the same context: PLAN (what it is), the epic's first paragraph, HOW IT
// WILL BEHAVE (the epic's own chart), DECISIONS (what in it needed the owner),
// TOUCHES (the packages and files it names, and where two tickets meet),
// PROGRESS (the epic's bar), TICKETS (one line each, the selected one open).
// A new block is one more function in PLAN_BLOCKS; the others do not change.

/** What every block of a plan is drawn from. */
type PlanCtx = {
  state: PaneState;
  view: PlanRenderView;
  opts: RenderOptions;
  epic: BoardEpic;
  tickets: PaneTicketRow[];
  read?: PlanRead;
  /** The ticket-quality contract over the bodies read (surfaces, warnings); absent until they are in. */
  review?: PlanReview;
  /** The selected ticket's index. */
  sel: number;
  /** The view is on the tickets: the selected one carries the row cursor. At the plan's top or a landmark the cursor is there instead, and no ticket is marked. */
  cursor: boolean;
  paint: Paint;
  color: boolean;
  /** The text helpers for a block `width` wide. */
  text: (width: number) => { wrap: PlanTicketCtx["wrap"]; lead: PlanTicketCtx["lead"] };
  /** Set by the TICKETS block: the selected ticket's entry, as lines of that block. */
  span?: [number, number];
};

/** One block: its landmark name (the heading the scroll names) and its lines at `width`; none leaves it out. */
type PlanBlock = { name: string; draw: (c: PlanCtx, width: number) => string[] };

/** The words a plan uses for what a ticket's state means for its decision. */
function decisionState(paint: Paint, state: string): string {
  if (state === "proposed") return paint("ask", "waiting");
  if (state === "rejected") return paint("deny", "refused");
  if (state === "failed") return paintState(paint, "failed");
  return paint("allow", "allowed");
}

/** One reason in a few words: the rule's sentence, or the detector's finding by kind. */
function hitWords(h: PlanHit, paint: Paint): string {
  const v = paint(h.verdict === "deny" ? "deny" : "ask", h.verdict.toUpperCase());
  if (h.source !== "detector" || (h.say && h.ruleId)) return `${v}  rule ${paint("bold", `"${clean(h.say)}"`)}`;
  const what = h.kind === "dependency" ? "a new dependency" : h.kind === "datastore" ? "a new datastore or service" : h.kind === "env" ? "a new secret" : `a new ${clean(h.kind)}`;
  return `${v}  names ${what}: ${paint("name", clean(h.found))}`;
}

/**
 * HELD BY, first in a plan that waits on a trip (TDM-97), before the plan
 * itself: the rule or detector, its verdict, the sentence, the ticket (or the
 * epic) and the line of its text that matched; the other trips one line each.
 * Only on a proposed epic whose decisions are read and hold the epic or a
 * ticket still proposed.
 */
function planHeldBlock(c: PlanCtx, width: number): string[] {
  const d = c.view.decisions;
  if (clean(c.epic.state) !== "proposed" || !d || d.error) return [];
  const waiting = new Map(c.tickets.filter((t) => t.state === "proposed").map((t) => [t.id, t]));
  const trips = d.hits
    .filter((h) => h.epic || (h.taskId && waiting.has(h.taskId)))
    .map((h) => ({ trip: h, who: h.epic ? "the epic" : ticketRefOf(waiting.get(h.taskId!)!) }));
  const lines = heldByLines(trips, width, c.paint);
  if (lines.length && d.epicHeld) lines.push(...c.text(width).wrap("A trip in the epic's own text holds every ticket under it.", 2, 2, "dim"));
  return lines;
}

/** PLAN: the title, who proposed it and how long ago, the counts, what the quality contract reads in it. */
function planHeadBlock(c: PlanCtx, width: number): string[] {
  const { paint, epic, tickets, read } = c;
  const { wrap, lead } = c.text(width);
  const epicRead = read?.epic.ok ? read.epic : undefined;
  const now = toMs(c.opts.now ?? c.state.readAt);
  const title = clean(epicRead?.title || epic.title) || clean(epic.id).slice(0, 8);
  const proposedBy = clean(epicRead?.proposedBy ?? epic.proposedBy);
  const createdAt = epicRead?.createdAt ?? epic.createdAt;
  const age = createdAt && Number.isFinite(now) ? ago(createdAt, now) : "?";
  const who = [proposedBy ? `proposed by ${proposedBy}` : "", age !== "?" ? age : ""].filter(Boolean).join(" · ");
  const own = tickets.filter((t) => t.requiresApproval && !FINISHED.has(t.state)).length;
  // Charts: from the bodies once read, from the board rows' counts before; problems only once read.
  const ticketCharts = tickets.map((t) => {
    const r = read?.tickets[t.id];
    return r?.ok ? chartsOf(r) : undefined;
  });
  const charted = tickets.filter((t, i) => (ticketCharts[i]?.length ?? t.charts ?? 0) > 0).length;
  const problems = chartProblems([...chartsOf(epicRead), ...ticketCharts.flatMap((x) => x ?? [])]);
  const counts = [
    plural(tickets.length, "ticket"),
    // No chart anywhere is said once, by the NOW block under this one.
    charted ? `${charted} ${charted === 1 ? "carries" : "carry"} a chart` : "",
    problems ? paint("yellow", plural(problems, "chart problem")) : "",
    own ? paint("yellow", `${own} ${own === 1 ? "needs its" : "need their"} own approval`) : "",
  ]
    .filter(Boolean)
    .join(paint("dim", " · "));
  const st = clean(epic.state) || "?";
  return [
    ...lead(`${paint("bold", "EPIC")}  `, `${paint("bold", title)}${st !== "proposed" ? ` ${paint("dim", "·")} ${paintStanding(paint, epicStanding(epic))}` : ""}`, 0, 3),
    ...(who ? wrap(who, 0, 2, "dim") : []),
    ...wrap(counts, 0, 2),
    ...planReviewLines(c.review, wrap, paint, width),
  ];
}

/**
 * DESCRIPTION: the epic's description, which is what the owner approves. The
 * whole body once the epic is read (its statecharts aside), its first paragraph
 * from the board's list before that; at most PLAN_INTRO_LINES lines, and a line
 * saying how many were cut. A read of the epic that failed says so.
 */
function planIntroBlock(c: PlanCtx, width: number): string[] {
  const { wrap } = c.text(width);
  const { paint } = c;
  const epicRead = c.read?.epic.ok ? c.read.epic : undefined;
  const paras = epicRead ? planDescription(epicRead.body) : c.epic.intro ? [clean(c.epic.intro)] : [];
  const all = paras.flatMap((para, i) => [...(i ? [""] : []), ...wrap(para, 2)]);
  const cut = all.length > PLAN_INTRO_LINES ? all.length - (PLAN_INTRO_LINES - 1) : 0;
  const lines = cut ? [...all.slice(0, PLAN_INTRO_LINES - 1), ...wrap(`… ${plural(cut, "more line")} of the epic's text`, 2, 1, "dim")] : all;
  const out = [paint("bold", "DESCRIPTION"), ...(lines.length ? lines : wrap(!c.read ? "…" : "The epic has no description.", 2, 1, "dim"))];
  if (c.read && !c.read.epic.ok) out.push(...wrap(`Could not read the epic itself: ${firstSentence(c.read.epic.error)}`, 2, 2, "yellow"));
  return out;
}

/** A plan's tickets as its charts number them: from the bodies read whole when they are in, else from what the board rows carry. */
function planChartTickets(tickets: PaneTicketRow[], read?: PlanRead): PlanChartTicket[] {
  return tickets.map((t, i) => {
    const r = read?.tickets[t.id];
    const body = r?.ok ? r.body : t.chartText?.body;
    return {
      num: i + 1,
      ref: ticketRefOf(t),
      state: clean(r?.ok ? r.state : t.state) || "?",
      title: clean(r?.ok ? r.title : t.title),
      ...(body ? { body } : {}),
      // How far it is, for the machine's strokes and its line under the machine: from the board row, which every board read renews.
      ...(t.holder ? { holder: clean(t.holder) } : {}),
      ...(t.minutesHeld !== undefined ? { minutesHeld: t.minutesHeld } : {}),
      ...(t.built ? { built: t.built } : {}),
    };
  });
}

/** One of the epic's own statecharts, drawn under its name in `width` columns. */
function epicChartDrawn(ch: Statechart, width: number, color: Color | undefined, paint: Paint): string[] {
  const d = drawStatechart(ch, { width: Math.max(1, width), ...(color ? { color } : {}) });
  return [paint("bold", clean(ch.name) || "(unnamed)"), ...d.lines.slice(d.form === "list" ? 2 : 0)];
}

/** A chart's problems, one line each: the line of its text, the level, what is wrong. */
const chartProblemLines = (ch: Statechart, paint: Paint): string[] =>
  ch.problems.map((p) => `${paint("dim", `line ${p.line}`)}  ${paint(p.level === "error" ? "red" : "yellow", p.level)}  ${clean(p.message)}`);

/**
 * HOW IT WILL BEHAVE, read before the decisions: the machines the plan's
 * tickets change, drawn as the app chart view draws them (appview.ts
 * `planChartLines`) with the plan's numbers on what each ticket adds, changes
 * or removes; then the epic's own statechart, drawn, with its problems.
 */
function planBehaveBlock(c: PlanCtx, width: number): string[] {
  const { paint } = c;
  const { wrap } = c.text(width);
  const epicCharts = chartsOf(c.read?.epic.ok ? c.read.epic : undefined);
  const behave = paint("bold", "HOW IT WILL BEHAVE");
  const tickets = planChartTickets(c.tickets, c.read);
  const machines = planChartLines(c.view.appChart, tickets, { width: Math.max(1, width - 2), ...(c.color ? { color: c.opts.color ?? true } : {}) });
  const out: string[] = [];
  if (machines) {
    const n = machines.machines.length;
    const built = progressWords(machines.progress);
    out.push(`${behave}  ${paint("dim", `${plural(n, "machine")} it changes${built ? ` · ${built}` : ""}${c.opts.keys === false ? "" : " · c opens the app chart"}`)}`, ...machines.lines.map((l) => `  ${l}`));
  }
  if (epicCharts.length) {
    const errors = chartErrors(epicCharts);
    const what = epicCharts.length === 1 ? "the epic's statechart" : `the epic's ${epicCharts.length} statecharts`;
    const drawn = epicCharts.flatMap((ch, i) => [...(i ? [""] : []), ...epicChartDrawn(ch, width - 2, c.color ? (c.opts.color ?? true) : undefined, paint)]);
    const problems = epicCharts.flatMap((ch) => chartProblemLines(ch, paint));
    if (out.length) out.push("");
    out.push(
      machines ? paint("dim", what) : `${behave}  ${paint("dim", what)}${errors ? `  ${paint("yellow", chartErrorWord(errors))}` : ""}`,
      ...[...drawn, ...problems].map((l) => fit(`  ${l}`, width))
    );
  }
  if (!c.read && c.epic.charts) {
    const reading = wrap(c.epic.charts === 1 ? "the epic's statechart, reading it…" : `the epic's ${c.epic.charts} statecharts, reading them…`, 2, 1, "dim");
    return out.length ? [...out, "", ...reading] : [behave, ...reading];
  }
  // Nothing to draw: the NOW block at the top already says the plan has no state machine, in one line.
  return out;
}

/** From this many columns (the pane's, the box's edges included) the NOW block draws the tickets and the machine side by side. */
export const PLAN_NOW_SIDE_BY_SIDE = 80;
/** Columns the machine keeps beside the tickets at least, and the gap between the two. */
const PLAN_NOW_MACHINE_MIN = 28;
const PLAN_NOW_GAP = 3;
/** States the machine lists at most in the NOW block; more are counted on its last line. */
const PLAN_NOW_STATES = 12;

/** A ticket's row in the NOW block, uncut: its ref padded to `refWidth`, its state word, and for a ticket in flight its holder after it. */
function planNowRow(t: PaneTicketRow, refWidth: number, paint: Paint): string {
  const s = standingOf(t);
  const holder = t.state === "executing" ? clean(t.holder) : "";
  return `${paint("bold", pad(ticketRefOf(t), refWidth))}  ${paintStanding(paint, s)}${holder ? `  ${paint("name", holder)}` : ""}`;
}

/** The NOW block's ticket rows: one line each, never wrapped, cut at `width`. */
function planNowRows(c: PlanCtx, width: number): string[] {
  const refWidth = Math.max(0, ...c.tickets.map((t) => visibleWidth(ticketRefOf(t))));
  return c.tickets.map((t) => fit(planNowRow(t, refWidth, c.paint), width));
}

/** The natural width of the NOW block's ticket rows: the widest of them, uncut. */
function planNowRowsWidth(tickets: PaneTicketRow[]): number {
  const refWidth = Math.max(0, ...tickets.map((t) => visibleWidth(ticketRefOf(t))));
  return Math.max(0, ...tickets.map((t) => visibleWidth(planNowRow(t, refWidth, painter(false)))));
}

/**
 * The plan's machine in short for the NOW block, in `width`: its name and how
 * far it is, one line per state marked built, being built or planned
 * (chartdraw `shortChart`), and a line counting the plan's other machines. The
 * machine is the one in motion: the one its tickets are building most of, else
 * the first. With no ticket machine, the epic's own statechart, its states
 * marked by the epic (built once it is finished, planned before). Undefined
 * when the plan has no machine and none is still being read.
 */
function planNowMachine(c: PlanCtx, width: number): string[] | undefined {
  const { paint } = c;
  const w = Math.max(1, width);
  const color = c.color ? (c.opts.color ?? true) : undefined;
  const parts = planChartParts(c.view.appChart, planChartTickets(c.tickets, c.read), { width: w, ...(color ? { color } : {}) });
  const machines = parts?.machines ?? [];
  const epicCharts = chartsOf(c.read?.epic.ok ? c.read.epic : undefined).filter((ch) => !ch.problems.some((p) => p.level === "error"));
  if (machines.length) {
    const m = machines.reduce((best, x) => (x.progress.building > best.progress.building ? x : best), machines[0]);
    const counts = [progressWords(m.progress, true), progressWords(m.progress, true).split(" · ")[0], ""];
    const facts = counts.find((f) => visibleWidth(m.label) + (f ? 2 + visibleWidth(f) : 0) <= w) ?? "";
    const others = machines.length - 1 + epicCharts.length;
    return [
      fit(`${paint("bold", m.label)}${facts ? `  ${paint("dim", facts)}` : ""}`, w),
      ...m.short({ width: w, rows: PLAN_NOW_STATES }),
      ...(others ? [fit(paint("dim", `${plural(others, "more machine")} in this epic`), w)] : []),
    ];
  }
  if (epicCharts.length) {
    const ch = epicCharts[0];
    const style = c.epic.drained || clean(c.epic.state) === "done" ? "built" : "planned";
    const states = Object.fromEntries(chartStages(ch, {}).map((s) => [s.name, { style } as const]));
    const others = epicCharts.length - 1;
    return [
      fit(`${paint("bold", clean(ch.name) || "(unnamed)")}  ${paint("dim", "the epic's statechart")}`, w),
      ...shortChart(ch, { width: w, rows: PLAN_NOW_STATES, states, ...(color ? { color } : {}) }),
      ...(others ? [fit(paint("dim", `${plural(others, "more machine")} in this epic`), w)] : []),
    ];
  }
  if (parts?.broken.length) return [fit(paint("yellow", `No machine drawn: ${listJoin(parts.broken.map((b) => b.ref))} ${parts.broken.length === 1 ? "has a chart" : "have charts"} with an error.`), w)];
  // Still being read: the epic's chart, or a ticket's the board row counts but holds no text of.
  if (!c.read && (c.epic.charts || c.tickets.some((t) => t.charts))) return [fit(paint("dim", "Reading the epic's statechart…"), w)];
  return undefined;
}

/**
 * NOW, right under the plan's title: its tickets and its state machine at a
 * glance, before any of its text. From PLAN_NOW_SIDE_BY_SIDE columns the
 * ticket rows (one line each, never wrapped: ref, state, holder) sit on the
 * left and the machine in short on the right; under that the machine comes
 * first, the ticket rows under it. A plan with no machine: one dim line saying
 * so, and the rows the full width.
 */
function planNowBlock(c: PlanCtx, width: number): string[] {
  const { paint, tickets } = c;
  if (!tickets.length) return [];
  // The screen's columns (a frame's inset given back): 80 is the terminal's 80, framed or flat.
  const side = (c.opts.width ?? 0) + (c.opts.inset ?? 0) >= PLAN_NOW_SIDE_BY_SIDE;
  const leftWidth = side ? Math.max(1, Math.min(planNowRowsWidth(tickets), width - PLAN_NOW_GAP - PLAN_NOW_MACHINE_MIN)) : width;
  const rightWidth = side ? Math.max(1, width - PLAN_NOW_GAP - leftWidth) : width;
  const right = planNowMachine(c, rightWidth);
  if (!right) return [fit(paint("dim", "No state machine in this epic."), width), ...planNowRows(c, width)];
  if (!side) return [...right, "", ...planNowRows(c, width)];
  const left = planNowRows(c, leftWidth);
  // The marks' legend under the machine, when the ticket rows leave a line beside it.
  if (right.length < left.length) right.push(fit(paint("dim", STAGE_LEGEND), rightWidth));
  return joinColumns(
    [
      { lines: left, width: leftWidth },
      { lines: right, width: rightWidth },
    ],
    PLAN_NOW_GAP
  ).map((l) => l.trimEnd());
}

/**
 * DECISIONS: each ticket in the plan that tripped something, one entry each:
 * what tripped (the rule's sentence, or what a detector found) and what its
 * state means now (waiting, allowed, refused). A ticket held back with nothing
 * worked out again says it asked. None: one line saying no decision was found.
 */
function planDecisionsBlock(c: PlanCtx, width: number): string[] {
  const { paint, view, tickets } = c;
  const { wrap, lead } = c.text(width);
  const d = view.decisions;
  const head = paint("bold", "DECISIONS");
  if (!d) return [head, ...wrap("Reading the tickets, to check their text against the rules and this repo…", 2, 2, "dim")];
  if (d.error) return [head, ...wrap(`The rules file cannot be read, so the epic was not checked: ${clean(d.error)}`, 2, 4, "yellow")];
  const unread = tickets.filter((t) => view.read && !view.read.tickets[t.id]?.ok);
  const missed = unread.length ? wrap(`${refList(unread)} could not be read: ${unread.length === 1 ? "its" : "their"} text is not checked.`, 2, 2, "yellow") : [];
  // One entry per ticket, in plan order, the epic's own text first; a held-back ticket with no reason still listed.
  const entries: { who: string; state: string; hits: PlanHit[] }[] = [];
  const epicHits = d.hits.filter((h) => h.epic);
  if (epicHits.length) entries.push({ who: paint("dim", "the epic"), state: clean(c.epic.state), hits: epicHits });
  for (const t of tickets) {
    const hits = d.hits.filter((h) => h.taskId === t.id);
    const held = t.requiresApproval && t.state === "proposed";
    // A ticket held by the epic's own text (vcs.ts epicHeld) and nothing of its own is listed by the epic's entry above.
    if (hits.length || (held && !(d.epicHeld && epicHits.length))) entries.push({ who: paint("bold", ticketRefOf(t)), state: clean(t.state), hits });
  }
  if (!entries.length) {
    return [
      head,
      ...wrap("No decision found in this epic.", 2, 2),
      ...wrap("This reads the words in the tickets. The gate checks the real change when it lands or is committed.", 2, 3, "dim"),
      ...missed,
    ];
  }
  const waiting = entries.filter((e) => e.state === "proposed").length;
  const deny = d.hits.filter((h) => h.verdict === "deny").length;
  const ask = d.hits.length - deny;
  const counts = [waiting ? paint("ask", `${waiting} waiting`) : "", deny ? paint("deny", `${deny} deny`) : "", ask ? paint("ask", `${ask} ask`) : ""].filter(Boolean).join(paint("dim", " · "));
  const out = [`${head}  ${counts}`];
  const whoWidth = Math.max(...entries.map((e) => visibleWidth(e.who)));
  for (const e of entries) {
    const strong = e.hits.some((h) => h.verdict === "deny") ? "deny" : "ask";
    const what = e.hits.length ? e.hits.map((h) => hitWords(h, paint)).join(paint("dim", " · ")) : paint("dim", "asked for its own approval; nothing in the rules or this repo gives the reason now");
    out.push(...lead(`  ${paint(strong, "◆")} ${pad(e.who, whoWidth)}  ${pad(decisionState(paint, e.state), 7)}  `, what, 0, 3));
  }
  return [...out, ...missed];
}

/** A surface that is a file or a directory: a path with no space, not an endpoint; or a bare file name. */
const isPathSurface = (s: string) => !/\s/.test(s) && !s.startsWith("/") && (s.includes("/") || FILE_EXT_RE.test(s));
const FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|go|sql|json|css|scss|md|py|rs|rb|java|kt|swift|sh|ya?ml|toml)$/i;
/** A path that starts here is inside the one package its ticket names: `src/pane/keys.ts` in apps/mcp-gateway. */
const PACKAGE_RELATIVE = /^(?:src|test|tests|lib|cmd|pkg)\//;

/**
 * The packages a text names at the start of a path (`apps/api`), not inside
 * one: `internal/store` in `apps/api/internal/store/x.go` is a folder of
 * apps/api. The shared `namedPackages` reads both.
 */
function topPackages(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\w./@-])(apps|internal|packages|services|libs|supabase)\/([\w.-]+)/g)) out.add(`${m[1]}/${m[2]}`);
  return out;
}

/** What a plan touches: per package, its files and the tickets naming each; the tickets that name no file. */
export type PlanTouches = {
  packages: { name: string; files: Map<string, string[]>; tickets: string[] }[];
  /** Files two or more tickets name: they may collide. */
  collisions: { path: string; refs: string[] }[];
  /** Tickets that name no package and no file. */
  none: string[];
};

/**
 * The packages and files the tickets name, from the surfaces the ticket-quality
 * contract reads (`namedSurfaces`) and the packages each names at the start of a path.
 * A file is filed under the package its path starts with; a `src/...` path in
 * a ticket that names one package, under that package; any other path, under
 * its first directory. Endpoints and identifiers are not files. Packages with
 * the most tickets first.
 */
export function planTouches(tickets: PaneTicketRow[], read: PlanRead | undefined, review: PlanReview | undefined): PlanTouches {
  /** A folder named inside a longer path of the same ticket (`internal/api` in `apps/api/internal/api/x.go`) is that path's, not a surface of its own. */
  const inner = (s: string, all: string[]) => all.some((o) => o !== s && (o.includes(`/${s}/`) || o.endsWith(`/${s}`)));
  const pkgs = new Map<string, { files: Map<string, Set<string>>; tickets: Set<string> }>();
  const none: string[] = [];
  const touch = (pkg: string, file: string, ref: string) => {
    const p = pkgs.get(pkg) ?? { files: new Map(), tickets: new Set() };
    pkgs.set(pkg, p);
    p.tickets.add(ref);
    if (file) p.files.set(file, (p.files.get(file) ?? new Set()).add(ref));
  };
  for (const t of tickets) {
    const r = read?.tickets[t.id];
    const rv = review?.byId.get(t.id);
    if (!r?.ok || !rv) continue;
    const ref = ticketRefOf(t);
    const named = [...topPackages(`${r.title}\n${r.body}`)].sort();
    const check = r.check;
    let any = false;
    const paths = rv.surfaces.filter((x) => x !== check && isPathSurface(x));
    for (const s of paths.filter((x) => !inner(x, paths))) {
      const own = named.find((p) => s === p || s.startsWith(`${p}/`));
      if (own) touch(own, s === own ? "" : s.slice(own.length + 1), ref);
      else if (PACKAGE_RELATIVE.test(s) && named.length === 1) touch(named[0], s, ref);
      else if (s.includes("/")) touch(s.slice(0, s.indexOf("/")), s.slice(s.indexOf("/") + 1), ref);
      else touch("(no folder)", s, ref);
      any = true;
    }
    for (const p of named) {
      if (!pkgs.get(p)?.tickets.has(ref)) touch(p, "", ref);
      any = true;
    }
    if (!any) none.push(ref);
  }
  const packages = [...pkgs].map(([name, p]) => ({ name, files: new Map([...p.files].map(([f, refs]) => [f, [...refs]] as [string, string[]])), tickets: [...p.tickets] }));
  packages.sort((a, b) => b.tickets.length - a.tickets.length || a.name.localeCompare(b.name));
  const collisions = packages.flatMap((p) => [...p.files].filter(([, refs]) => refs.length > 1).map(([f, refs]) => ({ path: `${p.name}/${f}`, refs })));
  return { packages, collisions, none };
}

/** Files listed under the selected package, at most; the rest are counted. */
const TOUCH_FILES_SHOWN = 8;
/** Collisions listed at most; the rest are counted. */
const TOUCH_COLLISIONS_SHOWN = 6;

/**
 * TOUCHES as a short tree: the files two tickets meet in first, always, in the
 * accent; then each package with how many files and tickets; the files only
 * under the package (or packages) the selected ticket touches, each with the
 * tickets that name it; last, the tickets that name no file.
 */
function planTouchesBlock(c: PlanCtx, width: number): string[] {
  const { paint } = c;
  const { wrap, lead } = c.text(width);
  const head = paint("bold", "TOUCHES");
  if (!c.review) return [head, ...wrap("Reading the tickets…", 2, 1, "dim")];
  const t = planTouches(c.tickets, c.read, c.review);
  if (!t.packages.length) return [head, ...wrap("No ticket names a package or a file.", 2, 1, "dim")];
  const files = t.packages.reduce((n, p) => n + p.files.size, 0);
  const counts = [paint("dim", plural(t.packages.length, "package")), paint("dim", plural(files, "file")), t.collisions.length ? paint("accent", plural(t.collisions.length, "collision")) : ""].filter(Boolean).join(paint("dim", " · "));
  const out = [`${head}  ${counts}`];
  for (const x of t.collisions.slice(0, TOUCH_COLLISIONS_SHOWN)) {
    out.push(...lead(`  ${paint("accent", "◆")} `, `${paint("accent", clean(x.path))}  ${paint("dim", x.refs.join(", "))}`, 0, 2));
  }
  if (t.collisions.length > TOUCH_COLLISIONS_SHOWN) out.push(`    ${paint("dim", `and ${t.collisions.length - TOUCH_COLLISIONS_SHOWN} more`)}`);
  const selRef = c.tickets[c.sel] ? ticketRefOf(c.tickets[c.sel]) : "";
  const hot = new Set(t.collisions.map((x) => x.path));
  for (const p of t.packages) {
    const open = !!selRef && p.tickets.includes(selRef);
    const what = [p.files.size ? plural(p.files.size, "file") : "named", plural(p.tickets.length, "ticket")].join(" · ");
    // A group head, not a row the cursor goes to: no mark, the name bold, the counts dim.
    out.push(fit(`  ${paint("bold", clean(p.name))}  ${paint("dim", what)}`, width));
    if (!open) continue;
    // The selected ticket's own files first, then the rest, each by name.
    const list = [...p.files].sort(([a, ra], [b, rb]) => Number(rb.includes(selRef)) - Number(ra.includes(selRef)) || a.localeCompare(b));
    const nameW = Math.min(Math.max(8, Math.floor((width - 6) * 0.6)), Math.max(0, ...list.map(([f]) => visibleWidth(clean(f)))));
    for (const [f, refs] of list.slice(0, TOUCH_FILES_SHOWN)) {
      const collide = hot.has(`${p.name}/${f}`);
      const mark = collide ? `${paint("accent", "◆")} ` : "  ";
      const name = pad(fit(clean(f), nameW), nameW);
      out.push(fit(`    ${mark}${collide ? paint("accent", name) : name}  ${refs.map((r) => (r === selRef ? paint("bold", r) : paint("dim", r))).join(paint("dim", ", "))}`, width));
    }
    if (list.length > TOUCH_FILES_SHOWN) out.push(`      ${paint("dim", `and ${list.length - TOUCH_FILES_SHOWN} more files`)}`);
  }
  if (t.none.length) out.push(...wrap(`${paint("dim", "no file named")}  ${t.none.join(", ")}`, 2, 2));
  return out;
}

/** PROGRESS: the epic's segmented bar, done out of total, and the count per state. */
function planProgressBlock(c: PlanCtx, width: number): string[] {
  const { paint, tickets } = c;
  if (!tickets.length) return [];
  return [`${paint("bold", "PROGRESS")}  ${progressFigure(tickets, paint, true)}`, ...flow(countParts(tickets, paint), paint("dim", " · "), Math.max(1, width - 2)).map((l) => `  ${l}`)];
}

/** Some ticket of the plan names another by ref in an `After:` line, as the board read has them: FLOW is then a diagram and a `j` stop. */
export function planDeclaresOrder(tickets: PaneTicketRow[]): boolean {
  return tickets.some((t) => !!t.after?.length);
}

/**
 * FLOW: the plan's tickets in waves from their `After:` lines (flow.ts). The
 * bodies read for the plan when they are in, else the refs the board read
 * kept; every other ticket on the board, to look a predecessor up outside it.
 */
function planFlowBlock(c: PlanCtx, width: number): string[] {
  const model = boardModel(c.state);
  const asOrder = asOrderTask;
  const board = [...model.epics.flatMap((e) => e.tickets), ...model.loose, ...(model.todos ?? [])].map(asOrder);
  const plan: FlowTask[] = c.tickets.map((t) => {
    const r = c.read?.tickets[t.id];
    return {
      ...asOrder(t),
      ...(r?.ok ? { title: clean(r.title) || clean(t.title), body: r.body } : {}),
      ...(t.holder ? { holder: clean(t.holder) } : {}),
      ...(t.stalled ? { stalled: true } : {}),
    };
  });
  return flowLines(flowModel(plan, board), { width, paint: c.paint });
}

/** One ticket folded to one line: the mark, the number, the ref, the title cut to fit, its marks. */
function planTicketFolded(c: PlanTicketCtx): string[] {
  const { t, paint } = c;
  const base = `${rowMark(c.selected, paint)}${paint("bold", c.num)}  ${paint("bold", pad(ticketRefOf(t), c.refWidth))}  `;
  const marks = planMarkParts(c).join(paint("dim", " · "));
  const room = c.width - visibleWidth(base) - (marks ? 2 + visibleWidth(marks) : 0);
  const title = clean(c.read?.ok ? c.read.title : t.title) || "(no title)";
  return [fit(`${base}${fit(title, Math.max(8, room))}${marks ? `  ${marks}` : ""}`, c.width)];
}

/** TICKETS: one line each, in order; the selected one open, part by part (PLAN_TICKET_PARTS). */
function planTicketsBlock(c: PlanCtx, width: number): string[] {
  const { paint, tickets, view, read } = c;
  const { wrap, lead } = c.text(width);
  const out: string[] = [`${paint("bold", "TICKETS")}  ${paint("dim", tickets.length ? "in order · j/k move, the selected one open" : "none yet")}`];
  const numWidth = String(Math.max(1, tickets.length)).length;
  const refWidth = Math.max(0, ...tickets.map((t) => visibleWidth(ticketRefOf(t))));
  const indent = 2 + numWidth + 2 + refWidth + 2;
  tickets.forEach((t, i) => {
    const ctx: PlanTicketCtx = {
      t,
      read: read?.tickets[t.id],
      num: String(i + 1).padStart(numWidth),
      refWidth,
      selected: i === c.sel && c.cursor,
      hits: (view.decisions?.hits ?? []).filter((h) => h.taskId === t.id),
      indent: Math.min(indent, Math.max(2, width - 16)),
      width,
      wrap,
      lead,
      paint,
      color: c.color,
      ...(c.review?.byId.get(t.id) ? { review: c.review.byId.get(t.id) } : {}),
    };
    if (i !== c.sel) {
      out.push(...planTicketFolded(ctx));
      return;
    }
    const entry = PLAN_TICKET_PARTS.flatMap((part) => part(ctx));
    // The open entry stands apart from the folded lines around it.
    const gapAbove = i > 0 ? 1 : 0;
    if (gapAbove) out.push("");
    c.span = [out.length, out.length + entry.length];
    out.push(...entry, ...(i < tickets.length - 1 ? [""] : []));
  });
  return out;
}

/** The plan's blocks in order. */
const PLAN_BLOCKS: PlanBlock[] = [
  { name: "HELD BY", draw: planHeldBlock },
  { name: "EPIC", draw: planHeadBlock },
  { name: "NOW", draw: planNowBlock },
  { name: "DESCRIPTION", draw: planIntroBlock },
  { name: "HOW IT WILL BEHAVE", draw: planBehaveBlock },
  { name: "DECISIONS", draw: planDecisionsBlock },
  { name: "TOUCHES", draw: planTouchesBlock },
  { name: "FLOW", draw: planFlowBlock },
  { name: "PROGRESS", draw: planProgressBlock },
  { name: "TICKETS", draw: planTicketsBlock },
];

/**
 * The blocks j stops at on the way from the plan's top to its tickets, in
 * order. A block added to PLAN_BLOCKS that should be a stop is added here too.
 * FLOW is a stop only when the plan declares an order (`planDeclaresOrder`):
 * without one it is a single line.
 */
export const PLAN_LANDMARKS = ["DECISIONS", "TOUCHES", "FLOW"] as const;
/** The blocks of the plan's top, above the first landmark: j scrolls through them when they are taller than the view. */
const PLAN_TOP_BLOCKS = ["HELD BY", "EPIC", "NOW", "DESCRIPTION", "HOW IT WILL BEHAVE"];
export type PlanStop = (typeof PLAN_LANDMARKS)[number] | "tickets";

/** The blocks number keys jump to, by their names in PLAN_BLOCKS, in order: the landmarks j stops at, then TICKETS (keys.ts planStops). */
function planBlockNames(tickets: PaneTicketRow[]): string[] {
  return [...PLAN_LANDMARKS.filter((m) => m !== "FLOW" || planDeclaresOrder(tickets)), ...(tickets.length ? ["TICKETS"] : [])];
}

/** From this inner width DECISIONS and TOUCHES sit side by side. */
const PLAN_SIDE_BY_SIDE = 100;

/**
 * An epic's plan, in any state, top to bottom: the blocks of PLAN_BLOCKS
 * (blank lines between), then what `A` will do. `body` scrolls; `action`
 * stays under it. `selected` is the line span of the selected ticket's entry
 * in `body`; `landmarks` where each block starts, for the scroll's hints.
 */
export function renderPlanView(
  state: PaneState,
  view: PlanRenderView,
  opts: RenderOptions
): { body: string[]; action: string[]; selected?: [number, number]; landmarks: { line: number; name: string }[] } {
  const paint = painter(opts.color);
  const inner = Math.max(1, opts.width - 4);
  const text = (width: number) => {
    const wrap: PlanTicketCtx["wrap"] = (t, indent, max = 400, style, hang = 0) =>
      wrapWords(t, Math.max(1, width - indent - hang), max).map((l, i) => `${" ".repeat(indent + (i ? hang : 0))}${style ? paint(style, l) : l}`);
    const lead: PlanTicketCtx["lead"] = (prefix, t, indent, max = 400, style) => {
      const w = visibleWidth(prefix);
      return wrap(t, indent, max, style, w).map((l, i) => (i === 0 ? `${" ".repeat(indent)}${prefix}${l.slice(indent)}` : l));
    };
    return { wrap, lead };
  };
  const { wrap } = text(inner);
  const epic = planEpicOf(boardModel(state), view.epicId);
  if (!epic) return { body: wrap("This epic is no longer on the board.", 0, 2, "dim"), action: opts.keys === false ? [] : wrap("esc goes back.", 0, 1, "dim"), landmarks: [] };
  const tickets = epic.tickets;
  const c: PlanCtx = {
    state,
    view,
    opts,
    epic,
    tickets,
    ...(view.read ? { read: view.read } : {}),
    sel: clamp(view.selected ?? 0, 0, Math.max(0, tickets.length - 1)),
    cursor: view.at ? view.at === "tickets" : (view.selected ?? 0) > 0,
    paint,
    color: !!opts.color,
    text,
  };
  const review = planReviewOf(tickets, view.read);
  if (review) c.review = review;

  const body: string[] = [];
  const landmarks: { line: number; name: string }[] = [];
  let selected: [number, number] | undefined;
  // While number keys jump to blocks (keys.ts planBlocks): each block a key reaches shows its number before its head.
  const numbered = opts.numbers === "plan" ? planBlockNames(tickets) : [];
  const withNumber = (name: string, lines: string[], width: number) => {
    const n = numbered.indexOf(name) + 1;
    return n && lines.length ? [fit(`${numberMark(n, paint)}${lines[0]}`, width), ...lines.slice(1)] : lines;
  };
  const put = (name: string, lines: string[]) => {
    if (!lines.length) return;
    if (body.length) body.push("");
    landmarks.push({ line: body.length, name });
    body.push(...lines);
  };
  for (let i = 0; i < PLAN_BLOCKS.length; i++) {
    const b = PLAN_BLOCKS[i];
    const next = PLAN_BLOCKS[i + 1];
    // On a wide screen DECISIONS and TOUCHES side by side, each half the width.
    if (b.name === "DECISIONS" && next?.name === "TOUCHES" && inner >= PLAN_SIDE_BY_SIDE) {
      const half = Math.floor((inner - 3) / 2);
      const left = withNumber(b.name, b.draw(c, half), half);
      const right = withNumber(next.name, next.draw(c, inner - 3 - half), inner - 3 - half);
      put("DECISIONS", joinColumns([{ lines: left, width: half }, { lines: right, width: inner - 3 - half }], 3).map((l) => l.trimEnd()));
      i++;
      continue;
    }
    const lines = withNumber(b.name, b.draw(c, inner), inner);
    const at = body.length + (body.length && lines.length ? 1 : 0);
    put(b.name, lines);
    if (b.name === "TICKETS" && c.span) selected = [at + c.span[0], at + c.span[1]];
  }
  return { body, action: planActionLines(epic, view, opts, wrap, paint), ...(selected ? { selected } : {}), landmarks };
}

/**
 * The plan in `maxLines`: the section's heading, then the plan in a box like
 * the decision card's, the body scrolled to keep the selected ticket in view
 * and what `A` will do kept at the bottom. With a ticket of the plan open: that
 * ticket in full instead, scrolled as on the Board.
 */
function planSection(state: PaneState, opts: RenderOptions, paint: Paint, maxLines: number): string[] {
  const { width } = opts;
  const view = opts.plan!;
  const model = boardModel(state);
  const onBoard = opts.section === "board";
  const epic = planEpicOf(model, view.epicId);
  if (view.open) {
    const row = findBoardTicket(model, view.open.id);
    const ref = row ? ticketRefOf(row) : view.open.read?.ok ? ticketRefOf(view.open.read) : clean(view.open.id).slice(0, 8);
    const head = onBoard ? boardHeading(model, true, paint, width, "", ref) : fit(heading("Waiting", `${ref} in full, from the epic`, true, paint), width);
    const now = toMs(opts.now ?? state.readAt);
    const body = renderTicketView(row, view.open.read, {
      width,
      color: opts.color,
      ...(Number.isFinite(now) ? { now } : {}),
      ...(epic ? { epicTitle: epic.title } : {}),
      ...heldLaunch(state, row),
    });
    return [head, ...scrolledView(body, maxLines - 1, view.open.scroll ?? 0, opts, paint)];
  }
  // Several plans wait: which one this is, and the keys that show the others.
  const waitingPlans = approvalRows(state).flatMap((r) => (r.kind === "epic" ? [r.id] : []));
  const nth = waitingPlans.indexOf(view.epicId);
  const which = !onBoard && waitingPlans.length > 1 && nth >= 0 ? `epic ${nth + 1} of ${waitingPlans.length}${opts.keys === false ? "" : " · ←/→ the others"}` : "";
  const head = onBoard ? boardHeading(model, true, paint, width, "", "epic") : fit(heading("Waiting", [which, ...waitingParts(state)].filter(Boolean).join(" · "), true, paint), width);
  const { body, action, selected, landmarks } = renderPlanView(state, view, opts);
  /** The block a line is in: the landmark the scroll hint names. */
  const blockAt = (line: number) => [...landmarks].reverse().find((m) => m.line <= line)?.name;
  /** The landmark the view is at; TOUCHES beside DECISIONS on a wide screen is that one block. */
  const at = view.at && view.at !== "tickets" ? (landmarks.find((m) => m.name === view.at) ?? (view.at === "TOUCHES" ? landmarks.find((m) => m.name === "DECISIONS") : undefined)) : undefined;
  // What `A` will do is pinned under the body, a blank line between; with nothing to approve there is no such row.
  const room = Math.max(1, maxLines - 1 - (action.length ? action.length + 1 : 0));
  let shown = body;
  // The line of `shown` the landmark's bar goes on: its heading, or with the heading scrolled off, the block's first line drawn.
  let markAt = at ? at.line : -1;
  if (body.length > room) {
    // Keep the selected ticket's entry in view, from the top while it fits there.
    // Just opened, the plan shows from its top: the title, the intro, the
    // decisions and what it touches are read first; the first j moves the
    // view to the first ticket, and k there back to the top.
    const [from, to] = selected ?? [0, 0];
    const take = Math.max(1, room - 2);
    // At a landmark: that block's heading at the top of the view (as far down as the plan goes).
    const mark = at;
    const top = (!view.at || (view.at !== "tickets" && !at)) && (view.selected ?? 0) <= 0;
    // Scrolled into a block taller than the view (`into`): that many lines further down.
    let start = mark ? Math.min(mark.line + Math.max(0, view.into ?? 0), Math.max(0, body.length - take)) : top || to <= take + 1 ? 0 : Math.min(to - take, body.length - take);
    // At the top, a top taller than the view: j scrolls it one line at a time (`into`), the PLAN heading
    // pinned as the first line, so the cursor line stays on screen; past its last line j goes to DECISIONS.
    if (top && !view.at && room >= 4) {
      const first = room - 1;
      const topEnd = (landmarks.find((m) => !PLAN_TOP_BLOCKS.includes(m.name))?.line ?? body.length + 1) - 1;
      const most = Math.max(0, topEnd - first);
      const into = clamp(view.into ?? 0, 0, most);
      if (opts.layout && most > 0) opts.layout.planBlock = { more: most - into, step: 1, into };
      if (into > 0) {
        const last = first + into;
        const cut = last - (room - 3);
        shown = [
          body[0],
          paint("dim", `↑ ${plural(cut - 1, "more line")}${blockAt(cut) ? ` · in ${blockAt(cut)}` : ""}`),
          ...body.slice(cut, last),
          ...(last < body.length ? [paint("dim", `↓ ${plural(body.length - last, "more line")} · j moves`)] : []),
        ];
      }
    }
    if (!top && !mark && from < start) start = from;
    // Cut between entries, never inside one: start after a blank line, end at one, the selected entry kept whole.
    if (start > 0 && !mark) {
      const b = body.findIndex((l, i) => i >= start && i < from && l === "");
      if (b >= 0) start = b + 1;
    }
    // Folded tickets are one line each: the cut at the bottom can fall between any two of them.
    const end = Math.min(body.length, start === 0 ? room - 1 : start + take);
    if (mark && opts.layout) {
      // The block's lines still below the view: j scrolls through them before it moves to the next landmark.
      const next = landmarks.find((m) => m.line > mark.line);
      const blockEnd = next ? next.line - 1 : body.length;
      // One j scrolls one line, so the bar on the block's top line moves with the view and never leaves it.
      opts.layout.planBlock = { more: Math.max(0, blockEnd - end), step: 1 };
    }
    if (mark) markAt = (start > 0 ? 1 : 0) + Math.max(mark.line, start) - start;
    if (shown === body) shown = [
      ...(start > 0 ? [paint("dim", `↑ ${plural(start, "more line")}${blockAt(start) ? ` · in ${blockAt(start)}` : ""}`)] : []),
      ...body.slice(start, end),
      ...(end < body.length ? [paint("dim", `↓ ${plural(body.length - end, "more line")} · j moves`)] : []),
    ];
  }
  const all = action.length ? [...shown, "", ...action] : shown;
  // The landmark the view is at: its heading marked in the box's edge by a heavy bar (not an arrow: the row cursor is the one `›`), so j shows where it went even when all fits.
  return [head, ...all.map((l, i) => fit(`  ${i === markAt && i > 0 && i < all.length - 1 ? paint("bold", "┃ ") : paint("dim", i === 0 ? "┌ " : i === all.length - 1 ? "└ " : "│ ")}${l}`.trimEnd(), width))];
}

// ── the board list ──────────────────────────────────────────────────────────

/** A board used from a folder (folders.json): the folder, short (`~/code/shop`), and when it was last used from there. */
export type BoardLink = { folder: string; code: string; lastUsed: string };

/** A board's tickets, counted for the list: how many, done, per state, waiting on the owner (proposed), and agents working (distinct holders). */
export type BoardStats = { total: number; done: number; states: Record<string, number>; waiting: number; working: number };

/** A board's counts as the list holds them: being read, read, or not readable (private, gone, the server did not answer). */
export type BoardStatsRead = { reading: true } | ({ ok: true } & BoardStats) | { ok: false };

/** The board list as the live screen holds it (keys.ts `ui.boards`). */
export type BoardListView = {
  /** What reading the list returned; absent while it is being read. */
  read?: PaneBoardList;
  /** The board on screen, by code: marked, and selected when the list opens. */
  current?: string;
  /** The board recorded for this folder (`.mcp.json`), by code: in the This folder group. */
  folder?: string;
  /** The boards used from this folder (folders.json), by code, newest first: the This folder group. */
  folderCodes?: string[];
  /** The folder a board opened here is recorded for, short (`~/code/shop`): the This folder heading. */
  folderName?: string;
  /** The folders above this one, up to and including its workspace, short, nearest first (folders.ts folderChain): their Used from groups come right after This folder, and `a` keeps them. */
  nearby?: string[];
  /** Every folder's uses (folders.json): one Used from group per other folder. */
  links?: BoardLink[];
  /** When the list was read (ms): the age groups are counted from it. Absent: now. */
  readAt?: number;
  /** `folder`: only This folder and the Used from groups of the folders above it (`a` widens it). Absent or `all`: every group. */
  scope?: "folder" | "all";
  /** The selected row: a board by code, or a group heading by `group:<key>`. */
  selected?: string;
  /** Text the list is filtered by (name, code or folder). Absent or empty: every board. */
  filter?: string;
  /** Groups folded (true) or unfolded (false) by hand, by key. Absent: `older` folded, the rest open. */
  folds?: Record<string, boolean>;
  /** Ticket counts per board, by code, for the boards used from a folder (index.ts reads them when the list opens). */
  stats?: Record<string, BoardStatsRead>;
};

/** One board in the list, with its marks: on screen, used from this folder. */
export type BoardListRow = { entry: PaneBoardEntry; here: boolean; folder: boolean };

/** A group of the list: this folder's boards, another folder's, or the boards used from no folder by age. */
export type BoardListGroup = {
  /** `here`, `dir:<folder>`, `week`, `month` or `older`. */
  key: string;
  kind: "here" | "dir" | "age";
  title: string;
  /** Dim words after the title: the folder, for This folder. */
  detail?: string;
  /** The folder the group lists the boards used from (This folder's, or a Used from group's), short. None for the age groups. */
  folder?: string;
  rows: BoardListRow[];
  folded: boolean;
};

/** One row the selection moves over: a group's heading, or a board in an open group. */
export type BoardListItem = { kind: "group"; group: BoardListGroup } | { kind: "board"; row: BoardListRow; group: BoardListGroup };

/** The selection's key for an item: a board's code, or `group:<key>`. */
export const boardListItemKey = (it: BoardListItem): string => (it.kind === "group" ? `group:${it.group.key}` : it.row.entry.code);

const sameCode = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toUpperCase() === b.toUpperCase();

/** The board's name or code, or the folder it is grouped under, holds `filter`, ignoring case. */
export function boardListMatches(e: PaneBoardEntry, filter: string | undefined, folder?: string): boolean {
  const f = clean(filter).toLowerCase();
  return !f || [clean(e.name), clean(e.code), clean(folder)].some((x) => x.toLowerCase().includes(f));
}

const DAY_MS = 86_400_000;
/** The age groups of the boards used from no folder: changed within 7 days, within 30, or before (or never said). */
const AGE_GROUPS: readonly { key: string; title: string; within: number }[] = [
  { key: "week", title: "This week", within: 7 * DAY_MS },
  { key: "month", title: "This month", within: 30 * DAY_MS },
  { key: "older", title: "Older", within: Infinity },
];

/** Folded unless unfolded by hand: `older`. */
const FOLDED_AT_FIRST = new Set(["older"]);

/**
 * The list's groups, in order, empty ones left out: This folder (the boards
 * used from here, and the `.mcp.json` board), then a Used from group for each
 * folder above this one up to its workspace (`nearby`, nearest first), then
 * one per other folder with boards used from it (the most recently used
 * folder first), then the boards used from no folder by when they last changed
 * (This week, This month, Older). Each board shows once, in the first group
 * that has it. The filter keeps the boards whose name, code or folder holds
 * it, and opens every group; `scope` `folder` keeps This folder and the
 * folders above it. Nothing while the list is being read or offers nothing.
 */
export function boardListGroups(view: BoardListView): BoardListGroup[] {
  if (!view.read?.ok) return [];
  const byCode = new Map(view.read.boards.map((e) => [e.code.toUpperCase(), e]));
  const placed = new Set<string>();
  const hereCodes = [...(view.folder ? [view.folder] : []), ...(view.folderCodes ?? [])].map((c) => c.toUpperCase());
  const row = (entry: PaneBoardEntry): BoardListRow => ({ entry, here: sameCode(entry.code, view.current), folder: hereCodes.includes(entry.code.toUpperCase()) });
  const take = (codes: string[]): PaneBoardEntry[] => {
    const out: PaneBoardEntry[] = [];
    for (const c of codes) {
      const e = byCode.get(c);
      if (!e || placed.has(c)) continue;
      placed.add(c);
      out.push(e);
    }
    return out;
  };
  const filtering = !!clean(view.filter);
  const group = (key: string, kind: BoardListGroup["kind"], title: string, entries: PaneBoardEntry[], folder: string | undefined, detail?: string): BoardListGroup => {
    const rows = entries.filter((e) => boardListMatches(e, view.filter, folder)).map(row);
    return { key, kind, title, ...(detail ? { detail } : {}), ...(folder ? { folder } : {}), rows, folded: !filtering && (view.folds?.[key] ?? false) };
  };
  const groups: BoardListGroup[] = [group("here", "here", "This folder", take(hereCodes), view.folderName, view.folderName)];
  // Each other folder's uses, newest first; the folders above this one first (nearest first), then the rest by their newest use.
  const byFolder = new Map<string, BoardLink[]>();
  for (const f of view.nearby ?? []) if (f && f !== view.folderName) byFolder.set(f, []);
  for (const l of [...(view.links ?? [])].sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : a.lastUsed > b.lastUsed ? -1 : 0))) {
    if (!l.folder || l.folder === view.folderName) continue;
    byFolder.set(l.folder, [...(byFolder.get(l.folder) ?? []), l]);
  }
  const nearby = new Set(view.nearby ?? []);
  const scoped = folderScoped(view);
  for (const [folder, uses] of byFolder) {
    if (scoped && !nearby.has(folder)) continue;
    groups.push(group(`dir:${folder}`, "dir", `Used from ${folder}`, take(uses.map((l) => l.code.toUpperCase())), folder));
  }
  if (!scoped) {
    // The rest by when they last changed, the most recent first.
    const now = view.readAt ?? Date.now();
    const time = (e: PaneBoardEntry) => (e.updatedAt ? Date.parse(e.updatedAt) : NaN);
    const rest = view.read.boards
      .filter((e) => !placed.has(e.code.toUpperCase()))
      .sort((a, b) => {
        const ta = time(a);
        const tb = time(b);
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
        if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
        return clean(a.name).localeCompare(clean(b.name)) || a.code.localeCompare(b.code);
      });
    let from = 0;
    for (const age of AGE_GROUPS) {
      let to = from;
      while (to < rest.length && Number.isFinite(time(rest[to])) && now - time(rest[to]) < age.within) to++;
      if (age.within === Infinity) to = rest.length;
      groups.push(group(age.key, "age", age.title, rest.slice(from, to), undefined));
      from = to;
    }
  }
  const shown = groups.filter((g) => g.rows.length);
  // Older starts folded, unless the board on screen is in it or nothing else shows.
  for (const g of shown)
    if (FOLDED_AT_FIRST.has(g.key) && view.folds?.[g.key] === undefined && !filtering)
      g.folded = !g.rows.some((r) => r.here) && shown.some((o) => o !== g && o.rows.length);
  return shown;
}

/** The rows the selection moves over: each group's heading, then its boards unless it is folded. */
export function boardListItems(view: BoardListView): BoardListItem[] {
  return boardListGroups(view).flatMap((group): BoardListItem[] => [{ kind: "group", group }, ...(group.folded ? [] : group.rows.map((row): BoardListItem => ({ kind: "board", row, group })))]);
}

/** Every board the list shows, in its order, folded groups included: what the filter and `a` leave. */
export function boardListRows(view: BoardListView): BoardListRow[] {
  return boardListGroups(view).flatMap((g) => g.rows);
}

/**
 * Where the selection is among `items`: the selected row while it shows, else
 * the board on screen, else the first board, else the first heading. A board
 * in a folded group is selected by its group's heading.
 */
export function boardListAt(view: BoardListView, items: BoardListItem[] = boardListItems(view)): number {
  const find = (key: string | undefined) => (key ? items.findIndex((it) => boardListItemKey(it) === key) : -1);
  const inFolded = (code: string | undefined) => (code ? items.findIndex((it) => it.kind === "group" && it.group.folded && it.group.rows.some((r) => sameCode(r.entry.code, code))) : -1);
  for (const i of [find(view.selected), inFolded(view.selected), find(view.current?.toUpperCase()), items.findIndex((it) => it.kind === "board")]) if (i >= 0) return i;
  return 0;
}

/** Boards are used from this folder or from the folders above it: what `a` narrows the list to. */
export const hasFolderBoards = (view: BoardListView): boolean =>
  !!view.folderCodes?.length || (!!view.nearby?.length && (view.links ?? []).some((l) => view.nearby!.includes(l.folder)));

/** The list shows only this folder's boards and those of the folders above it. */
export const folderScoped = (view: BoardListView): boolean => view.scope === "folder" && hasFolderBoards(view);

/** The board list's last line: what opening a board does, and the key that undoes it. */
export const BOARD_LIST_NOTE = "A board opened here is listed for this folder from then on. F forgets it.";

/** The browse hint under the board list. */
export function boardListHint(view: BoardListView, width = Infinity): string {
  const scope = hasFolderBoards(view) ? [folderScoped(view) ? "a all boards" : "a this folder only"] : [];
  let parts = view.read?.ok ? ["j/k move", "enter open", clean(view.filter) ? "/ edit filter" : "/ filter", ...scope, "F forget", "N new", "R rename", "D delete", "esc back", "q quit"] : ["esc back", "q quit"];
  // On a narrow screen `q quit` goes first, then the board keys, the rarest first.
  for (const drop of ["q quit", "D delete", "R rename", "F forget", "N new"]) if (visibleWidth(parts.join(" · ")) > width) parts = parts.filter((p) => p !== drop);
  return parts.join(" · ");
}

export type BoardListOptions = {
  width: number;
  /** Rows for the whole screen above the footer. Absent: as many as it needs. */
  height?: number;
  color?: Color;
  now?: Date | number | string;
  feed?: "live" | "polling";
  /** The live screen's header bar (renderPane `frames`). */
  frames?: boolean;
  /** With no board open: the folder the pane runs in, for the header instead of `no canvas for this folder`. */
  folder?: string;
  /** The terminal's rows, for the blank row between boards (BOARD_LIST_SPACED_ROWS). Absent: `height` and a one-line footer. */
  screen?: number;
};

/** The first line of a view over the whole screen (the board list, the documents): the header bar on the live screen, else the header line. */
export function screenHead(state: PaneState | null, opts: { width: number; color?: Color; frames?: boolean; feed?: "live" | "polling"; folder?: string }): string {
  const width = Math.floor(opts.width);
  const paint = painter(opts.color);
  // No board open (none picked yet, or the one on screen was deleted): the folder the pane is in.
  if (opts.folder !== undefined && !(state?.canvas?.code || state?.code)) {
    const left = `${opts.frames ? " " : ""}${paint("bold", "Tandem")}  ${paint("mid", clean(opts.folder) || "this folder")}  ${paint("dim", "no board open")}${updateWords(state, paint, "  ")}`;
    return fit(left, width);
  }
  return state && opts.frames && width >= FRAMES_MIN_WIDTH
    ? headerBar(state, { width, color: opts.color, ...(opts.feed ? { feed: opts.feed } : {}) })
    : state
      ? fit(header(state, paint, opts.feed), width)
      : fit(`${paint("bold", "Tandem")}  ${paint("dim", "reading the board…")}`, width);
}

/**
 * The board list puts a blank row between boards on a screen of this many rows
 * or more; on a shorter one a board is its two lines with nothing between, so
 * a small terminal still shows a useful number. The blank rows around a group
 * heading stay either way.
 */
export const BOARD_LIST_SPACED_ROWS = 30;

/** Rows a board takes in the list on a screen of `screenRows`: its two lines, and the blank one between boards when the screen is tall enough. Absent: no limit, spaced. */
export const boardListLinesPerBoard = (screenRows: number | undefined): number => (screenRows === undefined || screenRows >= BOARD_LIST_SPACED_ROWS ? 3 : 2);

/** "3h", "12m", "2d", "now": how long ago, short, for `changed 3h`. */
const changedAgo = (at: string, now: number) => {
  const a = ago(at, now);
  return a === "just now" ? "now" : a.replace(/ ago$/, "");
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** When a board was made, for its second line, in local time: `made today`, `made 3d ago` within a week, else `made Nov 30` (with the year when it is not this one). "" when unknown. */
export function madeWhen(at: string | undefined, now: number): string {
  const t = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(t) || !Number.isFinite(now)) return "";
  const made = new Date(t);
  const today = new Date(now);
  if (t >= now || made.toDateString() === today.toDateString()) return "made today";
  const days = Math.floor((now - t) / DAY_MS);
  if (days < 7) return `made ${Math.max(1, days)}d ago`;
  return `made ${MONTHS[made.getMonth()]} ${made.getDate()}${made.getFullYear() === today.getFullYear() ? "" : ` ${made.getFullYear()}`}`;
}

/** A board's policy in the list's words (settings.ts POLICY_WORDS); an empty one is `epic`, the server's default. "" when the server did not say or names one the pane does not know. */
const policyWordsOf = (p: string | undefined): string => (p === undefined ? "" : (POLICY_WORDS as Record<string, string>)[p || "epic"] ?? "");

/**
 * A board's second line in the list, `width` columns at most, as facts
 * separated by ` · `. A board whose tickets are counted leads with them: the
 * bar and `4/5 done`, `2 waiting on you` (the accent), `1 working`; or the
 * dotted placeholder while they are read, `not read` when they could not be,
 * `no tickets`. Then, dim: when it changed, the folder it is used from when it
 * is listed outside that folder's group, when it was made, its policy. Short of
 * room the policy goes first, then the made date, then the folder; the counts
 * and `changed` stay, cut at the edge if they must.
 */
export function boardFacts(entry: PaneBoardEntry, o: { stats?: BoardStatsRead; usedFrom?: string[]; now: number; width: number; paint: Paint }): string {
  const { paint } = o;
  const s = o.stats;
  const ok = s && "ok" in s && s.ok ? s : undefined;
  const lead: string[] = [];
  if (ok) {
    if (ok.total) {
      const bar = barSegments(Object.entries(ok.states).flatMap(([state, n]) => Array.from({ length: n }, () => ({ state }))))
        .map((seg) => paint(Object.hasOwn(STATE_STYLE, seg.state) ? STATE_STYLE[seg.state] : "dim", seg.block.repeat(seg.cells)))
        .join("");
      lead.push(`${bar} ${paint(ok.done === ok.total ? "green" : "dim", `${ok.done}/${ok.total} done`)}`);
    } else lead.push(paint("dim", "no tickets"));
    if (ok.waiting) lead.push(paint("accent", `${ok.waiting} waiting`));
    if (ok.working) lead.push(paint("mid", `${ok.working} working`));
  } else if (s && "reading" in s) lead.push(paint("frame", "·".repeat(BAR_CELLS)));
  else if (s) lead.push(paint("dim", "not read"));
  const usedFrom = o.usedFrom ?? [];
  // In the order shown; `drop` is the order they go in when the line is too long (0: never).
  const facts = [
    { text: entry.updatedAt && Number.isFinite(o.now) ? `changed ${changedAgo(entry.updatedAt, o.now)}` : "", drop: 0 },
    { text: usedFrom.length ? `used from ${usedFrom[0]}${usedFrom.length > 1 ? ` +${usedFrom.length - 1}` : ""}` : "", drop: 3 },
    { text: madeWhen(entry.createdAt, o.now), drop: 2 },
    { text: policyWordsOf(entry.approvalPolicy), drop: 1 },
  ].filter((f) => f.text);
  // The placeholder is not a fact: two spaces after it, not a dot.
  const placeholder = !!s && "reading" in s;
  const line = (upTo: number) => {
    const rest = facts.filter((f) => !f.drop || f.drop > upTo).map((f) => paint("dim", f.text));
    return placeholder ? [lead[0], rest.join(paint("dim", " · "))].filter(Boolean).join("  ") : [...lead, ...rest].join(paint("dim", " · "));
  };
  for (let dropped = 0; dropped <= 3; dropped++) if (visibleWidth(line(dropped)) <= o.width) return line(dropped);
  return fit(line(3), Math.max(0, o.width));
}

/** A group's heading: a rule with its title, the folder (This folder), and how many boards; a folded one says so. */
function groupHeading(g: BoardListGroup, o: { width: number; selected: boolean; paint: Paint }): string {
  const { paint } = o;
  const count = plural(g.rows.length, "board");
  const title = `${paint(o.selected ? "accent" : "bold", g.title)}${g.detail ? `  ${paint("dim", g.detail)}` : ""}  ${paint("dim", count)}`;
  const right = g.folded ? paint("dim", o.selected ? "enter opens" : "folded") : undefined;
  return rule(title, { width: o.width, focused: o.selected, paint, ...(right ? { right } : {}) });
}

/** One stretch of the list the window keeps whole: a board, a folded heading, or an open heading with its first board (a heading never shows without it). `boards`: the boards it stands for, for "↓ N more". */
type BoardListUnit = { lines: string[]; items: number[]; boards: number };

/**
 * The list's units in `room` rows, the one holding item `at` whole: as many of
 * its neighbours as fit, below first, then above; "↑ N more" and "↓ N more"
 * count the boards out of view (a folded group's among them). A blank row
 * that would open the window, after "↑ N more", is left out.
 */
function windowBoardList(units: BoardListUnit[], at: number, room: number, width: number, paint: Paint): string[] {
  const all = units.flatMap((u) => u.lines);
  if (all.length <= room) return all;
  const sel = Math.max(0, units.findIndex((u) => u.items.includes(at)));
  const shown = (from: number, to: number) => {
    const lines = units.slice(from, to).flatMap((u) => u.lines);
    if (from > 0) while (lines.length && lines[0] === "") lines.shift();
    return lines;
  };
  const size = (from: number, to: number) => shown(from, to).length + (from > 0 ? 1 : 0) + (to < units.length ? 1 : 0);
  let from = sel;
  let to = sel + 1;
  for (let grew = true; grew; ) {
    grew = false;
    if (to < units.length && size(from, to + 1) <= room) {
      to++;
      grew = true;
    }
    if (from > 0 && size(from - 1, to) <= room) {
      from--;
      grew = true;
    }
  }
  const count = (part: BoardListUnit[]) => part.reduce((n, u) => n + u.boards, 0);
  const above = from > 0 ? count(units.slice(0, from)) : 0;
  const below = to < units.length ? count(units.slice(to)) : 0;
  return [
    ...(from > 0 ? [fit(`  ${paint("dim", `↑ ${above} more`)}`, width)] : []),
    ...shown(from, to),
    ...(to < units.length ? [fit(`  ${paint("dim", `↓ ${below} more`)}`, width)] : []),
  ].slice(0, Math.max(1, room));
}

/**
 * The board list, over the whole screen above the footer: the pane's header
 * (the board on screen, or with none open the folder the pane is in), the
 * list's heading, then the groups (boardListGroups), each a heading rule with
 * its count and a blank row above and below it, then each board as two lines,
 * indented from the edge: its name (bold when selected, `on screen` after the
 * one on screen) with its code against the right edge, and under the name its
 * facts (boardFacts). A blank row between boards on a screen of
 * BOARD_LIST_SPACED_ROWS or more. The selected board has the mark on its name
 * line and a bar beside its facts. Scrolled to keep the selected board whole
 * in view, and BOARD_LIST_NOTE as the last line. While it is read: "reading
 * the boards…". Where the server does not list boards to the pane: why, and
 * nothing to pick.
 */
export function renderBoardList(state: PaneState | null, view: BoardListView, opts: BoardListOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color);
  const head = screenHead(state, opts);
  // Said only where there is something to switch to.
  const note = view.read && !view.read.ok ? [] : wrapWords(BOARD_LIST_NOTE, Math.max(1, width - 2), 2).map((l) => fit(`  ${paint("dim", l)}`, width));
  const filter = clean(view.filter);
  const items = boardListItems(view);
  const onlyFolder = folderScoped(view);
  const shownBoards = boardListRows(view).length;
  const all = !view.read?.ok ? 0 : onlyFolder ? boardListRows({ ...view, filter: undefined }).length : view.read.boards.length;
  const where = onlyFolder ? "for this folder" : "on this server";
  const detail = !view.read ? "" : !view.read.ok ? "" : filter ? `${shownBoards} of ${all} match "${filter}"` : `${plural(all, "board")} ${where}`;
  const top = [head, "", fit(heading("Boards", detail, true, paint), width)];
  const body: string[] = [];
  const units: BoardListUnit[] = [];
  let at = 0;
  if (!view.read) body.push(fit(`  ${paint("dim", "reading the boards…")}`, width));
  else if (!view.read.ok) {
    const why = clean(view.read.why);
    const said = why ? `${why[0].toUpperCase()}${why.slice(1)}.` : "Boards are listed on the web page.";
    const line = view.read.onTheWeb ? said : `Could not read the boards: ${why || "the server did not answer"}.`;
    body.push(...wrapWords(line, Math.max(1, width - 2), 4).map((l) => fit(`  ${l}`, width)));
  } else if (!all) body.push(fit(`  ${paint("dim", "No boards on this server yet.")}`, width));
  else if (!items.length) body.push(fit(`  ${paint("dim", `No board matches "${filter}". Esc closes the list.`)}`, width));
  else {
    const now = toMs(opts.now ?? state?.readAt);
    at = boardListAt(view, items);
    const spaced = boardListLinesPerBoard(opts.screen ?? (opts.height === undefined ? undefined : opts.height + 1)) === 3;
    const stat = (code: string) => view.stats?.[code.toUpperCase()];
    // The other folders a board is used from, besides the one its group lists.
    const usedFrom = (code: string, g: BoardListGroup) => [
      ...new Set((view.links ?? []).filter((l) => sameCode(l.code, code) && l.folder && l.folder !== g.folder).map((l) => clean(l.folder))),
    ];
    const GUTTER = "  ";
    const lineOf = (it: BoardListItem, i: number): string[] => {
      const selected = i === at;
      if (it.kind === "group") return ["", groupHeading(it.group, { width, selected, paint }), ...(it.group.folded ? [] : [""])];
      const r = it.row;
      const name = clean(r.entry.name) || "(no name)";
      const screen = r.here ? paint("dim", "  on screen") : "";
      const code = paint("dim", clean(r.entry.code));
      // The name takes what the line leaves after the indent, a gap and the code: cut only when the screen is too narrow for it.
      const nameW = Math.max(1, width - GUTTER.length - 2 - 2 - visibleWidth(code) - visibleWidth(screen));
      const shownName = fit(name, nameW);
      const first = spread(`${GUTTER}${rowMark(selected, paint)}${selected ? paint("bold", shownName) : shownName}${screen}`, code, width);
      const second = fit(`${GUTTER}${selected ? paint("cyan", "│ ") : "  "}${boardFacts(r.entry, { stats: stat(r.entry.code), usedFrom: usedFrom(r.entry.code, it.group), now, width: width - GUTTER.length - 2, paint })}`, width);
      const before = spaced && items[i - 1]?.kind === "board" ? [""] : [];
      return [...before, first, second];
    };
    // An open heading and its first board are one unit: scrolling never shows the heading without it.
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const next = items[i + 1];
      if (it.kind === "group" && !it.group.folded && next?.kind === "board") {
        units.push({ lines: [...lineOf(it, i), ...lineOf(next, i + 1)], items: [i, i + 1], boards: 1 });
        i++;
      } else units.push({ lines: lineOf(it, i), items: [i], boards: it.kind === "board" ? 1 : it.group.folded ? it.group.rows.length : 0 });
    }
  }
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const room = h === undefined ? Infinity : Math.max(1, h - top.length - 1 - note.length);
  const list = units.length ? windowBoardList(units, at, room, width, paint) : body.slice(0, room);
  const lines = [...top, ...list, ""];
  if (h !== undefined) while (lines.length + note.length < h) lines.push("");
  return [...lines, ...note].slice(0, h ?? Infinity);
}

// ── the framed screen ───────────────────────────────────────────────────────

/** Narrower than this, the live screen is drawn flat even with `frames` on: a frame would leave too little inside. */
export const FRAMES_MIN_WIDTH = 30;

/** The activity strip's span, and the time one of its cells covers: 12 cells of 5 seconds. */
export const ACTIVITY_WINDOW_MS = 60_000;
export const ACTIVITY_CELL_MS = 5_000;

/**
 * The board's events of the last minute in ACTIVITY_CELL_MS buckets, oldest
 * first; the last bucket is the one `now` is in. The buckets are fixed to the
 * clock, so every cell moves left at once. `wakeInMs`: when the next bucket
 * starts, the moment the strip changes by itself; absent when it is empty, so
 * nothing redraws until an event arrives.
 */
export function activityStrip(times: Iterable<number>, now: number): { cells: number[]; wakeInMs?: number } {
  const count = Math.round(ACTIVITY_WINDOW_MS / ACTIVITY_CELL_MS);
  const end = (Math.floor(now / ACTIVITY_CELL_MS) + 1) * ACTIVITY_CELL_MS;
  const start = end - count * ACTIVITY_CELL_MS;
  const cells: number[] = new Array(count).fill(0);
  for (const raw of times) {
    // A server clock a little ahead of this one: now.
    const t = Math.min(raw, now);
    if (t >= start) cells[Math.floor((t - start) / ACTIVITY_CELL_MS)]++;
  }
  return cells.some((c) => c > 0) ? { cells, wakeInMs: end - now } : { cells };
}

/** Heights for 1 to 7 events and more; an empty cell is the dim floor. */
const STRIP_BLOCKS = "▂▃▄▅▆▇█";

/** The strip as one block per cell: the dim floor `▁` for none, then taller by count. */
function stripText(cells: number[], paint: Paint): string {
  return cells.map((c) => (c > 0 ? paint("mid", STRIP_BLOCKS[Math.min(STRIP_BLOCKS.length, c) - 1]) : paint("frame", "▁"))).join("");
}

/**
 * The header as one bar, `width` columns: `Tandem`, the board's name and code
 * and where it came from on the left; on the right the activity strip (the
 * board's last minute, activityStrip), a dot for the feed only when it is not
 * live (amber polling, red offline) and the counts: what waits on the owner, the claims
 * working and stalled, the failed tickets, the tickets done out of all of them.
 * On a narrow screen the parts least needed go first: the strip, the
 * board's source, the done count, the working count, the stalled count, the
 * failed count, the feed's word.
 */
export function headerBar(state: PaneState, opts: { width: number; feed?: "live" | "polling"; color?: Color; activity?: number[] }): string {
  const width = Math.floor(opts.width);
  if (width <= 0) return "";
  const paint = painter(opts.color);
  const named = state.canvas ? clean(state.canvas.name) || "canvas" : "";
  const code = clean(state.canvas?.code ?? state.code ?? "");
  const board = named ? `${paint("mid", named)}${code ? paint("dim", ` · ${code}`) : ""}` : code ? paint("mid", code) : paint("dim", "no canvas for this folder");
  const from = state.codeSource.kind === "folder" ? "this folder" : state.codeSource.kind === "picked" ? "picked" : "";
  const [tone, word]: [Tone, string] | [undefined, ""] = !code
    ? [undefined, ""]
    : state.offline
      ? ["failed", "offline"]
      : state.reading
        ? ["dim", "reading…"]
        : opts.feed === "polling"
          ? ["accent", "polling"]
          : [undefined, ""];
  const tickets = allTickets(boardModel(state));
  const done = tickets.filter((t) => t.state === "done").length;
  const waiting = waitingCount(state);
  const stalled = state.working.filter((r) => r.stalled).length;
  const live = state.working.length - stalled;
  // Failed tickets, one the server stopped for going quiet among them: failed, not working.
  const failed = tickets.filter((t) => t.state === "failed").length;
  const parts = {
    strip: !!code && !!opts.activity?.length,
    from: !!from,
    update: !!state.update,
    word: !!word,
    waiting: waiting > 0,
    stalled: stalled > 0,
    failed: failed > 0,
    working: live > 0,
    done: tickets.length > 0,
  };
  const draw = () => {
    const left = ` ${paint("bold", "Tandem")}  ${board}${parts.from ? paint("dim", `  ${from}`) : ""}`;
    const counts = [
      parts.waiting ? paint("accent", `${waiting} waiting`) : "",
      parts.working ? paint("mid", `${live} working`) : "",
      parts.stalled ? paint("accent", `${stalled} stalled`) : "",
      parts.failed ? paint("failed", `${failed} failed`) : "",
      parts.done ? paint("dim", `${done} of ${tickets.length} done`) : "",
    ].filter(Boolean);
    const status = tone ? `${dot(tone, paint)}${parts.word ? ` ${paint("dim", word)}` : ""}` : "";
    const strip = parts.strip ? stripText(opts.activity!, paint) : "";
    // The tdmcli running is behind npm's (update-check.ts), dim, first on the right.
    const update = parts.update ? updateWords(state, paint, "") : "";
    const right = [update, strip, status, counts.join(paint("dim", " · "))].filter(Boolean).join("  ");
    return { left, right: right ? `${right} ` : "" };
  };
  for (const drop of ["strip", "from", "update", "done", "working", "stalled", "failed", "word"] as const) {
    const { left, right } = draw();
    // The board's name keeps at least 12 columns before anything on the right is given up.
    if (visibleWidth(left) + 2 + visibleWidth(right) <= width) break;
    parts[drop] = false;
  }
  const { left, right } = draw();
  return spread(left, right, width);
}

/**
 * One part of the screen, stacked top to bottom. Drawn flat (`--once`, the
 * screen before frames): a section is its lines, its heading first, and a gap
 * a blank line. Framed: a section is a box with its heading set into the top
 * border, a section that is only its heading is one rule line, and a gap is
 * nothing, since the borders already part the sections.
 */
type Piece =
  | { kind: "gap" }
  | { kind: "line"; line: string }
  | { kind: "head"; line: string }
  /** `fill`: framed, the box is drawn this many rows tall (a section that takes the screen reaches down to the ones shrunk under it). `footer`: set into its bottom border. */
  | { kind: "section"; lines: string[]; focused: boolean; fill?: number; footer?: string; inner?: InnerHeads };

/**
 * A section that holds another one inside its box (the Board, with Behaviour
 * under its list). `dividers`: the lines (by index) that are the inner
 * sections' headings, drawn framed as divider rows. The focus is the frame's
 * colour alone: no heading carries a mark.
 */
type InnerHeads = { dividers?: number[] };

const GAP: Piece = { kind: "gap" };
const asLine = (line: string): Piece => ({ kind: "line", line });
const asHead = (line: string): Piece => ({ kind: "head", line });
const asSection = (lines: string[], focused = false, fill?: number, footer?: string, inner?: InnerHeads): Piece[] =>
  lines.length ? [{ kind: "section", lines, focused, ...(fill !== undefined && Number.isFinite(fill) ? { fill } : {}), ...(footer ? { footer } : {}), ...(inner ? { inner } : {}) }] : [];

/** How to draw the pieces framed: the screen's width and the paint; absent, flat. */
type Framing = { width: number; paint: Paint } | undefined;

/** A heading line as a frame's title: its two blank columns taken off. The focus is the frame's colour, not a mark. */
function frameTitle(heading: string): string {
  return dropColumns(heading, 2).trimEnd();
}

function layPieces(pieces: Piece[], framing: Framing): string[] {
  if (!framing) return pieces.flatMap((p) => (p.kind === "gap" ? [""] : p.kind === "section" ? p.lines : [p.line]));
  const { width, paint } = framing;
  return pieces.flatMap((p): string[] => {
    if (p.kind === "gap") return [];
    if (p.kind === "line") return [p.line];
    if (p.kind === "head") return [rule(frameTitle(p.line), { width, paint })];
    const title = frameTitle(p.lines[0] ?? "");
    if (p.lines.length <= 1) return [rule(title, { width, paint, focused: p.focused })];
    const dividers = Object.fromEntries((p.inner?.dividers ?? []).filter((i) => i > 0 && i < p.lines.length).map((i) => [i - 1, frameTitle(p.lines[i])]));
    return box(p.lines.slice(1), {
      width,
      title,
      focused: p.focused,
      paint,
      ...(p.footer ? { footer: p.footer } : {}),
      ...(p.fill !== undefined && p.fill > p.lines.length + 1 ? { height: p.fill } : {}),
      ...(Object.keys(dividers).length ? { dividers } : {}),
    });
  });
}

/** The rows the pieces take, drawn flat or framed: what layPieces returns, counted without drawing it. */
function piecesCost(pieces: Piece[], framed: boolean): number {
  return pieces.reduce((n, p) => {
    if (p.kind === "gap") return n + (framed ? 0 : 1);
    if (p.kind === "section") return n + (framed ? (p.lines.length <= 1 ? 1 : Math.max(p.lines.length + 1, p.fill ?? 0)) : p.lines.length);
    return n + 1;
  }, 0);
}

// ── Behaviour: one plan's machines on the main view, one at a time ──────────
//
// The plan view's HOW IT WILL BEHAVE, without opening the plan: the main view
// draws ONE machine of ONE plan under the Board, with the same drawing
// (appview.ts `planChartParts`, and the epic's own charts as the plan draws
// them), and `m` goes to the next. With nothing selected that says otherwise
// the plan is the one being worked now, and the heading says which state the
// plan shown is in. Waiting on you is never drawn smaller for it, and beside
// it the Board keeps BOARD_BESIDE_MACHINE rows of its list. A drawing taller
// than the rows left is cut at the bottom, and with too few rows left it is
// its heading line alone.

/** Where the selection is, as far as it picks the plan to draw: the focused section, the Board's selected row, the selected row under Waiting on you. */
export type BehaveSelection = {
  section?: PaneSection;
  boardKey?: string;
  approval?: ApprovalRow;
  /** With Behaviour itself focused: the epic it showed when the focus arrived (keys.ts PaneUi `behave`), which it keeps. */
  pinned?: string;
};

/** The machine section as the live screen holds it. */
export type BehaveRenderView = {
  /** The cycle position (keys.ts PaneUi `behave`): the plan it was set on, and how many times `m` moved on from its first machine. */
  at?: { epicId: string; machine: number };
  /**
   * The reads for the plan shown: the epic's own text (when its body carries a chart), and the board's app chart
   * (when a ticket of it, or of the epic the side column draws, does). The app chart is the board's, not the plan's:
   * the side column and the strip draw on it whichever plan `epicId` names.
   */
  read?: { epicId: string; epic?: PlanEpicRead; appChart?: StoredAppChart };
  /** With Behaviour focused: lines of the machine scrolled off the top (j/k). Default 0. */
  scroll?: number;
};

/** The section's title. Short, so the epic's title keeps room beside it in a narrow split. */
const BEHAVE_TITLE = "Behaviour";
/** Columns the epic's title keeps in the heading before the build count is left out of it. */
const BEHAVE_TITLE_KEEP = 16;
/** Columns of its title the heading gives the epic in motion, when it names one beside another plan's machine. */
const BEHAVE_ELSEWHERE_KEEP = 16;
/** Executing tickets the heading names by ref; the rest are counted (`+2`). */
const BEHAVE_REFS = 2;
/** Rows of its list the Board keeps, under its heading, when the machine is drawn beside it (its whole list when that is shorter). */
export const BOARD_BESIDE_MACHINE = 8;
/** Lines of a machine too tall for its room that are drawn at the least, above the line counting the rest. Fewer: the heading line alone. */
export const BEHAVE_CUT_MIN = 4;

/** The epic or one of its tickets carries a statechart, as the board rows counted them. */
const epicCharted = (e: BoardEpic): boolean => !!e.charts || e.tickets.some((t) => !!t.charts);

/** The epic a ticket is filed under, on the Board. */
const epicOfTicket = (model: BoardModel, ticketId: string): string | undefined => model.epics.find((e) => e.tickets.some((t) => t.id === ticketId))?.id;

/**
 * The plan the main view draws, among the epics that carry a chart: the one
 * the selection is on (an epic heading or one of its tickets on the focused
 * Board, an epic's row or one of its tickets under Waiting on you); else the
 * newest epic in motion (a ticket of it is executing, `epicRank` 0), so a
 * selection on a todo or on an epic with no chart still shows the work being
 * done now; else the first epic waiting on the owner; else the newest epic
 * with work not finished. None: no such epic, and the section is not drawn.
 */
export function behavePlan(model: BoardModel, sel: BehaveSelection = {}): BoardEpic | undefined {
  return pickPlan(model, sel, model.epics.filter(epicCharted));
}

/**
 * The plan those same rules pick among the epics with work not finished, when
 * none of them carries a chart: the plan the owner is looking at has no state
 * machine, and the section says so in its heading line instead of not being
 * there. None when an open epic does carry one (`behavePlan` draws it, or the
 * selection is on a finished epic and nothing is drawn), and none on a board
 * with no open epic.
 */
export function unchartedPlan(model: BoardModel, sel: BehaveSelection = {}): BoardEpic | undefined {
  const open = model.epics.filter((e) => !e.drained && e.state !== "rejected");
  if (!open.length || open.some(epicCharted)) return undefined;
  return pickPlan(model, sel, open);
}

/** The newest of `epics` by when it was proposed; among those with no date, the one the board lists last. */
const newestEpic = (epics: BoardEpic[]): BoardEpic | undefined => epics.reduce<BoardEpic | undefined>((best, e) => (!best || (e.createdAt ?? "") >= (best.createdAt ?? "") ? e : best), undefined);

/**
 * How the heading names the state of the plan it shows, by `epicRank`: `in
 * motion` with the refs of its executing tickets, `waiting`, `ready`
 * (approved, work not finished and nobody on it now), `finished`, `rejected`.
 */
function behaveState(epic: BoardEpic): { word: string; refs: string; tone: Tone; moving: boolean } {
  const rank = epicRank(epic);
  if (rank === 0) {
    const refs = epic.tickets.filter((t) => t.state === "executing").map(ticketRefOf);
    const named = refs.slice(0, BEHAVE_REFS).join(", ");
    return { word: "in motion", refs: refs.length > BEHAVE_REFS ? `${named} +${refs.length - BEHAVE_REFS}` : named, tone: "executing", moving: true };
  }
  if (rank === 1) return { word: "waiting", refs: "", tone: "proposed", moving: false };
  if (rank === 2) return { word: "ready", refs: "", tone: "approved", moving: false };
  if (rank === 3) return { word: "finished", refs: "", tone: "done", moving: false };
  return { word: "rejected", refs: "", tone: "rejected", moving: false };
}

/** `behavePlan`'s rules over `charted`, the epics it may pick. */
function pickPlan(model: BoardModel, sel: BehaveSelection, charted: BoardEpic[]): BoardEpic | undefined {
  if (!charted.length) return undefined;
  let on: string | undefined;
  if (sel.section === "behave") on = sel.pinned;
  else if (sel.section === "board") {
    const [kind, id] = (sel.boardKey ?? defaultBoardKey(model) ?? "").split(/:(.*)/s);
    on = kind === "epic" ? id : kind === "ticket" ? epicOfTicket(model, id) : undefined;
  } else if ((sel.section ?? "waiting") === "waiting") {
    on = sel.approval?.kind === "epic" ? sel.approval.id : sel.approval?.kind === "ticket" ? epicOfTicket(model, sel.approval.id) : undefined;
  }
  const selected = on ? charted.find((e) => e.id === on) : undefined;
  if (selected) return selected;
  // What is being worked now comes before what waits: an agent is on a ticket of it.
  const moving = newestEpic(charted.filter(inMotion));
  if (moving) return moving;
  const waiting = charted.find((e) => e.state === "proposed");
  if (waiting) return waiting;
  return newestEpic(charted.filter((e) => !e.drained && e.state !== "rejected"));
}

/** One row for the plan Behaviour draws, inside the Board's box while Behaviour has the focus: its title, its state, its tickets' bar and count. */
function behavePlanRow(epic: BoardEpic, width: number, paint: Paint): string {
  const tail = `  ${paintStanding(paint, epicStanding(epic))}${epic.tickets.length ? `  ${progressFigure(epic.tickets, paint, true)}` : ""}`;
  const title = clean(epic.title) || clean(epic.id).slice(0, 8);
  return fit(`${" ".repeat(BOARD_LEAD)}${paint("bold", fit(title, Math.max(8, width - BOARD_LEAD - visibleWidth(tail))))}${tail}`, width);
}

/** The selection `opts` describes, for `behavePlan`. */
function behaveSelection(state: PaneState, opts: RenderOptions): BehaveSelection {
  const section = opts.section ?? "waiting";
  if (section === "board") {
    const boardKey = opts.board?.open ? boardRowKey({ kind: "ticket", id: opts.board.open.id }) : opts.board?.selected;
    return { section, ...(boardKey ? { boardKey } : {}) };
  }
  if (section === "behave") return { section, ...(opts.behave?.at ? { pinned: opts.behave.at.epicId } : {}) };
  const approval = section === "waiting" ? approvalRows(state)[opts.selected ?? 0] : undefined;
  return { section, ...(approval ? { approval } : {}) };
}

/** The section drawn: its heading line, and the heading with the one machine under it. `bare`: only the line saying the plan has no machine. */
type BehaveSection = { head: string; lines: string[]; bare?: true };

/** Under this many rows the line saying a plan has no machine is left out: a short pane keeps its rows for the board. */
export const BEHAVE_BARE_MIN_ROWS = 20;

/**
 * The section as last drawn for a plan's tickets (the array the board state
 * holds, new on every board read). The live screen draws several frames a
 * second while an agent works, and composing a plan's charts is the one costly
 * step on the main view: the same tickets, reads, width and position are the
 * same lines.
 */
const behaveDrawn = new WeakMap<PaneTicketRow[], { key: string; appChart?: StoredAppChart; epic?: PlanEpicRead; section: BehaveSection }>();

/**
 * "Behaviour" for the plan `behavePlan` picks, at `opts.width`: the heading
 * (the epic's title cut to fit, the state of the plan (`behaveState`), the
 * epic in motion when this plan is not it, `machine k of N`, and the key while
 * there is a next one), then machine k: one the plan's tickets change, drawn
 * on what is built with the plan's numbers, or one of the epic's own charts.
 * The tickets' machines come first, as in the plan. Undefined when
 * `opts.behave` is absent or no plan carries a chart.
 */
function behaveSection(state: PaneState, opts: RenderOptions, paint: Paint): BehaveSection | undefined {
  if (!opts.behave) return undefined;
  const model = boardModel(state);
  const epic = behavePlan(model, behaveSelection(state, opts));
  if (!epic) {
    // No open plan carries a chart: one heading line saying so for the plan the selection is on, so a missing machine is not taken for a missing section.
    const bare = unchartedPlan(model, behaveSelection(state, opts));
    if (!bare) return undefined;
    const tail = "no state machine in this epic";
    const room = opts.width - 2 - BEHAVE_TITLE.length - 2 - 3 - visibleWidth(tail);
    const title = clean(bare.title) || clean(bare.id).slice(0, 8);
    const head = fit(heading(BEHAVE_TITLE, [room >= 2 ? fit(title, room) : "", tail].filter(Boolean).join(" · "), false, paint), opts.width);
    return { head, lines: [head], bare: true };
  }
  const { width } = opts;
  // In a frame the drawing starts at the frame's edge, as the Fleet's cards do: a diagram needs every column of a narrow split.
  const lead = opts.inset !== undefined ? 0 : 2;
  const inner = Math.max(1, width - lead);
  const color = opts.color ? opts.color : undefined;
  const held = opts.behave.read?.epicId === epic.id ? opts.behave.read : undefined;
  const at = opts.behave.at?.epicId === epic.id ? opts.behave.at.machine : 0;
  // Focused (tab stops here): its heading carries the mark the other sections' do.
  const focused = opts.section === "behave";
  // What the heading says of the plan: its state, and the charted epic in motion when this plan is not that one.
  const stage = behaveState(epic);
  const moving = stage.moving ? undefined : newestEpic(model.epics.filter((e) => epicCharted(e) && inMotion(e)));
  const elsewhere = moving ? `in motion: ${fit(clean(moving.title) || clean(moving.id).slice(0, 8), BEHAVE_ELSEWHERE_KEEP)}` : "";
  // Its number key (3) while number keys jump to sections: a machine drawn is a stop.
  const num = sectionNum(opts, "behave");
  const key = JSON.stringify([width, lead, color ?? false, at, opts.keys !== false, epic.id, epic.title, epic.charts ?? 0, focused, stage.word, stage.refs, elsewhere, num ?? 0]);
  const last = behaveDrawn.get(epic.tickets);
  if (last && last.key === key && last.appChart === held?.appChart && last.epic === held?.epic) return last.section;
  const parts = planChartParts(held?.appChart, planChartTickets(epic.tickets), { width: inner, ...(color ? { color } : {}) });
  const broken = (parts?.broken ?? []).flatMap((t) => wrapWords(`(${t.num}) ${t.ref}'s chart has an error, so it is not drawn; its entry in the epic shows it`, inner, 3).map((l) => paint("yellow", l)));
  // Each machine is drawn only when it is the one shown.
  const machines: (() => string[])[] = (parts?.machines ?? []).map((m) => () => [...m.lines(), ...broken, parts!.style]);
  const own = (name: string) => `${name}  ${paint("dim", "the epic's own chart")}`;
  const epicRead = held?.epic;
  if (epicRead?.ok) {
    for (const ch of chartsOf(epicRead)) {
      machines.push(() => {
        const [name, ...drawn] = epicChartDrawn(ch, inner, color, paint);
        return [own(name), ...drawn, ...chartProblemLines(ch, paint)];
      });
    }
  } else {
    // The epic's own charts are counted from the board row until its text is read; one that cannot be read says why.
    const why = epicRead ? wrapWords(`Could not read the epic itself: ${firstSentence(epicRead.error)}`, inner, 2).map((l) => paint("yellow", l)) : [paint("dim", "reading it…")];
    for (let i = 0; i < (epic.charts ?? 0); i++) machines.push(() => [own(paint("bold", "the epic's statechart")), ...why]);
  }
  const n = machines.length;
  const k = n ? ((Math.floor(at) % n) + n) % n : 0;
  // The heading, after the epic's title: the plan's state, the epic in motion elsewhere, the machine count, how far
  // the plan's tickets have built its machines (over all of them), and the key. The machine count and the key are
  // never cut. The build count joins them when the epic's title still has room beside it: its whole length, or
  // BEHAVE_TITLE_KEEP columns. Else the shorter count, else none: each machine's own line says its count under the
  // heading either way. The state is kept before the title is: a line too short for all of it loses the title,
  // then the epic named elsewhere, then the executing refs, then the state word.
  const count = n ? `machine ${k + 1} of ${n}` : "no machine drawn";
  const next = n > 1 && opts.keys !== false ? "m next" : "";
  const title = clean(epic.title) || clean(epic.id).slice(0, 8);
  const built = progressWords(parts?.progress, true);
  type Part = { text: string; tone: Tone };
  const stated = [stage.word, stage.refs].filter(Boolean).join(" · ");
  const tailOf = (word: string, other: string, build: string): Part[] =>
    [
      { text: word, tone: stage.tone },
      { text: other, tone: "executing" as Tone },
      { text: [count, build, next].filter(Boolean).join(" · "), tone: "dim" as Tone },
    ].filter((p) => p.text);
  const widthOf = (t: Part[]) => t.reduce((w, p) => w + visibleWidth(p.text), 0) + 3 * Math.max(0, t.length - 1);
  const roomWith = (t: Part[]) => width - 2 - (num ? 2 : 0) - BEHAVE_TITLE.length - 2 - 3 - widthOf(t);
  // In words when they fit (`7 of 12 transitions built · 2 being built`), then `7/12 built · 2 being built`, then `7/12 built`.
  const tails = [progressWords(parts?.progress), built, built.split(" · ")[0], ""].filter((b, i, all) => all.indexOf(b) === i).map((b) => tailOf(stated, elsewhere, b));
  // What the line loses, in order, when it cannot hold the state with a title beside it. With no title there is no separator either: three columns back.
  const leaner = [tails[tails.length - 1], tailOf(stated, "", ""), tailOf(stage.word, "", "")];
  // The title whole beats a longer count; a title that cannot be whole keeps BEHAVE_TITLE_KEEP columns before the count goes.
  const tail =
    tails.find((t) => roomWith(t) >= visibleWidth(title)) ??
    tails.slice(1).find((t) => roomWith(t) >= Math.min(visibleWidth(title), BEHAVE_TITLE_KEEP)) ??
    leaner.find((t) => roomWith(t) >= -3) ??
    tailOf("", "", "");
  const room = roomWith(tail);
  const sep = paint("dim", " · ");
  const detail = [...(room >= 2 ? [paint("dim", fit(title, room))] : []), ...tail.map((p) => paint(p.tone, p.text))].join(sep);
  const head = fit(`${heading(BEHAVE_TITLE, "", focused, paint, num)}  ${detail}`, width);
  const body = n ? machines[k]() : broken;
  const section = { head, lines: [head, ...body.map((l) => fit(`${" ".repeat(lead)}${l}`, width))] };
  behaveDrawn.set(epic.tickets, { key, ...(held?.appChart ? { appChart: held.appChart } : {}), ...(held?.epic ? { epic: held.epic } : {}), section });
  return section;
}

/**
 * The section in `rows` lines, its heading among them: whole when it fits,
 * else its first lines with a last dim line counting the lines not shown and
 * naming how to read them (Behaviour focused scrolls). Undefined when fewer
 * than BEHAVE_CUT_MIN lines of the machine would be left: the section is then
 * its heading line.
 */
function behaveCut(behave: BehaveSection, rows: number, opts: RenderOptions, paint: Paint): string[] | undefined {
  if (behave.lines.length <= rows) return behave.lines;
  // The heading and the counting line are not lines of the machine.
  const kept = Math.floor(rows) - 2;
  if (behave.bare || kept < BEHAVE_CUT_MIN) return undefined;
  const left = behave.lines.length - 1 - kept;
  const how = opts.keys === false ? "" : " · tab to Behaviour, then j/k scrolls";
  return [...behave.lines.slice(0, 1 + kept), fit(`${" ".repeat(opts.inset !== undefined ? 0 : 2)}${paint("dim", `↓ ${plural(left, "more line")}${how}`)}`, opts.width)];
}

// ── the screen ──────────────────────────────────────────────────────────────

function header(state: PaneState, paint: Paint, feed?: "live" | "polling"): string {
  // With no canvas there is no board feed to name; a board just switched to is being read. A live feed is the normal state: no word.
  const word = state.reading ? paint("dim", "  reading…") : feed === "polling" ? paint("dim", "  polling") : "";
  // Where the board came from, when it was not passed (--code or .mcp.json).
  const from = state.codeSource.kind === "folder" ? paint("dim", "  this folder") : state.codeSource.kind === "picked" ? paint("dim", "  picked") : "";
  // The tdmcli running is behind npm's (update-check.ts): last, so a narrow line cuts it first.
  const update = updateWords(state, paint, "  ");
  if (state.canvas) {
    const name = clean(state.canvas.name) || "canvas";
    return `${paint("bold", "Tandem")}  ${name}${state.canvas.code ? paint("dim", ` · ${clean(state.canvas.code)}`) : ""}${from}${word}${update}`;
  }
  if (state.code) return `${paint("bold", "Tandem")}  ${paint("dim", clean(state.code))}${from}${word}${update}`;
  return `${paint("bold", "Tandem")}  ${paint("dim", "no canvas for this folder")}${update}`;
}

/** `tdmcli 0.5.4 · 0.5.5 on npm`, dim, after `gap`, when the state says the tdmcli running is behind npm's; else nothing. */
function updateWords(state: PaneState | null, paint: Paint, gap: string): string {
  return state?.update ? `${gap}${paint("dim", paneUpdateText(state.update))}` : "";
}

/** The hint on the screen with no board: how to open one. A snapshot names the live pane's key. */
export function noBoardHint(keys: boolean): string {
  return keys ? "No board for this folder: b lists the boards, or start with --code CODE." : "No board for this folder: start with --code CODE, or press b in the live pane.";
}

function isEmpty(state: PaneState): boolean {
  const rules = state.rules;
  const hasRules = !!rules && (rules.active.length > 0 || rules.retired.length > 0 || !!rules.error || !!rules.proposed?.length);
  const model = boardModel(state);
  const hasBoard = model.epics.length > 0 || model.loose.length > 0 || !!model.todos?.length;
  return !state.offline && !state.reading && !waitingCount(state) && !state.working.length && !state.fires.length && !state.problems.length && !hasRules && !hasBoard;
}

/**
 * The pane's lines, top to bottom: a header, an offline banner and any file
 * problems, then "Waiting", "Board" (when the board has tickets),
 * "Working", "Recent" and "Rules". With `height`, the rules give way to
 * their heading first, then the Board, then the oldest rule fires, then the
 * screen is cut with a count. With "board" or "rules" focused, that section
 * takes the screen and the others shrink to their heading lines.
 *
 * With `behave` (the live screen), "Behaviour" goes under the Board: one
 * machine of one plan (behaveSection), whole when that takes nothing from the
 * card, the Fleet or Recent's row, else its heading line, else nothing.
 *
 * With `frames` (the live screen): the header is one bar, each section a box
 * with its heading in the top border (the focused one's border in the
 * accent), and a section shrunk to its heading one rule line. The sections are
 * the same lines drawn 4 columns narrower, and the same rules decide what gives
 * way on a short screen.
 */
/** The start announced over the screen: which epic, and how many starts are queued with it (keys.ts startedShown). */
export type StartedView = { epicId: string; of: number };

/** The most columns the pop-up takes: wider reads as a banner, not a box. */
const STARTED_MAX_WIDTH = 84;
/** Its description, and the ticket titles of an epic with no chart: the first lines only. */
const STARTED_INTRO_LINES = 6;
const STARTED_TITLES = 5;

/**
 * The pop-up for an epic that started without the owner: its title, who
 * proposed it, what it does (the first lines of its description), how many
 * tickets and how many are being worked, and what it changes: the state
 * machines its tickets plan, each with its transition count, or its ticket
 * titles when it plans none. A frame of `width` columns at most
 * STARTED_MAX_WIDTH wide. Nothing when the epic is not on the board.
 */
export function startedPopup(state: PaneState, view: StartedView, o: { width: number; height?: number; color?: Color }): string[] {
  const epic = boardModel(state).epics.find((e) => e.id === view.epicId);
  const width = Math.min(Math.floor(o.width), STARTED_MAX_WIDTH);
  if (!epic || width < 20) return [];
  const paint = painter(o.color);
  const inner = width - BOX_INSET;
  const lines: string[] = [];
  wrapWords(clean(epic.title), inner, 2).forEach((l) => lines.push(paint("bold", l)));
  const working = epic.tickets.filter((t) => t.state === "executing").length;
  const by = clean(epic.proposedBy).replace(/^agent:/, "");
  lines.push(paint("dim", [by ? `proposed by ${by}` : "", plural(epic.tickets.length, "ticket"), working ? `${working} being worked` : "none claimed yet"].filter(Boolean).join(" · ")));
  const intro = clean(epic.intro);
  if (intro) {
    lines.push("", paint("mid", "DOES"));
    lines.push(...wrapWords(intro, inner, STARTED_INTRO_LINES));
  }
  lines.push("", paint("mid", "CHANGES"));
  const charts = epic.tickets.flatMap((t) => (t.chartText?.body && /state[\s-]?chart/i.test(t.chartText.body) ? parseStatecharts(t.chartText.body) : []));
  if (charts.length) {
    for (const c of charts.slice(0, STARTED_TITLES)) lines.push(fit(`  ${clean(c.name)}  ${paint("dim", plural(c.transitions.length, "transition"))}`, inner));
    if (charts.length > STARTED_TITLES) lines.push(paint("dim", `  ${ELLIPSIS} ${charts.length - STARTED_TITLES} more`));
  } else {
    for (const t of epic.tickets.slice(0, STARTED_TITLES)) lines.push(fit(`  ${t.ticketId ? `${paint("dim", t.ticketId)}  ` : ""}${clean(t.title)}`, inner));
    if (epic.tickets.length > STARTED_TITLES) lines.push(paint("dim", `  ${ELLIPSIS} ${epic.tickets.length - STARTED_TITLES} more`));
    if (!epic.tickets.length) lines.push(paint("dim", "  No tickets yet."));
  }
  lines.push("", `${paint("bold", "enter")} open the epic   ${paint("dim", "any other key closes this")}`);
  const height = o.height === undefined ? undefined : Math.max(3, Math.floor(o.height));
  // Too tall for the screen: the description gives way first, the key line stays.
  const body = height !== undefined && lines.length + 2 > height ? [...lines.slice(0, Math.max(0, height - 3)), lines[lines.length - 1]] : lines;
  return box(body, { width, paint, tone: "allow", title: paint("allow", "NEW EPIC STARTED"), ...(view.of > 1 ? { right: paint("dim", `1 of ${view.of}`) } : {}) });
}

/**
 * A pop-up laid over a drawn screen: its rows replace the screen's, centred
 * across and a third of the way down, under the header's row. The screen keeps
 * its length (a short one grows to hold the pop-up).
 */
export function overScreen(screen: string[], popup: string[], o: { width: number; height?: number }): string[] {
  if (!popup.length) return screen;
  const rows = o.height === undefined ? Math.max(screen.length, popup.length + 1) : Math.floor(o.height);
  const shown = popup.slice(0, Math.max(0, rows));
  const top = Math.max(0, Math.min(rows - shown.length, Math.max(1, Math.floor((rows - shown.length) / 3))));
  const pad = " ".repeat(Math.max(0, Math.floor((Math.floor(o.width) - visibleWidth(shown[0] ?? "")) / 2)));
  const out = [...screen];
  while (out.length < top + shown.length) out.push("");
  shown.forEach((l, i) => (out[top + i] = `${pad}${l}`));
  return out;
}

export function renderPane(state: PaneState, opts: RenderOptions): string[] {
  const width = Math.floor(opts.width);
  if (width < SIDE_COLUMN_MIN) return withStrip(state, opts);
  // From SIDE_COLUMN_MIN columns: the header across the width, then the main column with the side column at its right.
  const mainW = width - SIDE_COLUMN_WIDTH - SIDE_GAP;
  const main = renderMain(state, { ...opts, width: mainW, side: true });
  if (!main.length) return main;
  const paint = painter(opts.color);
  const framed = opts.frames === true;
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const side = sideColumn(state, opts, paint, h === undefined ? undefined : h - 1);
  const band = joinColumns(
    [
      { lines: main.slice(1), width: mainW },
      { lines: side, width: SIDE_COLUMN_WIDTH },
    ],
    SIDE_GAP
  );
  return [screenHeader(state, opts, width, framed, paint), ...(framed ? band : band.map((l) => l.trimEnd()))];
}

/** The screen's first line: the header bar (framed), or the header line. Framed, the activity strip's next change goes in `opts.layout`. */
function screenHeader(state: PaneState, opts: RenderOptions, width: number, framed: boolean, paint: Paint): string {
  // The live screen's activity strip: the Fleet's facts of the last minute (an open wait is not an event).
  const nowMs = toMs(opts.now ?? state.readAt);
  const strip =
    framed && opts.fleet?.events && Number.isFinite(nowMs)
      ? activityStrip(
          opts.fleet.events.filter((e: FleetEvent) => e.verb !== "waiting").map((e) => e.at),
          nowMs
        )
      : undefined;
  if (strip?.wakeInMs !== undefined && opts.layout) opts.layout.wakeInMs = strip.wakeInMs;
  return framed
    ? headerBar(state, { width, color: opts.color, ...(opts.feed ? { feed: opts.feed } : {}), ...(strip ? { activity: strip.cells } : {}) })
    : fit(header(state, paint, opts.feed), width);
}

/** The pane in one column of `opts.width` (the whole screen under SIDE_COLUMN_MIN, else the main column). */
function renderMain(state: PaneState, opts: RenderOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color);
  const framed = opts.frames === true && width >= FRAMES_MIN_WIDTH;
  // The sections are drawn inside the frame: narrower by its border and padding.
  const o: RenderOptions = framed ? { ...opts, width: width - BOX_INSET, inset: BOX_INSET } : opts;
  const lay = (pieces: Piece[]) => layPieces(pieces, framed ? { width, paint } : undefined);
  const cost = (pieces: Piece[]) => piecesCost(pieces, framed);
  // A box costs a row more than its lines: the bottom border (the top one is the heading's row).
  const boxRow = framed ? 1 : 0;
  const pre: Piece[] = [asLine(screenHeader(state, opts, width, framed, paint))];
  const say = (l: string) => pre.push(asLine(l));

  if (state.offline) {
    const why = clean(state.boardError) || "the board could not be read";
    // Why it is offline is the fix ("Start it: ..."), so it is read in full.
    wrapWords(why, Math.max(1, width - 9), 3).forEach((l, j) => say(fit(`${j === 0 ? paint("red", "OFFLINE") : " ".repeat(7)}  ${l}`, width)));
    say(fit(paint("dim", "Showing local questions and rule fires only."), width));
  }
  // A problem names the file and what in it is wrong (a bad rule by its id): wrapped, not cut.
  for (const p of state.problems) {
    wrapWords(clean(p), Math.max(1, width - 2), 4).forEach((l, j) => say(fit(`${j === 0 ? paint("yellow", "!") : " "} ${l}`, width)));
  }
  // No board: how to open one, under the header whatever else is on screen.
  if (!state.code && !state.canvas) wrapWords(noBoardHint(opts.keys !== false), Math.max(1, width), 2).forEach((l) => say(fit(paint("dim", l), width)));
  // Several boards are used from this folder and the pane opened the newest by itself: say so.
  if (state.codeSource.kind === "folder" && state.codeSource.of > 1) {
    const other = opts.keys === false ? "--code CODE opens another." : "b lists them.";
    wrapWords(`The most recently used of ${state.codeSource.of} boards for this folder. ${other}`, Math.max(1, width), 2).forEach((l) => say(fit(paint("dim", l), width)));
  }

  // The live screen draws the Fleet (fleet.ts) where Working is; a snapshot and a flat screen keep Working.
  const fleetFull = framed ? fleetSection(state, o, paint) : undefined;
  if (isEmpty(state) && !fleetFull?.cards && !opts.watch && !opts.launchLog && !opts.offer) {
    say("");
    say(fit("Nothing waiting, nothing in flight.", width));
    if (state.canvas) {
      say(fit(paint("dim", `Watching ${clean(state.canvas.name) || "the board"}${state.canvas.code ? ` (${clean(state.canvas.code)})` : ""} and the decision questions.`), width));
    } else say(fit(paint("dim", "Watching the decision questions and rule fires."), width));
    return cut(lay(pre), opts.height, width, paint);
  }

  const working = workingSection(state, o, paint);
  const workHead = fleetFull ? fleetFull.lines[0] : working[0];
  const workPieces = (f: FleetSection | undefined, focused: boolean, fill?: number): Piece[] => (f ? asSection(f.lines, focused, fill, f.footer) : asSection(working, focused, fill));
  /** The Fleet drawn animates: the screen draws again soon. */
  const report = (f: FleetSection | undefined) => {
    if (f?.animating && opts.layout) opts.layout.fleetTick = true;
  };
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const waitingHeading = fit(heading("Waiting", waitingParts(state).join(" · "), false, paint, sectionNum(o, "waiting")), o.width);
  const room = (above: Piece[], below: Piece[] = []) => (h === undefined ? Infinity : h - cost(above) - cost(below) - boxRow);

  // A plan open takes the whole width, two columns or not: the Fleet gives way to its heading while it is open.
  const planShown = !!opts.plan && (opts.section === "board" || (opts.section ?? "waiting") === "waiting");
  // Behaviour, one machine of one plan: not drawn over an open plan, which draws them all.
  // The strip under this view (renderPane) shows Behaviour, the Fleet and Recent: the Fleet and Recent are not drawn
  // here, and Behaviour only as its machine (whole or cut), never as its heading line alone.
  const stripped = opts.strip === true;
  const drawnBehave = planShown ? undefined : behaveSection(state, o, paint);
  const behave = drawnBehave?.bare && ((h !== undefined && h < BEHAVE_BARE_MIN_ROWS) || stripped) ? undefined : drawnBehave;
  const behaveHead: Piece[] = behave && !stripped ? [asHead(behave.head)] : [];
  const behaveFull: Piece[] = behave ? asSection(behave.lines) : [];
  const workHeadLine: Piece[] = stripped ? [] : [asHead(workHead)];
  const recentHeadLine = (): Piece[] => (stripped ? [] : [asHead(recentHeading(state, o, paint))]);

  if (opts.section === "rules") {
    const board = boardSummary(state, o, paint).slice(0, 1);
    const top = [...pre, GAP, asHead(waitingHeading), ...board.map(asHead), ...behaveHead, ...workHeadLine, ...recentHeadLine(), GAP];
    return cut(lay([...top, ...asSection(rulesSection(state, o, paint, room(top)), true, room(top) + boxRow)]), h, width, paint);
  }

  const ruleOpen = waitingRuleOpen(state, o);
  if (ruleOpen) {
    // A proposed rule open in full (`i` on its row) takes Waiting's height, as the Rules section does when focused;
    // the other sections are their heading lines under it.
    const below = [GAP, ...boardSummary(state, o, paint).slice(0, 1).map(asHead), ...behaveHead, ...workHeadLine, ...recentHeadLine(), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const top = [...pre, GAP];
    return cut(lay([...top, ...asSection(waitingRuleSection(state, o, paint, ruleOpen, room(top, below)), true, room(top, below) + boxRow), ...below]), h, width, paint);
  }

  if (opts.section === "behave" && behave && !behave.bare) {
    // Behaviour takes the screen, over the whole width: the machine whole, the other sections their heading lines.
    // A machine taller than the room left scrolls (j/k), the heading staying; the last row then says how much is below.
    // Framed, it stays inside the Board's box, which keeps the focus colour: the Board's heading as the box's title,
    // one row for the plan the machine belongs to, then Behaviour's heading as a divider row.
    const boardHead = boardSummary(state, o, paint)[0];
    const epic = framed && boardHead ? behavePlan(boardModel(state), behaveSelection(state, opts)) : undefined;
    const inBoard = epic ? [boardHead, behavePlanRow(epic, o.width, paint)] : [];
    const top = [...pre, GAP, asHead(waitingHeading), ...(inBoard.length || !boardHead ? [] : [asHead(boardHead)]), GAP];
    const below = [GAP, asHead(workHead), asHead(recentHeading(state, o, paint)), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const rows = room(top, below) - inBoard.length;
    const [head, ...body] = behave.lines;
    const fits = body.length <= rows - 1;
    const view = Math.max(1, rows - 2);
    const max = fits ? 0 : Math.max(0, body.length - view);
    const from = Math.max(0, Math.min(max, Math.floor(opts.behave?.scroll ?? 0)));
    if (opts.layout) opts.layout.behaveScrollMax = max;
    const left = body.length - from - view;
    const shown = fits ? body : [...body.slice(from, from + view), fit(paint("dim", left > 0 ? `… ${plural(left, "more line")}${opts.keys === false ? "" : " · j/k scroll"}` : "the end · k scrolls back"), o.width)];
    const fill = Number.isFinite(rows) ? rows + inBoard.length + boxRow : undefined;
    const inner = inBoard.length ? { dividers: [inBoard.length] } : undefined;
    return cut(lay([...top, ...asSection([...inBoard, head, ...shown], true, fill, undefined, inner), ...below]), h, width, paint);
  }

  const wide = framed && fleetFull && h !== undefined && width >= TWO_COLUMN_MIN && !planShown && !opts.side ? twoColumns(state, opts, paint, { pre, o, h, ...(behave ? { behave } : {}) }) : undefined;
  if (wide) return wide;

  if (planShown) {
    // A plan takes the focused section's height; the other sections shrink to their heading lines.
    const onBoard = opts.section === "board";
    const below = [GAP, ...(onBoard ? [] : boardSummary(state, o, paint).slice(0, 1).map(asHead)), ...workHeadLine, ...recentHeadLine(), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const top = [...pre, GAP, ...(onBoard ? [asHead(waitingHeading), GAP] : [])];
    return cut(lay([...top, ...asSection(planSection(state, o, paint, room(top, below)), true, room(top, below) + boxRow), ...below]), h, width, paint);
  }

  if (opts.section === "board") {
    // The Board takes the screen; the sections after it shrink to their heading lines below it.
    const heads = (first: Piece[]) => [GAP, ...first, ...workHeadLine, ...recentHeadLine(), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const top = [...pre, GAP, asHead(waitingHeading), GAP];
    // Behaviour under the Board, which is where the selection picks its plan. The Board keeps its heading and
    // BOARD_BESIDE_MACHINE rows of list (its whole list when that is shorter), scrolled to the selected row; the
    // machine has the rest: whole when it fits there, else cut at the bottom (behaveCut), else its heading line.
    // With a ticket open in full it is its heading line.
    const free = room(top, heads([]));
    const keep = Math.min(boardSection(state, o, paint).length, 1 + BOARD_BESIDE_MACHINE);
    if (framed && behave && !behave.bare && !opts.board?.open) {
      // Framed, the machine is inside the Board's box, under the list: its heading is a divider row, and the one
      // focus colour is around the plan selected and its machine.
      // The list is drawn in blocks (a ticket over two lines, a blank line above a heading), so it can show a row
      // or two fewer than it is given. It is then given up to two more, off the machine, until it shows its rows;
      // when the machine has no more to give, the machine is its heading line.
      let laid: { board: string[]; fitted: string[] } | undefined;
      for (let more = 0; more <= 2; more++) {
        const fitted = behaveCut(behave, free - keep - more, o, paint);
        if (!fitted) {
          laid = undefined;
          break;
        }
        const board = boardSection(state, o, paint, free - fitted.length);
        if (!laid || board.length >= keep) laid = { board, fitted };
        if (board.length >= keep) break;
      }
      if (laid) {
        const { board, fitted } = laid;
        // Rows the list still left unused go back to a machine that was cut.
        const machine = fitted.length < behave.lines.length ? (behaveCut(behave, free - board.length, o, paint) ?? fitted) : fitted;
        return cut(lay([...top, ...asSection([...board, ...machine], true, free + boxRow, undefined, { dividers: [board.length] }), ...heads([])]), h, width, paint);
      }
    }
    // Not framed, or the one line saying the plan has no machine: the section under the Board, by the same rule.
    const beside = (lines: string[]) => [GAP, ...asSection(lines), ...heads([])];
    let below = heads(behaveHead);
    if (behave && !opts.board?.open && (!framed || behave.bare)) {
      // Rows the Board would be short of with the machine whole: that many lines of the machine are not drawn.
      const short = keep - room(top, beside(behave.lines));
      const machine = short <= 0 ? behave.lines : behaveCut(behave, behave.lines.length - short, o, paint);
      if (machine) below = beside(machine);
    }
    return cut(lay([...top, ...asSection(boardSection(state, o, paint, room(top, below)), true, room(top, below) + boxRow), ...below]), h, width, paint);
  }

  const over = overFleet(state, opts, paint);
  if (over) {
    // A session, or a launched process's log, open over the Fleet takes the Fleet's place, at the Fleet's height.
    const top = [...pre, GAP, asHead(waitingHeading), ...boardSummary(state, o, paint).slice(0, 1).map(asHead), ...behaveHead, GAP];
    const below = [GAP, asHead(recentHeading(state, o, paint)), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const rows = h === undefined ? undefined : h - cost(top) - cost(below);
    return cut(lay([...top, ...asSection(over(o, rows), true, rows), ...below]), h, width, paint);
  }

  if (fleetFull && opts.section === "working") {
    // The Fleet takes the screen, its cards grown; the other sections shrink to their heading lines around it.
    const top = [...pre, GAP, asHead(waitingHeading), ...boardSummary(state, o, paint).slice(0, 1).map(asHead), ...behaveHead, GAP];
    const below = [GAP, asHead(recentHeading(state, o, paint)), asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
    const rows = h === undefined ? undefined : h - cost(top) - cost(below);
    const f = rows === undefined ? fleetFull : fleetSection(state, o, paint, rows, true);
    report(f);
    return cut(lay([...top, ...workPieces(f, true, rows), ...below]), h, width, paint);
  }

  const focus = opts.section ?? "waiting";
  // With the side column beside this one (renderPane), the sections it shows are their heading lines here, unless focused.
  const sideHas = (s: PaneSection) => !!opts.side && focus !== s && SIDE_BLOCKS.some((b) => b.section === s);
  // With the strip under this view, the sections it shows are not drawn here, unless focused.
  const gone = (s: PaneSection) => stripped && focus !== s;
  const fleetHere = sideHas("working") || gone("working") ? undefined : fleetFull;
  /** Recent in at most `rows` lines; its heading line alone while the side column shows it; nothing while the strip does. */
  const recentLines = (rows: number) => (gone("recent") ? [] : sideHas("recent") ? [recentHeading(state, o, paint)] : recentSection(state, o, paint, rows));
  const rulesFull = asSection(rulesSection(state, o, paint));
  const rulesShort = [asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")))];
  // The Board without the focus, with the blank line above it; nothing for a board with no tickets.
  const boardLines = boardSummary(state, o, paint);
  const boardFull = boardLines.length ? [GAP, ...asSection(boardLines)] : [];
  const boardShort = boardLines.length ? [GAP, asHead(boardLines[0])] : [];
  const workShort = gone("working") ? [] : [asHead(workHead)];
  const workFull = sideHas("working") || gone("working") ? workShort : workPieces(fleetFull, focus === "working");
  // `plan`: Behaviour under the Board, as its box or its heading line; none without a charted plan.
  const screen = (waiting: string[], board: Piece[], recent: string[], rules: Piece[], work: Piece[] = workFull, plan: Piece[] = []) => [
    ...pre,
    GAP,
    ...asSection(waiting, focus === "waiting"),
    ...board,
    ...plan,
    ...(work.length ? [GAP, ...work] : []),
    ...(recent.length ? [GAP, ...asSection(recent, focus === "recent")] : []),
    GAP,
    ...rules,
  ];
  if (h === undefined) {
    report(fleetFull);
    return lay(screen(waitingSection(state, o, paint), boardFull, recentLines(Infinity), rulesFull, workFull, behave ? [GAP, ...behaveFull] : []));
  }
  // A short screen: the card first. Board, Working (the Fleet), Recent and Your
  // rules shrink to their heading line (while Waiting on you has the focus),
  // then the card leaves blocks out.
  const shrink = focus === "waiting" && (state.waitingOnYou.questions.length > 0 || heldCount(state) > 0);
  // The lines one Recent row takes, when there is one.
  const need = state.fires.length && !sideHas("recent") && !gone("recent") ? (width < RECENT_ONE_LINE ? 2 : 1) : 0;
  // Before Recent loses rows: Your rules gives way to its heading, then the Board to its,
  // then the Fleet loses lines and cards, then it too is its heading.
  const fallbacks: [Piece[], Piece[], Piece[], FleetSection | undefined][] = [
    [boardFull, rulesFull, workFull, fleetHere],
    [boardFull, rulesShort, workFull, fleetHere],
    [boardShort, rulesShort, workFull, fleetHere],
  ];
  const recentHead = gone("recent") ? [] : [recentHeading(state, o, paint)];
  /** The screen laid out, the card's level it was drawn at, whether everything under the card is a heading line, whether it had to be cut, and the Fleet drawn. */
  type Arranged = { lines: string[]; level: number; tight: boolean; over: boolean; fleet?: FleetSection };
  /**
   * The screen with `plan` under the Board. `whole` (the machine drawn, in
   * full or cut): only a screen that keeps the card at its fullest, the Fleet
   * at its size and Recent its row will do; Your rules and the Board's summary
   * give way to their heading lines for it, nothing else does. Undefined: it
   * does not fit.
   */
  const arrange = (plan: Piece[], whole: boolean): Arranged | undefined => {
    const compact = [...boardShort.slice(1), ...plan.slice(1), ...workShort, ...recentHead.map(asHead), ...rulesShort];
    for (let level = 0; level < CARD_LEVELS; level++) {
      const waiting = waitingSection(state, o, paint, level);
      const tries = [...fallbacks];
      if (fleetHere && !whole) {
        // The rows the Fleet can take and still leave Recent its rows.
        const spare = room(screen(waiting, boardShort, recentHead, rulesShort, workShort, plan)) - need + 1;
        const sized = fleetSection(state, o, paint, spare);
        tries.push([boardShort, rulesShort, workPieces(sized, false), sized], [boardShort, rulesShort, workShort, undefined]);
      }
      // Rows left for Recent's rows, with the board, rules and Fleet below the card as they fit.
      let [board, rules, work, fleet] = tries[tries.length - 1];
      let left = room(screen(waiting, board, recentHead, rules, work, plan));
      for (const [b, r, w, f] of tries) {
        const rows = room(screen(waiting, b, recentHead, r, w, plan));
        if (rows >= need) {
          [board, rules, work, fleet, left] = [b, r, w, f, rows];
          break;
        }
      }
      if (whole && left < need) return undefined;
      const last = level === CARD_LEVELS - 1;
      if ((left >= need && (level === 0 || !shrink)) || (!shrink && last)) {
        // Rows Recent has nothing for: the Fleet's cards grow into them.
        const spare = left - (recentLines(Infinity).length - 1);
        if (fleet && fleet === fleetHere && spare > 0) {
          const grown = fleetSection(state, o, paint, cost(work) + spare, true);
          const more = workPieces(grown, false);
          if (cost(more) > cost(work)) [work, fleet, left] = [more, grown, left - (cost(more) - cost(work))];
        }
        const laid = lay(screen(waiting, board, recentLines(Math.max(1, left)), rules, work, plan));
        return { lines: cut(laid, h, width, paint), level, tight: false, over: laid.length > h, ...(fleet ? { fleet } : {}) };
      }
      const tight = [...pre, GAP, ...asSection(waiting, true), GAP, ...compact];
      if (shrink && (cost(tight) <= h || last)) {
        // Still a line short at the tightest card: the rules heading goes before the card is cut.
        return { lines: cut(lay(cost(tight) > h ? tight.slice(0, -1) : tight), h, width, paint), level, tight: true, over: cost(tight) > h };
      }
    }
    return undefined;
  };
  const drawn = (a: Arranged | undefined): string[] => {
    report(a?.fleet);
    if (a && shrink && opts.layout) opts.layout.card = { level: a.level, cut: a.over };
    return a ? a.lines : cut(lay(pre), h, width, paint);
  };
  const plain = () => arrange([], false);
  if (!behave) return drawn(plain());
  // Behaviour: the machine whole when that costs the card, the Fleet and Recent's row nothing. Else the lines of
  // it that fit under the same terms, cut at the bottom (behaveCut): beside the Board's summary while that is no
  // more than its heading and BOARD_BESIDE_MACHINE rows, else (or when too few lines fit there) beside the Board's
  // heading line. Else its heading line, unless even that line would cost the card a block, the sections under
  // it their rows, or another heading its place on a screen already cut: then the screen is drawn as it is
  // without the section.
  const whole = arrange([GAP, ...behaveFull], true);
  if (whole) return drawn(whole);
  for (const board of boardLines.length <= 1 + BOARD_BESIDE_MACHINE ? [boardFull, boardShort] : [boardShort]) {
    // Rows the whole machine is short of, with Your rules as its heading line: that many lines of it are not drawn.
    const short = need - room(screen(waitingSection(state, o, paint, 0), board, recentHead, rulesShort, workFull, [GAP, ...behaveFull]));
    const machine = short > 0 ? behaveCut(behave, behave.lines.length - short, o, paint) : undefined;
    const part = machine ? arrange([GAP, ...asSection(machine)], true) : undefined;
    if (part) return drawn(part);
  }
  const without = plain();
  const headed = behaveHead.length ? arrange([GAP, ...behaveHead], false) : undefined;
  return drawn(headed && (!without || (headed.level <= without.level && headed.tight === without.tight && !headed.over)) ? headed : without);
}

// ── The side column: from SIDE_COLUMN_MIN columns ──────────────────────────
//
// A column SIDE_COLUMN_WIDTH wide at the right of the screen, under the
// header, that shows its blocks (SIDE_BLOCKS) in their short form whatever the
// main column holds: a plan open in full, a ticket, the rules list. The main
// column is the pane as it is drawn in one column, narrower; a section the side
// column shows is its heading line there unless it has the focus, and Tab and
// the number keys reach it as before (focused, it opens in the main column).
// Under SIDE_COLUMN_MIN nothing of this is drawn.
//
// Adding a block is one entry in SIDE_BLOCKS: the section it shows (its
// heading keeps that section's number), `rows`, and `draw`. The order of the
// list is the order top to bottom.

/** From this many columns the screen has the side column. */
export const SIDE_COLUMN_MIN = 150;
/** Rows Behaviour takes in the side column at most, its box's borders included. */
export const SIDE_BEHAVE_ROWS = 12;
/** The side column's width, its frames included. */
export const SIDE_COLUMN_WIDTH = 48;
/** Blank columns between the main column and the side column. */
const SIDE_GAP = 1;
/** Rows Recent takes in the side column at most, its box's borders included. */
export const SIDE_RECENT_ROWS = 10;

/** One block of the side column, drawn without the focus. */
export type SideBlock = {
  /**
   * The section it shows. While the side column shows the Fleet or Recent, the main column draws it as its heading line
   * unless it has the focus. Behaviour keeps its place in the main column, which draws the machine of the plan the
   * selection is on; the side column's is the epic in flight, in short.
   */
  section: PaneSection;
  /** Rows it takes at most (a box's borders included), the blocks with a number given theirs first; "rest": an equal share of the rows they leave. */
  rows: number | "rest";
  /** Its lines, heading first, in at most `rows` rows (undefined: its own size, a snapshot with no height). `o` is the side column's, framed or not as the screen is. */
  draw: (state: PaneState, o: RenderOptions, paint: Paint, rows: number | undefined) => { lines: string[]; footer?: string; animating?: boolean };
};

/** Rows of a block's lines inside `rows`: framed, the box's two borders are not lines (its top is the heading's row, so one). */
const sideLines = (o: RenderOptions, rows: number) => rows - (o.frames ? 2 : 1);

export const SIDE_BLOCKS: readonly SideBlock[] = [
  {
    // The Fleet's cards at their own size (Working's rows on a flat screen), the rest counted in the box's bottom border.
    section: "working",
    rows: "rest",
    draw: (state, o, paint, rows) => (o.frames ? fleetSection(state, o, paint, rows) : { lines: rows === undefined ? workingSection(state, o, paint) : workingSection(state, o, paint).slice(0, Math.max(1, rows)) }),
  },
  {
    // The machine of the epic in flight, one line per state.
    section: "behave",
    rows: SIDE_BEHAVE_ROWS,
    draw: (state, o, paint, rows) => ({ lines: sideBehaviour(state, o, paint, rows === undefined ? undefined : sideLines(o, rows)) }),
  },
  {
    // The newest landings.
    section: "recent",
    rows: SIDE_RECENT_ROWS,
    draw: (state, o, paint, rows) => ({ lines: recentSection(state, o, paint, sideLines(o, rows ?? SIDE_RECENT_ROWS)) }),
  },
];

/**
 * The epic the side column and the strip show the machine of: the newest epic
 * in flight (a ticket of it executing) whose tickets carry a chart
 * (`charted`), else the newest in flight. None in flight: undefined.
 */
function epicInFlight(state: PaneState): { epic: BoardEpic; charted: boolean } | undefined {
  const moving = boardModel(state).epics.filter(inMotion);
  if (!moving.length) return undefined;
  const epic = newestEpic(moving.filter((e) => e.tickets.some((t) => !!t.charts)));
  return epic ? { epic, charted: true } : { epic: newestEpic(moving)!, charted: false };
}

/**
 * The epic whose machine the side column and the strip draw, when its tickets
 * carry a chart (`epicInFlight`). The live screen reads the board's app chart
 * for it as well as for the plan the main view picks (index.ts
 * `createBehaveReads`): the two are often different epics, and a machine drawn
 * without the app chart counts a ticket that built a chart other than its plan
 * as not built.
 */
export function sideBehaveEpic(state: PaneState): BoardEpic | undefined {
  const flight = epicInFlight(state);
  return flight?.charted ? flight.epic : undefined;
}

type MachineParts = NonNullable<ReturnType<typeof planChartParts>>["machines"][number];

/** An epic's machine as last picked for its tickets (the array each board read renews): the same tickets, app chart and colour are the same machine. */
const machinePicked = new WeakMap<PaneTicketRow[], { appChart?: StoredAppChart; color: Color | undefined; picked?: { machine: MachineParts; more: number } }>();

/**
 * The machine of an epic its tickets are building most of (the first of them
 * when none is being built), and how many other machines they change.
 * Undefined: its tickets' charts make no machine.
 */
function machineInFlight(epic: BoardEpic, appChart: StoredAppChart | undefined, color: Color | undefined): { machine: MachineParts; more: number } | undefined {
  const last = machinePicked.get(epic.tickets);
  if (last && last.appChart === appChart && last.color === color) return last.picked;
  // The width is the full drawing's (`lines`), which is not drawn here: the short forms take their own.
  const machines = planChartParts(appChart, planChartTickets(epic.tickets), { width: 80, ...(color ? { color } : {}) })?.machines ?? [];
  const machine = machines.length ? machines.reduce((best, x) => (x.progress.building > best.progress.building ? x : best), machines[0]) : undefined;
  const picked = machine ? { machine, more: machines.length - 1 } : undefined;
  machinePicked.set(epic.tickets, { ...(appChart ? { appChart } : {}), color, ...(picked ? { picked } : {}) });
  return picked;
}

/** The side column's Behaviour as last drawn for an epic's tickets (the array each board read renews): the same tickets, app chart and room are the same lines. */
const sideBehaveDrawn = new WeakMap<PaneTicketRow[], { key: string; appChart?: StoredAppChart; lines: string[] }>();

/**
 * Behaviour in the side column, in at most `rows` lines (undefined: its own
 * size): the newest epic in flight (a ticket of it executing) whose tickets
 * carry a chart, as its heading with the epic's title, then the machine its
 * tickets are building most of (`2 more machines` when there are others), and
 * one line per state marked built, being built or planned (chartdraw
 * `shortChart`), from the same data and strokes as the main column's
 * Behaviour, and the marks' legend when a row is left.
 * Nothing in flight, or an epic in flight with no machine: the heading line
 * alone, saying so.
 */
function sideBehaviour(state: PaneState, o: RenderOptions, paint: Paint, rows: number | undefined): string[] {
  const width = Math.max(1, Math.floor(o.width));
  const num = sectionNum(o, "behave");
  const head = (detail: string) => fit(heading(BEHAVE_TITLE, detail, false, paint, num), width);
  const titled = (e: BoardEpic, tail: string) => {
    const room = width - 2 - (num ? 2 : 0) - BEHAVE_TITLE.length - 2 - (tail ? 3 + visibleWidth(tail) : 0);
    const title = clean(e.title) || clean(e.id).slice(0, 8);
    return [room >= 4 ? fit(title, room) : "", tail].filter(Boolean).join(" · ");
  };
  const flight = epicInFlight(state);
  if (!flight) return [head("nothing in flight")];
  if (!flight.charted) return [head(titled(flight.epic, "no state machine"))];
  const { epic } = flight;
  const appChart = o.behave?.read?.appChart;
  const lead = o.frames ? 0 : 2;
  const inner = Math.max(1, width - lead);
  const key = JSON.stringify([width, lead, o.color ?? false, rows ?? -1, num ?? 0, epic.id, epic.title]);
  const last = sideBehaveDrawn.get(epic.tickets);
  if (last && last.key === key && last.appChart === appChart) return last.lines;
  const picked = machineInFlight(epic, appChart, o.color);
  let lines: string[];
  if (!picked) lines = [head(titled(epic, "no machine drawn"))];
  else {
    const { machine: m, more } = picked;
    // The count after the name: `1/4 built · 2 being built`, else `1/4 built`, else none, as the room allows.
    const counts = [progressWords(m.progress, true), progressWords(m.progress, true).split(" · ")[0], ""];
    const factsOf = (c: string) => [c, more ? plural(more, "more machine") : ""].filter(Boolean).join(" · ");
    const facts = factsOf(counts.find((c) => lead + visibleWidth(m.label) + 2 + visibleWidth(factsOf(c)) <= width) ?? "");
    const name = fit(`${" ".repeat(lead)}${paint("bold", m.label)}${facts ? `  ${paint("dim", facts)}` : ""}`, width);
    const room = rows === undefined ? undefined : Math.max(0, Math.floor(rows));
    const states = room === undefined || room > 2 ? m.short({ width: inner, ...(room !== undefined ? { rows: room - 2 } : {}) }) : [];
    const body = [name, ...states.map((l) => fit(`${" ".repeat(lead)}${l}`, width))];
    // The marks' legend, under them, when a row is left.
    if (room === undefined || 1 + body.length < room) body.push(fit(`${" ".repeat(lead)}${paint("dim", STAGE_LEGEND)}`, width));
    lines = [head(titled(epic, "")), ...body].slice(0, room === undefined ? undefined : Math.max(1, room));
  }
  sideBehaveDrawn.set(epic.tickets, { key, ...(appChart ? { appChart } : {}), lines });
  return lines;
}

/**
 * The side column's lines, in `rows` rows when given: each block of
 * SIDE_BLOCKS, in order, as a box (framed) or its lines under a blank line
 * (flat). The blocks with a number of rows are drawn first, each in at most
 * that many and what is left; the "rest" blocks share the rows left, and the
 * last of them reaches down to the bottom.
 */
function sideColumn(state: PaneState, opts: RenderOptions, paint: Paint, rows: number | undefined): string[] {
  const framed = opts.frames === true;
  const { section: _focus, ...unfocused } = opts;
  const o: RenderOptions = { ...unfocused, width: framed ? SIDE_COLUMN_WIDTH - BOX_INSET : SIDE_COLUMN_WIDTH, ...(framed ? { inset: BOX_INSET } : { inset: 0 }), side: false };
  const framing = framed ? { width: SIDE_COLUMN_WIDTH, paint } : undefined;
  const pieceOf = (d: ReturnType<SideBlock["draw"]>, fill?: number): Piece[] => {
    if (d.animating && opts.layout) opts.layout.fleetTick = true;
    return asSection(d.lines, false, fill, d.footer);
  };
  const withGaps = (blocks: Piece[][]) => blocks.flatMap((p, i) => (i ? [GAP, ...p] : p));
  if (rows === undefined) return layPieces(withGaps(SIDE_BLOCKS.map((b) => pieceOf(b.draw(state, o, paint, undefined)))), framing);
  // A flat screen has a blank line between blocks; a framed one none (the borders part them).
  let left = rows - (framed ? 0 : SIDE_BLOCKS.length - 1);
  const drawn = new Map<SideBlock, Piece[]>();
  for (const b of SIDE_BLOCKS) {
    if (b.rows === "rest") continue;
    const p = pieceOf(b.draw(state, o, paint, Math.max(1, Math.min(b.rows, left))));
    drawn.set(b, p);
    left -= piecesCost(p, framed);
  }
  const rest = SIDE_BLOCKS.filter((b) => b.rows === "rest");
  rest.forEach((b, i) => {
    const share = Math.max(1, Math.floor(left / (rest.length - i)));
    const p = pieceOf(b.draw(state, o, paint, share), framed && i === rest.length - 1 ? share : undefined);
    drawn.set(b, p);
    left -= piecesCost(p, framed);
  });
  return cut(layPieces(withGaps(SIDE_BLOCKS.map((b) => drawn.get(b) ?? [])), framing), rows, SIDE_COLUMN_WIDTH, paint);
}

// ── The strip: under SIDE_COLUMN_MIN columns ───────────────────────────────
//
// With something open in full in the main view (a plan, a ticket, a question
// card on a one-column screen, the rules list), the bottom of the screen keeps
// a few lines that do not scroll with it: the machine of the epic in flight on
// one line, the newest Recent entries, and the Fleet in one line. It draws
// the side column's blocks (the same epic and machine, Recent's rows), in
// fewer lines. The main view is that many rows shorter (a plan's cursor line
// stays inside it), and Recent and the Fleet's or Behaviour's heading line are
// not drawn there as well; a machine drawn under a card keeps its place, and a
// two-column screen with a ticket open keeps its Fleet column. From
// SIDE_COLUMN_MIN the side column is drawn instead; with nothing open in full
// nothing of this is.

/** Under this many rows (the terminal's) there is no strip. */
export const STRIP_MIN_ROWS = 16;
/** From this many rows the strip is whole: Behaviour, STRIP_RECENT entries of Recent and the Fleet. Under it: Behaviour and the newest entry. */
export const STRIP_FULL_ROWS = 30;
/** Recent's entries in the whole strip. */
export const STRIP_RECENT = 3;

/** The view open in full in the main view, which the strip goes under: a plan, a ticket, the rules list, a proposed rule, a question card on a one-column screen. Undefined: nothing. */
function openInFull(state: PaneState, opts: RenderOptions): "view" | "card" | undefined {
  const section = opts.section ?? "waiting";
  if (opts.plan && (section === "board" || section === "waiting")) return "view";
  if (section === "board") return opts.board?.open ? "view" : undefined;
  if (section === "rules") return "view";
  if (waitingRuleOpen(state, opts)) return "view";
  // From TWO_COLUMN_MIN the framed screen keeps the Fleet beside the card and Recent under it.
  const card = state.waitingOnYou.questions.length > 0 || heldCount(state) > 0;
  return section === "waiting" && card && !(opts.frames === true && Math.floor(opts.width) >= TWO_COLUMN_MIN) ? "card" : undefined;
}

/**
 * The pane in one column, with the strip at the bottom when something is open
 * in full and the terminal has STRIP_MIN_ROWS rows: whole from STRIP_FULL_ROWS,
 * else two lines. Under a question card the card comes first, as it does
 * everywhere: the strip is whole, else two lines, only while the card is drawn
 * as fully as without the strip; else there is none.
 */
function withStrip(state: PaneState, opts: RenderOptions): string[] {
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const open = h === undefined ? undefined : openInFull(state, opts);
  const rows = Math.floor(opts.screenRows ?? h ?? 0);
  if (h === undefined || !open || rows < STRIP_MIN_ROWS) return renderMain(state, opts);
  const paint = painter(opts.color);
  const sizes = (rows >= STRIP_FULL_ROWS ? [true, false] : [false]).map((full) => stripLines(state, opts, paint, full)).filter((s) => s.length && h - s.length >= 2);
  const under = (strip: string[], o: RenderOptions) => renderMain(state, { ...o, height: h - strip.length, strip: true });
  let strip: string[] | undefined = sizes[0];
  if (open === "card") {
    // Drawn without the strip, then with each size: the first that leaves the card at the same level and not cut.
    const base: PaneLayout = {};
    renderMain(state, { ...opts, layout: base });
    strip = sizes.find((s) => {
      const tried: PaneLayout = {};
      under(s, { ...opts, layout: tried });
      return !!tried.card && !tried.card.cut && (!base.card || tried.card.level <= base.card.level);
    });
  }
  if (!strip) return renderMain(state, opts);
  const main = under(strip, opts);
  if (!main.length) return main;
  // Pinned to the bottom: a main view shorter than its rows leaves them blank above the strip.
  return [...main, ...Array.from({ length: Math.max(0, h - strip.length - main.length) }, () => ""), ...strip];
}

/**
 * The strip's lines: `full`, Behaviour, the newest STRIP_RECENT entries of
 * Recent and the Fleet; else Behaviour and the newest Recent entry. Behaviour
 * is left out with no epic in flight or no machine. Each line starts with its
 * section's name (its number key's digit before it while the number keys jump
 * to sections), one line each, cut to the width.
 */
function stripLines(state: PaneState, opts: RenderOptions, paint: Paint, full: boolean): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const names: [PaneSection, string][] = [
    ["behave", BEHAVE_TITLE],
    ["recent", "Recent"],
    ["working", "Fleet"],
  ];
  const label = (s: PaneSection) => `${numberMark(sectionNum(opts, s), paint)}${paint("bold", names.find(([n]) => n === s)![1])}`;
  const col = Math.max(...names.map(([s]) => visibleWidth(label(s))));
  const lead = (s: PaneSection | undefined) => `  ${s ? pad(label(s), col) : " ".repeat(col)}  `;
  const room = Math.max(1, width - visibleWidth(lead(undefined)));
  const out: string[] = [];
  const machine = stripBehaviour(state, opts, paint, room);
  if (machine) out.push(fit(`${lead("behave")}${machine}`, width));
  // Recent's rows as Recent draws them, without the focus, its heading and the row mark's two columns.
  const { section: _focus, ...unfocused } = opts;
  const recent = recentSection(state, { ...unfocused, width: room + 2, inset: 0 }, paint, full ? STRIP_RECENT : 1, true).slice(1);
  recent.forEach((l, i) => out.push(fit(`${lead(i ? undefined : "recent")}${dropColumns(l, 2)}`, width)));
  if (full) out.push(fit(`${lead("working")}${stripFleet(state, paint)}`, width));
  return out;
}

/** The machine of the epic in flight in `width` columns: its name, then its states on one line (chartdraw `shortLine`). Undefined: nothing in flight, or no machine. */
function stripBehaviour(state: PaneState, opts: RenderOptions, paint: Paint, width: number): string | undefined {
  const flight = epicInFlight(state);
  if (!flight?.charted) return undefined;
  const picked = machineInFlight(flight.epic, opts.behave?.read?.appChart, opts.color);
  if (!picked) return undefined;
  const m = picked.machine;
  // The name keeps at most a third of the line; the states have the rest.
  const nameW = Math.min(visibleWidth(m.label), Math.max(8, Math.floor(width / 3)));
  const states = m.line({ width: Math.max(1, width - nameW - 2) });
  return `${fit(m.label, nameW)}  ${states}`;
}

/** The Fleet in one line: the count working (and stalled), the refs held past the slow mark, the refs the server stopped for going quiet. */
function stripFleet(state: PaneState, paint: Paint): string {
  const rows = state.working;
  const stalled = rows.filter((r) => r.stalled).length;
  const slow = rows.filter((r) => r.slow).map((r) => clean(workingRef(r)));
  const stopped = recentStops(state).map((s) => clean(s.ticketId ?? s.taskId.slice(0, 8)));
  return [
    `${rows.length - stalled} working`,
    stalled ? paint("yellow", `${stalled} stalled`) : "",
    slow.length ? `${paint("yellow", "slow")} ${slow.join(" ")}` : "",
    stopped.length ? `${paint("failed", "stopped")} ${stopped.join(" ")}` : "",
  ]
    .filter(Boolean)
    .join(paint("dim", " · "));
}

/** From this many columns the live screen is laid out in two columns (twoColumns). */
export const TWO_COLUMN_MIN = 120;

/** Recent's rows across the bottom of the two-column screen, at most, without the focus. */
const RECENT_WIDE_ROWS = 4;

/** Rows past what its summary takes before the Board without the focus lists its tickets on the two-column screen. */
const BOARD_LIST_MORE = 4;

/**
 * The live screen from TWO_COLUMN_MIN columns: Waiting on you with the Board
 * under it on the left, the Fleet on the right at the full height of the two,
 * and Recent and Your rules across the bottom. The columns split the width in
 * half and each section is drawn for its own column's width.
 *
 * The budget is the single column's: the decision card first (Your rules goes
 * to its heading, then Recent loses rows, then the card leaves blocks out),
 * and the Board gives way to its heading before Recent does. A section that
 * takes the screen in one column (the Board, a ticket in full, the Fleet)
 * takes its own column here, at the full height, and Recent and Your rules
 * shrink to their heading lines. Your rules focused and an open plan are not
 * drawn here: they take the whole screen as in one column (a plan's FLOW
 * diagram needs the width). Undefined when not even the
 * tightest decision card fits its column: the screen is then one column, where
 * the card has the whole width.
 *
 * Behaviour (`at.behave`, drawn for the whole width) is a band between the
 * columns and Recent: the machine whole, or cut at the bottom, or its heading
 * line there. It takes rows only beside the card at its fullest and the Fleet
 * at its own size, and the focused Board keeps its heading and
 * BOARD_BESIDE_MACHINE rows of list beside it.
 */
function twoColumns(state: PaneState, opts: RenderOptions, paint: Paint, at: { pre: Piece[]; o: RenderOptions; h: number; behave?: BehaveSection }): string[] | undefined {
  const { pre, o, h } = at;
  const width = Math.floor(opts.width);
  const gap = 1;
  const leftW = Math.floor((width - gap) / 2);
  const rightW = width - gap - leftW;
  const lo: RenderOptions = { ...opts, width: leftW - BOX_INSET, inset: BOX_INSET };
  const ro: RenderOptions = { ...opts, width: rightW - BOX_INSET, inset: BOX_INSET };
  const cost = (pieces: Piece[]) => piecesCost(pieces, true);
  const focus = opts.section ?? "waiting";
  // A section that takes its column: the bottom shrinks to its heading lines.
  const takes = focus === "board" || focus === "working";

  const waitingHead = asHead(fit(heading("Waiting", waitingParts(state).join(" · "), false, paint, sectionNum(lo, "waiting")), lo.width));
  const summary = boardSummary(state, lo, paint);
  const recentHead = asHead(recentHeading(state, o, paint));
  const rulesHead = asHead(rulesHeading(state, false, paint, o.width, "", sectionNum(o, "rules")));
  const recentBox = (rows: number) => asSection(recentSection(state, o, paint, rows), focus === "recent");
  // The lines one Recent row takes (one at this width), when there is one.
  const need = state.fires.length ? 1 : 0;
  // With the strip under the screen (a ticket open in full on the Board), Recent is not drawn here: the strip has it.
  const bottoms: Piece[][] = takes
    ? [opts.strip ? [rulesHead] : [recentHead, rulesHead]]
    : [
        [...recentBox(RECENT_WIDE_ROWS), ...asSection(rulesSection(state, o, paint))],
        [...recentBox(RECENT_WIDE_ROWS), rulesHead],
        ...(need ? [[...recentBox(need), rulesHead]] : []),
        focus === "recent" ? [...recentBox(1), rulesHead] : [recentHead, rulesHead],
      ];

  /** The left column in `rows`: what is focused there, else Waiting on you and the Board under it, the Board reaching down. */
  const leftPieces = (rows: number, waiting: string[]): Piece[] | undefined => {
    if (focus === "board") {
      const room = rows - 1 - 1;
      return [waitingHead, ...asSection(boardSection(state, lo, paint, room), true, room + 1)];
    }
    const w = cost(asSection(waiting));
    const focused = focus === "waiting";
    if (!summary.length) return w <= rows ? asSection(waiting, focused, rows) : undefined;
    // Room to spare under Waiting on you: the Board's list itself, every epic's bar and its tickets' chips; else its summary.
    const listed = rows - w;
    if (listed >= cost(asSection(summary)) + BOARD_LIST_MORE) return [...asSection(waiting, focused), ...asSection(boardSection(state, lo, paint, listed - 1, false), false, listed)];
    if (w + cost(asSection(summary)) <= rows) return [...asSection(waiting, focused), ...asSection(summary, false, rows - w)];
    if (w + 1 <= rows) return [...asSection(waiting, focused, rows - 1), asHead(summary[0])];
    return undefined;
  };

  const draw = (bottom: Piece[], left: Piece[], rows: number): string[] => {
    // Its own column: the cards grow into its height, stacked ones sharing it.
    const f = fleetSection(state, ro, paint, rows, true, true);
    const over = overFleet(state, opts, paint);
    if (f.animating && opts.layout && !over) opts.layout.fleetTick = true;
    const right =
      over
        ? asSection(over(ro, rows), true, rows)
        : f.cards
          ? asSection(f.lines, focus === "working", rows, f.footer)
          : asSection(f.lines, focus === "working", rows);
    const column = (pieces: Piece[], w: number) => cut(layPieces(pieces, { width: w, paint }), rows, w, paint);
    const band = joinColumns(
      [
        { lines: column(left, leftW), width: leftW },
        { lines: column(right, rightW), width: rightW },
      ],
      gap
    );
    return cut([...layPieces(pre, { width, paint }), ...band, ...layPieces(bottom, { width, paint })], h, width, paint);
  };

  // The card first: at each of its levels, the bottom gives way before the card leaves a block out.
  const topOf = (bottom: Piece[]) => h - cost(pre) - cost(bottom);
  /** The first card level and bottom that fit, with `above` drawn across the width over each bottom. */
  const fitted = (above: Piece[]) => {
    for (let level = 0; level < CARD_LEVELS; level++) {
      const waiting = waitingSection(state, lo, paint, level);
      for (const [i, under] of bottoms.entries()) {
        const bottom = [...above, ...under];
        const rows = topOf(bottom);
        const left = rows >= 2 ? leftPieces(rows, waiting) : undefined;
        if (left) return { level, i, bottom, left, rows };
      }
    }
    return undefined;
  };
  const plain = fitted([]);
  const behave = at.behave;
  if (behave) {
    // Behaviour is a band across the width, under the columns: a diagram needs the columns a half would not give it.
    // Drawn only beside the card at its fullest, with the Fleet at least at its own size and, when the Board has
    // the focus, the Board keeping its heading and BOARD_BESIDE_MACHINE rows of list (its whole list when that is
    // shorter) and no ticket open in full. Your rules and Recent's spare rows give way for it as they do for the
    // card; the one row Recent needs does not. Whole when it fits; else cut at the bottom (behaveCut), with the
    // columns at the fewest rows those terms allow.
    // With the Board focused its frame takes the focus colour too: the machine is the selected plan's.
    const bandOf = (lines: string[]) => asSection(lines, focus === "board" && !behave.bare);
    const waiting = waitingSection(state, lo, paint, 0);
    const fleetRows = cost(asSection(fleetSection(state, ro, paint).lines));
    const unders = takes || !need ? bottoms : bottoms.slice(0, -1);
    // The fewest rows the columns take beside a machine cut, the Fleet's own size at the least. The Board focused:
    // Waiting on you's heading, the Board's rows and its box's bottom. Else the card with the Board's summary under
    // it while that is no more than its heading and BOARD_BESIDE_MACHINE rows, then the card with the Board's heading.
    const card = cost(asSection(waiting));
    const columns = (
      focus === "board"
        ? [2 + Math.min(boardSection(state, lo, paint).length, 1 + BOARD_BESIDE_MACHINE)]
        : [...(summary.length > 1 && summary.length <= 1 + BOARD_BESIDE_MACHINE ? [card + cost(asSection(summary))] : []), card + (summary.length ? 1 : 0)]
    ).map((rows) => Math.max(2, fleetRows, rows));
    if (focus !== "board" || !opts.board?.open) {
      for (const under of unders) {
        const bottom = [...bandOf(behave.lines), ...under];
        const rows = topOf(bottom);
        const left = rows >= columns[columns.length - 1] ? leftPieces(rows, waiting) : undefined;
        if (left) return draw(bottom, left, rows);
      }
      // Too tall for that: the lines of it that fit over the leanest bottom, the frame's bottom row counted.
      const under = unders[unders.length - 1];
      for (const rows of columns) {
        const machine = behaveCut(behave, topOf(under) - rows - 1, o, paint);
        const bottom = machine ? [...bandOf(machine), ...under] : undefined;
        const left = bottom ? leftPieces(topOf(bottom), waiting) : undefined;
        if (bottom && left) return draw(bottom, left, topOf(bottom));
      }
    }
    // Else its heading line across the width, when that line changes nothing above it: the same card, the same bottom.
    // Not with the strip under the screen, which has the machine in its place.
    const headed = opts.strip ? undefined : fitted([asHead(behave.head)]);
    if (headed && plain && headed.level === plain.level && headed.i === plain.i) return draw(headed.bottom, headed.left, headed.rows);
  }
  if (plain) return draw(plain.bottom, plain.left, plain.rows);
  // Not even the tightest card fits beside the Fleet: the single column, where the card has the whole width.
  return undefined;
}

/**
 * At most `height` lines; the last one says how many were cut. Framed, when
 * the cut falls inside a box, that line is the box's bottom border with the
 * count set into it, so the frame is still closed.
 */
function cut(lines: string[], height: number | undefined, width: number, paint: Paint): string[] {
  if (height === undefined) return lines;
  const h = Math.floor(height);
  if (h <= 0) return [];
  if (lines.length <= h) return lines;
  const kept = lines.slice(0, h - 1);
  const more = `… ${lines.length - kept.length} more lines`;
  const plain = kept.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
  let top = plain.length - 1;
  while (top >= 0 && !plain[top].startsWith(FRAME_CHARS.tl)) top--;
  if (top >= 0 && !plain.slice(top + 1).some((l) => l.startsWith(FRAME_CHARS.bl)) && plain[kept.length - 1]?.startsWith(FRAME_CHARS.v)) {
    // A focused box's top border is in the accent: the cut-off bottom keeps it.
    const focused = kept[top].startsWith(paint("accent", `${FRAME_CHARS.tl}${FRAME_CHARS.h}`));
    return [...kept, box([], { width, footer: paint("dim", more), focused, paint }).at(-1)!];
  }
  return [...kept, fit(paint("dim", more), width)];
}

/**
 * One short line for a status bar: "2 waiting · 3 working · 1 stalled".
 * Zero parts are left out; "" when there is nothing to report. `working`
 * counts the claims still reporting, `stalled` the rest.
 */
export function renderLine(state: PaneState): string {
  const waiting = waitingCount(state);
  const stalled = state.working.filter((r) => r.stalled).length;
  const working = state.working.length - stalled;
  return [
    state.offline ? "board offline" : "",
    waiting ? `${waiting} waiting` : "",
    working ? `${working} working` : "",
    stalled ? `${stalled} stalled` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
