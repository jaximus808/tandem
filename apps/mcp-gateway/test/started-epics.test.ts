/**
 * Agents are told which epics started (TDM-46): `started` on an
 * orchestrator's queue and board reads, once per session per epic, and
 * `alsoInFlight` on a worker's task_get. A fake API, no network.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway } from "../src/gateway.js";
import { epicIntent, handleFacadeTool } from "../src/facade.js";
import { handleTool } from "../src/tools.js";

type Row = Record<string, any>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const CHART = "Surface: checkout.\n\nStatechart: refund an order\n  paid -> refunding : refund\n  refunding -> refunded [final] : the bank confirms\n";

const rollup = (id: string, title: string, byState: Record<string, number>, state = "approved"): Row => {
  const total = Object.values(byState).reduce((a, b) => a + b, 0);
  const open = Object.entries(byState).some(([s, n]) => n > 0 && !["done", "failed", "rejected"].includes(s));
  return { id, title, state, tasks: { total, byState }, done: [], drained: total > 0 && !open, summaryNeeded: false };
};

const epicAction = (id: string, title: string, body: string): Row => ({ id, kind: "action", type: "epic", state: "approved", authoredBy: "agent:planner-7", payload: { title, body } });
const task = (n: number, epicId: string, title: string, state: string, body = "Surface: x. Done when tests pass."): Row => ({
  id: `task-${n}`,
  ticketId: `TDM-${n}`,
  kind: "action",
  type: "task",
  state,
  payload: { title, body, assignee: "agent", epicId },
});

type Board = { rollups: Row[]; epics: Row[]; tasks: Row[] };

const REFUNDS = { r: rollup("e-refunds", "Refunds", { approved: 1, executing: 1 }), a: epicAction("e-refunds", "Refunds", "A customer gets money back without a support ticket. Inside 30 days it is paid to the card.\n\nMore detail here.") };
const LOGS = { r: rollup("e-logs", "Tidy the logs", { approved: 2 }), a: epicAction("e-logs", "Tidy the logs", "## Why\n\nThe logs are hard to read!") };
const OLD = { r: rollup("e-old", "Old batch", { done: 2 }), a: epicAction("e-old", "Old batch", "Finished long ago.") };

const TASKS = [
  task(10, "e-refunds", "Refund endpoint", "executing", CHART),
  task(11, "e-refunds", "Refund button", "approved"),
  task(20, "e-logs", "Drop the debug lines", "approved"),
  task(21, "e-logs", "One line per request", "approved"),
  task(1, "e-old", "Old one", "done"),
  task(2, "e-old", "Old two", "done"),
];

function install(board: Board) {
  const paths: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET") paths.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "canvas-started", canvasName: "C", canvasCode: "STARTED1" });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return json({ agentId: `agent-${Math.random().toString(36).slice(2, 8)}`, name: "x" }, 201);
    if (url.pathname === "/api/canvas/agents") return json({ agents: [] });
    if (url.pathname === "/api/canvas/state") return json({ agents: [] });
    if (url.pathname === "/api/canvas/context") return json({ identity: { name: "x" }, queue: { ready: 2 } });
    if (url.pathname === "/api/canvas/epics") return json({ epics: board.rollups });
    if (url.pathname === "/api/canvas/actions/TDM-10") return json({ action: board.tasks.find((t) => t.ticketId === "TDM-10"), linked: [], epic: { id: "e-refunds", title: "Refunds", state: "approved", body: REFUNDS.a.payload.body } });
    if (url.pathname === "/api/canvas/actions") {
      const type = url.searchParams.get("type");
      const state = url.searchParams.get("state");
      const rows = type === "epic" ? board.epics : board.tasks;
      return json({ actions: state ? rows.filter((r) => r.state === state) : rows });
    }
    return json({ error: "not found" }, 404);
  }) as typeof globalThis.fetch;
  return { paths, restore: () => (globalThis.fetch = real) };
}

async function agent(role: "planner" | "executor", name: string): Promise<Gateway> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  await handleTool(gw, "canvas_connect", { code: "STARTED1", role, name });
  return gw;
}

const call = (gw: Gateway, tool: string, args: Row = {}) => handleFacadeTool(gw, tool, args) as Promise<Row>;

test("a session's first read lists the epics in flight, each with its intent and what it changes; the next read says nothing", async () => {
  const board: Board = { rollups: [OLD.r, REFUNDS.r, LOGS.r], epics: [OLD.a, REFUNDS.a, LOGS.a], tasks: TASKS };
  const { restore } = install(board);
  try {
    const gw = await agent("planner", "main");
    const first = await call(gw, "queue_next");
    assert.deepEqual(first.started, [
      { epicId: "e-refunds", title: "Refunds", by: "planner-7", tickets: 2, intent: "A customer gets money back without a support ticket.", changes: { machines: ["refund an order"] } },
      { epicId: "e-logs", title: "Tidy the logs", by: "planner-7", tickets: 2, intent: "Why", changes: { tickets: ["Drop the debug lines", "One line per request"] } },
    ]);
    assert.match(first._started, /^These epics are in flight .* Read `intent` and `changes` before you touch the same surface\./);
    assert.ok(Array.isArray(first.tasks), "the queue itself is still the answer");
    // A finished epic is not in flight, and the same session is not told twice, on any of the four reads.
    for (const tool of ["queue_next", "board_status", "context_get"]) {
      const again = await call(gw, tool);
      assert.equal("started" in again, false, tool);
      assert.equal("_started" in again, false, tool);
    }
  } finally {
    restore();
  }
});

test("an epic approved after a read is in the next read's `started`, on each of the four tools, once", async () => {
  for (const tool of ["queue_next", "queue_wait", "context_get", "board_status"]) {
    const board: Board = { rollups: [OLD.r, REFUNDS.r], epics: [OLD.a, REFUNDS.a, LOGS.a], tasks: TASKS };
    const { paths, restore } = install(board);
    try {
      const gw = await agent("planner", `main-${tool}`);
      const args = tool === "queue_wait" ? { timeoutSeconds: 1 } : {};
      assert.deepEqual((await call(gw, tool, args)).started.map((e: Row) => e.epicId), ["e-refunds"], `${tool}: the first read`);
      // Proposed: not started. Then approved: started.
      board.rollups = [OLD.r, REFUNDS.r, { ...LOGS.r, state: "proposed" }];
      assert.equal("started" in (await call(gw, tool, args)), false, `${tool}: a proposed epic`);
      board.rollups = [OLD.r, REFUNDS.r, LOGS.r];
      const told = await call(gw, tool, args);
      assert.deepEqual(told.started.map((e: Row) => e.epicId), ["e-logs"], tool);
      assert.match(told._started, /^This epic is in flight/, tool);
      // With nothing new the read costs the rollups only: no epic bodies, no second task list.
      paths.length = 0;
      const quiet = await call(gw, tool, args);
      assert.equal("started" in quiet, false, `${tool}: told once`);
      // queue_wait reads the rollups for its own answer too (what came back rejected).
      assert.equal(paths.filter((p) => p.startsWith("/api/canvas/epics")).length, tool === "queue_wait" ? 2 : 1, `${tool}: the rollup reads (${paths.join(", ")})`);
      assert.equal(paths.includes("/api/canvas/actions?type=task"), false, `${tool}: no read of every ticket's body`);
    } finally {
      restore();
    }
  }
});

test("a session that registered no agent is told nothing, and TANDEM_FULL_TOOLS keeps the key", async () => {
  const board: Board = { rollups: [REFUNDS.r], epics: [REFUNDS.a], tasks: TASKS };
  const { restore } = install(board);
  const was = process.env.TANDEM_FULL_TOOLS;
  try {
    const reader = new Gateway({ apiUrl: "http://api.test" });
    await handleTool(reader, "canvas_connect", { code: "STARTED1" });
    assert.equal("started" in (await call(reader, "board_status")), false);
    process.env.TANDEM_FULL_TOOLS = "1";
    const gw = await agent("planner", "full");
    assert.deepEqual((await call(gw, "queue_next")).started.map((e: Row) => e.epicId), ["e-refunds"]);
  } finally {
    restore();
    if (was === undefined) delete process.env.TANDEM_FULL_TOOLS;
    else process.env.TANDEM_FULL_TOOLS = was;
  }
});

test("task_get names the other epics in flight, the ticket's own left out, three at most with a count of the rest", async () => {
  const more = [1, 2, 3, 4].map((n) => ({ r: rollup(`e-x${n}`, `Extra ${n}`, { approved: 1 }), a: epicAction(`e-x${n}`, `Extra ${n}`, `${"Long sentence ".repeat(20)}ends here. Next.`) }));
  const board: Board = { rollups: [OLD.r, REFUNDS.r, LOGS.r], epics: [OLD.a, REFUNDS.a, LOGS.a, ...more.map((m) => m.a)], tasks: TASKS };
  const { restore } = install(board);
  try {
    const worker = await agent("executor", "worker-a");
    const brief = await call(worker, "task_get", { id: "TDM-10" });
    assert.deepEqual(brief.alsoInFlight, [{ title: "Tidy the logs", intent: "Why" }]);
    assert.equal("alsoInFlightMore" in brief, false);
    assert.equal(brief.action.ticketId, "TDM-10", "the brief itself is still the answer");
    assert.equal("started" in brief, false, "a worker's brief has no `started`");

    board.rollups = [OLD.r, REFUNDS.r, LOGS.r, ...more.map((m) => m.r)];
    const crowded = await call(worker, "task_get", { id: "TDM-10" });
    assert.deepEqual(crowded.alsoInFlight.map((e: Row) => e.title), ["Tidy the logs", "Extra 1", "Extra 2"]);
    assert.equal(crowded.alsoInFlightMore, 2);
    assert.equal(crowded.alsoInFlight[1].intent.length, 120);
    assert.match(crowded.alsoInFlight[1].intent, /…$/);

    // Its own epic is the only one in flight: no key.
    board.rollups = [OLD.r, REFUNDS.r];
    const alone = await call(worker, "task_get", { id: "TDM-10" });
    assert.equal("alsoInFlight" in alone, false);
    assert.equal("started" in (await call(await agent("planner", "solo"), "board_status")), true, "the planner is still told of the one epic");
  } finally {
    restore();
  }
});

test("a board with nothing in flight has neither key; an intent is the first sentence of the first prose paragraph", async () => {
  const board: Board = { rollups: [OLD.r], epics: [OLD.a], tasks: TASKS.filter((t) => t.payload.epicId === "e-old") };
  const { restore } = install(board);
  try {
    const gw = await agent("planner", "quiet");
    for (const tool of ["queue_next", "context_get", "board_status"]) assert.equal("started" in (await call(gw, tool)), false, tool);
  } finally {
    restore();
  }
  assert.equal(epicIntent("One thing. Another thing.", 200), "One thing.");
  assert.equal(epicIntent("Statechart: x\n  a -> b : go\n\nThe real intent here", 200), "The real intent here");
  assert.equal(epicIntent("# Heading line\n\nBody.", 200), "Heading line");
  assert.equal(epicIntent("word ".repeat(100), 20)?.length, 20);
  assert.equal(epicIntent(undefined, 200), undefined);
  assert.equal(epicIntent("", 200), undefined);
});
