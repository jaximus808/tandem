/**
 * The Board's order (TDM-41): epics in progress, then proposed, then approved
 * with nothing started, then finished, then rejected. Within a group, the
 * order the board read gave.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { initialUi, reduceKey, withState } from "../src/pane/keys.js";
import { boardModel, epicRank, renderPane } from "../src/pane/render.js";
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

test("the Board lists epics in progress first, then proposed, then approved and untouched, then finished, then rejected", () => {
  const s = orderState();
  const model = boardModel(s);
  assert.deepEqual(model.epics.map((e) => e.title), ["Partly done", "Running", "Proposed", "Untouched", "Finished", "Rejected"]);
  assert.deepEqual(model.epics.map(epicRank), [0, 0, 1, 2, 3, 4]);

  const at = (text: string, title: string) => text.indexOf(title);
  // Focused: every heading, in that order.
  const focused = renderPane(s, { width: 90, section: "board", color: false, now: Date.parse(s.readAt) }).join("\n");
  const order = ["Partly done", "Running", "Proposed", "Untouched", "Finished"].map((t) => at(focused, t));
  assert.ok(order.every((n) => n >= 0), focused);
  assert.deepEqual([...order].sort((a, b) => a - b), order, focused);
  // Another section focused: the Board's summary rows, in the same order.
  const summary = renderPane(s, { width: 90, section: "waiting", color: false, now: Date.parse(s.readAt) }).join("\n");
  const rows = ["Partly done", "Running", "Proposed", "Untouched"].map((t) => at(summary, `  ${t}  `));
  assert.ok(rows.every((n) => n >= 0), summary);
  assert.deepEqual([...rows].sort((a, b) => a - b), rows, summary);
});

test("the selected epic stays selected when its state moves it to another group", () => {
  const before = orderState();
  let ui = reduceKey(withState(initialUi(), before), { name: "tab", sequence: "\t" }).ui;
  for (let i = 0; i < 20 && ui.boardKey !== "epic:e-new"; i++) ui = reduceKey(ui, { name: "j", sequence: "j" }).ui;
  assert.equal(ui.boardKey, "epic:e-new");
  const was = ui.selected;
  // A worker takes its first ticket: it is in progress now, and listed before the proposed epic.
  const after = withState(ui, orderState("executing"));
  assert.deepEqual(after.board.epics.map((e) => e.title).slice(0, 4), ["Untouched", "Partly done", "Running", "Proposed"]);
  assert.equal(after.boardKey, "epic:e-new");
  assert.ok(after.selected < was, `the row moved up: ${after.selected} from ${was}`);
});
