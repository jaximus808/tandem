/**
 * Launched processes in board_status (launch/status.ts and its wiring in
 * facade.ts), and the one rule it shares with the pane's Fleet.
 *
 * No network: fetch is a fake API that serves one board. No process is started
 * or signalled: every test writes a state.json by hand into a temp
 * TANDEM_DATA_DIR. A row that is "alive" carries this test process's own pid,
 * and an ended row is written as `exited`, so no pid is probed for it.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { launchLogPath, launchStatePath, launchesDir, readLaunches, type Launch, type LaunchRow } from "../src/launch/spawn.js";
import { LAUNCH_PROBLEM_SHOWN_MS, LAUNCH_SHOWN_MS, launchedForBoard, launchStandings, type BoardLaunchIo, type LaunchBoard, type LaunchedRow } from "../src/launch/status.js";
import { FLEET_ACTIVE_MS, fleetOf, launchViews, renderFleet } from "../src/pane/fleet.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";
import { painter } from "../src/pane/theme.js";
import { handleTool } from "../src/tools.js";

const CODE_TDM15 = "LNCH15AB";
/** Long and odd on purpose, so finding it in a board_status answer means the session leaked. */
const TOKEN_TDM15 = "jwt-TDM15-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const PLANNER_TDM15 = "0b0b0b0b-1111-4222-8333-555555555555";
const EPIC_TDM15 = "00000900-aaaa-4bbb-8ccc-eeeeeeeeeeee";
const CWD_TDM15 = "/Users/owner/work/secret-folder-tdm15";

const uuidTdm15 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;
const agoTdm15 = (min: number, from = Date.now()) => new Date(from - min * 60_000).toISOString();

type TaskTdm15 = {
  id: string;
  kind: string;
  type: string;
  state: string;
  ticketId: string;
  proposedBy: string;
  createdAt: string;
  claimedBy?: string;
  claimedAt?: string;
  payload: { title: string; assignee: string; epicId?: string; claim?: { holder: string; at: string; generation: number }; progress?: Array<{ at: string; agent: string; note: string }> };
};

/**
 * One ticket. `holder` claimed it (`heartbeat` minutes ago, 1 unless said: the
 * lease stamp board_status reads), `worked` left a progress note on it without
 * holding it now (with a `holder` too: the note is `worked`'s, the claim is `holder`'s).
 */
function taskTdm15(n: number, state: string, o: { holder?: string; heartbeat?: number; worked?: string; epic?: boolean } = {}): TaskTdm15 {
  const noted = o.worked ?? o.holder;
  return {
    id: uuidTdm15(n),
    kind: "action",
    type: "task",
    state,
    ticketId: `TDM-${n}`,
    proposedBy: "agent:planner",
    createdAt: "2026-12-02T00:00:00Z",
    ...(o.holder ? { claimedBy: o.holder, claimedAt: agoTdm15(o.heartbeat ?? 1) } : {}),
    payload: {
      title: `Ticket number ${n}`,
      assignee: "agent",
      ...(o.epic ? { epicId: EPIC_TDM15 } : {}),
      ...(o.holder ? { claim: { holder: o.holder, at: agoTdm15(o.heartbeat ?? 1), generation: 1 } } : {}),
      ...(noted ? { progress: [{ at: agoTdm15(o.heartbeat ?? 1), agent: noted, note: `step for ${n}` }] } : {}),
    },
  };
}

type AgentTdm15 = { id: string; name: string; role: string; parentAgentId?: string; registeredAt: string };

/** An agent registered under the planner, `min` minutes ago. */
const workerTdm15 = (id: string, name: string, min: number, role = "executor"): AgentTdm15 => ({ id, name, role, parentAgentId: PLANNER_TDM15, registeredAt: agoTdm15(min) });

type BoardTdm15 = { tasks?: TaskTdm15[]; agents?: AgentTdm15[]; noRoster?: boolean };
type CallTdm15 = { method: string; path: string };

const jsonTdm15 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner, the board's tasks, one epic and the roster. board_status must only read. */
async function withApiTdm15<T>(board: BoardTdm15, run: (calls: CallTdm15[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: CallTdm15[] = [];
  const tasks = board.tasks ?? [];
  const planner: AgentTdm15 = { id: PLANNER_TDM15, name: "main-orchestrator", role: "planner", registeredAt: agoTdm15(120) };
  const epic = { id: EPIC_TDM15, kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "A batch" } };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return jsonTdm15({ token: TOKEN_TDM15, canvasId: "canvas-tdm15", canvasName: "Status board", canvasCode: CODE_TDM15 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm15({ agentId: PLANNER_TDM15, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`board_status must only read the board, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/agents") return board.noRoster ? jsonTdm15({ error: "not_found" }, 404) : jsonTdm15({ agents: [planner, ...(board.agents ?? [])] });
    if (url.pathname === "/api/canvas/state") return jsonTdm15({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: {} } });
    if (url.pathname === "/api/canvas/epics") {
      const mine = tasks.filter((t) => t.payload.epicId === EPIC_TDM15);
      const byState: Record<string, number> = {};
      for (const t of mine) byState[t.state] = (byState[t.state] ?? 0) + 1;
      return jsonTdm15({ epics: [{ id: EPIC_TDM15, title: "A batch", state: "approved", tasks: { total: mine.length, byState }, done: [], drained: false }] });
    }
    if (url.pathname === "/api/canvas/actions") return jsonTdm15({ actions: url.searchParams.get("type") === "epic" ? [epic] : tasks });
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

/** A temp data dir, set in this process's environment for one test and put back after it. */
function dataTdm15(t: TestContext): { data: string; env: Record<string, string | undefined> } {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-status-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-status-work-")));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  t.after(async () => {
    await settleBoardNotes(); // the connect's note of this folder, before its dir goes
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [data, work]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { data, env: { TANDEM_DATA_DIR: data } };
}

/** Set environment values for the rest of one test. */
function setEnvTdm15(t: TestContext, values: Record<string, string>) {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const forTdm15 = (n: number): LaunchRow["for"] => ({ kind: "task", taskId: uuidTdm15(n), ticketId: `TDM-${n}` });

/**
 * One row of state.json. Running under the planner with this test process's
 * own pid unless said otherwise: that pid is alive, and nothing is signalled.
 * The folder, pids and parent id are odd on purpose, to be looked for in the answer.
 */
function rowTdm15(o: Partial<LaunchRow> & { name: string; for: LaunchRow["for"]; harness: string }): LaunchRow {
  return { pid: process.pid, parentAgentId: PLANNER_TDM15, depth: 2, cwd: CWD_TDM15, launcherPid: process.pid, startedAt: agoTdm15(7), status: "running", exitCode: null, ...o };
}

/** An ended row: started 20 minutes ago, ended 10 minutes ago with exit 0 unless said otherwise. Its pid is never probed. */
const endedTdm15 = (n: number, harness: string, o: Partial<LaunchRow> = {}): LaunchRow =>
  rowTdm15({ name: `tdm-${n}-${harness}-e${String(n).padStart(3, "0")}`, for: forTdm15(n), harness, pid: 999_999, status: "exited", exitCode: 0, startedAt: agoTdm15(20), endedAt: agoTdm15(10), ...o });

function writeStateTdm15(env: Record<string, string | undefined>, rows: LaunchRow[]): string {
  const file = launchStatePath(CODE_TDM15, env)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ launches: rows }, null, 2)}\n`);
  return file;
}

type AnswerTdm15 = Record<string, unknown> & { launched?: LaunchedRow[]; _launched?: string; _next?: string };

/** Call board_status the way a model does: through the facade, connected as the main orchestrator, with its session handle. */
async function boardStatusTdm15(board: BoardTdm15): Promise<{ answer: AnswerTdm15; calls: CallTdm15[]; handle: string }> {
  return withApiTdm15(board, async (calls) => {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM15, role: "planner", name: "main-orchestrator" })) as { session: string };
    // A session's first read also lists the epics in flight (`started`, TDM-46), once. These tests are about the reads after it.
    await handleFacadeTool(gw, "board_status", { session: res.session });
    calls.length = 0;
    const answer = (await handleFacadeTool(gw, "board_status", { session: res.session })) as AnswerTdm15;
    return { answer, calls: [...calls], handle: res.session };
  });
}

const rowNamedTdm15 = (answer: AnswerTdm15, name: string): LaunchedRow => {
  const row = answer.launched?.find((r) => r.name === name);
  assert.ok(row, `no launched row named ${name}: ${JSON.stringify(answer.launched)}`);
  return row;
};

/** The board every "nothing launched" test reads: no executing ticket, so the answer has no minute in it that moves. */
const quietTdm15 = (): BoardTdm15 => ({ tasks: [taskTdm15(1, "approved", { epic: true }), taskTdm15(2, "done", { epic: true }), taskTdm15(3, "proposed")] });

/** board_status's answer for that board as it was before launched processes were in it (commit 62aee84), byte for byte. */
const QUIET_ANSWER_TDM15 =
  '{"canvas":{"id":"canvas-tdm15","name":"Status board","code":"LNCH15AB","url":"http://api.test/c/LNCH15AB"},"tasks":{"total":3,"byState":{"approved":1,"done":1,"proposed":1}},"inFlight":[],' +
  '"epics":[{"id":"00000900-aaaa-4bbb-8ccc-eeeeeeeeeeee","title":"A batch","state":"approved","tasks":{"total":2,"byState":{"approved":1,"done":1}}}],"unassignedTasks":1,' +
  "\"_next\":\"Ready work is the 'approved' count — call queue_next to see it. Tasks stuck at 'proposed' are waiting on a human (and tasks under a 'proposed' epic wait on that epic). " +
  "Looking for one specific task by name? task_find. Want one batch's per-ticket history? board_status with `epic:` — it is one argument, not a second tool.\"}";

/** The three reads board_status made before launched processes were in it. */
const QUIET_CALLS_TDM15: CallTdm15[] = [
  { method: "GET", path: "/api/canvas/actions?type=task&assignee=agent" },
  { method: "GET", path: "/api/canvas/epics" },
  { method: "GET", path: "/api/canvas/actions?type=epic" },
];
const ROSTER_CALL_TDM15: CallTdm15 = { method: "GET", path: "/api/canvas/agents" };

/** What a model must never be handed in this block, looked for in the whole answer. */
function assertNothingPrivateTdm15(answer: AnswerTdm15, handle: string) {
  const text = JSON.stringify(answer);
  for (const [what, needle] of [
    ["the session handle", handle],
    ["the token", TOKEN_TDM15],
    ["the working folder", CWD_TDM15],
    ["the launcher's agent id", PLANNER_TDM15],
  ] as const) {
    assert.ok(!text.includes(needle), `${what} is in the answer: ${text}`);
  }
  for (const row of answer.launched ?? []) {
    for (const key of Object.keys(row)) assert.ok(!["pid", "launcherPid", "cwd", "parentAgentId", "env", "command", "args", "session"].includes(key), `a launched row has the key ${key}`);
  }
}

// ── nothing launched ────────────────────────────────────────────────────────

test("a board that never launched: the answer is byte for byte what it was, for one stat, no file read and no roster read", async (t) => {
  const { data, env } = dataTdm15(t);
  const { answer, calls } = await boardStatusTdm15(quietTdm15());
  assert.equal(JSON.stringify(answer), QUIET_ANSWER_TDM15);
  assert.deepEqual(calls, QUIET_CALLS_TDM15, "no request beyond the three board_status always made");
  assert.equal("launched" in answer, false);
  assert.equal("_launched" in answer, false);
  assert.equal(fs.existsSync(path.join(data, "launches")), false, "reading made no folder");
  assert.equal(launchesDir(CODE_TDM15, env) !== undefined && fs.existsSync(launchesDir(CODE_TDM15, env)!), false);

  // The same through the block's own function, with the reads counted: one `exists` (a stat), and nothing else.
  const counts = { exists: 0, read: 0, logPath: 0, roster: 0 };
  const io: BoardLaunchIo = {
    exists: () => (counts.exists++, false),
    read: () => (counts.read++, []),
    logPath: () => (counts.logPath++, undefined),
  };
  const block = await launchedForBoard({
    code: CODE_TDM15,
    tasks: quietTdm15().tasks ?? [],
    staleIds: new Set(),
    leaseMinutes: 15,
    epicTitle: () => undefined,
    roster: async () => (counts.roster++, { agents: [] }),
    launchOn: true,
    io,
  });
  assert.equal(block, undefined);
  assert.deepEqual(counts, { exists: 1, read: 0, logPath: 0, roster: 0 });
});

test("no row worth showing is no key: an empty file, a file that is not launch state, and rows that ended too long ago", async (t) => {
  const { env } = dataTdm15(t);
  const same = async (label: string, roster: boolean) => {
    const { answer, calls } = await boardStatusTdm15(quietTdm15());
    assert.equal(JSON.stringify(answer), QUIET_ANSWER_TDM15, label);
    assert.deepEqual(calls, roster ? [...QUIET_CALLS_TDM15, ROSTER_CALL_TDM15] : QUIET_CALLS_TDM15, `${label}: the requests`);
  };
  writeStateTdm15(env, []);
  await same("no rows", false);
  fs.writeFileSync(launchStatePath(CODE_TDM15, env)!, "{ not json");
  await same("not launch state", false);
  // Ended clean 31 minutes ago: one minute past the window. The roster is read, because a row this young could still have a problem to show.
  writeStateTdm15(env, [endedTdm15(2, "claude", { startedAt: agoTdm15(40), endedAt: agoTdm15(31) })]);
  await same("a clean end 31 minutes ago", true);
  // Left its ticket open, but more than a day ago: not shown, and the roster is not even asked for.
  writeStateTdm15(env, [endedTdm15(1, "claude", { exitCode: 2, startedAt: agoTdm15(26 * 60), endedAt: agoTdm15(25 * 60) })]);
  await same("a problem 25 hours old", false);

  // Inside the windows both are shown: 29 minutes after a clean end, 23 hours after one that left its ticket open.
  writeStateTdm15(env, [endedTdm15(2, "claude", { startedAt: agoTdm15(40), endedAt: agoTdm15(29) }), endedTdm15(1, "claude", { exitCode: 2, startedAt: agoTdm15(24 * 60), endedAt: agoTdm15(23 * 60) })]);
  const { answer } = await boardStatusTdm15(quietTdm15());
  assert.deepEqual(answer.launched?.map((r) => [r.for, r.state, r.endedMinutesAgo, r.note ?? null]), [
    ["TDM-2", "exited", 29, null],
    ["TDM-1", "exited", 23 * 60, "exited without claiming"],
  ]);
  assert.equal(LAUNCH_SHOWN_MS, 30 * 60_000);
  assert.equal(LAUNCH_PROBLEM_SHOWN_MS, 24 * 3_600_000);
});

// ── the rows ────────────────────────────────────────────────────────────────

test("one alive worker: one short row, no note, nothing private, and one roster read", async (t) => {
  const { env } = dataTdm15(t);
  writeStateTdm15(env, [rowTdm15({ name: "tdm-12-codex-3f9a", for: forTdm15(12), harness: "codex", model: "gpt-5-codex" })]);
  const board: BoardTdm15 = { tasks: [taskTdm15(12, "executing", { holder: "worker-twelve" }), taskTdm15(13, "approved")], agents: [workerTdm15("w12", "worker-twelve", 6)] };
  const { answer, calls, handle } = await boardStatusTdm15(board);
  assert.deepEqual(answer.launched, [{ name: "tdm-12-codex-3f9a", for: "TDM-12", harness: "codex", model: "gpt-5-codex", agent: "worker-twelve", state: "running", minutes: 7, ticket: "executing" }]);
  assert.equal("_launched" in answer, false, "nothing needs attention, so nothing is said about it");
  assert.deepEqual(Object.keys(answer), ["canvas", "tasks", "inFlight", "launched", "epics", "unassignedTasks", "_next"]);
  assert.deepEqual(calls, [...QUIET_CALLS_TDM15, ROSTER_CALL_TDM15]);
  assertNothingPrivateTdm15(answer, handle);

  // A process still being started, and one the owner is stopping.
  writeStateTdm15(env, [
    rowTdm15({ name: "tdm-13-claude-9c1e", for: forTdm15(13), harness: "claude", pid: null, status: "starting", startedAt: agoTdm15(0) }),
    rowTdm15({ name: "tdm-12-codex-3f9a", for: forTdm15(12), harness: "codex", status: "stopping", stopRequestedAt: agoTdm15(0) }),
  ]);
  const second = await boardStatusTdm15(board);
  assert.deepEqual(second.answer.launched, [
    { name: "tdm-13-claude-9c1e", for: "TDM-13", harness: "claude", state: "starting", minutes: 0, ticket: "approved" },
    { name: "tdm-12-codex-3f9a", for: "TDM-12", harness: "codex", agent: "worker-twelve", state: "stopping", minutes: 7, ticket: "executing" },
  ]);
  assert.equal("_launched" in second.answer, false);
});

test("ended processes: a clean end with a done ticket says nothing; a ticket left open needs attention and says why", async (t) => {
  const { env } = dataTdm15(t);
  const rows = [
    endedTdm15(21, "claude"),
    endedTdm15(22, "claude", { exitCode: 1 }),
    endedTdm15(23, "codex", { exitCode: 7 }),
    endedTdm15(24, "codex", { exitCode: null, signal: "SIGKILL" }),
    endedTdm15(25, "claude", { exitCode: null }),
    endedTdm15(26, "claude", { pid: null, exitCode: null, startedAt: agoTdm15(3), endedAt: agoTdm15(3), error: "claude could not be started: spawn claude ENOENT" }),
  ];
  writeStateTdm15(env, rows);
  const board: BoardTdm15 = {
    tasks: [
      taskTdm15(21, "done", { holder: "worker-done" }),
      taskTdm15(22, "executing", { holder: "worker-left", heartbeat: 11 }),
      taskTdm15(23, "approved"),
      // Back in the queue (the owner released it: a lease that runs out moves nothing): the progress note still says who worked it.
      taskTdm15(24, "approved", { worked: "worker-back" }),
      // Held by an agent that registered before the process started: no agent is known to be this process.
      taskTdm15(25, "executing", { holder: "worker-early" }),
      taskTdm15(26, "approved"),
    ],
    agents: [workerTdm15("wd", "worker-done", 19), workerTdm15("wl", "worker-left", 19), workerTdm15("wb", "worker-back", 19), workerTdm15("we", "worker-early", 90)],
  };
  const { answer, handle } = await boardStatusTdm15(board);
  const log = (n: number) => launchLogPath(CODE_TDM15, rows[n].name, env);
  assert.deepEqual(rowNamedTdm15(answer, rows[0].name), { name: rows[0].name, for: "TDM-21", harness: "claude", agent: "worker-done", state: "exited", exit: 0, minutes: 10, endedMinutesAgo: 10, ticket: "done" });
  assert.deepEqual(rowNamedTdm15(answer, rows[1].name), {
    name: rows[1].name,
    for: "TDM-22",
    harness: "claude",
    agent: "worker-left",
    state: "exited",
    exit: 1,
    minutes: 10,
    endedMinutesAgo: 10,
    ticket: "executing",
    needsAttention: true,
    note: "exited without completing; its ticket stays executing, and another claim takes it over after about 15m with no heartbeat",
    log: log(1),
  });
  assert.deepEqual(rowNamedTdm15(answer, rows[2].name), {
    name: rows[2].name,
    for: "TDM-23",
    harness: "codex",
    state: "exited",
    exit: 7,
    minutes: 10,
    endedMinutesAgo: 10,
    ticket: "approved",
    needsAttention: true,
    note: "exited without claiming",
    log: log(2),
  });
  const back = rowNamedTdm15(answer, rows[3].name);
  assert.deepEqual([back.agent, back.exit, back.ticket, back.note], ["worker-back", "SIGKILL", "approved", "exited without completing; its ticket is back in the queue"]);
  const unknown = rowNamedTdm15(answer, rows[4].name);
  assert.deepEqual([unknown.agent ?? null, "exit" in unknown, unknown.ticket, unknown.note], [null, false, "executing", "ticket still executing"]);
  assert.deepEqual(rowNamedTdm15(answer, rows[5].name), {
    name: rows[5].name,
    for: "TDM-26",
    harness: "claude",
    state: "exited",
    endedMinutesAgo: 3,
    ticket: "approved",
    needsAttention: true,
    note: "not started: claude could not be started: spawn claude ENOENT",
    log: log(5),
  });
  assert.equal(answer.launched?.length, 6);
  assert.ok(log(1)?.startsWith(launchesDir(CODE_TDM15, env)!), "the log is a path in the board's launches folder");

  // What to do about them, in three sentences: what the orchestrator may do, what it may not, and what becomes of a ticket left executing (TDM-25).
  const said = answer._launched ?? "";
  assert.match(said, /^5 launched process\(es\) need attention/);
  assert.match(said, /read the row's `log` file, tell the human, and launch its ticket again with agent_launch only once the row says `exited`\./);
  assert.match(said, /Do NOT complete or fail a ticket on a process's behalf, and do not claim it unless you will do the work yourself\./);
  assert.ok(
    said.endsWith(
      "A ticket a dead process left `executing` stays `executing` (nothing returns it to the queue): agent_launch on it answers `not_ready` until its claim has had no heartbeat for about 15 minutes, " +
        "then starts a worker whose task_claim takes the claim over, and the owner can release it sooner on the board."
    ),
    said
  );
  assert.ok(!/expires/.test(said), "no claim expires by itself");
  assert.equal(said.split(/(?<=\.)\s+(?=[A-Z])/).length, 3, said);
  assert.ok(Object.keys(answer).includes("_launched") && Object.keys(answer).indexOf("_launched") < Object.keys(answer).indexOf("_next"));
  // board_status only read: the fake API throws on anything but a GET, and no log file was opened or made.
  assert.equal(fs.existsSync(log(1)!), false, "the log is named, not read or created");
  assertNothingPrivateTdm15(answer, handle);
});

test("a newer process for the same ticket answers for it: the older row says how it ended and no more", async (t) => {
  const { env } = dataTdm15(t);
  writeStateTdm15(env, [rowTdm15({ name: "tdm-23-codex-new1", for: forTdm15(23), harness: "codex", startedAt: agoTdm15(1) }), endedTdm15(23, "codex", { exitCode: 7 })]);
  const { answer } = await boardStatusTdm15({ tasks: [taskTdm15(23, "approved")] });
  assert.deepEqual(answer.launched?.map((r) => [r.name, r.state, r.exit ?? null, r.note ?? null]), [
    ["tdm-23-codex-new1", "running", null, null],
    ["tdm-23-codex-e023", "exited", 7, null],
  ]);
  assert.equal("_launched" in answer, false);
});

test("stalled: a running process whose ticket's claim outlived its lease; a heartbeat makes it running again", async (t) => {
  const { env } = dataTdm15(t);
  const file = writeStateTdm15(env, [rowTdm15({ name: "tdm-31-claude-aa31", for: forTdm15(31), harness: "claude", startedAt: agoTdm15(26) })]);
  const before = fs.readFileSync(file, "utf8");
  const agents = [workerTdm15("wq", "worker-quiet", 25), workerTdm15("wo", "worker-other", 90)];

  // No heartbeat for 20 minutes: board_status marks the claim stale, and the process holding it is stalled.
  const quiet = await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 20 })], agents });
  assert.deepEqual(quiet.answer.launched, [
    {
      name: "tdm-31-claude-aa31",
      for: "TDM-31",
      harness: "claude",
      agent: "worker-quiet",
      state: "stalled",
      minutes: 26,
      ticket: "executing",
      needsAttention: true,
      note: "no heartbeat on its ticket's claim for over 15m",
      log: launchLogPath(CODE_TDM15, "tdm-31-claude-aa31", env),
    },
  ]);
  // The same flag and the same number as the in-flight row: there is no second rule for "stale".
  const inFlight = quiet.answer.inFlight as Array<{ ticketId?: string; staleClaim?: boolean; claimAgeMinutes?: number }>;
  assert.deepEqual(inFlight.map((r) => [r.ticketId, r.staleClaim, r.claimAgeMinutes]), [["TDM-31", true, 20]]);
  assert.match(String(quiet.answer._staleClaims), /over 15 minutes/);
  assert.match(quiet.answer._launched ?? "", /^1 launched process\(es\) need attention/);
  // One minute short of the lease it is not stalled, and at the lease it is.
  const at = async (heartbeat: number) => (await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat })], agents })).answer.launched?.[0].state;
  assert.deepEqual([await at(14), await at(15)], ["running", "stalled"]);

  // A heartbeat (task_progress moves the lease stamp): running again, and nothing to say.
  const beat = await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 1 })], agents });
  assert.deepEqual(beat.answer.launched, [{ name: "tdm-31-claude-aa31", for: "TDM-31", harness: "claude", agent: "worker-quiet", state: "running", minutes: 26, ticket: "executing" }]);
  assert.equal("_launched" in beat.answer, false);

  // The quiet claim is another agent's (this process's agent worked the ticket and no longer holds it): not this process's to answer for.
  const others = await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-other", worked: "worker-quiet", heartbeat: 20 })], agents });
  assert.deepEqual(others.answer.launched?.map((r) => [r.agent, r.state, r.note ?? null]), [["worker-quiet", "running", null]]);

  // With no agent known to be the process (a roster that cannot be read), the board's own word stands: the claim on its ticket is stale.
  const noRoster = await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 20 })], noRoster: true });
  assert.deepEqual(noRoster.answer.launched?.map((r) => [r.agent ?? null, r.state]), [[null, "stalled"]]);

  // A process the owner is stopping is `stopping`, whatever its claim's age.
  writeStateTdm15(env, [rowTdm15({ name: "tdm-31-claude-aa31", for: forTdm15(31), harness: "claude", startedAt: agoTdm15(26), status: "stopping", stopRequestedAt: agoTdm15(0) })]);
  const stopping = await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 20 })], agents });
  assert.deepEqual(stopping.answer.launched?.map((r) => [r.state, r.note ?? null]), [["stopping", null]]);

  // `stalled` is worked out on the read. It is never written to state.json.
  writeStateTdm15(env, [rowTdm15({ name: "tdm-31-claude-aa31", for: forTdm15(31), harness: "claude", startedAt: agoTdm15(26) })]);
  await boardStatusTdm15({ tasks: [taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 20 })], agents });
  assert.ok(!fs.readFileSync(file, "utf8").includes("stalled") && !before.includes("stalled"));
});

test("a child orchestrator: its epic by title, how many of the epic's tickets are open, and a note when it ends with some open", async (t) => {
  const { env } = dataTdm15(t);
  const epicRow = (o: Partial<LaunchRow> = {}) => rowTdm15({ name: "epic-a-batch-codex-e001", for: { kind: "epic", epicId: EPIC_TDM15, title: "A batch" }, harness: "codex", depth: 1, startedAt: agoTdm15(9), ...o });
  const board: BoardTdm15 = {
    tasks: [taskTdm15(41, "approved", { epic: true }), taskTdm15(42, "executing", { holder: "kid", epic: true }), taskTdm15(43, "done", { epic: true }), taskTdm15(44, "approved")],
    agents: [workerTdm15("c1", "child-one", 8, "planner"), { id: "k", name: "kid", role: "executor", parentAgentId: "c1", registeredAt: agoTdm15(5) }],
  };
  writeStateTdm15(env, [epicRow()]);
  const alive = await boardStatusTdm15(board);
  assert.deepEqual(alive.answer.launched, [{ name: "epic-a-batch-codex-e001", for: "epic: A batch", harness: "codex", agent: "child-one", state: "running", minutes: 9, openTickets: 2 }]);
  assert.equal("_launched" in alive.answer, false);

  // It ended with two of its epic's tickets open. Nobody closes them for it.
  writeStateTdm15(env, [epicRow({ pid: 999_999, status: "exited", exitCode: 0, endedAt: agoTdm15(2) })]);
  const ended = await boardStatusTdm15(board);
  assert.deepEqual(ended.answer.launched, [
    {
      name: "epic-a-batch-codex-e001",
      for: "epic: A batch",
      harness: "codex",
      agent: "child-one",
      state: "exited",
      exit: 0,
      minutes: 7,
      endedMinutesAgo: 2,
      openTickets: 2,
      needsAttention: true,
      note: "exited with 2 tickets open",
      log: launchLogPath(CODE_TDM15, "epic-a-batch-codex-e001", env),
    },
  ]);
  assert.match(ended.answer._launched ?? "", /Do NOT complete or fail a ticket on a process's behalf/);

  // A launch that recorded no title is named by the board's epic. With every ticket of the epic finished, a clean end says nothing.
  writeStateTdm15(env, [epicRow({ for: { kind: "epic", epicId: EPIC_TDM15 }, pid: 999_999, status: "exited", exitCode: 0, endedAt: agoTdm15(2) })]);
  const drained = await boardStatusTdm15({ tasks: [taskTdm15(43, "done", { epic: true })], agents: board.agents });
  assert.deepEqual(drained.answer.launched?.map((r) => [r.for, r.openTickets, r.note ?? null]), [["epic: A batch", 0, null]]);
});

test("TANDEM_LAUNCH=0: launching is off, and the processes already on the board are still reported", async (t) => {
  const { env } = dataTdm15(t);
  setEnvTdm15(t, { TANDEM_LAUNCH: "0" });
  writeStateTdm15(env, [rowTdm15({ name: "tdm-12-codex-3f9a", for: forTdm15(12), harness: "codex" }), endedTdm15(23, "codex", { exitCode: 7 })]);
  const { answer } = await boardStatusTdm15({ tasks: [taskTdm15(12, "executing", { holder: "worker-twelve" }), taskTdm15(23, "approved")], agents: [workerTdm15("w12", "worker-twelve", 6)] });
  // Turning launching off does not end a running process, so hiding the row would hide a live process from its orchestrator.
  assert.deepEqual(answer.launched?.map((r) => [r.for, r.state, r.note ?? null]), [
    ["TDM-12", "running", null],
    ["TDM-23", "exited", "exited without claiming"],
  ]);
  // The advice does not name a tool this gateway refuses.
  assert.ok(!(answer._launched ?? "").includes("agent_launch"), answer._launched);
  assert.match(answer._launched ?? "", /dispatch its ticket again only once the row says `exited`/);
  assert.match(answer._launched ?? "", /another agent's task_claim takes the claim over once its claim has had no heartbeat for about 15 minutes, and the owner can release it sooner on the board\.$/);
});

// ── one rule, two readers ───────────────────────────────────────────────────

/** A pane state built from the same task rows, roster and launches as a board_status answer, the way the pane's board read builds one. */
function paneStateTdm15(board: BoardTdm15, answer: AnswerTdm15, launches: Launch[]): PaneState {
  const tasks = board.tasks ?? [];
  const inFlight = answer.inFlight as Array<{ id: string; ticketId?: string; title?: string; claimedBy?: string; claimAgeMinutes?: number; staleClaim?: boolean }>;
  const working = inFlight.map((r) => ({ taskId: r.id, ...(r.ticketId ? { ticketId: r.ticketId } : {}), title: r.title ?? "", holder: r.claimedBy ?? "agent", ...(r.claimAgeMinutes !== undefined ? { minutesHeld: r.claimAgeMinutes } : {}), stalled: r.staleClaim === true }));
  const epics = [{ id: EPIC_TDM15, title: "A batch", state: "approved", counts: {}, drained: false }];
  const planner = { id: PLANNER_TDM15, name: "main-orchestrator", role: "planner", registeredAt: agoTdm15(120) };
  return {
    canvas: { name: "Status board", code: CODE_TDM15, url: "" },
    code: CODE_TDM15,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: new Date().toISOString(),
    fleet: fleetOf({ agents: [planner, ...(board.agents ?? [])] }, tasks, []),
    launches,
  };
}

test("the pane's Fleet and board_status say the same about every row: one rule (launch/status.ts), two readers", async (t) => {
  const { env } = dataTdm15(t);
  // One clock for every row, and no two rows with the same start. The rows are read newest
  // start first, and the five ended workers used to take "20 minutes ago" each from its own
  // Date.now(): when the clock ticked between two of them, the later row was a millisecond
  // newer and the order below was not the order read. They now start a second apart.
  const from = Date.now();
  const startedAt = (min: number, sec = 0) => new Date(from - min * 60_000 - sec * 1000).toISOString();
  const rows = [
    rowTdm15({ name: "tdm-31-claude-aa31", for: forTdm15(31), harness: "claude", startedAt: startedAt(26) }),
    rowTdm15({ name: "tdm-12-codex-3f9a", for: forTdm15(12), harness: "codex", startedAt: startedAt(7) }),
    endedTdm15(21, "claude", { startedAt: startedAt(20, 0) }),
    endedTdm15(22, "claude", { exitCode: 1, startedAt: startedAt(20, 1) }),
    endedTdm15(23, "codex", { exitCode: 7, startedAt: startedAt(20, 2) }),
    endedTdm15(24, "codex", { exitCode: null, signal: "SIGKILL", startedAt: startedAt(20, 3) }),
    endedTdm15(25, "claude", { exitCode: null, startedAt: startedAt(20, 4) }),
    endedTdm15(26, "claude", { pid: null, exitCode: null, startedAt: startedAt(3), endedAt: agoTdm15(3, from), error: "claude could not be started: spawn claude ENOENT" }),
    rowTdm15({ name: "epic-a-batch-codex-e001", for: { kind: "epic", epicId: EPIC_TDM15, title: "A batch" }, harness: "codex", depth: 1, pid: 999_999, status: "exited", exitCode: 0, startedAt: startedAt(50), endedAt: agoTdm15(45, from) }),
  ];
  writeStateTdm15(env, rows);
  const board: BoardTdm15 = {
    tasks: [
      taskTdm15(31, "executing", { holder: "worker-quiet", heartbeat: 20 }),
      taskTdm15(12, "executing", { holder: "worker-twelve" }),
      taskTdm15(21, "done", { holder: "worker-done" }),
      taskTdm15(22, "executing", { holder: "worker-left", heartbeat: 11 }),
      taskTdm15(23, "approved"),
      taskTdm15(24, "approved", { worked: "worker-back" }),
      taskTdm15(25, "executing", { holder: "worker-early" }),
      taskTdm15(26, "approved"),
      taskTdm15(41, "approved", { epic: true }),
    ],
    agents: [
      workerTdm15("wq", "worker-quiet", 25),
      workerTdm15("w12", "worker-twelve", 6),
      workerTdm15("wd", "worker-done", 19),
      workerTdm15("wl", "worker-left", 19),
      workerTdm15("wb", "worker-back", 19),
      workerTdm15("we", "worker-early", 90),
    ],
  };
  const { answer } = await boardStatusTdm15(board);
  const launched = answer.launched ?? [];
  // The pane reads the same rows through the same reader the block used.
  const state = paneStateTdm15(board, answer, readLaunches(CODE_TDM15, env));
  const views = launchViews(state);
  assert.deepEqual(views.map((v) => v.launch.name), launched.map((r) => r.name), "the same rows, in the same order");
  assert.equal(views.length, rows.length);
  for (const v of views) {
    const row = rowNamedTdm15(answer, v.launch.name);
    assert.equal(v.stalled === true, row.state === "stalled", `${row.name}: stalled`);
    assert.equal(!!v.problem || v.stalled === true, row.needsAttention === true, `${row.name}: needs attention`);
    if (v.problem) assert.ok(row.note?.includes(v.problem), `${row.name}: the note ${JSON.stringify(row.note)} says the pane's ${JSON.stringify(v.problem)}`);
    if (v.card) assert.equal(row.agent, v.card, `${row.name}: the agent`);
  }
  assert.deepEqual(
    views.map((v) => [v.ref, v.stalled ?? null, v.problem ?? null]),
    // Newest start first, as `readLaunches` gives them.
    [
      ["TDM-26", null, "claude could not be started: spawn claude ENOENT"],
      ["TDM-12", null, null],
      ["TDM-21", null, null],
      ["TDM-22", null, "exited without completing"],
      ["TDM-23", null, "exited without claiming"],
      ["TDM-24", null, "exited without completing"],
      ["TDM-25", null, "ticket still executing"],
      ["TDM-31", true, null],
      ['epic "A batch"', null, "exited with 1 ticket open"],
    ]
  );
  // The pane draws the stalled process on its agent's card, and says so in the border.
  const text = renderFleet(state, { width: 126, now: Date.now(), paint: painter(false), fill: true }).lines.join("\n");
  assert.match(text, /╰─ claude · alive 26m · stalled ─+╯/);
  assert.match(text, /╰─ codex · alive 7m ─+╯/);

  // The windows are one pair of numbers: the Fleet's active window is the clean-end window.
  assert.equal(LAUNCH_SHOWN_MS, FLEET_ACTIVE_MS);

  // And the rule itself, with no board behind it: nothing matched is nothing guessed.
  const bare: LaunchBoard = { agents: [], tickets: [], holds: () => false, worked: () => false };
  const standings = launchStandings(readLaunches(CODE_TDM15, env), bare, Date.now());
  assert.ok(standings.every((s) => s.agent === undefined && s.stalled === undefined));
  assert.deepEqual(standings.filter((s) => s.problem).map((s) => s.problem?.kind), ["not_started"]);
  assert.deepEqual(launchStandings([], bare, Date.now()), []);
});
