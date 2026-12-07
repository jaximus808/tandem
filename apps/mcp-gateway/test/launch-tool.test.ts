/**
 * agent_launch (launch/tool.ts and its wiring in facade.ts): one worker for one
 * ready ticket, and every refusal.
 *
 * No network: fetch is a fake API that serves a board of tickets. No agent is
 * started: every harness here is a node script. `fake` is TDM-11's
 * test/fixtures/launch-fake-harness.mjs, `dump` prints the argv and the whole
 * environment it was given, and both come from a `harnesses.json` in a temp
 * TANDEM_DATA_DIR, so the real ~/.tandem is never read. No call in this file
 * leaves `harness` out, because the default is the real `claude`. Every test
 * ends the processes it started, also when an assertion fails.
 */
import "./vcs-default.js"; // TANDEM_VCS unset: After: lines hold a ticket back, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { harnessesPath, workerPrompt, type WorkerHandoff } from "../src/launch/harness.js";
import { MAX_LAUNCH_DEPTH, launchLogPath, readLaunches } from "../src/launch/spawn.js";
import { AGENT_LAUNCH_TOOL, DEFAULT_HARNESS, harnessForTicket, launchEnabled, type LaunchTicket } from "../src/launch/tool.js";
import { FACADE_TOOLS, manifestFor } from "../src/server.js";
import { handleTool } from "../src/tools.js";

const PKG_DIR_TDM12 = fileURLToPath(new URL("..", import.meta.url));
const FAKE_TDM12 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const OFF_TDM12 = fileURLToPath(new URL("./fixtures/launch-tool-off-tdm12.ts", import.meta.url));

const CODE_TDM12 = "LNCH12AB";
/** Long and odd on purpose, so finding it anywhere in what a child was given means the session leaked. */
const TOKEN_TDM12 = "jwt-TDM12-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const PLANNER_TDM12 = "0a0a0a0a-1111-4222-8333-444444444444";

const uuidTdm12 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-dddddddddddd`;

type TicketTdm12 = LaunchTicket & { kind: string; type: string };

const ticketTdm12 = (n: number, state: string, over: { assignee?: string; body?: string; claimedBy?: string } = {}): TicketTdm12 => ({
  id: uuidTdm12(n),
  kind: "action",
  type: "task",
  state,
  ticketId: `TDM-${n}`,
  proposedBy: "agent:planner",
  createdAt: "2026-12-02T00:00:00Z",
  ...(over.claimedBy ? { claimedBy: over.claimedBy } : {}),
  payload: { title: `Ticket number ${n}`, assignee: over.assignee ?? "agent", body: over.body ?? `Surface: file-${n}.ts\n\nDone when: it works.` },
});

const EPIC_TDM12 = { id: uuidTdm12(900), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "A batch" } };

/** The board the fake API serves. */
const BOARD_TDM12: TicketTdm12[] = [
  ticketTdm12(1, "approved"),
  ticketTdm12(2, "proposed"),
  ticketTdm12(3, "executing", { claimedBy: "worker-x" }),
  ticketTdm12(4, "approved", { assignee: "human" }),
  ticketTdm12(5, "approved", { body: "After: TDM-3\n\nSurface: five.ts" }),
  ticketTdm12(6, "approved", { body: "After: TDM-7\n\nSurface: six.ts" }),
  ticketTdm12(7, "failed"),
  ticketTdm12(8, "done"),
  ticketTdm12(9, "approved", { claimedBy: "worker-y" }),
  ticketTdm12(10, "approved"),
  ticketTdm12(11, "approved", { body: "After: TDM-8\n\nSurface: eleven.ts" }),
];

type CallTdm12 = { method: string; path: string };

const jsonTdm12 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner and the board above. `agents` is who the board says is registered. */
async function withApiTdm12<T>(run: (calls: CallTdm12[]) => Promise<T>, opts: { agents?: string[] } = {}): Promise<T> {
  const real = globalThis.fetch;
  const calls: CallTdm12[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return jsonTdm12({ token: TOKEN_TDM12, canvasId: "canvas-tdm12", canvasName: "Launch board", canvasCode: CODE_TDM12 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm12({ agentId: PLANNER_TDM12, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`agent_launch must only read the board, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") {
      const agents = Object.fromEntries((opts.agents ?? [PLANNER_TDM12]).map((id) => [id, { id, kind: "agent", name: `agent-${id}`, role: "planner" }]));
      return jsonTdm12({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents } });
    }
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return jsonTdm12({ actions: [EPIC_TDM12] });
      const state = url.searchParams.get("state");
      const assignee = url.searchParams.get("assignee");
      return jsonTdm12({ actions: BOARD_TDM12.filter((t) => (!state || t.state === state) && (!assignee || t.payload?.assignee === assignee)) });
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = [...BOARD_TDM12, EPIC_TDM12].find((t) => t.id === ref || ("ticketId" in t && t.ticketId === ref));
      return hit ? jsonTdm12({ action: hit }) : jsonTdm12({ error: "task_not_found", message: `no task ${ref} on this canvas` }, 404);
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

const killTdm12 = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

/** Prints its argv and its whole environment as one line of JSON, then ends. */
const DUMP_SCRIPT_TDM12 = "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), env: process.env }) + '\\n')";

type DirsTdm12 = { data: string; work: string; env: Record<string, string | undefined> };

/**
 * A temp data dir with the owner's harnesses.json, and a temp folder the
 * gateway "runs in". Both are set in this process's environment for the test
 * and put back after it. When the test ends, every process still alive in the
 * board's state.json is killed.
 */
function dirsTdm12(t: TestContext, file: { maxProcesses?: number } = {}): DirsTdm12 {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-tool-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-tool-work-")));
  const env = { TANDEM_DATA_DIR: data };
  fs.writeFileSync(
    harnessesPath(env),
    JSON.stringify({
      ...file,
      harnesses: {
        fake: {
          command: process.execPath,
          args: [FAKE_TDM12, "{prompt}", "--env", "TANDEM_LAUNCH_DEPTH", "--env", "TANDEM_PARENT_AGENT_ID", "--print", "{mcp_json}", ["--print", "model={model}"], "--sleep", "60000"],
        },
        dump: { command: process.execPath, args: ["-e", DUMP_SCRIPT_TDM12, "--", "{prompt}", "{mcp_json}", ["--model", "{model}"]] },
        // TDM-115: the folder of the ticket worktrees and the repo's own tools, as the claude built-in takes them.
        dumpdirs: { command: process.execPath, args: ["-e", DUMP_SCRIPT_TDM12, "--", "{prompt}", ["--add-dir", "{worktrees}"], "{tools}"] },
        missing: { command: path.join(data, "no-such-agent-cli"), args: ["{prompt}"] },
        broken: { command: "" },
      },
    })
  );
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so a launch starts in it with no warning.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: CODE_TDM12 } } } }));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(CODE_TDM12, env)) {
      if (!launch.alive || !launch.pid) continue;
      killTdm12(launch.pid);
      killed.push(launch.name);
    }
    // This process started them, so it records each one's end. Wait for that write before the dir goes.
    const recorded = () => readLaunches(CODE_TDM12, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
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

/** Set environment values for the rest of one test. */
function setEnvTdm12(t: TestContext, values: Record<string, string>) {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** A gateway connected and registered as the main orchestrator, and its session handle. */
async function plannerTdm12(): Promise<{ gw: Gateway; handle: string }> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM12, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, PLANNER_TDM12);
  return { gw, handle: res.session };
}

type AnswerTdm12 = {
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
};

/** Call agent_launch the way a model does: through the facade, with its session handle among the arguments. */
const launchTdm12 = (gw: Gateway, handle: string | undefined, args: Record<string, unknown>) =>
  handleFacadeTool(gw, "agent_launch", { ...args, ...(handle ? { session: handle } : {}) }) as Promise<AnswerTdm12>;

/** A refusal: `launched: false`, the code, a reason and a `_next`, and nothing else. */
function refusedTdm12(answer: AnswerTdm12, refusal: string): AnswerTdm12 {
  assert.equal(answer.launched, false, JSON.stringify(answer));
  assert.equal(answer.refusal, refusal, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "launched", "reason", "refusal"]);
  assert.ok(answer.reason && answer._next);
  return answer;
}

async function untilTdm12<T>(what: string, read: () => T | undefined | false | null, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const readsTdm12 = (calls: CallTdm12[]) => calls.filter((c) => c.path !== "/api/mcp/auth" && !c.path.startsWith("/api/canvas/agents"));

// ── The manifest ─────────────────────────────────────────────────────────────

test("agent_launch is advertised with a short description, takes `task` or `epic`, and is routed", () => {
  const tool = FACADE_TOOLS.find((t) => t.name === "agent_launch");
  assert.ok(tool, "advertised on the default surface");
  assert.equal(manifestFor(false).at(-1)?.name, "agent_launch");
  assert.equal(tool.description, AGENT_LAUNCH_TOOL.description);
  assert.ok(tool.description.length < 650, `description is ${tool.description.length} characters`);
  // With the sentence on `keep` (TDM-49) one facade description is shorter, and no other.
  assert.deepEqual(FACADE_TOOLS.filter((t) => t.description.length < tool.description.length).map((t) => t.name), ["context_get"]);
  assert.match(tool.description, /claims the ticket and completes it itself/);
  assert.match(tool.description, /launched: false, refusal/);
  // The `epic` form and its cases are in test/launch-epic.test.ts (TDM-13), the `keep` form and its in test/launch-keep.test.ts (TDM-49).
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), ["epic", "for", "harness", "keep", "maxStarts", "model", "session", "task"]);
  assert.equal("required" in tool.inputSchema, false, "exactly one of `task` and `epic`, which the call checks");
  assert.equal(tool.annotations.readOnlyHint, false);
});

test("TANDEM_LAUNCH=0: the tool is not advertised, and a call answers launch_off", async (t) => {
  for (const off of ["0", "false", "off", "no", " OFF "]) assert.equal(launchEnabled({ TANDEM_LAUNCH: off }), false, off);
  for (const on of [undefined, "", "1", "yes"]) assert.equal(launchEnabled({ TANDEM_LAUNCH: on }), true, String(on));

  // The advertised list is built when facade.ts is imported, so a gateway with the flag is its own process.
  const ran = spawnSync(path.join(PKG_DIR_TDM12, "node_modules", ".bin", "tsx"), [OFF_TDM12], {
    cwd: PKG_DIR_TDM12,
    env: { ...process.env, TANDEM_LAUNCH: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(ran.status, 0, ran.stderr);
  const off = JSON.parse(ran.stdout) as { flag: string; advertised: string[]; full: string[]; routed: boolean; answer: AnswerTdm12 };
  assert.equal(off.flag, "0");
  assert.equal(off.advertised.includes("agent_launch"), false);
  assert.equal(off.full.includes("agent_launch"), false, "not with the full surface either");
  assert.deepEqual(off.advertised, manifestFor(false).map((tool) => tool.name).filter((name) => name !== "agent_launch"));
  assert.equal(off.routed, true, "still routed, so a call gets an answer and not `Unknown tool`");
  refusedTdm12(off.answer, "launch_off");

  // The flag is also read at the call. Here: a session that is not even connected, and no request is made.
  dirsTdm12(t);
  setEnvTdm12(t, { TANDEM_LAUNCH: "0" });
  await withApiTdm12(async (calls) => {
    const answer = refusedTdm12(await launchTdm12(new Gateway({ apiUrl: "http://api.test" }), undefined, { task: "TDM-1", harness: "fake" }), "launch_off");
    assert.match(answer.reason ?? "", /TANDEM_LAUNCH=0/);
    assert.match(answer._next ?? "", /Do not retry/);
    assert.deepEqual(calls, []);

    const { gw, handle } = await plannerTdm12();
    refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "fake" }), "launch_off");
    assert.deepEqual(readsTdm12(calls), []);
  });
  assert.deepEqual(readLaunches(CODE_TDM12), []);
});

// ── A launch ─────────────────────────────────────────────────────────────────

test("a ready ticket launches: the worker gets the ticket's handoff with the caller as parent, and the caller claims nothing", async (t) => {
  const dirs = dirsTdm12(t);
  await withApiTdm12(async (calls) => {
    const { gw, handle } = await plannerTdm12();

    // The handoff queue_next attaches to this ticket, in a read that hands out several.
    const queue = (await handleFacadeTool(gw, "queue_next", { session: handle })) as { tasks: Array<{ ticketId: string; handoff?: WorkerHandoff }>; held?: unknown[]; blocked?: unknown[] };
    assert.deepEqual(queue.tasks.map((row) => row.ticketId), ["TDM-1", "TDM-9", "TDM-10", "TDM-11"]);
    const fromQueue = queue.tasks[0].handoff;
    assert.ok(fromQueue);

    calls.length = 0;
    const answer = await launchTdm12(gw, handle, { task: "tdm-1", harness: "FAKE", model: "sonnet" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer).sort(), ["_next", "harness", "launched", "log", "model", "name", "pid", "ticketId"]);
    assert.match(answer.name ?? "", /^tdm-1-fake-[0-9a-f]{4}$/);
    assert.equal(answer.harness, "fake");
    assert.equal(answer.model, "sonnet");
    assert.equal(answer.ticketId, "TDM-1");
    assert.equal(typeof answer.pid, "number");
    assert.equal(answer.log, launchLogPath(CODE_TDM12, answer.name ?? "", dirs.env));
    assert.match(answer._next ?? "", /claims TDM-1 and completes it itself/);
    assert.match(answer._next ?? "", /Do NOT claim or complete TDM-1 for it/);
    assert.match(answer._next ?? "", /board_status/);

    // Launching is dispatching: the launcher only read the board. The fake API refuses every write.
    assert.ok(calls.length > 0 && calls.every((c) => c.method === "GET"), JSON.stringify(calls));
    assert.ok(calls.some((c) => c.path === "/api/canvas/actions/TDM-1"), "the ref is resolved by the API, in its one form");

    // What the fake agent was given.
    const log = answer.log as string;
    const text = await untilTdm12("the fake agent's output", () => {
      const now = fs.readFileSync(log, "utf8");
      return now.includes("model=sonnet\n") ? now : undefined;
    });
    const promptLine = text.split("\n").find((line) => line.startsWith("arg="));
    assert.ok(promptLine, "the prompt arrived as one argument");
    const prompt = JSON.parse(promptLine.slice("arg=".length)) as string;
    assert.equal(prompt, workerPrompt(fromQueue), "the same handoff queue_next attaches, as a worker's prompt");
    assert.ok(prompt.includes(`code "${CODE_TDM12}"`));
    assert.ok(prompt.includes("TDM-1"));
    assert.ok(prompt.includes(uuidTdm12(1)));
    assert.ok(prompt.includes(`parentAgentId "${PLANNER_TDM12}"`));
    assert.ok(prompt.includes("one shared checkout"), "a launched worker is told it may not be alone in the checkout");

    // The child is a worker: it is at depth 2 and registers under the caller.
    assert.ok(text.includes(`TANDEM_LAUNCH_DEPTH=${MAX_LAUNCH_DEPTH}\n`));
    assert.ok(text.includes(`TANDEM_PARENT_AGENT_ID=${PLANNER_TDM12}\n`));
    const mcp = JSON.parse(text.split("\n").find((line) => line.startsWith('{"mcpServers"')) ?? "{}");
    assert.deepEqual(mcp.mcpServers.tandem.env, {
      TANDEM_DATA_DIR: dirs.data,
      TANDEM_LAUNCH_DEPTH: String(MAX_LAUNCH_DEPTH),
      TANDEM_PARENT_AGENT_ID: PLANNER_TDM12,
      TANDEM_LAUNCH_ID: answer.name,
      TANDEM_LAUNCH_HARNESS: "fake",
    });

    // The session handle is in none of it.
    for (const secret of [handle, TOKEN_TDM12]) {
      assert.equal(text.includes(secret), false, "the log holds every argument the child got");
      assert.equal(prompt.includes(secret), false);
    }

    // One row, for this ticket, in the folder this gateway runs in.
    const rows = readLaunches(CODE_TDM12, dirs.env);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].for, { kind: "task", taskId: uuidTdm12(1), ticketId: "TDM-1" });
    assert.equal(rows[0].name, answer.name);
    assert.equal(rows[0].pid, answer.pid);
    assert.equal(rows[0].alive, true);
    assert.equal(rows[0].parentAgentId, PLANNER_TDM12);
    assert.equal(rows[0].depth, MAX_LAUNCH_DEPTH);
    assert.equal(rows[0].cwd, dirs.work);

    // The same ticket again, by another form of its ref: one live process per ticket.
    const again = refusedTdm12(await launchTdm12(gw, handle, { task: "#1", harness: "fake" }), "already_launched");
    assert.ok(again.reason?.includes(answer.name ?? "?"));
    assert.ok(again._next?.includes(log), "says where the live process's output is");
    assert.equal(readLaunches(CODE_TDM12, dirs.env).length, 1);

    // What that worker's own gateway answers: it was started with this depth in its environment.
    setEnvTdm12(t, { TANDEM_LAUNCH_DEPTH: String(rows[0].depth), TANDEM_PARENT_AGENT_ID: PLANNER_TDM12 });
    calls.length = 0;
    const deep = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-10", harness: "fake" }), "too_deep");
    assert.match(deep.reason ?? "", /depth 2/);
    assert.match(deep._next ?? "", /Do not retry/);
    assert.deepEqual(calls, [], "refused before any read");
    assert.equal(readLaunches(CODE_TDM12, dirs.env).length, 1);
  });
});

test("the session handle reaches nothing the child is given: not the prompt, the argv or the environment", async (t) => {
  const dirs = dirsTdm12(t);
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    assert.ok(handle.length > 200 && Buffer.from(handle, "base64url").toString("utf8").includes(TOKEN_TDM12), "the handle carries the session's token");

    const answer = await launchTdm12(gw, handle, { task: uuidTdm12(10), harness: "dump", model: "opus" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.equal(answer.ticketId, "TDM-10");
    const line = await untilTdm12("the dump", () => fs.readFileSync(answer.log as string, "utf8").split("\n").find((l) => l.startsWith('{"argv"')));
    const dump = JSON.parse(line) as { argv: string[]; env: Record<string, string> };

    assert.equal(dump.argv.length, 4);
    assert.ok(dump.argv[0].startsWith("You are a worker launched by a Tandem orchestrator."));
    assert.ok(dump.argv[0].includes(`parentAgentId "${PLANNER_TDM12}"`));
    assert.deepEqual(dump.argv.slice(2), ["--model", "opus"]);
    assert.equal(dump.env.TANDEM_PARENT_AGENT_ID, PLANNER_TDM12);
    assert.equal(dump.env.TANDEM_LAUNCH_DEPTH, String(MAX_LAUNCH_DEPTH));
    assert.equal(dump.env.TANDEM_DATA_DIR, dirs.data);

    // Not the handle, not the token inside it, and no long piece of either.
    const given = JSON.stringify(dump);
    for (const secret of [handle, TOKEN_TDM12, handle.slice(0, 48), handle.slice(-48), TOKEN_TDM12.slice(4, 40)]) {
      assert.equal(given.includes(secret), false, `the child was given ${secret.slice(0, 16)}…`);
    }
    // No value in the environment is a handle of any session: every handle starts like this one.
    const handleStart = handle.slice(0, 12);
    assert.equal(handleStart, Buffer.from('{"token":').toString("base64url"));
    for (const [name, value] of Object.entries(dump.env)) assert.equal(value.includes(handleStart), false, `${name} holds a session handle`);
  });
});

test("TDM-115: a worker in a repo is given the worktrees' folder, and the repo's Python environment in its tools and its prompt", async (t) => {
  const dirs = dirsTdm12(t);
  // The launch folder is a repo with a commit, and final-project/ in it has a virtual environment.
  execFileSync("git", ["init", "-q", "-b", "main", dirs.work]);
  execFileSync("git", ["-C", dirs.work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const bin = path.join(dirs.work, "final-project", ".venv", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(dirs.work, "final-project", ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
  fs.writeFileSync(path.join(bin, "python"), "");
  const worktrees = `${dirs.work}-tandem`;
  t.after(() => fs.rmSync(worktrees, { recursive: true, force: true }));
  assert.equal(fs.existsSync(worktrees), false);

  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    const answer = await launchTdm12(gw, handle, { task: uuidTdm12(10), harness: "dumpdirs" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    const line = await untilTdm12("the dump", () => fs.readFileSync(answer.log as string, "utf8").split("\n").find((l) => l.startsWith('{"argv"')));
    const { argv } = JSON.parse(line) as { argv: string[] };

    // Made before the start, so the agent CLI is given a folder that is there.
    assert.ok(fs.statSync(worktrees).isDirectory());
    assert.deepEqual(argv.slice(1), ["--add-dir", worktrees, `Bash(${bin}/python:*)`, `Bash(${bin}/python3:*)`, `Bash(${bin}/pytest:*)`]);
    assert.match(argv[0], /^You are a worker launched by a Tandem orchestrator\./);
    assert.ok(argv[0].endsWith(`- ${bin}/python, for final-project/ (python3 and pytest are in the same folder)`), argv[0].slice(-300));
    assert.match(argv[0], /git does not track the repo's environments, so the ticket's worktree has none/);
  });
});

test("TDM-115: outside a repo nothing is added: no folder and no tools", async (t) => {
  const dirs = dirsTdm12(t);
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    const answer = await launchTdm12(gw, handle, { task: uuidTdm12(10), harness: "dumpdirs" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    const line = await untilTdm12("the dump", () => fs.readFileSync(answer.log as string, "utf8").split("\n").find((l) => l.startsWith('{"argv"')));
    const { argv } = JSON.parse(line) as { argv: string[] };
    assert.equal(argv.length, 1);
    assert.ok(!argv[0].includes("Python:"));
    assert.equal(fs.existsSync(`${dirs.work}-tandem`), false);
  });
});

// ── Refusals ─────────────────────────────────────────────────────────────────

test("not_registered: not connected, connected without a role, and an agent id the board does not know", async (t) => {
  dirsTdm12(t);
  await withApiTdm12(async (calls) => {
    const cold = refusedTdm12(await launchTdm12(new Gateway({ apiUrl: "http://api.test" }), undefined, { task: "TDM-1", harness: "fake" }), "not_registered");
    assert.match(cold.reason ?? "", /not connected/);
    assert.match(cold._next ?? "", /canvas_connect .* role "planner"/);
    assert.deepEqual(calls, []);

    const gw = new Gateway({ apiUrl: "http://api.test" });
    const connected = (await handleTool(gw, "canvas_connect", { code: CODE_TDM12 })) as { session: string; agentId?: string };
    assert.equal(connected.agentId, undefined);
    calls.length = 0;
    const anonymous = refusedTdm12(await launchTdm12(gw, connected.session, { task: "TDM-1", harness: "fake" }), "not_registered");
    assert.match(anonymous.reason ?? "", /no agent id/);
    assert.match(anonymous._next ?? "", /canvas_connect .* role "planner"/);
    assert.deepEqual(calls, [], "refused before any read");
  });

  // Registered once, but the board no longer lists that id (a handle changed on the way, as in TDM-201).
  await withApiTdm12(
    async () => {
      const { gw, handle } = await plannerTdm12();
      const ghost = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "fake" }), "not_registered");
      assert.ok(ghost.reason?.includes(PLANNER_TDM12));
      assert.match(ghost._next ?? "", /canvas_connect/);
    },
    { agents: ["somebody-else"] }
  );
  assert.deepEqual(readLaunches(CODE_TDM12), []);
});

test("task_not_found, human_ticket and each not_ready reason", async (t) => {
  dirsTdm12(t);
  await withApiTdm12(async (calls) => {
    const { gw, handle } = await plannerTdm12();
    const ask = (task: string) => launchTdm12(gw, handle, { task, harness: "fake" });

    // task_not_found: a ref and a uuid that name nothing, text that is neither, and an epic.
    const missing = refusedTdm12(await ask("TDM-999"), "task_not_found");
    assert.match(missing.reason ?? "", /No task TDM-999 on this board/);
    assert.match(missing._next ?? "", /queue_next/);
    assert.match(refusedTdm12(await ask(uuidTdm12(404)), "task_not_found").reason ?? "", /No task 00000404-/);
    calls.length = 0;
    assert.match(refusedTdm12(await ask("the constraints task"), "task_not_found").reason ?? "", /is not a ticket ref/);
    assert.equal(calls.some((c) => c.path.startsWith("/api/canvas/actions")), false, "text that cannot be a ref is not sent");
    assert.match(refusedTdm12(await ask(EPIC_TDM12.id), "task_not_found").reason ?? "", /names an epic, not a ticket/);

    // human_ticket
    const human = refusedTdm12(await ask("4"), "human_ticket");
    assert.match(human.reason ?? "", /TDM-4 is assigned to a human/);

    // not_ready, and which
    assert.match(refusedTdm12(await ask("TDM-2"), "not_ready").reason ?? "", /TDM-2 is proposed, not approved/);
    assert.match(refusedTdm12(await ask("TDM-2"), "not_ready")._next ?? "", /queue_wait/);
    assert.match(refusedTdm12(await ask("TDM-3"), "not_ready").reason ?? "", /TDM-3 is already executing, claimed by "worker-x"/);
    assert.match(refusedTdm12(await ask("TDM-8"), "not_ready").reason ?? "", /TDM-8 is done, not approved/);
    assert.match(refusedTdm12(await ask("TDM-7"), "not_ready").reason ?? "", /TDM-7 is failed, not approved/);
    assert.match(refusedTdm12(await ask("TDM-9"), "not_ready").reason ?? "", /TDM-9 is approved but already held, claimed by "worker-y"/);
    const held = refusedTdm12(await ask("TDM-5"), "not_ready");
    assert.match(held.reason ?? "", /TDM-5 is held back by its After: line: TDM-5 waits on TDM-3 \(executing\)/);
    assert.match(held._next ?? "", /queue_wait/);
    const blocked = refusedTdm12(await ask("TDM-6"), "not_ready");
    assert.match(blocked.reason ?? "", /TDM-6 is blocked by its After: line: TDM-6 waits on TDM-7 \(failed\)/);
    assert.match(blocked._next ?? "", /Waiting will not change that/);
  });
  assert.deepEqual(readLaunches(CODE_TDM12), [], "no refusal started or recorded anything");
});

test("a ticket whose After: line names a done ticket is ready and launches", async (t) => {
  const dirs = dirsTdm12(t);
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    const answer = await launchTdm12(gw, handle, { task: "TDM-11", harness: "fake" });
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.equal(answer.ticketId, "TDM-11");
    assert.equal("model" in answer, false, "no model was named");
    assert.equal(readLaunches(CODE_TDM12, dirs.env).length, 1);
  });
});

test("unknown_harness names the harnesses that exist and what is wrong with the owner's file; bad_model and spawn_failed pass through", async (t) => {
  const dirs = dirsTdm12(t);
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();

    const unknown = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "cursor" }), "unknown_harness");
    assert.match(unknown.reason ?? "", /No harness is named "cursor"\. The harnesses here: claude, codex, dump, dumpdirs, fake, missing\./);
    assert.match(unknown.reason ?? "", /harness "broken" has no command and was skipped/, "the problem with the owner's file is said");
    assert.ok(unknown._next?.includes(harnessesPath(dirs.env)));
    assert.match(unknown._next ?? "", /never supplies a command/);
    // A command is not a harness name, whatever it looks like.
    refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "/bin/sh -c 'id'" }), "unknown_harness");
    assert.deepEqual(readLaunches(CODE_TDM12, dirs.env), []);

    const model = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "fake", model: "--dangerously-skip-permissions" }), "bad_model");
    assert.match(model.reason ?? "", /is not a model name/);
    assert.deepEqual(readLaunches(CODE_TDM12, dirs.env), []);

    const failed = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-1", harness: "missing" }), "spawn_failed");
    assert.match(failed.reason ?? "", /no-such-agent-cli could not be started: .*ENOENT/);
    assert.match(failed._next ?? "", /Try another `harness`/);
    const rows = readLaunches(CODE_TDM12, dirs.env);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].alive, false, "the failed start is recorded as exited, so the ticket can be launched again");

    const retry = await launchTdm12(gw, handle, { task: "TDM-1", harness: "fake" });
    assert.equal(retry.launched, true, JSON.stringify(retry));
  });
});

test("at_limit: the owner's maxProcesses is enforced, and a ticket can be launched again once a process has ended", async (t) => {
  const dirs = dirsTdm12(t, { maxProcesses: 1 });
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    const first = await launchTdm12(gw, handle, { task: "TDM-1", harness: "fake" });
    assert.equal(first.launched, true, JSON.stringify(first));

    const second = refusedTdm12(await launchTdm12(gw, handle, { task: "TDM-10", harness: "fake" }), "at_limit");
    assert.match(second.reason ?? "", /1 launched process is alive on this board and the limit is 1/);
    assert.match(second._next ?? "", /maxProcesses/);

    killTdm12(first.pid as number);
    await untilTdm12("the first process to be seen gone", () => readLaunches(CODE_TDM12, dirs.env).every((l) => !l.alive));
    const third = await launchTdm12(gw, handle, { task: "TDM-10", harness: "fake" });
    assert.equal(third.launched, true, JSON.stringify(third));
    assert.equal(third.ticketId, "TDM-10");
  });
});

// ── The harness choice ───────────────────────────────────────────────────────

test("the harness is the call's, else the ticket's Agent: line, else claude", () => {
  assert.equal(DEFAULT_HARNESS, "claude");
  // A ticket with no line: what the call names, else claude, and nothing more in the answer.
  const plain = ticketTdm12(1, "approved");
  assert.deepEqual(harnessForTicket({}, plain), { harness: "claude" });
  assert.deepEqual(harnessForTicket({ harness: "  ", model: "" }, plain), { harness: "claude" });
  assert.deepEqual(harnessForTicket({ harness: " Codex ", model: " gpt-5 " }, plain), { harness: "codex", model: "gpt-5" });
  assert.deepEqual(harnessForTicket({ model: "opus" }, plain), { harness: "claude", model: "opus" });
  // A ticket with the line: its body is read. Every case is in test/launch-agent-line.test.ts (TDM-14).
  const ticket = ticketTdm12(1, "approved", { body: "Agent: codex sonnet\n\nSurface: one.ts" });
  assert.deepEqual(harnessForTicket({}, ticket), {
    harness: "codex",
    model: "sonnet",
    chosenBy: "ticket",
    line: { kind: "agent", harness: "codex", model: "sonnet", line: "Agent: codex sonnet", lineNo: 1, later: 0 },
  });
});

test("a call with no `task` (and no `epic`) is refused with bad_target, not thrown", async (t) => {
  dirsTdm12(t);
  await withApiTdm12(async () => {
    const { gw, handle } = await plannerTdm12();
    const answer = refusedTdm12(await launchTdm12(gw, handle, { harness: "fake" }), "bad_target");
    assert.match(answer.reason ?? "", /Neither `task` nor `epic` was given/);
  });
});
