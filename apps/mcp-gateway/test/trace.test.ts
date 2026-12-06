/**
 * TDM-43 / E5.2 — MCP_TRACE per-tool-call timing + session summary.
 *
 * The pure seams (mode parsing, line formatting, aggregation) are tested
 * directly; the timing path is smoke-tested with a fake clock and a captured
 * sink, so no wall time and no I/O is involved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  Tracer,
  TraceStats,
  formatCallLine,
  formatSummary,
  isOffValue,
  parseTraceMode,
  type CallRecord,
} from "../src/trace.js";

// ---------------------------------------------------------------- mode parsing

test("parseTraceMode: off unless asked for", () => {
  assert.equal(parseTraceMode({}), "off");
  assert.equal(parseTraceMode({ MCP_TRACE: "0" }), "off");
  assert.equal(parseTraceMode({ MCP_TRACE: "off" }), "off");
  assert.equal(parseTraceMode({ MCP_TRACE: "FALSE" }), "off");
  assert.equal(parseTraceMode({ MCP_TRACE: "" }), "off");
});

test("parseTraceMode: 1 is human, json is json", () => {
  assert.equal(parseTraceMode({ MCP_TRACE: "1" }), "human");
  assert.equal(parseTraceMode({ MCP_TRACE: "on" }), "human");
  assert.equal(parseTraceMode({ MCP_TRACE: "json" }), "json");
  assert.equal(parseTraceMode({ MCP_TRACE: " JSON " }), "json");
});

test("parseTraceMode: TANDEM_MCP_TIMING stays an alias, MCP_TRACE=0 overrides it", () => {
  assert.equal(parseTraceMode({ TANDEM_MCP_TIMING: "1" }), "human");
  assert.equal(parseTraceMode({ MCP_TRACE: "0", TANDEM_MCP_TIMING: "1" }), "off");
  assert.equal(parseTraceMode({ MCP_TRACE: "json", TANDEM_MCP_TIMING: "1" }), "json");
});

test("isOffValue covers the shared disable vocabulary", () => {
  for (const v of ["0", "off", "false", "no", "", undefined]) {
    assert.equal(isOffValue(v), true, `${v} should be off`);
  }
  for (const v of ["1", "on", "json", "yes"]) {
    assert.equal(isOffValue(v), false, `${v} should be on`);
  }
});

// ------------------------------------------------------------- line formatting

const rec: CallRecord = { tool: "task_claim", ms: 132.44, apiMs: 118.72, apiCalls: 2, ok: true };

test("human call line is one greppable key=value row", () => {
  assert.equal(
    formatCallLine(rec, "human"),
    "[tdmcli] call tool=task_claim ms=132.4 api=118.7 api_calls=2 ok\n"
  );
});

test("human call line marks failures", () => {
  assert.match(formatCallLine({ ...rec, ok: false }, "human"), / error\n$/);
});

test("json call line is one parseable object with the same fields", () => {
  const line = formatCallLine({ ...rec, ts: "2026-07-29T00:00:00.000Z" }, "json");
  assert.equal(line.endsWith("\n"), true);
  assert.deepEqual(JSON.parse(line), {
    t: "call",
    ts: "2026-07-29T00:00:00.000Z",
    tool: "task_claim",
    ms: 132.4,
    apiMs: 118.7,
    apiCalls: 2,
    overheadMs: 13.7,
    ok: true,
  });
});

// ----------------------------------------------------------------- aggregation

function statsWith(records: Array<Partial<CallRecord> & { tool: string; ms: number }>): TraceStats {
  const stats = new TraceStats();
  for (const r of records) {
    stats.record({ apiMs: 0, apiCalls: 0, ok: true, ...r });
  }
  return stats;
}

test("TraceStats rolls up per tool: calls, total, max, api, errors", () => {
  const stats = statsWith([
    { tool: "task_get", ms: 100, apiMs: 90, apiCalls: 1 },
    { tool: "task_get", ms: 300, apiMs: 250, apiCalls: 2 },
    { tool: "queue_next", ms: 50, apiMs: 40, apiCalls: 1, ok: false },
  ]);
  const s = stats.summarize(10_000);

  assert.equal(s.calls, 3);
  assert.equal(s.errors, 1);
  assert.equal(s.handlerMs, 450);
  assert.equal(s.apiMs, 380);
  assert.equal(s.overheadMs, 70);
  assert.equal(s.apiCalls, 4);
  assert.equal(s.sessionMs, 10_000);

  // Sorted by total time, descending.
  assert.deepEqual(
    s.tools.map((t) => t.tool),
    ["task_get", "queue_next"]
  );
  assert.deepEqual(s.tools[0], {
    tool: "task_get",
    calls: 2,
    errors: 0,
    totalMs: 400,
    maxMs: 300,
    apiMs: 340,
    apiCalls: 3,
  });
  assert.equal(s.tools[1].errors, 1);
});

test("TraceStats keeps the top N and reports what it hid", () => {
  const stats = statsWith([
    { tool: "a", ms: 500 },
    { tool: "b", ms: 400 },
    { tool: "c", ms: 30 },
    { tool: "d", ms: 20 },
  ]);
  const s = stats.summarize(1000, 2);
  assert.deepEqual(
    s.tools.map((t) => t.tool),
    ["a", "b"]
  );
  assert.equal(s.hiddenTools, 2);
  assert.equal(s.hiddenMs, 50);
});

// -------------------------------------------------------------- summary output

test("human summary is a greppable block prefixed [tdmcli] summary", () => {
  const stats = statsWith([
    { tool: "task_get", ms: 100, apiMs: 90, apiCalls: 1 },
    { tool: "task_get", ms: 300, apiMs: 250, apiCalls: 2 },
    { tool: "queue_next", ms: 50, apiMs: 40, apiCalls: 1, ok: false },
  ]);
  const block = formatSummary(stats.summarize(94_200), "human");
  const lines = block.trimEnd().split("\n");

  assert.equal(lines.length, 3);
  for (const line of lines) assert.equal(line.startsWith("[tdmcli] summary"), true);
  assert.equal(
    lines[0],
    "[tdmcli] summary session=94.2s calls=3 errors=1 handler=450.0ms " +
      "api=380.0ms(84%) overhead=70.0ms http=4"
  );
  assert.equal(
    lines[1],
    "[tdmcli] summary tool=task_get calls=2 total=400.0ms avg=200.0ms " +
      "max=300.0ms api=340.0ms errors=0"
  );
});

test("json summary is a single scrapeable object", () => {
  const stats = statsWith([{ tool: "task_get", ms: 100, apiMs: 90, apiCalls: 1 }]);
  const block = formatSummary(stats.summarize(5000), "json");
  assert.equal(block.trimEnd().includes("\n"), false);
  const parsed = JSON.parse(block);
  assert.equal(parsed.t, "summary");
  assert.equal(parsed.calls, 1);
  assert.equal(parsed.apiPct, 90);
  assert.deepEqual(parsed.tools, [
    {
      tool: "task_get",
      calls: 1,
      errors: 0,
      totalMs: 100,
      avgMs: 100,
      maxMs: 100,
      apiMs: 90,
      apiCalls: 1,
    },
  ]);
});

// -------------------------------------------------------- tracer wiring (clock)

/** A tracer over a fake clock that captures its output instead of writing. */
function fakeTracer(mode: "human" | "json" = "human") {
  const lines: string[] = [];
  let clock = 0;
  const tracer = new Tracer({
    mode,
    now: () => clock,
    sink: (line) => lines.push(line),
  });
  return { tracer, lines, advance: (ms: number) => (clock += ms) };
}

test("tracer attributes API time to the enclosing call and nothing else", async () => {
  const { tracer, lines, advance } = fakeTracer();

  await tracer.call("task_get", async () => {
    advance(5); // handler work
    tracer.recordApi(60); // one round-trip
    tracer.recordApi(30); // another
    advance(95);
    return { ok: true };
  });

  assert.equal(lines.length, 1);
  assert.equal(lines[0], "[tdmcli] call tool=task_get ms=100.0 api=90.0 api_calls=2 ok\n");
});

test("API calls made outside any tool call are ignored", async () => {
  const { tracer, lines, advance } = fakeTracer();
  tracer.recordApi(999); // e.g. the `init` CLI path
  await tracer.call("queue_next", async () => {
    advance(10);
    return {};
  });
  assert.equal(lines[0], "[tdmcli] call tool=queue_next ms=10.0 api=0.0 api_calls=0 ok\n");
});

test("concurrent calls do not pool each other's API time", async () => {
  const { tracer, lines } = fakeTracer();

  const slow = tracer.call("slow_tool", async () => {
    tracer.recordApi(10);
    await new Promise((r) => setTimeout(r, 5));
    tracer.recordApi(10); // after an await — must still land on THIS call
    return {};
  });
  const fast = tracer.call("fast_tool", async () => {
    tracer.recordApi(1);
    return {};
  });
  await Promise.all([slow, fast]);

  const byTool = Object.fromEntries(
    lines.map((l) => [l.match(/tool=(\w+)/)![1], l.match(/api=([\d.]+)/)![1]])
  );
  assert.equal(byTool.slow_tool, "20.0");
  assert.equal(byTool.fast_tool, "1.0");
});

test("isError results are traced as errors; throws propagate and are traced", async () => {
  const { tracer, lines } = fakeTracer();

  await tracer.call(
    "task_claim",
    async () => ({ isError: true }),
    (r) => !(r as { isError?: boolean }).isError
  );
  await assert.rejects(
    tracer.call("boom", async () => {
      throw new Error("kaboom");
    }),
    /kaboom/
  );

  assert.match(lines[0], /tool=task_claim .* error\n/);
  assert.match(lines[1], /tool=boom .* error\n/);
});

test("summary reflects the calls made and is emitted at most once", async () => {
  const { tracer, lines, advance } = fakeTracer();
  await tracer.call("task_get", async () => {
    tracer.recordApi(40);
    advance(50);
    return {};
  });
  advance(1000);

  tracer.flushSummary();
  tracer.flushSummary(); // idempotent

  const summary = lines.filter((l) => l.includes("summary"));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /session=1\.1s calls=1 errors=0 handler=50\.0ms api=40\.0ms\(80%\)/);
  assert.match(summary[0], /tool=task_get calls=1 total=50\.0ms/);
});

test("no summary when the session made no tool calls", () => {
  const { tracer, lines } = fakeTracer();
  assert.equal(tracer.summary(), null);
  tracer.flushSummary();
  assert.equal(lines.length, 0);
});

test("an empty flush does not disarm a later real summary", async () => {
  const { tracer, lines, advance } = fakeTracer();
  tracer.flushSummary(); // e.g. the sidecar's stdin ending at startup
  await tracer.call("task_get", async () => {
    advance(10);
    return {};
  });
  tracer.flushSummary(); // the real shutdown
  assert.equal(lines.filter((l) => l.includes("summary")).length > 0, true);
});

test("tracing off is a pass-through: no lines, no summary, result untouched", async () => {
  const lines: string[] = [];
  const tracer = new Tracer({ mode: "off", now: () => 0, sink: (l) => lines.push(l) });

  assert.equal(tracer.enabled, false);
  const result = await tracer.call("task_get", async () => ({ value: 42 }));
  tracer.recordApi(100);
  tracer.flushSummary();

  assert.deepEqual(result, { value: 42 });
  assert.equal(lines.length, 0);
  assert.equal(tracer.summary(), null);
});

test("json mode emits one object per call, with a timestamp", async () => {
  const { tracer, lines, advance } = fakeTracer("json");
  await tracer.call("doc_write", async () => {
    tracer.recordApi(20);
    advance(25);
    return {};
  });
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.tool, "doc_write");
  assert.equal(parsed.ms, 25);
  assert.equal(parsed.apiMs, 20);
  assert.equal(parsed.overheadMs, 5);
  assert.equal(typeof parsed.ts, "string");
});

// ════════════════════════════════════════════════════════════════════════════
// TDM-84 — `tdmcli trace`: who made a ticket's commit and how it got there.
//
// src/trace.ts and this file already held MCP_TRACE (TDM-43), and the ticket's
// Check runs this file, so the command lives in src/trace-cli.ts and its tests
// are here, below. Real throwaway repos; the board is a fake read; launch rows
// and rule fires are files in a throwaway TANDEM_DATA_DIR.
// ════════════════════════════════════════════════════════════════════════════

import { execFileSync as exec84 } from "node:child_process";
import fs84 from "node:fs";
import os84 from "node:os";
import path84 from "node:path";

import { claimFacts, runTraceCli, traceLines, TRACE_EXIT, type TraceTask } from "../src/trace-cli.js";

const CODE84 = "TRACE084";
const BANNED84 = /\b(you|your|yours|what|where|why)\b/i;

const sh84 = (cwd: string, ...args: string[]) => exec84("git", args, { cwd, encoding: "utf8" }).trim();

/** A repo with one base commit, and a data dir beside it. */
function world84() {
  const root = fs84.realpathSync(fs84.mkdtempSync(path84.join(os84.tmpdir(), "tandem-trace-")));
  const cwd = path84.join(root, "repo");
  const data = path84.join(root, "data");
  fs84.mkdirSync(cwd);
  fs84.mkdirSync(data);
  sh84(cwd, "init", "-q", "-b", "main");
  sh84(cwd, "config", "user.email", "t@example.com");
  sh84(cwd, "config", "user.name", "T");
  fs84.writeFileSync(path84.join(cwd, "a.txt"), "one\n");
  sh84(cwd, "add", "-A");
  sh84(cwd, "commit", "-q", "-m", "base");
  return { root, cwd, data, env: { TANDEM_DATA_DIR: data } as Record<string, string | undefined> };
}

/** A commit on `branch` with this message; its full sha. */
function commit84(cwd: string, branch: string, file: string, message: string): string {
  sh84(cwd, "checkout", "-q", "-B", branch, "main");
  fs84.writeFileSync(path84.join(cwd, file), `${file}\n`);
  sh84(cwd, "add", "-A");
  exec84("git", ["commit", "-q", "-F", "-"], { cwd, input: message });
  const sha = sh84(cwd, "rev-parse", "HEAD");
  sh84(cwd, "checkout", "-q", "main");
  return sha;
}

const EPIC84 = { id: "epic-84", type: "epic", state: "approved", approvedBy: "human", payload: { title: "Who wrote it" } };
const PLANNER84 = { id: "agent-planner", name: "fable-planner", model: "claude-fable-5-2", registered: true };

/** A board that answers task reads by ticket ref or id, the epic, the task list and the roster. */
function board84(tasks: TraceTask[], roster: object[] = [PLANNER84]) {
  const reads: string[] = [];
  return {
    reads,
    open: async () => ({
      get: async (p: string) => {
        reads.push(p);
        if (p === "/api/canvas/agents") return { agents: roster };
        if (p.startsWith("/api/canvas/actions?")) return { actions: tasks };
        const id = decodeURIComponent(p.slice("/api/canvas/actions/".length));
        if (id === EPIC84.id) return { action: EPIC84 };
        const t = tasks.find((x) => x.ticketId === id || x.id === id);
        if (!t) throw new Error("404 task_not_found");
        return { action: t };
      },
    }),
  };
}

async function trace84(argv: string[], w: ReturnType<typeof world84>, board: ReturnType<typeof board84>) {
  let out = "";
  let err = "";
  const code = await runTraceCli([...argv, "--code", CODE84], {
    env: w.env,
    cwd: w.cwd,
    out: (s) => (out += s),
    err: (s) => (err += s),
    board: board.open,
  });
  return { code, out, err, lines: out.split("\n").filter(Boolean) };
}

/** Every line at most 80 columns, none holding a banned word. */
function assertCopy84(lines: string[]) {
  assert.ok(lines.length > 0);
  for (const l of lines) {
    assert.ok(l.length <= 80, `over 80 columns: ${JSON.stringify(l)}`);
    assert.ok(!BANNED84.test(l), `banned word: ${JSON.stringify(l)}`);
    assert.ok(!l.includes("—"), `em dash: ${JSON.stringify(l)}`);
  }
}

const line84 = (lines: string[], label: string) => lines.find((l) => l.startsWith(`${label} `) || l === label);

/** A fact's value with its wrapped lines put back together (a path wraps with no space). */
function value84(lines: string[], label: string): string | undefined {
  const at = lines.findIndex((l) => l.startsWith(`${label} `));
  if (at < 0) return undefined;
  let v = lines[at].slice(14);
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith(" ".repeat(14))) break;
    v += l.slice(14);
  }
  return v;
}

function landedTask84(o: { id: string; ticket: string; title: string; sha: string; claim: object; approvedBy?: string; authoredBy?: string; check?: string }): TraceTask {
  return {
    id: o.id,
    type: "task",
    ticketId: o.ticket,
    state: "done",
    proposedBy: "fable-planner",
    authoredBy: o.authoredBy ?? "agent:fable-planner",
    approvedBy: o.approvedBy ?? "policy:epic",
    claimedBy: (o.claim as { holder: string }).holder,
    result:
      `Did the work.\n\nLanded ${o.sha.slice(0, 10)} on tandem/who-wrote-it (2 file(s), +10 -1` +
      `${o.check ? `; check \`${o.check}\` passed` : ""}).`,
    payload: {
      title: o.title,
      body: `Surface: src/x.ts.${o.check ? `\n\nCheck: \`${o.check}\`` : ""}`,
      epicId: EPIC84.id,
      claim: o.claim,
    },
  };
}

test("TDM-84 trace: a launched worker prints planner, worker, model, harness, launch with its pid, claim, landing, rule and check", async () => {
  const w = world84();
  const sha = commit84(
    w.cwd,
    "tandem/who-wrote-it",
    "b.txt",
    "Pane cursor mark\n\nDid the work.\n\nTandem-Ticket: TDM-81\nTandem-Agent: tdm-81-worker\nTandem-Model: claude-opus-5-5\n" +
      "Tandem-Planner: fable-planner\nTandem-Launch: tdm-81-claude-3f2a (claude)\n"
  );
  const task = landedTask84({
    id: "task-81",
    ticket: "TDM-81",
    title: "Pane cursor mark",
    sha,
    claim: { generation: 1, holder: "tdm-81-worker", at: "2026-12-05T04:00:00Z" },
    check: "pnpm exec tsx --test test/x.test.ts",
  });
  // The launch row agent_launch wrote, and a rule that fired at landing.
  const dir = path84.join(w.data, "launches", CODE84);
  fs84.mkdirSync(dir, { recursive: true });
  fs84.writeFileSync(
    path84.join(dir, "state.json"),
    JSON.stringify({
      launches: [
        {
          name: "tdm-81-claude-3f2a",
          for: { kind: "task", taskId: "task-81", ticketId: "TDM-81", epicId: EPIC84.id },
          harness: "claude",
          model: "claude-opus-5-5",
          pid: 4242,
          parentAgentId: PLANNER84.id,
          depth: 2,
          cwd: w.cwd,
          launcherPid: 4100,
          startedAt: "2026-12-05T03:59:00Z",
          status: "exited",
          exitCode: 0,
          endedAt: "2026-12-05T04:20:00Z",
        },
      ],
    })
  );
  fs84.writeFileSync(
    path84.join(w.data, "decision-fires.jsonl"),
    `${JSON.stringify({ at: "2026-12-05T04:19:00Z", ruleId: "keep-one-datastore", verdict: "allow", repo: w.cwd, taskId: "task-81", ticketId: "TDM-81" })}\n` +
      `${JSON.stringify({ at: "2026-12-05T04:19:00Z", ruleId: "other-ticket-rule", verdict: "deny", repo: w.cwd, taskId: "task-99", ticketId: "TDM-99" })}\n`
  );

  const r = await trace84(["TDM-81"], w, board84([task]));
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  assert.deepEqual(r.lines, [
    "ticket        TDM-81",
    "title         Pane cursor mark",
    "state         done",
    "epic          Who wrote it",
    "epic approval a person",
    "proposed by   fable-planner, an agent",
    "approved by   the epic policy, with its epic",
    "planner       fable-planner",
    "worker        tdm-81-worker",
    "stated model  claude-opus-5-5",
    "harness       claude",
    "launch        tdm-81-claude-3f2a, pid 4242, exited 0",
    "claim 1       tdm-81-worker, since 2026-12-05 04:00 UTC",
    `landed        ${sha.slice(0, 10)} on tandem/who-wrote-it`,
    "rule          keep-one-datastore: allow",
    "check         pnpm exec tsx --test test/x.test.ts",
    "check exit    0",
    `trailers      Tandem-* block on ${sha.slice(0, 10)}`,
  ]);

  // The same chain from the commit's side.
  const bySha = await trace84([sha.slice(0, 12)], w, board84([task]));
  assert.equal(bySha.code, TRACE_EXIT.ok, bySha.err);
  assert.deepEqual(bySha.lines, r.lines);
});

test("TDM-84 trace: a subagent worker has a planner and no launch; a person approved it", async () => {
  const w = world84();
  const sha = commit84(
    w.cwd,
    "tandem/who-wrote-it",
    "c.txt",
    "Trailers on landed commits\n\nDid it.\n\nTandem-Ticket: TDM-82\nTandem-Agent: opus-sub-1\nTandem-Model: claude-opus-5-5\nTandem-Planner: fable-planner\n"
  );
  const task = landedTask84({
    id: "task-82",
    ticket: "TDM-82",
    title: "Trailers on landed commits",
    sha,
    approvedBy: "human",
    authoredBy: "human",
    claim: { generation: 1, holder: "opus-sub-1", at: "2026-12-05T05:00:00Z" },
  });
  const r = await trace84(["tdm-82"], w, board84([task]));
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  assert.equal(line84(r.lines, "proposed by"), "proposed by   a person");
  assert.equal(line84(r.lines, "approved by"), "approved by   a person");
  assert.equal(line84(r.lines, "epic approval"), undefined);
  assert.equal(line84(r.lines, "planner"), "planner       fable-planner");
  assert.equal(line84(r.lines, "worker"), "worker        opus-sub-1");
  assert.equal(line84(r.lines, "stated model"), "stated model  claude-opus-5-5");
  assert.equal(line84(r.lines, "harness"), undefined);
  assert.equal(line84(r.lines, "launch"), "launch        none: no Tandem-Launch trailer");
  // No Check line in its body: no check facts at all.
  assert.equal(line84(r.lines, "check"), undefined);
  assert.equal(line84(r.lines, "check exit"), undefined);
});

test("TDM-84 trace: a ticket reclaimed once after a quiet worker shows both holders, and its open worktree", async () => {
  const w = world84();
  // The worktree the claim made, and its record in the repo's git config.
  const wt = path84.join(w.root, "worktrees", "TDM-83");
  sh84(w.cwd, "worktree", "add", "-q", "-b", "tandem-wip/tdm-83", wt, "main");
  sh84(w.cwd, "config", "--local", "tandem.tdm-83.integration", "tandem/who-wrote-it");
  const task: TraceTask = {
    id: "task-83",
    type: "task",
    ticketId: "TDM-83",
    state: "executing",
    authoredBy: "agent:fable-planner",
    approvedBy: "policy:epic",
    claimedBy: "opus-b",
    claimedByAgentId: "agent-b",
    claimedAt: "2026-12-05T06:30:00Z",
    payload: {
      title: "A rule can name a model",
      body: "Check: `pnpm exec tsc --noEmit`",
      epicId: EPIC84.id,
      claim: { generation: 2, holder: "opus-b", at: "2026-12-05T06:30:00Z" },
      progress: [
        { at: "2026-12-05T06:00:00Z", agent: "opus-a", note: "started" },
        { at: "2026-12-05T06:05:00Z", agent: "opus-a", note: "half way" },
        { at: "2026-12-05T06:40:00Z", agent: "opus-b", note: "picked it up" },
      ],
    },
  };
  const roster = [PLANNER84, { id: "agent-b", name: "opus-b", model: "claude-opus-5-5", parentAgentId: PLANNER84.id, registered: true }];
  const r = await trace84(["#83"], w, board84([task], roster));
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  assert.equal(line84(r.lines, "state"), "state         executing");
  // Not landed: the board's claim holder and its roster row say who and which model.
  assert.equal(line84(r.lines, "worker"), "worker        opus-b");
  assert.equal(line84(r.lines, "stated model"), "stated model  claude-opus-5-5");
  assert.equal(line84(r.lines, "planner"), "planner       fable-planner");
  assert.equal(value84(r.lines, "worktree"), fs84.realpathSync(wt));
  assert.equal(line84(r.lines, "branch"), "branch        tandem-wip/tdm-83");
  assert.equal(line84(r.lines, "claim 1"), "claim 1       opus-a, last report 2026-12-05 06:05 UTC");
  assert.equal(line84(r.lines, "claim 2"), "claim 2       opus-b, since 2026-12-05 06:30 UTC");
  assert.equal(line84(r.lines, "check"), "check         pnpm exec tsc --noEmit");
  // Nothing landed: no landing, no exit code, no trailers line.
  for (const label of ["landed", "commit", "check exit", "trailers", "launch", "harness"]) assert.equal(line84(r.lines, label), undefined, label);
});

test("TDM-84 trace: a sha with no trailers prints the board's facts and says the commit carries none", async () => {
  const w = world84();
  const sha = commit84(w.cwd, "tandem/who-wrote-it", "d.txt", "Old landing\n\nDone before trailers.\n");
  const task = landedTask84({
    id: "task-40",
    ticket: "TDM-40",
    title: "Old landing",
    sha,
    claim: { generation: 1, holder: "old-worker", at: "2026-11-01T10:00:00Z" },
    check: "pnpm test",
  });
  const roster = [PLANNER84, { id: "agent-old", name: "old-worker", model: "claude-opus-4-8", parentAgentId: PLANNER84.id, registered: true }];
  const board = board84([task], roster);
  const r = await trace84([sha], w, board);
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  // The board's landing note named the commit, so the ticket is found with no trailer.
  assert.ok(board.reads.includes("/api/canvas/actions?type=task"));
  assert.deepEqual(r.lines.slice(0, 2), ["ticket        TDM-40", "title         Old landing"]);
  assert.equal(line84(r.lines, "worker"), "worker        old-worker");
  assert.equal(line84(r.lines, "stated model"), "stated model  claude-opus-4-8");
  assert.equal(line84(r.lines, "landed"), `landed        ${sha.slice(0, 10)} on tandem/who-wrote-it`);
  assert.equal(line84(r.lines, "check exit"), "check exit    0");
  assert.equal(r.lines[r.lines.length - 1], `trailers      none: commit ${sha.slice(0, 10)} carries no Tandem trailers`);

  // A commit no ticket names: what git has, and the same plain line.
  const loose = commit84(w.cwd, "side", "e.txt", "Hand commit\n");
  const r2 = await trace84([loose.slice(0, 8)], w, board84([task], roster));
  assert.equal(r2.code, TRACE_EXIT.ok, r2.err);
  assertCopy84(r2.lines);
  assert.deepEqual(r2.lines, [`commit        ${loose.slice(0, 10)}`, `trailers      none: commit ${loose.slice(0, 10)} carries no Tandem trailers`]);

  // Neither the board nor git knows it.
  const r3 = await trace84(["TDM-999"], w, board84([task], roster));
  assert.equal(r3.code, TRACE_EXIT.notFound);
  assert.ok(!BANNED84.test(r3.err));
});

test("TDM-84 trace: long values wrap under the value column within 80 columns", () => {
  const lines = traceLines([["ticket", `TDM-1  ${"word ".repeat(30).trim()}`], ["worktree", `/${"x".repeat(150)}`]]);
  assertCopy84(lines);
  assert.ok(lines.length >= 5);
  for (const l of lines.slice(1)) assert.ok(l.startsWith(" ".repeat(14)) || /^\S/.test(l));
});

test("TDM-84 trace: claims stay unnumbered when the earlier holders do not account for the generations", () => {
  const facts = claimFacts({
    payload: {
      claim: { generation: 4, holder: "c", at: "2026-12-05T08:00:00Z" },
      progress: [{ at: "2026-12-05T07:00:00Z", agent: "a" }],
      contention: [{ at: "2026-12-05T07:30:00Z", holder: "b", generation: 3 }],
    },
  });
  assert.deepEqual(
    facts.map((f) => [f.generation, f.holder]),
    [
      [3, "b"],
      [undefined, "a"],
      [4, "c"],
    ]
  );
});

// ════════════════════════════════════════════════════════════════════════════
// TDM-88 — the landing record and the claims on record: trace prints the rules
// read, the check's exit code, the worktree and every claim from them.
// ════════════════════════════════════════════════════════════════════════════

test("TDM-88 trace: prints the worktree, each claim, the rules read and the check exit from the records", async () => {
  const w = world84();
  const sha = commit84(
    w.cwd,
    "tandem/who-wrote-it",
    "f.txt",
    "Landing record\n\nDid it.\n\nTandem-Ticket: TDM-88\nTandem-Agent: opus-b\nTandem-Model: claude-opus-5-5\nTandem-Planner: fable-planner\n"
  );
  const task: TraceTask = {
    id: "task-88",
    type: "task",
    ticketId: "TDM-88",
    state: "done",
    authoredBy: "agent:fable-planner",
    approvedBy: "policy:epic",
    claimedBy: "opus-b",
    result: [
      "Did it.",
      "",
      `Landed ${sha.slice(0, 10)} on tandem/who-wrote-it (2 file(s), +10 -1; check \`pnpm test\` passed).`,
      "Worked in /work/tandem/TDM-88 on branch tandem-wip/tdm-88.",
      "Check `pnpm test` exited 0 after 12.3s.",
      "Rules read: keep-one-datastore (ask, not fired), pane-words (ask, fired).",
    ].join("\n"),
    payload: {
      title: "Landing record",
      body: "Check: `pnpm exec tsc --noEmit`",
      epicId: EPIC84.id,
      claim: { generation: 2, holder: "opus-b", at: "2026-12-05T07:00:00Z" },
      claims: [
        { agent: "opus-a", generation: 1, at: "2026-12-05T06:00:00Z" },
        { agent: "opus-b", generation: 2, at: "2026-12-05T07:00:00Z" },
      ],
    },
  };
  // A fire log that disagrees: the record wins over it.
  fs84.writeFileSync(
    path84.join(w.data, "decision-fires.jsonl"),
    `${JSON.stringify({ at: "2026-12-05T07:30:00Z", ruleId: "old-rule", verdict: "deny", repo: w.cwd, taskId: "task-88", ticketId: "TDM-88" })}\n`
  );
  const r = await trace84(["TDM-88"], w, board84([task]));
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  assert.deepEqual(r.lines.slice(r.lines.indexOf("worker        opus-b")), [
    "worker        opus-b",
    "stated model  claude-opus-5-5",
    "launch        none: no Tandem-Launch trailer",
    "worktree      /work/tandem/TDM-88",
    "branch        tandem-wip/tdm-88",
    "claim 1       opus-a, claimed 2026-12-05 06:00 UTC",
    "claim 2       opus-b, claimed 2026-12-05 07:00 UTC",
    `landed        ${sha.slice(0, 10)} on tandem/who-wrote-it`,
    "rule          keep-one-datastore: ask, not fired",
    "rule          pane-words: ask, fired",
    "check         pnpm test",
    "check exit    0, 12.3s",
    `trailers      Tandem-* block on ${sha.slice(0, 10)}`,
  ]);
});

test("TDM-88 trace: a failed check prints from the last landing attempt; no records falls back", async () => {
  const w = world84();
  const task: TraceTask = {
    id: "task-89",
    type: "task",
    ticketId: "TDM-89",
    state: "executing",
    claimedBy: "opus-c",
    claimedAt: "2026-12-05T09:00:00Z",
    payload: {
      title: "Not landed yet",
      body: "Check: `pnpm test`",
      claim: { generation: 1, holder: "opus-c", at: "2026-12-05T09:00:00Z" },
      claims: [{ agent: "opus-c", generation: 1, at: "2026-12-05T09:00:00Z" }],
      progress: [
        { at: "2026-12-05T09:10:00Z", agent: "opus-c", note: "Landing attempt: nothing landed.\nCheck `pnpm test` exited 2 after 4.0s." },
        { at: "2026-12-05T09:20:00Z", agent: "opus-c", note: "Landing attempt: nothing landed.\nWorked in /work/TDM-89 on branch tandem-wip/tdm-89.\nCheck `pnpm test` exited 1 after 3.5s.\nRules read: none in scope." },
        { at: "2026-12-05T09:25:00Z", agent: "opus-c", note: "fixing the test" },
      ],
    },
  };
  const r = await trace84(["TDM-89"], w, board84([task]));
  assert.equal(r.code, TRACE_EXIT.ok, r.err);
  assertCopy84(r.lines);
  assert.equal(line84(r.lines, "worktree"), "worktree      /work/TDM-89");
  assert.equal(line84(r.lines, "claim 1"), "claim 1       opus-c, claimed 2026-12-05 09:00 UTC");
  assert.equal(line84(r.lines, "rule"), "rule          none in scope");
  assert.equal(line84(r.lines, "check exit"), "check exit    1, 3.5s, last landing attempt");
  assert.equal(line84(r.lines, "landed"), undefined);

  // No claims list, no record: what trace read before (the claim record, the body's Check line).
  const old: TraceTask = { ...task, payload: { ...task.payload, claims: undefined, progress: [] } };
  const r2 = await trace84(["TDM-89"], w, board84([old]));
  assert.equal(line84(r2.lines, "claim 1"), "claim 1       opus-c, since 2026-12-05 09:00 UTC");
  assert.equal(line84(r2.lines, "check"), "check         pnpm test");
  assert.equal(line84(r2.lines, "check exit"), undefined);
  assert.equal(line84(r2.lines, "rule"), undefined);
});
