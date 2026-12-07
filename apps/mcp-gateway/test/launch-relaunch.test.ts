/**
 * TDM-25: agent_launch on a ticket a dead process left `executing`, and the
 * things around it.
 *
 *   - an executing ticket whose claim is past the lease is launched, and the
 *     worker is told it takes the claim over; before the lease is up the answer
 *     is `not_ready` with the minutes that remain; a live launched process for
 *     the ticket refuses as for any ticket (`already_launched`)
 *   - `outside_epic`: a child orchestrator launches its own epic's tickets only
 *   - a queue row carries `launched` while a launched process is alive for its
 *     ticket, and no key otherwise
 *   - one pane board read asks for the roster once, with launches or without
 *
 * No network: fetch is a fake API that serves a board of tickets. No agent is
 * started: every harness is test/fixtures/launch-fake-harness.mjs, from a
 * `harnesses.json` in a temp TANDEM_DATA_DIR, so the real ~/.tandem is never
 * read. Nothing waits for a lease: how old a claim is comes from the fake API's
 * answer (`claimedAt`). No call leaves `harness` out, because the default is
 * the real `claude`. Every test ends the processes it started, also when an
 * assertion fails.
 */
import "./vcs-default.js"; // TANDEM_VCS unset: After: lines hold a ticket back, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { harnessesPath, readHarnesses, workerPrompt, type WorkerHandoff } from "../src/launch/harness.js";
import { canStart, launchLogPath, launchStatePath, readLaunches, startProcess, type LaunchFor, type LaunchRow } from "../src/launch/spawn.js";
import { liveTicketLaunches, type BoardLaunchIo } from "../src/launch/status.js";
import { type LaunchTicket } from "../src/launch/tool.js";
import { loadPaneBoard } from "../src/pane/state.js";
import { handleTool } from "../src/tools.js";

const RELAUNCH_FAKE = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));

const RELAUNCH_CODE = "RLNCH25A";
/** Long and odd on purpose, so finding it anywhere in what a child was given means the session leaked. */
const RELAUNCH_TOKEN = "jwt-TDM25-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const RELAUNCH_PLANNER = "0c0c0c0c-1111-4222-8333-666666666666";

const relaunchUuid = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-ffffffffffff`;
const relaunchAgo = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const RELAUNCH_REEL = { id: relaunchUuid(901), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Cut the reel" } };
const RELAUNCH_TRAILER = { id: relaunchUuid(902), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Cut the trailer" } };

type RelaunchTicket = LaunchTicket & { kind: string; type: string };

/**
 * One ticket. `holder` holds its claim, and `heartbeat` is how many minutes ago
 * that claim was taken or last had a heartbeat: the `claimedAt` the server
 * moves with every task_progress. A holder with no `heartbeat` has a claim
 * whose time the server did not say.
 */
function relaunchTicket(n: number, state: string, o: { holder?: string; heartbeat?: number; epic?: { id: string } } = {}): RelaunchTicket {
  return {
    id: relaunchUuid(n),
    kind: "action",
    type: "task",
    state,
    ticketId: `TDM-${n}`,
    proposedBy: "agent:planner",
    createdAt: "2026-12-02T00:00:00Z",
    ...(o.holder ? { claimedBy: o.holder } : {}),
    ...(o.holder && o.heartbeat !== undefined ? { claimedAt: relaunchAgo(o.heartbeat) } : {}),
    payload: {
      title: `Ticket number ${n}`,
      assignee: "agent",
      body: `Surface: file-${n}.ts\n\nDone when: it works.`,
      ...(o.epic ? { epicId: o.epic.id } : {}),
      ...(o.holder ? { progress: [{ at: relaunchAgo(o.heartbeat ?? 1), agent: o.holder, note: `half of file-${n}.ts is written` }] } : {}),
    },
  } as RelaunchTicket;
}

type RelaunchCall = { method: string; path: string };

const relaunchJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A fake API: the auth handshake, one registered planner, the tickets given,
 * two epics and the roster. Every write but the planner's own registration
 * throws, so a launcher that claimed or completed anything fails its test.
 */
async function relaunchApi<T>(tickets: RelaunchTicket[], run: (calls: RelaunchCall[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const calls: RelaunchCall[] = [];
  const epics = [RELAUNCH_REEL, RELAUNCH_TRAILER];
  const roster = [
    { id: RELAUNCH_PLANNER, name: "main-orchestrator", role: "planner", registeredAt: relaunchAgo(120) },
    { id: relaunchUuid(700), name: "worker-dead", role: "executor", parentAgentId: RELAUNCH_PLANNER, registeredAt: relaunchAgo(28) },
  ];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, path: `${url.pathname}${url.search}` });
    if (url.pathname === "/api/mcp/auth") return relaunchJson({ token: RELAUNCH_TOKEN, canvasId: "canvas-tdm25", canvasName: "Relaunch board", canvasCode: RELAUNCH_CODE });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return relaunchJson({ agentId: RELAUNCH_PLANNER, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`a launcher and a board read must only read, but one sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/agents") return relaunchJson({ agents: roster });
    if (url.pathname === "/api/canvas/state") {
      return relaunchJson({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: { [RELAUNCH_PLANNER]: { id: RELAUNCH_PLANNER, kind: "agent", name: "main-orchestrator", role: "planner" } } } });
    }
    if (url.pathname === "/api/canvas/epics") {
      return relaunchJson({
        epics: epics.map((e) => {
          const mine = tickets.filter((t) => t.payload?.epicId === e.id);
          const byState: Record<string, number> = {};
          for (const t of mine) byState[t.state] = (byState[t.state] ?? 0) + 1;
          return { id: e.id, title: e.payload.title, state: e.state, tasks: { total: mine.length, byState }, done: [], drained: false };
        }),
      });
    }
    if (url.pathname === "/api/canvas/queue/wait") {
      return relaunchJson({ status: "ready", actions: tickets.filter((t) => t.state === "approved"), waitedMs: 0, timeoutSeconds: 1 });
    }
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return relaunchJson({ actions: epics });
      const state = url.searchParams.get("state");
      return relaunchJson({ actions: tickets.filter((t) => !state || t.state === state) });
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = [...tickets, ...epics].find((t) => t.id === ref || ("ticketId" in t && t.ticketId === ref));
      return hit ? relaunchJson({ action: hit }) : relaunchJson({ error: "task_not_found", message: `no task ${ref} on this canvas` }, 404);
    }
    throw new Error(`unexpected request: ${method} ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

const relaunchKill = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

type RelaunchDirs = { data: string; work: string; env: Record<string, string | undefined> };

/**
 * A temp data dir with the owner's harnesses.json (the fake harness, and room
 * for 8 processes so the limit is never what a test meets), and a temp folder
 * the gateway "runs in". Both are set in this process's environment for the
 * test and put back after it. When the test ends, every process still alive in
 * the board's state.json is killed, except a row a test wrote with this test
 * process's own pid to stand for a live one.
 */
function relaunchDirs(t: TestContext): RelaunchDirs {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-relaunch-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-relaunch-work-")));
  const env = { TANDEM_DATA_DIR: data };
  fs.writeFileSync(
    harnessesPath(env),
    JSON.stringify({
      maxProcesses: 8,
      harnesses: { fake: { command: process.execPath, args: [RELAUNCH_FAKE, "{prompt}", "--env", "TANDEM_LAUNCH_DEPTH", "--print", "started", "--sleep", "60000"] } },
    })
  );
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so a launch starts in it with no warning.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: RELAUNCH_CODE } } } }));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(RELAUNCH_CODE, env)) {
      if (!launch.alive || !launch.pid || launch.pid === process.pid) continue;
      relaunchKill(launch.pid);
      killed.push(launch.name);
    }
    // This process started them, so it records each one's end. Wait for that write before the dir goes.
    const recorded = () => readLaunches(RELAUNCH_CODE, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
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
function relaunchSetEnv(t: TestContext, values: Record<string, string>) {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const relaunchFor = (n: number): LaunchRow["for"] => ({ kind: "task", taskId: relaunchUuid(n), ticketId: `TDM-${n}` });

/** One row of state.json for a worker on ticket `n`. Ended 12 minutes ago with exit 1 unless said otherwise. */
function relaunchRow(n: number, name: string, o: Partial<LaunchRow> = {}): LaunchRow {
  return {
    name,
    for: relaunchFor(n),
    harness: "fake",
    pid: 999_999,
    parentAgentId: RELAUNCH_PLANNER,
    depth: 2,
    cwd: "/work/repo",
    launcherPid: process.pid,
    startedAt: relaunchAgo(30),
    status: "exited",
    exitCode: 1,
    endedAt: relaunchAgo(12),
    ...o,
  };
}

/** A row whose process is alive: this test process's own pid. Nothing signals it (see `relaunchDirs`). */
const relaunchLiveRow = (n: number, name: string): LaunchRow => {
  const row = relaunchRow(n, name, { pid: process.pid, status: "running", exitCode: null, startedAt: relaunchAgo(25) });
  delete row.endedAt;
  return row;
};

function relaunchWriteState(env: Record<string, string | undefined>, rows: LaunchRow[]): string {
  const file = launchStatePath(RELAUNCH_CODE, env)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ launches: rows }, null, 2)}\n`);
  return file;
}

/** A gateway connected and registered as the main orchestrator, and its session handle. */
async function relaunchPlanner(): Promise<{ gw: Gateway; handle: string }> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const res = (await handleTool(gw, "canvas_connect", { code: RELAUNCH_CODE, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, RELAUNCH_PLANNER);
  return { gw, handle: res.session };
}

type RelaunchAnswer = {
  launched: boolean;
  refusal?: string;
  reason?: string;
  _next?: string;
  name?: string;
  harness?: string;
  pid?: number;
  log?: string;
  ticketId?: string;
  takesOverFrom?: string;
  relaunchOf?: string;
};

/** Call agent_launch the way a model does: through the facade, with its session handle among the arguments. */
const relaunchLaunch = (gw: Gateway, handle: string, task: string) => handleFacadeTool(gw, "agent_launch", { task, harness: "fake", session: handle }) as Promise<RelaunchAnswer>;

/** A refusal: `launched: false`, the code, a reason and a `_next`, and nothing else. */
function relaunchRefused(answer: RelaunchAnswer, refusal: string): RelaunchAnswer {
  assert.equal(answer.launched, false, JSON.stringify(answer));
  assert.equal(answer.refusal, refusal, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "launched", "reason", "refusal"]);
  assert.ok(answer.reason && answer._next);
  return answer;
}

/** The prompt the fake agent was given: its one `arg=` line, once it has printed everything. */
async function relaunchPromptOf(log: string): Promise<string> {
  for (const end = Date.now() + 8000; ; ) {
    const text = fs.readFileSync(log, "utf8");
    if (text.includes("started\n")) {
      const line = text.split("\n").find((l) => l.startsWith("arg="));
      assert.ok(line, "the prompt arrived as one argument");
      return JSON.parse(line.slice("arg=".length)) as string;
    }
    if (Date.now() > end) assert.fail("timed out waiting for the fake agent's output");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

type RelaunchQueue = { tasks: Array<{ id: string; ticketId: string; launched?: string; handoff?: WorkerHandoff }> };

const RELAUNCH_LOST_CLAIM_STEP =
  "If it comes back claimed:false, another session holds this ticket: stop here. Do not call queue_next and do not take a different task. Say who holds the claim (`claimedBy`) and end your turn.";

// ── Past the lease: the ticket is launched and the worker takes the claim over ─

test("an executing ticket whose claim is past the lease is launched again: relaunchOf names the ended process and the worker is told it takes the claim over", async (t) => {
  const dirs = relaunchDirs(t);
  // The process that left it: ended 12 minutes ago. An older one for the same ticket is not the one named.
  relaunchWriteState(dirs.env, [relaunchRow(2, "tdm-2-fake-dead"), relaunchRow(2, "tdm-2-fake-0ld1", { startedAt: relaunchAgo(90), endedAt: relaunchAgo(80) })]);
  const ticket = relaunchTicket(2, "executing", { holder: "worker-dead", heartbeat: 20 });
  await relaunchApi([ticket], async (calls) => {
    const { gw, handle } = await relaunchPlanner();

    // board_status says the claim is stale, and queue_next does not list the ticket: nothing returned it to the queue.
    const board = (await handleFacadeTool(gw, "board_status", { session: handle })) as { inFlight: Array<{ ticketId?: string; staleClaim?: boolean }>; _launched?: string };
    assert.deepEqual(board.inFlight.map((r) => [r.ticketId, r.staleClaim]), [["TDM-2", true]]);
    assert.match(board._launched ?? "", /stays `executing` \(nothing returns it to the queue\): agent_launch on it answers `not_ready` until its claim has had no heartbeat for about 15 minutes/);
    const queue = (await handleFacadeTool(gw, "queue_next", { session: handle })) as RelaunchQueue;
    assert.deepEqual(queue.tasks, []);

    calls.length = 0;
    const answer = await relaunchLaunch(gw, handle, "TDM-2");
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer).sort(), ["_next", "harness", "launched", "log", "name", "pid", "relaunchOf", "takesOverFrom", "ticketId"]);
    assert.match(answer.name ?? "", /^tdm-2-fake-[0-9a-f]{4}$/);
    assert.equal(answer.ticketId, "TDM-2");
    assert.equal(answer.relaunchOf, "tdm-2-fake-dead", "the newest ended process for this ticket");
    assert.equal(answer.takesOverFrom, "worker-dead");
    assert.equal(answer.log, launchLogPath(RELAUNCH_CODE, answer.name ?? "", dirs.env));
    assert.match(answer._next ?? "", /^This is a relaunch: the launched process tdm-2-fake-dead ended and TDM-2 was left executing, under a claim held by "worker-dead" that has had no heartbeat for about 20 minutes\./);
    assert.match(answer._next ?? "", /takes that claim over with its own task_claim/);
    assert.match(answer._next ?? "", /Do NOT claim or complete TDM-2 for it/);
    // The gateway's 15 minutes is not the server's word, and the answer says so.
    assert.match(answer._next ?? "", /The lease is 15 minutes unless the server's owner set another \(CLAIM_TTL_MINUTES\), which this gateway cannot see\./);
    assert.match(answer._next ?? "", /If the server refuses the claim \(a longer lease, or a heartbeat in between\), the worker stops without working and the ticket keeps its holder/);

    // Launching is dispatching here too: the launcher only read. The claim is the worker's to take, and the fake API throws on any write.
    assert.ok(calls.length > 0 && calls.every((c) => c.method === "GET"), JSON.stringify(calls));

    // What the worker was given: the ticket's handoff as for any launch, and one paragraph more.
    const handoff: WorkerHandoff = {
      canvasCode: RELAUNCH_CODE,
      taskId: ticket.id,
      ticketId: "TDM-2",
      title: "Ticket number 2",
      parentAgentId: RELAUNCH_PLANNER,
      steps: [],
    };
    const prompt = await relaunchPromptOf(answer.log as string);
    const paragraphs = prompt.split("\n\n");
    assert.equal(
      paragraphs[2],
      'This ticket is not in the ready queue. It is already `executing`, under a claim whose holder ("worker-dead") has gone quiet, with no heartbeat for about 20 minutes. ' +
        "Your task_claim in the steps below takes that claim over. " +
        "Work on it may already be done: after task_get, read the ticket's progress notes (task_get returns them) and look at the files already changed in your working folder (git status, git diff) " +
        "before you redo anything, and go on from where that work stopped."
    );
    // Without that paragraph it is the prompt of a normal launch of the same ticket.
    const steps = paragraphs[3].split("\n").slice(1).map((line) => line.replace(/^\d+\. /, ""));
    assert.equal([...paragraphs.slice(0, 2), ...paragraphs.slice(3)].join("\n\n"), workerPrompt({ ...handoff, steps }));
    assert.ok(steps.some((s) => s.startsWith(`task_claim id "${ticket.id}" (TDM-2)`)), "it claims the ticket itself");
    // If the server refuses the claim after all (a longer CLAIM_TTL_MINUTES), the worker stops: the step every launched worker has.
    assert.ok(steps.includes(RELAUNCH_LOST_CLAIM_STEP), prompt);
    assert.equal(prompt.includes(handle) || prompt.includes(RELAUNCH_TOKEN), false, "the session is not in the prompt");

    // The new process answers for the ticket now: the older rows say how they ended and no more.
    const rows = readLaunches(RELAUNCH_CODE, dirs.env);
    assert.deepEqual(rows.map((l) => [l.name, l.alive]), [[answer.name, true], ["tdm-2-fake-dead", false], ["tdm-2-fake-0ld1", false]]);
    // The quiet claim is older than the new process, so it is not the new process's: `running`, not `stalled`, while it has yet to claim.
    const after = (await handleFacadeTool(gw, "board_status", { session: handle })) as { launched?: Array<{ name: string; state: string; note?: string }>; _launched?: string };
    assert.deepEqual(after.launched?.map((r) => [r.name, r.state, r.note ?? null]), [[answer.name, "running", null], ["tdm-2-fake-dead", "exited", null]]);
    assert.equal("_launched" in after, false, "nothing needs attention");

    // And a second launch while that worker is alive is refused, lease or no lease.
    const again = relaunchRefused(await relaunchLaunch(gw, handle, "TDM-2"), "already_launched");
    assert.ok(again.reason?.includes(answer.name as string));
  });
});

test("a claim a session that was never launched left quiet: lease up means launchable, with no relaunchOf, and _next says who held it", async (t) => {
  const dirs = relaunchDirs(t);
  await relaunchApi([relaunchTicket(4, "executing", { holder: "human-started-session", heartbeat: 47 })], async () => {
    const { gw, handle } = await relaunchPlanner();
    const answer = await relaunchLaunch(gw, handle, "TDM-4");
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer).sort(), ["_next", "harness", "launched", "log", "name", "pid", "takesOverFrom", "ticketId"]);
    assert.equal(answer.takesOverFrom, "human-started-session");
    assert.match(answer._next ?? "", /^TDM-4 was left executing, under a claim held by "human-started-session" that has had no heartbeat for about 47 minutes\./);
    assert.equal(/relaunch/.test(answer._next ?? ""), false, "nothing was launched for it before, so it is not called a relaunch");
    const prompt = await relaunchPromptOf(answer.log as string);
    assert.ok(prompt.includes('under a claim whose holder ("human-started-session") has gone quiet, with no heartbeat for about 47 minutes.'));
    assert.equal(readLaunches(RELAUNCH_CODE, dirs.env).length, 1);
  });
});

// ── Inside the lease: not_ready, with the minutes that remain ────────────────

test("before the lease is up the answer is not_ready with the minutes that remain, by the same test board_status marks staleClaim with", async (t) => {
  const dirs = relaunchDirs(t);
  const tickets = [
    relaunchTicket(3, "executing", { holder: "worker-busy", heartbeat: 9 }),
    relaunchTicket(13, "executing", { holder: "worker-late", heartbeat: 14 }),
    relaunchTicket(14, "executing", { holder: "worker-gone", heartbeat: 15 }),
    relaunchTicket(6, "executing", { holder: "worker-undated" }),
  ];
  await relaunchApi(tickets, async (calls) => {
    const { gw, handle } = await relaunchPlanner();
    calls.length = 0;

    const busy = relaunchRefused(await relaunchLaunch(gw, handle, "TDM-3"), "not_ready");
    assert.equal(
      busy.reason,
      'TDM-3 is already executing, claimed by "worker-busy". Its claim was taken or last had a heartbeat 9 minutes ago, so its lease has about 6 minutes left. ' +
        "The lease is 15 minutes unless the server's owner set another (CLAIM_TTL_MINUTES), which this gateway cannot see."
    );
    assert.equal(
      busy._next,
      "Somebody may be working it, so do not launch it now. board_status shows who holds it and their last progress. " +
        "The ticket stays executing whatever happens to its holder: nothing returns it to the queue. " +
        "After about 6 minutes more with no heartbeat (task_progress), call agent_launch on it again: the worker it starts takes the claim over with its own task_claim. " +
        "The owner can release the ticket sooner on the board."
    );
    // One minute short of the lease.
    assert.match(relaunchRefused(await relaunchLaunch(gw, handle, "TDM-13"), "not_ready").reason ?? "", /14 minutes ago, so its lease has about 1 minute left\./);
    // A claim whose time the server did not say is never called quiet.
    const undated = relaunchRefused(await relaunchLaunch(gw, handle, "TDM-6"), "not_ready");
    assert.match(undated.reason ?? "", /^TDM-6 is already executing, claimed by "worker-undated"\. When its claim last had a heartbeat is not known/);
    assert.match(undated._next ?? "", /Once board_status marks it `staleClaim`, call agent_launch on it again/);

    // Nothing was started, nothing was written, and the launcher only read.
    assert.deepEqual(readLaunches(RELAUNCH_CODE, dirs.env), []);
    assert.equal(fs.existsSync(path.join(dirs.data, "launches")), false);
    assert.ok(calls.every((c) => c.method === "GET"), JSON.stringify(calls));

    // One test of staleness, the facade's: the tickets board_status marks `staleClaim` are exactly the ones agent_launch starts.
    const board = (await handleFacadeTool(gw, "board_status", { session: handle })) as { inFlight: Array<{ ticketId: string; staleClaim?: boolean }> };
    const stale = board.inFlight.filter((r) => r.staleClaim === true).map((r) => r.ticketId);
    assert.deepEqual(stale, ["TDM-14"]);
    for (const row of board.inFlight) {
      const answer = await relaunchLaunch(gw, handle, row.ticketId);
      assert.equal(answer.launched, row.staleClaim === true, `${row.ticketId}: ${JSON.stringify(answer)}`);
      if (!answer.launched) assert.equal(answer.refusal, "not_ready");
    }
    assert.deepEqual(readLaunches(RELAUNCH_CODE, dirs.env).map((l) => l.for.kind === "task" && l.for.ticketId), ["TDM-14"]);
  });
});

test("a live launched process for the ticket is in the way, also past the lease: already_launched, and nothing is started", async (t) => {
  const dirs = relaunchDirs(t);
  relaunchWriteState(dirs.env, [relaunchLiveRow(5, "tdm-5-fake-a11e")]);
  await relaunchApi([relaunchTicket(5, "executing", { holder: "worker-stalled", heartbeat: 22 })], async () => {
    const { gw, handle } = await relaunchPlanner();
    // That process was started before the claim went quiet, so the quiet claim can be its own: board_status calls it stalled.
    const board = (await handleFacadeTool(gw, "board_status", { session: handle })) as { launched?: Array<{ name: string; state: string }> };
    assert.deepEqual(board.launched?.map((r) => [r.name, r.state]), [["tdm-5-fake-a11e", "stalled"]]);
    const refused = relaunchRefused(await relaunchLaunch(gw, handle, "TDM-5"), "already_launched");
    assert.equal(refused.reason, `A launched process for this ticket is still alive: tdm-5-fake-a11e (pid ${process.pid}).`);
    assert.match(refused._next ?? "", /^Do not launch this ticket again while that process is alive\./);
    assert.match(refused._next ?? "", /that process holds it and went quiet, or it has not claimed yet\. If board_status keeps showing both, tell the user: stopping a process is the owner's, in the pane/);
    assert.ok(refused._next?.endsWith(`Its output is in ${launchLogPath(RELAUNCH_CODE, "tdm-5-fake-a11e", dirs.env)}.`));
    assert.deepEqual(readLaunches(RELAUNCH_CODE, dirs.env).map((l) => l.name), ["tdm-5-fake-a11e"]);

    // Once that process has ended, the same call starts the worker, and names the process it follows.
    relaunchWriteState(dirs.env, [relaunchRow(5, "tdm-5-fake-a11e", { endedAt: relaunchAgo(1) })]);
    const answer = await relaunchLaunch(gw, handle, "TDM-5");
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual([answer.relaunchOf, answer.takesOverFrom], ["tdm-5-fake-a11e", "worker-stalled"]);
  });
});

// ── A normal launch is what it was ───────────────────────────────────────────

/** `workerPrompt` for the handoff below as commit 51af193 built it, before the takeover paragraph existed. Byte for byte. */
const RELAUNCH_PROMPT_BEFORE =
  'You are a worker launched by a Tandem orchestrator. No user is in this session, so nobody can answer a question or approve a step: do the steps below with the Tandem MCP tools (the "tandem" server), then stop.\n\n' +
  'Board RLNCH25A, ticket TDM-1: "Ticket number 1".\n\n' +
  'Steps:\n1. canvas_connect with code "RLNCH25A", role "executor", a name for yourself, and parentAgentId "0c0c0c0c-1111-4222-8333-666666666666".\n' +
  '2. task_claim id "00000001-aaaa-4bbb-8ccc-ffffffffffff" (TDM-1). Claim it yourself.\n' +
  "3. If it comes back claimed:false, another session holds this ticket: stop here. Do not call queue_next and do not take a different task. Say who holds the claim (`claimedBy`) and end your turn.\n" +
  '4. task_get id "00000001-aaaa-4bbb-8ccc-ffffffffffff" for the full brief, then do the work.\n' +
  "5. task_complete with a result summary.\n\n" +
  "Rules:\n- Keep the `session` handle canvas_connect returns and pass it as `session` on every later Tandem call. When a call returns an updated handle, use that one from then on.\n" +
  "- When a tool answer says to tell the user something, skip that part: there is no user here.\n" +
  '- If you hold the claim and cannot finish, call task_complete with status "failed" and say why in `error`. Nobody else will close the ticket for you.\n' +
  "- Do this one ticket only, and never a different one. When it is complete or failed, or task_claim answered claimed:false, end your turn.";

const RELAUNCH_HANDOFF: WorkerHandoff = {
  canvasCode: RELAUNCH_CODE,
  taskId: relaunchUuid(1),
  ticketId: "TDM-1",
  title: "Ticket number 1",
  parentAgentId: RELAUNCH_PLANNER,
  steps: [
    `canvas_connect with code "${RELAUNCH_CODE}", role "executor", a name for yourself, and parentAgentId "${RELAUNCH_PLANNER}".`,
    `task_claim id "${relaunchUuid(1)}" (TDM-1). Claim it yourself.`,
    "If it comes back claimed:false, another session got there first — call queue_next and take a different ready task. Never work a task you did not claim.",
    `task_get id "${relaunchUuid(1)}" for the full brief, then do the work.`,
    "task_complete with a result summary.",
  ],
};

test("a ready ticket's launch is byte for byte what it was: the same prompt and the same answer keys, also after a process for it ended", async (t) => {
  assert.equal(workerPrompt(RELAUNCH_HANDOFF), RELAUNCH_PROMPT_BEFORE);
  // The paragraph is the only difference a takeover makes, and a holder's name is one clipped line in quotes.
  const taken = workerPrompt(RELAUNCH_HANDOFF, { holder: `worker\n"x"${"y".repeat(200)}`, quietMinutes: 31 });
  assert.equal(taken.split("\n\n").length, RELAUNCH_PROMPT_BEFORE.split("\n\n").length + 1);
  assert.equal(taken.split("\n\n").filter((_, i) => i !== 2).join("\n\n"), RELAUNCH_PROMPT_BEFORE);
  assert.ok(taken.split("\n\n")[2].includes(`holder ("worker \\"x\\"${"y".repeat(70)}…") has gone quiet, with no heartbeat for about 31 minutes.`), taken.split("\n\n")[2]);
  assert.ok(workerPrompt(RELAUNCH_HANDOFF, {}).split("\n\n")[2].includes("under a claim whose holder has gone quiet. Your task_claim"));

  const dirs = relaunchDirs(t);
  // An ended process for this ticket is on the board, and the ticket is back in the queue: an ordinary launch all the same.
  relaunchWriteState(dirs.env, [relaunchRow(1, "tdm-1-fake-0ld1")]);
  // Two ready tickets: a read that hands out several is the handoff a launched worker gets (the shared-checkout step is always in it).
  await relaunchApi([relaunchTicket(1, "approved"), relaunchTicket(7, "approved")], async () => {
    const { gw, handle } = await relaunchPlanner();
    const queue = (await handleFacadeTool(gw, "queue_next", { session: handle })) as RelaunchQueue;
    const fromQueue = queue.tasks[0].handoff;
    assert.ok(fromQueue);
    const answer = await relaunchLaunch(gw, handle, "TDM-1");
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(Object.keys(answer).sort(), ["_next", "harness", "launched", "log", "name", "pid", "ticketId"], "no takesOverFrom and no relaunchOf for a ticket in the queue");
    assert.equal(
      answer._next,
      "The worker runs on its own: it connects under you, claims TDM-1 and completes it itself. Do NOT claim or complete TDM-1 for it. " +
        "board_status shows where the ticket stands, and the process's output is in `log`. If the ticket stays approved and unclaimed, the process ended early: read `log` before you launch it again."
    );
    assert.equal(await relaunchPromptOf(answer.log as string), workerPrompt(fromQueue), "the handoff queue_next attaches, and no paragraph about a claim");
  });
});

// ── outside_epic ─────────────────────────────────────────────────────────────

test("outside_epic: a child orchestrator launches its own epic's tickets only, and a ticket with no epic is outside it too", async (t) => {
  const ticket = (epicId?: string): LaunchFor => ({ kind: "task", taskId: "t1", ticketId: "TDM-1", ...(epicId ? { epicId } : {}) });
  const child = { maxProcesses: 3, depth: 1, orchestrates: "e1" };
  assert.deepEqual(canStart([], ticket("e1"), child), { ok: true });
  assert.deepEqual(canStart([], ticket("e2"), child), {
    ok: false,
    refusal: "outside_epic",
    reason: "This process is the child orchestrator of epic e1, and TDM-1 belongs to another epic (e2): a child orchestrator launches its own epic's tickets only.",
  });
  assert.deepEqual(canStart([], ticket(), child), {
    ok: false,
    refusal: "outside_epic",
    reason: "This process is the child orchestrator of epic e1, and TDM-1 belongs to no epic: a child orchestrator launches its own epic's tickets only.",
  });
  // The main orchestrator has no epic of its own: every ticket is its to launch.
  for (const target of [ticket("e1"), ticket("e2"), ticket()]) assert.deepEqual(canStart([], target, { maxProcesses: 3, depth: 0 }), { ok: true });

  const dirs = relaunchDirs(t);
  const tickets = [
    relaunchTicket(1, "approved", { epic: RELAUNCH_REEL }),
    relaunchTicket(7, "approved"),
    relaunchTicket(8, "approved", { epic: RELAUNCH_TRAILER }),
    relaunchTicket(9, "proposed", { epic: RELAUNCH_TRAILER }),
    relaunchTicket(10, "executing", { epic: RELAUNCH_TRAILER, holder: "worker-gone", heartbeat: 40 }),
  ];
  // The start itself refuses with the same code: the decision is `canStart`'s, whoever asks.
  const { harnesses } = readHarnesses(dirs.env);
  const direct = await startProcess({
    code: RELAUNCH_CODE,
    target: { kind: "task", taskId: relaunchUuid(8), ticketId: "TDM-8", epicId: RELAUNCH_TRAILER.id },
    harnessName: "fake",
    harness: harnesses.get("fake")!,
    prompt: "never given",
    cwd: dirs.work,
    self: [process.execPath, "index.js"],
    depth: 1,
    maxProcesses: 8,
    orchestrates: RELAUNCH_REEL.id,
    env: { ...dirs.env },
  });
  assert.equal(!direct.started && direct.refusal, "outside_epic");
  assert.deepEqual(readLaunches(RELAUNCH_CODE, dirs.env), [], "no row for a start that was refused");

  await relaunchApi(tickets, async (calls) => {
    const { gw, handle } = await relaunchPlanner();
    // The main orchestrator launches a ticket of any epic, and one in none.
    assert.equal((await relaunchLaunch(gw, handle, "TDM-7")).launched, true);

    // This gateway is now the child orchestrator of "Cut the reel", as spawn.ts starts one.
    relaunchSetEnv(t, { TANDEM_LAUNCH_DEPTH: "1", TANDEM_LAUNCH_EPIC: RELAUNCH_REEL.id });
    calls.length = 0;
    const other = relaunchRefused(await relaunchLaunch(gw, handle, "TDM-8"), "outside_epic");
    assert.equal(other.reason, `This process is the child orchestrator of epic ${RELAUNCH_REEL.id}, and TDM-8 belongs to another epic (${RELAUNCH_TRAILER.id}): a child orchestrator launches its own epic's tickets only.`);
    assert.equal(
      other._next,
      "Do not retry, and do not dispatch or claim that ticket another way: you were launched for one epic. " +
        "queue_next with your epic's `epicId` lists the tickets that are yours to launch. Name this ticket in your report, for the orchestrator that launched you."
    );
    // The one read was the ticket: it is refused before its state, its After: line or its harness is looked at.
    assert.deepEqual(calls.filter((c) => c.path.startsWith("/api/canvas/actions")).map((c) => c.path), ["/api/canvas/actions/TDM-8"]);
    assert.match(relaunchRefused(await relaunchLaunch(gw, handle, "TDM-7"), "outside_epic").reason ?? "", /TDM-7 belongs to no epic/);
    // Said before `not_ready`, and a claim past its lease does not open another epic's ticket either.
    relaunchRefused(await relaunchLaunch(gw, handle, "TDM-9"), "outside_epic");
    relaunchRefused(await relaunchLaunch(gw, handle, "TDM-10"), "outside_epic");
    relaunchRefused((await handleFacadeTool(gw, "agent_launch", { task: "TDM-8", harness: "no-such-harness", session: handle })) as RelaunchAnswer, "outside_epic");

    // Its own epic's ticket is launched as before.
    const own = await relaunchLaunch(gw, handle, "TDM-1");
    assert.equal(own.launched, true, JSON.stringify(own));
    assert.deepEqual(readLaunches(RELAUNCH_CODE, dirs.env).map((l) => l.for.kind === "task" && l.for.ticketId), ["TDM-1", "TDM-7"]);
  });
});

// ── Queue rows: `launched` ───────────────────────────────────────────────────

test("a queue row carries `launched` while a launched process is alive for its ticket, and a board with no launches pays one stat for no key", async (t) => {
  const dirs = relaunchDirs(t);
  const tickets = [relaunchTicket(1, "approved"), relaunchTicket(7, "approved")];
  await relaunchApi(tickets, async () => {
    const { gw, handle } = await relaunchPlanner();
    const next = async () => ((await handleFacadeTool(gw, "queue_next", { session: handle })) as RelaunchQueue).tasks;
    const wait = async () => ((await handleFacadeTool(gw, "queue_wait", { session: handle, timeoutSeconds: 1 })) as RelaunchQueue & { status: string }).tasks;

    // A board that never launched: no key on any row, in either read, and no folder was made.
    const before = await next();
    assert.deepEqual(before.map((r) => [r.ticketId, "launched" in r, r.handoff !== undefined]), [["TDM-1", false, true], ["TDM-7", false, true]]);
    assert.deepEqual((await wait()).map((r) => [r.ticketId, "launched" in r]), [["TDM-1", false], ["TDM-7", false]]);
    assert.equal(fs.existsSync(path.join(dirs.data, "launches")), false);
    // Through the rows' own function, with the reads counted: one `exists` (a stat), and nothing else.
    const counts = { exists: 0, read: 0, logPath: 0 };
    const none: BoardLaunchIo = { exists: () => (counts.exists++, false), read: () => (counts.read++, []), logPath: () => (counts.logPath++, undefined) };
    assert.equal(liveTicketLaunches(RELAUNCH_CODE, none), undefined);
    assert.deepEqual(counts, { exists: 1, read: 0, logPath: 0 });

    // A worker is launched for TDM-1. Until it claims, the ticket is still approved and still listed: the row now says so.
    const answer = await relaunchLaunch(gw, handle, "TDM-1");
    assert.equal(answer.launched, true, JSON.stringify(answer));
    const during = await next();
    assert.deepEqual(during.map((r) => [r.ticketId, r.launched ?? null]), [["TDM-1", answer.name], ["TDM-7", null]]);
    assert.equal("launched" in during[1], false);
    assert.deepEqual(Object.keys(during[0]).filter((k) => !(k in before[0])), ["launched"], "the one key more");
    assert.deepEqual({ ...during[0], launched: undefined }, { ...before[0], launched: undefined }, "the rest of the row is what it was, handoff included");
    assert.deepEqual((await wait()).map((r) => [r.ticketId, r.launched ?? null]), [["TDM-1", answer.name], ["TDM-7", null]]);
    assert.deepEqual([...(liveTicketLaunches(RELAUNCH_CODE) ?? [])], [[relaunchUuid(1), answer.name]]);

    // Launching turned off on this gateway does not end the process, so the row still says it (as board_status does).
    const off = process.env.TANDEM_LAUNCH;
    process.env.TANDEM_LAUNCH = "0";
    try {
      assert.deepEqual((await next()).map((r) => [r.ticketId, r.launched ?? null]), [["TDM-1", answer.name], ["TDM-7", null]]);
      relaunchRefused(await relaunchLaunch(gw, handle, "TDM-7"), "launch_off");
    } finally {
      if (off === undefined) delete process.env.TANDEM_LAUNCH;
      else process.env.TANDEM_LAUNCH = off;
    }

    // The process ends without claiming: the key goes, and the ticket is anybody's to dispatch again.
    relaunchKill(answer.pid as number);
    for (const end = Date.now() + 8000; readLaunches(RELAUNCH_CODE, dirs.env).some((l) => l.alive); ) {
      if (Date.now() > end) assert.fail("timed out waiting for the process to be seen gone");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual((await next()).map((r) => [r.ticketId, "launched" in r]), [["TDM-1", false], ["TDM-7", false]]);
    assert.equal(liveTicketLaunches(RELAUNCH_CODE), undefined);
  });
});

// ── The pane: one roster read per board read ─────────────────────────────────

test("one pane board read asks for the roster once, on a board with launched processes and on one without", async (t) => {
  const dirs = relaunchDirs(t);
  const tickets = [relaunchTicket(2, "executing", { holder: "worker-dead", heartbeat: 20 }), relaunchTicket(1, "approved")];
  const rosterReads = (calls: RelaunchCall[]) => calls.filter((c) => c.method === "GET" && c.path === "/api/canvas/agents").length;

  await relaunchApi(tickets, async (calls) => {
    // No launch state: board_status reads no roster, so the Fleet's own read is the one.
    const quiet = await loadPaneBoard({ gateway: new Gateway({ apiUrl: "http://api.test" }), code: RELAUNCH_CODE, cwd: dirs.work, fleet: true });
    assert.equal(quiet.offline, false, quiet.boardError);
    assert.equal(rosterReads(calls), 1);
    assert.equal(quiet.fleet?.roster, true);
    assert.deepEqual(quiet.fleet?.agents.map((a) => a.name).sort(), ["main-orchestrator", "worker-dead"]);

    // A process that ended 12 minutes ago and left its ticket executing: board_status reads the roster for its `launched`
    // block, and the Fleet uses that answer. Before TDM-25 this was two requests.
    relaunchWriteState(dirs.env, [relaunchRow(2, "tdm-2-fake-dead")]);
    calls.length = 0;
    const gateway = new Gateway({ apiUrl: "http://api.test" });
    const busy = await loadPaneBoard({ gateway, code: RELAUNCH_CODE, cwd: dirs.work, fleet: true });
    assert.equal(busy.offline, false, busy.boardError);
    assert.equal(rosterReads(calls), 1, JSON.stringify(calls.map((c) => c.path)));
    assert.deepEqual(busy.fleet, quiet.fleet && { ...quiet.fleet, events: busy.fleet?.events ?? [] }, "the same Fleet as from a read of its own");
    assert.equal(busy.fleet?.roster, true);
    // board_status did read it, in that one request: its block names the agent the dead process was.
    const board = (await handleFacadeTool(gateway, "board_status", {})) as { launched?: Array<{ name: string; agent?: string; note?: string }> };
    assert.deepEqual(board.launched?.map((r) => [r.name, r.agent, r.note]), [
      ["tdm-2-fake-dead", "worker-dead", "exited without completing; its ticket stays executing, and another claim takes it over after about 15m with no heartbeat"],
    ]);

    // A second read of the same board: once again, not once per reader.
    calls.length = 0;
    await loadPaneBoard({ gateway, code: RELAUNCH_CODE, cwd: dirs.work, fleet: true });
    assert.equal(rosterReads(calls), 1);
    // Without the Fleet nothing asks beyond board_status's own read.
    calls.length = 0;
    const plain = await loadPaneBoard({ gateway, code: RELAUNCH_CODE, cwd: dirs.work });
    assert.equal(rosterReads(calls), 1);
    assert.equal(plain.fleet, undefined);
  });
});
