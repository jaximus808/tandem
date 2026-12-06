/**
 * TDM-68: board_status returns the server's held fields.
 *
 * The server's task list says, for every executing ticket, how long it has been
 * held (`heldMinutes`), how long since its last report (`quietMinutes`) and
 * whether it is slow by the server's fixed rule (`slow`), with the limit and the
 * median that rule used. board_status passes them through on its in-flight rows
 * and computes none of them. What these show:
 *
 *   1. an in-flight row carries the fields exactly as the server sent them;
 *   2. a server that sends none (an older binary) adds none, and the row is
 *      what it was before.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: no worktree is made for a board read
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway } from "../src/gateway.js";
import { handleTool } from "../src/tools.js";
import { handleFacadeTool } from "../src/facade.js";

const CODE = "TESTCODE";

type Row = Record<string, unknown>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** One task as GET /api/canvas/actions?type=task lists it. */
function taskRow(n: number, state: string, over: Row = {}): Row {
  return {
    id: `task-${n}`,
    ticketId: `TDM-${n}`,
    state,
    payload: { title: `Ticket ${n}`, assignee: "agent", epicId: "epic-1" },
    ...over,
  };
}

/** Serve the reads board_status makes: the task list, and no epic rollup. */
function install(tasks: Row[]) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/mcp/auth") {
      return json({ token: "t", canvasId: "canvas-1", canvasName: "C", canvasCode: CODE });
    }
    if (url.pathname === "/api/canvas/agents" && method === "POST") {
      return json({ agentId: "agent-1", name: "reporter" }, 201);
    }
    if (url.pathname === "/api/canvas/epics") return json({ error: "not found" }, 404);
    if (url.pathname === "/api/canvas/actions") {
      return json({ actions: url.searchParams.get("type") === "epic" ? [] : tasks });
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return () => (globalThis.fetch = real);
}

async function boardStatus(tasks: Row[]): Promise<{ inFlight: Row[] }> {
  const restore = install(tasks);
  try {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    await handleTool(gw, "canvas_connect", { code: CODE, role: "planner", name: "reporter" });
    return (await handleFacadeTool(gw, "board_status", {})) as { inFlight: Row[] };
  } finally {
    restore();
  }
}

const HELD_FIELDS = ["heldMinutes", "quietMinutes", "slow", "slowAfterMinutes", "medianHeldMinutes"];

test("board_status returns the held fields the server sent on each in-flight ticket", async () => {
  const claimedAt = new Date(Date.now() - 60_000).toISOString();
  const res = await boardStatus([
    // Slow by the median rule: held 13, twice the median of 6 is 12.
    taskRow(1, "executing", {
      claimedBy: "worker-a",
      claimedAt,
      heldMinutes: 13,
      quietMinutes: 5,
      slow: true,
      slowAfterMinutes: 12,
      medianHeldMinutes: 6,
    }),
    // Not slow, by the 45 minute rule: the server sent no median.
    taskRow(2, "executing", {
      claimedBy: "worker-b",
      claimedAt,
      heldMinutes: 44,
      quietMinutes: 0,
      slow: false,
      slowAfterMinutes: 45,
    }),
    // Not executing: the server sends none of the fields and it is not in flight.
    taskRow(3, "done", { claimedBy: "worker-c", result: "did it" }),
  ]);

  assert.equal(res.inFlight.length, 2, "only the executing tickets are in flight");
  const [slow, ok] = res.inFlight;

  assert.equal(slow.ticketId, "TDM-1");
  assert.equal(slow.heldMinutes, 13);
  assert.equal(slow.quietMinutes, 5);
  assert.equal(slow.slow, true);
  assert.equal(slow.slowAfterMinutes, 12);
  assert.equal(slow.medianHeldMinutes, 6);

  assert.equal(ok.ticketId, "TDM-2");
  assert.equal(ok.heldMinutes, 44);
  // 0 and false are answers, not missing values.
  assert.equal(ok.quietMinutes, 0);
  assert.equal(ok.slow, false);
  assert.equal(ok.slowAfterMinutes, 45);
  assert.ok(!("medianHeldMinutes" in ok), "no median was used, so none is shown");

  // The rest of the row is what it was.
  assert.equal(slow.claimedBy, "worker-a");
  assert.equal(slow.claimedAt, claimedAt);
});

test("board_status adds no held fields when the server sent none", async () => {
  const res = await boardStatus([
    taskRow(1, "executing", { claimedBy: "worker-a", claimedAt: new Date().toISOString() }),
  ]);

  assert.equal(res.inFlight.length, 1);
  for (const field of HELD_FIELDS) {
    assert.ok(!(field in res.inFlight[0]), `${field} must not be made up by the gateway`);
  }
  assert.equal(res.inFlight[0].claimedBy, "worker-a");
});
