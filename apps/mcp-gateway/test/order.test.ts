/**
 * `After:` lines: a ticket names what it waits on, and with TANDEM_VCS=1 the
 * queue holds it until that is done (order.ts, the queue cases in facade.ts).
 * No network: fetch is a fake board whose task states a test can change.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { parseAfter } from "../src/order.js";

type Task = { id: string; ticketId: string; state: string; title: string; body?: string; assignee?: string };

let board: Task[] = [];
let realFetch: typeof globalThis.fetch;
const ENV_KEYS = ["TANDEM_VCS", "TANDEM_ORDER_POLL_MS", "TANDEM_DATA_DIR", "TANDEM_DECISIONS", "TANDEM_VCS_REPO"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let tmp = "";

const raw = (t: Task) => ({
  id: t.id,
  ticketId: t.ticketId,
  state: t.state,
  proposedBy: "agent",
  createdAt: "2026-11-30T00:00:00Z",
  payload: { title: t.title, assignee: t.assignee ?? "agent", ...(t.body ? { body: t.body } : {}) },
});

beforeEach(() => {
  board = [];
  realFetch = globalThis.fetch;
  process.env.TANDEM_ORDER_POLL_MS = "20";
  // Never the real ~/.tandem or a real repo: no rules file, and a folder that is not a repo.
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "order-"));
  process.env.TANDEM_DATA_DIR = tmp;
  process.env.TANDEM_DECISIONS = path.join(tmp, "decisions.json");
  process.env.TANDEM_VCS_REPO = tmp;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/state") return json({ canvas: {} });
    if (url.pathname === "/api/canvas/queue/wait") {
      const ready = board.filter((t) => t.state === "approved");
      return json({ status: ready.length ? "ready" : "timeout", actions: ready.map(raw), waitedMs: 0, timeoutSeconds: 1 });
    }
    if (url.pathname === "/api/canvas/actions/batch") {
      const body = JSON.parse(String(init?.body));
      const made = (body.actions as any[]).map((a, i) => {
        const t: Task = { id: `new-${i + 1}`, ticketId: `TDM-${board.length + 1}`, state: "proposed", title: a.payload.title, body: a.payload.body };
        board.push(t);
        return { ...raw(t), payload: a.payload };
      });
      return json({ actions: made }, 201);
    }
    if (url.pathname === "/api/canvas/actions") {
      const state = url.searchParams.get("state");
      const rows = board.filter((t) => (!state || t.state === state) && url.searchParams.get("type") === "task");
      return json({ actions: rows.map(raw) });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function gateway(): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  gw.adoptSession(serializeSession({ token: "jwt", canvasId: "c", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" }));
  return gw;
}

const vcs = (on: boolean) => {
  if (on) process.env.TANDEM_VCS = "1";
  else process.env.TANDEM_VCS = "0";
};

const queueNext = async () => (await handleFacadeTool(gateway(), "queue_next", {})) as Record<string, any>;
const ids = (res: Record<string, any>) => res.tasks.map((t: any) => t.ticketId);

test("the After: line parses with refs and with positions", () => {
  assert.deepEqual(parseAfter("Do the thing.\nAfter: TDM-41, `tdm-42` and #7\nCheck: `true`"), { refs: ["TDM-41", "TDM-42", "#7"], positions: [] });
  assert.deepEqual(parseAfter("After: 1, 2"), { refs: [], positions: [1, 2] });
  assert.equal(parseAfter("Run this after the build."), undefined);
});

test("an unknown ref and a cycle each come back as a warning naming the tickets", async () => {
  vcs(true);
  board = [{ id: "a", ticketId: "TDM-1", state: "done", title: "Base" }];
  const res = (await handleFacadeTool(gateway(), "task_propose", {
    tasks: [
      { title: "Left", body: "Edit src/a.ts.\nAfter: TDM-3" },
      { title: "Right", body: "Edit src/b.ts.\nAfter: TDM-2, TDM-99" },
    ],
  })) as Record<string, any>;
  const w = res.orderWarnings as string[];
  assert.ok(w.some((l) => /^TDM-3 says After: TDM-99, which names nothing/.test(l)), w.join("\n"));
  assert.ok(w.some((l) => /^TDM-2, TDM-3 wait on each other in a cycle/.test(l)), w.join("\n"));
});

test("queue_next holds a ticket while its predecessor executes and returns it once that is done", async () => {
  vcs(true);
  board = [
    { id: "a", ticketId: "TDM-1", state: "executing", title: "Schema" },
    { id: "b", ticketId: "TDM-2", state: "approved", title: "Reader", body: "Read it.\nAfter: TDM-1" },
    { id: "c", ticketId: "TDM-3", state: "approved", title: "Badge" },
  ];
  const first = await queueNext();
  assert.deepEqual(ids(first), ["TDM-3"]);
  assert.deepEqual(first.held, [{ id: "b", ticketId: "TDM-2", title: "Reader", waitsOn: [{ ref: "TDM-1", state: "executing", title: "Schema" }] }]);
  assert.match(first._order, /1 approved ticket\(s\) are held back .*TDM-2 waits on TDM-1 \(executing\)/);

  board[0].state = "done";
  const after = await queueNext();
  assert.deepEqual(ids(after), ["TDM-2", "TDM-3"]);
  assert.equal("held" in after, false);
});

test("a failed predecessor reports the ticket as blocked; queue_wait says so instead of waiting", async () => {
  vcs(true);
  board = [
    { id: "a", ticketId: "TDM-1", state: "failed", title: "Schema" },
    { id: "b", ticketId: "TDM-2", state: "approved", title: "Reader", body: "After: TDM-1" },
  ];
  const res = await queueNext();
  assert.deepEqual(res.tasks, []);
  assert.deepEqual(res.blocked.map((b: any) => [b.ticketId, b.blockedBy[0].ref, b.blockedBy[0].state]), [["TDM-2", "TDM-1", "failed"]]);

  const waited = (await handleFacadeTool(gateway(), "queue_wait", { timeoutSeconds: 1 })) as Record<string, any>;
  assert.equal(waited.status, "blocked");
  assert.deepEqual(waited.tasks, []);
});

test("queue_wait keeps waiting while everything approved is held, and answers ready when it can start", async () => {
  vcs(true);
  board = [
    { id: "a", ticketId: "TDM-1", state: "executing", title: "Schema" },
    { id: "b", ticketId: "TDM-2", state: "approved", title: "Reader", body: "After: TDM-1" },
  ];
  const timedOut = (await handleFacadeTool(gateway(), "queue_wait", { timeoutSeconds: 1 })) as Record<string, any>;
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.held[0].ticketId, "TDM-2");

  setTimeout(() => (board[0].state = "done"), 100);
  const ready = (await handleFacadeTool(gateway(), "queue_wait", { timeoutSeconds: 1 })) as Record<string, any>;
  assert.equal(ready.status, "ready");
  assert.deepEqual(ids(ready), ["TDM-2"]);
});

test("flag off: queue_next lists every approved ticket, with no order fields", async () => {
  vcs(false);
  board = [
    { id: "a", ticketId: "TDM-1", state: "executing", title: "Schema" },
    { id: "b", ticketId: "TDM-2", state: "approved", title: "Reader", body: "After: TDM-1" },
  ];
  const res = await queueNext();
  assert.deepEqual(ids(res), ["TDM-2"]);
  assert.equal("held" in res, false);
  assert.equal("_order" in res, false);
});
