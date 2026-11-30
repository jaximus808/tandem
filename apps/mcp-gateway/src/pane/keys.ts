/**
 * The pane's keys: a pure reducer from (ui, key) to the next ui and, when a key
 * asks for something the screen must do (quit, reload), an intent.
 *
 * Nothing here touches the terminal. The live screen (index.ts) feeds it the
 * keys `node:readline` reports and handles the intents.
 *
 * Bindings are tables, one per `mode`, so a new mode (a text prompt, say) is a
 * new table and a new key is a new row. ANY_MODE is checked first: Ctrl-C quits
 * whatever mode the pane is in.
 */
import { PANE_SECTIONS, type PaneSection } from "./render.js";
import type { PaneState } from "./state.js";

/** What the keys are doing. Only browsing so far. */
export type PaneMode = "browse";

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
};

/** Something the screen must do, beyond drawing the new ui. */
export type PaneIntent = { type: "quit" } | { type: "reload" };

/** A key as `node:readline`'s keypress event reports it. */
export type PaneKey = { name?: string; sequence?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };

export type KeyResult = { ui: PaneUi; intent?: PaneIntent };

type Binding = (ui: PaneUi) => KeyResult;

export function initialUi(): PaneUi {
  return { mode: "browse", section: "waiting", selected: 0, expanded: false, rows: { waiting: 0, working: 0, recent: 0 } };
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
  },
};

/** The next ui for one key. An unbound key changes nothing. */
export function reduceKey(ui: PaneUi, key: PaneKey): KeyResult {
  const name = keyName(key);
  const binding = ANY_MODE[name] ?? KEYMAPS[ui.mode][name];
  return binding ? binding(ui) : { ui };
}
