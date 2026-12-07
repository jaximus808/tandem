/**
 * `After:` by position (TDM-124): on a ticket of an epic, `After: 1` names that
 * epic's first ticket in creation order, so one epic_propose call can order
 * its own tickets. order.ts resolves it at every read; the board keeps the body
 * as written. No network: fetch is a fake board whose task states a test can
 * change.
 */
import "./vcs-off.js"; // the import order.test.ts uses; each test turns TANDEM_VCS on itself
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { orderGate, predecessors } from "../src/order.js";
import { flowModel } from "../src/pane/flow.js";

type PosTask = { id: string; ticketId: string; state: string; title: string; body?: string; epicId?: string };

let posBoard: PosTask[] = [];
let posRealFetch: typeof globalThis.fetch;
const POS_ENV = ["TANDEM_VCS", "TANDEM_ORDER_POLL_MS", "TANDEM_DATA_DIR", "TANDEM_DECISIONS", "TANDEM_VCS_REPO"] as const;
const posSaved = Object.fromEntries(POS_ENV.map((k) => [k, process.env[k]]));
let posTmp = "";
let epics = 0;

const posRaw = (t: PosTask) => ({
  id: t.id,
  ticketId: t.ticketId,
  state: t.state,
  proposedBy: "agent",
  createdAt: "2026-12-07T00:00:00Z",
  payload: { title: t.title, assignee: "agent", ...(t.body ? { body: t.body } : {}), ...(t.epicId ? { epicId: t.epicId } : {}) },
});

/** A new ticket on the fake board: born approved, as on an 'auto' board, numbered after the last. */
const posAdd = (payload: { title: string; body?: string; epicId?: string }) => {
  const t: PosTask = {
    id: `t-${posBoard.length + 1}`,
    ticketId: `TDM-${posBoard.length + 1}`,
    state: "approved",
    title: payload.title,
    ...(payload.body ? { body: payload.body } : {}),
    ...(payload.epicId ? { epicId: payload.epicId } : {}),
  };
  posBoard.push(t);
  return t;
};

beforeEach(() => {
  posBoard = [];
  epics = 0;
  posRealFetch = globalThis.fetch;
  process.env.TANDEM_VCS = "1";
  process.env.TANDEM_ORDER_POLL_MS = "20";
  posTmp = fs.mkdtempSync(path.join(os.tmpdir(), "order-positions-"));
  process.env.TANDEM_DATA_DIR = posTmp;
  process.env.TANDEM_DECISIONS = path.join(posTmp, "decisions.json");
  process.env.TANDEM_VCS_REPO = posTmp;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/state") return json({ canvas: {} });
    if (url.pathname.startsWith("/api/canvas/documents/")) return json({ notes: [] });
    if (url.pathname === "/api/canvas/queue/wait") {
      const ready = posBoard.filter((t) => t.state === "approved");
      return json({ status: ready.length ? "ready" : "timeout", actions: ready.map(posRaw), waitedMs: 0, timeoutSeconds: 1 });
    }
    if (url.pathname === "/api/canvas/actions/batch") {
      const made = (body.actions as any[]).map((a) => ({ ...posRaw(posAdd(a.payload)), payload: a.payload }));
      return json({ actions: made }, 201);
    }
    if (url.pathname === "/api/canvas/actions" && method === "POST") {
      if (body.type === "epic") return json({ id: `epic-${++epics}`, type: "epic", state: "approved", payload: body.payload }, 201);
      const t = posAdd(body.payload);
      return json({ ...posRaw(t), payload: body.payload }, 201);
    }
    if (url.pathname === "/api/canvas/actions") {
      const state = url.searchParams.get("state");
      const rows = posBoard.filter((t) => (!state || t.state === state) && url.searchParams.get("type") === "task");
      return json({ actions: rows.map(posRaw) });
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = posRealFetch;
  for (const k of POS_ENV) {
    if (posSaved[k] === undefined) delete process.env[k];
    else process.env[k] = posSaved[k];
  }
  fs.rmSync(posTmp, { recursive: true, force: true });
});

function posGateway(): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  gw.adoptSession(serializeSession({ token: "jwt", canvasId: "c", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" }));
  return gw;
}

const posQueue = async () => (await handleFacadeTool(posGateway(), "queue_next", {})) as Record<string, any>;
const posIds = (res: Record<string, any>) => res.tasks.map((t: any) => t.ticketId);
const posState = (ref: string, state: string) => (posBoard.find((t) => t.ticketId === ref)!.state = state);
const proposeEpic = async (tasks: Array<{ title: string; body: string }>) =>
  (await handleFacadeTool(posGateway(), "epic_propose", { title: "Ordered plan", body: "Three steps in order.", tasks })) as Record<string, any>;

test("an epic of [a, b (After: 1), c (After: 1, 2)] holds b until a is done and c until both are, with no warning", async () => {
  // Three tickets already on the board, so the epic's are TDM-4..6 and a position is not a ticket number.
  for (const n of [1, 2, 3]) posAdd({ title: `Earlier ${n}` }).state = "done";
  const res = await proposeEpic([
    { title: "Write the schema", body: "Add the table in src/schema.sql." },
    { title: "Read the rows", body: "Read them in src/read.ts.\nAfter: 1" },
    { title: "Show the badge", body: "Draw it in src/badge.ts.\nAfter: 1, 2" },
  ]);
  assert.equal("orderWarnings" in res, false, JSON.stringify(res.orderWarnings));

  const first = await posQueue();
  assert.deepEqual(posIds(first), ["TDM-4"]);
  assert.deepEqual(
    first.held.map((h: any) => [h.ticketId, h.waitsOn.map((p: any) => `${p.ref} ${p.state}`)]),
    [
      ["TDM-5", ["TDM-4 approved"]],
      ["TDM-6", ["TDM-4 approved", "TDM-5 approved"]],
    ]
  );

  posState("TDM-4", "done");
  const second = await posQueue();
  assert.deepEqual(posIds(second), ["TDM-5"]);
  assert.deepEqual(second.held.map((h: any) => [h.ticketId, h.waitsOn.map((p: any) => p.ref)]), [["TDM-6", ["TDM-5"]]]);

  posState("TDM-5", "done");
  const third = await posQueue();
  assert.deepEqual(posIds(third), ["TDM-6"]);
  assert.equal("held" in third, false);
});

test("queue_wait reads positions the same way: held while the first ticket runs, ready once it is done", async () => {
  await proposeEpic([
    { title: "Write the schema", body: "Add the table in src/schema.sql." },
    { title: "Read the rows", body: "Read them in src/read.ts.\nAfter: 1" },
  ]);
  posState("TDM-1", "executing");
  const timedOut = (await handleFacadeTool(posGateway(), "queue_wait", { timeoutSeconds: 1 })) as Record<string, any>;
  assert.equal(timedOut.status, "timeout");
  assert.deepEqual(timedOut.held.map((h: any) => [h.ticketId, h.waitsOn[0].ref]), [["TDM-2", "TDM-1"]]);

  setTimeout(() => posState("TDM-1", "done"), 100);
  const ready = (await handleFacadeTool(posGateway(), "queue_wait", { timeoutSeconds: 1 })) as Record<string, any>;
  assert.equal(ready.status, "ready");
  assert.deepEqual(posIds(ready), ["TDM-2"]);
});

test("a position past the epic's last ticket blocks the ticket with a clear reason", async () => {
  const res = await proposeEpic([
    { title: "Write the schema", body: "Add the table in src/schema.sql." },
    { title: "Read the rows", body: "Read them in src/read.ts.\nAfter: 3" },
  ]);
  const w = res.orderWarnings as string[];
  assert.ok(
    w.some((l) => l.startsWith("TDM-2 says After: 3 by position, which names nothing: its epic has 2 tickets.")),
    w.join("\n")
  );

  const q = await posQueue();
  assert.deepEqual(posIds(q), ["TDM-1"]);
  assert.deepEqual(q.blocked, [
    { id: "t-2", ticketId: "TDM-2", title: "Read the rows", blockedBy: [{ ref: "position 3", state: "missing", reason: "its epic has 2 tickets" }] },
  ]);
  assert.match(q._order, /TDM-2 waits on position 3 \(names nothing: its epic has 2 tickets\)/);
});

test("mixed After: TDM-4, 2 waits on the ref and on the epic's second ticket", async () => {
  for (const n of [1, 2, 3]) posAdd({ title: `Earlier ${n}` }).state = "done";
  posAdd({ title: "Base" }).state = "executing"; // TDM-4, in no epic
  const res = await proposeEpic([
    { title: "Write the schema", body: "Add the table in src/schema.sql." },
    { title: "Read the rows", body: "Read the rows in src/read.ts; test/read.test.ts passes." },
    { title: "Show the badge", body: "Draw it in src/badge.ts.\nAfter: TDM-4, 2" },
  ]);
  assert.equal("orderWarnings" in res, false, JSON.stringify(res.orderWarnings));

  const first = await posQueue();
  assert.deepEqual(posIds(first), ["TDM-5", "TDM-6"]);
  assert.deepEqual(first.held.map((h: any) => [h.ticketId, h.waitsOn.map((p: any) => `${p.ref} ${p.state}`)]), [
    ["TDM-7", ["TDM-4 executing", "TDM-6 approved"]],
  ]);

  posState("TDM-4", "done");
  assert.deepEqual((await posQueue()).held[0].waitsOn.map((p: any) => p.ref), ["TDM-6"]);

  posState("TDM-6", "done");
  assert.deepEqual(posIds(await posQueue()), ["TDM-5", "TDM-7"]);
});

test("a position on a ticket in no epic is warned about at proposal and ignored by the queue", async () => {
  posAdd({ title: "Base" }).state = "executing";
  const res = (await handleFacadeTool(posGateway(), "task_propose", {
    title: "Loose step",
    body: "Edit src/loose.ts.\nAfter: 1",
  })) as Record<string, any>;
  const w = res.orderWarnings as string[];
  assert.ok(w.some((l) => /^TDM-2 says After: 1 by position, but is in no epic/.test(l)), w.join("\n"));
  const q = await posQueue();
  assert.deepEqual(posIds(q), ["TDM-2"]);
  assert.equal("held" in q, false);
});

test("task_propose under an epic counts positions in it, the earlier tickets included", async () => {
  const res = await proposeEpic([
    { title: "Write the schema", body: "Add the table in src/schema.sql." },
    { title: "Read the rows", body: "Read the rows in src/read.ts; test/read.test.ts passes." },
  ]);
  const added = (await handleFacadeTool(posGateway(), "task_propose", {
    epicId: res.epicId,
    title: "Show the badge",
    body: "Draw it in src/badge.ts.\nAfter: 2",
  })) as Record<string, any>;
  assert.equal("orderWarnings" in added, false, JSON.stringify(added.orderWarnings));
  const q = await posQueue();
  assert.deepEqual(q.held.map((h: any) => [h.ticketId, h.waitsOn[0].ref]), [["TDM-3", "TDM-2"]]);
});

test("order.ts: positions count by ticket number, not board order; a duplicate counts once", () => {
  const board = [
    { id: "c", ticketId: "TDM-9", state: "approved", epicId: "e", body: "After: TDM-7, 1" },
    { id: "a", ticketId: "TDM-7", state: "executing", epicId: "e" },
    { id: "b", ticketId: "TDM-8", state: "done", epicId: "e" },
    { id: "x", ticketId: "TDM-1", state: "failed" },
  ];
  assert.deepEqual(predecessors(board[0], board).map((p) => p.ref), ["TDM-7"]);
  const gate = orderGate([board[0]], board);
  assert.deepEqual(gate.held.map((h) => h.waitsOn.map((p) => p.ref)), [["TDM-7"]]);
});

test("the pane's FLOW draws a position as a line from the epic's ticket", () => {
  const plan = [
    { id: "a", ticketId: "TDM-4", state: "approved", title: "Schema", epicId: "e" },
    { id: "b", ticketId: "TDM-5", state: "approved", title: "Reader", epicId: "e", body: "After: 1" },
    { id: "c", ticketId: "TDM-6", state: "approved", title: "Badge", epicId: "e", body: "After: 1, 2" },
  ];
  const m = flowModel(plan, plan);
  assert.equal(m.declared, true);
  assert.deepEqual(m.waves, [["a"], ["b"], ["c"]]);
  assert.deepEqual(m.outside, []);
  assert.deepEqual([...m.waiting].sort(), ["b", "c"]);
});
