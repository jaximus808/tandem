/**
 * launch/spawn.ts: starting a process detached, the rows of state.json, the
 * limits and stopping. Every test points TANDEM_DATA_DIR at a temp dir, so the
 * real ~/.tandem is never read. No agent is started: the processes are
 * test/fixtures/launch-fake-harness.mjs, a node script that prints, sleeps and
 * exits as its arguments say. Every test ends the processes it started, also
 * when an assertion fails.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_MAX_PROCESSES, type Harness } from "../src/launch/harness.js";
import {
  MAX_EXITED_ROWS,
  MAX_LAUNCH_DEPTH,
  canStart,
  childDepthFor,
  launchDepth,
  launchLogPath,
  launchStatePath,
  launchesDir,
  parseElapsed,
  readLaunches,
  startProcess,
  stopProcess,
  type Launch,
  type LaunchFor,
  type LaunchRow,
  type StartInput,
} from "../src/launch/spawn.js";

const PKG_DIR_TDM11 = fileURLToPath(new URL("..", import.meta.url));
const FAKE_TDM11 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const GATEWAY_TDM11 = fileURLToPath(new URL("./fixtures/launch-gateway-exits.ts", import.meta.url));
const CODE_TDM11 = "ABCD1234";
const SELF_TDM11 = ["/usr/local/bin/node", "/opt/tandem/dist/index.js"];

/** A harness that runs the fake agent with these arguments. Placeholders in them are filled like any template's. */
const fakeTdm11 = (...args: string[]): Harness => ({ command: process.execPath, args: [FAKE_TDM11, ...args] });
const SLEEPER_TDM11 = fakeTdm11("--print", "started", "--sleep", "60000");

const taskTdm11 = (n: number): LaunchFor => ({ kind: "task", taskId: `task-uuid-${n}`, ticketId: `TDM-${n}` });

const pidGoneTdm11 = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

const killTdm11 = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

type BoardTdm11 = { dir: string; env: Record<string, string | undefined>; pids: number[] };

/**
 * A temp data dir. When the test ends, every process still alive in its
 * state.json (and every pid in `pids`) is killed, and the dir is removed once
 * this process has recorded the end of every process it started here: that
 * write comes with the process's exit event, and one that came after the
 * removal would make the dir again and leave it behind.
 */
function boardTdm11(t: TestContext): BoardTdm11 {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-spawn-")));
  const board: BoardTdm11 = { dir, env: { TANDEM_DATA_DIR: dir, PATH: process.env.PATH }, pids: [] };
  t.after(async () => {
    for (const launch of readLaunches(CODE_TDM11, board.env)) if (launch.alive && launch.pid) killTdm11(launch.pid);
    for (const pid of board.pids) killTdm11(pid);
    // A row can read `exited` before that write (a read found the pid gone), so wait for the exit code or the signal, which only it sets.
    const recorded = () =>
      readLaunches(CODE_TDM11, board.env).every((l) => l.launcherPid !== process.pid || l.pid === null || l.signal !== undefined || l.exitCode !== null);
    for (const end = Date.now() + 3000; !recorded() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return board;
}

const startTdm11 = (board: BoardTdm11, over: Partial<StartInput> = {}) =>
  startProcess({
    code: CODE_TDM11,
    target: taskTdm11(1),
    harnessName: "fake",
    harness: SLEEPER_TDM11,
    prompt: "Do TDM-1.",
    cwd: board.dir,
    self: SELF_TDM11,
    parentAgentId: "agent-main",
    depth: 0,
    maxProcesses: DEFAULT_MAX_PROCESSES,
    env: board.env,
    ...over,
  });

/** Poll until `read` gives a value, or fail after `ms`. */
async function untilTdm11<T>(what: string, read: () => T | undefined | false | null, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const rowTdm11 = (board: BoardTdm11, name: string) => readLaunches(CODE_TDM11, board.env).find((l) => l.name === name);
const exitedTdm11 = (board: BoardTdm11, name: string) =>
  untilTdm11(`${name} to exit`, () => {
    const row = rowTdm11(board, name);
    return row && !row.alive ? row : undefined;
  });

const stateFileTdm11 = (board: BoardTdm11) => launchStatePath(CODE_TDM11, board.env) as string;
const rowsOnDiskTdm11 = (board: BoardTdm11) => (JSON.parse(fs.readFileSync(stateFileTdm11(board), "utf8")) as { launches: LaunchRow[] }).launches;

/** Write state.json by hand, as a gateway that is gone would have left it. */
function writeRowsTdm11(board: BoardTdm11, rows: LaunchRow[]) {
  fs.mkdirSync(path.dirname(stateFileTdm11(board)), { recursive: true });
  fs.writeFileSync(stateFileTdm11(board), `${JSON.stringify({ launches: rows }, null, 2)}\n`);
}

const handRowTdm11 = (over: Partial<LaunchRow>): LaunchRow => ({
  name: "tdm-9-fake-0000",
  for: taskTdm11(9),
  harness: "fake",
  pid: null,
  parentAgentId: null,
  depth: 1,
  cwd: "/work/repo",
  launcherPid: 2,
  startedAt: new Date().toISOString(),
  status: "running",
  exitCode: null,
  ...over,
});

/** The pid of a process that has already ended. */
const deadPidTdm11 = () => spawnSync(process.execPath, ["-e", ""]).pid;

// ── Starting ─────────────────────────────────────────────────────────────────

test("a started process writes its log and a state row, and its exit code is recorded", async (t) => {
  const board = boardTdm11(t);
  const prompt = `Say "hi" and 'bye'.\nCost: $HOME is $5 \`whoami\` \\ {model}\n\tlast line`;
  const harness = fakeTdm11("{prompt}", "--env", "TANDEM_LAUNCH_DEPTH", "--env", "TANDEM_PARENT_AGENT_ID", "--print", "{mcp_json}", "--err", "on stderr", "--sleep", "400", "--exit", "7");

  const result = await startTdm11(board, { harness, prompt, model: "sonnet" });
  assert.equal(result.started, true);
  if (!result.started) return;
  const { launch, log } = result;

  assert.match(launch.name, /^tdm-1-fake-[0-9a-f]{4}$/);
  assert.equal(launch.status, "running");
  assert.equal(launch.alive, true);
  assert.equal(typeof launch.pid, "number");
  assert.deepEqual(launch.for, taskTdm11(1));
  assert.equal(launch.harness, "fake");
  assert.equal(launch.model, "sonnet");
  assert.equal(launch.parentAgentId, "agent-main");
  assert.equal(launch.depth, 2, "a worker is at depth 2 whoever launches it");
  assert.equal(launch.cwd, board.dir);
  assert.equal(launch.launcherPid, process.pid);
  assert.equal(launch.exitCode, null);
  assert.equal(log, launchLogPath(CODE_TDM11, launch.name, board.env));
  assert.equal(log, path.join(board.dir, "launches", CODE_TDM11, `${launch.name}.log`));

  // The file holds the same row, without `alive`: that is worked out on read.
  const [onDisk, ...others] = rowsOnDiskTdm11(board);
  assert.equal(others.length, 0);
  assert.deepEqual({ ...onDisk, alive: true }, launch);

  const ended = await exitedTdm11(board, launch.name);
  assert.equal(ended.status, "exited");
  assert.equal(ended.exitCode, 7);
  assert.equal(ended.signal, undefined);
  assert.ok(ended.endedAt && ended.endedAt >= ended.startedAt);
  assert.equal(ended.pid, launch.pid);
  assert.equal(rowsOnDiskTdm11(board)[0].exitCode, 7);

  const text = fs.readFileSync(log, "utf8");
  assert.match(text, /^\[tandem\] .* starting tdm-1-fake-[0-9a-f]{4}: harness fake for TDM-1 in /);
  assert.ok(text.includes(`arg=${JSON.stringify(prompt)}\n`), "the prompt arrives as one argument, unchanged");
  assert.ok(text.includes("TANDEM_LAUNCH_DEPTH=2\n"));
  assert.ok(text.includes("TANDEM_PARENT_AGENT_ID=agent-main\n"));
  assert.ok(text.includes("on stderr\n"), "stderr goes to the same log");
  // The depth also travels in the child's Tandem MCP entry, which is what its gateway reads.
  const mcp = JSON.parse(text.split("\n").find((line) => line.startsWith('{"mcpServers"')) ?? "{}");
  // A worker is also told its launch, for the Tandem-Launch trailer of the commit it lands.
  assert.deepEqual(mcp.mcpServers.tandem.env, {
    TANDEM_DATA_DIR: board.dir,
    TANDEM_LAUNCH_DEPTH: "2",
    TANDEM_PARENT_AGENT_ID: "agent-main",
    TANDEM_LAUNCH_ID: launch.name,
    TANDEM_LAUNCH_HARNESS: "fake",
  });
});

test("a command that cannot be started is a refusal, an exited row with the reason, and a line in the log", async (t) => {
  const board = boardTdm11(t);
  const result = await startTdm11(board, { harness: { command: path.join(board.dir, "no-such-agent"), args: ["{prompt}"] } });
  assert.equal(result.started, false);
  if (result.started) return;
  assert.equal(result.refusal, "spawn_failed");
  assert.match(result.reason, /no-such-agent could not be started: .*ENOENT/);
  assert.equal(result.launch?.status, "exited");
  assert.equal(result.launch?.alive, false);
  assert.equal(result.launch?.pid, null);
  assert.equal(result.launch?.error, result.reason);

  const [row] = readLaunches(CODE_TDM11, board.env);
  assert.equal(row.status, "exited");
  assert.equal(row.error, result.reason);
  assert.ok(row.endedAt);
  assert.ok(fs.readFileSync(launchLogPath(CODE_TDM11, row.name, board.env) as string, "utf8").includes(`[tandem] ${result.reason}\n`));
  // It does not hold the ticket or a place under the limit.
  assert.deepEqual(canStart(readLaunches(CODE_TDM11, board.env), taskTdm11(1), { maxProcesses: 1, depth: 0 }), { ok: true });
});

test("a model that is not a model name is refused before anything is written", async (t) => {
  const board = boardTdm11(t);
  const result = await startTdm11(board, { model: "--dangerously-skip-permissions" });
  assert.equal(result.started, false);
  assert.equal(!result.started && result.refusal, "bad_model");
  assert.deepEqual(fs.readdirSync(board.dir), []);
});

// ── The limits ───────────────────────────────────────────────────────────────

test("the fourth start on a board is refused, and a higher limit lets it through", async (t) => {
  const board = boardTdm11(t);
  for (const n of [1, 2, 3]) assert.equal((await startTdm11(board, { target: taskTdm11(n) })).started, true);

  const check = canStart(readLaunches(CODE_TDM11, board.env), taskTdm11(4), { maxProcesses: DEFAULT_MAX_PROCESSES, depth: 0 });
  assert.equal(check.ok, false);
  assert.equal(!check.ok && check.refusal, "at_limit");
  assert.equal(!check.ok && check.reason, "3 launched processes are alive on this board and the limit is 3.");

  const fourth = await startTdm11(board, { target: taskTdm11(4) });
  assert.equal(fourth.started, false);
  assert.equal(!fourth.started && fourth.refusal, "at_limit");
  assert.equal(readLaunches(CODE_TDM11, board.env).length, 3, "a refused start leaves no row");
  assert.equal(fs.readdirSync(launchesDir(CODE_TDM11, board.env) as string).filter((f) => f.endsWith(".log")).length, 3, "and no log");

  // The limit is the owner's number, passed in: the same board takes a fourth at 4.
  assert.equal((await startTdm11(board, { target: taskTdm11(4), maxProcesses: 4 })).started, true);
  assert.equal(readLaunches(CODE_TDM11, board.env).filter((l) => l.alive).length, 4);
});

test("five starts at once on a limit of three: three start, two are refused, no row is lost", async (t) => {
  const board = boardTdm11(t);
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => startTdm11(board, { target: taskTdm11(n) })));
  assert.equal(results.filter((r) => r.started).length, 3);
  assert.deepEqual(
    results.filter((r) => !r.started).map((r) => !r.started && r.refusal),
    ["at_limit", "at_limit"]
  );
  const rows = readLaunches(CODE_TDM11, board.env);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((l) => l.alive && l.status === "running" && typeof l.pid === "number"));
  assert.equal(new Set(rows.map((l) => l.name)).size, 3);
});

test("depth: 0 and 1 may launch, 2 may not", async (t) => {
  assert.equal(MAX_LAUNCH_DEPTH, 2);
  const limits = (depth: number) => ({ maxProcesses: 3, depth });
  assert.deepEqual(canStart([], taskTdm11(1), limits(0)), { ok: true });
  assert.deepEqual(canStart([], taskTdm11(1), limits(1)), { ok: true });
  for (const depth of [2, 3, Number.NaN]) {
    const check = canStart([], taskTdm11(1), limits(depth));
    assert.equal(check.ok, false, `depth ${depth}`);
    assert.equal(!check.ok && check.refusal, "too_deep");
  }
  // An epic is held to the same depth.
  assert.equal(canStart([], { kind: "epic", epicId: "e1" }, limits(2)).ok, false);

  // This process's own depth comes from its environment.
  assert.equal(launchDepth({}), 0);
  assert.equal(launchDepth({ TANDEM_LAUNCH_DEPTH: "1" }), 1);
  assert.equal(launchDepth({ TANDEM_LAUNCH_DEPTH: "2" }), 2);
  assert.equal(launchDepth({ TANDEM_LAUNCH_DEPTH: "x" }), 0);
  assert.equal(launchDepth({ TANDEM_LAUNCH_DEPTH: "-1" }), 0);

  const board = boardTdm11(t);
  const refused = await startTdm11(board, { depth: 2 });
  assert.equal(refused.started, false);
  assert.equal(!refused.started && refused.refusal, "too_deep");
  assert.deepEqual(fs.readdirSync(board.dir), [], "a start at depth 2 writes nothing");

  // What a launched process is told its depth is. A worker is at depth 2 whoever launches it,
  // so its gateway refuses every launch. A child orchestrator is one deeper than its launcher.
  assert.equal(childDepthFor(taskTdm11(1), 0), 2);
  assert.equal(childDepthFor(taskTdm11(1), 1), 2);
  assert.equal(childDepthFor({ kind: "epic", epicId: "e1" }, 0), 1);
  assert.equal(childDepthFor({ kind: "epic", epicId: "e1" }, 1), 2);
  assert.equal(canStart([], taskTdm11(2), limits(childDepthFor(taskTdm11(1), 0))).ok, false, "a launched worker launches nothing");
  assert.equal(canStart([], taskTdm11(2), limits(childDepthFor({ kind: "epic", epicId: "e1" }, 0))).ok, true, "a child orchestrator launches workers");

  // A depth-1 process may launch, and the worker it launches is told it is at depth 2. With no
  // parent agent given, the child does not inherit the one its launcher was started under.
  const harness = fakeTdm11("--env", "TANDEM_LAUNCH_DEPTH", "--env", "TANDEM_PARENT_AGENT_ID");
  const env = { ...board.env, TANDEM_LAUNCH_DEPTH: "1", TANDEM_PARENT_AGENT_ID: "agent-above" };
  const started = await startTdm11(board, { depth: launchDepth(env), env, harness, parentAgentId: null });
  assert.equal(started.started, true);
  if (!started.started) return;
  assert.equal(started.launch.depth, 2);
  assert.equal(started.launch.parentAgentId, null);
  const ended = await exitedTdm11(board, started.launch.name);
  assert.equal(ended.exitCode, 0);
  assert.equal(fs.readFileSync(started.log, "utf8").split("\n").slice(1).join("\n"), "TANDEM_LAUNCH_DEPTH=2\nTANDEM_PARENT_AGENT_ID=\n");
});

test("a second start for the same ticket is refused while the first is alive, and allowed after it exits", async (t) => {
  const board = boardTdm11(t);
  const first = await startTdm11(board, { target: taskTdm11(5) });
  assert.equal(first.started, true);
  if (!first.started) return;

  const second = await startTdm11(board, { target: { kind: "task", taskId: "task-uuid-5" } });
  assert.equal(second.started, false);
  if (second.started) return;
  assert.equal(second.refusal, "already_launched");
  assert.equal(second.holder?.name, first.launch.name);
  assert.equal(second.reason, `A launched process for this ticket is still alive: ${first.launch.name} (pid ${first.launch.pid}).`);
  // Another ticket is not in its way.
  assert.deepEqual(canStart(readLaunches(CODE_TDM11, board.env), taskTdm11(6), { maxProcesses: 3, depth: 0 }), { ok: true });

  assert.equal(stopProcess(CODE_TDM11, first.launch.name, board.env).stopped, true);
  await exitedTdm11(board, first.launch.name);

  const third = await startTdm11(board, { target: taskTdm11(5) });
  assert.equal(third.started, true);
  if (!third.started) return;
  assert.notEqual(third.launch.name, first.launch.name);
  assert.equal(readLaunches(CODE_TDM11, board.env).length, 2, "the exited row is kept");
});

test("one live orchestrator per epic, and an epic does not block a ticket", async (t) => {
  const board = boardTdm11(t);
  const epic: LaunchFor = { kind: "epic", epicId: "5077b77e-4a2e-4060-a068-d13aee7c767d", title: "agent_launch: the orchestrator starts workers" };
  const first = await startTdm11(board, { target: epic, harnessName: "codex" });
  assert.equal(first.started, true);
  if (!first.started) return;
  assert.match(first.launch.name, /^epic-agent-launch-the-orchest-codex-[0-9a-f]{4}$/);
  assert.deepEqual(first.launch.for, epic);
  assert.equal(first.launch.depth, 1, "a child orchestrator is one deeper than its launcher");

  const second = await startTdm11(board, { target: { kind: "epic", epicId: epic.epicId } });
  assert.equal(second.started, false);
  if (second.started) return;
  assert.equal(second.refusal, "epic_already_launched");
  assert.equal(second.holder?.name, first.launch.name);

  // A ticket whose id happens to be the epic's id is a different thing.
  assert.deepEqual(canStart(readLaunches(CODE_TDM11, board.env), { kind: "task", taskId: epic.epicId }, { maxProcesses: 3, depth: 0 }), { ok: true });
  // Without a title the name comes from the id.
  const other = await startTdm11(board, { target: { kind: "epic", epicId: "0A1B2C3D-rest" } });
  assert.equal(other.started, true);
  assert.match(other.started ? other.launch.name : "", /^epic-0a1b2c3d-fake-[0-9a-f]{4}$/);
});

// ── Stopping ─────────────────────────────────────────────────────────────────

test("stopProcess ends a sleeping fake and the process it started, and never throws on one that is gone", async (t) => {
  const board = boardTdm11(t);
  const started = await startTdm11(board, { harness: fakeTdm11("--child", "60000", "--sleep", "60000") });
  assert.equal(started.started, true);
  if (!started.started) return;
  const { name, pid } = started.launch;
  const childPid = await untilTdm11("the fake to start its own child", () => Number(/^child=(\d+)$/m.exec(fs.readFileSync(started.log, "utf8"))?.[1]));
  board.pids.push(childPid);
  assert.equal(pidGoneTdm11(childPid), false);

  const stop = stopProcess(CODE_TDM11, name, board.env);
  assert.deepEqual(stop, {
    stopped: true,
    outcome: "signalled_group",
    name,
    pid,
    detail: `Sent SIGTERM to ${name} and the processes it started (group ${pid}).`,
  });
  // `stopping` until the process is gone. The row on disk is read, since a read through readLaunches may already see it exited.
  const marked = rowsOnDiskTdm11(board)[0];
  assert.ok(marked.stopRequestedAt || marked.status === "exited");

  const ended = await exitedTdm11(board, name);
  assert.equal(ended.exitCode, null);
  await untilTdm11("the exit to be recorded with its signal", () => rowTdm11(board, name)?.signal === "SIGTERM");
  await untilTdm11("the fake's own child to end", () => pidGoneTdm11(childPid));
  assert.ok(rowTdm11(board, name)?.stopRequestedAt);

  const again = stopProcess(CODE_TDM11, name, board.env);
  assert.equal(again.stopped, false);
  assert.equal(again.outcome, "already_exited");
  const missing = stopProcess(CODE_TDM11, "tdm-404-fake-0000", board.env);
  assert.equal(missing.stopped, false);
  assert.equal(missing.outcome, "not_found");
});

test("a process outlives the gateway that started it, and another gateway reads and stops it", async (t) => {
  const board = boardTdm11(t);
  const input: StartInput = {
    code: CODE_TDM11,
    target: taskTdm11(1),
    harnessName: "fake",
    harness: SLEEPER_TDM11,
    prompt: "Do TDM-1.",
    cwd: board.dir,
    self: SELF_TDM11,
    parentAgentId: "agent-main",
    depth: 0,
    maxProcesses: DEFAULT_MAX_PROCESSES,
  };
  // The fixture is a whole process that calls startProcess and ends. spawnSync returns when it has ended.
  const gateway = spawnSync(path.join(PKG_DIR_TDM11, "node_modules", ".bin", "tsx"), [GATEWAY_TDM11, JSON.stringify(input)], {
    cwd: PKG_DIR_TDM11,
    env: { ...process.env, ...board.env },
    encoding: "utf8",
    timeout: 30_000,
  });
  // Read the state first, so the cleanup knows the process even if an assertion below fails.
  const rows = readLaunches(CODE_TDM11, board.env);
  assert.equal(gateway.status, 0, gateway.stderr);
  const { result, launcherPid } = JSON.parse(gateway.stdout) as { result: { started: boolean; launch: Launch }; launcherPid: number };
  assert.equal(result.started, true);
  assert.notEqual(launcherPid, process.pid);
  assert.equal(pidGoneTdm11(launcherPid), true, "the gateway that started it has ended");

  const { name, pid } = result.launch;
  assert.equal(pidGoneTdm11(pid as number), false, "the process it started is still running");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, name);
  assert.equal(rows[0].alive, true);
  assert.equal(rows[0].status, "running");
  assert.equal(rows[0].launcherPid, launcherPid);
  // It still counts against the limits, from any gateway.
  const check = canStart(rows, taskTdm11(1), { maxProcesses: 3, depth: 0 });
  assert.equal(!check.ok && check.refusal, "already_launched");

  // It writes to its log with no gateway left: the file descriptor is the process's own.
  const log = launchLogPath(CODE_TDM11, name, board.env) as string;
  await untilTdm11("the process to write its log", () => /\nstarted\n$/.test(fs.readFileSync(log, "utf8")));

  assert.equal(stopProcess(CODE_TDM11, name, board.env).outcome, "signalled_group");
  const ended = await exitedTdm11(board, name);
  // Nobody was there to see it end: no exit code and no signal, only the time a read found it gone.
  assert.equal(ended.exitCode, null);
  assert.equal(ended.signal, undefined);
  assert.ok(ended.endedAt);
  assert.ok(ended.stopRequestedAt);
});

test("stopProcess leaves a process alone when the row's pid was given to another process since", async (t) => {
  const board = boardTdm11(t);
  // Not a launched process: a stand-in for whatever the operating system gave the old pid to.
  const stranger = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  board.pids.push(stranger.pid as number);
  await untilTdm11("the stranger to run", () => !pidGoneTdm11(stranger.pid as number));
  const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  writeRowsTdm11(board, [handRowTdm11({ pid: stranger.pid as number, startedAt: anHourAgo })]);

  const stop = stopProcess(CODE_TDM11, "tdm-9-fake-0000", board.env);
  assert.equal(stop.outcome, "pid_reused");
  assert.equal(stop.stopped, false);
  assert.equal(pidGoneTdm11(stranger.pid as number), false, "the other process is still running");
  const row = rowTdm11(board, "tdm-9-fake-0000");
  assert.equal(row?.status, "exited");
  assert.equal(row?.exitCode, null);
});

test("parseElapsed reads ps's [[dd-]hh:]mm:ss", () => {
  assert.equal(parseElapsed("00:05"), 5);
  assert.equal(parseElapsed("   12:34\n"), 754);
  assert.equal(parseElapsed("01:02:03"), 3723);
  assert.equal(parseElapsed("2-01:02:03"), 176523);
  assert.equal(parseElapsed(""), undefined);
  assert.equal(parseElapsed("ELAPSED"), undefined);
});

// ── Reading ──────────────────────────────────────────────────────────────────

test("a row whose gateway is gone is marked exited on read, with the exit code unknown", (t) => {
  const board = boardTdm11(t);
  const pid = deadPidTdm11() as number;
  writeRowsTdm11(board, [
    handRowTdm11({ name: "tdm-9-fake-0000", pid, launcherPid: pid }),
    handRowTdm11({ name: "tdm-8-fake-0000", for: taskTdm11(8), status: "stopping", pid, launcherPid: pid }),
    // A start that was never finished: no pid, and the gateway that began it is gone.
    handRowTdm11({ name: "tdm-7-fake-0000", for: taskTdm11(7), status: "starting", pid: null, launcherPid: pid }),
  ]);

  const rows = readLaunches(CODE_TDM11, board.env);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.alive, false, row.name);
    assert.equal(row.status, "exited");
    assert.equal(row.exitCode, null);
    assert.equal(row.signal, undefined);
    assert.ok(row.endedAt);
  }
  assert.match(rows.find((r) => r.name === "tdm-7-fake-0000")?.error ?? "", /never finished/);

  // The read wrote it down, so the time it was found gone does not move.
  assert.deepEqual(
    rowsOnDiskTdm11(board).map((r) => [r.name, r.status, r.endedAt]),
    rows.map((r) => [r.name, r.status, r.endedAt])
  );
  assert.deepEqual(readLaunches(CODE_TDM11, board.env), rows);
  // None of them holds its ticket any more.
  assert.deepEqual(canStart(rows, taskTdm11(9), { maxProcesses: 1, depth: 0 }), { ok: true });
});

test("reading never throws: a missing, half-written or wrong-shaped file is no rows, and a start refuses", async (t) => {
  const board = boardTdm11(t);
  assert.deepEqual(readLaunches(CODE_TDM11, board.env), []);
  assert.deepEqual(fs.readdirSync(board.dir), [], "a read creates nothing");

  fs.mkdirSync(path.dirname(stateFileTdm11(board)), { recursive: true });
  for (const text of ['{ "launches": [ { "name": "tdm-1-fa', "", "[]", '{"launches":{}}']) {
    fs.writeFileSync(stateFileTdm11(board), text);
    assert.deepEqual(readLaunches(CODE_TDM11, board.env), [], JSON.stringify(text));
    assert.equal(stopProcess(CODE_TDM11, "tdm-1-fake-0000", board.env).outcome, "not_found");

    // The live processes cannot be counted, so nothing is started and the file is left as it is.
    const result = await startTdm11(board);
    assert.equal(result.started, false);
    assert.equal(!result.started && result.refusal, "state_unavailable");
    assert.equal(fs.readFileSync(stateFileTdm11(board), "utf8"), text);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(stateFileTdm11(board))), ["state.json"]);

  // A file of the right shape with a row that is not one: the row is left out, the rest is read.
  const good = handRowTdm11({ status: "exited", endedAt: new Date().toISOString(), pid: 4242 });
  fs.writeFileSync(stateFileTdm11(board), JSON.stringify({ launches: [{ ...good, name: "../../evil" }, { ...good, name: "tdm-2-fake-0000", pid: -1 }, good, "x"] }));
  assert.deepEqual(readLaunches(CODE_TDM11, board.env), [{ ...good, alive: false }]);
});

test("no board code and no name can leave the launches folder", async (t) => {
  const board = boardTdm11(t);
  const root = path.join(board.dir, "launches");
  assert.equal(launchesDir("abcd1234", board.env), path.join(root, "ABCD1234"), "a code is one folder, in upper case");
  assert.equal(launchLogPath(CODE_TDM11, "tdm-1-fake-0a1b", board.env), path.join(root, CODE_TDM11, "tdm-1-fake-0a1b.log"));

  for (const code of ["../../etc", "..", "", "AB/CD1234", "ABCD1234/..", "ABCD.1234", "ABCD1234\\x", " "]) {
    assert.equal(launchesDir(code, board.env), undefined, JSON.stringify(code));
    assert.equal(launchStatePath(code, board.env), undefined);
    assert.equal(launchLogPath(code, "tdm-1-fake-0a1b", board.env), undefined);
    assert.deepEqual(readLaunches(code, board.env), []);
    assert.equal(stopProcess(code, "tdm-1-fake-0a1b", board.env).outcome, "not_found");
    const result = await startTdm11(board, { code });
    assert.equal(!result.started && result.refusal, "bad_board_code", JSON.stringify(code));
  }
  for (const name of ["../state", "../../../etc/passwd", "a/b", "a.b", "..", "", "Tdm-1", "-tdm-1", `${"a".repeat(81)}`]) {
    assert.equal(launchLogPath(CODE_TDM11, name, board.env), undefined, JSON.stringify(name));
    assert.equal(stopProcess(CODE_TDM11, name, board.env).outcome, "not_found");
  }
  assert.deepEqual(fs.readdirSync(board.dir), [], "none of that created a file");

  // A ticket ref and a harness name full of path parts still give a plain name inside the board's folder.
  const hostile = await startTdm11(board, {
    target: { kind: "task", taskId: "../../x", ticketId: "../../../etc/passwd" },
    harnessName: "../..//Evil Harness.sh",
    harness: fakeTdm11("--exit", "0"),
  });
  assert.equal(hostile.started, true);
  if (!hostile.started) return;
  assert.match(hostile.launch.name, /^etc-passwd-evil-harness-sh-[0-9a-f]{4}$/);
  assert.equal(path.dirname(hostile.log), path.join(root, CODE_TDM11));
  await exitedTdm11(board, hostile.launch.name);
  // usage.jsonl: the ended worker's line (launch/usage.ts, TDM-100), in the data dir and not under the board.
  assert.deepEqual(fs.readdirSync(board.dir).sort(), ["launches", "usage.jsonl"]);
  assert.deepEqual(fs.readdirSync(root), [CODE_TDM11]);
  assert.deepEqual(fs.readdirSync(path.join(root, CODE_TDM11)).sort(), [`${hostile.launch.name}.log`, "state.json"]);
});

test(`only the newest ${MAX_EXITED_ROWS} exited rows are kept, and a dropped row's log goes with it`, async (t) => {
  const board = boardTdm11(t);
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
  const name = (i: number) => `old-${String(i).padStart(2, "0")}-fake-0000`;
  const old: LaunchRow[] = [];
  for (let i = 0; i < MAX_EXITED_ROWS + 10; i++) {
    old.push(handRowTdm11({ name: name(i), for: taskTdm11(100 + i), pid: 4242, status: "exited", exitCode: 0, startedAt: at(i), endedAt: at(i) }));
  }
  writeRowsTdm11(board, old);
  for (const row of old) fs.writeFileSync(launchLogPath(CODE_TDM11, row.name, board.env) as string, "old\n");

  const started = await startTdm11(board, { harness: fakeTdm11("--exit", "3") });
  assert.equal(started.started, true);
  if (!started.started) return;
  // A live row is never dropped: the cap is on exited rows only.
  assert.ok(rowsOnDiskTdm11(board).some((r) => r.name === started.launch.name));
  const ended = await exitedTdm11(board, started.launch.name);
  await untilTdm11("the exit code to be recorded", () => rowTdm11(board, ended.name)?.exitCode === 3);

  const rows = readLaunches(CODE_TDM11, board.env);
  assert.equal(rows.length, MAX_EXITED_ROWS);
  assert.equal(rows[0].name, started.launch.name, "newest first");
  // The 11 oldest went: 10 to make room at the start, one more when the new process exited.
  const kept = new Set(rows.map((r) => r.name));
  for (let i = 0; i < MAX_EXITED_ROWS + 10; i++) {
    const gone = i < 11;
    assert.equal(kept.has(name(i)), !gone, name(i));
    assert.equal(fs.existsSync(launchLogPath(CODE_TDM11, name(i), board.env) as string), !gone, `${name(i)}.log`);
  }
  assert.ok(fs.existsSync(started.log));
});

test("a launch's rows are the same shape for every reader", async (t) => {
  const board = boardTdm11(t);
  const started = await startTdm11(board, { target: taskTdm11(12), harnessName: "codex" });
  assert.equal(started.started, true);
  if (!started.started) return;
  const rows: Launch[] = readLaunches(CODE_TDM11, board.env);
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    "alive",
    "cwd",
    "depth",
    "exitCode",
    "for",
    "harness",
    "launcherPid",
    "name",
    "parentAgentId",
    "pid",
    "startedAt",
    "status",
  ]);
  assert.deepEqual(rows, [started.launch]);
});
