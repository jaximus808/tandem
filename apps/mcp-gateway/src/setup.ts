/**
 * `tdmcli setup` — one line from a fresh machine to a Claude Code that
 * knows Tandem in EVERY repo:
 *
 *   npx -y tdmcli setup
 *
 * It (1) registers this package as the `tandem` MCP server with Claude Code at
 * USER scope (`claude mcp add --scope user …`), so the tools exist in every
 * project without per-repo config; (2) appends a short, idempotent snippet to
 * `~/.claude/CLAUDE.md` teaching sessions what a Tandem board is and how the
 * queue loop goes; (3) writes the `/tdm` skill to `~/.claude/skills/tdm`, so
 * typing `/tdm` in a Claude Code session in any repo opens the pane beside it;
 * (4) starts the
 * local server and opens the board, via the same `up` logic as `tdmcli up`.
 *
 * `--project` does the same for ONE repo instead: `.mcp.json` (merged, never
 * clobbered — reusing init.ts's writer), `./CLAUDE.md` and
 * `./.claude/skills/tdm`. It does NOT create
 * a canvas or pin a code; that is `tdmcli init`.
 *
 * Re-running is safe: an already-registered server is reported as such, the
 * snippet is written once (marker match), a `tdm` skill already there is left
 * as it is, `up` reuses a running server.
 *
 * Everything but `nodeSetupDeps()` runs against injected deps (see SetupDeps),
 * the same pattern as init.ts / up.ts, so the flow is unit-testable without
 * spawning `claude` or touching the home directory.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  MCP_SERVER_KEY,
  mcpConfigPath,
  parseMcpConfig,
  serializeMcpConfig,
  tdmSkill,
  tdmSkillPath,
  type McpConfig,
  type McpServerEntry,
} from "./init.js";
import { UpUsageError, parseUpArgs, runUp, type UpDeps, type UpOptions } from "./up.js";

// ── Constants ────────────────────────────────────────────────────────────────

/** Marker that makes the CLAUDE.md snippet idempotently detectable. */
export const SETUP_MARKER = "<!-- tandem:setup -->";

/** The user-scope registration command, verbatim — printed when `claude` is missing. */
export const CLAUDE_MCP_ADD_ARGS = ["mcp", "add", "--scope", "user", MCP_SERVER_KEY, "--", "npx", "-y", "tdmcli"];
export const CLAUDE_MCP_ADD_COMMAND = `claude ${CLAUDE_MCP_ADD_ARGS.join(" ")}`;

/**
 * The program the `/tdm` skill setup writes runs: the same `npx -y tdmcli` the
 * MCP registration names, not the path of the process running setup. Under
 * `npx` that path is inside npm's cache, which npm may clear.
 */
export const SETUP_SKILL_SELF = ["npx", "-y", "tdmcli"];

/**
 * The lines that make "make a Tandem board" land on Tandem instead of a
 * markdown file. Short on purpose: it is appended to a file the user owns.
 * What it says about starting matches init.ts's agentSnippet (TDM-134): on an
 * `auto` board a plan starts at once; only tickets listed under `held` wait.
 */
export const SETUP_SNIPPET = `${SETUP_MARKER}
## Tandem

"Tandem" and "agent board" mean a board on the \`tandem\` MCP server: it holds the
agents' tickets, and a script checks each commit a ticket finishes against my
rules before it lands. Never plan work in a markdown file instead.

- Make one with the \`tandem\` server's create tool and give me the board URL it returns.
- Plan work on it with \`epic_propose\` (one task per unit of work). On an \`auto\`
  board it starts at once. A ticket the answer lists under \`held\` waits for me:
  relay the answer's \`tellHuman\` line, then call \`queue_wait\`.
- Working the queue: connect with the board's code → \`queue_next\` → \`task_claim\` →
  \`task_progress\` → \`task_complete\`. Only work a task you claimed.
- A rule I describe in chat: call \`rule_propose\`, never give me a \`tdmcli rule\` command to type.
- \`tdmcli init --write\` in a repo pins it to its own board.
`;

// ── Args ─────────────────────────────────────────────────────────────────────

export interface SetupOptions {
  /** Register into ./.mcp.json + ./CLAUDE.md instead of user scope. */
  project: boolean;
  /** Skip the CLAUDE.md snippet. */
  claudeMd: boolean;
  /** Write the `/tdm` skill. False with `--no-skill`. */
  skill: boolean;
  /** Passed through to `up`. */
  up: UpOptions;
  help: boolean;
}

/**
 * Parse `setup` flags (argv AFTER the word `setup`). Its own flags are peeled
 * off first; the rest are `up`'s (--port, --data-dir, --no-open, …) so the
 * server half accepts exactly what `tdmcli up` does.
 */
export function parseSetupArgs(
  argv: string[],
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
  recorded?: (dataDir: string) => number | null
): SetupOptions {
  const own = { project: false, claudeMd: true, skill: true, help: false };
  const rest: string[] = [];
  for (const arg of argv) {
    switch (arg) {
      case "--project":
        own.project = true;
        break;
      case "--no-claude-md":
        own.claudeMd = false;
        break;
      case "--no-skill":
        own.skill = false;
        break;
      case "--help":
      case "-h":
        own.help = true;
        break;
      default:
        rest.push(arg);
    }
  }
  let up: UpOptions;
  try {
    up = parseUpArgs(rest, env, "up", home, recorded);
  } catch (err) {
    if (err instanceof UpUsageError) {
      throw new UpUsageError(err.message.replace("`tdmcli up`", "`tdmcli setup`"));
    }
    throw err;
  }
  if (up.code) throw new UpUsageError('Unknown option "--code" for `tdmcli setup`');
  return { ...own, up };
}

export function setupHelp(): string {
  return (
    `tdmcli setup — set up Claude Code for Tandem, everywhere, in one go.\n` +
    `\n` +
    `Usage:\n` +
    `  tdmcli setup [--project] [--no-claude-md] [--no-skill] [--web | --no-open] [--port N] [--data-dir P]\n` +
    `\n` +
    `What it does:\n` +
    `  1. Registers the \`tandem\` MCP server with Claude Code at USER scope\n` +
    `     (\`${CLAUDE_MCP_ADD_COMMAND}\`), so the tools\n` +
    `     exist in every repo. Prints the command instead if \`claude\` isn't on PATH.\n` +
    `  2. Appends a short section to ~/.claude/CLAUDE.md teaching sessions what a\n` +
    `     Tandem board is and the queue loop. Idempotent (marker ${SETUP_MARKER}).\n` +
    `  3. Writes the /tdm skill to ~/.claude/skills/tdm/SKILL.md: typing /tdm in a\n` +
    `     Claude Code session in any repo opens the pane beside it. A tdm skill\n` +
    `     already there is left as it is.\n` +
    `  4. Starts the local server and opens the board (same as \`tdmcli up\`):\n` +
    `     the pane beside this terminal when a split can be opened here, else\n` +
    `     the browser.\n` +
    `\n` +
    `Options:\n` +
    `  --project        Do this for the current repo only: ./.mcp.json (merged,\n` +
    `                   never clobbered), ./CLAUDE.md and ./.claude/skills/tdm.\n` +
    `                   Creates no board: \`tdmcli init\` does that.\n` +
    `  --no-claude-md   Skip the CLAUDE.md snippet.\n` +
    `  --no-skill       Skip the /tdm skill.\n` +
    `  --web            Open the board in the browser, not the pane.\n` +
    `  --no-open        Open neither.\n` +
    `  --port N         Server port (default $PORT, else the running server's, else 7891).\n` +
    `  --data-dir P     Data directory (default $TANDEM_DATA_DIR, else ~/.tandem).\n` +
    `  -h, --help       This help.\n` +
    `\n` +
    `Safe to re-run. Restart Claude Code afterwards so it picks up the new server\n` +
    `and the /tdm skill.\n`
  );
}

// ── Deps ─────────────────────────────────────────────────────────────────────

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SetupDeps {
  /** The `up` half — the same deps `tdmcli up` runs on. */
  up: UpDeps;
  home: string;
  cwd: string;
  /** First `name` on PATH, or null (for `claude`). */
  which(name: string): string | null;
  /** Run a command, capturing its output; never throws on a non-zero exit. */
  run(cmd: string, args: string[]): Promise<RunResult>;
  readFile(path: string): string | null;
  writeFile(path: string, content: string): void;
  out(line: string): void;
  err(line: string): void;
}

/** Real deps: node:fs, node:child_process, plus the given `up` deps. */
export function nodeSetupDeps(up: UpDeps): SetupDeps {
  return {
    up,
    home: homedir(),
    cwd: process.cwd(),
    which: up.which,
    run: (cmd, args) =>
      new Promise<RunResult>((resolveRun) => {
        const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d) => (stdout += String(d)));
        child.stderr?.on("data", (d) => (stderr += String(d)));
        child.on("error", (e) => resolveRun({ code: 127, stdout, stderr: `${stderr}${e.message}\n` }));
        child.on("close", (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
      }),
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    writeFile: (p, c) => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, c, "utf8");
    },
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

// ── Pure pieces ──────────────────────────────────────────────────────────────

/** Where the snippet goes: `~/.claude/CLAUDE.md`, or `./CLAUDE.md` with --project. */
export function claudeMdPath(opts: Pick<SetupOptions, "project">, home: string, cwd: string): string {
  return opts.project ? join(cwd, "CLAUDE.md") : join(home, ".claude", "CLAUDE.md");
}

/**
 * Append the setup snippet unless it is already there. Returns null when
 * nothing needs writing. Marker-based like init.ts's appendSnippet.
 */
export function appendSetupSnippet(existing: string | null): string | null {
  const current = existing ?? "";
  if (current.includes(SETUP_MARKER)) return null;
  const body = current.replace(/\s*$/, "");
  return body ? `${body}\n\n${SETUP_SNIPPET}` : SETUP_SNIPPET;
}

/**
 * Merge the plain `tandem` server entry into a `.mcp.json` (project scope).
 * Like init.ts's mergeMcpConfig but with nothing to pin: an existing entry
 * keeps every field it has (command, args, env, canvas code); only a missing
 * command/args gets the npx default.
 */
export function mergeProjectMcpConfig(existing: McpConfig | null | undefined): McpConfig {
  const base: McpConfig = existing ? { ...existing } : {};
  const servers: Record<string, McpServerEntry> = { ...(base.mcpServers ?? {}) };
  const prior: McpServerEntry = { ...(servers[MCP_SERVER_KEY] ?? {}) };
  servers[MCP_SERVER_KEY] = {
    ...prior,
    command: prior.command ?? "npx",
    args: prior.args ?? ["-y", "tdmcli"],
  };
  base.mcpServers = servers;
  return base;
}

/** How `claude mcp add` reports a name that is already registered. */
export function isAlreadyRegistered(result: RunResult): boolean {
  return /already exists/i.test(`${result.stdout}\n${result.stderr}`);
}

// ── Flow ─────────────────────────────────────────────────────────────────────

export interface SetupReport {
  registered: "user" | "project" | "already" | "manual";
  claudeMd: "written" | "unchanged" | "skipped";
}

/**
 * Step 1: the MCP registration. Never fatal — a machine without `claude` on
 * PATH gets the exact command to run and everything else still happens.
 */
export async function registerMcpServer(opts: SetupOptions, deps: SetupDeps): Promise<SetupReport["registered"]> {
  if (opts.project) {
    const path = mcpConfigPath(deps.cwd);
    const raw = deps.readFile(path);
    const existing = raw === null ? null : parseMcpConfig(raw, path);
    if (existing?.mcpServers?.[MCP_SERVER_KEY]) {
      deps.out(`  MCP        ${path} already has a \`${MCP_SERVER_KEY}\` server: left as is.`);
      return "already";
    }
    deps.writeFile(path, serializeMcpConfig(mergeProjectMcpConfig(existing)));
    deps.out(`  MCP        registered \`${MCP_SERVER_KEY}\` in ${path} (this repo only).`);
    return "project";
  }

  if (!deps.which("claude")) {
    deps.out(`  MCP        \`claude\` is not on your PATH, so register it yourself once Claude Code is installed:`);
    deps.out(`             ${CLAUDE_MCP_ADD_COMMAND}`);
    return "manual";
  }
  const result = await deps.run("claude", CLAUDE_MCP_ADD_ARGS);
  if (result.code === 0) {
    deps.out(`  MCP        registered \`${MCP_SERVER_KEY}\` with Claude Code at user scope (every repo).`);
    return "user";
  }
  if (isAlreadyRegistered(result)) {
    deps.out(`  MCP        \`${MCP_SERVER_KEY}\` is already registered with Claude Code at user scope.`);
    return "already";
  }
  deps.err(`  MCP        \`${CLAUDE_MCP_ADD_COMMAND}\` failed (exit ${result.code}):`);
  for (const line of `${result.stdout}${result.stderr}`.trim().split("\n")) {
    if (line.trim()) deps.err(`             ${line}`);
  }
  deps.err(`             Run it yourself after fixing the above; the rest of setup continues.`);
  return "manual";
}

/** Step 2: the CLAUDE.md snippet. */
export function writeClaudeMdSnippet(opts: SetupOptions, deps: SetupDeps): SetupReport["claudeMd"] {
  if (!opts.claudeMd) {
    deps.out(`  CLAUDE.md  skipped (--no-claude-md).`);
    return "skipped";
  }
  const path = claudeMdPath(opts, deps.home, deps.cwd);
  const next = appendSetupSnippet(deps.readFile(path));
  if (next === null) {
    deps.out(`  CLAUDE.md  ${path} already has the Tandem section.`);
    return "unchanged";
  }
  deps.writeFile(path, next);
  deps.out(`  CLAUDE.md  added a Tandem section to ${path}.`);
  return "written";
}

/** Path of the `/tdm` skill setup writes: under `~/.claude`, or the repo's `.claude` with --project. */
export function setupSkillPath(opts: Pick<SetupOptions, "project">, home: string, cwd: string): string {
  return tdmSkillPath(opts.project ? cwd : home);
}

/**
 * Step 3: the `/tdm` skill, so the pane opens from inside any Claude Code
 * session with nothing installed globally. Written only when no `tdm` skill is
 * there: one already there is the owner's, or `init --pane`'s, and is left alone.
 */
export function writeTdmSkill(opts: SetupOptions, deps: SetupDeps): "written" | "unchanged" | "skipped" {
  if (!opts.skill) {
    deps.out(`  /tdm       skipped (--no-skill).`);
    return "skipped";
  }
  const path = setupSkillPath(opts, deps.home, deps.cwd);
  if (deps.readFile(path) !== null) {
    deps.out(`  /tdm       ${path} is already there: left as is.`);
    return "unchanged";
  }
  deps.writeFile(path, tdmSkill(SETUP_SKILL_SELF));
  deps.out(`  /tdm       wrote ${path}: /tdm in a Claude Code session opens the pane beside it.`);
  return "written";
}

/** `tdmcli setup`. Exit code: 0 unless the server could not start. */
export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<number> {
  if (opts.help) {
    deps.out(setupHelp());
    return 0;
  }
  deps.out("");
  deps.out(`Setting up Tandem${opts.project ? " for this repo" : " for Claude Code"}:`);
  deps.out("");
  await registerMcpServer(opts, deps);
  writeClaudeMdSnippet(opts, deps);
  const skill = writeTdmSkill(opts, deps);

  // Step 4: the server. runUp prints its own block (board URL, logs, stop).
  const code = await runUp(opts.up, deps.up);
  if (code !== 0) return code;

  // Tandem has no model in it: the work is asked for in an agent session, and the pane shows it.
  const pane = skill === "skipped" ? "`npx -y tdmcli pane` opens the" : "/tdm opens the";
  deps.out(`  Restart Claude Code so it picks up the \`${MCP_SERVER_KEY}\` server${skill === "skipped" ? "" : " and the /tdm skill"}.`);
  deps.out(`  Then in any session: build the usual way and tell the agent to use Tandem. ${pane}`);
  deps.out(`  pane beside the session. \`tdmcli init --write\` inside a repo pins it to its own board.`);
  deps.out("");
  return 0;
}
