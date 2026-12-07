/**
 * TDM-49: agent_launch's `keep` form (launch/tool.ts `agentKeep`, keep/start.ts
 * and its routing in facade.ts).
 *
 *   - `keep` alone starts the keeper, which writes keep.json, and a second
 *     call answers `already_kept`
 *   - with `epic` the scope carries that epic's id, and `for` and `maxStarts`
 *     reach the keeper
 *   - the keeper's command line, its environment, keep.json and keep.log hold
 *     no session handle, and nothing of the caller
 *   - a keeper that ends before it wrote keep.json answers `keep_failed`
 *   - depth 1 answers `too_deep`, TANDEM_LAUNCH=0 answers `launch_off`, and
 *     `keep_with_task`, `bad_keep_args`, `not_registered`, `epic_not_found`
 *   - TDM-56: the HTTP gateway's command has no `keep` subcommand
 *     (keep/start.ts `canRunKeep`), so there the call answers
 *     `keep_unavailable` before the board is read, and nothing is started
 *
 * The keeper is a process of its own, so the fake API is a real HTTP server on
 * a loopback port, given to the keeper as API_URL. It throws on every write
 * but a registration. The board it serves has nothing ready, so a keeper
 * started here starts no worker: its one ticket is executing under somebody's
 * fresh claim, which holds the run open. No agent is started anywhere.
 *
 * `agentKeep` is called directly where a keeper is started, with the test's
 * own command in place of this gateway's (under `tsx --test` this process's
 * script is the test file): `src/index.ts` through the tsx loader for a real
 * keeper, or a script that prints what it was given. Every refusal that
 * starts nothing is asked through the facade. Every test ends the keeper it
 * started, also when an assertion fails.
 */
import "./vcs-default.js"; // TANDEM_VCS unset: After: lines hold a ticket back, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { handleFacadeTool, keepReads } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { Gateway } from "../src/gateway.js";
import { canRunKeep, keepArgv } from "../src/keep/start.js";
import { keepPath, keeperAlive, pidAlive, readKeep, type KeepFile } from "../src/keep/state.js";
import { keepLogPath } from "../src/keep/status.js";
import { launchStatePath, readLaunches } from "../src/launch/spawn.js";
import { AGENT_LAUNCH_TOOL, agentKeep, keepAsked, type AgentKeepAnswer, type KeepStartDeps } from "../src/launch/tool.js";
import { selfCommand } from "../src/pane/open.js";
import { FACADE_TOOLS } from "../src/server.js";
import { handleTool } from "../src/tools.js";

const KEEP49_CODE = "KEEP49AB";
/** Long and odd on purpose, so finding it anywhere the keeper could have put it means the session leaked. Each connect gets its own, numbered. */
const KEEP49_TOKEN = "jwt-TDM49-secret-token-0123456789abcdefghijklmnopqrstuvwxyz";
const KEEP49_PLANNER = "0a0a0a0a-1111-4222-8333-494949494949";
const KEEP49_KEEPER = "0d0d0d0d-1111-4222-8333-494949494949";

const keep49Uuid = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-494949494949`;

const KEEP49_EPIC = { id: keep49Uuid(900), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Cut the reel" } };

/** The board: nothing is ready. TDM-2 is executing under a claim taken just now, so a keeper has a run to keep and no worker to start. */
const keep49Tickets = () => [
  {
    id: keep49Uuid(2),
    kind: "action",
    type: "task",
    state: "executing",
    ticketId: "TDM-2",
    proposedBy: "agent:planner",
    createdAt: "2026-12-02T00:00:00Z",
    claimedBy: "worker-busy",
    claimedAt: new Date().toISOString(),
    payload: { title: "Ticket number 2", assignee: "agent", body: "Surface: file-2.ts\n\nDone when: it works.", epicId: KEEP49_EPIC.id },
  },
  { id: keep49Uuid(3), kind: "action", type: "task", state: "proposed", ticketId: "TDM-3", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Ticket number 3", assignee: "agent", body: "Surface: file-3.ts" } },
];

type Keep49Call = { method: string; path: string; token?: string; body?: Record<string, unknown> };

type Keep49Api = { url: string; calls: Keep49Call[]; tokens: string[] };

/** The fake API as an HTTP server, for one test. Every write but the auth handshake and a registration is a 500 and fails the test at its end. */
async function keep49Api(t: TestContext): Promise<Keep49Api> {
  const api: Keep49Api = { url: "", calls: [], tokens: [] };
  const tickets = keep49Tickets();
  const refused: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://api.test");
      const method = (req.method ?? "GET").toUpperCase();
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      api.calls.push({ method, path: `${url.pathname}${url.search}`, ...(token ? { token } : {}), ...(body ? { body } : {}) });
      const json = (answer: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(answer));
      };
      if (url.pathname === "/api/mcp/auth") {
        api.tokens.push(`${KEEP49_TOKEN}-${api.tokens.length + 1}`);
        return json({ token: api.tokens.at(-1), canvasId: "canvas-tdm49", canvasName: "Kept board", canvasCode: KEEP49_CODE });
      }
      if (url.pathname === "/api/canvas/agents" && method === "POST") {
        const name = String(body?.name ?? "");
        return json({ agentId: name.startsWith("keeper-") ? KEEP49_KEEPER : KEEP49_PLANNER, name }, 201);
      }
      if (method !== "GET") {
        refused.push(`${method} ${url.pathname}`);
        return json({ error: "read_only" }, 500);
      }
      if (url.pathname === "/api/canvas/state") {
        const agents = Object.fromEntries([KEEP49_PLANNER, KEEP49_KEEPER].map((id) => [id, { id, kind: "agent", role: "planner" }]));
        return json({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents } });
      }
      if (url.pathname === "/api/canvas/actions") {
        if (url.searchParams.get("type") === "epic") return json({ actions: [KEEP49_EPIC] });
        const state = url.searchParams.get("state");
        return json({ actions: tickets.filter((x) => !state || x.state === state) });
      }
      const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
      const hit = one ? tickets.find((x) => x.id === decodeURIComponent(one[1]) || x.ticketId === decodeURIComponent(one[1])) : undefined;
      return hit ? json({ action: hit }) : json({ error: "not_found", message: `nothing at ${url.pathname}` }, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(refused, [], "neither agent_launch nor a keeper writes to the board");
  });
  return api;
}

async function keep49Until<T>(what: string, read: () => T | undefined | false | null, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** End a keeper this test started: SIGTERM, which it answers by writing `stopped`, and SIGKILL when it does not go. */
async function keep49Stop(pid: number): Promise<void> {
  const send = (signal: NodeJS.Signals) => {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  };
  send("SIGTERM");
  for (const end = Date.now() + 5000; pidAlive(pid) && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  if (pidAlive(pid)) send("SIGKILL");
}

type Keep49Dirs = { data: string; work: string; env: Record<string, string | undefined> };

/**
 * A temp data dir, a temp folder the gateway "runs in" and the fake API's
 * address, all in this process's environment for one test: the keeper is
 * given this process's environment. When the test ends, the keeper keep.json
 * names is ended and everything is put back.
 */
function keep49Dirs(t: TestContext, api: Keep49Api): Keep49Dirs {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-keep-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-keep-work-")));
  const env = { TANDEM_DATA_DIR: data };
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so the keeper starts in it with no warning.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: KEEP49_CODE } } } }));
  const set: Record<string, string> = { TANDEM_DATA_DIR: data, TANDEM_VCS_REPO: work, API_URL: api.url };
  const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
  Object.assign(process.env, set);
  t.after(async () => {
    const keep = readKeep(KEEP49_CODE, env);
    if (keep && keep.pid !== process.pid && keeperAlive(keep)) await keep49Stop(keep.pid);
    await settleBoardNotes(); // the connect's note of this folder, before its dir goes
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [data, work]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { data, work, env };
}

/** Run with environment values set, and put them back. */
async function keep49WithEnv<T>(values: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** A gateway connected and registered as the main orchestrator, and its session handle. */
async function keep49Planner(api: Keep49Api): Promise<{ gw: Gateway; handle: string; token: string }> {
  const gw = new Gateway({ apiUrl: api.url, log: () => {} });
  const res = (await handleTool(gw, "canvas_connect", { code: KEEP49_CODE, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, KEEP49_PLANNER);
  const token = api.tokens.at(-1) as string;
  assert.ok(res.session.length > 200 && Buffer.from(res.session, "base64url").toString("utf8").includes(token), "the handle carries the session's token");
  return { gw, handle: res.session, token };
}

/** This gateway's command, for a test: `src/index.ts` through the tsx loader, as one process, so the keeper's pid is the started one's. */
const KEEP49_SELF = [process.execPath, "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, fileURLToPath(new URL("../src/index.ts", import.meta.url))];

/** In place of this gateway's command: prints the arguments, the folder and the whole environment it was given as one line of JSON, then ends. */
const KEEP49_DUMP = [process.execPath, "-e", "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), env: process.env }) + '\\n')", "--"];

/** The `keep` form as the facade calls it, with the test's command for the keeper. */
const keep49Start = (gw: Gateway, args: Record<string, unknown>, start: KeepStartDeps) => agentKeep(gw, args, keepReads(gw).launch, process.env, start);

/** The `keep` form the way a model calls it: through the facade, with its session handle among the arguments. */
const keep49Ask = (gw: Gateway, handle: string | undefined, args: Record<string, unknown>) =>
  handleFacadeTool(gw, "agent_launch", { ...args, ...(handle ? { session: handle } : {}) }) as Promise<AgentKeepAnswer>;

/** A refusal: `launched: false`, the code, a reason and a `_next`, and nothing else. */
function keep49Refused(answer: AgentKeepAnswer, refusal: string): { reason: string; _next: string } {
  assert.equal("launched" in answer && answer.launched, false, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "launched", "reason", "refusal"]);
  assert.equal("refusal" in answer && answer.refusal, refusal, JSON.stringify(answer));
  assert.ok(answer._next && "reason" in answer && answer.reason);
  return { reason: answer.reason, _next: answer._next };
}

/** A started keeper: `kept: true`, its pid, its log, its scope and a `_next`, and nothing else. */
function keep49Kept(answer: AgentKeepAnswer): { pid: number; log: string; scope: { epicId?: string }; _next: string } {
  assert.equal("kept" in answer && answer.kept, true, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "kept", "log", "pid", "scope"]);
  return answer as { pid: number; log: string; scope: { epicId?: string }; _next: string };
}

// ── The manifest ─────────────────────────────────────────────────────────────

test("agent_launch advertises `keep`, `for` and `maxStarts`, with one sentence on `keep` in its description", () => {
  const tool = FACADE_TOOLS.find((f) => f.name === "agent_launch");
  assert.ok(tool);
  assert.equal(tool.description, AGENT_LAUNCH_TOOL.description);
  assert.match(tool.description, /`keep: true` starts a keeper instead: it launches ready tickets, so your turn can end\./);
  assert.equal(tool.description.split("keep").length - 1, 2, "one sentence names it");
  const props = tool.inputSchema.properties as Record<string, { type: string; description: string }>;
  assert.deepEqual([props.keep.type, props.for.type, props.maxStarts.type], ["boolean", "string", "integer"]);
  assert.match(props.keep.description, /With `epic`: that epic's tickets only\. Not with `task`, `harness` or `model`\./);
  for (const name of ["for", "maxStarts"]) assert.match(props[name].description, /^With `keep`: /);
  assert.equal("required" in tool.inputSchema, false);

  // What makes a call the `keep` form.
  for (const yes of [true, "true", " TRUE "]) assert.equal(keepAsked({ keep: yes }), true, String(yes));
  for (const no of [undefined, false, "", "false", 0, 1, "yes"]) assert.equal(keepAsked({ keep: no }), false, String(no));
});

// ── A keeper is started ──────────────────────────────────────────────────────

test("`keep` alone starts the keeper, which writes keep.json; a second call answers already_kept; with `epic` the scope carries that epic's id", async (t) => {
  const api = await keep49Api(t);
  const dirs = keep49Dirs(t, api);
  const { gw, handle, token } = await keep49Planner(api);
  const start = { self: KEEP49_SELF, waitMs: 30_000 };
  const file = keepPath(KEEP49_CODE, dirs.env) as string;
  const log = keepLogPath(KEEP49_CODE, dirs.env) as string;

  // The whole board.
  const first = keep49Kept(await keep49Start(gw, { keep: true }, start));
  assert.deepEqual(first.scope, {});
  assert.equal(first.log, log);
  assert.match(first._next, /^The keeper runs on its own, with no agent session\. It starts a worker for each ready ticket of this board/);
  assert.match(first._next, /at most 3 times per ticket/);
  assert.match(first._next, /You may end your turn: the run goes on without you\. board_status shows the run/);
  assert.match(first._next, /Do NOT launch, claim or complete the tickets it keeps/);

  // keep.json is the keeper's own, and names the process that was started.
  const keep = JSON.parse(fs.readFileSync(file, "utf8")) as KeepFile;
  assert.equal(keep.pid, first.pid);
  assert.notEqual(keep.pid, process.pid);
  assert.deepEqual([keep.scope, keep.starts, keep.gaveUp, keep.stopped, keep.until], [{}, {}, [], undefined, undefined]);
  assert.equal(keeperAlive(keep), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);

  // It is not a launch row and takes no place under maxProcesses: keep.json is its record.
  assert.equal(fs.existsSync(launchStatePath(KEEP49_CODE, dirs.env) as string), false);
  assert.deepEqual(readLaunches(KEEP49_CODE, dirs.env), []);

  // It connected and registered by itself, as a planner under nobody, with a token of its own.
  const registered = api.calls.filter((c) => c.method === "POST" && c.path === "/api/canvas/agents");
  assert.equal(registered.length, 2);
  assert.match(String(registered[1].body?.name), /^keeper-[0-9a-f]{4}$/);
  assert.deepEqual([registered[1].body?.role, registered[1].body?.parentAgentId, registered[1].body?.agentId], ["planner", undefined, undefined]);
  assert.equal(api.tokens.length, 2);
  assert.deepEqual([registered[0].token, registered[1].token], [token, api.tokens[1]]);

  // Its own lines are in keep.log, after the line that says how it was started.
  const kept = await keep49Until("the keeper's first line", () => {
    const text = fs.readFileSync(log, "utf8");
    return text.includes(`keeping board ${KEEP49_CODE}, every epic`) ? text : undefined;
  });
  assert.match(kept, new RegExp(`^\\[tandem\\] \\S+ starting the keeper: keep --code ${KEEP49_CODE} --continue in ${dirs.work.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  assert.match(kept, /at most 3 starts per ticket\. State: /);

  // The caller's session is in neither file.
  for (const text of [fs.readFileSync(file, "utf8"), kept]) {
    for (const secret of [handle, token, handle.slice(0, 48), KEEP49_PLANNER]) assert.equal(text.includes(secret), false, `the keeper's files hold ${secret.slice(0, 16)}…`);
  }

  // A second call, directly and the way a model makes it: one keeper per board, and nothing is started.
  const requests = api.tokens.length;
  for (const again of [await keep49Start(gw, { keep: true }, start), await keep49Ask(gw, handle, { keep: true }), await keep49Ask(gw, handle, { keep: "true", epic: "reel" })]) {
    const refused = keep49Refused(again, "already_kept");
    assert.ok(refused.reason.includes(`Board ${KEEP49_CODE} already has a live keeper (pid ${first.pid}, started ${keep.startedAt}, for the whole board, last tick `), refused.reason);
    assert.match(refused._next, /^Do not start another\. That keeper goes on with no agent session, so you may end your turn: board_status shows the run/);
    assert.ok(refused._next.includes(log));
  }
  assert.equal(api.tokens.length, requests, "no second keeper connected");
  assert.equal((JSON.parse(fs.readFileSync(file, "utf8")) as KeepFile).pid, first.pid);

  // The owner stops it. Then one epic's keeper can be started, with its limits.
  await keep49Stop(first.pid);
  assert.equal(readKeep(KEEP49_CODE, dirs.env)?.stopped?.reason, "signal");

  const second = keep49Kept(await keep49Start(gw, { keep: true, epic: "reel", for: "2h", maxStarts: 2 }, start));
  assert.deepEqual(second.scope, { epicId: KEEP49_EPIC.id });
  assert.notEqual(second.pid, first.pid);
  assert.match(second._next, /each ready ticket of epic "Cut the reel" .* at most 2 times per ticket\. It stops by itself when nothing is ready and nothing is in flight, or after 2h/);
  const epicKeep = readKeep(KEEP49_CODE, dirs.env) as KeepFile;
  assert.deepEqual([epicKeep.pid, epicKeep.scope, epicKeep.stopped], [second.pid, { epicId: KEEP49_EPIC.id }, undefined]);
  const limit = Date.parse(epicKeep.until ?? "") - Date.parse(epicKeep.startedAt);
  assert.ok(Math.abs(limit - 2 * 3_600_000) < 60_000, `the run's limit is ${limit}ms`);
  const epicLog = await keep49Until("the second keeper's first line", () => {
    const text = fs.readFileSync(log, "utf8");
    return text.includes(`keeping board ${KEEP49_CODE}, epic "Cut the reel"`) ? text : undefined;
  });
  assert.ok(epicLog.includes(`starting the keeper: keep --code ${KEEP49_CODE} --epic ${KEEP49_EPIC.id} --for=2h --max-starts=2 --continue in `));
  assert.match(epicLog, /at most 2 starts per ticket, until /);
  assert.ok(epicLog.startsWith(kept), "keep.log is appended to, not replaced");
  // No child orchestrator was started for the epic, and no worker.
  assert.deepEqual(readLaunches(KEEP49_CODE, dirs.env), []);

  await keep49Stop(second.pid);
});

// ── What the keeper is given ─────────────────────────────────────────────────

test("the keeper's command line and environment hold no session handle and nothing of the caller, and a keeper that ends before it wrote keep.json answers keep_failed", async (t) => {
  const api = await keep49Api(t);
  const dirs = keep49Dirs(t, api);
  const { gw, handle, token } = await keep49Planner(api);
  const log = keepLogPath(KEEP49_CODE, dirs.env) as string;
  type Dump = { argv: string[]; cwd: string; env: Record<string, string> };
  const dumps = () =>
    fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith('{"argv"'))
      .map((line) => JSON.parse(line) as Dump);

  // The handle is among the arguments, as it is before the facade takes it off. A launched process's own settings are in this gateway's environment.
  const answer = await keep49WithEnv({ TANDEM_LAUNCH_DEPTH: "0", TANDEM_PARENT_AGENT_ID: KEEP49_PLANNER, TANDEM_LAUNCH_EPIC: "some-epic" }, () =>
    keep49Start(gw, { keep: true, for: "8h", maxStarts: "2", session: handle }, { self: KEEP49_DUMP })
  );
  const failed = keep49Refused(answer, "keep_failed");
  assert.match(failed.reason, /^The keeper process ended \(exit code 0\) before it wrote keep\.json\. Its last lines: "\{\\"argv\\":\[\\"keep\\"/);
  assert.ok(failed.reason.length < 600, "the log's last lines are cut");
  assert.ok(failed._next.startsWith(`No keeper is running. Its output is in ${log}. `), failed._next);
  assert.equal(readKeep(KEEP49_CODE, dirs.env), undefined);

  const [given] = dumps();
  assert.deepEqual(given.argv, ["keep", "--code", KEEP49_CODE, "--for=8h", "--max-starts=2", "--continue"]);
  assert.deepEqual(given.argv, keepArgv({ code: KEEP49_CODE, for: "8h", maxStarts: "2" }));
  assert.equal(given.cwd, dirs.work, "it starts in the folder this board is used from");
  assert.equal(given.env.TANDEM_DATA_DIR, dirs.data);
  assert.equal(given.env.API_URL, api.url);
  // Depth 0, under nobody, for no one epic's gateway: the keeper registers itself and can start workers.
  for (const name of ["TANDEM_LAUNCH_DEPTH", "TANDEM_PARENT_AGENT_ID", "TANDEM_LAUNCH_EPIC"]) assert.equal(name in given.env, false, name);

  // Not the handle, not the token inside it, no long piece of either, and not the caller's agent id.
  const everything = JSON.stringify(given);
  for (const secret of [handle, token, KEEP49_TOKEN, handle.slice(0, 48), handle.slice(-48), KEEP49_PLANNER]) {
    assert.equal(everything.includes(secret), false, `the keeper was given ${secret.slice(0, 16)}…`);
  }
  // No value in the environment is a handle of any session: every handle starts like this one.
  const handleStart = handle.slice(0, 12);
  assert.equal(handleStart, Buffer.from('{"token":').toString("base64url"));
  for (const [name, value] of Object.entries(given.env)) assert.equal(value.includes(handleStart), false, `${name} holds a session handle`);

  // With `epic`: its id, as the board has it, whatever piece of the title named it. No limits: none on the command line.
  keep49Refused(await keep49Start(gw, { keep: true, epic: "cut the" }, { self: KEEP49_DUMP }), "keep_failed");
  assert.deepEqual(dumps()[1].argv, ["keep", "--code", KEEP49_CODE, "--epic", KEEP49_EPIC.id, "--continue"]);

  // A command that cannot be started at all.
  const missing = keep49Refused(await keep49Start(gw, { keep: true }, { self: [path.join(dirs.data, "no-such-gateway")] }), "keep_failed");
  assert.match(missing.reason, /no-such-gateway could not be started: .*ENOENT/);
  assert.match(fs.readFileSync(log, "utf8"), /\[tandem\] .*no-such-gateway could not be started/);

  assert.equal(readKeep(KEEP49_CODE, dirs.env), undefined, "nothing here wrote keep.json");
  assert.deepEqual(readLaunches(KEEP49_CODE, dirs.env), []);
});

// ── Refusals that start nothing ──────────────────────────────────────────────

test("too_deep at depth 1, launch_off with TANDEM_LAUNCH=0, keep_with_task, bad_keep_args, not_registered and epic_not_found: each as data, and nothing is started", async (t) => {
  const api = await keep49Api(t);
  const dirs = keep49Dirs(t, api);
  const { gw, handle } = await keep49Planner(api);
  const reads = () => api.calls.filter((c) => c.method === "GET").length;

  // launch_off, before anything is read. Also for a session that is not connected.
  let before = reads();
  await keep49WithEnv({ TANDEM_LAUNCH: "0" }, async () => {
    const off = keep49Refused(await keep49Ask(gw, handle, { keep: true }), "launch_off");
    assert.match(off.reason, /TANDEM_LAUNCH=0/);
    assert.match(off._next, /Do not retry/);
    keep49Refused(await keep49Ask(new Gateway({ apiUrl: api.url, log: () => {} }), undefined, { keep: true, epic: "reel" }), "launch_off");
  });
  assert.equal(reads(), before);

  // too_deep: a child orchestrator (depth 1) and a worker (depth 2) start no keeper, with or without `epic`.
  for (const depth of ["1", "2"]) {
    await keep49WithEnv({ TANDEM_LAUNCH_DEPTH: depth }, async () => {
      for (const args of [{ keep: true }, { keep: true, epic: "reel" }]) {
        const deep = keep49Refused(await keep49Ask(gw, handle, args), "too_deep");
        assert.ok(deep.reason.startsWith(`This process is at launch depth ${depth}, and a keeper is started from depth 0 only`), deep.reason);
        assert.match(deep._next, /Do not retry/);
      }
    });
  }
  assert.equal(reads(), before, "refused before any read");

  // keep_with_task, whatever else is there.
  const both = keep49Refused(await keep49Ask(gw, handle, { keep: true, task: "TDM-2" }), "keep_with_task");
  assert.match(both.reason, /`keep` was given together with `task`/);
  assert.match(both._next, /`keep` alone for the whole board, or with `keep` and `epic`/);
  keep49Refused(await keep49Ask(gw, handle, { keep: true, task: "TDM-2", epic: "reel" }), "keep_with_task");

  // bad_keep_args: a harness or a model, and limits the command's own parser refuses.
  for (const args of [{ harness: "codex" }, { model: "sonnet" }, { harness: "claude", model: "opus" }]) {
    assert.match(keep49Refused(await keep49Ask(gw, handle, { keep: true, ...args }), "bad_keep_args").reason, /`harness` and `model` do not go with `keep`/);
  }
  const wrong: Array<[Record<string, unknown>, RegExp]> = [
    [{ for: "soon" }, /--for takes a duration like 30s, 90m or 8h, not "soon"/],
    [{ for: "--once" }, /--for takes a duration/],
    [{ for: 0 }, /--for takes a duration/],
    [{ for: true }, /`for` is neither text nor a number/],
    [{ maxStarts: 0 }, /--max-starts takes a whole number of 1 or more, not "0"/],
    [{ maxStarts: 2.5 }, /--max-starts takes a whole number of 1 or more, not "2\.5"/],
    [{ maxStarts: "many" }, /--max-starts takes a whole number/],
    [{ maxStarts: { n: 2 } }, /`maxStarts` is neither text nor a number/],
  ];
  for (const [args, said] of wrong) assert.match(keep49Refused(await keep49Ask(gw, handle, { keep: true, ...args }), "bad_keep_args").reason, said, JSON.stringify(args));
  assert.equal(reads(), before, "all of these are refused before any read");
  // And a keeper's limits on a call that starts no keeper are not dropped without a word.
  for (const args of [{ task: "TDM-2", for: "8h" }, { epic: "reel", maxStarts: 2 }, { keep: false, task: "TDM-2", maxStarts: 2 }]) {
    assert.match(keep49Refused(await keep49Ask(gw, handle, args), "bad_keep_args").reason, /this call has no `keep`/);
  }

  // not_registered, as for a worker: not connected, and connected without a role.
  const cold = keep49Refused(await keep49Ask(new Gateway({ apiUrl: api.url, log: () => {} }), undefined, { keep: true }), "not_registered");
  assert.match(cold.reason, /not connected/);
  const anonymous = new Gateway({ apiUrl: api.url, log: () => {} });
  const connected = (await handleTool(anonymous, "canvas_connect", { code: KEEP49_CODE })) as { session: string };
  assert.match(keep49Refused(await keep49Ask(anonymous, connected.session, { keep: true }), "not_registered").reason, /no agent id/);

  // epic_not_found, as for a child orchestrator.
  before = reads();
  const lost = keep49Refused(await keep49Ask(gw, handle, { keep: true, epic: "no such epic" }), "epic_not_found");
  assert.match(lost.reason, /No epic here matches "no such epic"\. The epics on this board: "Cut the reel"/);
  assert.ok(reads() > before);

  // Nothing was started, and nothing was written for a keeper.
  assert.equal(readKeep(KEEP49_CODE, dirs.env), undefined);
  assert.equal(fs.existsSync(keepLogPath(KEEP49_CODE, dirs.env) as string), false);
  assert.deepEqual(readLaunches(KEEP49_CODE, dirs.env), []);
  assert.equal(api.tokens.length, 2, "the two connects of this test, and no keeper's");
});

// ── TDM-56: the HTTP gateway starts no keeper ────────────────────────────────

test("TDM-56: canRunKeep is false for the HTTP gateway's entry only, so the stdio entry, the bins and `tdm` still start a keeper", () => {
  const node = process.execPath;
  // What `selfCommand` answers under each way this package is started.
  for (const script of [
    "/srv/app/dist/index.js",
    "/srv/app/dist/tdm.js",
    "/srv/app/src/index.ts",
    "/srv/app/src/tdm.ts",
    "/opt/homebrew/bin/tdmcli",
    "/opt/homebrew/bin/tdm",
    "/home/u/.npm/_npx/0a1b/node_modules/.bin/tdmcli",
    "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\tdmcli\\dist\\index.js",
    "/srv/http/dist/index.js", // a folder's name is not the script's
    "/srv/app/dist/http-surface.js",
  ]) {
    assert.equal(canRunKeep(selfCommand(node, script)), true, script);
  }
  // No script known: `selfCommand` answers the bare `tdmcli`, which has the subcommand.
  assert.equal(canRunKeep(["tdmcli"]), true);
  assert.equal(canRunKeep([]), true);

  // http.js takes no subcommand: `http.js keep` would be a second HTTP server.
  for (const script of ["/srv/app/dist/http.js", "/srv/app/src/http.ts", "dist/http.js", "http.js", "/srv/app/dist/http.mjs", "C:\\srv\\tandem\\dist\\HTTP.JS"]) {
    assert.equal(canRunKeep(selfCommand(node, script)), false, script);
  }

  // This process, under the test runner, and the commands the tests above start a keeper with.
  assert.equal(canRunKeep(selfCommand()), true);
  for (const self of [KEEP49_SELF, KEEP49_DUMP]) assert.equal(canRunKeep(self), true);
});

test("TDM-56: on the HTTP gateway with TANDEM_LAUNCH=1, `keep` answers keep_unavailable before the board is read, and nothing is started", async (t) => {
  const api = await keep49Api(t);
  const dirs = keep49Dirs(t, api);
  const { gw, handle } = await keep49Planner(api);
  const reads = () => api.calls.filter((c) => c.method === "GET").length;

  // The HTTP gateway's command: a script named http.js. Run with anything after it, it leaves a file behind.
  const dist = path.join(dirs.data, "dist");
  fs.mkdirSync(dist);
  const script = path.join(dist, "http.js");
  const ran = path.join(dirs.data, "http-was-started");
  fs.writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" "));\n`);
  const self = selfCommand(process.execPath, script);

  const unavailable = (answer: AgentKeepAnswer) => {
    const refused = keep49Refused(answer, "keep_unavailable");
    assert.equal(refused.reason, "This is the HTTP gateway, and its command has no `keep` subcommand, so it cannot start a keeper. A keeper is started on the machine that runs the agents, with `tdm keep`.");
    assert.match(refused._next, /^Do not retry: no argument changes it\. Tell the user to run `tdm keep` on the machine that runs the agents/);
    assert.match(refused._next, /launch ready tickets yourself with `task`, or dispatch with your harness's own subagents/);
    // Nothing of the host is in the answer: an HTTP gateway's clients are on other machines.
    assert.equal(JSON.stringify(answer).includes(dirs.data), false);
  };

  const before = reads();
  const calls = api.calls.length;
  await keep49WithEnv({ TANDEM_LAUNCH: "1" }, async () => {
    // Asked with the gateway's command, for the board, for one epic, with limits, and with arguments another refusal would name.
    for (const args of [{ keep: true }, { keep: true, epic: "reel" }, { keep: true, for: "8h", maxStarts: 2 }, { keep: true, task: "TDM-2" }, { keep: true, harness: "codex" }, { keep: true, epic: "no such epic" }]) {
      unavailable(await keep49Start(gw, args, { self, waitMs: 200 }));
    }
    // Not connected: still this refusal, since no keeper can be started from here by anybody.
    unavailable(await agentKeep(new Gateway({ apiUrl: api.url, log: () => {} }), { keep: true }, keepReads(gw).launch, process.env, { self }));

    // The way a model calls it, in a process whose own script is http.js: the facade asks `selfCommand`.
    const own = process.argv[1];
    process.argv[1] = script;
    try {
      unavailable(await keep49Ask(gw, handle, { keep: true }));
      unavailable(await keep49Ask(gw, handle, { keep: "true", epic: "reel", maxStarts: 2 }));
    } finally {
      process.argv[1] = own;
    }
  });
  assert.equal(reads(), before, "refused before any read");
  assert.equal(api.calls.length, calls, "and before any write");

  // launch_off and too_deep come first, as for every form.
  keep49Refused(await keep49WithEnv({ TANDEM_LAUNCH: "http" }, () => keep49Start(gw, { keep: true }, { self })), "launch_off");
  keep49Refused(await keep49WithEnv({ TANDEM_LAUNCH: "1", TANDEM_LAUNCH_DEPTH: "1" }, () => keep49Start(gw, { keep: true }, { self })), "too_deep");

  // Nothing was started: the script never ran, and no keeper file or launch row was written.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fs.existsSync(ran), false, "http.js was started");
  assert.equal(readKeep(KEEP49_CODE, dirs.env), undefined);
  assert.equal(fs.existsSync(keepLogPath(KEEP49_CODE, dirs.env) as string), false);
  assert.deepEqual(readLaunches(KEEP49_CODE, dirs.env), []);
  assert.equal(api.tokens.length, 1, "the one connect of this test, and no keeper's");
});
