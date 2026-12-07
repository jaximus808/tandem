/**
 * TDM-48: `tdmcli keep` (keep/run.ts) and keep.json (keep/state.ts).
 *
 *   - a worker that exits without completing is started again once its claim
 *     is stale; after `maxStarts` its ticket is in `gaveUp` with its log path
 *     and is not started again; the run then drains and exits 0
 *   - a board with nothing left exits 0 with `stopped.reason` `drained`
 *   - a second keeper on the same board is refused
 *   - `--for` stops the run at the limit
 *   - a failed tick and a refused start are one line each and count no start,
 *     and a signal writes `stopped` and leaves a running worker running
 *
 * TDM-49, which lets an agent start a keeper more than once:
 *   - a start whose command could not be started (`spawn_failed`) counts as a
 *     start, so a ticket whose agent CLI is missing is given up on
 *   - `--continue` takes `starts` and `gaveUp` from the keep.json the run
 *     replaces, when it had the same scope and ended less than a day ago
 *
 * TDM-57, the claim a restart has to take over:
 *   - no restart while the claim is less than the lease and a whole minute old
 *     as the gateway counts (lease plus 29 seconds: none, lease plus 60: one)
 *   - a restart that ended with the claim as it was is taken off the count, so
 *     a server that refuses the takeover does not get the ticket given up on,
 *     and the next one waits one more lease
 *
 * TDM-135, what a run says about how it went:
 *   - a worker that ends with its ticket not done is one `ended:` line with
 *     its exit code and its log's last non-empty line, cut to 200 characters
 *   - two workers in a row on one ticket that each end within 10 seconds get
 *     the ticket given up on, and a slower end in between starts the row again
 *   - the last lines count tickets landed and given up, one line per branch
 *   - a run with a ticket given up on exits 4, and board_status `_kept` says
 *     tickets were given up on, not that nothing was ready
 *
 * No network: fetch is a fake API that serves a board of tickets, and it
 * throws on every write but the keeper's own registration, so a keeper that
 * claimed, completed or released anything fails its test. No agent is started:
 * every harness is test/fixtures/launch-fake-harness.mjs, from a
 * `harnesses.json` in a temp TANDEM_DATA_DIR, named by each ticket's `Agent:`
 * line (the keeper passes no `harness`, and the default is the real `claude`).
 * No test waits for time: the clock and the sleep are the test's, and a
 * claim's age against the lease is the test's too, given to both the keeper
 * and `agentLaunch` through the one `claimLease`. What happens on the board
 * between two ticks is a step the test's sleep runs.
 */
import "./vcs-default.js"; // TANDEM_VCS unset: After: lines hold a ticket back, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { keepReads, type KeepReads } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { Gateway } from "../src/gateway.js";
import { DEFAULT_KEEP_INTERVAL_MS, DEFAULT_MAX_STARTS, KEEP_CONTINUE_MS, KEEP_EXIT, LOG_LINE_CHARS, carriedFrom, lastLogLine, parseDuration, parseKeepArgs, runKeep, runKeepCli, KeepUsageError, type KeepCliDeps, type KeepSignal } from "../src/keep/run.js";
import { keepPath, readKeep, writeKeep, type KeepFile } from "../src/keep/state.js";
import { keptForBoard } from "../src/keep/status.js";
import { harnessesPath } from "../src/launch/harness.js";
import { launchLogPath, launchStatePath, readLaunches } from "../src/launch/spawn.js";
import type { ClaimLease, LaunchTicket } from "../src/launch/tool.js";
import { SUBCOMMANDS, tdmArgs } from "../src/tdm-args.js";

const KEEP48_FAKE = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));

const KEEP48_CODE = "KEEP48AB";
/** Long and odd on purpose, so finding it anywhere in what a worker was given, or in keep.json, means the session leaked. */
const KEEP48_TOKEN = "jwt-TDM48-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const KEEP48_KEEPER = "0d0d0d0d-1111-4222-8333-777777777777";
const KEEP48_T0 = Date.parse("2026-12-02T20:00:00.000Z");
const KEEP48_MIN = 60_000;

const keep48Uuid = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;

type Keep48Ticket = LaunchTicket & { kind: string; type: string };

/** One agent ticket whose `Agent:` line names `harness`. `holder` holds its claim. */
function keep48Ticket(n: number, state: string, o: { holder?: string; harness?: string; epicId?: string } = {}): Keep48Ticket {
  return {
    id: keep48Uuid(n),
    kind: "action",
    type: "task",
    state,
    ticketId: `TDM-${n}`,
    proposedBy: "agent:planner",
    createdAt: "2026-12-02T00:00:00Z",
    ...(o.holder ? { claimedBy: o.holder } : {}),
    payload: {
      title: `Ticket number ${n}`,
      assignee: "agent",
      body: `Surface: file-${n}.ts\n\nDone when: it works.\n\nAgent: ${o.harness ?? "fake"}`,
      ...(o.epicId ? { epicId: o.epicId } : {}),
    },
  } as Keep48Ticket;
}

const KEEP48_EPIC = { id: keep48Uuid(900), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Cut the reel" } };

type Keep48Board = {
  /** The tickets the fake API serves. A test changes them between ticks, as workers and the owner would. */
  tickets: Keep48Ticket[];
  /** While true, every read of tickets answers 503. */
  failReads: boolean;
  /** Every request, in order. */
  calls: Array<{ method: string; path: string }>;
  /** Every registration the API got. */
  registered: Array<{ name?: string; role?: string }>;
};

const keep48Json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The fake API, for the rest of one test. Every write but a registration throws. */
function keep48Api(t: TestContext, tickets: Keep48Ticket[]): Keep48Board {
  const board: Keep48Board = { tickets, failReads: false, calls: [], registered: [] };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    board.calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return keep48Json({ token: KEEP48_TOKEN, canvasId: "canvas-tdm48", canvasName: "Kept board", canvasCode: KEEP48_CODE });
    if (url.pathname === "/api/canvas/agents" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string; role?: string };
      board.registered.push({ name: body.name, role: body.role });
      return keep48Json({ agentId: KEEP48_KEEPER, name: body.name }, 201);
    }
    if (method !== "GET") throw new Error(`a keeper must only read, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") return keep48Json({ type: "state", state: { agents: { [KEEP48_KEEPER]: { id: KEEP48_KEEPER, kind: "agent", role: "planner" } } } });
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return keep48Json({ actions: [KEEP48_EPIC] });
      if (board.failReads) return keep48Json({ error: "unavailable" }, 503);
      const state = url.searchParams.get("state");
      return keep48Json({ actions: board.tickets.filter((x) => !state || x.state === state) });
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = board.tickets.find((x) => x.id === ref || x.ticketId === ref);
      return hit ? keep48Json({ action: hit }) : keep48Json({ error: "task_not_found", message: `no task ${ref} on this canvas` }, 404);
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  return board;
}

const keep48Kill = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

/**
 * A temp data dir with the owner's harnesses.json and a temp folder the keeper
 * "runs in", both in this process's environment for one test. `fake` prints
 * and exits at once, like a worker that died. `slow` stays alive. When the
 * test ends, every process still alive in the board's state.json is killed.
 */
function keep48Dirs(t: TestContext): { data: string; work: string; env: Record<string, string | undefined> } {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-keep-run-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-keep-run-work-")));
  const env = { TANDEM_DATA_DIR: data };
  const harness = (...more: string[]) => ({ command: process.execPath, args: [KEEP48_FAKE, "{prompt}", "--print", "started", ...more] });
  fs.writeFileSync(harnessesPath(env), JSON.stringify({ maxProcesses: 8, harnesses: { fake: harness(), slow: harness("--sleep", "60000") } }));
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so workers start in it with no warning line.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: KEEP48_CODE } } } }));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(KEEP48_CODE, env)) {
      if (!launch.alive || !launch.pid || launch.pid === process.pid) continue;
      keep48Kill(launch.pid);
      killed.push(launch.name);
    }
    // This process started them, so it records each one's end. Wait for that write before the dir goes.
    const recorded = () => readLaunches(KEEP48_CODE, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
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

/** Wait until every launched process of the board has been seen gone. */
async function keep48Ended(env: Record<string, string | undefined>): Promise<void> {
  for (const end = Date.now() + 8000; readLaunches(KEEP48_CODE, env).some((l) => l.alive); ) {
    if (Date.now() > end) assert.fail("timed out waiting for the fake worker to exit");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A claim with its last heartbeat `age` minutes ago, against the 15 minute lease. */
const keep48Lease = (age: number | undefined): ClaimLease => ({ leaseMinutes: 15, ...(age === undefined ? {} : { ageMinutes: age }), stale: age !== undefined && age >= 15 });

type Keep48Run = {
  gateway: Gateway;
  deps: KeepCliDeps;
  /** How old each ticket's claim is, in minutes, by task id. The test sets it. */
  ages: Map<string, number>;
  clock: { at: number };
  /** What the keeper printed, without the time each line starts with. */
  lines: string[];
  errors: string[];
  /** How long each sleep was asked to be. */
  slept: number[];
  /** Send the keeper a signal. */
  signal: (name: KeepSignal) => void;
};

/**
 * One keeper's dependencies: a Gateway on the fake API, the facade's reads
 * with the test's lease in them, a clock that only a sleep moves, and a sleep
 * that runs the next of `steps` (what happens on the board before the next
 * tick). A sleep with no step left fails the test: the run went on longer than
 * planned.
 */
function keep48Run(work: string, steps: Array<() => void | Promise<void>> = [], o: { realLease?: boolean } = {}): Keep48Run {
  const gateway = new Gateway({ apiUrl: "http://api.test", log: () => {} });
  const real = keepReads(gateway);
  const ages = new Map<string, number>();
  // `realLease`: the facade's own lease, counted from each ticket's `claimedAt` on the machine's clock.
  const board: KeepReads = o.realLease ? real : { ...real, launch: { ...real.launch, claimLease: (ticket) => keep48Lease(ages.get(ticket.id)) } };
  const clock = { at: KEEP48_T0 };
  const run: Keep48Run = { gateway, deps: {}, ages, clock, lines: [], errors: [], slept: [], signal: () => assert.fail("the keeper is not listening for signals") };
  run.deps = {
    cwd: work,
    gateway: () => gateway,
    board,
    now: () => clock.at,
    sleep: async (ms) => {
      run.slept.push(ms);
      clock.at += ms;
      const step = steps.shift();
      if (!step) throw new Error(`the keeper slept ${run.slept.length} times, more than the test planned`);
      await step();
    },
    onSignal: (stop) => {
      run.signal = stop;
      return () => {};
    },
    out: (line) => {
      assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \S/, "every line starts with its time");
      run.lines.push(line.slice(line.indexOf(" ") + 1));
    },
    err: (text) => void run.errors.push(text),
  };
  return run;
}

const keep48Rows = (env: Record<string, string | undefined>, n: number) => readLaunches(KEEP48_CODE, env).filter((l) => l.for.kind === "task" && l.for.taskId === keep48Uuid(n));

/** The keys keep.json may have, as the epic lists them. */
const KEEP48_KEYS = ["gaveUp", "lastTickAt", "pid", "scope", "startedAt", "starts", "stopped", "until"];

/** TDM-135: the lines with how long each worker ran as `after T`, which the machine's clock decides and the test does not. */
const keep135Timeless = (lines: string[]) => lines.map((line) => line.replace(/^(ended: .*?) after [0-9.hms]+, /, "$1 after T, "));

// ── A dead worker is started again, then given up on ─────────────────────────

test("a worker that exits without completing is started again once its claim is stale, given up on after maxStarts with its log, and not started after that", async (t) => {
  const dirs = keep48Dirs(t);
  // TDM-2 is somebody else's, inside its lease the whole time: it holds the run open and is never started.
  const tickets = [keep48Ticket(1, "approved"), keep48Ticket(2, "executing", { holder: "a-human-started-session" })];
  const board = keep48Api(t, tickets);
  const one = tickets[0];
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;

  /** What a worker does before it dies: it takes the claim, and the ticket stays executing. */
  const workerClaimedAndDied = async (holder: string) => {
    await keep48Ended(dirs.env);
    one.state = "executing";
    one.claimedBy = holder;
    run.ages.set(one.id, 1);
  };

  const run = keep48Run(dirs.work, [
    // After tick 1 started the first worker.
    () => workerClaimedAndDied("worker-a"),
    // After tick 2: the process has exited, and the claim is inside its lease, so nothing was started.
    () => {
      assert.equal(keep48Rows(dirs.env, 1).length, 1);
      assert.deepEqual(state().starts, { [one.id]: 1 });
      assert.equal(state().lastTickAt, new Date(KEEP48_T0 + DEFAULT_KEEP_INTERVAL_MS).toISOString());
      assert.equal(state().stopped, undefined);
      run.ages.set(one.id, 16);
    },
    // After tick 3 started it again.
    async () => {
      assert.equal(keep48Rows(dirs.env, 1).length, 2);
      assert.deepEqual(state().starts, { [one.id]: 2 });
      await workerClaimedAndDied("worker-b");
    },
    // After tick 4: inside the lease again.
    () => {
      assert.equal(keep48Rows(dirs.env, 1).length, 2);
      run.ages.set(one.id, 20);
    },
    // After tick 5: two starts were the limit, so it was given up on, with the last worker's log.
    () => {
      const last = keep48Rows(dirs.env, 1)[0];
      assert.deepEqual(state().gaveUp, [{ taskId: one.id, ticketId: "TDM-1", starts: 2, log: launchLogPath(KEEP48_CODE, last.name, dirs.env) }]);
      assert.ok(fs.existsSync(state().gaveUp[0].log as string));
      assert.equal(state().stopped, undefined, "TDM-2 still holds the run open");
    },
    // After tick 6: still executing under a stale claim, and not started again. Then the other ticket is finished.
    () => {
      assert.equal(keep48Rows(dirs.env, 1).length, 2);
      assert.equal(state().gaveUp.length, 1, "given up on once, not on every tick");
      tickets[1].state = "done";
    },
  ]);
  run.ages.set(tickets[1].id, 2);

  const exit = await runKeepCli(["--code", KEEP48_CODE.toLowerCase(), "--max-starts", "2"], run.deps);
  assert.equal(exit, KEEP_EXIT.gaveUp, run.lines.join("\n") + run.errors.join(""));
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.slept, Array(6).fill(DEFAULT_KEEP_INTERVAL_MS));

  // It registered once, as a planner named keeper-<4 chars>, and wrote nothing else to the board (the fake API throws on a write).
  assert.equal(board.registered.length, 1);
  assert.match(board.registered[0].name ?? "", /^keeper-[0-9a-f]{4}$/);
  assert.equal(board.registered[0].role, "planner");
  assert.deepEqual(board.calls.filter((c) => c.method !== "GET").map((c) => c.path), ["/api/mcp/auth", "/api/canvas/agents"]);

  // One line per action, each with decide's reason.
  const [first, second] = [...keep48Rows(dirs.env, 1)].reverse();
  assert.deepEqual(keep135Timeless(run.lines), [
    `keeping board ${KEEP48_CODE}, every epic: a tick every 30s, at most 2 starts per ticket. State: ${keepPath(KEEP48_CODE, dirs.env)}`,
    `started ${first.name} (fake) for TDM-1: TDM-1 is ready and there is room. This is start 1 of 2. Log: ${launchLogPath(KEEP48_CODE, first.name, dirs.env)}`,
    `ended: TDM-1's worker ${first.name} exited with code 0 after T, and TDM-1 is still executing. Last log line: started`,
    `started ${second.name} (fake) for TDM-1: TDM-1 was left executing: its launched process ${first.name} exited and its claim by "worker-a" is past the lease. This is start 2 of 2. Log: ${launchLogPath(KEEP48_CODE, second.name, dirs.env)}`,
    `ended: TDM-1's worker ${second.name} exited with code 0 after T, and TDM-1 is still executing. Last log line: started`,
    `gave up: TDM-1 needs its owner: its 2 starts did not finish it and the limit is 2, so it is left as it is. The last one was ${second.name}. Its log: ${launchLogPath(KEEP48_CODE, second.name, dirs.env)}`,
    "stopped: drained. 2 workers started on 1 ticket, 0 tickets landed, 1 ticket given up (needs the owner). Workers that are running are left running.",
  ]);

  // keep.json: what the epic lists and nothing else, mode 0600, and no session in it.
  const file = keepPath(KEEP48_CODE, dirs.env) as string;
  const text = fs.readFileSync(file, "utf8");
  const keep = JSON.parse(text) as KeepFile;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(keep).sort(), KEEP48_KEYS.filter((k) => k !== "until"));
  assert.deepEqual(keep, {
    pid: process.pid,
    startedAt: new Date(KEEP48_T0).toISOString(),
    scope: {},
    starts: { [one.id]: 2 },
    gaveUp: [{ taskId: one.id, ticketId: "TDM-1", starts: 2, log: launchLogPath(KEEP48_CODE, second.name, dirs.env) }],
    lastTickAt: new Date(KEEP48_T0 + 6 * DEFAULT_KEEP_INTERVAL_MS).toISOString(),
    stopped: { at: new Date(KEEP48_T0 + 6 * DEFAULT_KEEP_INTERVAL_MS).toISOString(), reason: "drained" },
  });
  assert.equal(text.includes(KEEP48_TOKEN), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), [], "no temp file is left");

  // What each worker was given: the ticket's handoff under the keeper's agent id, and no session. The second one is told it takes a claim over.
  const prompts = [first, second].map((l) => fs.readFileSync(launchLogPath(KEEP48_CODE, l.name, dirs.env) as string, "utf8"));
  for (const prompt of prompts) {
    assert.ok(prompt.includes(`parentAgentId \\"${KEEP48_KEEPER}\\"`), prompt);
    assert.ok(prompt.includes(`task_claim id \\"${one.id}\\" (TDM-1)`), "the worker claims its ticket itself");
    assert.equal(prompt.includes(KEEP48_TOKEN), false, "the keeper's session is not in what it starts");
  }
  assert.equal(prompts[0].includes("Your task_claim in the steps below takes that claim over"), false);
  assert.ok(prompts[1].includes('under a claim whose holder (\\"worker-a\\") has gone quiet'));
});

// ── Drained ──────────────────────────────────────────────────────────────────

test("a board with nothing left exits 0 with stopped.reason drained, with --code and for the board folders.json records for the folder", async (t) => {
  const dirs = keep48Dirs(t);
  keep48Api(t, [keep48Ticket(1, "done"), keep48Ticket(2, "proposed")]);

  const run = keep48Run(dirs.work);
  assert.equal(await runKeepCli(["--code", KEEP48_CODE], run.deps), KEEP_EXIT.ok);
  assert.deepEqual(run.lines.slice(1), ["stopped: drained. 0 workers started on 0 tickets, 0 tickets landed, 0 tickets given up. Workers that are running are left running."]);
  assert.deepEqual(run.slept, [], "it stopped on its first tick");
  assert.deepEqual(readKeep(KEEP48_CODE, dirs.env)?.stopped, { at: new Date(KEEP48_T0).toISOString(), reason: "drained" });
  assert.deepEqual(readLaunches(KEEP48_CODE, dirs.env), []);

  // That connect noted the board against this folder, so the next run needs no --code. A stopped keeper's file is replaced.
  await settleBoardNotes();
  const again = keep48Run(dirs.work);
  again.clock.at = KEEP48_T0 + 5 * KEEP48_MIN;
  assert.equal(await runKeepCli([], again.deps), KEEP_EXIT.ok, again.errors.join(""));
  assert.ok(again.lines[0].startsWith(`keeping board ${KEEP48_CODE}, every epic`));
  assert.equal(readKeep(KEEP48_CODE, dirs.env)?.startedAt, new Date(KEEP48_T0 + 5 * KEEP48_MIN).toISOString());

  // In a folder no board is used from, there is nothing to keep.
  const nowhere = keep48Run(dirs.data);
  assert.equal(await runKeepCli([], nowhere.deps), KEEP_EXIT.usage);
  assert.match(nowhere.errors.join(""), /^tandem keep: no board\. Pass --code CODE/);
});

// ── One keeper per board ─────────────────────────────────────────────────────

test("a second keeper on the same board is refused while the first is alive, and not after it stopped", async (t) => {
  const dirs = keep48Dirs(t);
  const board = keep48Api(t, [keep48Ticket(2, "executing", { holder: "worker-busy" })]);

  // The first keeper: one tick, then it sleeps until the test wakes it with a signal.
  const first = keep48Run(dirs.work);
  first.ages.set(keep48Uuid(2), 3);
  let asleep: () => void = () => {};
  const sleeping = new Promise<void>((resolve) => (asleep = resolve));
  first.deps.sleep = (_ms, wake) =>
    new Promise<void>((resolve) => {
      wake.addEventListener("abort", () => resolve(), { once: true });
      asleep();
    });
  const running = runKeepCli(["--code", KEEP48_CODE], first.deps);
  await Promise.race([sleeping, running.then((code) => assert.fail(`the first keeper ended with ${code}: ${first.lines.join(" | ")}${first.errors.join("")}`))]);
  const held = fs.readFileSync(keepPath(KEEP48_CODE, dirs.env) as string, "utf8");
  assert.equal((JSON.parse(held) as KeepFile).pid, process.pid);

  // A second one, as another process: refused before it sends anything, so it leaves no agent on the board.
  const requests = board.calls.length;
  const second = keep48Run(dirs.work);
  second.deps.pid = process.ppid;
  assert.equal(await runKeepCli(["--code", KEEP48_CODE], second.deps), KEEP_EXIT.kept);
  assert.match(second.errors.join(""), new RegExp(`^tandem keep: board ${KEEP48_CODE} already has a live keeper \\(pid ${process.pid}, started 2026-12-02T20:00:00.000Z, last tick 2026-12-02T20:00:00.000Z\\)\\. One keeper per board`));
  assert.equal(board.calls.length, requests);
  assert.deepEqual(second.lines, []);

  // The loop itself refuses too, when it goes to take the board: two keepers that started at the same moment.
  const third = keep48Run(dirs.work);
  const refused = await runKeep(first.gateway, {}, { ...third.deps, pid: process.ppid });
  assert.equal(refused.exit, KEEP_EXIT.kept);
  assert.equal(refused.holder?.pid, process.pid);
  assert.match(third.lines.join("\n"), /^not started: board KEEP48AB already has a live keeper \(pid \d+/);
  // And a write by a keeper that lost the board changes nothing.
  assert.equal(writeKeep(KEEP48_CODE, { ...(JSON.parse(held) as KeepFile), pid: process.ppid }, dirs.env).written, false);
  assert.equal(fs.readFileSync(keepPath(KEEP48_CODE, dirs.env) as string, "utf8"), held, "the first keeper's file is untouched");

  // SIGTERM: the first writes `stopped` and exits.
  first.signal("SIGTERM");
  assert.equal(await running, KEEP_EXIT.sigterm);
  assert.equal(readKeep(KEEP48_CODE, dirs.env)?.stopped?.reason, "signal");
  assert.equal(first.lines.at(-1), "stopped: signal (SIGTERM). 0 workers started on 0 tickets, 0 tickets landed, 0 tickets given up. Workers that are running are left running.");

  // Now the board is free: a keeper started with --once makes its one tick and exits 0.
  const next = keep48Run(dirs.work);
  next.ages.set(keep48Uuid(2), 3);
  next.deps.pid = process.ppid;
  assert.equal(await runKeepCli(["--code", KEEP48_CODE, "--once"], next.deps), KEEP_EXIT.ok, next.errors.join(""));
  assert.deepEqual([readKeep(KEEP48_CODE, dirs.env)?.pid, readKeep(KEEP48_CODE, dirs.env)?.stopped?.reason], [process.ppid, "once"]);

  // A file whose keeper was killed (no `stopped`, no such process) is no keeper either.
  fs.writeFileSync(keepPath(KEEP48_CODE, dirs.env) as string, JSON.stringify({ ...(JSON.parse(held) as KeepFile), pid: 999_999 }));
  const after = keep48Run(dirs.work);
  after.ages.set(keep48Uuid(2), 3);
  assert.equal(await runKeepCli(["--code", KEEP48_CODE, "--once"], after.deps), KEEP_EXIT.ok, after.errors.join(""));
  assert.equal(readKeep(KEEP48_CODE, dirs.env)?.pid, process.pid);
});

// ── The time limit ───────────────────────────────────────────────────────────

test("--for stops the run at the limit: the last sleep is cut to it, nothing is started on that tick, and it exits 0 with time_up", async (t) => {
  const dirs = keep48Dirs(t);
  const tickets = [keep48Ticket(2, "executing", { holder: "worker-busy", epicId: KEEP48_EPIC.id })];
  keep48Api(t, tickets);
  const run = keep48Run(dirs.work, [
    () => {},
    () => {},
    // A ticket becomes ready just before the limit.
    () => void tickets.push(keep48Ticket(1, "approved", { epicId: KEEP48_EPIC.id })),
  ]);
  run.ages.set(keep48Uuid(2), 3);

  const exit = await runKeepCli(["--code", KEEP48_CODE, "--for", "1h", "--interval=25m", "--epic", "reel"], run.deps);
  assert.equal(exit, KEEP_EXIT.ok, run.errors.join(""));
  assert.deepEqual(run.slept, [25 * KEEP48_MIN, 25 * KEEP48_MIN, 10 * KEEP48_MIN]);
  assert.equal(run.clock.at, KEEP48_T0 + 60 * KEEP48_MIN);
  assert.deepEqual(readLaunches(KEEP48_CODE, dirs.env), [], "the ready ticket was not started at the limit");

  const keep = readKeep(KEEP48_CODE, dirs.env) as KeepFile;
  assert.deepEqual(Object.keys(keep).sort(), KEEP48_KEYS);
  assert.equal(keep.until, new Date(KEEP48_T0 + 60 * KEEP48_MIN).toISOString());
  assert.deepEqual(keep.scope, { epicId: KEEP48_EPIC.id });
  assert.deepEqual(keep.stopped, { at: new Date(KEEP48_T0 + 60 * KEEP48_MIN).toISOString(), reason: "time_up" });
  assert.deepEqual(run.lines, [
    `keeping board ${KEEP48_CODE}, epic "Cut the reel": a tick every 25m, at most ${DEFAULT_MAX_STARTS} starts per ticket, until 2026-12-02T21:00:00.000Z. State: ${keepPath(KEEP48_CODE, dirs.env)}`,
    "stopped: time_up. 0 workers started on 0 tickets, 0 tickets landed, 0 tickets given up. Workers that are running are left running.",
  ]);

  // An epic that is not on the board is said before anything is kept.
  const lost = keep48Run(dirs.work);
  assert.equal(await runKeepCli(["--code", KEEP48_CODE, "--epic", "no such epic"], lost.deps), KEEP_EXIT.noEpic);
  assert.match(lost.errors.join(""), /^tandem keep: no epic on board KEEP48AB is named "no such epic"\. The epics here:\n {2}\S+ {2}Cut the reel\n$/);
  assert.equal(readKeep(KEEP48_CODE, dirs.env)?.stopped?.reason, "time_up", "keep.json is the earlier run's still");
});

// ── A failed tick, a refused start, a signal ─────────────────────────────────

test("a failed tick and a refused start are one line each and count no start, and a signal writes stopped and leaves the running worker running", async (t) => {
  const dirs = keep48Dirs(t);
  // TDM-1's worker stays alive. TDM-3 names a harness that does not exist, so agent_launch refuses it on every tick.
  const board = keep48Api(t, [keep48Ticket(1, "approved", { harness: "slow" }), keep48Ticket(3, "approved", { harness: "nosuch" })]);
  board.failReads = true;
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;

  const run = keep48Run(dirs.work, [
    // After tick 1, which could not read the board: the keeper is still there and counted nothing.
    () => {
      assert.equal(run.lines.length, 2);
      assert.match(run.lines[1], /^tick failed: .*\/api\/canvas\/actions\?type=task&assignee=agent.*503/);
      assert.deepEqual([state().starts, state().lastTickAt, state().stopped], [{}, new Date(KEEP48_T0).toISOString(), undefined]);
      board.failReads = false;
    },
    // After tick 2: one worker started, one start refused.
    () => assert.deepEqual(state().starts, { [keep48Uuid(1)]: 1 }),
    // After tick 3: the worker is alive and has not claimed, and the refusal is the same one. Then the owner stops the keeper.
    () => run.signal("SIGINT"),
  ]);

  const exit = await runKeepCli(["--code", KEEP48_CODE], run.deps);
  assert.equal(exit, KEEP_EXIT.sigint, run.lines.join("\n") + run.errors.join(""));

  const [worker] = keep48Rows(dirs.env, 1);
  assert.equal(readLaunches(KEEP48_CODE, dirs.env).length, 1, "nothing was started for the refused ticket, and the live worker was not started twice");
  assert.equal(worker.alive, true, "the keeper stopped and its worker runs on");
  assert.deepEqual(run.lines.slice(2), [
    `started ${worker.name} (slow) for TDM-1: TDM-1 is ready and there is room. This is start 1 of 3. Log: ${launchLogPath(KEEP48_CODE, worker.name, dirs.env)}`,
    `not started: TDM-3, unknown_harness. No harness is named "nosuch": the name is from TDM-3's Agent: line ("Agent: nosuch"), not from this call. The harnesses here: claude, codex, fake, slow.`,
    "stopped: signal (SIGINT). 1 worker started on 1 ticket, 0 tickets landed, 0 tickets given up. Workers that are running are left running.",
  ]);
  assert.deepEqual(state().starts, { [keep48Uuid(1)]: 1 }, "a refusal is not a start, and neither is a failed tick");
  assert.deepEqual(state().stopped, { at: new Date(KEEP48_T0 + 3 * DEFAULT_KEEP_INTERVAL_MS).toISOString(), reason: "signal" });
  // The tick after the failed one connected again as the agent it already was: one registration, two tokens.
  assert.equal(board.registered.length, 1);
  assert.equal(board.calls.filter((c) => c.path === "/api/mcp/auth").length, 2);
  assert.equal(board.calls.some((c) => c.method !== "GET" && c.path !== "/api/mcp/auth" && c.path !== "/api/canvas/agents"), false);
});

// ── The flags ────────────────────────────────────────────────────────────────

test("the flags: defaults, durations, usage errors, and `tdm keep` is the subcommand", async () => {
  assert.deepEqual(parseKeepArgs([]), { help: false, intervalMs: 30_000, maxStarts: 3, once: false, continue: false });
  assert.deepEqual(parseKeepArgs(["--code", "abcd1234", "--epic=Cut the reel", "--for", "8h", "--max-starts=5", "--interval", "2m", "--once", "--continue"]), {
    help: false,
    code: "ABCD1234",
    epic: "Cut the reel",
    forMs: 8 * 3_600_000,
    maxStarts: 5,
    intervalMs: 120_000,
    once: true,
    continue: true,
  });
  assert.deepEqual(["8h", "90m", "1h30m", "45", "500ms", "1.5h"].map(parseDuration), [28_800_000, 5_400_000, 5_400_000, 45_000, 500, 5_400_000]);
  assert.deepEqual(["", "0", "0s", "soon", "8 hours", "-5m", "h"].map(parseDuration), Array(7).fill(undefined));
  for (const bad of [["--for", "soon"], ["--for"], ["--max-starts", "0"], ["--max-starts", "2.5"], ["--interval", "200ms"], ["--code"], ["--epic", "--once"], ["--harness", "codex"], ["TDM-5"]]) {
    assert.throws(() => parseKeepArgs(bad), KeepUsageError, bad.join(" "));
  }
  const errors: string[] = [];
  assert.equal(await runKeepCli(["--max-starts", "none"], { err: (text) => void errors.push(text) }), KEEP_EXIT.usage);
  assert.match(errors.join(""), /^tandem keep: --max-starts takes a whole number of 1 or more, not "none"\nUsage: tdmcli keep /);
  const printed: string[] = [];
  assert.equal(await runKeepCli(["--help"], { out: (line) => void printed.push(line) }), KEEP_EXIT.ok);
  assert.match(printed.join("\n"), /^Usage: tdmcli keep \[--code CODE\] \[--epic EPIC\] \[--for DURATION\] \[--max-starts N\] \[--interval DURATION\] \[--once\] \[--continue\]\n/);

  assert.ok(SUBCOMMANDS.has("keep"));
  assert.deepEqual(tdmArgs(["keep", "--once"]), ["keep", "--once"]);
});

// ── TDM-49: a start that could not be made counts ────────────────────────────

test("TDM-49: a start whose command could not be started counts as a start, so a ticket whose agent CLI is missing is given up on, and another refusal still counts nothing", async (t) => {
  const dirs = keep48Dirs(t);
  // A harness whose command is not on this machine, as when a ticket's `Agent:` line names a CLI nobody installed.
  const file = harnessesPath(dirs.env);
  const owner = JSON.parse(fs.readFileSync(file, "utf8")) as { harnesses: Record<string, unknown> };
  owner.harnesses.missing = { command: path.join(dirs.data, "no-such-agent-cli"), args: ["{prompt}"] };
  fs.writeFileSync(file, JSON.stringify(owner));

  // TDM-3 names a harness that does not exist: agent_launch refuses it before any start, on every tick.
  const tickets = [keep48Ticket(1, "approved", { harness: "missing" }), keep48Ticket(3, "approved", { harness: "nosuch" })];
  keep48Api(t, tickets);
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;

  const run = keep48Run(dirs.work, [
    // After tick 1: the command could not be started, and that is one start.
    () => assert.deepEqual([state().starts, state().gaveUp], [{ [keep48Uuid(1)]: 1 }, []]),
    // After tick 2: tried again, and that was the last start it had.
    () => assert.deepEqual([state().starts, state().gaveUp], [{ [keep48Uuid(1)]: 2 }, []]),
    // After tick 3: given up on, and not tried again. Then the other ticket leaves the queue.
    () => {
      assert.equal(keep48Rows(dirs.env, 1).length, 2, "no third try");
      assert.deepEqual(state().gaveUp.map((g) => [g.ticketId, g.starts]), [["TDM-1", 2]]);
      tickets[1].state = "done";
    },
  ]);

  const exit = await runKeepCli(["--code", KEEP48_CODE, "--max-starts", "2"], run.deps);
  assert.equal(exit, KEEP_EXIT.gaveUp, run.lines.join("\n") + run.errors.join(""));

  const rows = keep48Rows(dirs.env, 1);
  assert.deepEqual(rows.map((l) => [l.alive, l.pid]), [[false, null], [false, null]], "each try is a row with no process");
  assert.deepEqual(readLaunches(KEEP48_CODE, dirs.env).length, 2, "nothing was started or recorded for the refused ticket");
  assert.deepEqual(state().starts, { [keep48Uuid(1)]: 2 }, "spawn_failed counts, unknown_harness does not");
  assert.deepEqual(state().gaveUp, [{ taskId: keep48Uuid(1), ticketId: "TDM-1", starts: 2, log: launchLogPath(KEEP48_CODE, rows[0].name, dirs.env) }]);
  assert.match(fs.readFileSync(state().gaveUp[0].log as string, "utf8"), /no-such-agent-cli could not be started/, "the log the owner is sent to says why");

  const failed = /^not started: TDM-1, spawn_failed\. .*no-such-agent-cli could not be started: .*ENOENT.* Counted as start (\d) of 2\.$/;
  assert.deepEqual(run.lines.slice(1).map((line) => failed.exec(line)?.[1] ?? line.split(/[:.]/)[0]), [
    "1",
    "not started", // TDM-3, said once and not on every tick
    "2",
    "gave up",
    "stopped",
  ]);
  assert.match(run.lines[2], /^not started: TDM-3, unknown_harness\./);
  // No worker was ever started for it, and the sentence is the one a dead worker's ticket gets.
  assert.ok(run.lines[4].startsWith(`gave up: TDM-1 needs its owner: its 2 starts did not finish it and the limit is 2, so it is left as it is. The last one was ${rows[0].name}.`), run.lines[4]);
  assert.equal(run.lines[5], "stopped: drained. 0 workers started on 0 tickets, 0 tickets landed, 1 ticket given up (needs the owner). Workers that are running are left running.");
});

// ── TDM-49: --continue ───────────────────────────────────────────────────────

test("TDM-49: --continue goes on from the counts of the run it replaces when that run had the same scope and ended less than a day ago, and without the flag the counts start at zero", async (t) => {
  const dirs = keep48Dirs(t);
  // TDM-2 is somebody's, inside its lease: it is never started. TDM-1 is ready.
  const tickets = [keep48Ticket(1, "approved"), keep48Ticket(2, "executing", { holder: "worker-busy" })];
  keep48Api(t, tickets);
  const [one, five] = [keep48Uuid(1), keep48Uuid(5)];
  const HOUR = 60 * KEEP48_MIN;
  const at = (ms: number) => new Date(KEEP48_T0 + ms).toISOString();

  /** The keep.json of an earlier run, whose keeper is gone: it used TDM-1's three starts and gave up on TDM-5. */
  const earlier = (over: Partial<KeepFile> = {}): KeepFile => ({
    pid: 999_999,
    startedAt: at(-3 * HOUR),
    scope: {},
    starts: { [one]: 3, [five]: 1 },
    gaveUp: [{ taskId: five, ticketId: "TDM-5", starts: 1 }],
    lastTickAt: at(-HOUR),
    stopped: { at: at(-HOUR), reason: "signal" },
    ...over,
  });
  const file = keepPath(KEEP48_CODE, dirs.env) as string;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  /** One tick of a new keeper over `before`, and the keep.json it left. */
  const tick = async (before: KeepFile, ...flags: string[]) => {
    fs.writeFileSync(file, JSON.stringify(before));
    const run = keep48Run(dirs.work);
    run.ages.set(keep48Uuid(2), 3);
    const exit = await runKeepCli(["--code", KEEP48_CODE, "--once", ...flags], run.deps);
    const keep = readKeep(KEEP48_CODE, dirs.env) as KeepFile;
    // TDM-135: a run whose keep.json has a ticket given up on, carried ones included, exits 4.
    assert.equal(exit, keep.gaveUp.length ? KEEP_EXIT.gaveUp : KEEP_EXIT.ok, run.lines.join("\n") + run.errors.join(""));
    assert.equal(keep.pid, process.pid, "the new keeper's file replaced the earlier one");
    return { keep, lines: run.lines };
  };

  // Carried: TDM-1 has no start left, so the new keeper gives it up and starts nothing. Starting a keeper again resets no limit.
  const carried = await tick(earlier(), "--continue");
  assert.deepEqual(readLaunches(KEEP48_CODE, dirs.env), [], "TDM-1 was not started a fourth time");
  assert.deepEqual(carried.keep.starts, { [one]: 3, [five]: 1 });
  assert.deepEqual(carried.keep.gaveUp, [
    { taskId: five, ticketId: "TDM-5", starts: 1 },
    { taskId: one, ticketId: "TDM-1", starts: 3 },
  ]);
  assert.equal(carried.lines[1], `continuing the run that ended ${at(-HOUR)}: 4 starts on 2 tickets and 1 ticket given up on are counted on.`);
  assert.match(carried.lines[2], /^gave up: TDM-1 needs its owner: its 3 starts did not finish it and the limit is 3/);
  assert.equal(carried.lines.at(-1), "stopped: once. 0 workers started on 0 tickets, 0 tickets landed, 2 tickets given up (need the owner). Workers that are running are left running.");

  // A keeper that was killed wrote no `stopped`: its last tick is when it ended.
  const { stopped: _stopped, ...killed } = earlier({ lastTickAt: at(-23 * HOUR) });
  assert.deepEqual((await tick(killed, "--continue")).keep.starts, { [one]: 3, [five]: 1 });
  assert.deepEqual(readLaunches(KEEP48_CODE, dirs.env), []);

  // The same epic both times is the same scope.
  const epic = await tick(earlier({ scope: { epicId: KEEP48_EPIC.id } }), "--continue", "--epic", "reel");
  assert.deepEqual([epic.keep.scope, epic.keep.starts, epic.keep.gaveUp.length], [{ epicId: KEEP48_EPIC.id }, { [one]: 3, [five]: 1 }, 1]);

  // Not carried: a day old, another scope either way, and no flag. Nothing is ready for these, so only the counts are looked at.
  tickets[0].state = "done";
  const fresh = (run: { keep: KeepFile; lines: string[] }, why: string) => {
    assert.deepEqual([run.keep.starts, run.keep.gaveUp], [{}, []], why);
    assert.equal(run.lines.some((line) => line.startsWith("continuing")), false, why);
  };
  fresh(await tick(earlier({ stopped: { at: at(-24 * HOUR), reason: "drained" } }), "--continue"), "it stopped a day ago");
  fresh(await tick({ ...killed, lastTickAt: at(-25 * HOUR) }, "--continue"), "it was killed more than a day ago");
  fresh(await tick(earlier({ scope: { epicId: KEEP48_EPIC.id } }), "--continue"), "it kept one epic, and this run keeps the board");
  fresh(await tick(earlier(), "--continue", "--epic", "reel"), "it kept the board, and this run keeps one epic");
  fresh(await tick(earlier()), "no --continue");

  // And without the flag the limit is new: the owner's own run starts TDM-1 again.
  tickets[0].state = "approved";
  const owner = await tick(earlier());
  assert.deepEqual(owner.keep.starts, { [one]: 1 });
  assert.equal(keep48Rows(dirs.env, 1).length, 1);
  await keep48Ended(dirs.env);

  // The rule by itself: the scope, and the day.
  const now = KEEP48_T0;
  assert.equal(carriedFrom(undefined, undefined, now), undefined);
  assert.ok(carriedFrom(earlier({ stopped: { at: new Date(now - KEEP_CONTINUE_MS + 1).toISOString(), reason: "time_up" } }), undefined, now));
  assert.equal(carriedFrom(earlier({ stopped: { at: new Date(now - KEEP_CONTINUE_MS).toISOString(), reason: "time_up" } }), undefined, now), undefined);
  assert.equal(carriedFrom(earlier({ stopped: { at: "some time ago", reason: "time_up" } }), undefined, now), undefined, "a time that cannot be read is not gone on from");
  assert.equal(carriedFrom(earlier(), "another-epic", now), undefined);
});

// ── TDM-57: the wait past the lease ──────────────────────────────────────────

test("TDM-57: no restart at the lease plus 29 seconds, and one at the lease plus 60, by the facade's own count of a claim's age", async (t) => {
  const dirs = keep48Dirs(t);
  const tickets = [keep48Ticket(1, "approved")];
  keep48Api(t, tickets);
  const one = tickets[0];
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;
  /** The claim's last heartbeat was this long before now, on the clock the facade counts with. */
  const quietFor = (ms: number) => void (one.claimedAt = new Date(Date.now() - ms).toISOString());

  let lease = 0;
  const run = keep48Run(
    dirs.work,
    [
      // After tick 1 started the first worker: it claimed and died, and the claim is 29 seconds past the lease.
      async () => {
        await keep48Ended(dirs.env);
        one.state = "executing";
        one.claimedBy = "worker-a";
        quietFor(lease * KEEP48_MIN + 29_000);
        // board_status and agent_launch call that claim stale already. That is not changed.
        assert.deepEqual(run.deps.board?.launch.claimLease(one), { leaseMinutes: lease, ageMinutes: lease, stale: true });
      },
      // After tick 2: nothing was started. Now the claim is 60 seconds past the lease.
      () => {
        assert.equal(keep48Rows(dirs.env, 1).length, 1, "no restart at the lease plus 29 seconds");
        assert.deepEqual(state().starts, { [one.id]: 1 });
        quietFor(lease * KEEP48_MIN + 60_000);
      },
      // After tick 3: started again. This worker takes the claim over and completes the ticket.
      async () => {
        assert.equal(keep48Rows(dirs.env, 1).length, 2, "a restart at the lease plus 60 seconds");
        assert.deepEqual(state().starts, { [one.id]: 2 });
        await keep48Ended(dirs.env);
        one.state = "done";
      },
    ],
    { realLease: true }
  );
  lease = (run.deps.board as KeepReads).launch.claimLease(one).leaseMinutes;
  assert.ok(lease >= 1);

  assert.equal(await runKeepCli(["--code", KEEP48_CODE], run.deps), KEEP_EXIT.ok, run.lines.join("\n") + run.errors.join(""));
  assert.deepEqual(state().starts, { [one.id]: 2 }, "a restart that took the claim over stays counted");
  // TDM-135: the first worker's end is a line; the second finished the ticket, which is done with no landing in its result.
  assert.deepEqual(run.lines.map((line) => line.split(" ")[0]), ["keeping", "started", "ended:", "started", "stopped:", "done"], "one line per start, and no start was taken off");
  assert.equal(run.lines.at(-1), "done with no landing recorded: TDM-1");
});

// ── TDM-57: a refused takeover is not a start ────────────────────────────────

test("TDM-57: a restart that ended with the claim as it was is not counted, three in a row do not get the ticket given up on, and each waits one more lease; a restart that took the claim stays counted", async (t) => {
  const dirs = keep48Dirs(t);
  const tickets = [keep48Ticket(1, "approved")];
  keep48Api(t, tickets);
  const one = tickets[0];
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;
  const rows = () => keep48Rows(dirs.env, 1).length;
  let claims = 0;
  /** A worker takes the claim (as the server stamps it: a new holder, a new time) and dies. */
  const workerClaimedAndDied = async (holder: string) => {
    await keep48Ended(dirs.env);
    one.state = "executing";
    one.claimedBy = holder;
    one.claimedAt = new Date(KEEP48_T0 + ++claims * 1000).toISOString();
    run.ages.set(one.id, 1);
  };
  /** The server refused the worker's task_claim (its lease is longer than the gateway's 15 minutes): the worker stopped and the ticket is as it was. */
  const workerWasRefused = () => keep48Ended(dirs.env);
  /** What the tick after a refused restart leaves: the start taken off again, nothing given up, nothing started. */
  const notCounted = (workers: number) => {
    assert.deepEqual([state().starts, state().gaveUp, rows()], [{ [one.id]: 1 }, [], workers]);
  };

  // Two starts per ticket, so one refused takeover that counted would be the last start it had.
  const run = keep48Run(dirs.work, [
    () => workerClaimedAndDied("worker-a"), // after tick 1 started the first worker
    () => void run.ages.set(one.id, 16), // after tick 2: inside the lease
    async () => {
      // After tick 3 started it again: counted for now, as every start is.
      assert.deepEqual([state().starts, rows()], [{ [one.id]: 2 }, 2]);
      await workerWasRefused();
    },
    () => {
      // After tick 4: that start was taken off, and the same tick started nothing: the keeper waits one more lease.
      notCounted(2);
      run.ages.set(one.id, 30);
    },
    () => {
      // After tick 5: 14 minutes on, still waiting.
      notCounted(2);
      run.ages.set(one.id, 31);
    },
    () => workerWasRefused(), // after tick 6 started it again, a lease after the refused start
    () => {
      notCounted(3); // after tick 7
      run.ages.set(one.id, 46);
    },
    () => workerWasRefused(), // after tick 8 started it again
    () => {
      notCounted(4); // after tick 9: three refused in a row under one claim, and the ticket is not given up
      run.ages.set(one.id, 61);
    },
    // After tick 10 started it again. This time the server lets the claim be taken, and that worker dies too.
    () => workerClaimedAndDied("worker-b"),
    () => {
      // After tick 11: the claim is another one, so that start stays counted.
      assert.deepEqual([state().starts, state().gaveUp, rows()], [{ [one.id]: 2 }, [], 5]);
      run.ages.set(one.id, 16);
    },
  ]);

  const exit = await runKeepCli(["--code", KEEP48_CODE, "--max-starts", "2"], run.deps);
  assert.equal(exit, KEEP_EXIT.gaveUp, run.lines.join("\n") + run.errors.join(""));

  // Tick 12 gave it up: two counted starts, the first worker and the one that took the claim over.
  const names = keep48Rows(dirs.env, 1).map((l) => l.name).reverse();
  assert.equal(names.length, 5, "no start after it was given up");
  assert.deepEqual(state().starts, { [one.id]: 2 });
  assert.deepEqual(state().gaveUp, [{ taskId: one.id, ticketId: "TDM-1", starts: 2, log: launchLogPath(KEEP48_CODE, names[4], dirs.env) }]);
  assert.deepEqual(Object.keys(state()).sort(), KEEP48_KEYS.filter((k) => k !== "until"), "keep.json has no new key");

  const firstClaim = new Date(KEEP48_T0 + 1000).toISOString();
  const refused = (name: string) =>
    `start not counted: TDM-1's worker ${name} ended and the claim is as it was before that start (held by "worker-a", last heartbeat ${firstClaim}), so it was not taken over. ` +
    "TDM-1 is back at 1 of 2 starts. The keeper starts it again when the claim is 15 minutes older.";
  const again = (name: string, before: string) =>
    `started ${name} (fake) for TDM-1: TDM-1 was left executing: its launched process ${before} exited and its claim by "worker-a" is past the lease. This is start 2 of 2. Log: ${launchLogPath(KEEP48_CODE, name, dirs.env)}`;
  // TDM-135: each end is a line, and the refused ones are no quick end: five quick workers, and the ticket is given up on its starts.
  const ended = (name: string) => `ended: TDM-1's worker ${name} exited with code 0 after T, and TDM-1 is still executing. Last log line: started`;
  assert.deepEqual(keep135Timeless(run.lines.slice(1)), [
    `started ${names[0]} (fake) for TDM-1: TDM-1 is ready and there is room. This is start 1 of 2. Log: ${launchLogPath(KEEP48_CODE, names[0], dirs.env)}`,
    ended(names[0]),
    again(names[1], names[0]),
    ended(names[1]),
    refused(names[1]),
    again(names[2], names[1]),
    ended(names[2]),
    refused(names[2]),
    again(names[3], names[2]),
    ended(names[3]),
    refused(names[3]),
    again(names[4], names[3]),
    ended(names[4]),
    `gave up: TDM-1 needs its owner: its 2 starts did not finish it and the limit is 2, so it is left as it is. The last one was ${names[4]}. Its log: ${launchLogPath(KEEP48_CODE, names[4], dirs.env)}`,
    "stopped: drained. 5 workers started on 1 ticket, 0 tickets landed, 1 ticket given up (needs the owner). Workers that are running are left running.",
  ]);
});

// ── TDM-135: why a worker ended, two quick ends, what landed ────────────────

/** A harness like an agent CLI that is not signed in: one line on stderr, an empty line, exit 1, well inside a second. */
function keep135NoLogin(env: Record<string, string | undefined>): void {
  const file = harnessesPath(env);
  const owner = JSON.parse(fs.readFileSync(file, "utf8")) as { harnesses: Record<string, unknown> };
  owner.harnesses.nologin = { command: process.execPath, args: [KEEP48_FAKE, "{prompt}", "--err", "Not logged in · Please run /login", "--print", "", "--exit", "1"] };
  fs.writeFileSync(file, JSON.stringify(owner));
}

/** The launch row `name` reads as a process that ran `ms` before it ended: a worker that did some work. */
function keep135RanFor(env: Record<string, string | undefined>, name: string, ms: number): void {
  const file = launchStatePath(KEEP48_CODE, env) as string;
  const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { launches: Array<{ name: string; startedAt: string; endedAt?: string }> };
  for (const row of doc.launches) if (row.name === name) row.startedAt = new Date(Date.parse(row.endedAt as string) - ms).toISOString();
  fs.writeFileSync(file, JSON.stringify(doc));
}

test("TDM-135: an ended worker is one line with its exit code and its log's last line; two quick ends in a row give the ticket up with starts left, a slower end starts the row again, and the run exits 4", async (t) => {
  const dirs = keep48Dirs(t);
  keep135NoLogin(dirs.env);
  const tickets = [keep48Ticket(1, "approved", { harness: "nologin" })];
  keep48Api(t, tickets);
  const one = tickets[0];
  const state = () => readKeep(KEEP48_CODE, dirs.env) as KeepFile;
  const names = () => keep48Rows(dirs.env, 1).map((l) => l.name).reverse();

  const run = keep48Run(dirs.work, [
    // After tick 1 started the first worker: it ended at once, and here it reads as one that ran 20 seconds.
    async () => {
      await keep48Ended(dirs.env);
      keep135RanFor(dirs.env, names()[0], 20_000);
    },
    // After tick 2 started the second: it ends at once, the first quick end in a row.
    () => keep48Ended(dirs.env),
    // After tick 3 started the third: it ends at once too, and the tick that sees it gives the ticket up.
    async () => {
      await keep48Ended(dirs.env);
      assert.deepEqual(state().gaveUp, []);
    },
  ]);

  const exit = await runKeepCli(["--code", KEEP48_CODE, "--max-starts", "5"], run.deps);
  assert.equal(exit, KEEP_EXIT.gaveUp, run.lines.join("\n") + run.errors.join(""));
  assert.deepEqual([KEEP_EXIT.gaveUp, Object.values(KEEP_EXIT).filter((code) => code === KEEP_EXIT.gaveUp).length], [4, 1], "a code of its own, and not 3, which means refused");

  const [a, b, c] = names();
  assert.equal(names().length, 3, "not started a fourth time, with two of five starts left");
  const log = (name: string) => launchLogPath(KEEP48_CODE, name, dirs.env);
  const ended = (name: string) => `ended: TDM-1's worker ${name} exited with code 1 after T, and TDM-1 is ready. Last log line: Not logged in · Please run /login`;
  assert.deepEqual(keep135Timeless(run.lines.slice(1)), [
    `started ${a} (nologin) for TDM-1: TDM-1 is ready and there is room. This is start 1 of 5. Log: ${log(a)}`,
    ended(a),
    `started ${b} (nologin) for TDM-1: TDM-1 is ready again after 1 start: no worker holds it. The last one was ${a}. This is start 2 of 5. Log: ${log(b)}`,
    ended(b),
    `started ${c} (nologin) for TDM-1: TDM-1 is ready again after 2 starts: no worker holds it. The last one was ${b}. This is start 3 of 5. Log: ${log(c)}`,
    ended(c),
    `gave up: TDM-1 needs its owner: its last 2 workers each ended within 10 seconds of starting, so it is not started again and is left as it is. An agent CLI that is not signed in ends that fast. The last one was ${c}. Its log: ${log(c)}`,
    "stopped: drained. 3 workers started on 1 ticket, 0 tickets landed, 1 ticket given up (needs the owner). Workers that are running are left running.",
  ]);
  assert.match(run.lines[2], / after 20s, /, "the first worker ran 20 seconds: no quick end, so the row began again");
  assert.match(run.lines[4], / after \d\.\ds, /);
  assert.deepEqual(state().gaveUp, [{ taskId: one.id, ticketId: "TDM-1", starts: 3, log: log(c) }]);

  // board_status: the keeper drained with a ticket given up on, and `_kept` says so rather than "nothing was ready".
  const block = keptForBoard({ code: KEEP48_CODE, launchOn: true, env: dirs.env, tasks: [{ id: one.id, state: "approved" }], epicTitle: () => undefined });
  assert.equal(block?.kept.stopped?.reason, "drained");
  assert.equal(
    block?._kept,
    "The keeper for this board stopped because it gave up on tickets and nothing else was ready or in flight, and it starts nothing now: a new one is started with agent_launch `keep`, or by the owner with `tdm keep`; it gave up on TDM-1, which needs the owner."
  );
});

test("TDM-135: the last non-empty line of a log, cut to 200 characters", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-keep-135-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, text);
    return p;
  };
  assert.equal(LOG_LINE_CHARS, 200);
  assert.equal(lastLogLine(file("long.log", `first\n${"x".repeat(300)}\n\n   \n`)), "x".repeat(200));
  assert.equal(lastLogLine(file("tabs.log", "a\n\tError:\tnot signed in\r\n")), "Error: not signed in");
  assert.equal(lastLogLine(file("empty.log", "\n \n")), undefined);
  assert.equal(lastLogLine(path.join(dir, "missing.log")), undefined);
  assert.equal(lastLogLine(undefined), undefined);
});

test("TDM-135: the last lines count the tickets landed and given up, and name each branch the landed ones are on; with none given up the run exits 0", async (t) => {
  const dirs = keep48Dirs(t);
  const tickets = [1, 2, 3, 4].map((n) => keep48Ticket(n, "approved"));
  keep48Api(t, tickets);
  const landed = (sha: string, branch: string) => `Did the work.\n\nLanded ${sha} on ${branch} (1 file(s), +3 -1, check \`true\` passed).`;
  const run = keep48Run(dirs.work, [
    // After tick 1 started all four: their workers finished them. Three landed on two branches, and one is done with no landing in its result.
    async () => {
      await keep48Ended(dirs.env);
      Object.assign(tickets[0], { state: "done", result: landed("0123abcd01", "tandem/cut-the-reel") });
      Object.assign(tickets[1], { state: "done", result: landed("4567abcd45", "tandem/sound-pass") });
      Object.assign(tickets[2], { state: "done", result: landed("89abcdef89", "tandem/cut-the-reel") });
      Object.assign(tickets[3], { state: "done", result: "Did the work." });
    },
  ]);

  const exit = await runKeepCli(["--code", KEEP48_CODE], run.deps);
  assert.equal(exit, KEEP_EXIT.ok, run.lines.join("\n") + run.errors.join(""));
  assert.deepEqual(run.lines.slice(-4), [
    "stopped: drained. 4 workers started on 4 tickets, 3 tickets landed, 1 ticket done with no landing recorded, 0 tickets given up. Workers that are running are left running.",
    "landed on tandem/cut-the-reel: TDM-1, TDM-3",
    "landed on tandem/sound-pass: TDM-2",
    "done with no landing recorded: TDM-4",
  ]);
  assert.equal(run.lines.some((line) => line.startsWith("ended:")), false, "a worker that finished its ticket gets no ended line");
});
