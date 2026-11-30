/**
 * The pane's keys: a pure reducer from (ui, key) to the next ui and, when a key
 * asks for something the screen must do (quit, reload, answer), an intent.
 *
 * Nothing here touches the terminal. The live screen (index.ts) feeds it the
 * keys `node:readline` reports and handles the intents.
 *
 * Bindings are tables, one per `mode`, so a new mode (a text prompt, say) is a
 * new table and a new key is a new row. ANY_MODE is checked first: Ctrl-C quits
 * whatever mode the pane is in. A mode may also have a FALLBACK, for the keys
 * its table does not name: the prompt types them, the confirm step cancels.
 *
 * Answering is three steps, each thin on top of the next: a key picks the
 * answer (`a`, `d`, or `u` and a typed reply), `confirmAnswer` shows it and
 * waits for `y`, and `y` hands the screen an `answer` intent with the question
 * ids. The screen writes it through pane/answer.ts.
 */
import type { Answer } from "../decisions-cli.js";
import { PANE_SECTIONS, type PaneSection } from "./render.js";
import type { PaneState } from "./state.js";

/**
 * What the keys are doing: browsing, waiting on `y` for an answer (`confirm`),
 * or typing one line of text (`prompt`).
 */
export type PaneMode = "browse" | "confirm" | "prompt";

/** An answer shown to the owner and waiting on their `y`. */
export type PendingAnswer = { ids: string[]; answer: Answer };

/** What a submitted prompt becomes. A new use of the prompt is a new kind here and a case in `submitPrompt`. */
export type PromptPurpose = { kind: "use"; ids: string[] };

/** A one-line text prompt: printable keys type, backspace deletes, enter submits, escape cancels. */
export type PanePrompt = { label: string; text: string; purpose: PromptPurpose };

/** The longest text the prompt takes. */
export const PROMPT_MAX = 200;

/** Rows the selection can move over, per section. */
export type PaneRows = Record<PaneSection, number>;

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
  /** The open questions' ids, in the order the waiting section lists them (`withState`). */
  questionIds: string[];
  /** Why the answer keys do nothing in this process; absent when they work. */
  answerBlocked?: string;
  /** The answer on screen in `confirm` mode. */
  pending?: PendingAnswer;
  /** The prompt being typed in `prompt` mode. */
  prompt?: PanePrompt;
};

/** Something the screen must do, beyond drawing the new ui. */
export type PaneIntent =
  | { type: "quit" }
  | { type: "reload" }
  /** The owner pressed `y` on this answer: write it for every question in `ids`. */
  | { type: "answer"; ids: string[]; answer: Answer };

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
    rows: { waiting: 0, working: 0, recent: 0 },
    questionIds: [],
    ...(opts.answerBlocked ? { answerBlocked: opts.answerBlocked } : {}),
  };
}

/** The rows each section of `state` has, as the renderer indexes them. */
export function rowsOf(state: PaneState): PaneRows {
  return {
    waiting: state.waitingOnYou.questions.length,
    working: state.working.length,
    recent: state.fires.length,
  };
}

const clampSelected = (ui: PaneUi): PaneUi => {
  const last = Math.max(0, ui.rows[ui.section] - 1);
  const selected = Math.max(0, Math.min(last, ui.selected));
  return selected === ui.selected ? ui : { ...ui, selected };
};

/** The ui with new row counts (after a reload), the selection kept in bounds. */
export function withRows(ui: PaneUi, rows: PaneRows): PaneUi {
  return clampSelected({ ...ui, rows });
}

/** The ui after a reload: the row counts and the open questions' ids from `state`. */
export function withState(ui: PaneUi, state: PaneState): PaneUi {
  return withRows({ ...ui, questionIds: state.waitingOnYou.questions.map((q) => q.id) }, rowsOf(state));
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

const move = (by: number): Binding => (ui) => ({ ui: clampSelected({ ...ui, selected: ui.selected + by }) });

const switchSection = (by: number): Binding => (ui) => {
  const i = PANE_SECTIONS.indexOf(ui.section);
  const section = PANE_SECTIONS[(i + by + PANE_SECTIONS.length) % PANE_SECTIONS.length];
  return { ui: { ...ui, section, selected: 0 } };
};

const quit: Binding = (ui) => ({ ui, intent: { type: "quit" } });
const reload: Binding = (ui) => ({ ui, intent: { type: "reload" } });
const toggleExpanded: Binding = (ui) => ({ ui: { ...ui, expanded: !ui.expanded } });
const collapse: Binding = (ui) => ({ ui: ui.expanded ? { ...ui, expanded: false } : ui });

// ── answering ──

/** The question the answer keys act on: the selected row of the waiting section, when answering works here. */
export function selectedQuestionId(ui: PaneUi): string | undefined {
  if (ui.answerBlocked || ui.section !== "waiting") return undefined;
  return ui.questionIds[ui.selected];
}

const toBrowse = (ui: PaneUi): PaneUi => ({ ...ui, mode: "browse", pending: undefined, prompt: undefined });

/** Show `answer` for `ids` and wait for `y`. Any key binding that picks an answer ends here. */
export function confirmAnswer(ui: PaneUi, ids: string[], answer: Answer): PaneUi {
  return { ...ui, mode: "confirm", pending: { ids, answer }, prompt: undefined };
}

/** Open the one-line prompt; what it submits to is `purpose`. */
export function openPrompt(ui: PaneUi, label: string, purpose: PromptPurpose): PaneUi {
  return { ...ui, mode: "prompt", prompt: { label, text: "", purpose }, pending: undefined };
}

/** Where a submitted prompt's text goes. Empty text submits nothing. */
function submitPrompt(ui: PaneUi): KeyResult {
  const p = ui.prompt;
  const text = p?.text.trim() ?? "";
  if (!p || !text) return { ui };
  switch (p.purpose.kind) {
    case "use":
      return { ui: confirmAnswer(ui, p.purpose.ids, { verdict: "deny", use: text }) };
  }
}

const answerSelected = (answer: Answer): Binding => (ui) => {
  const id = selectedQuestionId(ui);
  return { ui: id ? confirmAnswer(ui, [id], answer) : ui };
};

const askUseInstead: Binding = (ui) => {
  const id = selectedQuestionId(ui);
  return { ui: id ? openPrompt(ui, "Use instead", { kind: "use", ids: [id] }) : ui };
};

const confirmPending: Binding = (ui) =>
  ui.pending ? { ui: toBrowse(ui), intent: { type: "answer", ids: ui.pending.ids, answer: ui.pending.answer } } : { ui: toBrowse(ui) };

const cancel: Binding = (ui) => ({ ui: toBrowse(ui) });

/** A key that types text: one or more printable characters, no ctrl or meta. */
const printable = (key: PaneKey): string | undefined =>
  !key.ctrl && !key.meta && key.sequence && !/[\x00-\x1f\x7f-\x9f]/.test(key.sequence) ? key.sequence : undefined;

const typeText: Binding = (ui, key) => {
  const text = printable(key);
  if (!ui.prompt || !text) return { ui };
  return { ui: { ...ui, prompt: { ...ui.prompt, text: (ui.prompt.text + text).slice(0, PROMPT_MAX) } } };
};

const backspace: Binding = (ui) =>
  ui.prompt?.text ? { ui: { ...ui, prompt: { ...ui.prompt, text: [...ui.prompt.text].slice(0, -1).join("") } } } : { ui };

/** Checked before the mode's own table. */
const ANY_MODE: Record<string, Binding> = {
  "ctrl-c": quit,
};

export const KEYMAPS: Record<PaneMode, Record<string, Binding>> = {
  browse: {
    j: move(1),
    down: move(1),
    k: move(-1),
    up: move(-1),
    tab: switchSection(1),
    "shift-tab": switchSection(-1),
    return: toggleExpanded,
    enter: toggleExpanded,
    escape: collapse,
    r: reload,
    q: quit,
    a: answerSelected({ verdict: "allow" }),
    d: answerSelected({ verdict: "deny" }),
    u: askUseInstead,
  },
  // Only `y` saves; every other key cancels (FALLBACK).
  confirm: {
    y: confirmPending,
  },
  prompt: {
    return: submitPrompt,
    enter: submitPrompt,
    escape: cancel,
    backspace,
  },
};

/** For the keys a mode's table does not name. A mode without one ignores them. */
const FALLBACK: Partial<Record<PaneMode, Binding>> = {
  confirm: cancel,
  prompt: typeText,
};

/** The next ui for one key. An unbound key changes nothing. */
export function reduceKey(ui: PaneUi, key: PaneKey): KeyResult {
  const name = keyName(key);
  const binding = ANY_MODE[name] ?? KEYMAPS[ui.mode][name] ?? FALLBACK[ui.mode];
  return binding ? binding(ui, key) : { ui };
}
