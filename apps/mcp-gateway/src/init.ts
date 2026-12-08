/**
 * `tdmcli init` — zero to a connected canvas in ONE command (TDM-33).
 *
 * Run inside a project directory:
 *
 *   npx tdmcli init
 *
 * and it (1) creates a canvas on the hosted API, (2) registers the MCP server
 * in a project-scoped `.mcp.json` (merged, never clobbered) with the canvas
 * code in `env.TANDEM_CANVAS_CODE`, (3) prints the share code + board URL, and
 * (4) prints an AGENTS.md/CLAUDE.md snippet teaching the queue-first workflow
 * (`--write` appends it to AGENTS.md and imports that from CLAUDE.md, so Codex
 * and Claude Code both read it: planAgentDocs).
 *
 * `--pane` also adds a SessionStart hook that opens `tdmcli pane` to the
 * project's `.claude/settings.json` (merged, never under the home folder),
 * writes the `/tdm` skill that opens the pane again
 * (`.claude/skills/tdm/SKILL.md`), and prints a Codex hook block and a status
 * line for the owner to add himself. See docs/PANE.md.
 *
 * `--gate` sets up the decision gate with no board: a git pre-commit hook that
 * runs `check --staged --hook` (gate-hook.ts), and a Claude Code `Stop` hook in
 * the project's `.claude/settings.json` that runs `check --worktree --hook
 * claude` when a turn ends, merged the way `--pane` merges its hook. It prints
 * the Codex block and writes no Codex file. `--gate --remove` takes both out.
 * No canvas, no server, no .mcp.json. With `--pane` it also adds the pane's
 * SessionStart hook, still with no canvas. See docs/DECISIONS.md.
 *
 * The board init creates starts on the server's default policy, `auto`
 * (agents start at once; work waits only when it trips a rule), and init says
 * so in one line with how to switch. `--plan` puts it on plan mode instead
 * (`epic` on the wire): the owner's PATCH the pane's `P` sends
 * (pane/settings.ts setPolicyFromPane).
 *
 * Re-running is a NO-OP: the canvas code lives in `.mcp.json`, so a second run
 * reprints it and touches nothing (exit 0). `--force` creates a fresh canvas.
 *
 * Everything here is pure except `runInit`, which takes its filesystem and
 * network as injected deps (see `InitDeps`) so the logic is unit-testable
 * without touching either.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import { Gateway } from "./gateway.js";
import { hooksPlace, runGate } from "./gate-hook.js";
import { programThere, selfCommand, shellLine, shellQuote } from "./pane/open.js";
import { parseTraceMode } from "./trace.js";
import { DEFAULT_PORT, isLocalApiUrl, localUrl, resolveApiUrl, type RecordDeps } from "./up.js";
// pane/settings.js is imported when a policy is read or said, not here: it reaches launch/, which imports this file.
import type { ApprovalPolicy } from "./pane/settings.js";

const policyWords = () => import("./pane/settings.js");

// ── Config shapes ────────────────────────────────────────────────────────────

/** The MCP server key we own inside `mcpServers`. */
export const MCP_SERVER_KEY = "tandem";

/** Env var carrying the project's canvas code into the spawned gateway. */
export const CANVAS_CODE_ENV = "TANDEM_CANVAS_CODE";

/** Marker that makes the AGENTS.md/CLAUDE.md snippet idempotently detectable. */
export const SNIPPET_MARKER = "<!-- tandem:queue -->";

/** The agent docs `--write` writes: AGENTS.md (Codex reads it), then CLAUDE.md (Claude Code). See planAgentDocs. */
export const AGENT_DOC_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface McpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface McpConfig {
  mcpServers?: Record<string, McpServerEntry>;
  [key: string]: unknown;
}

// ── Args ─────────────────────────────────────────────────────────────────────

export interface InitOptions {
  /** Project directory to configure. Defaults to cwd. */
  dir: string;
  /** Canvas name for a freshly created canvas. Defaults to the folder name. */
  name?: string;
  /** Wire an EXISTING canvas by code instead of creating one. */
  code?: string;
  /** Append the agent snippet to AGENTS.md / CLAUDE.md. */
  write: boolean;
  /** Create a new canvas even if this project is already wired up. */
  force: boolean;
  /** Also add the session-start hook that opens `tdmcli pane` to .claude/settings.json. */
  pane: boolean;
  /** Install the gate's hooks (git pre-commit, Claude Code turn end): no canvas step. */
  gate: boolean;
  /** With `gate` alone: take its hooks out instead. */
  remove: boolean;
  /**
   * The worker agent (`.claude/agents/tandem-worker.md`). Absent: written when
   * init sets a project up, and not on a rerun, which changes nothing. True
   * (`--worker`): written on a rerun too. False (`--no-worker`): never.
   */
  worker?: boolean;
  /** Put the board init creates on plan mode (`--plan`) instead of the default, auto. */
  plan?: boolean;
  help: boolean;
}

export class InitUsageError extends Error {}

/**
 * Parse `init`'s flags (argv AFTER the `init` word). Unknown flags are a usage
 * error rather than being ignored — a silently-dropped `--name` would leave the
 * user with a canvas called the wrong thing and no signal.
 */
export function parseInitArgs(argv: string[], cwd: string): InitOptions {
  const opts: InitOptions = { dir: cwd, write: false, force: false, pane: false, gate: false, remove: false, help: false };

  const valueOf = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.startsWith("-")) {
      throw new InitUsageError(`${flag} needs a value`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Support both `--name x` and `--name=x`.
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = arg.startsWith("--") && eq > 0 ? arg.slice(eq + 1) : undefined;
    const take = (): string => (inline !== undefined ? inline : valueOf(flag, argv[++i]));

    switch (flag) {
      case "--name":
        opts.name = take().trim();
        break;
      case "--code":
        opts.code = take().trim().toUpperCase();
        break;
      case "--dir":
        opts.dir = resolve(cwd, take());
        break;
      case "--write":
        opts.write = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--pane":
        opts.pane = true;
        break;
      case "--gate":
        opts.gate = true;
        break;
      case "--remove":
        opts.remove = true;
        break;
      case "--worker":
        opts.worker = true;
        break;
      case "--no-worker":
        opts.worker = false;
        break;
      case "--plan":
        opts.plan = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new InitUsageError(`Unknown option "${arg}" for \`tdmcli init\``);
    }
  }

  if (opts.name === "") delete opts.name;
  if (opts.code === "") delete opts.code;
  if (opts.remove && (!opts.gate || opts.pane)) throw new InitUsageError("--remove goes with --gate alone: init --gate --remove");
  if (opts.gate && opts.worker !== undefined) throw new InitUsageError("--gate only installs hooks: run init --worker without it for the worker agent");
  if (opts.plan && opts.gate) throw new InitUsageError("--gate only installs hooks, with no board: run init --plan without it");
  if (opts.plan && opts.code !== undefined) {
    throw new InitUsageError("--plan sets the policy of the board init creates, not of one given with --code: s then P in tdmcli pane switches that one");
  }
  if (opts.gate && (opts.name !== undefined || opts.code !== undefined || opts.write || opts.force)) {
    throw new InitUsageError(
      "--gate only installs hooks, with no board: run init --gate (or init --pane --gate) without --name, --code, --write or --force, and init without it for the board"
    );
  }
  return opts;
}

/** Canvas name to use when `--name` wasn't given: the project folder's name. */
export function defaultCanvasName(dir: string): string {
  const base = basename(resolve(dir)).trim();
  return base && base !== "/" && base !== "." ? base : "Untitled board";
}

// ── .mcp.json: read / decide / merge ─────────────────────────────────────────

/** Path of the project-scoped MCP config Claude Code reads. */
export function mcpConfigPath(dir: string): string {
  return join(dir, ".mcp.json");
}

/**
 * The canvas code this project is already wired to, if any. Source of truth for
 * idempotency: it is the one place `init` writes the binding, and the gateway
 * reads the same var at runtime.
 */
export function readExistingCode(config: McpConfig | null | undefined): string | undefined {
  const entry = config?.mcpServers?.[MCP_SERVER_KEY];
  const code = entry?.env?.[CANVAS_CODE_ENV];
  return typeof code === "string" && code.trim() ? code.trim() : undefined;
}

export interface InitDecision {
  /** `reuse` = already wired, do nothing; `configure` = create/attach + write. */
  action: "reuse" | "configure";
  /** Present on `reuse`: the code already in `.mcp.json`. */
  existingCode?: string;
  reason: string;
}

/**
 * Should this run change anything? Pure so the idempotency contract is pinned
 * by a test rather than by reading the flow.
 */
export function decideInit(
  config: McpConfig | null | undefined,
  opts: { force?: boolean; code?: string }
): InitDecision {
  const existingCode = readExistingCode(config);
  if (opts.force) {
    return { action: "configure", reason: "--force: creating a new canvas" };
  }
  if (!existingCode) {
    return { action: "configure", reason: "no tandem server configured yet" };
  }
  if (opts.code && opts.code !== existingCode) {
    return {
      action: "configure",
      existingCode,
      reason: `repointing from ${existingCode} to ${opts.code}`,
    };
  }
  return {
    action: "reuse",
    existingCode,
    reason: "already configured",
  };
}

/**
 * Merge the tandem server into an existing `.mcp.json`, non-destructively:
 * other servers and unknown top-level keys are preserved verbatim, and an
 * existing tandem entry keeps its own `command`/`args` (a local-dev entry
 * pointing at `node dist/index.js` must survive an `init`) plus any extra env
 * it had. Only the canvas code is authoritative from this run.
 */
export function mergeMcpConfig(
  existing: McpConfig | null | undefined,
  opts: { code: string; apiUrl?: string }
): McpConfig {
  const base: McpConfig = existing ? { ...existing } : {};
  const servers: Record<string, McpServerEntry> = { ...(base.mcpServers ?? {}) };
  const prior: McpServerEntry = { ...(servers[MCP_SERVER_KEY] ?? {}) };

  const env: Record<string, string> = { ...(prior.env ?? {}) };
  env[CANVAS_CODE_ENV] = opts.code;
  // Only pin API_URL when pointing somewhere other than the hosted default —
  // baking the default in would freeze the package's own default forever.
  if (opts.apiUrl) env.API_URL = opts.apiUrl;

  servers[MCP_SERVER_KEY] = {
    ...prior,
    command: prior.command ?? "npx",
    args: prior.args ?? ["-y", "tdmcli"],
    env,
  };

  base.mcpServers = servers;
  return base;
}

/** Stable on-disk form: 2-space JSON with a trailing newline. */
export function serializeMcpConfig(config: McpConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Parse `.mcp.json`, turning a syntax error into an actionable message. */
export function parseMcpConfig(raw: string, path: string): McpConfig {
  const text = raw.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `${path} is not valid JSON, so it can't be merged safely — fix it (or move it aside) and re-run. (${err})`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} does not contain a JSON object.`);
  }
  return parsed as McpConfig;
}

// ── Agent snippet ────────────────────────────────────────────────────────────

/**
 * The 10-ish lines that turn a generic coding agent into a queue-first one.
 * Uses the intent-facade tool names (TDM-32), which are what the default
 * manifest advertises.
 */
export function agentSnippet(opts: { code: string; url: string; canvasName?: string }): string {
  const name = opts.canvasName?.trim();
  const title = name ? `## Tandem task queue — ${name} (\`${opts.code}\`)` : `## Tandem task queue (\`${opts.code}\`)`;
  return [
    SNIPPET_MARKER,
    title,
    "",
    `This project's work queue is a Tandem board: ${opts.url}`,
    "Start every session from the queue — never by reading the whole board.",
    "",
    `1. \`canvas_connect\` with code \`${opts.code}\` — returns a \`session\` handle; pass it on every later call.`,
    "2. `queue_next` — the approved tasks ready to pick up. Take ONE.",
    "3. `task_get` it for the full brief, then `task_claim` before touching anything.",
    "   `claimed: false` means a parallel session won it — go back to `queue_next`.",
    "4. `task_progress` with one line whenever long work moves or changes direction.",
    "5. `task_complete` with a result (the change, its files / commit) when it's done.",
    "",
    "New work goes through `epic_propose` (an epic and its tickets in one call) or `task_propose`; on an `auto` board it starts at once.",
    "A ticket the answer lists under `held` waits for the owner: relay the answer's `tellHuman` line, then call `queue_wait`.",
    "When the owner describes a rule, or corrects the same thing twice, call `rule_propose` and relay",
    "its `tellHuman` line. Never hand the owner a `tdmcli rule` command to type, and never write decisions.json.",
    "",
  ].join("\n");
}

/**
 * Append the snippet to an agent doc, unless it is already there (marker match
 * OR the code already appears — someone may have pasted it by hand without the
 * marker). Returns null when nothing needs writing.
 */
export function appendSnippet(existing: string, snippet: string, code: string): string | null {
  if (existing.includes(SNIPPET_MARKER) || existing.includes(code)) return null;
  const body = existing.replace(/\s*$/, "");
  return body ? `${body}\n\n${snippet}` : snippet;
}

/** The CLAUDE.md line that makes Claude Code read AGENTS.md too (a Claude Code import). */
export const CLAUDE_IMPORT_LINE = "@AGENTS.md";

/** True when a CLAUDE.md already imports AGENTS.md: `@AGENTS.md` or `@./AGENTS.md`, on its own line or in a sentence. */
export function importsAgentsMd(claude: string): boolean {
  return /(^|\s)@(\.\/)?AGENTS\.md(?![\w/-])/m.test(claude);
}

/** One agent doc `--write` writes, and the line init prints about it. */
export type AgentDocWrite = { file: (typeof AGENT_DOC_FILES)[number]; content: string; said: string };

/** What `--write` does to AGENTS.md and CLAUDE.md: the files to write, and every line to print, in order. */
export type AgentDocsPlan = { writes: AgentDocWrite[]; said: string[] };

const withNewline = (text: string) => (text.endsWith("\n") ? text : `${text}\n`);

/**
 * Where `--write` puts the section (TDM-127). Codex reads AGENTS.md and Claude
 * Code reads CLAUDE.md, so the section goes in AGENTS.md and CLAUDE.md imports
 * it with `@AGENTS.md`:
 *
 *   - neither file: AGENTS.md is started, and CLAUDE.md holding only the import;
 *   - only AGENTS.md: appended there, and CLAUDE.md is created with the import;
 *   - only CLAUDE.md: appended there, and no AGENTS.md is started;
 *   - both: appended to AGENTS.md, and the import added to CLAUDE.md unless it is there.
 *
 * A file that already carries the section (marker, or the code) is not written
 * again, and a CLAUDE.md that carries it gets no import, which would show the
 * section twice. `same`: CLAUDE.md is AGENTS.md (a link), so only AGENTS.md is
 * written. Pure: a second run over its own output writes nothing.
 */
export function planAgentDocs(
  docs: { agents: string | null; claude: string | null; same?: boolean },
  snippet: string,
  code: string
): AgentDocsPlan {
  const writes: AgentDocWrite[] = [];
  const said: string[] = [];
  const section = (file: AgentDocWrite["file"], existing: string | null) => {
    const next = appendSnippet(existing ?? "", snippet, code);
    if (next === null) said.push(`${file} already mentions this board: left alone.`);
    else {
      const line = existing === null ? `Wrote ${file} with the queue section.` : `Appended the queue section to ${file}.`;
      writes.push({ file, content: withNewline(next), said: line });
      said.push(line);
    }
  };
  const importLine = (content: string, line: string) => {
    writes.push({ file: "CLAUDE.md", content, said: line });
    said.push(line);
  };

  if (docs.agents === null && docs.claude !== null) {
    section("CLAUDE.md", docs.claude);
    return { writes, said };
  }
  section("AGENTS.md", docs.agents);
  if (docs.same && docs.agents !== null) {
    said.push(`CLAUDE.md and AGENTS.md are the same file: no \`${CLAUDE_IMPORT_LINE}\` needed.`);
  } else if (docs.claude === null) {
    importLine(`${CLAUDE_IMPORT_LINE}\n`, `Wrote CLAUDE.md holding \`${CLAUDE_IMPORT_LINE}\`: Claude Code reads AGENTS.md through it.`);
  } else if (!importsAgentsMd(docs.claude) && appendSnippet(docs.claude, snippet, code) !== null) {
    const body = docs.claude.replace(/\s*$/, "");
    importLine(
      body ? `${body}\n\n${CLAUDE_IMPORT_LINE}\n` : `${CLAUDE_IMPORT_LINE}\n`,
      `Added \`${CLAUDE_IMPORT_LINE}\` to CLAUDE.md: Claude Code reads AGENTS.md through it.`
    );
  }
  return { writes, said };
}

// ── --pane: the session-start hook, the Codex block, the status line ─────────

/** Path of the project's own Claude Code settings, the one file `--pane` writes. */
export function claudeSettingsPath(dir: string): string {
  return join(dir, ".claude", "settings.json");
}

/**
 * Which SessionStart sources open the pane: a new session and a resumed one.
 * Not `clear`, `compact` or `fork`, so a pane the owner closed does not come
 * back by itself in the middle of a session (compaction runs on its own).
 */
export const PANE_HOOK_MATCHER = "startup|resume";

/** Seconds the agent CLI waits on the hook. `pane --open` itself gives up after 1.5. */
export const PANE_HOOK_TIMEOUT = 10;

/** True for a hook command that opens the pane: the one `--pane` writes, whatever program path it names. */
export function isPaneHookCommand(command: unknown): boolean {
  return typeof command === "string" && /(^|\s)pane --open(\s|;|$)/.test(command);
}

/**
 * A shell command that runs `self` with `args`, but first checks that the
 * program is still there. A Node upgrade moves `process.execPath` and npx
 * clears its cache, so the path written today can be gone tomorrow. When it
 * is, the command prints one line on stderr and exits `missingExit`, instead
 * of the shell's "not found" and the exit code that comes with it.
 */
export function guardedCommand(self: string[], args: string[], missingExit: number): string {
  const missing = `tandem pane: ${self.join(" ")} is not there any more; run init --pane in this project again`;
  return `${programThere(self)} || { echo ${shellQuote(missing)} >&2; exit ${missingExit}; }; ${shellLine(self, args)}`;
}

/**
 * The Claude Code hook command. A program that is gone exits 2: for
 * SessionStart, Claude Code shows that stderr line to the user as a hook error
 * notice, does not show it to Claude, and the session goes on.
 */
export const claudePaneHookCommand = (self: string[]) => guardedCommand(self, ["pane", "--open"], 2);

/** The Codex hook command. Codex does not document exit 2 for SessionStart, so a missing program exits 0. */
export const codexPaneHookCommand = (self: string[]) => guardedCommand(self, ["pane", "--open"], 0);

/** The status line command: prints nothing at all when the program is gone. */
export const statusLineCommand = (self: string[]) => `${programThere(self)} && ${shellLine(self, ["pane", "--line"])}`;

type HookHandler = { type?: unknown; command?: unknown; [key: string]: unknown };
type HookGroup = { matcher?: unknown; hooks?: unknown; [key: string]: unknown };
export type ClaudeSettings = { hooks?: Record<string, unknown>; [key: string]: unknown };

/** One SessionStart group with the pane hook: the shape Claude Code and Codex both read. */
export function paneHookGroup(command: string): HookGroup {
  return { matcher: PANE_HOOK_MATCHER, hooks: [{ type: "command", command, timeout: PANE_HOOK_TIMEOUT }] };
}

export type PaneHookMerge = {
  /** `added`: a new group; `updated`: our hook's command changed; `unchanged`: nothing to write. */
  change: "added" | "updated" | "unchanged";
  settings: ClaudeSettings;
};

/**
 * Put the pane hook into Claude Code settings, keeping every other key and
 * every other hook, other SessionStart hooks included. Our hook is recognized
 * by its parsed command (`isPaneHookCommand`), not by the file's text, so a
 * reformatted file is still recognized and one written from another program
 * path is updated in place rather than added twice. A `hooks` or
 * `hooks.SessionStart` of the wrong type is an error: nothing is changed.
 */
export function mergePaneHook(existing: ClaudeSettings | null | undefined, command: string, path = ".claude/settings.json"): PaneHookMerge {
  return mergeHook(existing, { event: "SessionStart", what: "the pane hook", isOurs: isPaneHookCommand, command, group: paneHookGroup(command) }, path);
}

type OurHook = {
  event: string;
  /** For the error messages: "the pane hook". */
  what: string;
  isOurs: (command: unknown) => boolean;
  command: string;
  /** The group to append when none of ours is there. */
  group: HookGroup;
};

/** The groups of `settings.hooks[event]`, after checking the shapes. Throws, changing nothing, on a wrong one. */
function hookGroups(settings: ClaudeSettings, event: string, what: string, path: string, doing = "added"): HookGroup[] {
  const hooks = settings.hooks;
  if (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks))) {
    throw new Error(`${path}: "hooks" is not an object, so ${what} can't be ${doing} safely. Fix it and re-run.`);
  }
  const list = hooks?.[event];
  if (list !== undefined && !Array.isArray(list)) {
    throw new Error(`${path}: "hooks.${event}" is not a list, so ${what} can't be ${doing} safely. Fix it and re-run.`);
  }
  return (list ?? []) as HookGroup[];
}

/** Put one of our hooks into Claude Code settings: see mergePaneHook, which is this for SessionStart. */
function mergeHook(existing: ClaudeSettings | null | undefined, ours: OurHook, path: string): PaneHookMerge {
  const settings: ClaudeSettings = existing ? { ...existing } : {};
  const hooks = settings.hooks;
  const groups = hookGroups(settings, ours.event, ours.what, path);
  const { command } = ours;

  for (let g = 0; g < groups.length; g++) {
    const list = groups[g]?.hooks;
    if (!Array.isArray(list)) continue;
    for (let h = 0; h < list.length; h++) {
      const handler = list[h] as HookHandler;
      if (!handler || typeof handler !== "object" || !ours.isOurs(handler.command)) continue;
      if (handler.command === command) return { change: "unchanged", settings: existing ?? {} };
      const nextList = list.map((x, i) => (i === h ? { ...handler, command } : x));
      const nextGroups = groups.map((x, i) => (i === g ? { ...x, hooks: nextList } : x));
      return { change: "updated", settings: { ...settings, hooks: { ...hooks, [ours.event]: nextGroups } } };
    }
  }
  return { change: "added", settings: { ...settings, hooks: { ...(hooks ?? {}), [ours.event]: [...groups, ours.group] } } };
}

/**
 * Take our hooks out of `hooks[event]`, keeping everything else. A group left
 * with no handler goes, then an empty event list, then an empty `hooks`.
 */
export function removeHook(
  existing: ClaudeSettings | null | undefined,
  event: string,
  isOurs: (command: unknown) => boolean,
  path = ".claude/settings.json"
): { removed: boolean; settings: ClaudeSettings } {
  const settings: ClaudeSettings = existing ? { ...existing } : {};
  const groups = hookGroups(settings, event, "the gate's hook", path, "taken out");
  let removed = false;
  const kept: HookGroup[] = [];
  for (const group of groups) {
    const list = group?.hooks;
    if (!Array.isArray(list)) {
      kept.push(group);
      continue;
    }
    const rest = list.filter((h) => !(h && typeof h === "object" && isOurs((h as HookHandler).command)));
    if (rest.length === list.length) kept.push(group);
    else {
      removed = true;
      if (rest.length) kept.push({ ...group, hooks: rest });
    }
  }
  if (!removed) return { removed, settings: existing ?? {} };
  const hooks: Record<string, unknown> = { ...(settings.hooks ?? {}) };
  if (kept.length) hooks[event] = kept;
  else delete hooks[event];
  const next: ClaudeSettings = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return { removed, settings: next };
}

// ── --gate: the turn-end hook ────────────────────────────────────────────────

/**
 * Seconds Claude Code and Codex wait on the turn-end check before cancelling
 * it, which ends the turn with no decision. A clean check takes well under a
 * second; the default (600) would hold a turn for ten minutes.
 */
export const GATE_STOP_TIMEOUT = 30;

/** True for the turn-end hook `--gate` writes, whatever program path it names. */
export function isGateStopCommand(command: unknown): boolean {
  return typeof command === "string" && /(^|\s)check --worktree --hook (claude|codex)(\s|;|$)/.test(command);
}

/**
 * The turn-end hook command. A program that is gone prints the Stop hook's
 * JSON with one `systemMessage` line for the user and exits 0: never exit 2,
 * which both agents read as "keep working".
 */
export function gateStopCommand(self: string[], caller: "claude" | "codex"): string {
  const missing = `tandem gate: ${self.join(" ")} is not there any more, so this turn was not checked; run init --gate in this project again.`;
  return (
    `${programThere(self)} || { printf '%s\\n' ${shellQuote(JSON.stringify({ systemMessage: missing }))}; exit 0; }; ` +
    shellLine(self, ["check", "--worktree", "--hook", caller])
  );
}

/** One Stop group: Stop takes no matcher in Claude Code or Codex. */
export function gateStopGroup(command: string): HookGroup {
  return { hooks: [{ type: "command", command, timeout: GATE_STOP_TIMEOUT }] };
}

/** The `.codex/hooks.json` block `--gate` prints (never writes); with `--pane`, the pane's hook too. */
export function codexGateBlock(self: string[], withPane: boolean): string {
  const hooks: Record<string, HookGroup[]> = {};
  if (withPane) hooks.SessionStart = [paneHookGroup(codexPaneHookCommand(self))];
  hooks.Stop = [gateStopGroup(gateStopCommand(self, "codex"))];
  return JSON.stringify({ hooks }, null, 2);
}

/**
 * The project settings file `--gate` may write. Refused when it would be your
 * user settings (`~/.claude/settings.json`, which every project reads) or
 * inside `~/.claude`.
 */
export function gateSettingsPath(dir: string, home: string = homedir()): string {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const d = real(dir);
  const h = real(home);
  const userDir = join(h, ".claude");
  if (d === h || d === userDir || d.startsWith(userDir + sep)) {
    throw new Error(
      `${dir} is ${d === h ? "your home folder" : "inside ~/.claude"}: its .claude/settings.json would be your settings for every project, ` +
        `so init --gate does not write it. Run it in a project folder.`
    );
  }
  return claudeSettingsPath(dir);
}

/** The `.codex/hooks.json` file `--pane` prints for Codex (never writes). */
export function codexHooksBlock(self: string[]): string {
  return JSON.stringify({ hooks: { SessionStart: [paneHookGroup(codexPaneHookCommand(self))] } }, null, 2);
}

/** The `statusLine` settings `--pane` prints for Claude Code (never writes). */
export function statusLineBlock(self: string[]): string {
  return JSON.stringify({ statusLine: { type: "command", command: statusLineCommand(self), refreshInterval: 10 } }, null, 2);
}

// ── --pane: the /tdm skill ───────────────────────────────────────────────────

/** In our skill file, so a rerun updates it and a `tdm` skill the owner wrote is left alone. */
export const TDM_SKILL_MARKER = "<!-- tandem:tdm-skill -->";

/** Path of the project skill `--pane` writes: `/tdm` in Claude Code. */
export function tdmSkillPath(dir: string): string {
  return join(dir, ".claude", "skills", "tdm", "SKILL.md");
}

/**
 * The `/tdm` skill: opens the pane beside the session again, for a pane closed
 * with `q` (the session-start hook and the connect only open it once). The
 * command is one plain command, the program that ran init, because Claude Code
 * runs a skill's `!` command only when `allowed-tools` allows it exactly, and
 * runs it before the model sees the skill: the model's part is one line.
 */
export function tdmSkill(self: string[]): string {
  const command = shellLine(self, ["pane", "--open"]);
  return [
    "---",
    "name: tdm",
    "description: Open the Tandem pane (the board and the questions waiting on the owner) in a split beside this session. Use when the user types /tdm or asks to open, reopen or show the Tandem pane.",
    `allowed-tools: Bash(${command})`,
    "---",
    "",
    TDM_SKILL_MARKER,
    "",
    "This command has already run. It opens the Tandem pane in a split beside this session, and does nothing when the pane is already there:",
    "",
    `!\`${command}\``,
    "",
    "If it shows no output, answer with exactly: The Tandem pane is open beside this session.",
    "If it printed a line, show that line as it is and add nothing.",
    "Call no tool and say nothing else.",
    "",
  ].join("\n");
}

export type TdmSkillPlan = { path: string; content: string; change: "added" | "updated" | "unchanged" | "kept" };

/** What to do with the skill file: ours is written or updated, the owner's own `tdm` skill is kept. */
export function planTdmSkill(dir: string, self: string[], existing: string | null): TdmSkillPlan {
  const path = tdmSkillPath(dir);
  const content = tdmSkill(self);
  const change = existing === null ? "added" : existing === content ? "unchanged" : existing.includes(TDM_SKILL_MARKER) ? "updated" : "kept";
  return { path, content, change };
}

/** Write the skill when it is new or ours and stale, and say what happened. Nothing is said when nothing changed. */
function applyTdmSkill(dir: string, self: string[], deps: InitDeps, shown?: string): void {
  const plan = planTdmSkill(dir, self, deps.readFile(tdmSkillPath(dir)));
  const name = shown ?? plan.path;
  if (plan.change === "added" || plan.change === "updated") {
    deps.makeDir?.(dirname(plan.path));
    deps.writeFile(plan.path, plan.content);
  }
  if (plan.change === "added") deps.out(`  Wrote ${name}: type /tdm in Claude Code to open the pane again after you close it.`);
  else if (plan.change === "updated") deps.out(`  Updated ${name} (/tdm) to run ${self.join(" ")}.`);
  else if (plan.change === "kept") deps.out(`  ${name} is your own skill, so /tdm was not written.`);
}

// ── The worker agent (TDM-38) ────────────────────────────────────────────────

/** The name an orchestrator spawns a worker under: the Agent tool's `subagent_type`. */
export const WORKER_AGENT_NAME = "tandem-worker";

/** The Tandem tools a worker calls, as Claude Code names the tools of the MCP server init registers. */
export const WORKER_TANDEM_TOOLS = ["canvas_connect", "task_claim", "task_get", "task_progress", "task_complete"].map((t) => `mcp__${MCP_SERVER_KEY}__${t}`);

/** Path of the project agent init writes. Claude Code reads `.claude/agents/` and picks a new file up without a restart. */
export function workerAgentPath(dir: string): string {
  return join(dir, ".claude", "agents", `${WORKER_AGENT_NAME}.md`);
}

/**
 * The worker agent: a Claude Code subagent that works one ticket and carries
 * only the tools that takes. A general-purpose subagent starts with every
 * tool's schema in its context (about 42k tokens measured, against 23k for a
 * read-only one in the same session); `tools` is the field that sets that, and
 * the body below is the agent's whole system prompt. The project's CLAUDE.md
 * is still loaded: it is where the project's build and commit rules are.
 */
export function workerAgent(): string {
  return [
    "---",
    `name: ${WORKER_AGENT_NAME}`,
    "description: Works ONE Tandem ticket from a `handoff` block. An orchestrator spawns one per ready ticket and pastes that ticket's handoff in as the prompt.",
    `tools: Read, Edit, Write, Bash, Grep, Glob, ${WORKER_TANDEM_TOOLS.join(", ")}`,
    "---",
    "",
    "You work one Tandem ticket. Your prompt is its `handoff` block: follow its steps in order.",
    "",
    "1. `canvas_connect` with the handoff's code, role `executor`, a name, and its `parentAgentId`. Pass the `session` it returns on every later call.",
    "2. `task_claim` the ticket. `claimed: false`: stop and say who holds it. Do not look for other work.",
    "3. `task_get` the ticket: its body, the linked notes and the epic's body are the whole brief.",
    "4. Do the work inside the ticket's surface. `task_progress` one line per finished step.",
    "5. Build and test as the project's instructions say. Commit only the files you changed, with the ticket's ref in the message. Never push.",
    "6. `task_complete` with what changed, where, and the commit. A failure you cannot fix: `status: \"failed\"` with the error.",
    "",
    "Your last message is read by the orchestrator, not a person: the ticket's ref, done or failed, the commit, and anything it must decide.",
    "",
  ].join("\n");
}

/** Write the worker agent when the project has none by that name. A file that is there is never overwritten. */
function applyWorkerAgent(dir: string, deps: InitDeps): void {
  const path = workerAgentPath(dir);
  if (deps.readFile(path) !== null) {
    deps.out(`  ${path} is there already: left as it is.`);
    return;
  }
  deps.makeDir?.(dirname(path));
  deps.writeFile(path, workerAgent());
  deps.out(`  Wrote ${path}: an orchestrator spawns each worker as the \`${WORKER_AGENT_NAME}\` agent, which starts with a small tool set.`);
}

/** What `--pane` will write, worked out before anything else is written. */
type PanePlan = { dir: string; path: string; merge: PaneHookMerge; self: string[] };

function planPane(opts: InitOptions, deps: InitDeps): PanePlan {
  const path = claudeSettingsPath(opts.dir);
  const self = deps.self ?? selfCommand();
  const raw = deps.readFile(path);
  // Same parse and message as .mcp.json: a file that is not valid JSON is left alone.
  const existing = raw === null ? null : (parseMcpConfig(raw, path) as ClaudeSettings);
  return { dir: opts.dir, path, self, merge: mergePaneHook(existing, claudePaneHookCommand(self), path) };
}

function applyPane(plan: PanePlan, deps: InitDeps): void {
  const { path, merge, self } = plan;
  if (merge.change !== "unchanged") {
    deps.makeDir?.(dirname(path));
    deps.writeFile(path, serializeMcpConfig(merge.settings as McpConfig));
  }
  // The output before this already ends in a blank line.
  if (merge.change === "unchanged") deps.out(`  ${path} already opens the pane when a session starts. Nothing changed.`);
  else {
    deps.out(
      merge.change === "added"
        ? `  Wrote ${path} (hooks.SessionStart): Claude Code opens the pane when a session starts.`
        : `  Updated the pane hook in ${path} to run ${self.join(" ")}.`
    );
    deps.out("  Start a new Claude Code session in this folder to use it. The pane opens in tmux, or in Ghostty on macOS.");
  }
  applyTdmSkill(plan.dir, self, deps);
  deps.out("");
  deps.out("  Codex: add this to .codex/hooks.json yourself (init does not write it).");
  deps.out("  Codex runs a project's hooks only in a trusted project, after you review them in /hooks.");
  deps.out("");
  for (const line of codexHooksBlock(self).split("\n")) deps.out(`  ${line}`);
  deps.out("");
  deps.out("  Status line (optional, not written: a project has one status line and you may have your own).");
  deps.out("  Add this to .claude/settings.json to show what waits on you under the Claude Code prompt:");
  deps.out("");
  for (const line of statusLineBlock(self).split("\n")) deps.out(`  ${line}`);
  deps.out("");
}

// ── --gate: the flow ─────────────────────────────────────────────────────────

/**
 * `init --gate [--pane] [--remove]`. Everything is read and checked before
 * anything is written: not a git repo, a hooks folder init may not write, a
 * settings file that is not JSON or is your user settings, each refuses with
 * one line and changes nothing.
 */
function runGateInit(opts: InitOptions, deps: InitDeps): number {
  const self = deps.self ?? selfCommand();
  hooksPlace(opts.dir, self);
  const path = gateSettingsPath(opts.dir, deps.home);
  const shown = relative(opts.dir, path) || path;
  const raw = deps.readFile(path);
  const existing = raw === null ? null : (parseMcpConfig(raw, path) as ClaudeSettings);

  if (opts.remove) {
    const removal = removeHook(existing, "Stop", isGateStopCommand, path);
    runGate({ dir: opts.dir, remove: true, self, out: deps.out });
    if (!removal.removed) {
      deps.out(raw === null ? `  There is no ${shown} here. Nothing changed.` : `  ${shown} has no turn-end gate hook in it. Nothing changed.`);
    } else if (!Object.keys(removal.settings).length && deps.removeFile) {
      deps.removeFile(path);
      deps.removeDirIfEmpty?.(dirname(path));
      deps.out(`  Removed ${shown}: the turn-end hook was all it held.`);
    } else {
      deps.writeFile(path, serializeMcpConfig(removal.settings as McpConfig));
      deps.out(`  Took the turn-end hook out of ${shown} (hooks.Stop); the rest of the file is as it was.`);
    }
    return 0;
  }

  const pane = opts.pane ? mergePaneHook(existing, claudePaneHookCommand(self), path) : null;
  const command = gateStopCommand(self, "claude");
  const stop = mergeHook(
    pane ? pane.settings : existing,
    { event: "Stop", what: "the turn-end hook", isOurs: isGateStopCommand, command, group: gateStopGroup(command) },
    path
  );
  runGate({ dir: opts.dir, remove: false, self, out: deps.out });
  if (stop.change !== "unchanged" || (pane && pane.change !== "unchanged")) {
    deps.makeDir?.(dirname(path));
    deps.writeFile(path, serializeMcpConfig(stop.settings as McpConfig));
  }
  const said = {
    added: `  Wrote ${shown} (hooks.Stop): when a Claude Code turn ends, the decision gate (check --worktree) runs over the uncommitted work.`,
    updated: `  Updated the turn-end hook in ${shown} to run ${self.join(" ")}.`,
    unchanged: `  ${shown} already runs the decision gate when a Claude Code turn ends. Nothing changed.`,
  };
  deps.out(said[stop.change]);
  if (pane) {
    deps.out(
      pane.change === "added"
        ? `  Wrote ${shown} (hooks.SessionStart): Claude Code opens the pane when a session starts.`
        : pane.change === "updated"
          ? `  Updated the pane hook in ${shown} to run ${self.join(" ")}.`
          : `  ${shown} already opens the pane when a session starts. Nothing changed.`
    );
  }
  if (stop.change !== "unchanged" || (pane && pane.change !== "unchanged")) {
    deps.out("  Start a new Claude Code session in this folder to use it.");
  }
  if (opts.pane) applyTdmSkill(opts.dir, self, deps);
  deps.out("");
  deps.out("  Codex: add this to .codex/hooks.json yourself (init does not write it).");
  deps.out("  Codex runs a project's hooks only in a trusted project, and skips a new or changed hook until you review it in /hooks.");
  deps.out("");
  for (const line of codexGateBlock(self, opts.pane).split("\n")) deps.out(`  ${line}`);
  deps.out("");
  if (opts.pane) {
    deps.out("  Status line (optional, not written: a project has one status line and you may have your own).");
    deps.out("  Add this to .claude/settings.json to show what waits on you under the Claude Code prompt:");
    deps.out("");
    for (const line of statusLineBlock(self).split("\n")) deps.out(`  ${line}`);
    deps.out("");
  }
  return 0;
}

// ── The board's approval policy ─────────────────────────────────────────────

/** How to switch a board's policy later, in init's lines. */
export const SWITCH_POLICY = "s then P in tdmcli pane switches it";

/** What putting the new board on plan mode came to. */
export type PlanModeOutcome = { ok: true } | { ok: false; why: string; policy?: ApprovalPolicy };

/** Reading and setting a board's policy, as init does it. */
export interface PolicyCalls {
  /** The board's policy now: `GET /api/canvases/{code}`, no credential. Undefined when it could not be read. */
  read(code: string): Promise<ApprovalPolicy | undefined>;
  /** Put the board on plan mode as the local owner. */
  setPlan(code: string): Promise<PlanModeOutcome>;
}

/**
 * The policy calls against the server at `apiUrl`. Plan mode goes out as
 * `epic`: the server stores `epic`, and once it takes `plan` as an alias for it
 * (TDM-95) it stores `epic` for that too, so `epic` works on either. A board
 * already on it is left alone. The PATCH is the pane's owner write (local mode,
 * the board page's cookie); init runs no terminal check, as moving to plan mode
 * only adds a gate.
 */
export function serverPolicy(apiUrl: string, timeoutMs = 5000): PolicyCalls {
  return {
    read: async (code) => {
      const { readPolicy } = await policyWords();
      const now = await readPolicy(apiUrl, code, timeoutMs).catch(() => undefined);
      return now?.ok ? now.policy : undefined;
    },
    setPlan: async (code) => {
      const { readPolicy, setPolicyFromPane } = await policyWords();
      const now = await readPolicy(apiUrl, code, timeoutMs).catch(() => undefined);
      if (!now?.ok) return { ok: false, why: `the policy could not be read: ${now?.why ?? "the server did not answer"}` };
      if (now.policy === "epic") return { ok: true };
      const set = await setPolicyFromPane(now.policy, "epic", {
        check: () => [],
        apiUrl,
        code,
        canvasToken: () => Promise.reject(new Error("no canvas token is sent")),
        timeoutMs,
      }).catch(() => ({ changed: false, refused: "the server did not answer" }));
      return set.changed ? { ok: true } : { ok: false, why: set.refused ?? "unknown", policy: now.policy };
    },
  };
}

/** The one line init prints about the new board's policy. */
export async function policyLine(policy: ApprovalPolicy): Promise<string> {
  const { policyLabel, policySentence } = await policyWords();
  return `  Policy  ${policyLabel(policy)}: ${policySentence(policy)} ${SWITCH_POLICY}${policy === "auto" ? " to plan, or run init --plan for a new board" : ""}.`;
}

// ── Flow ─────────────────────────────────────────────────────────────────────

export interface CanvasHandle {
  code: string;
  name: string;
  url: string;
  /** Private one-time ownership link, only for a canvas this run created. */
  claimUrl?: string;
}

export interface InitDeps {
  /** Create a new canvas on the API. */
  createCanvas(name: string): Promise<CanvasHandle>;
  /** Validate + resolve an existing canvas by code (`--code`). */
  connectCanvas(code: string): Promise<CanvasHandle>;
  /** Public web origin, for printing a board URL without a network call. */
  webUrl: string;
  /** API base, pinned into .mcp.json only when it isn't the hosted default. */
  apiUrl?: string;
  readFile(path: string): string | null;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  /** A path with its links resolved, so `--write` sees a CLAUDE.md that links to AGENTS.md. Absent: no file is taken for another. */
  realPath?(path: string): string;
  /** Create a directory and its parents (`--pane`'s `.claude/`). */
  makeDir?(path: string): void;
  /** How the hook starts this program again (`--pane`, `--gate`). Default: selfCommand(). */
  self?: string[];
  /** Delete a file (`--gate --remove`, when the turn-end hook was all the settings file held). */
  removeFile?(path: string): void;
  /** Delete a folder if it is empty, else leave it (`--gate --remove`'s `.claude/`). */
  removeDirIfEmpty?(path: string): void;
  /** The home folder `--gate` never writes settings under. Default: os.homedir(). */
  home?: string;
  /** Reading and setting the new board's policy (`serverPolicy`). Absent: the policy is taken to be auto, the server's default, and `--plan` cannot be done. */
  policy?: PolicyCalls;
  out(line: string): void;
}

/** A line from the server's start-up (up.ts), as init prints it: indented like init's own, without the `[tandem]` tag. */
export function initErrLine(line: string): string {
  return `  ${line.replace(/^\[tandem\] /, "")}`;
}

/**
 * init's network half, as index.ts wires it: a Gateway on the server
 * `resolveApiUrl` names (API_URL, else the running server `up` recorded, else
 * 7891), which `autoStart` starts on that URL's port when nothing answers.
 * API_URL is pinned into .mcp.json only when it is set and not the default: a
 * local port is read from the record each time, never written down.
 *
 * The Gateway's request log ("[tandem] POST /api/canvases -> 201 (9ms)", the
 * "Connected to canvas" line) goes to `err` only with MCP_TRACE on, the switch
 * the per-call trace already uses; otherwise init prints none of it. The
 * auto-start's own lines go to `autoStart` as `err`, through initErrLine.
 */
export function initNetDeps(
  env: NodeJS.ProcessEnv,
  opts: {
    autoStart?: (apiUrl: string, err: (line: string) => void) => Promise<boolean>;
    record?: RecordDeps;
    home?: string;
    /** Where the request log (MCP_TRACE on) and the auto-start's lines go. Default: stderr. */
    err?: (line: string) => void;
  } = {}
): Pick<InitDeps, "webUrl" | "apiUrl" | "createCanvas" | "connectCanvas" | "policy"> {
  const apiUrl = resolveApiUrl(env, opts.record, opts.home);
  const webUrl = (env.PUBLIC_URL?.trim() || apiUrl).replace(/\/$/, "");
  const start = opts.autoStart;
  const err = opts.err ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const gateway = new Gateway({
    apiUrl,
    webUrl,
    userToken: env.TANDEM_TOKEN?.trim() || undefined,
    autoStart: start && isLocalApiUrl(apiUrl) ? () => start(apiUrl, (line) => err(initErrLine(line))) : undefined,
    log: parseTraceMode(env) === "off" ? () => {} : (line) => err(line.replace(/\n$/, "")),
  });
  const toHandle = (s: { canvasCode: string; canvasName: string; claimToken?: string }): CanvasHandle => ({
    code: s.canvasCode,
    name: s.canvasName,
    url: gateway.canvasUrl(s.canvasCode),
    claimUrl: s.claimToken ? gateway.canvasClaimUrl(s.canvasCode, s.claimToken) : undefined,
  });
  return {
    webUrl,
    apiUrl: env.API_URL?.trim() && apiUrl !== localUrl(DEFAULT_PORT) ? apiUrl : undefined,
    createCanvas: async (name) => toHandle(await gateway.createCanvas(name)),
    connectCanvas: async (code) => toHandle(await gateway.connectWithCode(code)),
    // The new board's policy: read to say it, and set by --plan (plan mode, as the local owner).
    policy: serverPolicy(apiUrl),
  };
}

/** Real deps backed by node:fs + stdout. Network deps come from initNetDeps. */
export function fsDeps(): Pick<InitDeps, "readFile" | "writeFile" | "exists" | "realPath" | "makeDir" | "removeFile" | "removeDirIfEmpty" | "out"> {
  return {
    readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
    writeFile: (p, c) => writeFileSync(p, c, "utf8"),
    exists: (p) => existsSync(p),
    realPath: (p) => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    },
    makeDir: (p) => mkdirSync(p, { recursive: true }),
    removeFile: (p) => rmSync(p),
    removeDirIfEmpty: (p) => {
      try {
        rmdirSync(p);
      } catch {
        // Not empty, or not there: left as it is.
      }
    },
    out: (line) => process.stdout.write(`${line}\n`),
  };
}

export function initHelp(): string {
  return [
    "tdmcli init: create a board, wire it into this project, print the agent snippet.",
    "",
    "Usage:",
    "  npx tdmcli init [options]",
    "",
    "Options:",
    "  --name <name>   Name for the new board. Default: this folder's name.",
    "  --code <CODE>   Use an EXISTING board instead of creating one.",
    "  --write         Append the agent section to AGENTS.md and import it from",
    "                  CLAUDE.md (@AGENTS.md), so Codex and Claude Code both read",
    "                  it. A repo with only a CLAUDE.md gets the section there.",
    "  --force         Create a new board even if this project is already wired.",
    "  --pane          Also open `tdmcli pane` when a Claude Code session starts",
    "                  (a hook in .claude/settings.json) and add the /tdm skill that",
    "                  opens it again (.claude/skills/tdm/SKILL.md); prints the Codex",
    "                  hook and a status line to add yourself.",
    "  --gate          Only install the decision gate's hooks, with no board: a git",
    "                  pre-commit hook (check --staged before every commit) and a",
    "                  Claude Code turn-end hook in .claude/settings.json (check",
    "                  --worktree when a turn ends); prints the Codex hook to add",
    "                  yourself. With --pane, also the pane's session-start hook.",
    "  --gate --remove Take both hooks out again.",
    "  --worker        On a project already set up: write the worker agent (below).",
    "  --no-worker     Do not write the worker agent.",
    "  --plan          Put the new board on plan mode: an agent's epic waits for",
    "                  approval, then its tickets start. Without it the board is on",
    "                  auto: agents start at once and work waits only when it trips",
    "                  a rule. s then P in tdmcli pane switches either way later.",
    "  --dir <path>    Project directory to configure. Default: cwd.",
    "  -h, --help      Show this help.",
    "",
    "Writes .mcp.json (merged: other MCP servers are left alone) with the board's",
    `code in env.${CANVAS_CODE_ENV}, and .claude/agents/${WORKER_AGENT_NAME}.md: the`,
    "Claude Code agent an orchestrator spawns each worker as, limited to the file",
    "tools and the five Tandem tools a ticket takes, so a worker starts with a",
    "smaller context. A file already there is never overwritten. Re-running prints",
    "the existing code and changes nothing. Ticket worktrees start from HEAD, so",
    "commit the files init writes. MCP_TRACE=1 prints each request to the server.",
  ].join("\n");
}

/**
 * Run the init flow. Returns the process exit code (0 = success or no-op).
 */
export async function runInit(opts: InitOptions, deps: InitDeps): Promise<number> {
  if (opts.help) {
    deps.out(initHelp());
    return 0;
  }
  // The hooks need no canvas, no server and no .mcp.json: nothing below runs.
  if (opts.gate) return runGateInit(opts, deps);

  const configPath = mcpConfigPath(opts.dir);
  const raw = deps.readFile(configPath);
  const config = raw === null ? null : parseMcpConfig(raw, configPath);
  const decision = decideInit(config, { force: opts.force, code: opts.code });
  // Read and check .claude/settings.json before anything is created or written.
  const pane = opts.pane ? planPane(opts, deps) : null;

  // Every file this run writes, for the last line (commitLine).
  const wrote: string[] = [];
  const real = deps;
  deps = {
    ...real,
    writeFile: (path, content) => {
      real.writeFile(path, content);
      wrote.push(path);
    },
  };
  const sayCommit = () => {
    const line = commitLine(opts.dir, wrote);
    if (line) deps.out(line);
  };

  // ── Already wired: print and get out without touching disk or the network.
  if (decision.action === "reuse") {
    const code = decision.existingCode!;
    deps.out("");
    deps.out("  Tandem is already set up in this project.");
    deps.out("");
    deps.out(`  Code    ${code}`);
    deps.out(`  Board   ${deps.webUrl}/c/${code}`);
    deps.out("");
    deps.out(`  .mcp.json already points the "${MCP_SERVER_KEY}" MCP server at it. Nothing changed.`);
    deps.out("  Re-run with --force to create a new board, or --code <CODE> to point at another.");
    if (opts.plan) deps.out(`  --plan sets the policy of a new board only: this board keeps its policy; ${SWITCH_POLICY}.`);
    deps.out("");
    // A rerun changes nothing; --worker adds the agent to a project set up before it existed.
    if (opts.worker === true) applyWorkerAgent(opts.dir, deps);
    if (pane) applyPane(pane, deps);
    sayCommit();
    return 0;
  }

  // ── Get a canvas: attach to the given code, or create one.
  const canvas = opts.code
    ? await deps.connectCanvas(opts.code)
    : await deps.createCanvas(opts.name || defaultCanvasName(opts.dir));

  // ── Register the MCP server (merge, never clobber).
  const merged = mergeMcpConfig(config, { code: canvas.code, apiUrl: deps.apiUrl });
  deps.writeFile(configPath, serializeMcpConfig(merged));
  const otherServers = Object.keys(merged.mcpServers ?? {}).filter((k) => k !== MCP_SERVER_KEY);

  const snippet = agentSnippet({ code: canvas.code, url: canvas.url, canvasName: canvas.name });

  // ── The board's policy: plan mode when asked for, else said as it is.
  let policy: string;
  let planFailed = false;
  if (opts.plan) {
    const set = deps.policy ? await deps.policy.setPlan(canvas.code) : ({ ok: false, why: "no server to send it to" } as PlanModeOutcome);
    if (set.ok) policy = await policyLine("epic");
    else {
      planFailed = true;
      const { policyName } = await policyWords();
      policy = `  Policy  not set to plan: ${set.why.replace(/\.$/, "")}. The board is on ${policyName(set.policy ?? "auto")}; ${SWITCH_POLICY}.`;
    }
  } else if (opts.code) {
    const now = deps.policy ? await deps.policy.read(canvas.code) : undefined;
    policy = now ? await policyLine(now) : "";
  } else {
    policy = await policyLine((deps.policy ? await deps.policy.read(canvas.code) : undefined) ?? "auto");
  }

  // ── Optionally write the snippet where Claude Code and Codex both read it (planAgentDocs).
  let docsSaid: string[] = [];
  if (opts.write) {
    const [agentsPath, claudePath] = AGENT_DOC_FILES.map((f) => join(opts.dir, f));
    const agents = deps.readFile(agentsPath);
    const claude = deps.readFile(claudePath);
    const same = agents !== null && claude !== null && !!deps.realPath && deps.realPath(agentsPath) === deps.realPath(claudePath);
    const docs = planAgentDocs({ agents, claude, same }, snippet, canvas.code);
    for (const w of docs.writes) deps.writeFile(join(opts.dir, w.file), w.content);
    docsSaid = docs.said;
  }

  // ── Report.
  deps.out("");
  deps.out(`  Name    ${canvas.name}`);
  deps.out(`  Code    ${canvas.code}`);
  deps.out(`  Board   ${canvas.url}`);
  if (canvas.claimUrl) {
    deps.out(`  Claim   ${canvas.claimUrl}`);
    deps.out("          ^ private: open it once while signed in to own this board.");
  }
  if (policy) deps.out(policy);
  deps.out("");
  deps.out(
    `  Wrote ${configPath} (mcpServers.${MCP_SERVER_KEY})` +
      (otherServers.length ? `; left ${otherServers.length} other server(s) untouched.` : ".")
  );
  deps.out("  Restart the agent CLI (Claude Code, Cursor, …) so it picks up the new MCP server.");
  for (const line of docsSaid) deps.out(`  ${line}`);
  deps.out("");

  if (!opts.write) {
    deps.out("  Paste this into AGENTS.md / CLAUDE.md (or re-run with --write):");
    deps.out("");
    for (const line of snippet.split("\n")) deps.out(`  ${line}`);
  }
  if (opts.worker !== false) applyWorkerAgent(opts.dir, deps);
  if (pane) applyPane(pane, deps);
  sayCommit();
  return planFailed ? 1 : 0;
}

/**
 * init's last line: the files it wrote, to commit. Ticket worktrees start from
 * HEAD, so a worker sees .mcp.json, the agent docs and the worker agent only
 * once they are committed. The pane's hook and /tdm skill are left out: they
 * name this machine's program path, and a worker needs neither. Null when no
 * such file was written.
 */
export function commitLine(dir: string, wrote: string[]): string | null {
  const machineOnly = new Set([claudeSettingsPath(dir), tdmSkillPath(dir)]);
  const files = [...new Set(wrote.filter((p) => !machineOnly.has(p)).map((p) => relative(dir, p) || p))];
  if (!files.length) return null;
  const list = files.length === 1 ? files[0] : `${files.slice(0, -1).join(", ")} and ${files[files.length - 1]}`;
  return `  Commit ${list}: ticket worktrees start from HEAD, so workers see only committed files.`;
}
