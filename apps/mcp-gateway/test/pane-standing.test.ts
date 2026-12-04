/**
 * The words the pane shows for where work stands. The server's `approved` is
 * said as what it means: a ticket is `ready` (an agent can take it now),
 * `waits on TDM-n` (its `After:` lines name a ticket that is not done),
 * `blocked by TDM-n` (one that never will be), or `todo` (the owner's own);
 * an epic is `in motion`, `ready` or `finished`. Every other state keeps the
 * server's word.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { boardModel, epicStanding, renderPane, renderTicketView, standingOf } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const row = (n: number, state: string, epicId: string | undefined, after?: string[]): PaneTicketRow =>
  ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state, ...(epicId ? { epicId } : {}), hasCheck: false, ...(after ? { after } : {}) }) as PaneTicketRow;

function standingState(): PaneState {
  const epics = [
    {
      id: "e-run",
      title: "Fleet history",
      state: "approved",
      tickets: [
        row(51, "done", "e-run"),
        row(52, "executing", "e-run"),
        row(53, "approved", "e-run"),
        row(54, "approved", "e-run", ["TDM-53"]),
        row(55, "approved", "e-run", ["TDM-52", "TDM-53"]),
        row(56, "approved", "e-run", ["TDM-51"]),
        row(57, "approved", "e-run", ["TDM-70"]),
        row(58, "approved", "e-run", ["TDM-99"]),
      ],
    },
    { id: "e-gate", title: "Decision gate", state: "approved", tickets: [row(60, "done", "e-gate")] },
    { id: "e-bill", title: "Billing", state: "approved", tickets: [row(61, "approved", "e-bill"), row(62, "approved", "e-bill", ["TDM-61"])] },
    { id: "e-ask", title: "Exports", state: "proposed", tickets: [row(63, "proposed", "e-ask")] },
    { id: "e-old", title: "Old plan", state: "rejected", tickets: [row(70, "rejected", "e-old")] },
  ];
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 0 },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: {}, drained: e.id === "e-gate" })),
    tickets: { epics, loose: [] },
    todos: [{ ...row(80, "approved", undefined), title: "Call the bank" }, { ...row(81, "executing", undefined), holder: "human" }],
    fires: [],
    problems: [],
    readAt: "2026-12-03T18:00:00Z",
  } as unknown as PaneState;
}

test("an approved ticket is ready, waits on what its After: lines name, or is blocked by what can never finish; a todo is a todo", () => {
  const model = boardModel(standingState());
  const run = model.epics.find((e) => e.id === "e-run")!;
  const words = Object.fromEntries(run.tickets.map((t) => [t.ticketId, standingOf(t).word]));
  assert.deepEqual(words, {
    "TDM-51": "done",
    "TDM-52": "executing",
    "TDM-53": "ready",
    "TDM-54": "waits on TDM-53",
    "TDM-55": "waits on TDM-52 +1",
    "TDM-56": "ready",
    "TDM-57": "blocked by TDM-70",
    "TDM-58": "blocked by TDM-99",
  });
  // The server's word stays on the row: only what is shown changes.
  assert.ok(run.tickets.every((t) => t.state !== "ready"));
  assert.deepEqual(run.tickets.find((t) => t.ticketId === "TDM-55")?.waits, { kind: "held", refs: ["TDM-52", "TDM-53"] });
  // A row nothing holds back is the row as it was read: no copy, no field.
  assert.equal(run.tickets.find((t) => t.ticketId === "TDM-53")?.waits, undefined);
  const read = standingState();
  assert.equal(boardModel(read).epics.find((e) => e.id === "e-gate")!.tickets, read.tickets!.epics[1].tickets, "an epic with no ticket waiting keeps the list it was read with");
  // The colours: ready is the approved state's, waiting is dim, blocked asks for a look.
  assert.deepEqual([standingOf(run.tickets[2]).tone, standingOf(run.tickets[3]).tone, standingOf(run.tickets[6]).tone], ["approved", "dim", "ask"]);
  // The owner's own task: approved, it is a todo, since no agent takes it. Any other state keeps its word.
  assert.deepEqual([standingOf(model.todos![0], true).word, standingOf(model.todos![1], true).word], ["todo", "executing"]);
  // A state the pane does not know is printed as sent, with no colour.
  assert.deepEqual(standingOf({ state: "parked" }), { word: "parked", group: "parked" });
});

test("an approved epic's heading says what is happening: in motion, ready or finished; the other states keep the server's word", () => {
  const model = boardModel(standingState());
  const words = Object.fromEntries(model.epics.map((e) => [e.title, epicStanding(e).word]));
  assert.deepEqual(words, { "Fleet history": "in motion", "Decision gate": "finished", Billing: "ready", Exports: "proposed", "Old plan": "rejected" });
});

test("the Board draws the words: the rows, the epic headings and the counts; no row or heading says approved", () => {
  const s = standingState();
  for (const width of [60, 100]) {
    const lines = renderPane(s, { width, height: 60, section: "board", color: false, now: Date.parse(s.readAt) });
    for (const l of lines) assert.ok([...l].length <= width, `over ${width}: ${l}`);
    const text = lines.join("\n");
    assert.match(text, /▾ Fleet history {2}in motion/);
    assert.match(text.replace(/\n {4}/g, " · "), /2 ready · 2 waiting · 2 blocked · 1 executing · 1 done/);
    assert.match(text, /TDM-53 {2}● ready +Ticket 53/);
    assert.match(text, /TDM-54 {2}● waits on TDM-53 +Ticket 54/);
    assert.match(text, /TDM-55 {2}● waits on TDM-52 \+1 +Ticket 55/);
    assert.match(text, /TDM-57 {2}● blocked by TDM-70 +Ticket 57/);
    assert.match(text, /□ TDM-80 {2}● todo +Call the bank/);
    assert.match(text, /▹ Decision gate {2}finished {2}1\/1/);
    assert.match(text, /Billing {2}ready/);
    assert.match(text, /Exports {2}proposed/);
    assert.doesNotMatch(text, /approved/, "the word is nowhere on the Board");
  }
  // Without the focus, the summary's counts use the same words.
  const summary = renderPane(s, { width: 100, color: false, now: Date.parse(s.readAt) }).join("\n");
  assert.match(summary.replace(/\n {6}/g, " · "), /Fleet history(  | · )2 ready · 2 waiting · 2 blocked · 1 executing · 1 done/);
  assert.match(summary, /Billing {2}1 ready · 1 waiting/);
});

test("a ticket open in full says the same word as its row, in capitals", () => {
  const model = boardModel(standingState());
  const run = model.epics.find((e) => e.id === "e-run")!;
  const head = (t: PaneTicketRow, todo = false) => renderTicketView(t, undefined, { width: 80, color: false, ...(todo ? { todo } : {}) })[0];
  assert.match(head(run.tickets[2]), /TDM-53 {2}READY$/);
  assert.match(head(run.tickets[3]), /TDM-54 {2}WAITS ON TDM-53$/);
  assert.match(head(run.tickets[6]), /TDM-57 {2}BLOCKED BY TDM-70$/);
  assert.match(head(run.tickets[1]), /TDM-52 {2}EXECUTING$/);
  assert.match(head(model.todos![0], true), /TDM-80 {2}TODO$/);
});
