/**
 * A plan left open on the Board gives way to a newer epic (keys.ts
 * `yieldBoardPlan`): a plan opened on the Board stays open after its approval,
 * so before this the next plan never showed there. State in, ui out: nothing
 * is read and nothing is approved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { arrivedEpics, initialUi, withState, type PaneUi } from "../src/pane/keys.js";
import { renderPane } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

type YieldEpic = { id: string; title: string; state: string; ticketState: string; n: number };

const yieldRow = (e: YieldEpic): PaneTicketRow => ({ id: `t-${e.n}`, ticketId: `TDM-${e.n}`, title: `Ticket of ${e.title}`, state: e.ticketState, epicId: e.id, hasCheck: false });

function yieldState(epics: YieldEpic[]): PaneState {
  const proposed = epics.filter((e) => e.state === "proposed");
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: proposed.length, proposedTasks: proposed.length },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: { [e.ticketState]: 1 }, drained: e.ticketState === "done" })),
    tickets: { epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, tickets: [yieldRow(e)], createdAt: "2026-12-02T06:00:00Z" })), loose: [] },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-02T07:40:00Z",
  };
}

const OLD_DONE: YieldEpic = { id: "e-old", title: "Fine-tune to a policy", state: "approved", ticketState: "done", n: 1 };
const OLD_PROPOSED: YieldEpic = { ...OLD_DONE, state: "proposed", ticketState: "proposed" };
const NEW_PROPOSED: YieldEpic = { id: "e-new", title: "Honest progress", state: "proposed", ticketState: "proposed", n: 10 };
const NEW_APPROVED: YieldEpic = { ...NEW_PROPOSED, state: "approved", ticketState: "approved" };

/** The ui with `epic`'s plan open on the Board, as `i` on its proposed heading (or `p`) left it. */
const withBoardPlan = (state: PaneState, epicId: string, more: Partial<NonNullable<PaneUi["plan"]>> = {}): PaneUi => ({
  ...withState(initialUi(), state),
  section: "board",
  plan: { epicId, from: "board", selected: 0, ...more },
});

test("a finished plan left open on the Board gives way to a newly proposed epic, and the Board then draws the new plan", () => {
  const ui = withBoardPlan(yieldState([OLD_DONE]), "e-old", { selected: 0, at: "tickets" });
  const state = yieldState([OLD_DONE, NEW_PROPOSED]);
  const next = withState(ui, state);
  assert.deepEqual(arrivedEpics(ui, next).map((e) => e.id), ["e-new"]);
  assert.deepEqual(next.plan, { epicId: "e-new", from: "board", selected: 0 });
  const text = renderPane(state, { width: 80, height: 40, section: "board", plan: { epicId: next.plan!.epicId, selected: 0 } }).join("\n");
  assert.match(text, /Honest progress/);
  assert.doesNotMatch(text, /Fine-tune to a policy/);
});

test("the new epic approved somewhere else in the same read still takes the Board's plan from a finished one", () => {
  const ui = withBoardPlan(yieldState([OLD_DONE]), "e-old");
  assert.equal(withState(ui, yieldState([OLD_DONE, NEW_APPROVED])).plan?.epicId, "e-new");
});

test("a plan still proposed stays open when another epic arrives: it is being read", () => {
  const ui = withBoardPlan(yieldState([OLD_PROPOSED]), "e-old", { selected: 0, at: "tickets" });
  const next = withState(ui, yieldState([OLD_PROPOSED, NEW_PROPOSED]));
  assert.equal(next.plan?.epicId, "e-old");
  assert.equal(next.plan?.at, "tickets");
  assert.deepEqual(arrivedEpics(ui, next).map((e) => [e.id, e.state]), [["e-new", "proposed"]]);
});

test("a ticket of the plan open in full keeps the plan, and so does a plan opened under Waiting on you", () => {
  const reading = withBoardPlan(yieldState([OLD_DONE]), "e-old", { open: "t-1" });
  assert.equal(withState(reading, yieldState([OLD_DONE, NEW_PROPOSED])).plan?.epicId, "e-old");
  const waiting: PaneUi = { ...withState(initialUi(), yieldState([OLD_PROPOSED])), section: "waiting", plan: { epicId: "e-old", from: "waiting", selected: 0 } };
  assert.equal(withState(waiting, yieldState([OLD_PROPOSED, NEW_PROPOSED])).plan?.epicId, "e-old");
});

test("with no arrival nothing moves: the same board read again, a ticket changing state, and a board's first read", () => {
  const ui = withBoardPlan(yieldState([OLD_DONE, NEW_APPROVED]), "e-old", { selected: 0, at: "tickets" });
  assert.deepEqual(withState(ui, yieldState([OLD_DONE, NEW_APPROVED])).plan, ui.plan);
  assert.deepEqual(withState(ui, yieldState([OLD_DONE, { ...NEW_APPROVED, ticketState: "executing" }])).plan, ui.plan);
  // A first read has nothing to compare with: no epic counts as an arrival.
  const first = withState(initialUi(), yieldState([OLD_DONE, NEW_PROPOSED]));
  assert.deepEqual(arrivedEpics(initialUi(), first), []);
  // Nothing yields on the Board. Under Waiting on you, which has the focus and nothing but this plan, the plan shows by itself.
  assert.deepEqual(first.plan, { epicId: "e-new", from: "waiting", selected: 0 });
});

test("with no plan open an arrival changes nothing but the Board's rows", () => {
  const ui: PaneUi = { ...withState(initialUi(), yieldState([OLD_DONE])), section: "board" };
  const next = withState(ui, yieldState([OLD_DONE, NEW_PROPOSED]));
  assert.equal(next.plan, undefined);
  assert.ok(next.board.epics.some((e) => e.id === "e-new"));
});
