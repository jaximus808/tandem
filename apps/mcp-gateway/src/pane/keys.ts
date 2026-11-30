/**
 * The pane's keys: a pure reducer from (ui, key) to the next ui and, when a key
 * asks for something the screen must do (quit, answer, undo), an intent. There
 * is no reload key: the screen changes by itself (pane/live.ts).
 *
 * Nothing here touches the terminal. The live screen (index.ts) feeds it the
 * keys `node:readline` reports and handles the intents.
 *
 * Bindings are tables, one per `mode`, so a new mode is a new table and a new
 * key is a new row. ANY_MODE is checked first: Ctrl-C quits whatever mode the
 * pane is in. A mode may also have a FALLBACK, for the keys its table does not
 * name: the prompt types them.
 *
 * Answering is one key on a question card: `y` allows and `n` denies every line
 * on the card (or the one line a number key picked), and the screen writes that
 * `answer` intent through pane/answer.ts at once. Enter opens a one-line
 * prompt instead, for an answer in the owner's own words: its first words pick
 * the verdict (ALLOW_WORDS, DENY_WORDS), and when they name none the pane asks
 * once, y or n (`confirm` mode). Either way the typed text is the rule's
 * sentence. `u` asks the screen to undo the last answer it wrote. Left and
 * right flip between cards; j and k still move over the rows of the focused
 * section, and `i` shows the selected one in full.
 *
 * "Your rules" is the fourth section: tab reaches it, j and k select a rule
 * (the active rules, then on into the retired ones: one selection over both
 * lists), and the selected rule is shown in full under the list. `/` filters
 * the list as the owner types (the prompt, purpose `filter`); Esc clears it.
 * `x` asks to retire the selected active rule, or to bring back the selected
 * retired one (`rule` mode): `y` sends the `rule` intent, which the screen
 * carries out through pane/rules.ts behind the terminal check; any other key
 * cancels. `u` still only undoes this run's last answer.
 *
 * Approving is `A` (capital: a stray lowercase key cannot hit it) on a proposed
 * epic or ticket row of the waiting section. It asks first (`approve` mode):
 * `y` sends the `approve` intent, which the screen carries out through
 * pane/approve.ts; any other key cancels. Lowercase `a` is unbound.
 *
 * "Board" is the second section: every epic and its tickets. j and k move over
 * epic headings and ticket rows as one list, the selection held by the row's
 * key (`boardKey`) so it stays on the same epic or ticket when the board
 * changes. `i` on a ticket opens it in full in place of the list (the
 * `ticket` intent asks the screen to read it); j and k then scroll it, and Esc
 * (or `i`) returns to the list on the same row. `i` on an epic heading folds or
 * unfolds it (`epicAction`). `/` filters the tickets as the owner types, the
 * same prompt as the rules filter; Esc closes an open ticket first, then clears
 * the filter. The answer keys do nothing there: the card is not on screen.
 *
 * A plan is a proposed epic read whole (`plan`). `i` on a proposed epic's
 * heading on the Board, or on its row under "Waiting on you", opens it in that
 * section (the `plan` intent asks the screen to read its tickets). j and k move
 * over its tickets, `i` opens the selected one in full and Esc comes back to
 * it on the same ticket, and Esc closes the plan, back on the same row. `A`
 * asks to approve the epic, as on its row. The answer keys do nothing while a
 * plan is open: the card is not on screen.
 *
 * Rejecting is `X` (capital, like `A`) on a proposed epic or ticket: its row
 * under "Waiting on you", its heading or row on the Board (or the ticket open
 * there in full), and in a plan the epic, or the plan's ticket open in full.
 * It opens the prompt for the reason first (purpose `reason`); an empty reason
 * submits nothing and the prompt stays open. Enter then asks (`reject` mode),
 * stating what will be rejected, the reason and what rejecting does: `y`
 * sends the `reject` intent, which the screen carries out through
 * pane/reject.ts; any other key cancels. In "Your rules" `X` is `x`.
 */
import type { Answer } from "../decisions-cli.js";
import { answerSentence, verdictOfWords } from "./answer.js";
import type { ApproveTarget } from "./approve.js";
import { REJECT_REASON_MAX, type RejectTarget } from "./reject.js";
import {
  approvalRows,
  boardModel,
  type BoardEpic,
  boardRowKey,
  boardRows,
  defaultBoardKey,
  EMPTY_BOARD,
  PANE_SECTIONS,
  questionCards,
  recentRows,
  waitingRows,
  type ApprovalRow,
  type BoardModel,
  type BoardRow,
  type BoardView,
  type PaneSection,
} from "./render.js";
import { filterRules, ruleList, ruleTarget, type RuleRow, type RuleTarget } from "./rules.js";
import type { PaneState, PaneTicketRow } from "./state.js";

/**
 * What the keys are doing: browsing the board, typing one line of text
 * (`prompt`), asking whether the typed answer allows or refuses (`confirm`),
 * asking whether to approve the selected epic or ticket (`approve`), asking
 * whether to reject it with the reason just typed (`reject`), or asking
 * whether to retire or bring back the selected rule (`rule`).
 */
export type PaneMode = "browse" | "prompt" | "confirm" | "approve" | "reject" | "rule";

/**
 * What a submitted prompt becomes. A new use of the prompt is a new kind here and a case in `submitPrompt`.
 * `say`: the owner's answer in his own words, for the questions in `ids`.
 * `filter`: the text the focused section ("Your rules" or "Board") is filtered by; it filters as it is typed.
 * `reason`: why the owner rejects `target`; Enter asks before anything is sent.
 */
export type PromptPurpose = { kind: "use"; ids: string[] } | { kind: "say"; ids: string[] } | { kind: "filter" } | { kind: "reason"; target: RejectTarget };

/** A one-line text prompt: printable keys type, backspace deletes, enter submits, escape cancels. */
export type PanePrompt = { label: string; text: string; purpose: PromptPurpose };

/** The longest text the prompt takes; a reason to reject may be longer (REJECT_REASON_MAX). */
export const PROMPT_MAX = 200;
const promptMax = (p: PromptPurpose) => (p.kind === "reason" ? REJECT_REASON_MAX : PROMPT_MAX);

/** Rows the selection can move over, per section. */
export type PaneRows = Record<PaneSection, number>;

/** One question card as the keys see it: the ticket, and its open questions' ids in card order. */
export type UiCard = { taskId: string; ids: string[] };

/** A proposed epic's plan, open in the section it was opened from. */
export type PanePlan = {
  epicId: string;
  /** Where `i` opened it: it shows there, and the keys act on it there. Esc goes back to that section's row. */
  from: "waiting" | "board";
  /** Index of the selected ticket in the plan's list. */
  selected: number;
  /** The plan's ticket opened in full, by id; absent: the plan. Its scroll is `boardScroll`. */
  open?: string;
};

export type PaneUi = {
  mode: PaneMode;
  /** The focused section. */
  section: PaneSection;
  /** Index of the selected row in the focused section. */
  selected: number;
  /** The selected row is shown in full under the board. */
  expanded: boolean;
  /** How many rows each section has, from the newest state (`withRows`). */
  rows: PaneRows;
  /** The question cards, in the order the pane shows them (`withState`). */
  cards: UiCard[];
  /** Index of the card on screen. */
  card: number;
  /** Index of the one line on the card the answer keys act on; absent: every line. */
  picked?: number;
  /** Why the answer keys do nothing in this process; absent when they work. */
  answerBlocked?: string;
  /** The prompt being typed in `prompt` mode, and the text being confirmed in `confirm` mode. */
  prompt?: PanePrompt;
  /** The waiting section's rows below the cards, from the newest state (`withState`). */
  approvals: ApprovalRow[];
  /** What `approve` mode asks to approve. */
  approving?: ApproveTarget;
  /** What `reject` mode asks to reject, and the reason typed for it. */
  rejecting?: { target: RejectTarget; reason: string };
  /** Every row of "Your rules", active then retired, from the newest state (`withState`); the filter picks from these. */
  ruleRows: RuleRow[];
  /** The filter "Your rules" is narrowed by, once Enter kept it; absent: none. */
  ruleFilter?: string;
  /** What `rule` mode asks to do. */
  ruleChange?: RuleTarget;
  /** The Board's epics and tickets, from the newest state (`withState`). */
  board: BoardModel;
  /** The Board's selected row, by `boardRowKey`; while Board has the focus, `selected` is its index. */
  boardKey?: string;
  /** The filter the Board is narrowed by, once Enter kept it; absent: none. */
  boardFilter?: string;
  /** Epics folded (true) or unfolded (false) by hand with `i`, by epic id. */
  boardFolds: Record<string, boolean>;
  /** The ticket opened in full on the Board, by id; absent: the list. */
  boardOpen?: string;
  /** How many lines the open ticket (on the Board, or from a plan) is scrolled (the screen keeps it within the view). */
  boardScroll: number;
  /** A proposed epic's plan; absent: none open. */
  plan?: PanePlan;
};

/** Something the screen must do, beyond drawing the new ui. */
export type PaneIntent =
  | { type: "quit" }
  /** Write this answer for every question in `ids`. */
  | { type: "answer"; ids: string[]; answer: Answer }
  /** Retire the rules the last answer of this run wrote. */
  | { type: "undo" }
  /** Approve this proposed epic or ticket (the owner pressed A, then y). */
  | { type: "approve"; target: ApproveTarget }
  /** Reject this proposed epic or ticket with this reason (the owner pressed X, typed it, Enter, then y). */
  | { type: "reject"; target: RejectTarget; reason: string }
  /** Retire this rule, or bring it back (the owner pressed x, then y). */
  | { type: "rule"; target: RuleTarget }
  /** Read this ticket in full: it was just opened on the Board, or from a plan. */
  | { type: "ticket"; id: string }
  /** Read this epic and its tickets whole: its plan was just opened. */
  | { type: "plan"; epicId: string };

/** A key as `node:readline`'s keypress event reports it. */
export type PaneKey = { name?: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };

export type KeyResult = { ui: PaneUi; intent?: PaneIntent };

type Binding = (ui: PaneUi, key: PaneKey) => KeyResult;

/** The ui a pane starts with. `answerBlocked` is the terminal check's reason, when it refuses. */
export function initialUi(opts: { answerBlocked?: string } = {}): PaneUi {
  return {
    mode: "browse",
    section: "waiting",
    selected: 0,
    expanded: false,
    rows: { waiting: 0, board: 0, working: 0, recent: 0, rules: 0 },
    cards: [],
    card: 0,
    approvals: [],
    ruleRows: [],
    board: EMPTY_BOARD,
    boardFolds: {},
    boardScroll: 0,
    ...(opts.answerBlocked ? { answerBlocked: opts.answerBlocked } : {}),
  };
}

/** The rows each section of `state` has, as the renderer indexes them. */
export function rowsOf(state: PaneState): PaneRows {
  return {
    waiting: waitingRows(state),
    // Unfiltered, with nothing selected or folded by hand: the list as it first shows.
    board: boardRows(boardModel(state)).length,
    working: state.working.length,
    // One row per landing, as Recent groups the fires.
    recent: recentRows(state.fires).length,
    // The active rules, then the retired ones, as the section lists them (unfiltered).
    rules: ruleList(state.rules).length,
  };
}

/** The filter prompt is open on `section`. */
const filtering = (ui: PaneUi, section: PaneSection) => ui.mode === "prompt" && ui.prompt?.purpose.kind === "filter" && ui.section === section;

/** The filter on "Your rules" right now: the prompt's text while it is being typed, else the one kept. */
export function ruleFilterOf(ui: PaneUi): string {
  return filtering(ui, "rules") ? ui.prompt!.text : (ui.ruleFilter ?? "");
}

/** The filter on the Board right now: the prompt's text while it is being typed, else the one kept. */
export function boardFilterOf(ui: PaneUi): string {
  return filtering(ui, "board") ? ui.prompt!.text : (ui.boardFilter ?? "");
}

/** How the Board is looked at right now: what `boardRows` and the renderer take. */
export function boardViewOf(ui: PaneUi): BoardView {
  const filter = boardFilterOf(ui);
  return { ...(filter ? { filter } : {}), folds: ui.boardFolds, ...(ui.boardKey ? { selected: ui.boardKey } : {}) };
}

/** The Board's rows as they show now: what `selected` indexes there. */
export function shownBoardRows(ui: PaneUi): BoardRow[] {
  return boardRows(ui.board, boardViewOf(ui));
}

/** The Board's selected row; none in another section. */
export function selectedBoardRow(ui: PaneUi): BoardRow | undefined {
  if (ui.section !== "board" || !ui.boardKey) return undefined;
  return shownBoardRows(ui).find((r) => boardRowKey(r) === ui.boardKey);
}

/**
 * What the selected Board row is, as an action on it needs it: an epic or a
 * ticket, its id, its state, its ref and title. With a ticket open: that
 * ticket. None outside the Board.
 */
export type BoardTarget = { kind: "epic" | "ticket"; id: string; state: string; ref?: string; title: string };

export function boardTarget(ui: PaneUi): BoardTarget | undefined {
  if (ui.section !== "board") return undefined;
  if (planOpen(ui)) return planTarget(ui);
  if (ui.boardOpen) {
    const t = [...ui.board.epics.flatMap((e) => e.tickets), ...ui.board.loose].find((x) => x.id === ui.boardOpen);
    return t ? { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title } : undefined;
  }
  const row = selectedBoardRow(ui);
  if (!row) return undefined;
  if (row.kind === "epic") return { kind: "epic", id: row.id, state: row.epic.state, title: row.epic.title };
  const t = row.ticket;
  return { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title };
}

// ── the plan ──

/** The plan, when it is open in the focused section; none when another section has the focus. */
export function planOpen(ui: PaneUi): PanePlan | undefined {
  return ui.plan && ui.plan.from === ui.section ? ui.plan : undefined;
}

/** The epic the open plan is of, as the Board has it. */
export function planEpic(ui: PaneUi): BoardEpic | undefined {
  return ui.plan ? ui.board.epics.find((e) => e.id === ui.plan!.epicId) : undefined;
}

/** The plan's tickets, in the order it lists them. */
export function planTickets(ui: PaneUi): PaneTicketRow[] {
  return planEpic(ui)?.tickets ?? [];
}

/** The plan's selected ticket. */
export function planSelectedTicket(ui: PaneUi): PaneTicketRow | undefined {
  const p = planOpen(ui);
  if (!p) return undefined;
  const list = planTickets(ui);
  return list[Math.max(0, Math.min(list.length - 1, p.selected))];
}

/** What an action on the open plan acts on: the ticket open in full, else the epic. None with no plan open here. */
export function planTarget(ui: PaneUi): BoardTarget | undefined {
  const p = planOpen(ui);
  if (!p) return undefined;
  if (p.open) {
    const t = planTickets(ui).find((x) => x.id === p.open);
    return t ? { kind: "ticket", id: t.id, state: t.state, ...(t.ticketId ? { ref: t.ticketId } : {}), title: t.title } : undefined;
  }
  const e = planEpic(ui);
  return e ? { kind: "epic", id: e.id, state: e.state, title: e.title } : undefined;
}

/** The ticket shown in full, wherever: from a plan, else on the Board. At most one is open at a time. */
export function openTicketId(ui: PaneUi): string | undefined {
  return ui.plan?.open ?? ui.boardOpen;
}

/** Open the plan of `epicId` in `from`, its first ticket selected, and ask the screen to read it. */
function openPlan(ui: PaneUi, epicId: string, from: PanePlan["from"]): KeyResult {
  // One ticket open at a time: a ticket open on the Board closes.
  return {
    ui: { ...ui, plan: { epicId, from, selected: 0 }, boardOpen: undefined, boardScroll: 0, expanded: false, picked: undefined },
    intent: { type: "plan", epicId },
  };
}

const withPlan = (ui: PaneUi, plan: PanePlan | undefined): PaneUi => ({ ...ui, plan });

/** `i` in a plan: open the selected ticket in full (and ask the screen to read it); again, back to the plan. */
function planInfo(ui: PaneUi, p: PanePlan): KeyResult {
  if (p.open) return { ui: { ...withPlan(ui, { ...p, open: undefined }), boardScroll: 0 } };
  const t = planSelectedTicket(ui);
  if (!t) return { ui };
  return { ui: { ...withPlan(ui, { ...p, open: t.id }), boardOpen: undefined, boardScroll: 0 }, intent: { type: "ticket", id: t.id } };
}

/**
 * The ui with the Board's selection made whole: `boardKey` names a row that is
 * on screen, and while Board has the focus `selected` is its index. A key that
 * is gone (the ticket left, or the filter hides it) moves to the row now at
 * `near` (the old index), else to where the Board starts.
 */
function syncBoard(ui: PaneUi, near?: number): PaneUi {
  const view = boardViewOf(ui);
  let rows = boardRows(ui.board, view);
  let key = ui.boardKey;
  let i = key ? rows.findIndex((r) => boardRowKey(r) === key) : -1;
  if (i < 0) {
    key = rows.length ? (near !== undefined && key ? boardRowKey(rows[Math.max(0, Math.min(rows.length - 1, near))]) : defaultBoardKey(ui.board, view)) : undefined;
    rows = boardRows(ui.board, { ...view, selected: key });
    i = key ? rows.findIndex((r) => boardRowKey(r) === key) : -1;
  }
  const next = { ...ui, boardKey: key };
  return ui.section === "board" ? { ...next, selected: Math.max(0, i) } : next;
}

/** The rows of "Your rules" the filter leaves, in the order the section shows them: what `selected` indexes there. */
export function shownRuleRows(ui: PaneUi): RuleRow[] {
  return filterRules(ui.ruleRows, ruleFilterOf(ui));
}

/** The rule row selected in "Your rules"; none in another section. */
export function selectedRuleRow(ui: PaneUi): RuleRow | undefined {
  return ui.section === "rules" ? shownRuleRows(ui)[ui.selected] : undefined;
}

/** Rows the selection moves over in the focused section; in "Your rules", those the filter leaves. */
const rowCount = (ui: PaneUi): number =>
  ui.section === "board" ? shownBoardRows(ui).length : ui.section === "rules" && ruleFilterOf(ui).trim() ? shownRuleRows(ui).length : (ui.rows[ui.section] ?? 0);

const clampSelected = (ui: PaneUi): PaneUi => {
  const last = Math.max(0, rowCount(ui) - 1);
  const selected = Math.max(0, Math.min(last, ui.selected));
  return selected === ui.selected ? ui : { ...ui, selected };
};

/** The ui with new row counts (after a new state), the selection kept in bounds. */
export function withRows(ui: PaneUi, rows: PaneRows): PaneUi {
  return clampSelected({ ...ui, rows });
}

/**
 * The ui with new cards. The card on screen stays on screen while its ticket
 * still has open questions; when it has none left (it was just answered), the
 * card after it takes its place. A picked line stays picked only while the
 * card still holds the same lines.
 */
export function withCards(ui: PaneUi, cards: UiCard[]): PaneUi {
  const was = ui.cards[ui.card];
  const same = was ? cards.findIndex((c) => c.taskId === was.taskId) : -1;
  const card = same >= 0 ? same : Math.max(0, Math.min(ui.card, cards.length - 1));
  const keepPick = same >= 0 && ui.picked !== undefined && cards[same].ids.join("\n") === was.ids.join("\n");
  return { ...ui, cards, card, picked: keepPick ? ui.picked : undefined };
}

/**
 * `next` (a ui whose rule rows or filter changed) with the selection in "Your
 * rules" kept on the rule `ui` had selected: the same rule in the same list,
 * else the same id in the other list (it was just retired or brought back),
 * else the same place, kept in bounds.
 */
function keepRule(ui: PaneUi, next: PaneUi): PaneUi {
  const was = selectedRuleRow(ui);
  if (!was || next.section !== "rules") return next;
  const rows = shownRuleRows(next);
  let i = rows.findIndex((r) => r.id === was.id && r.kind === was.kind);
  if (i < 0) i = rows.findIndex((r) => r.id === was.id);
  return i >= 0 ? { ...next, selected: i } : next;
}

/**
 * The ui after a new state: the row counts, the question cards, the approval
 * rows, the rule rows and the Board from `state`. The Board's selection stays
 * on the same epic or ticket, else moves to the nearest row; an open ticket
 * stays open, scrolled where it was.
 */
export function withState(ui: PaneUi, state: PaneState): PaneUi {
  const cards = questionCards(state.waitingOnYou.questions).map((c) => ({ taskId: c.taskId, ids: c.questions.map((q) => q.id) }));
  const next = keepRule(ui, { ...withCards(ui, cards), approvals: approvalRows(state), ruleRows: ruleList(state.rules), board: boardModel(state) });
  return syncBoard(withRows(next, rowsOf(state)), ui.section === "board" ? ui.selected : undefined);
}

/**
 * The key's name in the tables: "j", "down", "tab", "shift-tab", "return",
 * "ctrl-c". A printable key with no name (punctuation) is its own sequence.
 */
export function keyName(key: PaneKey): string {
  const base = key.name ?? key.sequence ?? "";
  const mods = `${key.ctrl ? "ctrl-" : ""}${key.meta ? "meta-" : ""}`;
  // Shift only matters where it changes the key: shift-tab. "J" is just "j".
  return `${mods}${key.shift && base === "tab" ? "shift-" : ""}${base}`;
}

/** j/k: the next or previous row; on the Board, by row key; with a ticket open, a line of its view; in a plan, its tickets. */
const move = (by: number): Binding => (ui) => {
  const p = planOpen(ui);
  if (p?.open) return { ui: { ...ui, boardScroll: Math.max(0, ui.boardScroll + by) } };
  if (p) return { ui: withPlan(ui, { ...p, selected: Math.max(0, Math.min(planTickets(ui).length - 1, p.selected + by)) }) };
  if (ui.section !== "board") return { ui: clampSelected({ ...ui, selected: ui.selected + by }) };
  if (ui.boardOpen) return { ui: { ...ui, boardScroll: Math.max(0, ui.boardScroll + by) } };
  const rows = shownBoardRows(ui);
  const i = rows.findIndex((r) => boardRowKey(r) === ui.boardKey);
  const to = rows[Math.max(0, Math.min(rows.length - 1, (i < 0 ? 0 : i) + by))];
  return to ? { ui: syncBoard({ ...ui, boardKey: boardRowKey(to) }) } : { ui };
};

/** Tab and shift-tab. The Board keeps its selected row (and an open ticket) between visits. */
const switchSection = (by: number): Binding => (ui) => {
  const i = PANE_SECTIONS.indexOf(ui.section);
  const section = PANE_SECTIONS[(i + by + PANE_SECTIONS.length) % PANE_SECTIONS.length];
  const next = { ...ui, section, selected: 0 };
  return { ui: section === "board" ? syncBoard(next) : next };
};

const quit: Binding = (ui) => ({ ui, intent: { type: "quit" } });

/**
 * `i` on an epic heading: what it does lives here, in one place. For now it
 * folds an open epic and unfolds a folded one, the selection staying on it.
 */
export function epicAction(ui: PaneUi, row: Extract<BoardRow, { kind: "epic" }>): KeyResult {
  // A proposed epic is a plan to review: `i` opens it whole.
  if (row.epic.state === "proposed") return openPlan(ui, row.id, "board");
  return { ui: syncBoard({ ...ui, boardFolds: { ...ui.boardFolds, [row.id]: !row.folded } }) };
}

/** Close the open ticket: back to the list, on the same row. */
const closeTicket = (ui: PaneUi): PaneUi => ({ ...ui, boardOpen: undefined, boardScroll: 0 });

/** `i` on the Board: open the selected ticket in full (and ask the screen to read it), or act on the epic heading. Again: back to the list. */
const boardInfo: Binding = (ui) => {
  if (ui.boardOpen) return { ui: closeTicket(ui) };
  const row = selectedBoardRow(ui);
  if (!row) return { ui };
  if (row.kind === "epic") return epicAction(ui, row);
  // One ticket open at a time: one open from a plan closes.
  return { ui: { ...ui, boardOpen: row.id, boardScroll: 0, ...(ui.plan?.open ? { plan: { ...ui.plan, open: undefined } } : {}) }, intent: { type: "ticket", id: row.id } };
};

/**
 * `i`: in an open plan, planInfo; on the Board, boardInfo; on a proposed
 * epic's row under "Waiting on you", its plan; elsewhere, show the selected row
 * in full, or hide it.
 */
const toggleExpanded: Binding = (ui, key) => {
  const p = planOpen(ui);
  if (p) return planInfo(ui, p);
  if (ui.section === "board") return boardInfo(ui, key);
  const row = ui.section === "waiting" ? ui.approvals[ui.selected] : undefined;
  if (row?.kind === "epic") return openPlan(ui, row.id, "waiting");
  return { ui: { ...ui, expanded: !ui.expanded } };
};
/**
 * Escape: un-pick the picked line and hide the details, whichever are showing.
 * When neither is, in "Your rules": clear the filter, the selection staying on
 * the same rule. So with `i` on and a filter kept, the first Esc closes `i` and
 * the second brings every rule back.
 */
const back: Binding = (ui) => {
  // In a plan: close the ticket open from it, else the plan, back on the row it was opened from.
  const p = planOpen(ui);
  if (p?.open) return { ui: { ...withPlan(ui, { ...p, open: undefined }), boardScroll: 0 } };
  if (p) return { ui: withPlan(ui, undefined) };
  // On the Board: close the open ticket, else clear the filter.
  if (ui.section === "board" && ui.boardOpen) return { ui: closeTicket(ui) };
  if (ui.section === "board" && ui.boardFilter) return { ui: syncBoard({ ...ui, boardFilter: undefined }) };
  if (ui.expanded || ui.picked !== undefined) return { ui: { ...ui, expanded: false, picked: undefined } };
  if (ui.section === "rules" && ui.ruleFilter) return { ui: keepRule(ui, { ...ui, ruleFilter: undefined }) };
  return { ui };
};

// ── the cards ──

/** Show the card `by` away, wrapping at both ends. Only in "Waiting on you": the card's keys belong to it. */
const flip = (by: number): Binding => (ui) => {
  const n = ui.cards.length;
  if (ui.section !== "waiting" || planOpen(ui) || n < 2) return { ui };
  return { ui: { ...ui, card: (ui.card + by + n) % n, picked: undefined } };
};

/** Number key `n`: the answer keys act on line n alone; again, on the whole card. Only on a card with several lines, in "Waiting on you". */
const pick = (n: number): Binding => (ui) => {
  if (ui.section !== "waiting" || planOpen(ui)) return { ui };
  const card = ui.cards[ui.card];
  if (!card || card.ids.length < 2 || n > card.ids.length) return { ui };
  return { ui: { ...ui, picked: ui.picked === n - 1 ? undefined : n - 1 } };
};

/**
 * The questions the answer keys act on: the picked line, else the whole card.
 * None when answering is off here, or when another section than "Waiting on
 * you" has the focus: in "Your rules" and on the Board no card is on screen, and
 * a `y` there (a second one after a retire) must not allow what is not shown.
 * A plan open in "Waiting on you" hides the card the same way.
 */
export function answerIds(ui: PaneUi): string[] {
  if (ui.answerBlocked || ui.section !== "waiting" || planOpen(ui)) return [];
  const card = ui.cards[ui.card];
  if (!card) return [];
  if (ui.picked !== undefined) return card.ids[ui.picked] ? [card.ids[ui.picked]] : [];
  return [...card.ids];
}

const answerCard = (answer: Answer): Binding => (ui) => {
  const ids = answerIds(ui);
  return ids.length ? { ui: { ...ui, picked: undefined }, intent: { type: "answer", ids, answer } } : { ui };
};

/** Enter on a card: the prompt for an answer in the owner's own words. Nothing when there is nothing to answer. */
const answerInWords: Binding = (ui) => {
  const ids = answerIds(ui);
  if (!ids.length) return { ui };
  return { ui: openPrompt(ui, ids.length === 1 ? "Your answer" : `Your answer, for all ${ids.length}`, { kind: "say", ids }) };
};

const undo: Binding = (ui) => (ui.answerBlocked ? { ui } : { ui, intent: { type: "undo" } });

// ── approving ──

/**
 * What `A` would approve: with a plan open here (not a ticket of it), its epic
 * while it is still proposed; else the selected row in the focused waiting
 * section, when it is an epic or a ticket.
 */
export function approveTarget(ui: PaneUi): ApproveTarget | undefined {
  if (ui.answerBlocked) return undefined;
  const p = planOpen(ui);
  if (p) {
    const e = planEpic(ui);
    if (p.open || !e || e.state !== "proposed") return undefined;
    const title = e.title.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
    return { kind: "epic", id: e.id, title, proposed: e.tickets.filter((t) => t.state === "proposed").length };
  }
  if (ui.section !== "waiting") return undefined;
  const row = ui.approvals[ui.selected];
  return row && row.kind !== "count" ? row : undefined;
}

/** `A`: ask whether to approve the selected row. Nothing when there is none to approve here. */
const askApprove: Binding = (ui) => {
  const target = approveTarget(ui);
  return target ? { ui: { ...ui, mode: "approve", approving: target } } : { ui };
};

const endApprove = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", approving: undefined });

/** `y` in `approve` mode: the approve intent for what was asked about. */
const confirmApprove: Binding = (ui) =>
  ui.approving ? { ui: endApprove(ui), intent: { type: "approve", target: ui.approving } } : { ui: endApprove(ui) };

/** Any other key in `approve` mode: nothing is approved. */
const cancelApprove: Binding = (ui) => ({ ui: endApprove(ui) });

// ── rejecting ──

const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** A Board or plan target as `X` acts on it: an epic with its proposed tickets counted, or a ticket with its ref. */
function asRejectTarget(ui: PaneUi, t: BoardTarget | undefined): RejectTarget | undefined {
  if (!t || t.state !== "proposed") return undefined;
  if (t.kind === "ticket") return { kind: "ticket", id: t.id, ref: oneLine(t.ref ?? "") || t.id.slice(0, 8), title: oneLine(t.title) };
  const e = ui.board.epics.find((x) => x.id === t.id);
  return { kind: "epic", id: t.id, title: oneLine(t.title), proposed: (e?.tickets ?? []).filter((x) => x.state === "proposed").length };
}

/**
 * What `X` would reject, only while it is still proposed: in an open plan, its
 * ticket open in full, else its epic; on the Board, the open ticket or the
 * selected row; under "Waiting on you", the selected epic or ticket row. None
 * when answering is off here, and none in any other section.
 */
export function rejectTarget(ui: PaneUi): RejectTarget | undefined {
  if (ui.answerBlocked) return undefined;
  if (planOpen(ui)) return asRejectTarget(ui, planTarget(ui));
  if (ui.section === "board") return asRejectTarget(ui, boardTarget(ui));
  if (ui.section !== "waiting") return undefined;
  const row = ui.approvals[ui.selected];
  return row && row.kind !== "count" ? row : undefined;
}

/** `X`: the prompt for the reason. In "Your rules", `x` (as before `X` was bound). Nothing where there is none to reject. */
const askReject: Binding = (ui, key) => {
  if (ui.section === "rules") return askRuleChange(ui, key);
  const target = rejectTarget(ui);
  return target ? { ui: openPrompt(ui, "Reason", { kind: "reason", target }) } : { ui };
};

const endReject = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", rejecting: undefined });

/** `y` in `reject` mode: the reject intent for what was asked about, with its reason. */
const confirmReject: Binding = (ui) =>
  ui.rejecting ? { ui: endReject(ui), intent: { type: "reject", target: ui.rejecting.target, reason: ui.rejecting.reason } } : { ui: endReject(ui) };

/** Any other key in `reject` mode: nothing is rejected. */
const cancelReject: Binding = (ui) => ({ ui: endReject(ui) });

// ── your rules ──

/** `x` in "Your rules": ask whether to retire the selected active rule, or bring back the selected retired one. */
const askRuleChange: Binding = (ui) => {
  if (ui.answerBlocked) return { ui };
  const row = selectedRuleRow(ui);
  const target = row ? ruleTarget(row) : undefined;
  return target ? { ui: { ...ui, mode: "rule", ruleChange: target } } : { ui };
};

const endRuleChange = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", ruleChange: undefined });

/** `y` in `rule` mode: the rule intent for what was asked about. */
const confirmRuleChange: Binding = (ui) =>
  ui.ruleChange ? { ui: endRuleChange(ui), intent: { type: "rule", target: ui.ruleChange } } : { ui: endRuleChange(ui) };

/** Any other key in `rule` mode: nothing is written. */
const cancelRuleChange: Binding = (ui) => ({ ui: endRuleChange(ui) });

/** `/` in "Your rules" or on the Board: the prompt for the filter, holding the one kept so far (an open ticket closes). Nothing in another section. */
const openFilter: Binding = (ui) => {
  if ((ui.section !== "rules" && ui.section !== "board") || planOpen(ui)) return { ui };
  const from = ui.section === "board" ? closeTicket(ui) : ui;
  const open = openPrompt(from, "Filter", { kind: "filter" });
  return { ui: { ...open, prompt: { ...open.prompt!, text: (ui.section === "board" ? ui.boardFilter : ui.ruleFilter) ?? "" } } };
};

// ── the prompt ──

const toBrowse = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", prompt: undefined });

/** Open the one-line prompt; what it submits to is `purpose`. */
export function openPrompt(ui: PaneUi, label: string, purpose: PromptPurpose): PaneUi {
  return { ...ui, mode: "prompt", prompt: { label, text: "", purpose } };
}

/** The answer intent for the owner's typed sentence; back to browsing, the pick dropped as `y`/`n` drop it. */
const sayIntent = (ui: PaneUi, ids: string[], verdict: Answer["verdict"], say: string): KeyResult => ({
  ui: { ...toBrowse(ui), picked: undefined },
  intent: { type: "answer", ids, answer: { verdict, say } },
});

/**
 * Where a submitted prompt's text goes. Empty text submits nothing. A `say`
 * answer whose first words give a verdict is answered at once; one whose words
 * give none keeps its text and asks, y or n.
 */
function submitPrompt(ui: PaneUi): KeyResult {
  const p = ui.prompt;
  const text = p?.text.trim() ?? "";
  // Enter keeps the filter typed so far; an empty one is no filter.
  if (p?.purpose.kind === "filter" && ui.section === "board") return { ui: syncBoard({ ...toBrowse(ui), boardFilter: text || undefined }) };
  if (p?.purpose.kind === "filter") return { ui: { ...toBrowse(ui), ruleFilter: text || undefined } };
  if (!p || !text) return { ui };
  switch (p.purpose.kind) {
    case "use":
      return { ui: toBrowse(ui), intent: { type: "answer", ids: p.purpose.ids, answer: { verdict: "deny", use: text } } };
    case "say": {
      const say = answerSentence(p.text);
      const verdict = verdictOfWords(say);
      return verdict ? sayIntent(ui, p.purpose.ids, verdict, say) : { ui: { ...ui, mode: "confirm" } };
    }
    case "reason":
      // Nothing is sent yet: the footer states what will be rejected, the reason and what it does, and waits for y.
      return { ui: { ...toBrowse(ui), mode: "reject", rejecting: { target: p.purpose.target, reason: text } } };
  }
  return { ui };
}

/** `y` or `n` in `confirm` mode: the typed sentence, with the verdict the owner just gave it. */
const confirmAs = (verdict: Answer["verdict"]): Binding => (ui) => {
  const p = ui.prompt;
  if (!p || p.purpose.kind !== "say") return { ui: toBrowse(ui) };
  return sayIntent(ui, p.purpose.ids, verdict, answerSentence(p.text));
};

/** Escape: drop the prompt (and in `confirm`, the typed text with it). Nothing is written. In the filter prompt: no filter. */
const cancel: Binding = (ui) => {
  if (ui.prompt?.purpose.kind !== "filter") return { ui: toBrowse(ui) };
  if (ui.section === "board") return { ui: syncBoard({ ...toBrowse(ui), boardFilter: undefined }) };
  return { ui: keepRule(ui, { ...toBrowse(ui), ruleFilter: undefined }) };
};

/** The ui after the prompt's text changed: in the filter prompt, the selection kept on the same rule (or Board row), else the first. */
const retyped = (ui: PaneUi, next: PaneUi): PaneUi => {
  if (next.prompt?.purpose.kind !== "filter") return next;
  if (next.section === "board") return syncBoard(next);
  const kept = keepRule(ui, { ...next, selected: -1 });
  return kept.selected < 0 ? { ...kept, selected: 0 } : kept;
};

/** A key that types text: one or more printable characters, no ctrl or meta. */
const printable = (key: PaneKey): string | undefined =>
  !key.ctrl && !key.meta && key.sequence && !/[\x00-\x1f\x7f-\x9f]/.test(key.sequence) ? key.sequence : undefined;

const typeText: Binding = (ui, key) => {
  const text = printable(key);
  if (!ui.prompt || !text) return { ui };
  return { ui: retyped(ui, { ...ui, prompt: { ...ui.prompt, text: (ui.prompt.text + text).slice(0, promptMax(ui.prompt.purpose)) } }) };
};

const backspace: Binding = (ui) =>
  ui.prompt?.text ? { ui: retyped(ui, { ...ui, prompt: { ...ui.prompt, text: [...ui.prompt.text].slice(0, -1).join("") } }) } : { ui };

/** Checked before the mode's own table. */
const ANY_MODE: Record<string, Binding> = {
  "ctrl-c": quit,
};

const NUMBER_KEYS = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [String(n), pick(n)]));

export const KEYMAPS: Record<PaneMode, Record<string, Binding>> = {
  browse: {
    j: move(1),
    down: move(1),
    k: move(-1),
    up: move(-1),
    tab: switchSection(1),
    "shift-tab": switchSection(-1),
    return: answerInWords,
    enter: answerInWords,
    i: toggleExpanded,
    escape: back,
    q: quit,
    left: flip(-1),
    h: flip(-1),
    right: flip(1),
    l: flip(1),
    y: answerCard({ verdict: "allow" }),
    n: answerCard({ verdict: "deny" }),
    u: undo,
    A: askApprove,
    X: askReject,
    x: askRuleChange,
    "/": openFilter,
    ...NUMBER_KEYS,
  },
  prompt: {
    return: submitPrompt,
    enter: submitPrompt,
    escape: cancel,
    backspace,
  },
  confirm: {
    y: confirmAs("allow"),
    n: confirmAs("deny"),
    escape: cancel,
  },
  approve: {
    y: confirmApprove,
  },
  reject: {
    y: confirmReject,
  },
  rule: {
    y: confirmRuleChange,
  },
};

/** For the keys a mode's table does not name. A mode without one ignores them. */
const FALLBACK: Partial<Record<PaneMode, Binding>> = {
  prompt: typeText,
  approve: cancelApprove,
  reject: cancelReject,
  rule: cancelRuleChange,
};

/** "A" for a shifted letter key: looked up before the lowercase name, so `A` and `a` can differ. */
const shiftedLetter = (key: PaneKey): string | undefined =>
  !key.ctrl && !key.meta && key.sequence && /^[A-Z]$/.test(key.sequence) ? key.sequence : undefined;

/** The next ui for one key. An unbound key changes nothing. */
export function reduceKey(ui: PaneUi, key: PaneKey): KeyResult {
  const name = keyName(key);
  const upper = shiftedLetter(key);
  const binding = ANY_MODE[name] ?? (upper ? KEYMAPS[ui.mode][upper] : undefined) ?? KEYMAPS[ui.mode][name] ?? FALLBACK[ui.mode];
  return binding ? binding(ui, key) : { ui };
}
