/**
 * Held-back tickets of one epic are ONE decision in the pane: one card for the
 * epic, and `y` on it approves the epic (the server then releases every
 * proposed ticket under it). A held-back ticket under no epic keeps its own
 * card. In the epic's plan, `A` approves one ticket by itself.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { approveQuestion } from "../src/pane/approve.js";
import { boardHint } from "../src/pane/index.js";
import { approveTarget, initialUi, reduceKey, rejectTarget, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { approvalRows, boardRowKey, boardRows, heldEntries, renderPane } from "../src/pane/render.js";
import { proposedTicketsOf, type PaneState, type PaneTicketRow } from "../src/pane/state.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

const EPIC = "epic-deploy";
const REFS = ["TDM-29", "TDM-30", "TDM-31", "TDM-32", "TDM-33", "TDM-34"];

/** An approved epic with six tickets still proposed and held back under it, and one held-back ticket under no epic. */
function state(extra: { loose?: boolean } = { loose: true }): PaneState {
  const under = REFS.map((ref, i) => ({ id: `t-${i}`, ticketId: ref, title: `Deployment ticket ${i + 1}`, body: "Surface: cloud.", held: true as const, epicId: EPIC }));
  const rows: PaneTicketRow[] = under.map((t) => ({ id: t.id, ticketId: t.ticketId, title: t.title, state: "proposed", epicId: EPIC, requiresApproval: true as const, hasCheck: false }));
  const loose = extra.loose ? [{ id: "t-loose", ticketId: "TDM-60", title: "Card payments", body: "Take card payments.", held: true as const }] : [];
  return {
    canvas: { name: "Dreamscale", code: "HELD0002", url: "" },
    code: "HELD0002",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: under.length + loose.length, proposedTickets: [...under, ...loose] },
    working: [],
    epics: [{ id: EPIC, title: "Deployments: scheduled policy runs", state: "approved", counts: { proposed: 6 }, drained: false }],
    tickets: {
      epics: [{ id: EPIC, title: "Deployments: scheduled policy runs", state: "approved", tickets: rows, intro: "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule." }],
      loose: [],
    },
    fires: [],
    problems: [],
    readAt: "2026-12-02T17:00:00Z",
  } as unknown as PaneState;
}

test("six held-back tickets under one epic are one entry and one card; a held-back ticket under no epic keeps its own", () => {
  const s = state();
  const entries = heldEntries(s);
  assert.deepEqual(entries.map((e) => e.kind), ["epic", "ticket"]);
  assert.equal(entries[0].kind === "epic" && entries[0].group.tickets.length, 6);

  const text = renderPane(s, { width: 100, now: Date.parse(s.readAt) }).join("\n");
  assert.match(text, /Waiting on you +1 plan with 6 held back · 1 held back/);
  assert.match(text, /PLAN DECISION 1 of 2 +Deployments: scheduled policy runs/);
  assert.match(text, /6 tickets held back before any work · the epic is approved/);
  assert.match(text, /WHAT IT DOES\n.*A customer sets up a deployment in the console/);
  for (const ref of REFS) assert.match(text, new RegExp(`${ref} +Deployment ticket`), `${ref} has its line`);
  assert.equal((text.match(/its proposer asked/g) ?? []).length, 6, "each ticket says why it waits");
  assert.match(text, /y {2}APPROVE THE PLAN/);
  assert.doesNotMatch(text, /REJECT/, "rejecting is per ticket, in the plan");

  // The second card is the loose ticket's own.
  const ui = press(withState(initialUi(), s), "right").ui;
  const second = renderPane(s, { width: 100, now: Date.parse(s.readAt), card: ui.card }).join("\n");
  assert.match(second, /PLAN DECISION 2 of 2 +TDM-60 Card payments/);
});

test("two held-back tickets are needed for a group: one under an epic keeps its own card", () => {
  const s = state({ loose: false });
  s.waitingOnYou.proposedTickets = s.waitingOnYou.proposedTickets!.slice(0, 1);
  assert.deepEqual(heldEntries(s).map((e) => e.kind), ["ticket"]);
});

test("y on the epic's card asks, naming the tickets it releases, and a second y approves the EPIC", () => {
  const s = state();
  const ui = withState(initialUi(), s);
  const asked = press(ui, "y");
  assert.equal(asked.ui.mode, "approve");
  assert.equal(asked.intent, undefined, "nothing is sent on the first y");
  const target = { kind: "epic" as const, id: EPIC, title: "Deployments: scheduled policy runs", proposed: 6, refs: REFS };
  assert.deepEqual(asked.ui.approving, target);
  assert.match(approveQuestion(target), /It releases its 6 proposed tickets: TDM-29, TDM-30, TDM-31, TDM-32, TDM-33, TDM-34\./);
  assert.deepEqual(press(asked.ui, "y").intent, { type: "approve", target });
  // Any other key cancels, and n on this card does nothing.
  assert.equal(press(asked.ui, "x").intent, undefined);
  assert.equal(press(ui, "n").ui.mode, "browse");
  assert.equal(press(ui, "n").intent, undefined);
});

test("i on the epic's card opens its plan; there A on the plan approves the epic again, and A on one open ticket approves that ticket", () => {
  const s = state();
  const opened = press(withState(initialUi(), s), "i");
  assert.deepEqual(opened.intent, { type: "plan", epicId: EPIC });
  assert.equal(opened.ui.plan?.epicId, EPIC);
  const again = approveTarget(opened.ui);
  assert.equal(again?.kind, "epic");
  assert.equal(again?.kind === "epic" && again.proposed, 6);

  // One of its tickets open in full: A is that ticket alone.
  const one = { ...opened.ui, plan: { ...opened.ui.plan!, open: "t-2" } };
  assert.deepEqual(approveTarget(one), { kind: "ticket", id: "t-2", ref: "TDM-31", title: "Deployment ticket 3" });
});

test("X does nothing on the epic's card: a plan is rejected one ticket at a time", () => {
  const s = state({ loose: false });
  const ui = withState(initialUi(), s);
  assert.equal(rejectTarget(ui), undefined);
  assert.equal(press(ui, "X").ui.mode, "browse");
});

// ── A on the Board, and the owner's proposed todos ──

/** A board with an approved epic holding one proposed ticket, one done ticket, a ticket under a proposed epic, and a proposed todo. */
function boardState(): PaneState {
  const row = (id: string, ref: string, st: string, epicId?: string): PaneTicketRow => ({ id, ticketId: ref, title: `Ticket ${ref}`, state: st, ...(epicId ? { epicId } : {}), hasCheck: false }) as PaneTicketRow;
  return {
    canvas: { name: "Board", code: "HELD0003", url: "" },
    code: "HELD0003",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: 1,
      proposedTasks: 2,
      proposedTickets: [
        { id: "a-1", ticketId: "TDM-1", title: "Ticket TDM-1", epicId: "e-ok" },
        { id: "todo-1", ticketId: "TDM-9", title: "Ship the fixes", yours: true },
      ],
    },
    working: [],
    epics: [
      { id: "e-ok", title: "Approved epic", state: "approved", counts: { proposed: 1, done: 1 }, drained: false },
      { id: "e-new", title: "Proposed epic", state: "proposed", counts: { proposed: 1 }, drained: false },
    ],
    tickets: {
      epics: [
        { id: "e-ok", title: "Approved epic", state: "approved", tickets: [row("a-1", "TDM-1", "proposed", "e-ok"), row("a-2", "TDM-2", "done", "e-ok")] },
        { id: "e-new", title: "Proposed epic", state: "proposed", tickets: [row("n-1", "TDM-3", "proposed", "e-new")] },
      ],
      loose: [],
    },
    todos: [row("todo-1", "TDM-9", "proposed"), row("todo-2", "TDM-10", "approved")],
    fires: [],
    problems: [],
    readAt: "2026-12-02T17:00:00Z",
  } as unknown as PaneState;
}

/** The Board focused, the selection moved to the row of `id`. */
function onBoardRow(s: PaneState, id: string): PaneUi {
  let ui: PaneUi = { ...withState(initialUi(), s), section: "board" };
  ui = withState(ui, s);
  const row = boardRows(ui.board).find((r) => r.kind === "ticket" && r.id === id);
  assert.ok(row, `${id} is a Board row`);
  return { ...ui, boardKey: boardRowKey(row) };
}

test("on the Board, A asks to approve the selected proposed ticket: a todo an agent proposed for the owner, or an approved epic's ticket", () => {
  const s = boardState();
  const todo = onBoardRow(s, "todo-1");
  assert.deepEqual(approveTarget(todo), { kind: "ticket", id: "todo-1", ref: "TDM-9", title: "Ticket TDM-9" });
  const asked = press(todo, "A");
  assert.equal(asked.ui.mode, "approve");
  assert.deepEqual(press(asked.ui, "y").intent, { type: "approve", target: { kind: "ticket", id: "todo-1", ref: "TDM-9", title: "Ticket TDM-9" } });
  assert.match(boardHint(todo), /A approve/);

  assert.deepEqual(approveTarget(onBoardRow(s, "a-1")), { kind: "ticket", id: "a-1", ref: "TDM-1", title: "Ticket TDM-1" });
});

test("on the Board, A does nothing on a ticket that is not proposed, or one a proposed epic covers", () => {
  const s = boardState();
  for (const id of ["a-2", "todo-2", "n-1"]) {
    const ui = onBoardRow(s, id);
    assert.equal(approveTarget(ui), undefined, id);
    assert.equal(press(ui, "A").ui.mode, "browse", id);
    assert.doesNotMatch(boardHint(ui), /A approve/, id);
  }
});

test("a proposed ticket assigned to the owner is a row under Waiting on you, said to be for him, and A approves it there", () => {
  const s = boardState();
  const text = renderPane(s, { width: 100, now: Date.parse(s.readAt) }).join("\n");
  assert.match(text, /Waiting on you +1 epic to approve · 2 tasks to approve/);
  assert.match(text, /todo +TDM-9 +Ship the fixes +for you/);
  const rows = approvalRows(s);
  const at = rows.findIndex((r) => r.kind === "ticket" && r.id === "todo-1");
  const ui = { ...withState(initialUi(), s), selected: at };
  assert.deepEqual(approveTarget(ui), { kind: "ticket", id: "todo-1", ref: "TDM-9", title: "Ship the fixes", yours: true });
});

test("the board read lists the owner's proposed tickets with the agents', and leaves his approved ones out", () => {
  const listed = proposedTicketsOf(
    [
      { id: "a-1", ticketId: "TDM-1", state: "proposed", payload: { title: "Agent work" } },
      { id: "h-1", ticketId: "TDM-9", state: "proposed", payload: { title: "Ship it", assignee: "human", requiresApproval: true, epicId: "e-ok" } },
      { id: "h-2", ticketId: "TDM-10", state: "approved", payload: { title: "Call the bank", assignee: "human" } },
    ],
    [{ id: "e-ok", title: "E", state: "approved", counts: {}, drained: false }]
  );
  assert.deepEqual(listed, [
    { id: "a-1", ticketId: "TDM-1", title: "Agent work" },
    { id: "h-1", ticketId: "TDM-9", title: "Ship it", held: true, epicId: "e-ok", yours: true },
  ]);
});
