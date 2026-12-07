/**
 * TDM-136 — a ticket with a `Check:` line has a done condition.
 *
 * `no_done_condition` used to fire on a body whose only done condition was a
 * `Check:` command, the one landing actually runs. And on an approved ticket
 * the `_warnings` note told the agent "a fix is a follow-up ticket", so agents
 * filed tickets to fix wording.
 *
 * epic_propose reports warnings on its own answer. task_propose's answer
 * carries none: a ticket it files gets its warnings when task_get reads the
 * stored row, so that is the path tested for it here.
 *
 * No network: fetch is a fake board that keeps what was written.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: no git work in these tests
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

type Row = { id: string; ticketId: string; type: string; state: string; payload: Record<string, unknown> };

/** A fake board: writes keep their payload, task_get reads it back. `auto` births tickets approved. */
async function withCheckLineBoard(auto: boolean, run: (gw: Gateway) => Promise<void>): Promise<void> {
  const rows = new Map<string, Row>();
  let n = 0;
  const add = (type: string, payload: Record<string, unknown>): Row => {
    n += 1;
    const row = { id: `task-${n}`, ticketId: `TDM-${n}`, type, state: auto ? "approved" : "proposed", payload };
    rows.set(row.id, row);
    return row;
  };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/actions/batch" && method === "POST") {
      return json({ actions: (body.actions as any[]).map((a) => add(String(a.type ?? "task"), a.payload ?? {})) }, 201);
    }
    if (url.pathname === "/api/canvas/actions" && method === "POST") {
      return json(add(String(body?.type ?? "task"), body?.payload ?? {}), 201);
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one && method === "GET") {
      const row = rows.get(decodeURIComponent(one[1]));
      return row ? json({ action: row, linked: [] }) : json({ error: "task_not_found" }, 404);
    }
    if (url.pathname === "/api/canvas/meta") return json({ canvas: {} });
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  const gw = new Gateway({ apiUrl: "http://api.test" });
  gw.adoptSession(
    serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "check-line", agentId: "agent-1" })
  );
  try {
    await run(gw);
  } finally {
    globalThis.fetch = real;
  }
}

/** Names a surface; states no done condition in words. Only its last line can make it checkable. */
const WORK = "Move the session lookup out of RequireUser in `apps/api/internal/httpapi/auth.go` into its own func.";

const WITH_CHECK = [
  { title: "Split the session lookup", body: `${WORK}\nCheck: \`cd apps/api && go test ./...\`` },
  { title: "Split the token lookup", body: `${WORK}\n- Check: cd apps/api && go test ./internal/httpapi` },
  { title: "Split the cookie lookup", body: `${WORK}\nCheck api: \`go test ./...\`` },
];

const WITHOUT = [
  { title: "Split the user lookup", body: WORK },
  { title: "Split the agent lookup", body: `${WORK}\nCheck:` },
];

const doneWarned = (warnings: any[] | undefined): number[] =>
  (warnings ?? []).filter((w) => w.code === "no_done_condition").map((w) => w.index).sort();

test("epic_propose: a Check: line is a done condition; no Check and no stated condition still warns", async () => {
  await withCheckLineBoard(false, async (gw) => {
    const res = (await handleFacadeTool(gw, "epic_propose", { title: "Session lookups", tasks: [...WITH_CHECK, ...WITHOUT] })) as any;
    assert.deepEqual(doneWarned(res.warnings), [3, 4], JSON.stringify(res.warnings));
  });
});

test("task_propose: a ticket it files with a Check: line reads back with no no_done_condition", async () => {
  await withCheckLineBoard(false, async (gw) => {
    for (const t of WITH_CHECK) {
      const filed = (await handleFacadeTool(gw, "task_propose", t)) as any;
      assert.equal(doneWarned(filed.warnings).length, 0);
      const read = (await handleFacadeTool(gw, "task_get", { id: filed.id })) as any;
      assert.equal(read.action.payload.body, t.body, "task_get reads the row task_propose wrote");
      assert.deepEqual(doneWarned(read.quality), [], `${t.title}: ${JSON.stringify(read.quality)}`);
    }
  });
});

test("task_propose: a ticket with neither a Check: line nor a stated condition still warns", async () => {
  await withCheckLineBoard(false, async (gw) => {
    for (const t of WITHOUT) {
      const filed = (await handleFacadeTool(gw, "task_propose", t)) as any;
      const read = (await handleFacadeTool(gw, "task_get", { id: filed.id })) as any;
      assert.deepEqual(doneWarned(read.quality), [0], `${t.title}: ${JSON.stringify(read.quality)}`);
    }
  });
});

test("approved as filed: the _warnings note asks for no follow-up ticket", async () => {
  await withCheckLineBoard(true, async (gw) => {
    const res = (await handleFacadeTool(gw, "epic_propose", { title: "Session lookups", tasks: [...WITH_CHECK, ...WITHOUT] })) as any;
    assert.deepEqual(doneWarned(res.warnings), [3, 4]);
    const note = String(res._warnings);
    assert.match(note, /approved as filed/);
    assert.match(note, /File no follow-up ticket for a wording gap/);
    assert.doesNotMatch(note, /a fix is a follow-up ticket|task_propose with this `epicId`/);
  });
});
