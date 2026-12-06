/**
 * TDM-91 — the token ratchet. What Tandem costs an agent may only go down:
 * this fails when the bench total is over bench/baseline.json, or any single
 * call (or either fixed cost) is more than 2% over its baseline row.
 *
 * A round of the token loop that cuts the total rewrites the baseline
 * (scripts/token-round.ts), so the bar moves with every kept round.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { runTokenBench, type BenchResult } from "../src/bench/tokens.js";
import { compareToBaseline, CALL_TOLERANCE, type Baseline } from "../src/bench/ratchet.js";
import { FACADE_TOOLS } from "../src/server.js";

const baseline = JSON.parse(readFileSync(new URL("../bench/baseline.json", import.meta.url), "utf8")) as Baseline;

test("token ratchet: today's tree is not over bench/baseline.json", async () => {
  const report = compareToBaseline(await runTokenBench(), baseline);
  assert.deepEqual(report.failures, [], report.failures.join("\n"));
});

test("token ratchet: a tool description made 100 characters longer fails it", async () => {
  // Measured against this tree's own numbers, not the file: during a round
  // (pnpm test inside scripts/token-round.ts) the tree may already be under the
  // file's baseline, and 100 characters must fail the ratchet regardless.
  const today = await runTokenBench();
  const tool = FACADE_TOOLS.find((t) => t.name === "task_claim");
  assert.ok(tool, "task_claim is in the facade tool list");
  const was = tool.description ?? "";
  tool.description = was + "x".repeat(100);
  let longer: BenchResult;
  try {
    longer = await runTokenBench();
  } finally {
    tool.description = was;
  }
  assert.deepEqual(compareToBaseline(today, today).failures, [], "the tree as it is passes against itself");
  const report = compareToBaseline(longer, today);
  // Every session pays the tool list once: 4 sessions x 100 chars.
  assert.equal(report.delta, 400);
  assert.deepEqual(report.failures, [`total ${today.total.chars + 400} is 400 chars over the baseline ${today.total.chars}`]);
});

test("token ratchet: one call more than 2% over its baseline fails it, even when the total is down", () => {
  const now = structuredClone(baseline) as BenchResult;
  const call = now.worker[0].calls.find((c) => c.call === "task_get")!;
  const grow = Math.floor(call.chars * CALL_TOLERANCE) + 1;
  call.chars += grow;
  now.total.chars -= 1000; // a cut elsewhere does not buy the growth back
  const report = compareToBaseline(now, baseline);
  assert.ok(report.delta < 0);
  assert.deepEqual(report.grown.map((g) => g.row), ["worker:small / task_get"]);
  assert.equal(report.failures.length, 1);

  // Exactly 2% is still inside the bar.
  call.chars -= 1;
  assert.deepEqual(compareToBaseline(now, baseline).failures, []);
});
