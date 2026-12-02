/**
 * When the live pane reads again what is open in full (pane/reread.ts): only
 * after a board read that shows the server wrote it. Before this the 15 s
 * safety read re-read the open ticket every time, finished or not, and went on
 * through 401s once the canvas token ran out. Fake timers, a fake gateway:
 * nothing is requested and no real time passes.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Gateway } from "../src/gateway.js";
import { PANE_SAFETY_MS } from "../src/pane/live.js";
import { createReread, planStamp, rereadWanted, ticketStamp, type RereadTimers } from "../src/pane/reread.js";
import { loadTicket, ticketsOf, type PaneState } from "../src/pane/state.js";

/** A clock the test moves: timers fire in order as `advance` passes them. */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: RereadTimers = {
    setTimeout: (fn, ms) => {
      due.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (h) => void due.delete(h as number),
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      due.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  return { timers, advance, pending: () => due.size };
}

const EPIC = { id: "e-1", title: "Billing", state: "approved", counts: {}, drained: false };

/** A board read: one epic with `tasks` under it. A new object every call, as every board read is. */
function board(tasks: { id: string; ticket: number; state: string; updatedAt: string; title?: string }[], epicState = "approved"): PaneState {
  const raw = tasks.map((t) => ({ id: t.id, ticketId: `TDM-${t.ticket}`, ticket: t.ticket, state: t.state, updatedAt: t.updatedAt, payload: { title: t.title ?? `Ticket ${t.ticket}`, body: "x", epicId: "e-1" } }));
  const epics = [{ ...EPIC, state: epicState }];
  return { tickets: ticketsOf(raw, epics, [], []) } as unknown as PaneState;
}

/** The pane's loop for one open ticket: each board read is handed to the re-read with the one before it. */
function paneWith(id: string, read: (id: string) => void) {
  const clock = fakeTimers();
  const reread = createReread({ read, delayMs: 300, timers: clock.timers });
  return {
    clock,
    reread,
    /** A board read lands (the safety read, or a server event), then the time to the next safety read passes. */
    boardRead(next: PaneState | null, retry = false) {
      reread.refresh(id, ticketStamp(next, id), retry);
      clock.advance(PANE_SAFETY_MS);
    },
  };
}

test("a finished ticket left open in full is read once, not on every 15 s safety read", () => {
  const reads: string[] = [];
  const pane = paneWith("t-4", (id) => reads.push(id));
  const done = () => board([{ id: "t-4", ticket: 4, state: "done", updatedAt: "2026-11-30T22:20:00Z" }]);
  // Opening it reads it (the pane's own read, not counted here) for what the board says now.
  pane.reread.prime("t-4", ticketStamp(done(), "t-4"));
  // A day of safety reads, each a fresh object saying the same: nothing more is asked of the server.
  for (let i = 0; i < 5760; i++) pane.boardRead(done());
  assert.deepEqual(reads, []);
  assert.equal(pane.clock.pending(), 0);
  // Sent back for rework: the server wrote it, so it is read again, once.
  pane.boardRead(board([{ id: "t-4", ticket: 4, state: "approved", updatedAt: "2026-12-01T09:00:00Z" }]));
  assert.deepEqual(reads, ["t-4"]);
  // A ticket followed without a prime (an open path that did not say) costs one read, then none.
  const late = paneWith("t-4", (id) => reads.push(id));
  for (let i = 0; i < 10; i++) late.boardRead(done());
  assert.deepEqual(reads, ["t-4", "t-4"]);
});

test("after a 401 the read is not repeated: the refusal is kept, and no board read asks again until the ticket is written", async () => {
  // The gateway's own words for an expired canvas token, and for a ticket that is gone.
  const expired: Gateway = { get: async () => { throw new Error('Your canvas session token has expired (401). Tokens are time-limited — call `canvas_connect` with code "GDPD7WPR" again to get a fresh token, then retry this operation. (GET /api/canvas/actions/t-4)'); } } as unknown as Gateway;
  const gone: Gateway = { get: async () => { throw new Error('GET /api/canvas/actions/t-4 failed: 404 {"error":"task_not_found"}'); } } as unknown as Gateway;
  const down: Gateway = { get: async () => { throw new Error("fetch failed"); } } as unknown as Gateway;
  assert.deepEqual([(await loadTicket(expired, "t-4")).ok, (await loadTicket(expired, "t-4") as { refused?: true }).refused], [false, true]);
  assert.equal((await loadTicket(gone, "t-4") as { refused?: true }).refused, true);
  assert.equal((await loadTicket(down, "t-4") as { refused?: true }).refused, undefined, "a server that is down is not a refusal");

  let requests = 0;
  const pane = paneWith("t-4", () => void requests++);
  const executing = () => board([{ id: "t-4", ticket: 4, state: "executing", updatedAt: "2026-12-01T22:00:00Z" }]);
  pane.boardRead(executing());
  assert.equal(requests, 1, "the one read, which the server answers 401");
  // The token is gone: the board cannot be read either, or it still shows the last rows. Neither asks again,
  // and a refused read is not one the pane retries (index.ts passes retry only for a failure that is not a refusal).
  for (let i = 0; i < 100; i++) pane.boardRead(i % 2 ? executing() : null);
  assert.equal(requests, 1);
  // A read that failed because the server was down IS tried again, on each board read that has the ticket, until one works.
  pane.boardRead(executing(), true);
  pane.boardRead(null, true);
  assert.equal(requests, 2);
});

test("a ticket in flight is read again when the server writes it, once per burst of changes", () => {
  const reads: string[] = [];
  const clock = fakeTimers();
  const reread = createReread({ read: (id) => reads.push(id), delayMs: 300, timers: clock.timers });
  const at = (updatedAt: string, state = "executing") => ticketStamp(board([{ id: "t-7", ticket: 7, state, updatedAt }]), "t-7");
  // The row by its ticket ref too: the app chart view opens a ticket by ref.
  assert.equal(ticketStamp(board([{ id: "t-7", ticket: 7, state: "executing", updatedAt: "a" }]), "TDM-7"), at("a"));
  reread.prime("t-7", at("12:00"));
  assert.equal(reread.refresh("t-7", at("12:00")), false, "nothing written: no read");
  // A progress note, then a completion 100 ms later: one read, after the second.
  assert.equal(reread.refresh("t-7", at("12:01")), true);
  clock.advance(100);
  assert.equal(reread.refresh("t-7", at("12:02", "done")), true);
  clock.advance(299);
  assert.deepEqual(reads, []);
  clock.advance(1);
  assert.deepEqual(reads, ["t-7"]);
  // stop() drops a read not yet made (the pane closing, another board).
  reread.refresh("t-7", at("12:03", "approved"));
  reread.stop();
  clock.advance(1000);
  assert.deepEqual(reads, ["t-7"]);
  // A row that is gone is not read: the read would answer 404.
  assert.equal(rereadWanted(at("12:03"), undefined), false);
});

test("an open plan is read again when its epic or one of its tickets was written, and not on a board read that says the same", () => {
  const a = () => board([{ id: "t-1", ticket: 1, state: "approved", updatedAt: "1" }, { id: "t-2", ticket: 2, state: "approved", updatedAt: "1" }]);
  assert.equal(rereadWanted(planStamp(a(), "e-1"), planStamp(a(), "e-1")), false);
  const claimed = board([{ id: "t-1", ticket: 1, state: "executing", updatedAt: "2" }, { id: "t-2", ticket: 2, state: "approved", updatedAt: "1" }]);
  assert.equal(rereadWanted(planStamp(a(), "e-1"), planStamp(claimed, "e-1")), true);
  const added = board([{ id: "t-1", ticket: 1, state: "approved", updatedAt: "1" }, { id: "t-2", ticket: 2, state: "approved", updatedAt: "1" }, { id: "t-3", ticket: 3, state: "proposed", updatedAt: "3" }]);
  assert.equal(rereadWanted(planStamp(a(), "e-1"), planStamp(added, "e-1")), true);
  const rejected = board([{ id: "t-1", ticket: 1, state: "approved", updatedAt: "1" }, { id: "t-2", ticket: 2, state: "approved", updatedAt: "1" }], "rejected");
  assert.equal(rereadWanted(planStamp(a(), "e-1"), planStamp(rejected, "e-1")), true);
  assert.equal(planStamp(a(), "e-none"), undefined);
  assert.equal(rereadWanted(planStamp(a(), "e-1"), planStamp(null, "e-1")), false);
});
