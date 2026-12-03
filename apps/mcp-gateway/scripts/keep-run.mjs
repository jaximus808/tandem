#!/usr/bin/env node
// One repeatable run of the keeper (`tandem-mcp keep`, src/keep/) in which a
// worker is killed mid-ticket and the keeper starts that ticket again.
// docs/LAUNCH.md, "Keeping a run going", describes what it shows.
//
//   pnpm --filter ./apps/mcp-gateway build
//   node apps/mcp-gateway/scripts/keep-run.mjs [--binary PATH]
//
// What runs, all of it real except the agent:
//   - a Tandem server, built from this checkout's apps/api into the temp
//     folder (`go build`; `--binary PATH` or TANDEM_RUN_BINARY copies a built
//     one in its place), on a free port with its own data dir;
//   - the built gateway (dist/index.js) as a planner's MCP server: it makes
//     the board and proposes one epic of three tickets, which this script
//     then approves as the board's local owner;
//   - the built gateway as the keeper: `dist/index.js keep --code <CODE>`;
//   - a fake harness, defined in `harnesses.json` in the temp data dir. Its
//     command is this same file with `--worker`. That worker is no agent: it
//     starts the Tandem MCP server it was given on its command line, as an
//     agent CLI would, and calls canvas_connect, task_claim, task_progress
//     and task_complete through it.
//
// The first worker for the second ticket claims it, reports progress once and
// then waits. This script kills it with SIGKILL. The keeper starts a second
// worker for that ticket once the claim is a minute past the lease.
//
// The lease. A claim can be taken over after 15 minutes without a heartbeat,
// and two programs each have that number. This run turns both down to 1:
//   - the server's, with CLAIM_TTL_MINUTES=1 in the server's environment
//     (whole minutes; 1 is the least that still expires);
//   - the gateway's, with TANDEM_CLAIM_LEASE_MINUTES=1 in the keeper's
//     environment (src/facade.ts, where the 15 is defined).
// The two are equal, as the two 15s are. The gateway counts a claim's age in
// whole minutes, rounded, so it calls this claim stale after 30 seconds, and
// the server refuses a new worker's claim until 60. The keeper does not start
// the ticket again then: it waits one whole minute past the lease as the
// gateway counts (src/keep/decide.ts), which is when the claim is 90 seconds
// old, and the server accepts that. So the run takes about 100 seconds,
// nearly all of it that wait.
//
// Everything is under one temp folder this script makes and removes, also when
// a step fails: the server binary, its data dir, a home folder, the launch
// state and every log. It never uses port 7891 or 7899, never the real
// ~/.tandem, and never a board it did not make. It signals only processes it
// started or that its own keeper started, and checks each one's command line
// first. The temp `harnesses.json` also replaces the built-in `claude` and
// `codex` harnesses with the fake one, so no step of this run can start a real
// agent.
//
// Exit codes: 0 every check matched; 1 a check did not match (the keeper's
// output and the workers' logs are printed); 2 usage; 3 the built gateway, its
// dependencies or the server binary is missing; 4 refused for safety (port or
// data dir); 5 the server did not start or stop.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const PKG = path.resolve(HERE, "..");
const REPO = path.resolve(PKG, "..", "..");
const GATEWAY = path.join(PKG, "dist", "index.js");
const FORBIDDEN_PORTS = new Set([7891, 7899]);
/** The owner's working board. A fresh server cannot hold it, and this run stops if its board has that code all the same. */
const NOT_THIS_BOARD = "MRH2JLK8";

const SERVER_LEASE_MINUTES = 1;
/** Equal to the server's. */
const GATEWAY_LEASE_MINUTES = 1;
/** The whole minutes past the lease the keeper waits before it starts a ticket again (src/keep/decide.ts KEEP_LEASE_WAIT_MINUTES). */
const KEEPER_WAIT_MINUTES = 1;
/** The keeper's own time limit: a run that goes wrong ends by itself with `time_up`, which this script reports as a failure. */
const KEEP_FOR = "3m";
const KEEP_INTERVAL = "2s";
/** This script's limit on the whole keeper run, in ms. Past it the keeper is stopped. */
const RUN_LIMIT_MS = 170_000;

const say = (s = "") => process.stdout.write(`${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One MCP client on a stdio server. `call` answers with the tool's JSON. */
async function mcpClient(entry, cwd, name) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name, version: "0" });
  // The SDK passes on HOME, PATH and a few more, then `env` on top. No terminal variable is among them, and the pane is turned off as well.
  await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...entry.env, TANDEM_PANE_AUTO: "0" }, cwd, stderr: "ignore" }));
  let session;
  return {
    async call(tool, args = {}) {
      const res = await client.callTool({ name: tool, arguments: { ...(session ? { session } : {}), ...args } });
      const text = res.content?.[0]?.text ?? "";
      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new Error(`${tool} answered text that is not JSON: ${text.slice(0, 300)}`);
      }
      if (res.isError) throw new Error(`${tool} failed: ${answer?.error ?? text.slice(0, 300)}`);
      if (typeof answer?.session === "string") session = answer.session;
      return answer;
    },
    close: () => client.close().catch(() => {}),
  };
}

// ── The fake worker: `keep-run.mjs --worker <run dir> <mcp json> <prompt>` ───

async function workerMain([runDir, mcpJson, prompt]) {
  const log = (s) => say(`[fake worker ${process.pid}] ${s}`);
  // What an agent reads in its prompt, read here by pattern (launch/harness.ts `workerPrompt`, facade.ts `buildHandoff`).
  const code = /canvas_connect with code "([A-Za-z0-9]{8})"/.exec(prompt ?? "")?.[1];
  const parentAgentId = /parentAgentId "([0-9a-f-]{36})"/.exec(prompt ?? "")?.[1];
  const taskId = /task_claim id "([0-9a-f-]{36})"/.exec(prompt ?? "")?.[1];
  let entry;
  try {
    entry = JSON.parse(mcpJson).mcpServers.tandem;
  } catch {
    entry = undefined;
  }
  if (!runDir || !entry?.command || !code || !parentAgentId || !taskId) {
    log(`the command line was not what the fake harness expects: board ${code}, parent ${parentAgentId}, task ${taskId}, MCP entry ${entry ? "read" : "not read"}`);
    return 2;
  }
  const takeover = /It is already `executing`, under a claim whose holder/.test(prompt);
  log(`started for task ${taskId} on board ${code}${takeover ? " (the prompt says the ticket was left executing)" : ""}`);

  const tandem = await mcpClient(entry, process.cwd(), "keep-run-fake-worker");
  try {
    const connected = await tandem.call("canvas_connect", { code, role: "executor", name: `fake-worker-${process.pid}`, parentAgentId });
    if (!connected.agentId) {
      log(`canvas_connect did not register this worker: ${JSON.stringify(connected.agent ?? connected)}`);
      return 1;
    }
    const claim = await tandem.call("task_claim", { id: taskId });
    if (!claim.claimed) {
      log(`task_claim answered claimed:false (held by ${JSON.stringify(claim.claimedBy ?? "?")}), so this worker stops without working`);
      return 1;
    }
    log(`claimed ${claim.ticketId} as ${connected.name}`);

    const kill = JSON.parse(fs.readFileSync(path.join(runDir, "kill.json"), "utf8"));
    if (kill.taskId === taskId && !fs.existsSync(path.join(runDir, "killed.json"))) {
      await tandem.call("task_progress", { id: taskId, note: "First worker: began the work." });
      fs.writeFileSync(path.join(runDir, "claimed.json"), JSON.stringify({ pid: process.pid, taskId, ticketId: claim.ticketId }));
      log("holding the claim and working; this is the worker the run kills");
      await new Promise(() => setInterval(() => {}, 60_000));
    }

    await tandem.call("task_progress", { id: taskId, note: takeover ? "Second worker: went on from the first worker's note." : "Did the work." });
    const done = await tandem.call("task_complete", { id: taskId, result: `Completed by the fake worker ${connected.name}${takeover ? ", started after the first worker was killed" : ""}.` });
    const state = done.state ?? done.action?.state;
    if (done.completed === false || state !== "done") {
      log(`task_complete did not finish the ticket: ${JSON.stringify(done).slice(0, 400)}`);
      return 1;
    }
    log(`completed ${claim.ticketId}`);
    return 0;
  } finally {
    await tandem.close();
  }
}

// ── The run ──────────────────────────────────────────────────────────────────

function usage(code, problem) {
  if (problem) process.stderr.write(`keep-run: ${problem}\n`);
  say("Usage: node scripts/keep-run.mjs [--binary PATH]");
  say("  --binary PATH   A built Tandem server to copy and run. Default: `go build` of this checkout's apps/api.");
  process.exit(code);
}

function args(argv) {
  const out = { binary: process.env.TANDEM_RUN_BINARY };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--binary") {
      out.binary = argv[++i];
      if (!out.binary) usage(2, "--binary needs a value");
    } else if (a === "--help" || a === "-h") usage(0);
    else usage(2, `unknown argument ${a}`);
  }
  return out;
}

const real = (p) => fs.realpathSync(p);
const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    // No host: every interface, as the server listens.
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, () => srv.close(() => resolve(true)));
  });
}

async function waitForServer(url, child, ms = 20_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) return undefined;
    try {
      const res = await fetch(`${url}/api/config`);
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return undefined;
}

/** `ps` for one pid: its command line and its process group, or undefined when it is gone. */
function processOf(pid) {
  try {
    const line = execFileSync("ps", ["-p", String(pid), "-o", "pgid=,command="], { encoding: "utf8" }).trim();
    const m = /^(\d+)\s+(.*)$/s.exec(line);
    return m ? { pgid: Number(m[1]), command: m[2] } : undefined;
  } catch {
    return undefined;
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};

async function main() {
  const opts = args(process.argv.slice(2));
  if (!fs.existsSync(GATEWAY)) {
    process.stderr.write(`keep-run: no built gateway at ${GATEWAY}. Run \`pnpm --filter ./apps/mcp-gateway build\` first.\n`);
    process.exit(3);
  }
  if (!fs.existsSync(path.join(PKG, "node_modules", "@modelcontextprotocol", "sdk"))) {
    process.stderr.write("keep-run: the gateway's dependencies are not installed. Run `pnpm install --frozen-lockfile --filter ./apps/mcp-gateway...` first.\n");
    process.exit(3);
  }

  // Checked before anything is made: the data dir is in the temp folder, never under the real home.
  const tmpRoot = real(os.tmpdir());
  if (inside(tmpRoot, real(os.homedir()))) {
    process.stderr.write(`keep-run: refusing: the temp folder ${tmpRoot} is under the home folder, so the data dir would be too. Set TMPDIR elsewhere.\n`);
    process.exit(4);
  }
  const tmp = real(fs.mkdtempSync(path.join(tmpRoot, "tandem-keeprun-")));
  const dataDir = path.join(tmp, "data");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  const runDir = path.join(tmp, "run");
  const bin = path.join(tmp, "bin", "tandem");
  for (const dir of [dataDir, path.join(home, ".claude"), work, runDir, path.dirname(bin)]) fs.mkdirSync(dir, { recursive: true });

  const failures = [];
  const expect = (ok, what) => {
    say(`${ok ? "  ok   " : "  FAIL "} ${what}`);
    if (!ok) failures.push(what);
    return !!ok;
  };
  const step = (title) => say(`\n== ${title}`);

  /** What the keeper printed, for a failed run. */
  const keeperLines = [];
  let server;
  let keeper;
  let planner;
  let port;
  let code = 1;
  let result = [];
  let launchDir;
  let cleaned = false;

  /** Stop everything this run started and remove the temp folder. Safe to call twice. */
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    step("Teardown");
    await planner?.close();
    if (keeper && keeper.exitCode === null && keeper.signalCode === null) {
      keeper.kill("SIGTERM");
      for (let i = 0; i < 50 && keeper.exitCode === null && keeper.signalCode === null; i++) await sleep(100);
      if (keeper.exitCode === null && keeper.signalCode === null) keeper.kill("SIGKILL");
      say(`keeper pid ${keeper.pid} was still running and was stopped`);
    }
    // Workers the keeper started that are still alive: only a pid whose command line is this file's fake worker in this run's temp folder.
    for (const row of (launchDir && readJson(path.join(launchDir, "state.json"))?.launches) || []) {
      const p = typeof row.pid === "number" && row.pid > 1 ? processOf(row.pid) : undefined;
      if (!p || !p.command.includes(SELF) || !p.command.includes(tmp)) continue;
      try {
        process.kill(p.pgid === row.pid ? -row.pid : row.pid, "SIGKILL");
        say(`worker ${row.name} (pid ${row.pid}) was still running and was killed`);
      } catch {
        /* gone in between */
      }
    }
    if (server) {
      const cmd = processOf(server.pid)?.command ?? "";
      if (server.exitCode === null && server.signalCode === null && cmd.includes(bin)) {
        server.kill("SIGTERM");
        for (let i = 0; i < 50 && server.exitCode === null && server.signalCode === null; i++) await sleep(100);
        if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
      } else if (server.exitCode === null && server.signalCode === null) {
        say(`not stopping pid ${server.pid}: its command line is not this run's server (${cmd || "gone"})`);
        code = code || 5;
      }
      await sleep(200);
      const free = await portFree(port);
      say(`server pid ${server.pid} stopped; port ${port} ${free ? "is free again" : "is STILL TAKEN"}`);
      if (!free) code = code || 5;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
    const gone = !fs.existsSync(tmp);
    say(`${gone ? "removed" : "COULD NOT REMOVE"} ${tmp}`);
    if (!gone) code = code || 1;
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      say(`\n${signal}: stopping the run`);
      void cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    });
  }

  try {
    step("Setup: a throwaway server, data dir and fake harness");
    if (opts.binary) {
      const from = path.resolve(opts.binary);
      if (!fs.existsSync(from) || !fs.statSync(from).isFile()) {
        say(`no server binary at ${from}`);
        code = 3;
        return;
      }
      fs.copyFileSync(from, bin);
      fs.chmodSync(bin, 0o755);
      say(`server        copy of ${from}`);
    } else {
      try {
        execFileSync("go", ["build", "-o", bin, "./cmd/server"], { cwd: path.join(REPO, "apps", "api"), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      } catch (err) {
        say(`the server could not be built with \`go build ./cmd/server\` in ${path.join(REPO, "apps", "api")}: ${String(err?.stderr || err?.message || err).trim().slice(-1500)}`);
        say("Install Go, or pass --binary PATH (env TANDEM_RUN_BINARY) for a built server.");
        code = 3;
        return;
      }
      say(`server        built from ${path.join(REPO, "apps", "api")} into the temp folder`);
    }

    // Nothing of the caller's Tandem settings, terminal or launch depth reaches what this run starts.
    const baseEnv = { ...process.env };
    for (const k of Object.keys(baseEnv)) {
      if (/^(TANDEM_|API_URL$|PUBLIC_URL$|PORT$|WEB_DIST_PATH$|GOOGLE_|JWT_|CLAIM_TTL_|TMUX|ZELLIJ|WEZTERM_|KITTY_|TERM_PROGRAM)/.test(k)) delete baseEnv[k];
    }
    // A server built here has no web bundle in it. The page of a board is where a local server gives the browser its owner cookie
    // (step 2 needs it), so the server gets a one-line page to serve. A binary with a bundle built in serves its own.
    const web = path.join(tmp, "web");
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>keep run</title>\n");

    say(`temp folder   ${tmp}`);
    say(`data dir      ${dataDir}`);
    say(`leases        server CLAIM_TTL_MINUTES=${SERVER_LEASE_MINUTES}, keeper TANDEM_CLAIM_LEASE_MINUTES=${GATEWAY_LEASE_MINUTES} (equal; the keeper waits ${KEEPER_WAIT_MINUTES} minute past its lease)`);

    // A free port can be taken between the look and the server's own listen, so a start that lost it is made again on another.
    let url;
    let config;
    const serverLogFile = path.join(tmp, "server.log");
    for (let attempt = 1; attempt <= 3 && !config; attempt++) {
      port = await freePort();
      for (let i = 0; FORBIDDEN_PORTS.has(port) && i < 5; i++) port = await freePort();
      if (FORBIDDEN_PORTS.has(port)) {
        say(`refusing: the free port found was ${port}, which is reserved for a real server.`);
        code = 4;
        return;
      }
      url = `http://127.0.0.1:${port}`;
      fs.writeFileSync(serverLogFile, "");
      const serverLog = fs.openSync(serverLogFile, "a");
      server = spawn(bin, [], {
        env: {
          ...baseEnv,
          PORT: String(port),
          TANDEM_DATA_DIR: dataDir,
          HOME: home,
          TANDEM_CLAUDE_DIR: path.join(home, ".claude"),
          WEB_DIST_PATH: web,
          CLAIM_TTL_MINUTES: String(SERVER_LEASE_MINUTES),
        },
        cwd: tmp,
        stdio: ["ignore", serverLog, serverLog],
      });
      fs.closeSync(serverLog);
      config = await waitForServer(url, server);
      // An answer counts only from this run's server: one that lost the port has exited by now, and the answer was another program's.
      if (config) await sleep(300);
      if (config && server.exitCode !== null) config = undefined;
      if (!config && server.exitCode !== null && /address already in use/.test(fs.readFileSync(serverLogFile, "utf8")) && attempt < 3) {
        say(`port          ${port} was taken before the server could listen on it; trying another`);
      } else if (!config) break;
    }
    if (!config || config.local !== true) {
      say(config ? `the server is not in local mode: ${JSON.stringify(config)}` : `the server did not answer on ${url}; its log:\n${fs.readFileSync(serverLogFile, "utf8").slice(-2000)}`);
      code = 5;
      return;
    }
    say(`port          ${port} (free; never 7891 or 7899)`);
    say(`server        pid ${server.pid}, local mode, version ${config.version ?? "?"}`);
    const runEnv = { ...baseEnv, HOME: home, API_URL: url, TANDEM_DATA_DIR: dataDir, TANDEM_VCS: "0", TANDEM_PANE_AUTO: "0" };

    // The fake harness. `claude` and `codex` are replaced too, so a ticket that lost its `Agent:` line could not start a real agent.
    const fake = { command: process.execPath, args: [SELF, "--worker", runDir, "{mcp_json}", "{prompt}"] };
    fs.writeFileSync(path.join(dataDir, "harnesses.json"), `${JSON.stringify({ maxProcesses: 3, harnesses: { fake, claude: fake, codex: fake } }, null, 2)}\n`);
    say(`harness       "fake" in ${path.join(dataDir, "harnesses.json")}: node keep-run.mjs --worker <run dir> {mcp_json} {prompt}`);

    step("Step 1: a board and one epic of three tickets, proposed through the gateway");
    planner = await mcpClient({ command: process.execPath, args: [GATEWAY], env: runEnv }, work, "keep-run-planner");
    const made = await planner.call("canvas_create", { name: "keep run", role: "planner", agentName: "run-planner" });
    const CODE = String(made.canvasCode ?? "");
    if (!/^[A-Z0-9]{8}$/.test(CODE) || CODE === NOT_THIS_BOARD) {
      say(`refusing: the board made here has the code ${JSON.stringify(CODE)}`);
      code = 4;
      return;
    }
    launchDir = path.join(dataDir, "launches", CODE);
    const titles = ["Write the first note", "Write the second note", "Write the third note"];
    const proposed = await planner.call("epic_propose", {
      title: "Three notes",
      body: "Three small tickets for one keeper run.",
      tasks: titles.map((title, i) => ({ title, body: `Agent: fake\nWrite one line to notes/${i + 1}.txt. Done when notes/${i + 1}.txt holds that line.` })),
    });
    const epicId = proposed.epicId;
    const tickets = (proposed.tasks ?? []).map((t, i) => ({ id: t.id, ref: t.ticketId, title: titles[i] }));
    say(`board ${CODE}; epic "Three notes": ${tickets.map((t) => `${t.ref} "${t.title}"`).join(", ")}`);
    expect(tickets.length === 3 && tickets.every((t) => t.id && t.ref) && epicId, "the epic and its three tickets were written");
    expect(!proposed.agentWarnings, "no ticket's `Agent: fake` line got a warning: the harness is known here");

    step("Step 2: the owner approves the epic (as the throwaway board's local owner)");
    const page = await fetch(`${url}/c/${CODE}`, { headers: { Accept: "text/html" }, redirect: "manual" });
    const cookie = /tandem_session=([^;,\s]+)/.exec(page.headers.get("set-cookie") ?? "")?.[1];
    await page.body?.cancel();
    const auth = await (await fetch(`${url}/api/mcp/auth`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: CODE }) })).json();
    const approve = await fetch(`${url}/api/canvas/actions/${epicId}/approve`, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${auth.token}`, Cookie: `tandem_session=${cookie}` },
    });
    await approve.body?.cancel();
    say(`POST /api/canvas/actions/<epic>/approve -> ${approve.status}`);
    const queue = await planner.call("queue_next", {});
    const ready = (queue.tasks ?? []).map((t) => t.ticketId).sort();
    expect(cookie, "the board's page gave the owner cookie");
    expect(approve.ok && ready.join() === tickets.map((t) => t.ref).sort().join(), `queue_next lists all three as ready: ${ready.join(", ") || "none"}`);
    if (failures.length) return;

    const doomed = tickets[1];
    fs.writeFileSync(path.join(runDir, "kill.json"), JSON.stringify({ taskId: doomed.id }));

    step(`Step 3: the keeper starts (tandem-mcp keep --code ${CODE} --interval ${KEEP_INTERVAL} --for ${KEEP_FOR})`);
    keeper = spawn(process.execPath, [GATEWAY, "keep", "--code", CODE, "--interval", KEEP_INTERVAL, "--for", KEEP_FOR], {
      env: { ...runEnv, TANDEM_CLAIM_LEASE_MINUTES: String(GATEWAY_LEASE_MINUTES) },
      cwd: work,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const keeperExit = new Promise((resolve) => keeper.once("exit", (exitCode, signal) => resolve({ exitCode, signal })));
    let pending = "";
    const onKeeper = (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        keeperLines.push(line);
        say(`  keeper | ${line}`);
      }
    };
    keeper.stdout.setEncoding("utf8").on("data", onKeeper);
    keeper.stderr.setEncoding("utf8").on("data", onKeeper);
    const began = Date.now();

    // Step 4 happens while the keeper runs: the first worker for the second ticket is killed once it holds the claim.
    let claimed;
    for (let i = 0; i < 300 && !claimed && keeper.exitCode === null; i++) {
      claimed = readJson(path.join(runDir, "claimed.json"));
      if (!claimed) await sleep(100);
    }
    step(`Step 4: the first worker for ${doomed.ref} is killed with SIGKILL while it holds the claim`);
    const victim = claimed ? processOf(claimed.pid) : undefined;
    if (!expect(victim && victim.command.includes(SELF) && victim.command.includes("--worker") && victim.command.includes(tmp), `pid ${claimed?.pid ?? "?"} is this run's fake worker, holding ${doomed.ref}`)) return;
    const claimedAt = Date.now();
    // Its own process group when it leads one (a launched process does), so the Tandem MCP server it started ends with it.
    process.kill(victim.pgid === claimed.pid ? -claimed.pid : claimed.pid, "SIGKILL");
    fs.writeFileSync(path.join(runDir, "killed.json"), JSON.stringify({ pid: claimed.pid }));
    for (let i = 0; i < 50 && alive(claimed.pid); i++) await sleep(100);
    expect(!alive(claimed.pid), `pid ${claimed.pid} is gone`);
    const held = await planner.call("task_get", { id: doomed.id });
    expect(held.action?.state === "executing", `${doomed.ref} is still executing, under the dead worker's claim (${JSON.stringify(held.action?.claimedBy ?? "?")})`);

    step(`Step 5: the keeper waits for the lease and a minute more, then starts ${doomed.ref} again`);
    say(`The keeper starts nothing for ${doomed.ref} until its claim is ${GATEWAY_LEASE_MINUTES + KEEPER_WAIT_MINUTES} minutes old as the gateway counts it (whole minutes, rounded: about ${(GATEWAY_LEASE_MINUTES + KEEPER_WAIT_MINUTES) * 60 - 30} seconds). The server lets the claim be taken at ${SERVER_LEASE_MINUTES * 60}.`);
    const waiting = setInterval(() => say(`  waiting   ${Math.round((Date.now() - claimedAt) / 1000)}s since the claim`), 20_000);
    let limitTimer;
    const limit = new Promise((resolve) => (limitTimer = setTimeout(() => resolve("limit"), RUN_LIMIT_MS - (Date.now() - began))));
    const ended = await Promise.race([keeperExit, limit]);
    clearTimeout(limitTimer);
    clearInterval(waiting);
    if (pending) onKeeper("\n");
    if (ended === "limit") {
      expect(false, `the keeper ended within ${RUN_LIMIT_MS / 1000}s`);
      return;
    }

    step("Step 6: what the run left");
    const keep = readJson(path.join(launchDir, "keep.json"));
    const rows = (readJson(path.join(launchDir, "state.json"))?.launches ?? []).slice().sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
    const states = {};
    for (const t of tickets) states[t.ref] = (await planner.call("task_get", { id: t.id })).action?.state;
    const status = await planner.call("board_status", {});
    for (const row of rows) {
      const how = row.signal ? `signal ${row.signal}` : row.exitCode === null || row.exitCode === undefined ? "no exit code" : `exit ${row.exitCode}`;
      say(`launch ${row.name}: ${row.for?.ticketId}, ${row.status}, ${how}`);
    }
    say(`keep.json: starts ${JSON.stringify(Object.fromEntries(tickets.map((t) => [t.ref, keep?.starts?.[t.id] ?? 0])))}, gaveUp ${JSON.stringify(keep?.gaveUp ?? null)}, stopped ${JSON.stringify(keep?.stopped ?? null)}`);
    say(`board_status kept: ${JSON.stringify(status.kept ?? null)}`);
    say(`board_status _kept: ${status._kept ?? "(none)"}`);

    const forDoomed = rows.filter((r) => r.for?.taskId === doomed.id);
    expect(ended.exitCode === 0, `the keeper exited 0 (it exited ${ended.signal ?? ended.exitCode})`);
    expect(keep?.stopped?.reason === "drained", `keep.json says the keeper stopped with reason drained (${keep?.stopped?.reason ?? "no stop recorded"})`);
    expect(tickets.every((t) => states[t.ref] === "done"), `all three tickets are done: ${tickets.map((t) => `${t.ref} ${states[t.ref]}`).join(", ")}`);
    expect(keep?.starts?.[doomed.id] === 2, `${doomed.ref} was started twice (${keep?.starts?.[doomed.id] ?? 0})`);
    expect(tickets.filter((t) => t !== doomed).every((t) => keep?.starts?.[t.id] === 1), "the other two tickets were started once each");
    expect(forDoomed.length === 2 && forDoomed[0].signal === "SIGKILL" && forDoomed[1].exitCode === 0, `${doomed.ref} has two launch rows: the first ended by SIGKILL, the second exited 0`);
    expect(rows.length === 4, `four workers were started in all (${rows.length})`);
    expect(Array.isArray(keep?.gaveUp) && keep.gaveUp.length === 0, "the keeper gave up on no ticket");
    expect(status.kept?.alive === false && status.kept?.stopped?.reason === "drained", "board_status reports the keeper as stopped, reason drained");

    if (!failures.length) {
      code = 0;
      result = [
        ...tickets.map((t) => `${t.ref} ${states[t.ref]}, ${keep.starts[t.id] === 2 ? "on its second start (the first worker was killed with SIGKILL)" : "on its first start"}`),
        `keeper stopped: ${keep.stopped.reason} (exit ${ended.exitCode}), ${Math.round((Date.now() - began) / 1000)}s after it started`,
      ];
    }
  } catch (err) {
    say(`the run threw: ${err instanceof Error ? err.stack : String(err)}`);
    code = code || 1;
  } finally {
    if (code !== 0) {
      step("The run failed. The keeper's output:");
      say(keeperLines.length ? keeperLines.map((l) => `  ${l}`).join("\n") : "  (the keeper printed nothing, or was not started)");
      for (const name of launchDir && fs.existsSync(launchDir) ? fs.readdirSync(launchDir).filter((f) => f.endsWith(".log")).sort() : []) {
        say(`\n${name}:`);
        say(fs.readFileSync(path.join(launchDir, name), "utf8").trimEnd().split("\n").map((l) => `  ${l}`).join("\n"));
      }
      if (failures.length) say(`\n${failures.length} check${failures.length === 1 ? "" : "s"} did not match:\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    }
    await cleanup();
    step(code === 0 ? "Result" : `Result: failed (exit ${code})`);
    for (const line of result) say(line);
    process.exitCode = code;
  }
}

if (process.argv[2] === "--worker") {
  workerMain(process.argv.slice(3))
    .then((exit) => process.exit(exit))
    .catch((err) => {
      say(`[fake worker ${process.pid}] ${err instanceof Error ? err.stack : String(err)}`);
      process.exit(1);
    });
} else {
  main().catch((err) => {
    process.stderr.write(`keep-run: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
}
