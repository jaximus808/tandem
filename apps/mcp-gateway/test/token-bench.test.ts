/**
 * TDM-90 — the token bench's harness. The token loop keeps or throws out a
 * change on these numbers, so the numbers themselves must be trustworthy:
 *
 *   1. the same fixtures give the same numbers, twice in one process;
 *   2. a fixture change moves the number (the harness measures what it reads);
 *   3. every call reached a real answer: no request the fake API could not
 *      serve, and no call that came back as the server's error payload.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_FIXTURES,
  estTokens,
  formatTable,
  runTokenBench,
  type BenchFixtures,
} from "../src/bench/tokens.js";

test("token bench: the same fixtures give the same numbers twice", async () => {
  const a = await runTokenBench();
  const b = await runTokenBench();
  assert.deepEqual(b, a);
  assert.ok(a.fixed.chars > 0 && a.total.chars > a.fixed.chars);
  assert.equal(a.total.tokens, estTokens(a.total.chars));
});

test("token bench: every call is answered, none with an error", async () => {
  const r = await runTokenBench();
  assert.deepEqual(r.unexpected, [], "the fake API was asked something it does not serve");
  const loops = [...r.worker, r.orchestrator];
  assert.deepEqual(r.worker.map((w) => w.name), ["small", "typical", "heavy"]);
  for (const loop of loops) {
    for (const c of loop.calls) assert.ok(!c.error, `${loop.name} ${c.call} answered with an error`);
  }
  // The worker loop and the orchestrator loop are the calls the ticket names, in order.
  assert.deepEqual(r.worker[0].calls.map((c) => c.call), [
    "canvas_connect",
    "queue_next",
    "task_get",
    "task_claim",
    "task_progress #1",
    "task_progress #2",
    "task_progress #3",
    "task_complete",
  ]);
  assert.deepEqual(r.orchestrator.calls.map((c) => c.call), ["canvas_connect", "epic_propose", "queue_wait", "board_status"]);
  // The heavy ticket costs more than the small one: the harness is reading the fixtures.
  assert.ok(r.worker[2].chars > r.worker[0].chars);
  assert.match(formatTable(r), /^total\s+\d+\s+\d+$/m);
});

test("token bench: a fixture change changes the number", async () => {
  const base = await runTokenBench();
  const longer: BenchFixtures = structuredClone(DEFAULT_FIXTURES);
  longer.tickets[1].ticket.body += " One more sentence in the typical ticket's body.";
  const changed = await runTokenBench(longer);
  assert.ok(changed.worker[1].chars > base.worker[1].chars, "a longer body must cost more");
  assert.equal(changed.worker[0].chars, base.worker[0].chars, "the other tickets are untouched");
  assert.notEqual(changed.total.chars, base.total.chars);
});
