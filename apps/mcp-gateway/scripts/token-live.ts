/**
 * `pnpm exec tsx scripts/token-live.ts` (TDM-94): one real agent works one
 * small ticket through this tree's Tandem, and one row goes to bench/live.tsv.
 *
 * The token bench (src/bench/tokens.ts) counts characters. It cannot show that
 * an agent misread a shorter description. This run can: a real `claude -p`
 * worker gets the same prompt and MCP entry an `agent_launch` worker gets
 * (launch/harness.ts `workerPrompt`, `launchSpec` of the built-in `claude`
 * harness), on a fixture ticket that names one file and a `Check:` line. The
 * row says whether the ticket was completed and landed, how many Tandem calls
 * the agent made, and the tokens its own JSON reports.
 *
 * Run by hand before a release, never in CI: it costs a real model run.
 *
 *   pnpm exec tsx scripts/token-live.ts [--model NAME] [--dir PATH] [--binary PATH]
 *                                       [--timeout SECONDS] [--budget USD] [--keep]
 *
 * What runs, all of it throwaway and under one temp folder made in --dir
 * (default the system temp folder), removed at the end unless --keep:
 *   - a Tandem server, `go build` of this checkout's apps/api (or a copy of
 *     --binary), on a free port, never 7891 or 7899, with its own data dir and
 *     home. The owner's server and boards are never touched;
 *   - a git repo `repo/` holding greeting.txt, on main;
 *   - this tree's gateway, built first with `pnpm build`, as the planner: it
 *     makes a board, proposes the fixture ticket, which this script approves
 *     as the board's local owner, and reads the ticket's `handoff`;
 *   - `claude -p <workerPrompt> --permission-mode acceptEdits --model M
 *     --allowedTools mcp__tandem --mcp-config <this tree's dist/index.js>`,
 *     the built-in harness, with the fixture's own commands added to the
 *     allowed list (FIXTURE_TOOLS: file edits, git, grep), plus
 *     `--output-format stream-json --verbose`
 *     (the last line is the `--output-format json` object; the lines before it
 *     are what the Tandem calls are counted from), `--strict-mcp-config` (no
 *     other MCP server, the global tdmcli included), `--setting-sources
 *     project` (no user hooks), `--no-session-persistence`, `--add-dir` for the
 *     ticket worktrees folder, and `--max-budget-usd`.
 *
 * The row (tab-separated, bench/live.tsv): date, commit (HEAD, "+dirty" when
 * apps/mcp-gateway/src or apps/api has uncommitted changes), model,
 * completed (the ticket is `done` on the board), landed (tandem/loose holds
 * the fixture change and is ahead of main), tandem_calls, tool_calls, turns,
 * input (uncached + cache write + cache read), cache_write, cache_read,
 * output, cost_usd, seconds, note.
 *
 * Exit codes: 0 row written, completed and landed; 1 row written, not both;
 * 2 usage; 3 something missing (claude, go, the gateway's dependencies), no
 * row; 4 refused for safety; 5 the server or the planner failed, no row.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { BUILTIN_HARNESSES, launchSpec, workerPrompt, type WorkerHandoff } from "../src/launch/harness.js";

const GATEWAY = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.resolve(GATEWAY, "..", "..");
const ENTRY = path.join(GATEWAY, "dist", "index.js");
const LIVE = path.join(GATEWAY, "bench", "live.tsv");
const HEADER = ["date", "commit", "model", "completed", "landed", "tandem_calls", "tool_calls", "turns", "input", "cache_write", "cache_read", "output", "cost_usd", "seconds", "note"];
const FORBIDDEN_PORTS = new Set([7891, 7899]);
/** The owner's working board. A fresh server cannot hold it; the run stops if its board has that code all the same. */
const NOT_THIS_BOARD = "MRH2JLK8";
const DEFAULT_MODEL = "claude-sonnet-5-5";

/** The fixture: one file, one line, one check. Frozen: a change here makes rows incomparable. */
const FIXTURE = {
  file: "greeting.txt",
  before: "hello\n",
  after: "hello, world",
  title: "Make greeting.txt say hello, world",
  body: "greeting.txt holds one line, `hello`. Change that line to `hello, world`. Change no other file.\n\nCheck: `grep -qx 'hello, world' greeting.txt`",
};

/** What the worker may run besides the Tandem tools: read and edit files, look at and commit its worktree, run the check. */
const FIXTURE_TOOLS = ["Read", "Edit", "Write", "Bash(git:*)", "Bash(grep:*)", "Bash(cat:*)", "Bash(ls:*)"];

const say = (s = "") => process.stdout.write(`${s}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Opts = { model: string; dir: string; binary?: string; timeout: number; budget: number; keep: boolean };

function usage(code: number, problem?: string): never {
  if (problem) process.stderr.write(`token-live: ${problem}\n`);
  say("Usage: pnpm exec tsx scripts/token-live.ts [--model NAME] [--dir PATH] [--binary PATH] [--timeout SECONDS] [--budget USD] [--keep]");
  say(`  --model NAME       The worker's model. Default ${DEFAULT_MODEL}. Recorded in the row.`);
  say("  --dir PATH         Folder the run's temp folder is made in. Default the system temp folder.");
  say("  --binary PATH      A built Tandem server to copy and run. Default: `go build` of this checkout's apps/api.");
  say("  --timeout SECONDS  The worker is stopped after this. Default 600.");
  say("  --budget USD       claude --max-budget-usd. Default 2.");
  say("  --keep             Leave the temp folder (repo, server log, the worker's stream) for a look.");
  process.exit(code);
}

function parseArgs(argv: string[]): Opts {
  const o: Opts = { model: DEFAULT_MODEL, dir: os.tmpdir(), binary: process.env.TANDEM_RUN_BINARY, timeout: 600, budget: 2, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i] ?? usage(2, `${a} needs a value`);
    if (a === "--model") o.model = val();
    else if (a === "--dir") o.dir = val();
    else if (a === "--binary") o.binary = val();
    else if (a === "--timeout") o.timeout = Number(val());
    else if (a === "--budget") o.budget = Number(val());
    else if (a === "--keep") o.keep = true;
    else if (a === "--help" || a === "-h") usage(0);
    else usage(2, `unknown argument ${a}`);
  }
  if (!(o.timeout > 0)) usage(2, "--timeout must be a number of seconds over 0");
  if (!(o.budget > 0)) usage(2, "--budget must be a number of dollars over 0");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(o.model)) usage(2, `${JSON.stringify(o.model)} is not a model name`);
  return o;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function tryGit(cwd: string, ...args: string[]): string | undefined {
  try {
    return git(cwd, ...args);
  } catch {
    return undefined;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(url: string, child: ReturnType<typeof spawn>, ms = 20_000): Promise<Record<string, unknown> | undefined> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) return undefined;
    try {
      const res = await fetch(`${url}/api/config`);
      if (res.ok) return (await res.json()) as Record<string, unknown>;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return undefined;
}

type Answer = Record<string, any>;

/** One MCP client on this tree's gateway. `call` answers with the tool's JSON and carries the session handle. */
async function planner(env: Record<string, string>, cwd: string) {
  const client = new Client({ name: "token-live-planner", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, cwd, stderr: "ignore" }));
  let session: string | undefined;
  return {
    async call(tool: string, args: Record<string, unknown> = {}): Promise<Answer> {
      const res = (await client.callTool({ name: tool, arguments: { ...(session ? { session } : {}), ...args } })) as Answer;
      const text = res.content?.[0]?.text ?? "";
      let answer: Answer;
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

/** What the worker's stream says: the Tandem calls it made and the final `result` object (the `--output-format json` one). */
export function readStream(text: string): { tandemCalls: number; toolCalls: number; result?: Answer } {
  let tandemCalls = 0;
  let toolCalls = 0;
  let result: Answer | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let ev: Answer;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block?.type !== "tool_use") continue;
        toolCalls++;
        if (String(block.name).startsWith("mcp__tandem__")) tandemCalls++;
      }
    } else if (ev.type === "result") result = ev;
  }
  return { tandemCalls, toolCalls, result };
}

/** Tokens over the whole run: modelUsage summed over every model when present (it counts subagents too), else `usage`. */
function tokens(result: Answer | undefined): { input: number; cacheWrite: number; cacheRead: number; output: number } {
  const zero = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  if (!result) return zero;
  const models = result.modelUsage && typeof result.modelUsage === "object" ? Object.values(result.modelUsage as Record<string, Answer>) : [];
  if (models.length) {
    return models.reduce(
      (t, m) => ({
        input: t.input + (m.inputTokens ?? 0),
        cacheWrite: t.cacheWrite + (m.cacheCreationInputTokens ?? 0),
        cacheRead: t.cacheRead + (m.cacheReadInputTokens ?? 0),
        output: t.output + (m.outputTokens ?? 0),
      }),
      zero
    );
  }
  const u = result.usage ?? {};
  return { input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 };
}

/** Tabs and newlines would break the row. */
const cell = (s: string) => s.replace(/[\t\r\n]+/g, " ").trim();

/** The environment the worker and the gateways start from: none of this session's Claude, Tandem or terminal settings. */
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(TANDEM_|API_URL$|PUBLIC_URL$|PORT$|WEB_DIST_PATH$|GOOGLE_|JWT_|CLAIM_TTL_|TMUX|ZELLIJ|WEZTERM_|KITTY_|TERM_PROGRAM)/.test(k)) continue;
    // A nested claude would otherwise read this session's ids, socket and effort.
    if (/^CLAUDE/.test(k) && k !== "CLAUDE_CODE_OAUTH_TOKEN" && k !== "CLAUDE_CONFIG_DIR") continue;
    env[k] = v;
  }
  return env;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));

  const claudeVersion = spawnSync("claude", ["--version"], { encoding: "utf8" });
  if (claudeVersion.status !== 0) {
    say("token-live: `claude --version` did not run, so there is no agent to start. No row written.");
    return 3;
  }
  if (!existsSync(path.join(GATEWAY, "node_modules", "@modelcontextprotocol", "sdk"))) {
    say("token-live: the gateway's dependencies are not installed. Run `pnpm install --frozen-lockfile --filter ./apps/mcp-gateway...` first.");
    return 3;
  }
  say(`$ pnpm build   (the worker runs this tree's gateway: ${ENTRY})`);
  if (spawnSync("pnpm", ["build"], { cwd: GATEWAY, stdio: ["ignore", "ignore", "inherit"] }).status !== 0) {
    say("token-live: `pnpm build` failed. No row written.");
    return 3;
  }

  const parent = realpathSync(path.resolve(opts.dir));
  if (parent === REPO_ROOT || parent.startsWith(REPO_ROOT + path.sep)) {
    say(`token-live: refusing: --dir ${parent} is inside this checkout, so the fixture repo would be too.`);
    return 4;
  }
  const tmp = realpathSync(mkdtempSync(path.join(parent, "tandem-live-")));
  const dataDir = path.join(tmp, "data");
  const home = path.join(tmp, "home");
  const repo = path.join(tmp, "repo");
  // vcs.ts worktreeRoot: ticket worktrees go next to the repo, in <repo>-tandem.
  const worktrees = path.join(tmp, "repo-tandem");
  const bin = path.join(tmp, "bin", "tandem");
  const web = path.join(tmp, "web");
  for (const d of [dataDir, home, repo, worktrees, path.dirname(bin), web]) mkdirSync(d, { recursive: true });
  say(`temp folder   ${tmp}`);

  let server: ReturnType<typeof spawn> | undefined;
  let plan: Awaited<ReturnType<typeof planner>> | undefined;
  let worker: ReturnType<typeof spawn> | undefined;
  const cleanup = async () => {
    await plan?.close();
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      for (let i = 0; i < 50 && server.exitCode === null && server.signalCode === null; i++) await sleep(100);
      if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    }
    if (opts.keep) say(`kept          ${tmp}`);
    else {
      rmSync(tmp, { recursive: true, force: true });
      say(`removed       ${tmp}`);
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void cleanup().finally(() => process.exit(130)));
  }

  try {
    // ── the server ──
    if (opts.binary) {
      copyFileSync(path.resolve(opts.binary), bin);
      chmodSync(bin, 0o755);
    } else {
      try {
        execFileSync("go", ["build", "-o", bin, "./cmd/server"], { cwd: path.join(REPO_ROOT, "apps", "api"), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      } catch (err: any) {
        say(`token-live: \`go build ./cmd/server\` failed in apps/api: ${String(err?.stderr || err?.message || err).trim().slice(-1000)}`);
        say("Install Go, or pass --binary PATH. No row written.");
        return 3;
      }
    }
    // A server built here has no web bundle; the board page is where the local owner cookie is given, so it gets a stub page.
    writeFileSync(path.join(web, "index.html"), "<!doctype html><title>token live</title>\n");
    const base = cleanEnv();
    let url = "";
    let config: Record<string, unknown> | undefined;
    const serverLog = path.join(tmp, "server.log");
    for (let attempt = 1; attempt <= 3 && !config; attempt++) {
      let port = await freePort();
      for (let i = 0; FORBIDDEN_PORTS.has(port) && i < 5; i++) port = await freePort();
      if (FORBIDDEN_PORTS.has(port)) {
        say(`token-live: refusing: the free port found was ${port}, reserved for a real server.`);
        return 4;
      }
      url = `http://127.0.0.1:${port}`;
      const fd = openSync(serverLog, "a");
      server = spawn(bin, [], {
        env: { ...base, PORT: String(port), TANDEM_DATA_DIR: dataDir, HOME: home, TANDEM_CLAUDE_DIR: path.join(home, ".claude"), WEB_DIST_PATH: web },
        cwd: tmp,
        stdio: ["ignore", fd, fd],
      });
      closeSync(fd);
      config = await waitForServer(url, server);
      if (config) await sleep(300);
      if (config && server.exitCode !== null) config = undefined;
    }
    if (!config || config.local !== true) {
      say(`token-live: the throwaway server did not start in local mode; its log:\n${existsSync(serverLog) ? readFileSync(serverLog, "utf8").slice(-1500) : "(none)"}`);
      return 5;
    }
    say(`server        ${url}, version ${config.version ?? "?"}`);

    // ── the fixture repo ──
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "owner@example.com");
    git(repo, "config", "user.name", "Owner");
    writeFileSync(path.join(repo, FIXTURE.file), FIXTURE.before);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "greeting");
    const mainTip = git(repo, "rev-parse", "main");

    // ── the board, the ticket, the approval ──
    const tandemEnv = { API_URL: url, TANDEM_DATA_DIR: dataDir, TANDEM_PANE_AUTO: "0" };
    plan = await planner({ ...base, ...tandemEnv }, repo);
    const made = await plan.call("canvas_create", { name: "token live", role: "planner", agentName: "live-planner" });
    const code = String(made.canvasCode ?? "");
    if (!/^[A-Z0-9]{8}$/.test(code) || code === NOT_THIS_BOARD) {
      say(`token-live: refusing: the board made here has the code ${JSON.stringify(code)}`);
      return 4;
    }
    const proposed = await plan.call("task_propose", { title: FIXTURE.title, body: FIXTURE.body });
    const taskId = String(proposed.id ?? proposed.task?.id ?? proposed.action?.id ?? "");
    if (!taskId) throw new Error(`task_propose returned no task id: ${JSON.stringify(proposed).slice(0, 300)}`);
    const page = await fetch(`${url}/c/${code}`, { headers: { Accept: "text/html" }, redirect: "manual" });
    const cookie = /tandem_session=([^;,\s]+)/.exec(page.headers.get("set-cookie") ?? "")?.[1];
    await page.body?.cancel();
    const auth = (await (await fetch(`${url}/api/mcp/auth`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) })).json()) as Answer;
    const approve = await fetch(`${url}/api/canvas/actions/${taskId}/approve`, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${auth.token}`, Cookie: `tandem_session=${cookie}` },
    });
    await approve.body?.cancel();
    if (!approve.ok) throw new Error(`approving the fixture ticket answered ${approve.status}`);
    const queue = await plan.call("queue_next", {});
    const ready = (queue.tasks ?? []).find((t: Answer) => t.id === taskId);
    if (!ready?.handoff) throw new Error(`queue_next did not list the fixture ticket with a handoff: ${JSON.stringify(queue).slice(0, 400)}`);
    const handoff = ready.handoff as WorkerHandoff;
    say(`board         ${code}, ticket ${ready.ticketId} "${FIXTURE.title}"`);

    // ── the worker ──
    const spec = launchSpec(BUILTIN_HARNESSES.claude, {
      prompt: workerPrompt(handoff),
      model: opts.model,
      cwd: repo,
      self: [process.execPath, ENTRY],
      env: tandemEnv,
      mcpEnv: { TANDEM_PANE_AUTO: "0" },
    });
    // The built-in harness allows the Tandem tools only, and acceptEdits allows file edits. A headless worker
    // whose shell is refused never edits the file (the first row in bench/live.tsv): that measures the
    // harness, not the text. So the fixture's own commands are allowed too, inside the list `--allowedTools` starts.
    const args = [...spec.args];
    const allowAt = args.indexOf("--allowedTools");
    if (allowAt === -1) throw new Error("the built-in claude harness has no --allowedTools list to add the fixture's commands to");
    args.splice(allowAt + 2, 0, ...FIXTURE_TOOLS);
    args.push(
      "--output-format",
      "stream-json",
      "--verbose",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--no-session-persistence",
      "--add-dir",
      worktrees,
      "--max-budget-usd",
      String(opts.budget)
    );
    const streamFile = path.join(tmp, "worker.jsonl");
    const stderrFile = path.join(tmp, "worker.stderr");
    say(`worker        claude -p (${claudeVersion.stdout.trim()}), model ${opts.model}, up to ${opts.timeout}s`);
    const began = Date.now();
    const outFd = openSync(streamFile, "w");
    const errFd = openSync(stderrFile, "w");
    worker = spawn(spec.command, args, { cwd: repo, env: { ...base, ...spec.env }, stdio: ["ignore", outFd, errFd] });
    closeSync(outFd);
    closeSync(errFd);
    const exit = await new Promise<{ code: number | null; timedOut: boolean }>((resolve) => {
      const timer = setTimeout(() => {
        worker?.kill("SIGTERM");
        setTimeout(() => worker?.kill("SIGKILL"), 5000);
        resolve({ code: null, timedOut: true });
      }, opts.timeout * 1000);
      worker!.once("exit", (c) => {
        clearTimeout(timer);
        resolve({ code: c, timedOut: false });
      });
      worker!.once("error", () => {
        clearTimeout(timer);
        resolve({ code: -1, timedOut: false });
      });
    });
    const seconds = Math.round((Date.now() - began) / 1000);
    const stream = readStream(readFileSync(streamFile, "utf8"));
    const stderr = readFileSync(stderrFile, "utf8").trim();

    // ── what happened ──
    const got = await plan.call("task_get", { id: taskId });
    const state = String(got.action?.state ?? "?");
    const completed = state === "done";
    const loose = tryGit(repo, "rev-parse", "--verify", "--quiet", "refs/heads/tandem/loose");
    const landedText = loose ? tryGit(repo, "show", `${loose}:${FIXTURE.file}`) : undefined;
    const ahead = loose ? Number(tryGit(repo, "rev-list", "--count", `${mainTip}..${loose}`) ?? 0) : 0;
    const landed = ahead > 0 && landedText?.trim() === FIXTURE.after;
    const t = tokens(stream.result);

    const notes: string[] = [];
    if (exit.timedOut) notes.push(`worker stopped after ${opts.timeout}s`);
    else if (exit.code !== 0) notes.push(`claude exited ${exit.code}`);
    if (!stream.result) notes.push(`no result object in the stream${stderr ? `; stderr: ${stderr.slice(0, 200)}` : ""}`);
    else if (stream.result.is_error) notes.push(`result: ${String(stream.result.subtype ?? "error")}`);
    if (!completed) notes.push(`ticket ${state}`);
    if (!landed) notes.push(loose ? `tandem/loose ${ahead} ahead, greeting.txt ${JSON.stringify(landedText ?? null)}` : "no tandem/loose branch");
    if (completed && landed) notes.push("ok");

    const head = tryGit(GATEWAY, "rev-parse", "--short", "HEAD") ?? "unknown";
    const dirty = tryGit(REPO_ROOT, "status", "--porcelain", "--", "apps/mcp-gateway/src", "apps/api");
    const row = [
      new Date().toISOString().slice(0, 10),
      dirty ? `${head}+dirty` : head,
      opts.model,
      completed ? "yes" : "no",
      landed ? "yes" : "no",
      String(stream.tandemCalls),
      String(stream.toolCalls),
      String(stream.result?.num_turns ?? ""),
      String(t.input + t.cacheWrite + t.cacheRead),
      String(t.cacheWrite),
      String(t.cacheRead),
      String(t.output),
      typeof stream.result?.total_cost_usd === "number" ? stream.result.total_cost_usd.toFixed(4) : "",
      String(seconds),
      cell(notes.join("; ")),
    ];
    if (!existsSync(LIVE) || statSync(LIVE).size === 0) writeFileSync(LIVE, HEADER.join("\t") + "\n");
    appendFileSync(LIVE, row.join("\t") + "\n");

    say("");
    for (let i = 0; i < HEADER.length; i++) say(`${HEADER[i].padEnd(14)}${row[i]}`);
    say(`\nlogged to ${LIVE}`);
    return completed && landed ? 0 : 1;
  } catch (err: any) {
    say(`token-live: ${err?.message ?? err}. No row written.`);
    return 5;
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`token-live: ${err?.stack ?? err}\n`);
      process.exit(5);
    }
  );
}
