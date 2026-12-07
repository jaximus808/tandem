/**
 * TDM-128: a task_propose answer lists each created ticket as
 * { id, ticketId, title, state }, the way epic_propose does, and never echoes
 * the rows the server wrote (payload with the body, proposedBy, timestamps).
 * Everything else the answer carries stays: the ask, the rule check, the
 * statechart, order and app chart warnings.
 *
 * No network: fetch is a recorder. TANDEM_VCS is on so every warning field can
 * appear; the rules file is a temp file holding one deny rule.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

const ONE_DATABASE_TDM128 = {
  id: "one-database",
  say: "We already have SQLite. Do not add another database.",
  verdict: "deny",
  match: { deps: ["@supabase/*", "supabase"], hosts: ["*.supabase.co"], env: ["SUPABASE_*"] },
  example: { file: "package.json", text: '"@supabase/supabase-js": "^2.0.0",' },
};

/** Trips the deny rule and carries a chart with an unreachable state. */
const STORE_TDM128 = {
  title: "Store scores",
  body:
    "Add Supabase for the scores table in apps/api/src/scores.ts.\n\nStatechart: retry\n  failed -> sending : retry\n" +
    "  sending -> sent [final] : delivered\n  archived -> failed : restore\n\nDone when a score survives a restart.",
};
/** Waits on a ticket that does not exist. */
const BADGE_TDM128 = { title: "Score badge", body: "Show the best score in apps/web/src/Badge.tsx.\nAfter: TDM-99\nDone when the badge renders it." };

/** Run one facade call with TANDEM_VCS on, the rule above, and a recorder for fetch. */
async function proposeTdm128(args: Record<string, unknown>): Promise<Record<string, any>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "propose-compact-"));
  const rules = path.join(dir, "decisions.json");
  fs.writeFileSync(rules, JSON.stringify({ rules: [ONE_DATABASE_TDM128] }));
  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.TANDEM_VCS = "1";
  process.env.TANDEM_DECISIONS = rules;
  process.env.TANDEM_DATA_DIR = dir;
  process.env.TANDEM_VCS_REPO = dir;
  const real = globalThis.fetch;
  const row = (id: string, ticketId: string, payload: unknown) => ({
    id,
    ticketId,
    kind: "action",
    type: "task",
    state: "proposed",
    proposedBy: "agent:planner",
    createdAt: "2026-12-07T00:00:00Z",
    updatedAt: "2026-12-07T00:00:00Z",
    payload,
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/actions/batch" && method === "POST") {
      return json({ actions: (body.actions as any[]).map((a, i) => row(`task-${i + 1}`, `TDM-${i + 1}`, a.payload)) }, 201);
    }
    if (url.pathname === "/api/canvas/actions" && method === "POST") return json(row("task-1", "TDM-1", body.payload), 201);
    if (url.pathname === "/api/canvas/actions") return json({ actions: [] });
    return json({});
  }) as typeof globalThis.fetch;
  try {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" }));
    return (await handleFacadeTool(gw, "task_propose", args)) as Record<string, any>;
  } finally {
    globalThis.fetch = real;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every key anywhere in a JSON value, with its path. */
function keyPaths(v: unknown, at = "$"): string[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => keyPaths(x, `${at}[${i}]`));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...keyPaths(x, `${at}.${k}`)]);
  return [];
}

const ECHOED = /\.(body|payload|proposedBy|createdAt|updatedAt)$/;

test("a two-ticket task_propose answer lists each ticket compact and echoes no body or payload anywhere", async () => {
  const res = await proposeTdm128({ tasks: [STORE_TDM128, BADGE_TDM128] });

  assert.deepEqual(res.tasks, [
    { id: "task-1", ticketId: "TDM-1", title: "Store scores", state: "proposed" },
    { id: "task-2", ticketId: "TDM-2", title: "Score badge", state: "proposed" },
  ]);
  assert.equal("actions" in res, false, "the list is `tasks`, as on epic_propose");
  assert.deepEqual(keyPaths(res).filter((p) => ECHOED.test(p)), [], "nothing the agent just wrote comes back");

  // Every other field the answer carried is still there.
  for (const key of [
    "url",
    "tellHuman",
    "held",
    "_next",
    "decisionWarnings",
    "_decisionWarnings",
    "statechartWarnings",
    "orderWarnings",
    "_orderWarnings",
    "appChart",
    "_appChart",
  ]) {
    assert.ok(key in res, `answer keeps \`${key}\``);
  }
  assert.match(res.tellHuman, /2 proposed tasks/);
  assert.match(res.tellHuman, /TDM-1\.\.TDM-2/);
  assert.equal(res.decisionWarnings[0].ticketId, "TDM-1");
  assert.match(res.statechartWarnings[0], /^TDM-1, chart "retry"/);
  assert.ok((res.orderWarnings as string[]).some((l) => /^TDM-2 says After: TDM-99/.test(l)), res.orderWarnings.join("\n"));
});

test("a one-ticket task_propose answer carries { id, ticketId, title, state } and no body or payload", async () => {
  const res = await proposeTdm128(BADGE_TDM128);
  assert.equal(res.id, "task-1");
  assert.equal(res.ticketId, "TDM-1");
  assert.equal(res.title, "Score badge");
  assert.equal(res.state, "proposed");
  assert.deepEqual(keyPaths(res).filter((p) => ECHOED.test(p)), []);
  for (const key of ["kind", "type", "tasks", "actions"]) assert.equal(key in res, false, `no \`${key}\``);
  assert.match(res.tellHuman, /Task "Score badge"/);
  assert.ok("orderWarnings" in res);
  assert.ok("_next" in res);
});
