/**
 * TDM-122 — answers that told agents the wrong thing (Cut Sheet LOG #7, #11, #15).
 *
 * 1. epic_propose's `_warnings` advised task_amend because "the tickets are still
 *    'proposed'", even on an 'auto' board where they were born approved and
 *    task_amend refuses them. The advice now follows each ticket's stored state.
 * 2. rule_propose's `tellHuman` handed the owner a `tdmcli rules take` command.
 *    The owner saves a rule in the pane; the CLI's own help still names the command.
 * 3. setup's closing line said "make me a tandem canvas": the word is board.
 *
 * No network: fetch is a recorder. The data dir is a temp dir, so ~/.tandem is
 * never read or written.
 */
import "./vcs-off.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-copy-auto-")));
process.env.TANDEM_DATA_DIR = path.join(ROOT, "tandem");
delete process.env.TANDEM_DECISIONS;

import { test } from "node:test";
import assert from "node:assert/strict";

import { ticketWarningsNote, type TicketWarning } from "@agentcanvas/shared/ticket-quality";
import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { runSetup, type SetupDeps } from "../src/setup.js";
import type { UpDeps } from "../src/up.js";

// ── Harness ──────────────────────────────────────────────────────────────────

/** Answers the epic POST and the batch POST; on `auto`, what is not held is born approved. */
async function withBoard(auto: boolean, run: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const born = (held: unknown) => (auto && !held ? "approved" : "proposed");
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), { status: 201, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/actions/batch") {
      return json({
        actions: (body.actions as any[]).map((a, i) => ({
          id: `task-${i + 1}`,
          ticketId: `TDM-${i + 1}`,
          type: "task",
          state: born(a.payload?.requiresApproval),
          payload: a.payload,
        })),
      });
    }
    return json({ id: "epic-1", type: body?.type, state: born(body?.payload?.requiresApproval), payload: body?.payload });
  }) as typeof globalThis.fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

function gateway(projectDir?: string): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test", ...(projectDir ? { projectDir } : {}) });
  gw.adoptSession(
    serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "copy-tester", agentId: "agent-1" })
  );
  return gw;
}

/** Two mushy tickets (no surface, no done condition) and one a rule can not fault. */
const MUSHY_PLAN = [
  { title: "Fix auth", body: "Clean up the auth stuff so it is less annoying to deal with day to day." },
  { title: "Tidy messaging", body: "Make the messaging part nicer so people stop complaining about it so much." },
  {
    title: "Split the session lookup out of RequireUser",
    body: "apps/api/internal/httpapi/auth.go: move the lookup into its own func. Done when go test ./... passes.",
  },
];

const warning = (index: number, ticketId?: string): TicketWarning => ({
  code: "no_surface_named",
  index,
  title: `t${index}`,
  message: "Names no surface.",
  ...(ticketId ? { ticketId } : {}),
});

// ── 1. The warnings note follows the ticket's state ──────────────────────────

test("on an 'auto' board the warned tickets were approved as filed: the note says no amend and no follow-up ticket", async () => {
  await withBoard(true, async () => {
    const res = (await handleFacadeTool(gateway(), "epic_propose", { title: "Launch fixes", tasks: MUSHY_PLAN })) as Record<string, any>;
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "approved", "approved"]);
    assert.ok(res.warnings.length > 0, "the mushy tickets warn");
    const note = String(res._warnings);
    assert.match(note, /approved as filed, so task_amend refuses them/);
    assert.match(note, /File no follow-up ticket for a wording gap/);
    assert.doesNotMatch(note, /a fix is a follow-up ticket|task_propose with this `epicId`/);
    assert.doesNotMatch(note, /still 'proposed'|yours to edit|using task_amend/);
    assert.match(note, /do NOT block approval/);
  });
});

test("off 'auto' the tickets are still proposed: the note keeps the amend advice", async () => {
  await withBoard(false, async () => {
    const res = (await handleFacadeTool(gateway(), "epic_propose", { title: "Launch fixes", tasks: MUSHY_PLAN })) as Record<string, any>;
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["proposed", "proposed", "proposed"]);
    const note = String(res._warnings);
    assert.match(note, /Fix the ones you agree with using task_amend \(the tickets are still 'proposed', so they are yours to edit\)/);
    assert.match(note, /an amend that fixes one makes it disappear everywhere/);
    assert.doesNotMatch(note, /approved as filed|follow-up ticket/);
  });
});

test("a batch split by the policy names which tickets to amend and which to leave as filed", () => {
  const note = ticketWarningsNote([warning(0, "TDM-1"), warning(1, "TDM-2"), warning(1, "TDM-2")], 3, ["approved", "proposed", "approved"]);
  assert.match(note, /^3 quality warning\(s\) across 2 of 3 ticket\(s\)\./);
  assert.match(note, /TDM-2 still 'proposed': fix those with task_amend\. TDM-1 approved as filed: the worker reads these on task_get\. File no follow-up ticket/);
  assert.doesNotMatch(note, /yours to edit/);
});

test("no states passed reads as proposed, and a ticket with no ref yet is named by its index", () => {
  assert.match(ticketWarningsNote([warning(0)], 1), /using task_amend \(the tickets are still 'proposed'/);
  assert.match(ticketWarningsNote([warning(0), warning(2)], 3, ["proposed", "approved", "approved"]), /tasks\[0\] still 'proposed'.* tasks\[2\] approved as filed/);
});

// ── 2. rule_propose hands the owner no command ───────────────────────────────

test("rule_propose's tellHuman sends the owner to the pane and names no command", async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, "not-a-repo-"));
  const answer = (await handleFacadeTool(gateway(dir), "rule_propose", {
    say: "Use the Factory SDK, not the Claude API.",
    verdict: "deny",
    dep: "@anthropic-ai/sdk",
    import: ["@anthropic-ai/sdk"],
    example: 'import Anthropic from "@anthropic-ai/sdk";',
    id: "copy-factory-sdk",
    reason: "The owner said so.",
  })) as Record<string, any>;
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.match(answer.tellHuman, /It is not in force until the owner saves it: a on it under Waiting in the pane\.$/);
  assert.doesNotMatch(answer.tellHuman, /tdmcli|rules take|terminal/);
});

// ── 3. setup says board ──────────────────────────────────────────────────────

test("setup's closing line asks for a Tandem board, not a canvas", async () => {
  const out: string[] = [];
  const files = new Map<string, string>();
  let healthy = false;
  const up: UpDeps = {
    env: {},
    platform: "darwin",
    arch: "arm64",
    version: "latest",
    exists: (p) => files.has(p),
    mkdirp: () => {},
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, data) => void files.set(p, typeof data === "string" ? data : Buffer.from(data).toString("utf8")),
    removeFile: (p) => void files.delete(p),
    which: (name) => (name === "tandem" ? "/usr/local/bin/tandem" : null),
    fetch: async () => ({ status: 404, ok: false, bytes: async () => new Uint8Array(), text: async () => "" }),
    health: async () => (healthy ? { ok: true, version: "0.1.1" } : { ok: false }),
    spawnDetached: () => {
      healthy = true;
      return 4242;
    },
    spawnForeground: async () => 0,
    openBrowser: () => {},
    alive: () => true,
    kill: () => true,
    sleep: async () => {},
    out: (l) => void out.push(l),
    err: () => {},
  };
  const deps: SetupDeps = {
    up,
    home: "/home/u",
    cwd: "/proj",
    which: (name) => (name === "claude" ? "/usr/local/bin/claude" : null),
    run: async () => ({ code: 0, stdout: "Added stdio MCP server tandem\n", stderr: "" }),
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, c) => void files.set(p, c),
    out: (l) => void out.push(l),
    err: () => {},
  };
  const code = await runSetup(
    {
      project: false,
      claudeMd: true,
      skill: true,
      help: false,
      up: { port: 7891, dataDir: "/home/u/.tandem", open: true, foreground: false, help: false },
    },
    deps
  );
  assert.equal(code, 0);
  const at = out.findIndex((l) => /Then in any session:/.test(l));
  assert.ok(at >= 0, out.join("\n"));
  const closing = out.slice(at, at + 2).map((l) => l.trim()).join(" ");
  assert.equal(
    closing,
    "Then in any session: build the usual way and tell the agent to use Tandem. /tdm opens the pane beside the session. `tdmcli init --write` inside a repo pins it to its own board."
  );
  assert.doesNotMatch(closing, /canvas/);
});
