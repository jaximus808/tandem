/**
 * An epic that starts without the owner is announced by a pop-up over
 * whatever the pane shows (keys.ts startedEpics / startedShown, render.ts
 * startedPopup): born approved, or approved somewhere other than this pane.
 * State in, ui and lines out: nothing is read and nothing is approved.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { startedBytes } from "../src/pane/alert.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, startedEpics, startedShown, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { overScreen, startedPopup } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

type E = { id: string; title: string; state: string; tickets: Array<Partial<PaneTicketRow> & { id: string; state: string }>; intro?: string; proposedBy?: string };

const CHART = "Surface: checkout.\n\nStatechart: refund an order\n  paid -> refunding : refund [within 30 days]\n  refunding -> refunded [final] : the bank confirms\n";

const OLD: E = { id: "e-old", title: "Fine-tune to a policy", state: "approved", tickets: [{ id: "t-1", state: "done" }] };
const REFUNDS: E = {
  id: "e-refunds",
  title: "Refunds: a customer gets money back without a support ticket",
  state: "approved",
  proposedBy: "agent:planner-7",
  intro: "A customer asks for a refund on the order page. Inside 30 days it is paid back to the card by itself.",
  tickets: [
    { id: "t-10", state: "executing", title: "Refund endpoint", holder: "worker-a", chartText: { body: CHART } },
    { id: "t-11", state: "approved", title: "Refund button on the order page" },
  ],
};
const PLAIN: E = {
  id: "e-plain",
  title: "Tidy the logs",
  state: "approved",
  tickets: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `p-${n}`, state: "approved", title: `Log change ${n}` })),
};

function board(epics: E[], waiting = 0): PaneState {
  const rows = (e: E): PaneTicketRow[] =>
    e.tickets.map((t, i) => ({ ticketId: `TDM-${t.id.replace(/\D/g, "") || i}`, title: `Ticket ${t.id}`, epicId: e.id, hasCheck: false, ...t }) as PaneTicketRow);
  const done = (e: E) => e.tickets.every((t) => t.state === "done");
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: 0,
      proposedTasks: waiting,
      proposedTickets: Array.from({ length: waiting }, (_, i) => ({ id: `w-${i}`, ticketId: `TDM-9${i}`, title: `Loose ticket ${i}` })),
    },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: {}, drained: done(e) })),
    tickets: {
      epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, tickets: rows(e), ...(e.intro ? { intro: e.intro } : {}), ...(e.proposedBy ? { proposedBy: e.proposedBy } : {}) })),
      loose: Array.from({ length: waiting }, (_, i) => ({ id: `w-${i}`, ticketId: `TDM-9${i}`, title: `Loose ticket ${i}`, state: "proposed", hasCheck: false }) as PaneTicketRow),
    },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-02T21:00:00Z",
  } as unknown as PaneState;
}

const seen = (epics: E[], waiting = 0): PaneUi => withState(initialUi(), board(epics, waiting));

test("an epic born approved is announced: a pop-up with its title, proposer, description, ticket counts and the machines it changes", () => {
  const state = board([OLD, REFUNDS]);
  const ui = withState(seen([OLD]), state);
  assert.deepEqual(startedEpics(seen([OLD]), ui).map((e) => e.id), ["e-refunds"]);
  assert.deepEqual(startedShown(ui), { epicId: "e-refunds", of: 1 });
  const popup = startedPopup(state, { epicId: "e-refunds", of: 1 }, { width: 100 });
  const text = popup.join("\n");
  assert.match(popup[0], /^╭─ NEW EPIC STARTED ─+╮$/);
  assert.equal(new Set(popup.map((l) => l.length)).size, 1, "every row is as wide as the frame");
  assert.equal(popup[0].length, 84, "capped, not the screen's width");
  assert.match(text, /Refunds: a customer gets money back without a support ticket/);
  assert.match(text, /proposed by planner-7 · 2 tickets · 1 being worked/);
  assert.match(text, /WHAT IT DOES +│\n│ A customer asks for a refund on the order page\./);
  assert.match(text, /WHAT IT CHANGES +│\n│ {3}refund an order {2}2 transitions/);
  assert.doesNotMatch(text, /Refund button on the order page/, "with a chart the ticket titles are not listed");
  assert.match(text, /enter open the plan {3}any other key closes this/);
});

test("an epic with no chart lists its ticket titles, five at most; one nobody claimed says so", () => {
  const text = startedPopup(board([OLD, PLAIN]), { epicId: "e-plain", of: 1 }, { width: 70 }).join("\n");
  assert.match(text, /7 tickets · none claimed yet/);
  assert.doesNotMatch(text, /WHAT IT DOES/, "no description, no heading for one");
  for (const n of [1, 2, 3, 4, 5]) assert.match(text, new RegExp(`Log change ${n}`));
  assert.doesNotMatch(text, /Log change 6/);
  assert.match(text, /… 2 more/);
  // An epic that is not on the board draws nothing.
  assert.deepEqual(startedPopup(board([OLD]), { epicId: "e-plain", of: 1 }, { width: 70 }), []);
});

test("an epic approved somewhere else is announced too, over a board that has something waiting; the first read announces nothing", () => {
  const proposed: E = { ...REFUNDS, state: "proposed", tickets: REFUNDS.tickets.map((t) => ({ ...t, state: "proposed" })) };
  const before = seen([OLD, proposed], 2);
  assert.equal(before.started, undefined, "a board's first read: nothing started against it");
  const state = board([OLD, REFUNDS], 2);
  const ui = withState(before, state);
  assert.deepEqual(startedShown(ui), { epicId: "e-refunds", of: 1 });
  // The frame still has what waits on him, and the pop-up is over it.
  const frame = renderFrame(state, ui, { width: 100, height: 40, color: false, frames: true }).join("\n");
  assert.match(frame, /Waiting on you/);
  assert.match(frame, /NEW EPIC STARTED/);
  assert.match(frame, /Refunds: a customer gets money back/);
  assert.equal(frame.split("\n").length, 40, "the frame keeps the screen's height");
  // Closed, the frame is the screen as it was.
  assert.doesNotMatch(renderFrame(state, press(ui, "x").ui, { width: 100, height: 40, color: false, frames: true }).join("\n"), /NEW EPIC STARTED/);
  // A finished epic appearing is not a start, and neither is a rejected one.
  const finished: E = { ...PLAIN, tickets: [{ id: "p-1", state: "done" }] };
  assert.equal(withState(seen([OLD]), board([OLD, finished])).started, undefined);
  assert.equal(withState(seen([OLD]), board([OLD, { ...PLAIN, state: "rejected" }])).started, undefined);
  // Another board's epics are not starts against this one.
  const other = board([OLD, REFUNDS]);
  (other as { code: string }).code = "OTHER123";
  assert.equal(withState(seen([OLD]), other).started, undefined);
});

test("an epic the owner approves in this pane is not announced", () => {
  const proposed: E = { ...REFUNDS, state: "proposed", tickets: REFUNDS.tickets.map((t) => ({ ...t, state: "proposed" })) };
  const state = board([OLD, proposed]);
  (state.waitingOnYou as { proposedEpics: number }).proposedEpics = 1;
  let ui = seen([OLD, proposed]);
  ui = { ...ui, mode: "approve", approving: { kind: "epic", id: "e-refunds", title: REFUNDS.title, proposed: 2, refs: [] } } as PaneUi;
  const done = press(ui, "y");
  assert.equal(done.intent?.type, "approve");
  assert.deepEqual(done.ui.approvedHere, ["e-refunds"]);
  assert.equal(withState(done.ui, board([OLD, REFUNDS])).started, undefined);
});

test("any other key closes the pop-up and does nothing else; enter opens the plan; ctrl-c still quits", () => {
  const state = board([OLD, REFUNDS], 2);
  const ui = withState(seen([OLD], 2), state);
  // `A` would ask to approve the selected row: with the pop-up up it only closes it.
  const closed = press(ui, "A");
  assert.equal(closed.ui.mode, "browse");
  assert.equal(closed.intent, undefined);
  assert.equal(closed.ui.started, undefined);
  assert.equal(closed.ui.section, ui.section);
  assert.equal(closed.ui.selected, ui.selected);
  for (const key of ["return", "i"]) {
    const opened = press(ui, key);
    assert.deepEqual(opened.ui.plan, { epicId: "e-refunds", from: "board", selected: 0, started: true }, key);
    assert.equal(opened.ui.section, "board", key);
    assert.deepEqual(opened.intent, { type: "plan", epicId: "e-refunds" }, key);
  }
  assert.equal(press(ui, { name: "c", ctrl: true, sequence: "\x03" }).intent?.type, "quit");
});

test("two starts queue: the pop-up says 1 of 2, and closing the first shows the second", () => {
  const state = board([OLD, REFUNDS, PLAIN]);
  const ui = withState(seen([OLD]), state);
  assert.deepEqual(ui.started, ["e-refunds", "e-plain"]);
  assert.match(startedPopup(state, startedShown(ui)!, { width: 100 })[0], /NEW EPIC STARTED ─+ 1 of 2 ─╮$/);
  const next = press(ui, "escape").ui;
  assert.deepEqual(startedShown(next), { epicId: "e-plain", of: 1 });
  // One that finishes before its turn leaves the queue.
  const finished: E = { ...PLAIN, tickets: [{ id: "p-1", state: "done" }] };
  assert.deepEqual(withState(ui, board([OLD, REFUNDS, finished])).started, ["e-refunds"]);
});

test("the pop-up fits a short screen and keeps its key line; a start rings one bell with a notification each, unless --quiet", () => {
  const state = board([OLD, REFUNDS]);
  const short = startedPopup(state, { epicId: "e-refunds", of: 1 }, { width: 60, height: 8 });
  assert.equal(short.length, 8);
  assert.match(short[6], /enter open the plan/);
  const over = overScreen(Array.from({ length: 10 }, (_, i) => `row ${i}`), short, { width: 80, height: 10 });
  assert.equal(over.length, 10);
  assert.equal(over[0], "row 0", "the header's row stays");
  assert.match(over[1], /^ {10}╭─ NEW EPIC STARTED/);

  const bytes = startedBytes(["Refunds", "Tidy the logs"], { quiet: false, env: {} });
  assert.equal(bytes.split("\x07").length - 1, 3, "one bell, and each notification ends in one");
  assert.match(bytes, /New epic started: Refunds/);
  assert.equal(startedBytes(["Refunds"], { quiet: true, env: {} }), "");
  assert.equal(startedBytes([], { quiet: false, env: {} }), "");
});
