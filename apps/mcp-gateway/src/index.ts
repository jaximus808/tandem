/**
 * Tandem MCP Gateway
 *
 * Spawned by an MCP-aware agent (Claude Code, Cursor, Codex, OpenAI Agents
 * SDK, custom orchestrators) as a stdio process. The canvas binding is
 * established at runtime: the agent calls the `canvas_connect` tool with a
 * canvas code, the gateway exchanges it for a JWT, then proxies all
 * subsequent tool calls to the Tandem HTTP API.
 *
 * Example MCP config (npx form):
 *   {
 *     "mcpServers": {
 *       "tandem": {
 *         "command": "npx",
 *         "args": ["-y", "tdmcli"]
 *       }
 *     }
 *   }
 *
 * Defaults to the LOCAL Tandem server (http://127.0.0.1:7891). `tdmcli up`
 * starts it, and the MCP server starts it itself the first time a tool call
 * finds nothing listening (up.ts). Set the API_URL env var to point at a
 * self-hosted instance instead.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Gateway } from "./gateway.js";
import { createTandemServer, VERSION, DEFAULT_API_URL } from "./server.js";
import { installSessionSummary } from "./trace.js";
import { CANVAS_CODE_ENV, fsDeps, initNetDeps, InitUsageError, parseInitArgs, runInit } from "./init.js";
import { runCheckCli } from "./check-cli.js";
import { runChartCli } from "./chart-cli.js";
import { runShippedCli } from "./shipped-cli.js";
import { runTraceCli } from "./trace-cli.js";
import { runGcCli } from "./gc-cli.js";
import { runBenchCli } from "./bench/tokens.js";
import { runKeepCli } from "./keep/run.js";
import { runUsageCli } from "./launch/usage.js";
import { runDecisionsCli, runRuleCli, runRulesCli } from "./decisions-cli.js";
import { ListenUsageError, listenHelp, parseListenArgs, runListen } from "./listen/index.js";
import { runPane } from "./pane/index.js";
import { runReposCli } from "./repos-cli.js";
import { selfCommand } from "./pane/open.js";
import { createPaneHost } from "./pane/auto.js";
import { nodeSetupDeps, parseSetupArgs, runSetup } from "./setup.js";
import { defaultUpdateCheck, versionLines } from "./update-check.js";
import {
  UpUsageError,
  autoStartLocal,
  defaultDataDir,
  isLocalApiUrl,
  nodeDeps,
  nodeRecordDeps,
  parseUpArgs,
  recordedPort,
  resolveApiUrl,
  runDown,
  runOpen,
  runUp,
} from "./up.js";

function printHelp() {
  process.stdout.write(
    `tdmcli ${VERSION} — Tandem: the MCP server, the gate and the terminal pane.\n` +
      `\n` +
      `Usage:\n` +
      `  tdmcli                     Run as an MCP stdio server (default).\n` +
      `  tdmcli setup               One-line onboarding: register this server with\n` +
      `                             Claude Code (user scope, every repo), teach\n` +
      `                             ~/.claude/CLAUDE.md the board vocabulary, then\n` +
      `                             start the server and open the board.\n` +
      `                             (\`tdmcli setup --help\` for its options.)\n` +
      `  tdmcli up                  Start the local Tandem server (downloading the\n` +
      `                             binary on first run) and open the board: the\n` +
      `                             pane beside this terminal, else the browser.\n` +
      `                             (\`tdmcli up --help\` for its options.)\n` +
      `  tdmcli open [CODE]         Open the boards, or the board with CODE, in the\n` +
      `                             pane beside this terminal (--web: the browser),\n` +
      `                             starting the server first if it isn't running.\n` +
      `  tdmcli down                Stop the server \`up\` started.\n` +
      `  tdmcli init                Set up this project: create a board, write\n` +
      `                             .mcp.json, print the agent snippet.\n` +
      `                             (\`tdmcli init --help\` for its options.)\n` +
      `  tdmcli listen              Run a command when work is approved: a local\n` +
      `                             webhook listener that starts the command\n` +
      `                             given with --exec (required).\n` +
      `                             (\`tdmcli listen --help\` for its options.)\n` +
      `  tdmcli decisions           List the decision gate's open questions;\n` +
      `                             \`decisions answer <id> allow|deny|use <text>\`\n` +
      `                             answers one from your terminal as a rule.\n` +
      `  tdmcli rule "<sentence>" --deny|--ask|--allow <patterns> --example "<line>"\n` +
      `                             Write a rule: checked against its example and\n` +
      `                             replayed over git history before it is saved.\n` +
      `                             \`tdmcli rules\` lists them, \`rules drop <id>\`\n` +
      `                             retires one. (\`tdmcli rule --help\`)\n` +
      `  tdmcli check               Run the decision gate over a diff with no\n` +
      `                             ticket: --staged (default), --worktree, or\n` +
      `                             <base>..<head>. Exit 0 clean, 1 refused, 2 asked.\n` +
      `                             (\`tdmcli check --help\` for its options.)\n` +
      `  tdmcli shipped [EPIC]      An epic's shipped map, computed from git history\n` +
      `                             and written to the board's "Shipped" tab.\n` +
      `  tdmcli keep                Keep a board's run going with no agent session\n` +
      `                             alive: starts a worker for each ready ticket,\n` +
      `                             and again for one a dead worker left executing,\n` +
      `                             until the board drains.\n` +
      `                             (\`tdmcli keep --help\` for its options.)\n` +
      `  tdmcli usage [TDM-n]       Memory, CPU and wall time of each launched\n` +
      `                             worker, one row per process that ended.\n` +
      `                             (\`tdmcli usage --help\`)\n` +
      `  tdmcli trace TICKET|SHA    Who made a ticket's commit and how it got there:\n` +
      `                             planner, worker, stated model, launch, claims,\n` +
      `                             landing, rules and check. (\`tdmcli trace --help\`)\n` +
      `  tdmcli gc                  Remove ticket worktrees whose ticket is done or\n` +
      `                             gone, and their branches, after y; prints the\n` +
      `                             disk reclaimed. --dry-run lists only.\n` +
      `  tdmcli chart               Print the board's app chart: regions, then\n` +
      `                             machines. --code CODE picks the board, --check\n` +
      `                             exits 1 on a stored machine with an error.\n` +
      `                             --html [FILE] writes it, with the open tickets\n` +
      `                             drawn on it, as one HTML file (--open opens it).\n` +
      `  tdmcli bench tokens        What Tandem costs an agent in characters and\n` +
      `                             tokens (est): fixed, per ticket, orchestrator.\n` +
      `                             --json prints one line.\n` +
      `  tdmcli repos               The repos of the workspace here: the repo\n` +
      `                             this folder is in, else every repo directly\n` +
      `                             inside it. (\`tdmcli repos --help\`)\n` +
      `  tdmcli pane                The board and your open decision questions,\n` +
      `                             live in this terminal. --once prints one\n` +
      `                             snapshot, --line one summary line.\n` +
      `                             (\`tdmcli pane --help\` for its options.)\n` +
      `  tdm [FOLDER]               The short command. With no subcommand it\n` +
      `                             opens the pane (for FOLDER when given);\n` +
      `                             \`tdm <subcommand>\` is \`tdmcli <subcommand>\`.\n` +
      `  tdmcli --full-tools        Also advertise the full CRUD tool surface\n` +
      `                             (documents, notes, roadmap items, raw\n` +
      `                             actions, …) alongside the default intent facade.\n` +
      `  tdmcli --version, -v       Print version and exit.\n` +
      `  tdmcli --help, -h          Show this help.\n` +
      `\n` +
      `Environment:\n` +
      `  API_URL                    Tandem API base URL. Default: the local server,\n` +
      `                             on the port \`up\` started it on, else\n` +
      `                             ${DEFAULT_API_URL}. Set it only for a\n` +
      `                             self-hosted instance.\n` +
      `  TANDEM_DATA_DIR            Where the local server keeps its database,\n` +
      `                             images and logs. Default: ~/.tandem\n` +
      `  TANDEM_VERSION             Server release to download (e.g. 0.1.0).\n` +
      `                             Default: latest.\n` +
      `  TANDEM_BIN                 Path to a \`tandem\` binary to run instead of\n` +
      `                             the downloaded one.\n` +
      `  TANDEM_AUTOSTART           Set to 0 to stop the MCP server from starting\n` +
      `                             the local backend itself when nothing is\n` +
      `                             listening. Default: on.\n` +
      `  TANDEM_AUTOSTART_OPEN      Set to 1 to also open the browser when the MCP\n` +
      `                             server auto-starts the backend.\n` +
      `  TANDEM_PANE_AUTO           Set to 0 (or false, off, no) to stop the pane\n` +
      `                             opening beside an agent's session when it\n` +
      `                             connects to a board, and to make up/open/setup\n` +
      `                             open the browser. Default: on.\n` +
      `  ${CANVAS_CODE_ENV.padEnd(27)}This project's board code (written by\n` +
      `                             \`init\`). Used as the default for canvas_connect.\n` +
      `  TANDEM_FULL_TOOLS          Set to 1 for the same effect as --full-tools.\n` +
      `  TANDEM_VCS                 Ticket worktrees, landing and the decision\n` +
      `                             gate. On by default; 0 turns them off.\n` +
      `  TANDEM_NO_UPDATE_CHECK     Set to 1 to stop asking npm, once a day, for\n` +
      `                             the latest tdmcli version. Off in CI.\n` +
      `  TANDEM_TOKEN               Personal access token for a SELF-HOSTED Tandem\n` +
      `                             running with sign-in (TANDEM_AUTH=google): lets\n` +
      `                             Claude act as the token's owner on private and\n` +
      `                             shared boards. Mint one at <API_URL>/me. Not\n` +
      `                             needed locally.\n` +
      `  MCP_TRACE                  Per-tool-call timing on stderr plus a session\n` +
      `                             summary on exit. 1 = human-readable, json =\n` +
      `                             one JSON object per line. Off by default.\n` +
      `\n` +
      `This binary is normally spawned by an MCP client (Claude Code, Cursor,\n` +
      `Codex, OpenAI Agents SDK, …) over stdio. See:\n` +
      `  https://github.com/jaximus808/tandem#readme\n`
  );
}

const cliArgs = process.argv.slice(2);
// Subcommands — `up` / `open` / `down` (the local server), `init` and `listen`.
// Everything else (including no args at all) keeps the stdio-MCP-server default
// untouched.
const INIT_MODE = cliArgs[0] === "init";
const LISTEN_MODE = cliArgs[0] === "listen";
const SETUP_MODE = cliArgs[0] === "setup";
const UP_MODE = cliArgs[0] === "up";
const OPEN_MODE = cliArgs[0] === "open";
const DOWN_MODE = cliArgs[0] === "down";
const DECISIONS_MODE = cliArgs[0] === "decisions";
const RULE_MODE = cliArgs[0] === "rule";
const RULES_MODE = cliArgs[0] === "rules";
const PANE_MODE = cliArgs[0] === "pane";
const CHECK_MODE = cliArgs[0] === "check";
const CHART_MODE = cliArgs[0] === "chart";
const SHIPPED_MODE = cliArgs[0] === "shipped";
const REPOS_MODE = cliArgs[0] === "repos";
const KEEP_MODE = cliArgs[0] === "keep";
const TRACE_MODE = cliArgs[0] === "trace";
const GC_MODE = cliArgs[0] === "gc";
const USAGE_MODE = cliArgs[0] === "usage";
const BENCH_MODE = cliArgs[0] === "bench";
const LAUNCHER_MODE = UP_MODE || OPEN_MODE || DOWN_MODE;
const SUBCOMMAND = INIT_MODE || LISTEN_MODE || SETUP_MODE || LAUNCHER_MODE || DECISIONS_MODE || RULE_MODE || RULES_MODE || PANE_MODE || CHECK_MODE || CHART_MODE || SHIPPED_MODE || REPOS_MODE || KEEP_MODE || TRACE_MODE || GC_MODE || USAGE_MODE || BENCH_MODE;
// `--version` runs in main(): its second line may wait on npm (2 s at most).
const VERSION_MODE = !SUBCOMMAND && (cliArgs.includes("--version") || cliArgs.includes("-v"));
if (!SUBCOMMAND && !VERSION_MODE && (cliArgs.includes("--help") || cliArgs.includes("-h"))) {
  printHelp();
  process.exit(0);
}
// Opt in to the full CRUD surface on top of the default intent facade. The flag
// is an explicit override; without it, TANDEM_FULL_TOOLS decides (see server.ts).
const FULL_TOOLS = cliArgs.includes("--full-tools") ? true : undefined;
// The facade's own answers read the variable (facade.ts rawAnswers): the flag says the same thing.
if (FULL_TOOLS) process.env.TANDEM_FULL_TOOLS = "1";

// Which server binary `up` downloads. The gateway (this package) and the Go
// binary are separate version lines — a gateway bump is not a server release —
// so the default is the newest server release; TANDEM_VERSION pins one
// (e.g. 0.1.0).
const BINARY_VERSION = process.env.TANDEM_VERSION?.trim() || "latest";

// API_URL, else the port the running server `up` started is recorded on, else
// 7891 (up.ts resolveApiUrl). Every other command resolves it the same way.
const API_URL = resolveApiUrl(process.env);
// Public origin for share/claim links. Defaults to the API base, which is
// correct for the common stdio case (API_URL = public domain) and for local
// dev (links point at the same local instance the canvas lives in).
const WEB_URL = (process.env.PUBLIC_URL ?? API_URL).replace(/\/$/, "");
// Optional personal access token, for a SELF-HOSTED Tandem running with sign-in.
// Set it to let Claude act as you on your private / shared canvases — mint one
// at <API_URL>/me. Locally there are no accounts and it is never needed.
const USER_TOKEN = process.env.TANDEM_TOKEN?.trim() || undefined;
// Optional per-request timeout override (ms) for calls to the Tandem API.
// Defaults to 15000 in the Gateway when unset or unparsable.
const requestTimeoutFromEnv = Number(process.env.REQUEST_TIMEOUT_MS);
const REQUEST_TIMEOUT_MS =
  Number.isFinite(requestTimeoutFromEnv) && requestTimeoutFromEnv > 0
    ? requestTimeoutFromEnv
    : undefined;

// Is this tdmcli behind npm's? Once a day at most, cached in the data dir
// (update-check.ts). Never under the node test runner.
const UPDATE_CHECK = defaultUpdateCheck({ version: VERSION, env: process.env, dataDir: defaultDataDir(process.env) });

const gateway = new Gateway({
  apiUrl: API_URL,
  webUrl: WEB_URL,
  userToken: USER_TOKEN,
  // One long-lived process, one client: the handle the model carries is a short
  // reference to the binding kept here. TANDEM_LONG_HANDLES=1 keeps the long form.
  shortHandles: process.env.TANDEM_LONG_HANDLES !== "1",
  projectDir: process.cwd(),
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  // Local-first: when the API is this machine and nothing is listening, the
  // first tool call (or `init`) starts the server rather than failing. Only
  // ever wired for a loopback API_URL — a self-hosted address is never spawned.
  autoStart: isLocalApiUrl(API_URL) ? () => autoStartLocal(API_URL, nodeDeps(BINARY_VERSION)) : undefined,
  // The stdio MCP server only: the pane opens beside the agent's session on its
  // first connect (pane/auto.ts, TANDEM_PANE_AUTO=0 turns it off). The HTTP
  // sidecar (http.ts) builds its own Gateway without this.
  pane: SUBCOMMAND
    ? undefined
    : createPaneHost({
        env: process.env,
        platform: process.platform,
        cwd: process.env.TANDEM_VCS_REPO?.trim() || process.cwd(),
        self: selfCommand(),
        log: (line) => process.stderr.write(`${line}\n`),
      }),
  // canvas_connect's `update` field: the stdio MCP server only.
  updateCheck: SUBCOMMAND ? undefined : UPDATE_CHECK,
});

/**
 * `up` / `open` / `down`: the local server's lifecycle. Pure CLI — shares the
 * data-dir / port defaults with the auto-start path above so both agree on
 * which server "the local one" is.
 */
async function runLauncherCommand(): Promise<number> {
  const command = UP_MODE ? "up" : OPEN_MODE ? "open" : "down";
  const opts = parseUpArgs(cliArgs.slice(1), process.env, command, undefined, onRecordedPort);
  const deps = nodeDeps(BINARY_VERSION);
  if (UP_MODE) return runUp(opts, deps);
  if (OPEN_MODE) return runOpen(opts, deps);
  return runDown(opts, deps);
}

/**
 * `setup`: register with Claude Code (user scope), write the CLAUDE.md
 * snippet, then `up`. Shares `up`'s deps so both agree on which server "the
 * local one" is.
 */
async function runSetupCommand(): Promise<number> {
  const opts = parseSetupArgs(cliArgs.slice(1), process.env, undefined, onRecordedPort);
  return runSetup(opts, nodeSetupDeps(nodeDeps(BINARY_VERSION)));
}

/** The port of the running server `up` recorded in a data dir: `up`, `open`, `down` and `setup` default to it. */
function onRecordedPort(dataDir: string): number | null {
  return recordedPort(nodeRecordDeps(), dataDir);
}

/**
 * `init` (TDM-33): one command from nothing to a wired-up project. Its Gateway
 * is built the way the server path's is (init.ts initNetDeps): the same
 * resolved API URL, the personal access token, the claim-link behaviour of
 * canvas_create, and the auto-start on that URL's port.
 */
async function runInitCommand(): Promise<number> {
  const opts = parseInitArgs(cliArgs.slice(1), process.cwd());
  return runInit(opts, {
    ...fsDeps(),
    // `--pane`'s and `--gate`'s hooks start this same program again: the published tdmcli may not have `pane` or `check`.
    self: selfCommand(),
    ...initNetDeps(process.env, { autoStart: (url, err) => autoStartLocal(url, { ...nodeDeps(BINARY_VERSION), err }) }),
  });
}

/**
 * `listen` (TDM-56): the approval → orchestrator bridge. Deliberately shares
 * nothing with the Gateway — it talks to no API, it only receives signed
 * webhooks from one and execs a command.
 */
async function runListenCommand(): Promise<number> {
  const opts = parseListenArgs(cliArgs.slice(1), process.env);
  if (opts.help) {
    process.stdout.write(listenHelp());
    return 0;
  }
  return runListen(opts);
}

/** `--version`: the version, then npm's when it is newer (asking npm first when the cached answer is a day old). */
async function runVersion(): Promise<number> {
  process.stdout.write(`${versionLines(VERSION, undefined)[0]}\n`);
  const note = await UPDATE_CHECK?.fresh().catch(() => undefined);
  for (const line of versionLines(VERSION, note).slice(1)) process.stdout.write(`${line}\n`);
  return 0;
}

async function main() {
  if (VERSION_MODE) {
    process.exit(await runVersion());
  }
  if (LAUNCHER_MODE) {
    process.exit(await runLauncherCommand());
  }
  if (SETUP_MODE) {
    process.exit(await runSetupCommand());
  }
  if (INIT_MODE) {
    process.exit(await runInitCommand());
  }
  if (LISTEN_MODE) {
    process.exit(await runListenCommand());
  }
  if (DECISIONS_MODE) {
    // The owner's terminal side of the decision gate. It talks to no API.
    process.exit(await runDecisionsCli(cliArgs.slice(1)));
  }
  if (RULE_MODE) process.exit(await runRuleCli(cliArgs.slice(1)));
  if (RULES_MODE) process.exit(await runRulesCli(cliArgs.slice(1)));
  // A viewer: builds its own quiet Gateway and never auto-starts the server.
  if (PANE_MODE) process.exit(await runPane(cliArgs.slice(1)));
  // The gate over any diff, no ticket: local files and git only, no API.
  if (CHECK_MODE) process.exit(await runCheckCli(cliArgs.slice(1)));
  // The board's app chart as text: one read of the App chart tab, no writes.
  if (CHART_MODE) process.exit(await runChartCli(cliArgs.slice(1)));
  if (SHIPPED_MODE) process.exit(await runShippedCli(cliArgs.slice(1)));
  // Who made a ticket's commit: one board read and git, no writes.
  if (TRACE_MODE) process.exit(await runTraceCli(cliArgs.slice(1)));
  // Ticket worktrees whose ticket is done or gone: one board read per ticket and git; removes after y.
  if (GC_MODE) process.exit(await runGcCli(cliArgs.slice(1)));
  // What launched workers used: usage.jsonl in the data dir, no API.
  if (USAGE_MODE) process.exit(runUsageCli(cliArgs.slice(1)));
  // What Tandem costs an agent, over frozen fixtures: no API, no network.
  if (BENCH_MODE) process.exit(await runBenchCli(cliArgs.slice(1)));
  // The workspace's repos: local files and git only, no API.
  if (REPOS_MODE) process.exit(await runReposCli(cliArgs.slice(1)));
  // The keeper: its own quiet Gateway, registered as a planner. It starts workers and never starts the server.
  if (KEEP_MODE) process.exit(await runKeepCli(cliArgs.slice(1)));
  const server = createTandemServer(gateway, VERSION, { fullTools: FULL_TOOLS });
  // MCP_TRACE only: prints the session summary when the client goes away
  // (stdin close) or the process is signalled. No-op — and no signal handlers
  // installed at all — when tracing is off.
  installSessionSummary();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  if (LAUNCHER_MODE) {
    const word = UP_MODE ? "up" : OPEN_MODE ? "open" : "down";
    process.stderr.write(`\ntandem ${word}: ${err instanceof Error ? err.message : err}\n`);
    if (err instanceof UpUsageError) {
      process.stderr.write(`Run \`tdmcli up --help\` for options.\n`);
    }
    process.exit(1);
  }
  if (SETUP_MODE) {
    process.stderr.write(`\ntandem setup: ${err instanceof Error ? err.message : err}\n`);
    if (err instanceof UpUsageError) {
      process.stderr.write(`Run \`tdmcli setup --help\` for options.\n`);
    }
    process.exit(1);
  }
  if (INIT_MODE) {
    // A CLI failure: a clean one-liner, not a stack, and usage help when the
    // flags were wrong.
    process.stderr.write(`\ntandem init: ${err instanceof Error ? err.message : err}\n`);
    if (err instanceof InitUsageError) {
      process.stderr.write(`Run \`tdmcli init --help\` for options.\n`);
    }
    process.exit(1);
  }
  if (LISTEN_MODE) {
    process.stderr.write(`\ntandem listen: ${err instanceof Error ? err.message : err}\n`);
    if (err instanceof ListenUsageError) {
      process.stderr.write(`Run \`tdmcli listen --help\` for options.\n`);
    }
    process.exit(1);
  }
  process.stderr.write(`[tandem] Fatal: ${err}\n`);
  process.exit(1);
});
