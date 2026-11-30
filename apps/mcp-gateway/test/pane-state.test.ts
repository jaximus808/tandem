/**
 * The pane's data layer: one read of the board, the open questions and the
 * rule fires. A fake fetch stands in for the API (no network, never :7891), and
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { findCanvasCode, loadPaneState } from "../src/pane/state.js";
import { firesPath, writeQuestions, type DecisionQuestion } from "../src/vcs.js";

const CODE = "PANECODE";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A temp dir with TANDEM_DECISIONS inside it, one open question and one answered one. */
function decisionsEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-state-")));
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  const q = (id: string, status: DecisionQuestion["status"]): DecisionQuestion => ({
    id,
    key: `k-${id}`,
    status,
    question: `May TDM-1 add stripe? (${id})`,
    repo: "/work/shop",
    branch: "tandem/shop",
    ticket: { taskId: "task-1", ticketId: "TDM-1", title: "Add billing" },
    about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
    askedAt: "2026-11-01T00:00:00Z",
  });
  writeQuestions({ questions: [q("q-open", "open"), q("q-done", "answered")] }, env);
  const fires = Array.from({ length: 25 }, (_, i) =>
    JSON.stringify({ at: `2026-11-01T00:00:${String(i).padStart(2, "0")}Z`, ruleId: `r-${i}`, verdict: "deny", repo: "/work/shop", taskId: "t" })
  );
  fs.writeFileSync(firesPath(env), `${fires.join("\n")}\n`);
  return { root, env };
}

/** Serve the reads connect + board_status make, from a fixed board. */
function installBoard() {
  const real = globalThis.fetch;
  const now = Date.now();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") {
      return json({ token: "t", canvasId: "canvas-1", canvasName: "Shop", canvasCode: CODE });
    }
    if (url.pathname === "/api/canvas/epics") {
      return json({
        epics: [
          { id: "e-1", title: "Billing", state: "approved", tasks: { total: 3, byState: { executing: 1, approved: 1, done: 1 } }, done: [], drained: false, summaryNeeded: false },
          { id: "e-2", title: "Search", state: "proposed", tasks: { total: 2, byState: { proposed: 2 } }, done: [], drained: false, summaryNeeded: false },
        ],
      });
    }
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return json({ actions: [] });
      return json({
        actions: [
          {
            id: "t-1",
            ticketId: "TDM-1",
            state: "executing",
            claimedBy: "worker-a",
            claimedAt: new Date(now - 40 * 60_000).toISOString(),
            payload: { title: "Add billing", epicId: "e-1", progress: [{ at: new Date(now).toISOString(), note: "wired checkout" }] },
          },
          { id: "t-2", ticketId: "TDM-2", state: "proposed", payload: { title: "Index", epicId: "e-2" } },
          { id: "t-3", ticketId: "TDM-3", state: "proposed", payload: { title: "Query", epicId: "e-2" } },
        ],
      });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return () => (globalThis.fetch = real);
}

test("the board answer maps through to working and the waiting counts", async () => {
  const { root, env } = decisionsEnv();
  const restore = installBoard();
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.equal(state.offline, false);
    assert.deepEqual(state.canvas, { name: "Shop", code: CODE, url: `http://api.test/c/${CODE}` });
    assert.deepEqual(state.working, [
      { taskId: "t-1", ticketId: "TDM-1", title: "Add billing", holder: "worker-a", minutesHeld: 40, lastProgress: "wired checkout", stalled: true },
    ]);
    assert.equal(state.waitingOnYou.proposedEpics, 1);
    assert.equal(state.waitingOnYou.proposedTasks, 2);
    assert.deepEqual(state.waitingOnYou.questions.map((q) => q.id), ["q-open"], "only open questions");
    assert.deepEqual(state.epics.map((e) => [e.title, e.state, e.counts]), [
      ["Billing", "approved", { executing: 1, approved: 1, done: 1 }],
      ["Search", "proposed", { proposed: 2 }],
    ]);
    assert.equal(state.fires.length, 20, "the newest 20 fires");
    assert.equal(state.fires.at(-1)?.ruleId, "r-24");
    assert.equal(state.fires[0].ruleId, "r-5");
  } finally {
    restore();
  }
});

test("with the server unreachable the state is offline and still lists the open question", async () => {
  const { root, env } = decisionsEnv();
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as typeof globalThis.fetch;
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.equal(state.offline, true);
    assert.match(state.boardError ?? "", /Nothing is listening/);
    assert.equal(state.canvas, null);
    assert.equal(state.code, CODE);
    assert.deepEqual(state.waitingOnYou.questions.map((q) => q.id), ["q-open"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("a .mcp.json two directories above cwd supplies the code", async () => {
  const { root, env } = decisionsEnv();
  const cwd = path.join(root, "proj", "a", "b");
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(root, "proj", ".mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { tandem: { command: "npx", env: { TANDEM_CANVAS_CODE: CODE } } } }));
  // A nearer .mcp.json with no tandem entry does not stop the walk.
  fs.writeFileSync(path.join(root, "proj", "a", ".mcp.json"), JSON.stringify({ mcpServers: { other: {} } }));

  assert.deepEqual(findCanvasCode(cwd), { code: CODE, file });

  const restore = installBoard();
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd });
    assert.deepEqual(state.codeSource, { kind: "mcp.json", file });
    assert.equal(state.canvas?.code, CODE);
  } finally {
    restore();
  }

  // No code anywhere: questions and fires only, and not offline.
  const bare = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root });
  assert.equal(bare.code, null);
  assert.equal(bare.offline, false);
  assert.equal(bare.waitingOnYou.questions.length, 1);
});
