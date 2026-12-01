/**
 * The default gateway, with TANDEM_VCS unset: ticket worktrees and the
 * decision gate are on. The flag-off path is pinned by every test file that
 * imports vcs-off.ts; this one pins what an upgraded user gets with no setting.
 *
 * No network: global fetch is replaced with a recorder. No git repo: the
 * gateway's repo dir is a plain temp folder.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { handleTool } from "../src/tools.js";
import { FACADE_TOOLS } from "../src/server.js";
import { VCS_COMPLETE_STEP, VCS_HANDOFF_STEP, vcsEnabled } from "../src/vcs.js";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-vcs-default-")));
process.env.TANDEM_DATA_DIR = path.join(tmp, "data");
process.env.TANDEM_VCS_REPO = path.join(tmp, "plain");
fs.mkdirSync(process.env.TANDEM_VCS_REPO);

const READY = [1, 2].map((n) => ({
  id: `task-${n}`,
  state: "approved",
  ticketId: `TDM-${n}`,
  proposedBy: "agent",
  createdAt: "2026-12-01T00:00:00Z",
  payload: { title: `Ticket ${n}`, assignee: "agent" },
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function withBoard<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "c", canvasName: "C", canvasCode: "TESTCODE" });
    if (url.pathname === "/api/canvas/agents") return json({ agentId: "planner-1" }, 201);
    if (url.pathname === "/api/canvas/actions") return json({ actions: READY });
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

test("unset TANDEM_VCS is on, and task_claim advertises `workspace`", () => {
  assert.equal(vcsEnabled(), true);
  const claim = FACADE_TOOLS.find((t) => t.name === "task_claim");
  assert.ok(claim);
  assert.ok("workspace" in ((claim.inputSchema as { properties?: object }).properties ?? {}));
});

test("the default handoff says what to do with a workspace and without one, and keeps the shared-checkout conventions for a parallel read", async () => {
  await withBoard(async () => {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    await handleTool(gw, "canvas_connect", { code: "TESTCODE", role: "planner", name: "p" });
    const out = (await handleFacadeTool(gw, "queue_next", {})) as { tasks: Array<{ handoff: { steps: string[] } }> };
    assert.equal(out.tasks.length, 2);
    for (const t of out.tasks) {
      const steps = t.handoff.steps;
      assert.ok(steps.includes(VCS_HANDOFF_STEP));
      assert.ok(steps.includes(VCS_COMPLETE_STEP));
      assert.ok(steps.some((s) => s.startsWith("If you got no workspace: You are one of SEVERAL workers")));
      assert.match(VCS_HANDOFF_STEP, /If it carries none .*work in the current checkout as usual/);
      assert.match(VCS_COMPLETE_STEP, /Without one, add `links`/);
    }
  });
});
