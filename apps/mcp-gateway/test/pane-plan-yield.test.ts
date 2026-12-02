/**
 * A plan left open on the Board gives way to a newer epic (keys.ts
 * `yieldBoardPlan`): a plan opened on the Board stays open after its approval,
 * so before this the next plan never showed there. State in, ui out: nothing
 * is read and nothing is approved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { approveTarget, arrivedEpics, initialUi, reduceKey, startedShown, withState, type PaneUi } from "../src/pane/keys.js";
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

// ── a plan born approved appears by itself, marked started (TDM-30) ──

const STARTED_PLAN = { epicId: "e-new", from: "board", selected: 0, started: true };

const enter = (ui: PaneUi) => reduceKey(ui, { name: "return", sequence: "\r" });

test("a board read that adds an epic already approved announces it; enter opens its plan on the Board, marked STARTED; a board's first read announces nothing", () => {
  // Focus wherever it was: the start is announced there, and enter takes the Board and opens the arrival's plan.
  for (const section of ["waiting", "board", "working"] as const) {
    const ui: PaneUi = { ...withState(initialUi(), yieldState([OLD_DONE])), section };
    const state = yieldState([OLD_DONE, NEW_APPROVED]);
    const next = withState(ui, state);
    assert.deepEqual(next.started, ["e-new"], section);
    assert.deepEqual(startedShown(next), { epicId: "e-new", of: 1 }, section);
    assert.equal(next.plan, undefined, section);
    assert.equal(next.section, section, "nothing moves until a key");
    const opened = enter(next);
    assert.deepEqual(opened.ui.plan, STARTED_PLAN, section);
    assert.equal(opened.ui.section, "board", section);
    assert.equal(opened.ui.started, undefined, section);
    assert.deepEqual(opened.intent, { type: "plan", epicId: "e-new" }, section);
    const text = renderPane(state, { width: 80, height: 40, section: "board", plan: { epicId: "e-new", selected: 0, started: true } }).join("\n");
    assert.match(text, /Honest progress/);
    assert.match(text, /STARTED {2}nothing here waits on you/);
    assert.match(text, /TDM-10 {2}approved {2}released to agents/);
    assert.doesNotMatch(text, /IF YOU APPROVE|A approves/);
  }
  // The same board as a first read: everything is new then, and nothing is announced.
  const first = withState(initialUi(), yieldState([OLD_DONE, NEW_APPROVED]));
  assert.equal(first.started, undefined);
  assert.equal(first.plan, undefined);
  assert.equal(first.section, "waiting");
  // The read after the arrival adds nothing, and once closed it does not come back.
  const announced = withState({ ...withState(initialUi(), yieldState([OLD_DONE])), section: "board" as const }, yieldState([OLD_DONE, NEW_APPROVED]));
  const taken = yieldState([OLD_DONE, { ...NEW_APPROVED, ticketState: "executing" }]);
  assert.deepEqual(withState(announced, taken).started, ["e-new"]);
  const closed = reduceKey(announced, { name: "x", sequence: "x" }).ui;
  assert.equal(closed.started, undefined);
  assert.equal(withState(closed, taken).started, undefined);
});

test("the STARTED block says what each ticket is doing now, and names a ticket of it that still waits, with A", () => {
  const taken = yieldState([OLD_DONE, { ...NEW_APPROVED, ticketState: "executing" }]);
  taken.tickets!.epics[1].tickets[0].holder = "progress-worker";
  assert.match(renderPane(taken, { width: 80, height: 40, section: "board", plan: { epicId: "e-new", selected: 0, started: true } }).join("\n"), /STARTED {2}nothing here waits on you\n.*TDM-10 {2}executing {2}taken by progress-worker/);

  // The epic started, one ticket of it was held back: that one is said to wait, and A approves it.
  const held = yieldState([OLD_DONE, NEW_APPROVED]);
  held.tickets!.epics[1].tickets.push({ id: "t-11", ticketId: "TDM-11", title: "Charge the card", state: "proposed", epicId: "e-new", requiresApproval: true, hasCheck: false });
  const text = renderPane(held, { width: 80, height: 40, section: "board", plan: { epicId: "e-new", selected: 0, started: true } }).join("\n");
  assert.match(text, /STARTED {2}1 ticket here waits on you/);
  assert.match(text, /TDM-11 {2}proposed {2}still waits for its own approval/);
  assert.match(text, /A approves it, after a y: TDM-11\./);
  // And A there does: the epic again, which releases the ticket left proposed under it.
  const ui: PaneUi = { ...withState(initialUi(), held), section: "board", plan: { epicId: "e-new", from: "board", selected: 0, started: true } };
  assert.deepEqual(approveTarget(ui), { kind: "epic", id: "e-new", title: "Honest progress", proposed: 1, refs: ["TDM-11"] });
  // A snapshot names no key.
  assert.doesNotMatch(renderPane(held, { width: 80, height: 40, section: "board", keys: false, plan: { epicId: "e-new", selected: 0, started: true } }).join("\n"), /A approves/);
});

test("a started plan gives way to a newer proposed epic; a start is announced over rows that wait, and held while a prompt is typed", () => {
  const started: PaneUi = enter(withState({ ...withState(initialUi(), yieldState([OLD_DONE])), section: "board" as const }, yieldState([OLD_DONE, NEW_APPROVED]))).ui;
  assert.deepEqual(started.plan, STARTED_PLAN);
  const NEWER: YieldEpic = { id: "e-newer", title: "Refunds", state: "proposed", ticketState: "proposed", n: 20 };
  const next = withState(started, yieldState([OLD_DONE, NEW_APPROVED, NEWER]));
  assert.deepEqual(next.plan, { epicId: "e-newer", from: "board", selected: 0 });

  // Something already waits on him: the rows stay, no plan opens over them, and the start is still announced.
  const waiting = withState(initialUi(), yieldState([OLD_PROPOSED]));
  const kept = withState({ ...waiting, plan: undefined, planClosed: ["e-old"] }, yieldState([OLD_PROPOSED, NEW_APPROVED]));
  assert.equal(kept.plan, undefined);
  assert.equal(kept.section, "waiting");
  assert.deepEqual(startedShown(kept), { epicId: "e-new", of: 1 });
  // A ticket open in full on the Board is being read: no plan opens over it, and the start is announced.
  const reading: PaneUi = { ...withState(initialUi(), yieldState([OLD_DONE])), section: "board", boardOpen: "t-1" };
  const over = withState(reading, yieldState([OLD_DONE, NEW_APPROVED]));
  assert.equal(over.plan, undefined);
  assert.equal(over.boardOpen, "t-1");
  assert.deepEqual(over.started, ["e-new"]);
  // Typing in a prompt: the start is queued and not shown, so the prompt keeps its keys; it shows when he is back browsing.
  const typing: PaneUi = { ...withState(initialUi(), yieldState([OLD_DONE])), mode: "prompt" };
  const held = withState(typing, yieldState([OLD_DONE, NEW_APPROVED]));
  assert.equal(held.plan, undefined);
  assert.deepEqual(held.started, ["e-new"]);
  assert.equal(startedShown(held), undefined);
  assert.deepEqual(startedShown({ ...held, mode: "browse" }), { epicId: "e-new", of: 1 });
});
