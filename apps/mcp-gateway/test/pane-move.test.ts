/**
 * Moving a ticket from the pane: pane/move.ts against a throwaway HTTP server
 * this test starts on a random free port on 127.0.0.1 (never the live one on
 * 7891), and the `M`, number, note, Enter, `y` keys that lead to it. Nothing
 * here reads or writes ~/.tandem, and nothing is moved anywhere real.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, reofferMoves, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { describeMove, epicMovesFor, moveAsks, moveFromPane, notePromptLine, ticketMovesFor, type MoveOption, type MoveTarget } from "../src/pane/move.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const CODE = "MOVECODE";
const COOKIE = "sess-move-0123456789";

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const jsonReply = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** A fake Tandem on a random port: answers each "METHOD /path" from `routes`, records every request with its body. */
async function moveServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const reply = routes[`${req.method} ${req.url}`] ?? jsonReply({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    seen,
    paths: () => seen.map((s) => `${s.method} ${s.path}`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const BASE: Record<string, Reply> = {
  "GET /api/config": jsonReply({ auth: "none", local: true, version: "0.0.0" }),
  [`GET /c/${CODE}`]: {
    status: 200,
    body: "<!doctype html><title>Tandem</title>",
    headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` },
  },
};

const opts = (apiUrl: string, check: () => string[] = () => []) => ({ check, apiUrl, code: CODE, canvasToken: async () => "jwt-move" });
const moveOf = (state: string, label: string): MoveOption => ticketMovesFor(state).find((m) => m.label === label)!;

const STALLED: MoveTarget = { kind: "ticket", id: "t-14", ref: "TDM-14", title: "Refunds", state: "executing", holder: "worker-refunds", minutesHeld: 47, lease: "stalled" };
const FAILED: MoveTarget = { kind: "ticket", id: "t-15", ref: "TDM-15", title: "Invoices", state: "failed" };

// ── the keys ──

function moveState(): PaneState {
  const row = (n: number, state: string, extra: Partial<PaneTicketRow> = {}): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state, epicId: "e-1", hasCheck: false, ...extra });
  const rows = [
    row(13, "executing", { holder: "worker-receipts", minutesHeld: 12, stalled: false }),
    row(14, "executing", { holder: "worker-refunds", minutesHeld: 47, stalled: true }),
    row(15, "failed"),
    row(16, "proposed"),
    row(17, "approved"),
  ];
  return {
    canvas: { name: "Shop", code: CODE, url: "" },
    code: CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 1, proposedTickets: [] },
    working: [
      { taskId: "t-13", ticketId: "TDM-13", title: "Ticket 13", holder: "worker-receipts", minutesHeld: 12, stalled: false },
      { taskId: "t-14", ticketId: "TDM-14", title: "Ticket 14", holder: "worker-refunds", minutesHeld: 47, stalled: true },
    ],
    epics: [{ id: "e-1", title: "Billing", state: "approved", counts: { executing: 2, failed: 1, proposed: 1 }, drained: false }],
    tickets: { epics: [{ id: "e-1", title: "Billing", state: "approved", tickets: rows }], loose: [] },
    fires: [],
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

const k = (c: string): PaneKey => (c.length === 1 ? { name: c.toLowerCase(), sequence: c, ...(c !== c.toLowerCase() ? { shift: true } : {}) } : { name: c });
const press = (ui: PaneUi, ...keys: string[]) => keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, key) => reduceKey(r.ui, k(key)), { ui });

test("the moves offered are the server's matrix, per state; proposed has none", () => {
  const labels = (s: string) => ticketMovesFor(s).map((m) => `${m.label}>${m.to}`);
  // The board's matrix, then the gate's less the row both have (rejected to proposed, offered once).
  assert.deepEqual(labels("approved"), ["start>executing", "send back to proposed>proposed"]);
  assert.deepEqual(labels("executing"), ["mark done>done", "mark failed>failed", "release>approved"]);
  assert.deepEqual(labels("failed"), ["re-queue>approved"]);
  assert.deepEqual(labels("done"), ["reopen to the queue>approved", "reopen to proposed>proposed"]);
  assert.deepEqual(labels("rejected"), ["re-propose>proposed"]);
  assert.deepEqual(labels("proposed"), []);
  assert.deepEqual(labels("constructor"), [], "a state the server does not know has none");
  const epic = (s: string) => epicMovesFor(s).map((m) => `${m.label}>${m.to}`);
  assert.deepEqual(epic("approved"), ["send back to proposed>proposed"]);
  assert.deepEqual(epic("done"), ["reopen>proposed", "retire>rejected"]);
  assert.deepEqual(epic("rejected"), ["re-propose>proposed"]);
  assert.deepEqual(epic("proposed"), []);
});

test("a move asks for a y only where it takes work from an agent, discards a result, or is an epic's", () => {
  const ticket = (state: string, holder?: string): MoveTarget => ({ kind: "ticket", id: "t-1", ref: "TDM-1", title: "T", state, ...(holder ? { holder } : {}) });
  const asks = (t: MoveTarget) => (t.kind === "epic" ? epicMovesFor(t.state) : ticketMovesFor(t.state)).map((m) => moveAsks(t, m));
  // Sent when picked: each has a move that puts it back.
  assert.deepEqual(asks(ticket("approved")), [false, false], "start, send back to proposed");
  assert.deepEqual(asks(ticket("failed")), [false], "re-queue");
  assert.deepEqual(asks(ticket("rejected")), [false], "re-propose");
  assert.deepEqual(asks(ticket("executing", "human")), [false, false, false], "the owner's own claim: done, failed, release");
  // Asked first.
  assert.deepEqual(asks(ticket("executing", "worker-1")), [true, true, true], "an agent holds it");
  assert.deepEqual(asks(ticket("executing")), [true, true, true], "the board did not say who holds it");
  assert.deepEqual(asks(ticket("done")), [true, true], "the result is cleared");
  for (const state of ["approved", "done", "rejected"]) assert.ok(asks({ kind: "epic", id: "e-1", title: "E", state }).every(Boolean), `an epic that is ${state}`);
  // The note prompt says what Enter does.
  assert.match(notePromptLine(ticket("failed"), ticketMovesFor("failed")[0]), /Enter moves it, with or without one\.$/);
  assert.match(notePromptLine(ticket("done"), ticketMovesFor("done")[0]), /Enter with none goes on\.$/);
});

test("M lists the moves and a number sends one at once; n takes a note first; a move that asks waits for y; any other key cancels", () => {
  const board = press(withState(initialUi(), moveState()), "tab").ui;
  const frame = (u: PaneUi, w: number) => renderFrame(moveState(), u, { width: w, height: 30, color: false, frames: true });
  type Sent = { type: string; target: MoveTarget; move: MoveOption; note: string };

  // TDM-15, failed: M then 1 re-queues it. Nothing between the number and the request.
  const failed = press(board, "j", "j", "M").ui;
  assert.match(frame(failed, 80).join("\n"), /Move TDM-15 "Ticket 15", now failed:\n1 re-queue\n1 moves it now · n add a note {2}· any other key cancels$/);
  const requeued = press(failed, "1");
  assert.equal(requeued.ui.mode, "browse");
  const sentNow = requeued.intent as Sent;
  assert.deepEqual([sentNow.type, sentNow.target, sentNow.move.label, sentNow.note], ["move", { ...FAILED, title: "Ticket 15" }, "re-queue", ""]);
  // TDM-17, approved: 1 starts it, 2 sends it back, each at once.
  const approved = press(board, "j", "j", "j", "j", "M").ui;
  assert.match(frame(approved, 80).join("\n"), /1 start · 2 send back to proposed\n1-2 moves it now · n add a note {2}· any other key cancels$/);
  assert.deepEqual([(press(approved, "1").intent as Sent).move.label, (press(approved, "2").intent as Sent).move.label], ["start", "send back to proposed"]);

  // n on the list: the number then opens the note prompt, and Enter sends. n again: no note after all.
  const noting = press(failed, "n").ui;
  assert.deepEqual([noting.mode, noting.moving?.withNote], ["move", true]);
  assert.match(frame(noting, 80).join("\n"), /1 then type the note · n no note {2}· any other key cancels$/);
  assert.equal(press(noting, "n").ui.moving?.withNote, false);
  const typing = press(noting, "1");
  assert.deepEqual([typing.ui.mode, typing.intent], ["prompt", undefined]);
  assert.match(frame(typing.ui, 80).join("\n"), /Enter moves it, with or without one\./);
  const withNote = press(typing.ui, ..."flaky test".split(""), "return");
  assert.deepEqual([withNote.ui.mode, (withNote.intent as Sent).move.label, (withNote.intent as Sent).note], ["browse", "re-queue", "flaky test"]);
  // Esc in the note prompt: nothing.
  assert.deepEqual([press(typing.ui, "escape").ui.mode, press(typing.ui, "escape").intent], ["browse", undefined]);

  // The Board: the epic heading, then TDM-13 (executing, where the selection starts), TDM-14. An agent holds it: the move asks.
  const listed = press(board, "j", "M").ui;
  assert.equal(listed.mode, "move");
  assert.deepEqual(listed.moving?.moves.map((m) => m.label), ["mark done", "mark failed", "release"]);
  for (const w of [80, 140]) for (const u of [listed, failed, noting]) for (const l of frame(u, w)) assert.ok([...l].length <= w, l);
  assert.match(frame(listed, 80).join("\n"), /Move TDM-14 "Ticket 14", now executing:\n1 mark done · 2 mark failed · 3 release\n1-3 then y · n add a note {2}· any other key cancels$/);

  // With no note: the number goes straight to the question.
  const bare = press(listed, "3");
  assert.deepEqual([bare.ui.mode, bare.intent, bare.ui.moving?.chosen?.label, bare.ui.moving?.note], ["move", undefined, "release", ""], "nothing is sent before the y");
  assert.match(frame(bare.ui, 80).join("\n"), /Release TDM-14 "Ticket 14"\?\nThe claim is cleared/);
  // With one: n, the number, the note, Enter, then the question.
  const noted = press(listed, "n", "3", ..."lease dead".split(""), "return");
  assert.deepEqual([noted.ui.mode, noted.intent], ["move", undefined], "Enter asks before anything is sent");
  const asked = frame(noted.ui, 80).join("\n");
  assert.match(asked, /Release TDM-14 "Ticket 14"\?\nNote: "lease dead"\n/);
  assert.match(asked, /worker-refunds has held it for 47m and is stalled/);
  assert.match(asked, /y moves it {2}· any other key cancels$/);
  const sent = press(noted.ui, "y").intent as Sent;
  assert.deepEqual([sent.type, sent.target, sent.move.label, sent.note], ["move", { ...STALLED, title: "Ticket 14" }, "release", "lease dead"]);

  // A live claim says so.
  const live = press(board, "M", "3").ui;
  assert.match(frame(live, 80).join("\n"), /Still live: worker-receipts has held it for 12m/);
  // Any other key cancels, at the list and at the question (n too, there); a number past the list cancels too.
  for (const other of ["escape", "return", "q", "M"]) assert.deepEqual([press(listed, other).ui.mode, press(listed, other).intent], ["browse", undefined], other);
  for (const other of ["n", "escape", "return", "q", "M"]) assert.deepEqual([press(noted.ui, other).ui.mode, press(noted.ui, other).intent], ["browse", undefined], other);
  assert.equal(press(listed, "4").ui.mode, "browse");
  assert.equal(press(listed, "y").intent, undefined, "y on the list picks nothing");

  // A proposed ticket: no move, and why.
  const proposed = press(board, "j", "j", "j", "M").ui;
  assert.deepEqual([proposed.mode, proposed.moving?.moves.length], ["move", 0]);
  assert.match(frame(proposed, 80).join("\n"), /TDM-16 is proposed: no move takes it out/);
  assert.equal(press(proposed, "1").ui.mode, "browse");
  assert.equal(press(proposed, "n").ui.mode, "browse", "with no move, n closes it as any key does");
  // Working: the selected row's ticket. An epic heading, and a blocked pane: nothing.
  assert.equal(press(withState(initialUi(), moveState()), "tab", "tab", "M").ui.moving?.target.id, "t-13");
  // The epic heading: the epic's moves, with its approved tickets counted.
  const epicMoves = press(board, "k", "M").ui.moving;
  assert.deepEqual([epicMoves?.target.kind, epicMoves?.target.approved, epicMoves?.moves.map((m) => m.label)], ["epic", 1, ["send back to proposed"]]);
  // An epic's move asks: the number is not the last key.
  const epicAsked = press(board, "k", "M", "1");
  assert.deepEqual([epicAsked.ui.mode, epicAsked.intent, epicAsked.ui.moving?.chosen?.label], ["move", undefined, "send back to proposed"]);
  assert.equal((press(epicAsked.ui, "y").intent as { type: string }).type, "move");
  const blocked = withState(initialUi({ answerBlocked: "stdin is not a terminal" }), moveState());
  assert.equal(press(blocked, "tab", "j", "M").ui.mode, "browse");
  assert.doesNotMatch(frame(press(blocked, "tab", "j").ui, 80).join("\n"), /M move/);
  assert.match(frame(press(board, "j").ui, 80).join("\n"), /M move/);
  assert.doesNotMatch(frame(press(board, "j", "j", "j").ui, 80).join("\n"), /M move/, "not on a proposed ticket");
});

test("release and re-queue post {to, note} to /move after a fresh read, with the owner cookie and no agent header", async () => {
  const srv = await moveServer({
    ...BASE,
    "GET /api/canvas/actions/t-14": jsonReply({ action: { id: "t-14", state: "executing", claimedBy: "worker-refunds" } }),
    "POST /api/canvas/actions/t-14/move": jsonReply({ action: { id: "t-14", state: "approved" } }),
    "GET /api/canvas/actions/t-15": jsonReply({ action: { id: "t-15", state: "failed" } }),
    "POST /api/canvas/actions/t-15/move": jsonReply({ action: { id: "t-15", state: "approved" } }),
  });
  try {
    const released = await moveFromPane(STALLED, moveOf("executing", "release"), "  lease dead \x1b ", opts(srv.apiUrl));
    assert.equal(released.moved, true);
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /api/canvas/actions/t-14", `GET /c/${CODE}`, "POST /api/canvas/actions/t-14/move"]);
    const post = srv.seen[3];
    assert.deepEqual(JSON.parse(post.body), { to: "approved", note: "lease dead" }, "the body MoveAction decodes");
    assert.equal(post.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(post.headers.authorization, "Bearer jwt-move");
    assert.equal(post.headers["x-tandem-agent"], undefined);
    assert.ok(!JSON.stringify(released).includes(COOKIE));
    assert.equal(describeMove(released), 'Released TDM-14 "Refunds": back in the ready queue. Your note: "lease dead"');

    const requeued = await moveFromPane(FAILED, moveOf("failed", "re-queue"), "", opts(srv.apiUrl));
    assert.equal(describeMove(requeued), 'Re-queued TDM-15 "Invoices": back in the ready queue.');
    assert.deepEqual(JSON.parse(srv.seen[7].body), { to: "approved" }, "no note: no note field");
    assert.equal(srv.seen[7].path, "/api/canvas/actions/t-15/move");
  } finally {
    await srv.close();
  }
});

test("no request when the terminal check refuses; a ticket that moved or changed hands is not moved; the server's refusal is the footer", async () => {
  const srv = await moveServer(BASE);
  try {
    const out = await moveFromPane(STALLED, moveOf("executing", "release"), "", opts(srv.apiUrl, () => ["it is running inside a Claude Code session"]));
    assert.equal(describeMove(out), "Not moved: it is running inside a Claude Code session.");
    assert.deepEqual(srv.paths(), []);
  } finally {
    await srv.close();
  }
  for (const [action, said] of [
    [{ state: "approved" }, 'Not moved: it is "approved" now, not "executing": nothing was moved. Its moves now are below.'],
    [{ state: "executing", claimedBy: "worker-2" }, "Not moved: worker-2 holds it now, not worker-refunds: nothing was moved. Its moves now are below."],
  ] as const) {
    const moved = await moveServer({ ...BASE, "GET /api/canvas/actions/t-14": jsonReply({ action: { id: "t-14", ...action } }) });
    try {
      assert.equal(describeMove(await moveFromPane(STALLED, moveOf("executing", "release"), "", opts(moved.apiUrl))), said);
      assert.deepEqual(moved.paths(), ["GET /api/config", "GET /api/canvas/actions/t-14"], "no cookie fetched, no move sent");
    } finally {
      await moved.close();
    }
  }
  const refused = await moveServer({
    ...BASE,
    "GET /api/canvas/actions/t-15": jsonReply({ action: { id: "t-15", state: "failed" } }),
    "POST /api/canvas/actions/t-15/move": jsonReply({ error: 'a task in "approved" cannot be moved to "approved"', state: "approved", moves: [] }, 400),
  });
  try {
    const out = await moveFromPane(FAILED, moveOf("failed", "re-queue"), "", opts(refused.apiUrl));
    assert.equal(describeMove(out), 'Not moved: the server said: a task in "approved" cannot be moved to "approved". Its moves now are below.');
  } finally {
    await refused.close();
  }
});

const EPIC: MoveTarget = { kind: "epic", id: "e-1", title: "Billing", state: "approved", approved: 3 };
const APPROVED: MoveTarget = { kind: "ticket", id: "t-17", ref: "TDM-17", title: "Receipts", state: "approved" };

test("an epic goes back through /epics/{id}/move with {to, reason}, and the footer counts the tickets that left the queue", async () => {
  const srv = await moveServer({
    ...BASE,
    "GET /api/canvas/actions/e-1": jsonReply({ action: { id: "e-1", type: "epic", state: "approved" } }),
    "POST /api/canvas/epics/e-1/move": jsonReply({
      action: { id: "e-1", state: "proposed" },
      moved: true,
      unapproved: [{ id: "t-17", ticketId: "TDM-17", state: "proposed" }, { id: "t-18", ticketId: "TDM-18", state: "proposed" }],
      unapprovedCount: 2,
    }),
    "GET /api/canvas/actions/t-17": jsonReply({ action: { id: "t-17", state: "approved" } }),
    "POST /api/canvas/tasks/t-17/move": jsonReply({ action: { id: "t-17", state: "proposed" }, moved: true }),
  });
  try {
    const out = await moveFromPane(EPIC, epicMovesFor("approved")[0], "Scope is wrong: refunds first.", opts(srv.apiUrl));
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /api/canvas/actions/e-1", `GET /c/${CODE}`, "POST /api/canvas/epics/e-1/move"]);
    assert.deepEqual(JSON.parse(srv.seen[3].body), { to: "proposed", reason: "Scope is wrong: refunds first." }, "the body MoveEpic decodes");
    assert.equal(srv.seen[3].headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(srv.seen[3].headers["x-tandem-agent"], undefined);
    assert.equal(
      describeMove(out),
      'Sent epic "Billing" back to proposed. 2 tickets left the ready queue: TDM-17 and TDM-18. Your reason: "Scope is wrong: refunds first."'
    );

    const ticket = await moveFromPane(APPROVED, moveOf("approved", "send back to proposed"), "", opts(srv.apiUrl));
    assert.equal(srv.seen[7].path, "/api/canvas/tasks/t-17/move", "a ticket's gate move goes to MoveTask");
    assert.deepEqual(JSON.parse(srv.seen[7].body), { to: "proposed" });
    assert.equal(describeMove(ticket), 'Sent TDM-17 "Receipts" back to proposed: it waits on you again.');
  } finally {
    await srv.close();
  }
});

test("a refused move offers the moves of the state the server names, with the refusal above them", async () => {
  const srv = await moveServer({
    ...BASE,
    "GET /api/canvas/actions/e-1": jsonReply({ action: { id: "e-1", state: "approved" } }),
    "POST /api/canvas/epics/e-1/move": jsonReply(
      { error: "epic_move_illegal", message: 'an epic in "done" cannot be moved to "proposed"', state: "done", moves: [{ to: "proposed", label: "re-open" }, { to: "rejected", label: "retire" }] },
      400
    ),
  });
  try {
    const out = await moveFromPane(EPIC, epicMovesFor("approved")[0], "", opts(srv.apiUrl));
    assert.deepEqual(out.now, { state: "done" });
    const notice = describeMove(out);
    assert.equal(notice, 'Not moved: the server said: an epic in "done" cannot be moved to "proposed". Its moves now are below.');
    const ui = reofferMoves(withState(initialUi(), moveState()), EPIC, out.now!);
    assert.deepEqual([ui.mode, ui.moving?.target.state, ui.moving?.moves.map((m) => m.label)], ["move", "done", ["reopen", "retire"]]);
    const text = renderFrame(moveState(), ui, { width: 80, height: 30, color: false, frames: true, notice }).join("\n");
    assert.match(text, /moves now are below\.\nMove epic "Billing", now done:\n1 reopen · 2 retire\n1-2 then y · n add a note/);
    // Not in browse (the owner is typing something else): nothing is offered over it.
    const typing = press(withState(initialUi(), moveState()), "tab", "/").ui;
    assert.equal(reofferMoves(typing, EPIC, out.now!), typing);
  } finally {
    await srv.close();
  }
});
