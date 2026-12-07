/**
 * TDM-126: agent_launch starts a process in the board's own repo
 * (launch/board-folder.ts `boardFolder`, used by launch/tool.ts).
 *
 * A folder is wired to a board when its `.mcp.json` names the board's code as
 * TANDEM_CANVAS_CODE, as `tdmcli init` writes it. The four cases:
 *   1. the launch folder is wired: nothing changes
 *   2. exactly one other folder the board is used from is wired: the process
 *      starts there, and the answer says so (`folder`, a line in `_next`)
 *   3. none is: the launch folder, and a `warning`
 *   4. several are: the launch folder, and a `warning` naming them
 * and the keeper (`agent_launch` with `keep`) starts by the same choice.
 *
 * Every folder is a temp folder, and folders.json is the one in a temp
 * TANDEM_DATA_DIR, so neither ~/.tandem nor a real repo is read. No network:
 * fetch is a fake API. No agent is started: the harness is a node script that
 * prints the folder it started in and its TANDEM_VCS_REPO, and so is the
 * keeper's command.
 */
import "./vcs-default.js"; // TANDEM_VCS unset, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { handleFacadeTool, keepReads } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { Gateway } from "../src/gateway.js";
import { keepLogPath } from "../src/keep/status.js";
import { boardFolder, wiredCode } from "../src/launch/board-folder.js";
import { harnessesPath } from "../src/launch/harness.js";
import { readLaunches } from "../src/launch/spawn.js";
import { agentKeep, type AgentKeepAnswer } from "../src/launch/tool.js";
import { handleTool } from "../src/tools.js";

const CODE_TDM126 = "WIRE126A";
const OTHER_CODE_TDM126 = "ELSE126B";
const PLANNER_TDM126 = "0a0a0a0a-1111-4222-8333-126126126126";

const TICKET_TDM126 = {
  id: "00000001-aaaa-4bbb-8ccc-126126126126",
  kind: "action",
  type: "task",
  state: "approved",
  ticketId: "TDM-1",
  proposedBy: "agent:planner",
  createdAt: "2026-12-07T00:00:00Z",
  payload: { title: "Ticket number 1", assignee: "agent", body: "Surface: file-1.ts\n\nDone when: it works." },
};

const jsonTdm126 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner and one ready ticket. It refuses every write but the registration. */
async function withApiTdm126<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/mcp/auth") return jsonTdm126({ token: "jwt-tdm126", canvasId: "canvas-tdm126", canvasName: "Wired board", canvasCode: CODE_TDM126 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm126({ agentId: PLANNER_TDM126, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`agent_launch must only read the board, but it sent ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") {
      return jsonTdm126({ type: "state", canvas: { approvalPolicy: "auto" }, state: { agents: { [PLANNER_TDM126]: { id: PLANNER_TDM126, kind: "agent", role: "planner" } } } });
    }
    if (url.pathname === "/api/canvas/actions") return jsonTdm126({ actions: url.searchParams.get("type") === "epic" ? [] : [TICKET_TDM126] });
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one && [TICKET_TDM126.id, TICKET_TDM126.ticketId].includes(decodeURIComponent(one[1]))) return jsonTdm126({ action: TICKET_TDM126 });
    return jsonTdm126({ error: "task_not_found", message: `nothing at ${url.pathname}` }, 404);
  }) as typeof globalThis.fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

/** Prints the folder it started in and its TANDEM_VCS_REPO as one line of JSON, then ends. */
const WHERE_SCRIPT_TDM126 = "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), repo: process.env.TANDEM_VCS_REPO ?? null }) + '\\n')";

type PlaceTdm126 = {
  data: string;
  /** The folder the gateway runs in. */
  launch: string;
  /** Other folders, made on demand. */
  folder(name: string): string;
  env: Record<string, string | undefined>;
};

/**
 * A temp data dir with harnesses.json (the `where` harness), a temp launch
 * folder set as TANDEM_VCS_REPO, and room for other folders. Put back and
 * removed when the test ends.
 */
function placeTdm126(t: TestContext): PlaceTdm126 {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-board-folder-")));
  const data = path.join(parent, "data");
  const launch = path.join(parent, "launch-here");
  fs.mkdirSync(data);
  fs.mkdirSync(launch);
  const env = { TANDEM_DATA_DIR: data };
  fs.writeFileSync(harnessesPath(env), JSON.stringify({ harnesses: { where: { command: process.execPath, args: ["-e", WHERE_SCRIPT_TDM126, "--", "{prompt}"] } } }));
  const before = { TANDEM_DATA_DIR: process.env.TANDEM_DATA_DIR, TANDEM_VCS_REPO: process.env.TANDEM_VCS_REPO };
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = launch;
  t.after(async () => {
    await settleBoardNotes(); // the connect's note of the launch folder, before its dir goes
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(parent, { recursive: true, force: true });
  });
  const folder = (name: string) => {
    const dir = path.join(parent, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { data, launch, folder, env };
}

/** `dir`'s .mcp.json, as `tdmcli init` writes it, naming `code`. */
function wireTdm126(dir: string, code: string) {
  const config = { mcpServers: { tandem: { command: "npx", args: ["-y", "tdmcli"], env: { TANDEM_CANVAS_CODE: code } } } };
  fs.writeFileSync(path.join(dir, ".mcp.json"), `${JSON.stringify(config, null, 2)}\n`);
}

/** folders.json, saying the board was used from each of `roots`. */
function usedFromTdm126(place: PlaceTdm126, roots: Array<[string, string]>) {
  const boards = roots.map(([root, code], i) => ({ root, code, name: "Wired board", lastUsed: new Date(Date.UTC(2026, 11, 7, 0, i)).toISOString() }));
  fs.writeFileSync(path.join(place.data, "folders.json"), JSON.stringify({ boards }));
}

type LaunchedTdm126 = { launched: boolean; refusal?: string; reason?: string; _next?: string; log?: string; folder?: string; warning?: string; name?: string };

/** Connect as the main orchestrator and launch TDM-1 in the `where` harness, the way a model calls it. */
async function launchTdm126(): Promise<LaunchedTdm126> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const connected = (await handleTool(gw, "canvas_connect", { code: CODE_TDM126, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(connected.agentId, PLANNER_TDM126);
  return (await handleFacadeTool(gw, "agent_launch", { task: "TDM-1", harness: "where", session: connected.session })) as LaunchedTdm126;
}

async function untilTdm126<T>(what: string, read: () => T | undefined | false | null, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Where the launched script says it started. */
async function whereTdm126(log: string): Promise<{ cwd: string; repo: string | null }> {
  const line = await untilTdm126("the script's line", () =>
    fs
      .readFileSync(log, "utf8")
      .split("\n")
      .find((l) => l.startsWith('{"argv"'))
  );
  const got = JSON.parse(line) as { cwd: string; repo: string | null };
  return { cwd: fs.realpathSync(got.cwd), repo: got.repo };
}

const keysTdm126 = (answer: object) => Object.keys(answer).sort();

// ── The four cases ───────────────────────────────────────────────────────────

test("1. the launch folder is wired to the board: it starts there, and the answer is as before", async (t) => {
  const place = placeTdm126(t);
  wireTdm126(place.launch, CODE_TDM126.toLowerCase()); // the code is compared without case
  // Another folder wired to the same board changes nothing: the launch folder is looked at first.
  const other = place.folder("also-wired");
  wireTdm126(other, CODE_TDM126);
  usedFromTdm126(place, [[other, CODE_TDM126]]);

  await withApiTdm126(async () => {
    const answer = await launchTdm126();
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(keysTdm126(answer), ["_next", "harness", "launched", "log", "name", "pid", "ticketId"]);
    assert.match(answer._next ?? "", /^The worker runs on its own/);
    assert.deepEqual(await whereTdm126(answer.log as string), { cwd: place.launch, repo: place.launch });
    assert.equal(readLaunches(CODE_TDM126, place.env)[0].cwd, place.launch);
  });
});

test("2. exactly one other folder is wired: it starts there, and `folder` and `_next` say so", async (t) => {
  const place = placeTdm126(t);
  // The launch folder is wired to another board; the board's own repo is elsewhere.
  wireTdm126(place.launch, OTHER_CODE_TDM126);
  const repo = place.folder("cut-sheet");
  wireTdm126(repo, CODE_TDM126);
  const unwired = place.folder("used-but-not-wired");
  usedFromTdm126(place, [
    [repo, CODE_TDM126],
    [unwired, CODE_TDM126],
    [place.folder("another-board"), OTHER_CODE_TDM126],
  ]);

  await withApiTdm126(async () => {
    const answer = await launchTdm126();
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(keysTdm126(answer), ["_next", "folder", "harness", "launched", "log", "name", "pid", "ticketId"]);
    assert.equal(answer.folder, repo);
    assert.ok(
      answer._next?.startsWith(`The process starts in ${repo}, the board's repo (its .mcp.json names ${CODE_TDM126}), not in ${place.launch}, where this session runs. The worker runs on its own`),
      answer._next
    );
    // The process starts there, and its own gateway is told that folder, not the launch folder.
    assert.deepEqual(await whereTdm126(answer.log as string), { cwd: repo, repo });
    assert.equal(readLaunches(CODE_TDM126, place.env)[0].cwd, repo);
  });
});

test("3. no folder is wired: the launch folder, with a warning", async (t) => {
  const place = placeTdm126(t);
  // Used from another folder, whose .mcp.json names another board; and from one with a .mcp.json that is not JSON.
  const elsewhere = place.folder("elsewhere");
  wireTdm126(elsewhere, OTHER_CODE_TDM126);
  const broken = place.folder("broken");
  fs.writeFileSync(path.join(broken, ".mcp.json"), "{ not json");
  usedFromTdm126(place, [
    [elsewhere, CODE_TDM126],
    [broken, CODE_TDM126],
    [path.join(place.data, "gone"), CODE_TDM126],
  ]);

  await withApiTdm126(async () => {
    const answer = await launchTdm126();
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(keysTdm126(answer), ["_next", "harness", "launched", "log", "name", "pid", "ticketId", "warning"]);
    assert.equal(
      answer.warning,
      `Board ${CODE_TDM126} is not wired to this folder: no .mcp.json in ${place.launch}, or in a folder the board is used from, names it as TANDEM_CANVAS_CODE. ` +
        `The process starts in ${place.launch}, as before. If the board's repo is another folder, \`tdmcli init --code ${CODE_TDM126}\` there wires it.`
    );
    assert.match(answer._next ?? "", /^The worker runs on its own/);
    assert.deepEqual(await whereTdm126(answer.log as string), { cwd: place.launch, repo: place.launch });
  });
});

test("4. several folders are wired: the launch folder, with a warning that names them", async (t) => {
  const place = placeTdm126(t);
  const a = place.folder("repo-a");
  const b = place.folder("repo-b");
  wireTdm126(a, CODE_TDM126);
  wireTdm126(b, CODE_TDM126);
  usedFromTdm126(place, [
    [a, CODE_TDM126],
    [b, CODE_TDM126.toLowerCase()],
    [a, CODE_TDM126], // the same folder twice counts once
  ]);

  await withApiTdm126(async () => {
    const answer = await launchTdm126();
    assert.equal(answer.launched, true, JSON.stringify(answer));
    assert.deepEqual(keysTdm126(answer), ["_next", "harness", "launched", "log", "name", "pid", "ticketId", "warning"]);
    assert.ok(answer.warning?.startsWith(`Board ${CODE_TDM126} is not wired to this folder, and 2 other folders are: `), answer.warning);
    assert.ok(answer.warning?.includes(a) && answer.warning.includes(b), answer.warning);
    assert.ok(answer.warning?.endsWith(`The process starts in ${place.launch}, as before. A session started in the board's repo launches there.`), answer.warning);
    assert.deepEqual(await whereTdm126(answer.log as string), { cwd: place.launch, repo: place.launch });
  });
});

// ── The keeper and the choice itself ─────────────────────────────────────────

test("the keeper starts by the same choice: in the one other wired folder, and the answer says so", async (t) => {
  const place = placeTdm126(t);
  const repo = place.folder("board-repo");
  wireTdm126(repo, CODE_TDM126);
  usedFromTdm126(place, [[repo, CODE_TDM126]]);

  await withApiTdm126(async () => {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    await handleTool(gw, "canvas_connect", { code: CODE_TDM126, role: "planner", name: "main-orchestrator" });
    // In place of this gateway's command: the script that prints where it started. It ends before writing keep.json.
    const self = [process.execPath, "-e", WHERE_SCRIPT_TDM126, "--"];
    const answer = (await agentKeep(gw, { keep: true }, keepReads(gw).launch, process.env, { self })) as AgentKeepAnswer & { reason?: string };
    assert.equal("refusal" in answer && answer.refusal, "keep_failed", JSON.stringify(answer));
    assert.deepEqual(await whereTdm126(keepLogPath(CODE_TDM126, place.env) as string), { cwd: repo, repo });
  });
});

test("boardFolder: the launch folder counts when a folder above it is wired, and a nearer .mcp.json for another board stops the walk", async (t) => {
  const place = placeTdm126(t);
  const top = place.folder("workspace");
  wireTdm126(top, CODE_TDM126);
  const inner = place.folder("workspace/service");
  assert.deepEqual(await boardFolder(CODE_TDM126, inner, place.env), { cwd: inner });
  // The folder the gateway runs in may be below the root it is recorded for.
  assert.deepEqual(await boardFolder(CODE_TDM126, place.launch, place.env, inner), { cwd: place.launch });

  wireTdm126(inner, OTHER_CODE_TDM126);
  assert.equal(wiredCode(inner), OTHER_CODE_TDM126);
  const got = await boardFolder(CODE_TDM126, inner, place.env);
  assert.equal(got.cwd, inner);
  assert.match(got.warning ?? "", /is not wired to this folder/);
  assert.equal(wiredCode(place.folder("no-config")), undefined);
});
