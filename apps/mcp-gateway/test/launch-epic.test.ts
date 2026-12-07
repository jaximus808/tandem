/**
 * agent_launch's `epic` form (launch/tool.ts, with the depth and
 * one-dispatcher-per-epic rules in launch/spawn.ts `canStart`): one child
 * orchestrator for one approved epic, every refusal the form adds, what a
 * child orchestrator's own gateway may launch, and the HTTP gateway, where
 * launching is off.
 *
 * No network: fetch is a fake API that serves a board of epics and tickets. No
 * agent is started: every harness here is a node script from a
 * `harnesses.json` in a temp TANDEM_DATA_DIR, so the real ~/.tandem is never
 * read. No call leaves `harness` out, because the default is the real
 * `claude`. Every test ends the processes it started, also when an assertion
 * fails.
 */
import "./vcs-default.js"; // TANDEM_VCS unset: After: lines hold a ticket back, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0 and nobody's child orchestrator
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { harnessesPath, orchestratorPrompt, workerPrompt, type WorkerHandoff } from "../src/launch/harness.js";
import { MAX_LAUNCH_DEPTH, canStart, launchEpic, launchLogPath, readLaunches, type Launch, type LaunchFor } from "../src/launch/spawn.js";
import { AGENT_LAUNCH_TOOL, launchEnabled, type LaunchTicket } from "../src/launch/tool.js";
import { FACADE_TOOLS, manifestFor } from "../src/server.js";
import { handleTool } from "../src/tools.js";

const PKG_DIR_TDM13 = fileURLToPath(new URL("..", import.meta.url));
const FAKE_TDM13 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const HTTP_TDM13 = fileURLToPath(new URL("./fixtures/launch-http-tdm13.ts", import.meta.url));

const CODE_TDM13 = "LNCH13EP";
/** Long and odd on purpose, so finding it anywhere in what a child was given means the session leaked. */
const TOKEN_TDM13 = "jwt-TDM13-secret-token-zyxwvutsrqponmlkjihgfedcba-9876543210";
const PLANNER_TDM13 = "0b0b0b0b-1111-4222-8333-555555555555";

const uuidTdm13 = (n: number) => `${String(n).padStart(8, "0")}-eeee-4fff-8aaa-bbbbbbbbbbbb`;

type EpicTdm13 = { id: string; kind: string; type: string; state: string; proposedBy: string; createdAt: string; payload: { title: string } };

const epicTdm13 = (n: number, state: string, title: string): EpicTdm13 => ({
  id: uuidTdm13(900 + n),
  kind: "action",
  type: "epic",
  state,
  proposedBy: "agent:planner",
  createdAt: "2026-12-02T00:00:00Z",
  payload: { title },
});

const REEL_TDM13 = epicTdm13(1, "approved", "Cut the reel");
const COLOUR_TDM13 = epicTdm13(2, "proposed", "Colour pass");
const SOUND_TDM13 = epicTdm13(3, "approved", "Sound mix");
const CAPTIONS_TDM13 = epicTdm13(4, "approved", "Titles and captions");
const TRAILER_TDM13 = epicTdm13(5, "approved", "Titles for the trailer");
const EMPTY_TDM13 = epicTdm13(6, "approved", "Empty batch");
const OLD_TDM13 = epicTdm13(7, "rejected", "Old idea");
const EPICS_TDM13 = [REEL_TDM13, COLOUR_TDM13, SOUND_TDM13, CAPTIONS_TDM13, TRAILER_TDM13, EMPTY_TDM13, OLD_TDM13];

type TicketTdm13 = LaunchTicket & { kind: string; type: string };

const ticketTdm13 = (n: number, state: string, epic: EpicTdm13 | undefined, over: { assignee?: string; body?: string; claimedBy?: string } = {}): TicketTdm13 => ({
  id: uuidTdm13(n),
  kind: "action",
  type: "task",
  state,
  ticketId: `TDM-${n}`,
  proposedBy: "agent:planner",
  createdAt: "2026-12-02T00:00:00Z",
  ...(over.claimedBy ? { claimedBy: over.claimedBy } : {}),
  payload: {
    title: `Ticket number ${n}`,
    assignee: over.assignee ?? "agent",
    body: over.body ?? `Surface: file-${n}.ts\n\nDone when: it works.`,
    ...(epic ? { epicId: epic.id } : {}),
  },
});

/** The board the fake API serves. */
const BOARD_TDM13: TicketTdm13[] = [
  // "Cut the reel": one ready ticket, one behind it, one done, one a human's.
  ticketTdm13(1, "approved", REEL_TDM13),
  ticketTdm13(2, "approved", REEL_TDM13, { body: "After: TDM-1\n\nSurface: two.ts" }),
  ticketTdm13(3, "done", REEL_TDM13),
  ticketTdm13(4, "approved", REEL_TDM13, { assignee: "human" }),
  // "Colour pass" is proposed, and so is its ticket.
  ticketTdm13(5, "proposed", COLOUR_TDM13),
  // "Sound mix" is finished.
  ticketTdm13(6, "done", SOUND_TDM13),
  ticketTdm13(7, "failed", SOUND_TDM13),
  // "Titles and captions": approved, and nothing in it can start.
  ticketTdm13(8, "executing", CAPTIONS_TDM13, { claimedBy: "worker-x" }),
  ticketTdm13(9, "approved", CAPTIONS_TDM13, { body: "After: TDM-8\n\nSurface: nine.ts" }),
  ticketTdm13(10, "approved", CAPTIONS_TDM13, { assignee: "human" }),
  ticketTdm13(11, "proposed", CAPTIONS_TDM13),
  ticketTdm13(12, "approved", CAPTIONS_TDM13, { claimedBy: "worker-y" }),
  ticketTdm13(13, "approved", CAPTIONS_TDM13, { body: "After: TDM-7\n\nSurface: thirteen.ts" }),
  // "Titles for the trailer": one ready ticket.
  ticketTdm13(14, "approved", TRAILER_TDM13),
  // In no epic.
  ticketTdm13(15, "approved", undefined),
];

type CallTdm13 = { method: string; path: string };

const jsonTdm13 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner, the epics and the board above. Every write but the two of a connect throws. */
async function withApiTdm13<T>(run: (calls: CallTdm13[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: CallTdm13[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return jsonTdm13({ token: TOKEN_TDM13, canvasId: "canvas-tdm13", canvasName: "Epic launch board", canvasCode: CODE_TDM13 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm13({ agentId: PLANNER_TDM13, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`agent_launch must only read the board, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") {
      return jsonTdm13({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: { [PLANNER_TDM13]: { id: PLANNER_TDM13, kind: "agent", name: "main-orchestrator", role: "planner" } } } });
    }
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return jsonTdm13({ actions: EPICS_TDM13 });
      const state = url.searchParams.get("state");
      const assignee = url.searchParams.get("assignee");
      return jsonTdm13({ actions: BOARD_TDM13.filter((t) => (!state || t.state === state) && (!assignee || t.payload?.assignee === assignee)) });
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = [...BOARD_TDM13, ...EPICS_TDM13].find((t) => t.id === ref || ("ticketId" in t && t.ticketId === ref));
      return hit ? jsonTdm13({ action: hit }) : jsonTdm13({ error: "task_not_found", message: `no task ${ref} on this canvas` }, 404);
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

const killTdm13 = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

/** Prints its argv and its whole environment as one line of JSON, then ends. */
const DUMP_SCRIPT_TDM13 = "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), env: process.env }) + '\\n')";

const LAUNCH_ENV_TDM13 = ["TANDEM_LAUNCH_DEPTH", "TANDEM_LAUNCH_EPIC", "TANDEM_PARENT_AGENT_ID"];

type DirsTdm13 = { data: string; work: string; env: Record<string, string | undefined> };

/**
 * A temp data dir with the owner's harnesses.json, and a temp folder the
 * gateway "runs in". Both are set in this process's environment for the test
 * and put back after it. When the test ends, every process still alive in the
 * board's state.json is killed.
 */
function dirsTdm13(t: TestContext): DirsTdm13 {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-epic-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-epic-work-")));
  const env = { TANDEM_DATA_DIR: data };
  fs.writeFileSync(
    harnessesPath(env),
    JSON.stringify({
      maxProcesses: 6,
      harnesses: {
        fake: {
          command: process.execPath,
          args: [FAKE_TDM13, "{prompt}", ...LAUNCH_ENV_TDM13.flatMap((name) => ["--env", name]), "--print", "{mcp_json}", ["--print", "model={model}"], "--print", "ready", "--sleep", "60000"],
        },
        dump: { command: process.execPath, args: ["-e", DUMP_SCRIPT_TDM13, "--", "{prompt}", "{mcp_json}", ["--model", "{model}"]] },
      },
    })
  );
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so a launch starts in it with no warning.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: CODE_TDM13 } } } }));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(CODE_TDM13, env)) {
      if (!launch.alive || !launch.pid) continue;
      killTdm13(launch.pid);
      killed.push(launch.name);
    }
    // This process started them, so it records each one's end. Wait for that write before the dir goes.
    const recorded = () => readLaunches(CODE_TDM13, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
    for (const end = Date.now() + 3000; !recorded() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    await settleBoardNotes(); // the connect's note of this folder, before its dir goes
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [data, work]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { data, work, env };
}

/** Run `fn` with these environment values, then put the old ones back. This is how a test stands in for another process's gateway. */
async function withEnvTdm13<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The environment of the gateway of a child orchestrator the main orchestrator launched on `epic`. */
const childEnvTdm13 = (epic: EpicTdm13) => ({ TANDEM_LAUNCH_DEPTH: "1", TANDEM_LAUNCH_EPIC: epic.id, TANDEM_PARENT_AGENT_ID: PLANNER_TDM13 });

/** A gateway connected and registered as the main orchestrator, and its session handle. */
async function plannerTdm13(): Promise<{ gw: Gateway; handle: string }> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM13, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, PLANNER_TDM13);
  return { gw, handle: res.session };
}

type AnswerTdm13 = {
  launched: boolean;
  refusal?: string;
  reason?: string;
  _next?: string;
  name?: string;
  harness?: string;
  model?: string;
  pid?: number;
  log?: string;
  ticketId?: string;
  epicId?: string;
  epicTitle?: string;
};

/** Call agent_launch the way a model does: through the facade, with its session handle among the arguments. */
const launchTdm13 = (gw: Gateway, handle: string | undefined, args: Record<string, unknown>) =>
  handleFacadeTool(gw, "agent_launch", { ...args, ...(handle ? { session: handle } : {}) }) as Promise<AnswerTdm13>;

/** A refusal: `launched: false`, the code, a reason and a `_next`, and nothing else. */
function refusedTdm13(answer: AnswerTdm13, refusal: string): AnswerTdm13 {
  assert.equal(answer.launched, false, JSON.stringify(answer));
  assert.equal(answer.refusal, refusal, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "launched", "reason", "refusal"]);
  assert.ok(answer.reason && answer._next);
  return answer;
}

async function untilTdm13<T>(what: string, read: () => T | undefined | false | null, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** What the fake agent wrote once it had printed everything it was given. */
const outputTdm13 = (log: string) =>
  untilTdm13("the fake agent's output", () => {
    const now = fs.readFileSync(log, "utf8");
    return now.includes("\nready\n") ? now : undefined;
  });

const promptOfTdm13 = (output: string) => JSON.parse((output.split("\n").find((line) => line.startsWith("arg=")) ?? "arg=null").slice("arg=".length)) as string;

const readsTdm13 = (calls: CallTdm13[]) => calls.filter((c) => c.path !== "/api/mcp/auth" && !c.path.startsWith("/api/canvas/agents"));

// ── The manifest ─────────────────────────────────────────────────────────────

test("agent_launch advertises `task` and `epic`, requires neither by schema, and keeps its description short", () => {
  const tool = FACADE_TOOLS.find((t) => t.name === "agent_launch");
  assert.ok(tool, "advertised on the default surface");
  assert.equal(tool.description, AGENT_LAUNCH_TOOL.description);
  assert.ok(tool.description.length < 650, `description is ${tool.description.length} characters`);
  assert.match(tool.description, /`task` for a worker on ONE ready ticket/);
  assert.match(tool.description, /`epic` for a child orchestrator/);
  assert.match(tool.description, /leave a launched epic's tickets to its orchestrator/);
  assert.match(tool.description, /handle never reaches the process/);
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), ["epic", "for", "harness", "keep", "maxStarts", "model", "session", "task"]);
  assert.equal("required" in tool.inputSchema, false, "exactly one of `task` and `epic`: the call checks it, not the schema");
  // Nothing in the schema a client could reject: no oneOf or anyOf at the top.
  assert.deepEqual(Object.keys(tool.inputSchema).sort(), ["properties", "type"]);
});

// ── A launch ─────────────────────────────────────────────────────────────────

test("an approved epic with a ready ticket launches a child orchestrator: planner under the caller, one epic, and the caller claims nothing", async (t) => {
  const dirs = dirsTdm13(t);
  await withApiTdm13(async (calls) => {
    const { gw, handle } = await plannerTdm13();
    calls.length = 0;

    // By a piece of its title, in another case: resolved the way board_status resolves its `epic`.
    const answer = await launchTdm13(gw, handle, { epic: "cut the", harness: "FAKE", model: "sonnet" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer).sort(), ["_next", "epicId", "epicTitle", "harness", "launched", "log", "model", "name", "pid"]);
    assert.match(answer.name ?? "", /^epic-cut-the-reel-fake-[0-9a-f]{4}$/);
    assert.equal(answer.harness, "fake");
    assert.equal(answer.model, "sonnet");
    assert.equal(answer.epicId, REEL_TDM13.id);
    assert.equal(answer.epicTitle, "Cut the reel");
    assert.equal(typeof answer.pid, "number");
    assert.equal(answer.log, launchLogPath(CODE_TDM13, answer.name ?? "", dirs.env));
    assert.match(answer._next ?? "", /dispatches the ready tickets of Epic "Cut the reel" itself/);
    assert.match(answer._next ?? "", /do NOT launch, claim or work tickets of this epic/);
    assert.match(answer._next ?? "", /board_status/);

    // Launching is dispatching: the launcher only read the board. The fake API refuses every write.
    assert.ok(calls.length > 0 && calls.every((c) => c.method === "GET"), JSON.stringify(calls));
    assert.deepEqual(
      calls.map((c) => c.path),
      ["/api/canvas/state?fields=agents", "/api/canvas/actions?type=epic", "/api/canvas/actions?type=task&assignee=agent&state=approved", "/api/canvas/actions?type=task"],
      "the parent check, the epics, the ready queue, and the board for its After: lines"
    );

    // What the fake agent was given.
    const output = await outputTdm13(answer.log as string);
    const prompt = promptOfTdm13(output);
    assert.equal(prompt, orchestratorPrompt({ code: CODE_TDM13, epicId: REEL_TDM13.id, epicTitle: "Cut the reel", parentAgentId: PLANNER_TDM13 }));
    assert.ok(prompt.startsWith("You are a child orchestrator launched by a Tandem orchestrator."));
    assert.ok(prompt.includes(`canvas_connect with code "${CODE_TDM13}", role "planner", a name for yourself, and parentAgentId "${PLANNER_TDM13}"`));
    assert.ok(prompt.includes(`ONE epic: "Cut the reel" (epicId "${REEL_TDM13.id}")`));
    assert.ok(prompt.includes(`queue_next with epicId "${REEL_TDM13.id}"`));
    assert.ok(prompt.includes("Never call task_claim"));
    assert.equal(prompt.includes("TDM-1"), false, "no ticket is named: the orchestrator reads its queue itself");

    // The child is an orchestrator: depth 1, under the caller, and told which epic is its own.
    assert.ok(output.includes("TANDEM_LAUNCH_DEPTH=1\n"));
    assert.ok(output.includes(`TANDEM_LAUNCH_EPIC=${REEL_TDM13.id}\n`));
    assert.ok(output.includes(`TANDEM_PARENT_AGENT_ID=${PLANNER_TDM13}\n`));
    assert.ok(output.includes("model=sonnet\n"));
    const mcp = JSON.parse(output.split("\n").find((line) => line.startsWith('{"mcpServers"')) ?? "{}");
    assert.deepEqual(mcp.mcpServers.tandem.env, {
      TANDEM_DATA_DIR: dirs.data,
      TANDEM_LAUNCH_DEPTH: "1",
      TANDEM_LAUNCH_EPIC: REEL_TDM13.id,
      TANDEM_PARENT_AGENT_ID: PLANNER_TDM13,
    });

    // The session handle is in none of it.
    for (const secret of [handle, TOKEN_TDM13]) {
      assert.equal(output.includes(secret), false, "the log holds every argument the child got");
      assert.equal(prompt.includes(secret), false);
    }

    // One row, for this epic, in the folder this gateway runs in.
    const rows = readLaunches(CODE_TDM13, dirs.env);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].for, { kind: "epic", epicId: REEL_TDM13.id, title: "Cut the reel" });
    assert.equal(rows[0].name, answer.name);
    assert.equal(rows[0].pid, answer.pid);
    assert.equal(rows[0].alive, true);
    assert.equal(rows[0].parentAgentId, PLANNER_TDM13);
    assert.equal(rows[0].depth, 1);
    assert.equal(rows[0].cwd, dirs.work);

    // The same epic again, by its id and by its whole title: one live orchestrator per epic.
    for (const epic of [REEL_TDM13.id, "CUT THE REEL"]) {
      const again = refusedTdm13(await launchTdm13(gw, handle, { epic, harness: "fake" }), "epic_already_launched");
      assert.ok(again.reason?.includes(answer.name ?? "?"));
      assert.match(again._next ?? "", /do not launch the epic again and do not launch, claim or work its tickets/);
      assert.ok(again._next?.includes(answer.log as string), "says where the live orchestrator's output is");
    }
    assert.equal(readLaunches(CODE_TDM13, dirs.env).length, 1);
  });
});

test("the session handle reaches nothing a child orchestrator is given: not the prompt, the argv or the environment", async (t) => {
  const dirs = dirsTdm13(t);
  await withApiTdm13(async () => {
    const { gw, handle } = await plannerTdm13();
    assert.ok(handle.length > 200 && Buffer.from(handle, "base64url").toString("utf8").includes(TOKEN_TDM13), "the handle carries the session's token");

    const answer = await launchTdm13(gw, handle, { epic: TRAILER_TDM13.id, harness: "dump", model: "opus" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.equal(answer.epicTitle, "Titles for the trailer");
    const line = await untilTdm13("the dump", () => fs.readFileSync(answer.log as string, "utf8").split("\n").find((l) => l.startsWith('{"argv"')));
    const dump = JSON.parse(line) as { argv: string[]; env: Record<string, string> };

    assert.equal(dump.argv.length, 4);
    assert.ok(dump.argv[0].startsWith("You are a child orchestrator launched by a Tandem orchestrator."));
    assert.ok(dump.argv[0].includes(`parentAgentId "${PLANNER_TDM13}"`));
    assert.deepEqual(dump.argv.slice(2), ["--model", "opus"]);
    assert.equal(dump.env.TANDEM_PARENT_AGENT_ID, PLANNER_TDM13);
    assert.equal(dump.env.TANDEM_LAUNCH_DEPTH, "1");
    assert.equal(dump.env.TANDEM_LAUNCH_EPIC, TRAILER_TDM13.id);
    assert.equal(dump.env.TANDEM_DATA_DIR, dirs.data);

    // Not the handle, not the token inside it, and no long piece of either.
    const given = JSON.stringify(dump);
    for (const secret of [handle, TOKEN_TDM13, handle.slice(0, 48), handle.slice(-48), TOKEN_TDM13.slice(4, 40)]) {
      assert.equal(given.includes(secret), false, `the child was given ${secret.slice(0, 16)}…`);
    }
    // No value in the environment is a handle of any session: every handle starts like this one.
    const handleStart = handle.slice(0, 12);
    assert.equal(handleStart, Buffer.from('{"token":').toString("base64url"));
    for (const [name, value] of Object.entries(dump.env)) assert.equal(value.includes(handleStart), false, `${name} holds a session handle`);
  });
});

// ── One dispatcher per epic ──────────────────────────────────────────────────

test("while a child orchestrator is alive, its launcher cannot launch that epic's tickets, and the child can", async (t) => {
  const dirs = dirsTdm13(t);
  await withApiTdm13(async () => {
    const { gw, handle } = await plannerTdm13();

    // Before any orchestrator: the main orchestrator launches a ticket of an epic as it always could.
    const before = await launchTdm13(gw, handle, { task: "TDM-14", harness: "fake" });
    assert.equal(before.launched, true, JSON.stringify(before));
    assert.deepEqual(readLaunches(CODE_TDM13, dirs.env)[0].for, { kind: "task", taskId: uuidTdm13(14), ticketId: "TDM-14", epicId: TRAILER_TDM13.id }, "the row says which epic the ticket is in");

    const child = await launchTdm13(gw, handle, { epic: REEL_TDM13.id, harness: "fake" });
    assert.equal(child.launched, true, JSON.stringify(child));

    // The launcher, at depth 0: a ticket of that epic is the orchestrator's to dispatch.
    const own = refusedTdm13(await launchTdm13(gw, handle, { task: "TDM-1", harness: "fake" }), "epic_already_launched");
    assert.equal(own.reason, `A launched orchestrator is alive on this ticket's epic and dispatches its tickets: ${child.name} (pid ${child.pid}).`);
    assert.match(own._next ?? "", /do not launch, claim or work its tickets/);
    assert.ok(own._next?.includes(child.log as string));
    // A ticket in no epic is not in the orchestrator's way.
    const loose = await launchTdm13(gw, handle, { task: "TDM-15", harness: "fake" });
    assert.equal(loose.launched, true, JSON.stringify(loose));
    assert.equal(readLaunches(CODE_TDM13, dirs.env).length, 3);

    // Another child orchestrator, on another epic: the ticket is outside its own epic, which is said first (TDM-25).
    await withEnvTdm13(childEnvTdm13(TRAILER_TDM13), async () => {
      refusedTdm13(await launchTdm13(gw, handle, { task: "TDM-1", harness: "fake" }), "outside_epic");
    });

    // The child itself: its gateway was started at depth 1 with this epic as its own.
    await withEnvTdm13(childEnvTdm13(REEL_TDM13), async () => {
      assert.equal(launchEpic(), REEL_TDM13.id);
      const worker = await launchTdm13(gw, handle, { task: "TDM-1", harness: "fake" });
      assert.equal(worker.launched, true, JSON.stringify(worker));
      assert.equal(worker.ticketId, "TDM-1");
      const row = readLaunches(CODE_TDM13, dirs.env).find((l) => l.name === worker.name);
      assert.deepEqual(row?.for, { kind: "task", taskId: uuidTdm13(1), ticketId: "TDM-1", epicId: REEL_TDM13.id });
      assert.equal(row?.depth, MAX_LAUNCH_DEPTH, "the child's worker is at depth 2");
      // The worker is nobody's orchestrator: it does not inherit its launcher's epic.
      const output = await outputTdm13(worker.log as string);
      assert.ok(output.includes(`TANDEM_LAUNCH_DEPTH=${MAX_LAUNCH_DEPTH}\n`));
      assert.ok(output.includes("TANDEM_LAUNCH_EPIC=\n"));
      const mcp = JSON.parse(output.split("\n").find((line) => line.startsWith('{"mcpServers"')) ?? "{}");
      assert.equal("TANDEM_LAUNCH_EPIC" in mcp.mcpServers.tandem.env, false);
    });

    // Once the orchestrator has ended, the epic's tickets are anybody's to launch again.
    killTdm13(child.pid as number);
    await untilTdm13("the orchestrator to be seen gone", () => readLaunches(CODE_TDM13, dirs.env).find((l) => l.name === child.name)?.alive === false);
    const after = refusedTdm13(await launchTdm13(gw, handle, { task: "TDM-1", harness: "fake" }), "already_launched");
    assert.match(after.reason ?? "", /A launched process for this ticket is still alive/, "only the ticket's own live worker is in the way now");
  });
});

test("canStart: a ticket is refused for its epic's live orchestrator unless the caller is that orchestrator", () => {
  const row = (target: LaunchFor, alive = true): Launch => ({
    name: "epic-e1-fake-0000",
    for: target,
    harness: "fake",
    pid: 4242,
    parentAgentId: "agent-main",
    depth: 1,
    cwd: "/work/repo",
    launcherPid: 4100,
    startedAt: new Date().toISOString(),
    status: alive ? "running" : "exited",
    exitCode: alive ? null : 0,
    alive,
  });
  const live = [row({ kind: "epic", epicId: "e1", title: "One" })];
  const ticket = (epicId?: string): LaunchFor => ({ kind: "task", taskId: "t1", ticketId: "TDM-1", ...(epicId ? { epicId } : {}) });
  const limits = { maxProcesses: 3, depth: 0 };

  const refused = canStart(live, ticket("e1"), limits);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.refusal, "epic_already_launched");
  assert.equal(!refused.ok && refused.holder?.name, "epic-e1-fake-0000");
  // The orchestrator of another epic is refused too (the ticket is outside its epic: TDM-25), and the epic's own is not.
  const other = canStart(live, ticket("e1"), { maxProcesses: 3, depth: 1, orchestrates: "e2" });
  assert.equal(!other.ok && other.refusal, "outside_epic");
  assert.deepEqual(canStart(live, ticket("e1"), { maxProcesses: 3, depth: 1, orchestrates: "e1" }), { ok: true });
  // A ticket of another epic, a ticket in no epic, and an orchestrator that has ended.
  assert.deepEqual(canStart(live, ticket("e2"), limits), { ok: true });
  assert.deepEqual(canStart(live, ticket(), limits), { ok: true });
  assert.deepEqual(canStart([row({ kind: "epic", epicId: "e1" }, false)], ticket("e1"), limits), { ok: true });
  // The ticket's own live worker is named before its epic's orchestrator.
  const both = canStart([row({ kind: "task", taskId: "t1" }), ...live], ticket("e1"), limits);
  assert.equal(!both.ok && both.refusal, "already_launched");

  assert.equal(launchEpic({}), undefined);
  assert.equal(launchEpic({ TANDEM_LAUNCH_EPIC: "  " }), undefined);
  assert.equal(launchEpic({ TANDEM_LAUNCH_EPIC: " e1 " }), "e1");
});

// ── Depth ────────────────────────────────────────────────────────────────────

test("depth: a child orchestrator's gateway launches workers and no orchestrator, and a worker's gateway launches nothing", async (t) => {
  const dirs = dirsTdm13(t);
  const epic: LaunchFor = { kind: "epic", epicId: "e1" };
  const limits = (depth: number) => ({ maxProcesses: 3, depth });
  assert.deepEqual(canStart([], epic, limits(0)), { ok: true });
  const fromChild = canStart([], epic, limits(1));
  assert.equal(!fromChild.ok && fromChild.refusal, "too_deep");
  assert.equal(!fromChild.ok && fromChild.reason, "This process is at launch depth 1, so an orchestrator it launched would be at depth 2 and could launch no worker.");
  assert.deepEqual(canStart([], { kind: "task", taskId: "t1" }, limits(1)), { ok: true });
  for (const depth of [2, 3, Number.NaN]) {
    const check = canStart([], epic, limits(depth));
    assert.equal(!check.ok && check.refusal, "too_deep", `depth ${depth}`);
    assert.match(!check.ok ? check.reason : "", /cannot launch another/);
  }

  await withApiTdm13(async (calls) => {
    const { gw, handle } = await plannerTdm13();

    // A gateway started with TANDEM_LAUNCH_DEPTH=1: the `epic` form is refused before any read, the `task` form works.
    await withEnvTdm13(childEnvTdm13(REEL_TDM13), async () => {
      calls.length = 0;
      const deep = refusedTdm13(await launchTdm13(gw, handle, { epic: TRAILER_TDM13.id, harness: "fake" }), "too_deep");
      assert.match(deep.reason ?? "", /launch depth 1, so an orchestrator it launched would be at depth 2/);
      assert.match(deep._next ?? "", /Do not retry with `epic`/);
      assert.match(deep._next ?? "", /one at a time with `task`/);
      assert.deepEqual(calls, [], "refused before any read");
      assert.deepEqual(readLaunches(CODE_TDM13, dirs.env), []);

      const worker = await launchTdm13(gw, handle, { task: "TDM-1", harness: "fake" });
      assert.equal(worker.launched, true, JSON.stringify(worker));
      assert.equal(readLaunches(CODE_TDM13, dirs.env)[0].depth, MAX_LAUNCH_DEPTH);
    });

    // A gateway started with TANDEM_LAUNCH_DEPTH=2, a launched worker's: both forms, and a call with no target, are refused.
    await withEnvTdm13({ TANDEM_LAUNCH_DEPTH: "2", TANDEM_PARENT_AGENT_ID: PLANNER_TDM13 }, async () => {
      calls.length = 0;
      for (const args of [{ epic: TRAILER_TDM13.id }, { task: "TDM-14" }, {}, { task: "TDM-14", epic: TRAILER_TDM13.id }]) {
        const deep = refusedTdm13(await launchTdm13(gw, handle, { ...args, harness: "fake" }), "too_deep");
        assert.match(deep.reason ?? "", /depth 2 cannot launch another/);
        assert.match(deep._next ?? "", /^Do not retry: nothing changes this process's depth/);
      }
      assert.deepEqual(calls, [], "refused before any read");
    });
    assert.equal(readLaunches(CODE_TDM13, dirs.env).length, 1);
  });
});

// ── Refusals ─────────────────────────────────────────────────────────────────

test("bad_target: both `task` and `epic`, or neither, before any read", async (t) => {
  dirsTdm13(t);
  await withApiTdm13(async (calls) => {
    const { gw, handle } = await plannerTdm13();
    calls.length = 0;

    const both = refusedTdm13(await launchTdm13(gw, handle, { task: "TDM-1", epic: REEL_TDM13.id, harness: "fake" }), "bad_target");
    assert.match(both.reason ?? "", /Both `task` and `epic` were given/);
    assert.match(both._next ?? "", /exactly one of them/);

    for (const args of [{}, { task: "  ", epic: "" }, { task: 12, epic: null }]) {
      const neither = refusedTdm13(await launchTdm13(gw, handle, { ...args, harness: "fake" }), "bad_target");
      assert.match(neither.reason ?? "", /Neither `task` nor `epic` was given/);
      assert.match(neither._next ?? "", /`task` \(a ready ticket's ref.*`epic` \(an approved epic's id or title\)/);
    }
    assert.deepEqual(calls, [], "an argument check: no request is made");

    // It is said before the session is looked at, so a call that is wrong either way hears about its arguments first.
    refusedTdm13(await launchTdm13(new Gateway({ apiUrl: "http://api.test" }), undefined, { harness: "fake" }), "bad_target");
  });
  assert.deepEqual(readLaunches(CODE_TDM13), []);
});

test("epic_not_found: a name nothing matches, a name several match, a ticket's ref, and an id that is a ticket's", async (t) => {
  dirsTdm13(t);
  await withApiTdm13(async () => {
    const { gw, handle } = await plannerTdm13();
    const ask = (epic: string) => launchTdm13(gw, handle, { epic, harness: "fake" });

    const missing = refusedTdm13(await ask("the render farm"), "epic_not_found");
    assert.match(missing.reason ?? "", /No epic here matches "the render farm"\. The epics on this board: "Cut the reel" \(00000901-/);
    assert.ok(missing.reason?.includes(`"Old idea" (${OLD_TDM13.id})`), "every epic is named with its id");
    assert.match(missing._next ?? "", /one epic's id as `epic`, or enough of its title to name it alone/);

    const several = refusedTdm13(await ask("titles"), "epic_not_found");
    assert.equal(several.reason, `"titles" matches 2 epics here: "Titles and captions" (${CAPTIONS_TDM13.id}), "Titles for the trailer" (${TRAILER_TDM13.id}).`);

    const ticket = refusedTdm13(await ask("tdm-1"), "epic_not_found");
    assert.match(ticket._next ?? "", /TDM-1 reads like a ticket: one ticket is launched with `task`/);
    refusedTdm13(await ask(uuidTdm13(1)), "epic_not_found");
  });
  assert.deepEqual(readLaunches(CODE_TDM13), []);
});

test("epic_not_approved: a proposed epic waits for a human, and a rejected one is not launched", async (t) => {
  dirsTdm13(t);
  await withApiTdm13(async (calls) => {
    const { gw, handle } = await plannerTdm13();
    calls.length = 0;
    const proposed = refusedTdm13(await launchTdm13(gw, handle, { epic: "Colour pass", harness: "fake" }), "epic_not_approved");
    assert.equal(proposed.reason, 'Epic "Colour pass" is proposed, not approved.');
    assert.match(proposed._next ?? "", /A human approves an epic on the board/);
    assert.ok(proposed._next?.includes(`queue_wait with epicId "${COLOUR_TDM13.id}"`));
    assert.equal(calls.some((c) => c.path.includes("type=task")), false, "its tickets are not read");

    const rejected = refusedTdm13(await launchTdm13(gw, handle, { epic: OLD_TDM13.id, harness: "fake" }), "epic_not_approved");
    assert.equal(rejected.reason, 'Epic "Old idea" is rejected, not approved.');
    assert.match(rejected._next ?? "", /approving an epic is a human's call on the board/);
    assert.doesNotMatch(rejected._next ?? "", /queue_wait/);
  });
  assert.deepEqual(readLaunches(CODE_TDM13), []);
});

test("nothing_ready: says whether the epic's tickets are finished, in flight, a human's, proposed, held or blocked", async (t) => {
  dirsTdm13(t);
  await withApiTdm13(async () => {
    const { gw, handle } = await plannerTdm13();
    const ask = (epic: string) => launchTdm13(gw, handle, { epic, harness: "fake" });

    const finished = refusedTdm13(await ask("Sound mix"), "nothing_ready");
    assert.equal(finished.reason, 'Epic "Sound mix" has no ticket an agent can start now. Of its 2 tickets: 1 done; 1 failed.');
    assert.equal(finished._next, "Every ticket of this epic is finished, so there is nothing to launch.");

    const stuck = refusedTdm13(await ask(CAPTIONS_TDM13.id), "nothing_ready");
    assert.equal(
      stuck.reason,
      'Epic "Titles and captions" has no ticket an agent can start now. Of its 6 tickets: 1 executing; 1 approved but already claimed; 1 proposed; ' +
        "1 assigned to a human; held back by an After: line: TDM-9 waits on TDM-8 (executing); blocked by an After: line: TDM-13 waits on TDM-7 (failed)."
    );
    assert.ok(stuck._next?.startsWith(`queue_wait with epicId "${CAPTIONS_TDM13.id}" returns when one of its tickets is ready. Launch the epic then, not before.`));
    assert.match(stuck._next ?? "", /A proposed ticket waits for a human to approve it on the board/);
    assert.match(stuck._next ?? "", /Leave a human's ticket to the human/);
    assert.match(stuck._next ?? "", /Waiting will not change a blocked ticket/);

    const empty = refusedTdm13(await ask("empty"), "nothing_ready");
    assert.equal(empty.reason, 'Epic "Empty batch" has no tickets.');
    assert.match(empty._next ?? "", /task_propose/);
  });
  assert.deepEqual(readLaunches(CODE_TDM13), [], "no refusal started or recorded anything");
});

test("the `epic` form keeps the refusals every launch has: launch_off, not_registered, unknown_harness, bad_model, at_limit", async (t) => {
  const dirs = dirsTdm13(t);
  await withApiTdm13(async (calls) => {
    const cold = refusedTdm13(await launchTdm13(new Gateway({ apiUrl: "http://api.test" }), undefined, { epic: REEL_TDM13.id, harness: "fake" }), "not_registered");
    assert.match(cold.reason ?? "", /not connected/);
    assert.deepEqual(calls, []);

    const { gw, handle } = await plannerTdm13();
    await withEnvTdm13({ TANDEM_LAUNCH: "0" }, async () => {
      calls.length = 0;
      const off = refusedTdm13(await launchTdm13(gw, handle, { epic: REEL_TDM13.id, harness: "fake" }), "launch_off");
      assert.match(off.reason ?? "", /TANDEM_LAUNCH=0/);
      assert.deepEqual(readsTdm13(calls), []);
    });

    const unknown = refusedTdm13(await launchTdm13(gw, handle, { epic: REEL_TDM13.id, harness: "cursor" }), "unknown_harness");
    assert.match(unknown.reason ?? "", /No harness is named "cursor"\. The harnesses here: claude, codex, dump, fake\./);
    const model = refusedTdm13(await launchTdm13(gw, handle, { epic: REEL_TDM13.id, harness: "fake", model: "--dangerously-skip-permissions" }), "bad_model");
    assert.match(model.reason ?? "", /is not a model name/);
    assert.deepEqual(readLaunches(CODE_TDM13, dirs.env), []);

    // The orchestrator counts against the owner's limit like any launched process.
    fs.writeFileSync(harnessesPath(dirs.env), JSON.stringify({ ...JSON.parse(fs.readFileSync(harnessesPath(dirs.env), "utf8")), maxProcesses: 1 }));
    const first = await launchTdm13(gw, handle, { epic: REEL_TDM13.id, harness: "fake" });
    assert.equal(first.launched, true, JSON.stringify(first));
    const second = refusedTdm13(await launchTdm13(gw, handle, { epic: TRAILER_TDM13.id, harness: "fake" }), "at_limit");
    assert.match(second.reason ?? "", /1 launched process is alive on this board and the limit is 1/);
  });
});

// ── The HTTP gateway ─────────────────────────────────────────────────────────

test("the HTTP gateway does not advertise agent_launch and answers launch_off, unless its environment sets TANDEM_LAUNCH=1", () => {
  // What launch/http-surface.ts writes when the owner set nothing counts as off, and an explicit setting is kept.
  assert.equal(launchEnabled({ TANDEM_LAUNCH: "http" }), false);
  assert.equal(launchEnabled({ TANDEM_LAUNCH: " HTTP " }), false);

  // The real src/http.ts, as its own process: the advertised list is built when the facade is imported.
  const run = (launch: string | undefined) => {
    const env: Record<string, string | undefined> = { ...process.env, PORT: "0", MCP_TRACE: "0" };
    if (launch === undefined) delete env.TANDEM_LAUNCH;
    else env.TANDEM_LAUNCH = launch;
    const ran = spawnSync(path.join(PKG_DIR_TDM13, "node_modules", ".bin", "tsx"), [HTTP_TDM13], { cwd: PKG_DIR_TDM13, env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000 });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout) as { flag: string; advertised: string[]; full: string[]; routed: boolean; answer: AnswerTdm13 };
  };

  const unset = run(undefined);
  assert.equal(unset.flag, "http");
  assert.equal(unset.advertised.includes("agent_launch"), false);
  assert.equal(unset.full.includes("agent_launch"), false, "not with the full surface either");
  assert.deepEqual(unset.advertised, manifestFor(false).map((tool) => tool.name).filter((name) => name !== "agent_launch"));
  assert.equal(unset.routed, true, "still routed, so a call gets an answer and not `Unknown tool`");
  const off = refusedTdm13(unset.answer, "launch_off");
  assert.match(off.reason ?? "", /Launching runs only from a local stdio gateway, and this is the HTTP gateway/);
  assert.match(off.reason ?? "", /TANDEM_LAUNCH=1/);
  assert.match(off._next ?? "", /Do not retry/);

  // An empty value is no setting.
  assert.equal(run("").flag, "http");

  // The host's owner turned it on: advertised, and a call goes on to the next check.
  const on = run("1");
  assert.equal(on.flag, "1");
  assert.equal(on.advertised.at(-1), "agent_launch");
  refusedTdm13(on.answer, "not_registered");

  // Turned off by name stays off, with the flag's own reason.
  const zero = run("0");
  assert.equal(zero.advertised.includes("agent_launch"), false);
  assert.match(refusedTdm13(zero.answer, "launch_off").reason ?? "", /TANDEM_LAUNCH=0/);
});

// ── A launched worker and a lost claim ───────────────────────────────────────

test("a launched worker that loses its claim stops: its prompt does not send it to queue_next, and queue_next's own handoff still does", async (t) => {
  dirsTdm13(t);
  await withApiTdm13(async () => {
    const { gw, handle } = await plannerTdm13();
    const queue = (await handleFacadeTool(gw, "queue_next", { session: handle, epicId: TRAILER_TDM13.id })) as { tasks: Array<{ ticketId: string; handoff?: WorkerHandoff }> };
    assert.deepEqual(queue.tasks.map((row) => row.ticketId), ["TDM-14"]);
    const handoff = queue.tasks[0].handoff;
    assert.ok(handoff);

    // What a subagent of the planner is handed is unchanged: it may take another ticket.
    const lost = handoff.steps.filter((step) => step.includes("claimed:false"));
    assert.equal(lost.length, 1);
    assert.match(lost[0], /call queue_next and take a different ready task/);

    // A launched worker has one ticket.
    const answer = await launchTdm13(gw, handle, { task: "TDM-14", harness: "fake" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    const prompt = promptOfTdm13(await outputTdm13(answer.log as string));
    assert.doesNotMatch(prompt, /take a different ready task/);
    assert.equal(prompt.includes(lost[0]), false);
    assert.match(prompt, /3\. If it comes back claimed:false, another session holds this ticket: stop here\. Do not call queue_next and do not take a different task\./);
    assert.match(prompt, /Say who holds the claim \(`claimedBy`\) and end your turn\./);
    assert.match(prompt, /or task_claim answered claimed:false, end your turn\./);
    // Every other step is the handoff's, as written, and so is all of a prompt made from this handoff but that one step.
    for (const step of handoff.steps.filter((s) => s !== lost[0])) assert.ok(prompt.includes(step), step.slice(0, 40));
    const made = workerPrompt(handoff);
    assert.equal(made.includes(lost[0]), false);
    assert.equal(made.split("\n").filter((line) => /^\d+\. /.test(line)).length, handoff.steps.length, "one line per step, none dropped");
  });
});
