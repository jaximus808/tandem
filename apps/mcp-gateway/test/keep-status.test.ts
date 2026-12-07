/**
 * TDM-50: the board's keeper in board_status (keep/status.ts and its wiring in
 * facade.ts).
 *
 *   - no keep.json: the answer is byte for byte what it was
 *   - a live keeper, for the board and for one epic
 *   - a keeper that drained, and every other reason it can stop for
 *   - a dead keeper: its pid is gone and its file records no stop
 *   - a ticket it gave up on, with its log path
 *
 * No network: fetch is a fake API that serves one board, and it throws on
 * every write. No keeper is run: every test writes a keep.json by hand into a
 * temp TANDEM_DATA_DIR, or hands `keptForBoard` the file as an object. A live
 * keeper's file carries this test process's own pid. A dead one's carries the
 * pid of a child that has already exited. No test waits for time: the tests of
 * `keptForBoard` pass the clock and the pid probe in.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { keepPath, type KeepFile } from "../src/keep/state.js";
import { KEPT_SHOWN_MS, keepLogPath, keptForBoard, type BoardKeepIo, type Kept, type KeptInput } from "../src/keep/status.js";
import { launchesDir } from "../src/launch/spawn.js";
import { handleTool } from "../src/tools.js";

const CODE_TDM50 = "KEPT50AB";
/** Long and odd on purpose, so finding it in a board_status answer means the session leaked. */
const TOKEN_TDM50 = "jwt-TDM50-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const PLANNER_TDM50 = "0c0c0c0c-1111-4222-8333-666666666666";
const EPIC_TDM50 = "00000900-aaaa-4bbb-8ccc-eeeeeeeeeeee";
/** A pid no test process has, to be looked for in the answer. */
const PID_TDM50 = 7_654_321;
const T0_TDM50 = Date.parse("2026-12-02T20:00:00.000Z");
const MIN_TDM50 = 60_000;

const uuidTdm50 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;
const agoTdm50 = (min: number, from = Date.now()) => new Date(from - min * MIN_TDM50).toISOString();

type TaskTdm50 = { id: string; kind: string; type: string; state: string; ticketId: string; proposedBy: string; createdAt: string; payload: { title: string; assignee: string; epicId?: string } };

const taskTdm50 = (n: number, state: string, epic = false): TaskTdm50 => ({
  id: uuidTdm50(n),
  kind: "action",
  type: "task",
  state,
  ticketId: `TDM-${n}`,
  proposedBy: "agent:planner",
  createdAt: "2026-12-02T00:00:00Z",
  payload: { title: `Ticket number ${n}`, assignee: "agent", ...(epic ? { epicId: EPIC_TDM50 } : {}) },
});

/** The board every test reads: no executing ticket, so the answer has no minute in it that moves. */
const tasksTdm50 = (): TaskTdm50[] => [taskTdm50(1, "approved", true), taskTdm50(2, "done", true), taskTdm50(3, "proposed")];

type CallTdm50 = { method: string; path: string };

const jsonTdm50 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner, the board's tasks and one epic. board_status must only read. */
async function withApiTdm50<T>(tasks: TaskTdm50[], run: (calls: CallTdm50[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: CallTdm50[] = [];
  const epic = { id: EPIC_TDM50, kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "A batch" } };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return jsonTdm50({ token: TOKEN_TDM50, canvasId: "canvas-tdm50", canvasName: "Kept board", canvasCode: CODE_TDM50 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm50({ agentId: PLANNER_TDM50, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`board_status must only read the board, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") return jsonTdm50({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: {} } });
    if (url.pathname === "/api/canvas/epics") {
      const mine = tasks.filter((t) => t.payload.epicId === EPIC_TDM50);
      const byState: Record<string, number> = {};
      for (const t of mine) byState[t.state] = (byState[t.state] ?? 0) + 1;
      return jsonTdm50({ epics: [{ id: EPIC_TDM50, title: "A batch", state: "approved", tasks: { total: mine.length, byState }, done: [], drained: false }] });
    }
    if (url.pathname === "/api/canvas/actions") return jsonTdm50({ actions: url.searchParams.get("type") === "epic" ? [epic] : tasks });
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

/** A temp data dir, set in this process's environment for one test and put back after it. */
function dataTdm50(t: TestContext): { data: string; env: Record<string, string | undefined> } {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-keep-status-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-keep-status-work-")));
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

/** keep.json for a keeper of the whole board that started 30 minutes before `from` and ticked at `from`. Alive unless `stopped` or `pid` says otherwise. */
function keepTdm50(o: Partial<KeepFile> = {}, from = Date.now()): KeepFile {
  return { pid: process.pid, startedAt: agoTdm50(30, from), scope: {}, starts: {}, gaveUp: [], lastTickAt: agoTdm50(0, from), ...o };
}

function writeKeepTdm50(env: Record<string, string | undefined>, keep: KeepFile | string): string {
  const file = keepPath(CODE_TDM50, env)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof keep === "string" ? keep : `${JSON.stringify(keep, null, 2)}\n`, { mode: 0o600 });
  return file;
}

type AnswerTdm50 = Record<string, unknown> & { kept?: Kept; _kept?: string };

/** Call board_status the way a model does: through the facade, connected as the main orchestrator, with its session handle. */
async function boardStatusTdm50(tasks: TaskTdm50[] = tasksTdm50()): Promise<{ answer: AnswerTdm50; calls: CallTdm50[]; handle: string }> {
  return withApiTdm50(tasks, async (calls) => {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM50, role: "planner", name: "main-orchestrator" })) as { session: string };
    // A session's first read also lists the epics in flight (`started`, TDM-46), once. These tests are about the reads after it.
    await handleFacadeTool(gw, "board_status", { session: res.session });
    calls.length = 0;
    const answer = (await handleFacadeTool(gw, "board_status", { session: res.session })) as AnswerTdm50;
    return { answer, calls: [...calls], handle: res.session };
  });
}

/** board_status's answer for that board as it was before the keeper was in it (commit 6030450), byte for byte. */
const QUIET_ANSWER_TDM50 =
  '{"canvas":{"id":"canvas-tdm50","name":"Kept board","code":"KEPT50AB","url":"http://api.test/c/KEPT50AB"},"tasks":{"total":3,"byState":{"approved":1,"done":1,"proposed":1}},"inFlight":[],' +
  '"epics":[{"id":"00000900-aaaa-4bbb-8ccc-eeeeeeeeeeee","title":"A batch","state":"approved","tasks":{"total":2,"byState":{"approved":1,"done":1}}}],"unassignedTasks":1,' +
  "\"_next\":\"Ready work is the 'approved' count — call queue_next to see it. Tasks stuck at 'proposed' are waiting on a human (and tasks under a 'proposed' epic wait on that epic). " +
  "Looking for one specific task by name? task_find. Want one batch's per-ticket history? board_status with `epic:` — it is one argument, not a second tool.\"}";

/** The three reads board_status makes. The keeper adds none. */
const QUIET_CALLS_TDM50: CallTdm50[] = [
  { method: "GET", path: "/api/canvas/actions?type=task&assignee=agent" },
  { method: "GET", path: "/api/canvas/epics" },
  { method: "GET", path: "/api/canvas/actions?type=epic" },
];

/** The answer with the keeper's two keys taken out, as JSON: what the same read gives with no keep.json. */
function withoutKeptTdm50(answer: AnswerTdm50): string {
  const { kept: _kept, _kept: _sentence, ...rest } = answer;
  return JSON.stringify(rest);
}

/** What a model must never be handed in this block, looked for in the whole answer. */
function assertNothingPrivateTdm50(answer: AnswerTdm50, handle: string, pid: number) {
  const text = JSON.stringify(answer);
  for (const [what, needle] of [
    ["the session handle", handle],
    ["the token", TOKEN_TDM50],
    ["the keeper's pid", String(pid)],
  ] as const) {
    assert.ok(!text.includes(needle), `${what} is in the answer: ${text}`);
  }
  const allowed = new Set(["alive", "since", "scope", "until", "lastTickMinutesAgo", "gaveUp", "stopped"]);
  for (const key of Object.keys(answer.kept ?? {})) assert.ok(allowed.has(key), `the kept block has the key ${key}`);
  for (const row of answer.kept?.gaveUp ?? []) {
    for (const key of Object.keys(row)) assert.ok(["ticketId", "taskId", "starts", "log"].includes(key), `a gaveUp row has the key ${key}`);
  }
}

/** `keptForBoard` on a file given as an object, at T0, with the reads counted. The pid is alive unless `alive` says otherwise. */
function blockTdm50(keep: KeepFile | undefined, o: Partial<KeptInput> & { alive?: boolean; at?: number } = {}) {
  const counts = { read: 0, alive: 0, logPath: 0 };
  const io: BoardKeepIo = {
    read: () => (counts.read++, keep),
    alive: () => (counts.alive++, o.alive ?? true),
    logPath: () => (counts.logPath++, `/data/launches/${CODE_TDM50}/keep.log`),
  };
  const { alive: _alive, at, ...input } = o;
  const block = keptForBoard({
    code: CODE_TDM50,
    tasks: tasksTdm50(),
    epicTitle: (id) => (id === EPIC_TDM50 ? "A batch" : undefined),
    launchOn: true,
    io,
    now: at ?? T0_TDM50,
    ...input,
  });
  return { block, counts };
}

const ALIVE_BOARD_TDM50 =
  "A keeper is alive for this board: it starts a worker for every ready ticket there and starts a ticket again when its worker dies, so dispatch nothing there by hand.";

// ── no keep.json ─────────────────────────────────────────────────────────────

test("no keep.json: the answer is byte for byte what it was, for one file read that finds nothing", async (t) => {
  const { data, env } = dataTdm50(t);
  const { answer, calls } = await boardStatusTdm50();
  assert.equal(JSON.stringify(answer), QUIET_ANSWER_TDM50);
  assert.deepEqual(calls, QUIET_CALLS_TDM50);
  assert.equal("kept" in answer, false);
  assert.equal("_kept" in answer, false);
  assert.equal(fs.existsSync(path.join(data, "launches")), false, "reading made no folder");

  // The same through the block's own function, with the reads counted: one read, no pid probed, no log path asked for.
  const { block, counts } = blockTdm50(undefined);
  assert.equal(block, undefined);
  assert.deepEqual(counts, { read: 1, alive: 0, logPath: 0 });

  // With the code path: the same board with a keeper has two more keys, and is the same answer without them.
  writeKeepTdm50(env, keepTdm50());
  const kept = (await boardStatusTdm50()).answer;
  assert.equal("kept" in kept && "_kept" in kept, true);
  assert.equal(withoutKeptTdm50(kept), QUIET_ANSWER_TDM50);
  assert.equal(withoutKeptTdm50(kept), JSON.stringify(answer));
});

test("a keep.json that is not a keeper's file is no key", async (t) => {
  const { env } = dataTdm50(t);
  for (const text of ["", "not json", "[]", JSON.stringify({ pid: 1, startedAt: "x" }), JSON.stringify(keepTdm50({ lastTickAt: "yesterday" }))]) {
    writeKeepTdm50(env, text);
    const { answer } = await boardStatusTdm50();
    assert.equal(JSON.stringify(answer), QUIET_ANSWER_TDM50, `for the file ${JSON.stringify(text)}`);
  }
});

// ── a live keeper ────────────────────────────────────────────────────────────

test("a live keeper for the board: alive, since, scope, its last tick, and one sentence that says to dispatch nothing by hand", async (t) => {
  const { data, env } = dataTdm50(t);
  const keep = keepTdm50({ startedAt: agoTdm50(42), lastTickAt: agoTdm50(3), starts: { [uuidTdm50(1)]: 1 } });
  writeKeepTdm50(env, keep);
  const { answer, calls, handle } = await boardStatusTdm50();

  assert.deepEqual(answer.kept, { alive: true, since: keep.startedAt, scope: "board", lastTickMinutesAgo: 3, gaveUp: [] });
  assert.equal(answer._kept, ALIVE_BOARD_TDM50);
  assert.deepEqual(calls, QUIET_CALLS_TDM50, "the keeper costs no request");
  // Where the keys are: the block before the epics, the sentence among the notes, and nothing else moved.
  const keys = Object.keys(answer);
  assert.equal(keys[keys.indexOf("kept") + 1], "epics");
  assert.equal(keys[keys.indexOf("_kept") + 1], "_next");
  assert.equal(withoutKeptTdm50(answer), QUIET_ANSWER_TDM50);
  assertNothingPrivateTdm50(answer, handle, process.pid);
  // board_status only read: keep.json is as it was written and no log was made.
  assert.equal(fs.readFileSync(keepPath(CODE_TDM50, env)!, "utf8"), `${JSON.stringify(keep, null, 2)}\n`);
  assert.deepEqual(fs.readdirSync(path.join(data, "launches", CODE_TDM50)), ["keep.json"]);
});

test("a live keeper for one epic: the scope names the epic by the board's title, and `until` is its time limit", () => {
  const until = agoTdm50(-120, T0_TDM50);
  const keep = keepTdm50({ pid: PID_TDM50, scope: { epicId: EPIC_TDM50 }, until }, T0_TDM50);
  const { block, counts } = blockTdm50(keep);
  assert.deepEqual(block?.kept, { alive: true, since: keep.startedAt, scope: { epicId: EPIC_TDM50, title: "A batch" }, until, lastTickMinutesAgo: 0, gaveUp: [] });
  assert.equal(
    block?._kept,
    'A keeper is alive for epic "A batch": it starts a worker for every ready ticket there and starts a ticket again when its worker dies, so dispatch nothing there by hand.'
  );
  assert.deepEqual(counts, { read: 1, alive: 1, logPath: 1 });
  assert.ok(!JSON.stringify(block).includes(String(PID_TDM50)), "the pid is not in the block");

  // An epic the board no longer has: the id alone, and the sentence points at it.
  const gone = blockTdm50(keep, { epicTitle: () => undefined }).block;
  assert.deepEqual(gone?.kept.scope, { epicId: EPIC_TDM50 });
  assert.equal(
    gone?._kept,
    "A keeper is alive for one epic (`scope.epicId`): it starts a worker for every ready ticket there and starts a ticket again when its worker dies, so dispatch nothing there by hand."
  );
});

test("a keeper whose last tick is old is still alive while its process is there: the minutes say it, and there is no other state", () => {
  const keep = keepTdm50({ lastTickAt: agoTdm50(47.9, T0_TDM50) }, T0_TDM50);
  const { block } = blockTdm50(keep);
  assert.equal(block?.kept.alive, true);
  assert.equal(block?.kept.lastTickMinutesAgo, 47, "whole minutes, rounded down");
  assert.equal("stopped" in (block?.kept ?? {}), false);
  assert.equal(block?._kept, ALIVE_BOARD_TDM50);
  // And it is shown however long it has run.
  const old = blockTdm50(keepTdm50({ startedAt: agoTdm50(72 * 60, T0_TDM50) }, T0_TDM50)).block;
  assert.equal(old?.kept.alive, true);
});

// ── a keeper that stopped ────────────────────────────────────────────────────

test("a keeper that drained: not alive, with when and why it stopped and how a new one is started", async (t) => {
  const { env } = dataTdm50(t);
  const stopped = { at: agoTdm50(5), reason: "drained" as const };
  // A pid that would read as alive: a file with `stopped` is not probed.
  const keep = keepTdm50({ startedAt: agoTdm50(90), lastTickAt: agoTdm50(5), stopped });
  writeKeepTdm50(env, keep);
  const { answer, handle } = await boardStatusTdm50();

  assert.deepEqual(answer.kept, { alive: false, since: keep.startedAt, scope: "board", lastTickMinutesAgo: 5, gaveUp: [], stopped });
  assert.equal(
    answer._kept,
    "The keeper for this board stopped because nothing was ready and nothing was in flight, and it starts nothing now: a new one is started with agent_launch `keep`, or by the owner with `tdm keep`."
  );
  assert.equal(withoutKeptTdm50(answer), QUIET_ANSWER_TDM50);
  assertNothingPrivateTdm50(answer, handle, process.pid);

  const { counts } = blockTdm50(keep);
  assert.deepEqual(counts, { read: 1, alive: 0, logPath: 1 }, "a file with `stopped` has no pid probed");
});

test("every reason a keeper stops for has its own words, and a gateway that cannot launch names only the owner's command", () => {
  const at = agoTdm50(5, T0_TDM50);
  const sentence = (reason: "drained" | "time_up" | "signal" | "once", launchOn = true) => {
    const { block } = blockTdm50(keepTdm50({ stopped: { at, reason } }, T0_TDM50), { launchOn });
    assert.deepEqual(block?.kept.stopped, { at, reason });
    return block?._kept;
  };
  const tail = ", and it starts nothing now: a new one is started with agent_launch `keep`, or by the owner with `tdm keep`.";
  assert.equal(sentence("time_up"), `The keeper for this board stopped because its time limit was reached${tail}`);
  assert.equal(sentence("signal"), `The keeper for this board stopped because the owner or a signal stopped it${tail}`);
  assert.equal(sentence("once"), `The keeper for this board stopped because it was started for one tick${tail}`);
  assert.equal(
    sentence("drained", false),
    "The keeper for this board stopped because nothing was ready and nothing was in flight, and it starts nothing now: a new one is started by the owner with `tdm keep`."
  );
});

test("a keeper that stopped over 24 hours ago with nothing given up is not shown", async (t) => {
  const { env } = dataTdm50(t);
  const stoppedAt = (ms: number) => keepTdm50({ stopped: { at: new Date(T0_TDM50 - ms).toISOString(), reason: "drained" } }, T0_TDM50 - ms);
  assert.equal(blockTdm50(stoppedAt(KEPT_SHOWN_MS)).block?.kept.alive, false, "shown at 24 hours");
  assert.equal(blockTdm50(stoppedAt(KEPT_SHOWN_MS + 1)).block, undefined, "and not past them");

  // Through board_status: no key, and the answer is what it is with no file.
  writeKeepTdm50(env, keepTdm50({ startedAt: agoTdm50(30 * 60), lastTickAt: agoTdm50(25 * 60), stopped: { at: agoTdm50(25 * 60), reason: "time_up" } }));
  const { answer } = await boardStatusTdm50();
  assert.equal(JSON.stringify(answer), QUIET_ANSWER_TDM50);
});

// ── a dead keeper ────────────────────────────────────────────────────────────

test("a dead keeper: its pid is gone and its file records no stop, so it is reported as died, with where its log is", async (t) => {
  const { data, env } = dataTdm50(t);
  // The pid of a process that has ended.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(gone > 1);
  const keep = keepTdm50({ pid: gone, startedAt: agoTdm50(60), lastTickAt: agoTdm50(12) });
  writeKeepTdm50(env, keep);
  const { answer, handle } = await boardStatusTdm50();

  const log = path.join(data, "launches", CODE_TDM50, "keep.log");
  assert.equal(log, keepLogPath(CODE_TDM50, env));
  assert.deepEqual(answer.kept, { alive: false, since: keep.startedAt, scope: "board", lastTickMinutesAgo: 12, gaveUp: [], stopped: { reason: "died" } });
  assert.equal(
    answer._kept,
    `The keeper for this board ended without saying why (its process is gone and keep.json records no stop), and it starts nothing now: its log is ${log}.`
  );
  assert.equal(withoutKeptTdm50(answer), QUIET_ANSWER_TDM50);
  assertNothingPrivateTdm50(answer, handle, gone);
  assert.equal(fs.existsSync(log), false, "the log is named, not made or read");

  // The same with the probe passed in, and its stop is dated by its last tick: 24 hours after it, nothing is shown.
  const died = blockTdm50(keepTdm50({ pid: PID_TDM50, lastTickAt: agoTdm50(12, T0_TDM50) }, T0_TDM50), { alive: false });
  assert.deepEqual(died.block?.kept.stopped, { reason: "died" });
  assert.deepEqual(died.counts, { read: 1, alive: 1, logPath: 1 });
  assert.ok(!JSON.stringify(died.block).includes(String(PID_TDM50)));
  const old = keepTdm50({ pid: PID_TDM50 }, T0_TDM50 - KEPT_SHOWN_MS - 1);
  assert.equal(blockTdm50(old, { alive: false }).block, undefined);
  assert.equal(blockTdm50(old, { alive: true }).block?.kept.alive, true, "the same file with its process there is a live keeper");
});

// ── the tickets it gave up on ────────────────────────────────────────────────

test("a ticket the keeper gave up on carries its starts and its log path, and the sentence says it needs the owner", async (t) => {
  const { env } = dataTdm50(t);
  const log = path.join(launchesDir(CODE_TDM50, env)!, "tdm-1-fake-a1b2c3.log");
  const keep = keepTdm50({ starts: { [uuidTdm50(1)]: 3 }, gaveUp: [{ taskId: uuidTdm50(1), ticketId: "TDM-1", starts: 3, log }] });
  writeKeepTdm50(env, keep);
  const { answer, handle } = await boardStatusTdm50();

  assert.deepEqual(answer.kept?.gaveUp, [{ ticketId: "TDM-1", starts: 3, log }]);
  assert.equal(answer.kept?.alive, true);
  assert.equal(answer._kept, `${ALIVE_BOARD_TDM50.slice(0, -1)}; it gave up on TDM-1, which needs the owner.`);
  assertNothingPrivateTdm50(answer, handle, process.pid);
  assert.equal(fs.existsSync(log), false, "the log is named, not made or read");
});

test("gaveUp rows: a task with no ticket id is named by its task id, a row with no log has none, and the sentence names four and counts the rest", () => {
  const gaveUp = [1, 4, 5, 6, 7, 8].map((n) => ({ taskId: uuidTdm50(n), ticketId: `TDM-${n}`, starts: 3, log: `/data/launches/${CODE_TDM50}/tdm-${n}-fake.log` }));
  const bare = { taskId: uuidTdm50(9), starts: 2 };
  const stopped = { at: agoTdm50(5, T0_TDM50), reason: "drained" as const };

  const two = blockTdm50(keepTdm50({ gaveUp: [gaveUp[0], bare], stopped }, T0_TDM50)).block;
  assert.deepEqual(two?.kept.gaveUp, [{ ticketId: "TDM-1", starts: 3, log: gaveUp[0].log }, { taskId: uuidTdm50(9), starts: 2 }]);
  assert.equal(
    two?._kept,
    // TDM-135: drained with tickets given up on does not say "nothing was ready".
    "The keeper for this board stopped because it gave up on tickets and nothing else was ready or in flight, and it starts nothing now: a new one is started with agent_launch `keep`, or by the owner with `tdm keep`; " +
      "it gave up on TDM-1 and task 00000009, which need the owner."
  );

  const many = blockTdm50(keepTdm50({ gaveUp }, T0_TDM50), { alive: false }).block;
  assert.equal(many?.kept.gaveUp.length, 6);
  assert.equal(
    many?._kept,
    `The keeper for this board ended without saying why (its process is gone and keep.json records no stop), and it starts nothing now: its log is /data/launches/${CODE_TDM50}/keep.log; ` +
      "it gave up on TDM-1, TDM-4, TDM-5, TDM-6 and 2 more, which need the owner."
  );
});

test("a given-up ticket is reported while it needs its owner: a finished one is left out, and an open one keeps a long-stopped keeper shown", () => {
  const long = KEPT_SHOWN_MS * 3;
  const keep = keepTdm50(
    {
      gaveUp: [
        { taskId: uuidTdm50(1), ticketId: "TDM-1", starts: 3 }, // approved on the board
        { taskId: uuidTdm50(2), ticketId: "TDM-2", starts: 3 }, // done on the board
      ],
      stopped: { at: new Date(T0_TDM50 - long).toISOString(), reason: "drained" },
    },
    T0_TDM50 - long
  );
  const open = blockTdm50(keep).block;
  assert.deepEqual(open?.kept.gaveUp, [{ ticketId: "TDM-1", starts: 3 }]);
  assert.equal(open?.kept.lastTickMinutesAgo, (3 * 24 * 60));
  assert.match(open?._kept ?? "", /; it gave up on TDM-1, which needs the owner\.$/);

  // Once the board has every one of them finished, the stopped keeper has nothing left to say.
  for (const state of ["done", "failed", "rejected"]) {
    const tasks = [taskTdm50(1, state, true), taskTdm50(2, "done", true)];
    assert.equal(blockTdm50(keep, { tasks }).block, undefined, `with TDM-1 ${state}`);
  }
  // A ticket the board does not list is kept: nothing says it is finished.
  assert.deepEqual(blockTdm50(keep, { tasks: [] }).block?.kept.gaveUp.map((g) => g.ticketId), ["TDM-1", "TDM-2"]);
});
