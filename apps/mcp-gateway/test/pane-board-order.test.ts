/**
 * The Board's order (TDM-41, TDM-54): epics in motion (a ticket executing),
 * then proposed, then approved with work not finished, then finished, then
 * rejected. Within a group, the order the board read gave. The owner's todos
 * are listed under the epics in motion, and the selection starts on the first
 * executing ticket.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { initialUi, reduceKey, withState } from "../src/pane/keys.js";
import { boardModel, boardRowKey, boardRows, defaultBoardKey, epicRank, renderPane } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const row = (n: number, state: string, epicId: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state, epicId, hasCheck: false }) as PaneTicketRow;

/** Six epics in the order the server lists them (oldest first), each in a different place. `untouched`: the state of the ticket of "Untouched". */
function orderState(untouched = "approved"): PaneState {
  const epics = [
    { id: "e-fin", title: "Finished", state: "approved", tickets: [row(1, "done", "e-fin")] },
    { id: "e-new", title: "Untouched", state: "approved", tickets: [row(2, untouched, "e-new"), row(3, "approved", "e-new")] },
    { id: "e-rej", title: "Rejected", state: "rejected", tickets: [row(4, "rejected", "e-rej")] },
    { id: "e-ask", title: "Proposed", state: "proposed", tickets: [row(5, "proposed", "e-ask")] },
    { id: "e-part", title: "Partly done", state: "approved", tickets: [row(6, "done", "e-part"), row(7, "approved", "e-part")] },
    { id: "e-run", title: "Running", state: "approved", tickets: [row(8, "executing", "e-run"), row(9, "approved", "e-run")] },
  ];
  return {
    canvas: { name: "Order", code: "ORDER001", url: "" },
    code: "ORDER001",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 0 },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: {}, drained: e.id === "e-fin" })),
    tickets: { epics, loose: [] },
    fires: [],
    problems: [],
    readAt: "2026-12-02T18:00:00Z",
  } as unknown as PaneState;
}

test("the Board lists epics in motion first, then proposed, then approved with work left (started or not), then finished, then rejected", () => {
  const s = orderState();
  const model = boardModel(s);
  // "Partly done" has a ticket done and none executing: nobody is on it, so it is with "Untouched", in the board's own order.
  assert.deepEqual(model.epics.map((e) => e.title), ["Running", "Proposed", "Untouched", "Partly done", "Finished", "Rejected"]);
  assert.deepEqual(model.epics.map(epicRank), [0, 1, 2, 2, 3, 4]);

  const at = (text: string, title: string) => text.indexOf(title);
  // Focused: every heading, in that order.
  const focused = renderPane(s, { width: 90, section: "board", color: false, now: Date.parse(s.readAt) }).join("\n");
  const order = ["Running", "Proposed", "Untouched", "Partly done", "Finished"].map((t) => at(focused, t));
  assert.ok(order.every((n) => n >= 0), focused);
  assert.deepEqual([...order].sort((a, b) => a - b), order, focused);
  // Another section focused: the Board's summary rows, in the same order.
  const summary = renderPane(s, { width: 90, section: "waiting", color: false, now: Date.parse(s.readAt) }).join("\n");
  const rows = ["Running", "Proposed", "Untouched", "Partly done"].map((t) => at(summary, `  ${t}  `));
  assert.ok(rows.every((n) => n >= 0), summary);
  assert.deepEqual([...rows].sort((a, b) => a - b), rows, summary);
});

test("the selected epic stays selected when its state moves it to another group", () => {
  const before = orderState();
  let ui = reduceKey(withState(initialUi(), before), { name: "tab", sequence: "\t" }).ui;
  for (let i = 0; i < 20 && ui.boardKey !== "epic:e-new"; i++) ui = reduceKey(ui, { name: "j", sequence: "j" }).ui;
  assert.equal(ui.boardKey, "epic:e-new");
  const was = ui.selected;
  // A worker takes its first ticket: it is in motion now, and listed before the proposed epic.
  const after = withState(ui, orderState("executing"));
  assert.deepEqual(after.board.epics.map((e) => e.title).slice(0, 4), ["Untouched", "Running", "Proposed", "Partly done"]);
  assert.equal(after.boardKey, "epic:e-new");
  assert.ok(after.selected < was, `the row moved up: ${after.selected} from ${was}`);
});

/**
 * In the server's order: a finished epic, one with 4 of 7 done and nobody on
 * it, and (unless `idle`) two with a ticket executing. Three todos of the
 * owner's, one of them done, and a ticket outside an epic.
 */
function motionState(idle = false): PaneState {
  const half = [10, 11, 12, 13, 14, 15, 16].map((n) => row(n, n < 14 ? "done" : "approved", "e-half"));
  const epics = [
    { id: "e-fin", title: "Finished work", state: "approved", tickets: [row(1, "done", "e-fin"), row(2, "done", "e-fin")] },
    { id: "e-half", title: "Half done", state: "approved", tickets: half },
    { id: "e-one", title: "Motion one", state: "approved", tickets: [row(20, "done", "e-one"), row(21, "approved", "e-one"), row(22, idle ? "approved" : "executing", "e-one"), row(23, idle ? "approved" : "executing", "e-one")] },
    { id: "e-two", title: "Motion two", state: "approved", tickets: [row(30, idle ? "approved" : "executing", "e-two")] },
  ];
  const todo = (n: number, state: string, title: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title, state, hasCheck: false }) as PaneTicketRow;
  return {
    ...orderState(),
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: {}, drained: e.id === "e-fin" })),
    tickets: { epics, loose: [{ ...row(40, "approved", ""), epicId: undefined, title: "Loose end" }] },
    todos: [todo(60, "approved", "Call the bank"), todo(61, "approved", "Renew the domain"), todo(62, "done", "Pay the invoice")],
  } as unknown as PaneState;
}

/** Each row as a word: an epic's id, a ticket's number, a todo's number after `todo`. */
const rowNames = (s: PaneState, view: Parameters<typeof boardRows>[1] = {}) =>
  boardRows(boardModel(s), view).map((r) => (r.kind === "epic" ? r.id : `${r.todo ? "todo " : ""}${r.ticket.ticketId}`));

const increasing = (text: string, marks: string[]) => {
  const at = marks.map((m) => text.indexOf(m));
  assert.ok(at.every((n) => n >= 0), `${JSON.stringify(marks.filter((_, i) => at[i] < 0))} not in:\n${text}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, text);
};

test("an epic with a ticket executing is above one with 4 of 7 done and none executing, which is above a finished one", () => {
  const s = motionState();
  const model = boardModel(s);
  assert.deepEqual(model.epics.map((e) => [e.title, epicRank(e)]), [["Motion one", 0], ["Motion two", 0], ["Half done", 2], ["Finished work", 3]]);
  const half = model.epics[2].tickets;
  assert.deepEqual([half.filter((t) => t.state === "done").length, half.length, half.some((t) => t.state === "executing")], [4, 7, false]);
  for (const section of ["board", "waiting"] as const) {
    increasing(renderPane(s, { width: 90, section, color: false, now: Date.parse(s.readAt) }).join("\n"), ["Motion one", "Motion two", "Half done"]);
  }
  increasing(renderPane(s, { width: 90, section: "board", color: false, now: Date.parse(s.readAt) }).join("\n"), ["Half done", "Finished work"]);
});

test("the owner's todos are listed under the last epic in motion and above every other epic", () => {
  const s = motionState();
  assert.deepEqual(rowNames(s), [
    "e-one", "TDM-20", "TDM-21", "TDM-22", "TDM-23",
    "e-two", "TDM-30",
    "todo TDM-60", "todo TDM-61",
    "e-half", "TDM-10", "TDM-11", "TDM-12", "TDM-13", "TDM-14", "TDM-15", "TDM-16",
    "e-fin",
    "TDM-40",
  ]);
  // On screen their heading is there too, in the focused Board and in its summary.
  const focused = renderPane(s, { width: 90, section: "board", color: false, now: Date.parse(s.readAt) }).join("\n");
  increasing(focused, ["Motion one", "Motion two", "TDM-30", "Your todos  2 open · 1 finished", "□ TDM-60", "□ TDM-61", "Half done", "Finished work", "Outside an epic", "TDM-40"]);
  const summary = renderPane(s, { width: 90, section: "waiting", color: false, now: Date.parse(s.readAt) }).join("\n");
  increasing(summary, ["Motion one", "Motion two", "Your todos  2 open · 1 finished", "Half done"]);
});

test("with nothing executing the todos are the first rows, and the selection starts on the first unfinished epic, not on a todo", () => {
  const s = motionState(true);
  const names = rowNames(s);
  assert.deepEqual(names.slice(0, 3), ["todo TDM-60", "todo TDM-61", "e-half"]);
  for (const section of ["board", "waiting"] as const) {
    increasing(renderPane(s, { width: 90, section, color: false, now: Date.parse(s.readAt) }).join("\n"), ["Your todos", "Half done", "Motion one", "Motion two"]);
  }
  assert.equal(defaultBoardKey(boardModel(s)), "epic:e-half");
  const ui = reduceKey(withState(initialUi(), s), { name: "tab", sequence: "\t" }).ui;
  assert.deepEqual([ui.boardKey, ui.selected], ["epic:e-half", 2]);
});

test("the selection starts on the first executing ticket of the first epic in motion", () => {
  const s = motionState();
  const model = boardModel(s);
  assert.equal(defaultBoardKey(model), "ticket:t-22");
  const ui = reduceKey(withState(initialUi(), s), { name: "tab", sequence: "\t" }).ui;
  assert.deepEqual([ui.boardKey, ui.selected], ["ticket:t-22", 3]);
  assert.match(renderPane(s, { width: 90, section: "board", color: false, now: Date.parse(s.readAt) }).join("\n"), /› +TDM-22 +● executing/);
  // That epic folded by hand: its tickets are not rows, so its heading.
  assert.equal(defaultBoardKey(model, { folds: { "e-one": true } }), "epic:e-one");
});

test("a filter still lists only matching tickets, in the Board's order", () => {
  const s = motionState();
  // "0" is in TDM-20, TDM-30, TDM-60, TDM-10 and TDM-40: one epic in motion each, a todo, the half done one, the loose one.
  assert.deepEqual(rowNames(s, { filter: "0" }), ["e-one", "TDM-20", "e-two", "TDM-30", "todo TDM-60", "e-half", "TDM-10", "TDM-40"]);
  const rows = boardRows(boardModel(s), { filter: "tdm-1" });
  assert.deepEqual(rows.map(boardRowKey), ["epic:e-half", ...[10, 11, 12, 13, 14, 15, 16].map((n) => `ticket:t-${n}`), "epic:e-fin", "ticket:t-1"], "no epic in motion and no todo matches: only the epics that do, a finished one unfolded");
  assert.equal(defaultBoardKey(boardModel(s), { filter: "0" }), "ticket:t-20", "with a filter the selection starts on the first ticket listed");
  const text = renderPane(s, { width: 90, section: "board", board: { filter: "bank" }, color: false, now: Date.parse(s.readAt) }).join("\n");
  assert.match(text, /filter: bank/);
  assert.match(text, /Your todos[^\n]*\n[^\n]*□ TDM-60 +● approved +Call the bank/);
  assert.ok(!/Motion one|Half done|TDM-61|TDM-22/.test(text), text);
});
