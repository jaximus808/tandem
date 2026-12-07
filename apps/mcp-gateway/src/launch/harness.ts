/**
 * Harnesses for agent_launch: the command that starts an agent, and the text
 * the agent is given.
 *
 * A harness is a name and an argv template. `launchSpec` fills a template and
 * returns the command, its arguments and the environment to add. Nothing here
 * starts a process or makes a network call: the spawner (spawn.ts) does that,
 * with an argv array and no shell, so the prompt is one argument however many
 * quotes, `$` or newlines it holds.
 *
 * Harness definitions come from two places only: the built-ins below, and the
 * owner's file `harnesses.json` in the Tandem data dir (`~/.tandem`, or
 * `TANDEM_DATA_DIR`). An agent or a ticket can name a harness and a model. It
 * can never supply a command.
 *
 * File shape (every key is optional):
 *   {
 *     "maxProcesses": 3,
 *     "harnesses": {
 *       "opencode": { "command": "opencode", "args": ["run", ["--model", "{model}"], "{prompt}"] }
 *     }
 *   }
 * `maxProcesses` is how many launched processes may be alive on one board at a
 * time (default 3). A harness named like a built-in replaces it. Names are
 * letters, digits, `.`, `_` and `-`, and are stored in lower case.
 *
 * `limits` (TDM-101) is what one launched worker may use, `{ "memoryMb": 4096,
 * "wallMinutes": 90 }`, either key optional: for every harness at the top
 * level, and for one harness in its entry, where a key wins over the top
 * level's. An entry with `limits` and no `command` that is named like a
 * built-in keeps the built-in's command and only adds the limits. The sampler
 * (usage.ts) stops a worker past one; see `WorkerLimits`.
 *
 * `room` is how much of the machine a new process must leave (keep/room.ts):
 *   "room": { "minFreeMb": 2048, "maxLoadPerCore": 2.0 }
 * A process is started only while free memory after its expected size stays
 * at or above `minFreeMb` and the 1-minute load per core is at or under
 * `maxLoadPerCore`. Either key may be left out for its default.
 *
 * The template scheme, the same in the built-ins and in the file:
 *   - `args` is a list. An entry is a string (one argument) or a list of
 *     strings (a segment: several arguments that belong together).
 *   - These placeholders are replaced wherever they stand in a string:
 *       {prompt}       the text the agent is given
 *       {model}        the model, when the launch names one
 *       {cwd}          the folder the process starts in
 *       {mcp_json}     the Tandem MCP server as JSON: {"mcpServers":{"tandem":{...}}}
 *       {mcp_command}  that server's command, as a TOML string
 *       {mcp_args}     that server's arguments, as a TOML array of strings
 *       {mcp_env}      that server's environment, as a TOML inline table
 *       {worktrees}    the folder the repo's ticket worktrees are made in, when
 *                      it is outside {cwd} (launch/workdirs.ts)
 *       {tools}        a LIST: what this launch allows besides the template's
 *                      own entries, the repo's Python environments by full path
 *     {model} has no value when no model was named, {mcp_env} has none when
 *     there is no environment to pass, {worktrees} has none when the
 *     worktrees are inside {cwd} or no claim here makes one, and {tools} has
 *     none when the list is empty.
 *   - A segment is left out whole when a placeholder in it has no value. That
 *     is how `["--model", "{model}"]` disappears. Outside a segment, a
 *     placeholder with no value becomes empty text.
 *   - {tools} standing as a whole argument becomes one argument per entry, or
 *     none. Inside a longer string it becomes the entries joined by ",". 
 *   - Any other text in braces is left as it is. Replaced text is never read
 *     again, so a prompt that contains `{model}` stays as written.
 *   - A harness must use {prompt} somewhere: there is no other way for the
 *     agent to get its instructions.
 */
import fs from "node:fs";
import path from "node:path";

import { MCP_SERVER_KEY } from "../init.js";
import { defaultDataDir } from "../up.js";

type Env = Record<string, string | undefined>;

/** One entry of a template's `args`: an argument, or a segment of arguments kept or dropped together. */
export type HarnessArg = string | string[];

/** A command and its argv template. See the scheme at the top of this file. `limits` is this harness's own (TDM-101). */
export type Harness = { command: string; args: HarnessArg[]; limits?: WorkerLimits };

/**
 * What one launched worker may use (TDM-101). A key that is absent is no limit.
 *   memoryMb     resident memory of the worker's whole process tree, in MB
 *   wallMinutes  time since it started, in minutes (a fraction is allowed)
 * Past one, the sampler that started it (usage.ts) stops its process group:
 * SIGTERM, then SIGKILL after 10 s. Only workers on a ticket get limits, never
 * a child orchestrator or a keeper.
 */
export type WorkerLimits = { memoryMb?: number; wallMinutes?: number };

/** The placeholder names a template may use. */
export const HARNESS_PLACEHOLDERS = ["prompt", "model", "cwd", "mcp_json", "mcp_command", "mcp_args", "mcp_env", "worktrees", "tools"] as const;
type Placeholder = (typeof HARNESS_PLACEHOLDERS)[number];

/** Live launched processes allowed per board when the owner's file sets no `maxProcesses`. */
export const DEFAULT_MAX_PROCESSES = 3;

/** How much of the machine a new launched process must leave: free memory in MB after its expected size, and the 1-minute load per core. */
export type Room = { minFreeMb: number; maxLoadPerCore: number };

/** The room when the owner's file sets no `room`, or leaves a key of it out. */
export const DEFAULT_ROOM: Readonly<Room> = { minFreeMb: 2048, maxLoadPerCore: 2.0 };

/** The owner's `room` on top of DEFAULT_ROOM, and what in it was not used. */
function ownerRoom(raw: unknown): { room: Room; problems: string[] } {
  const room: Room = { ...DEFAULT_ROOM };
  const problems: string[] = [];
  if (raw === undefined) return { room, problems };
  if (!isObject(raw)) return { room, problems: [`"room" is not an object, so the room is the default`] };
  if (raw.minFreeMb !== undefined) {
    if (typeof raw.minFreeMb === "number" && Number.isFinite(raw.minFreeMb) && raw.minFreeMb >= 0) room.minFreeMb = raw.minFreeMb;
    else problems.push(`"room.minFreeMb" is not a number of 0 or more, so it is ${DEFAULT_ROOM.minFreeMb}`);
  }
  if (raw.maxLoadPerCore !== undefined) {
    if (typeof raw.maxLoadPerCore === "number" && Number.isFinite(raw.maxLoadPerCore) && raw.maxLoadPerCore > 0) room.maxLoadPerCore = raw.maxLoadPerCore;
    else problems.push(`"room.maxLoadPerCore" is not a number above 0, so it is ${DEFAULT_ROOM.maxLoadPerCore}`);
  }
  return { room, problems };
}

/**
 * The built-in harnesses, written against claude 2.1.334 and codex-cli 0.172.0.
 * Each CLI's headless flags change between releases, so recheck these against
 * `claude --help` and `codex exec --help` when a launch stops working.
 *
 * No built-in passes a flag that starts with `--dangerously`. An owner who
 * wants one writes his own entry in harnesses.json.
 *
 * claude: `--mcp-config`, `--add-dir` and `--allowedTools` each take a list of
 * values, so the prompt stands before them (after one of them it would be read
 * as one more value) and each list is ended by the next flag or the end of the
 * line. `--allowedTools` lists what the agent may do without a permission
 * prompt, which nobody could answer in a headless run: `mcp__tandem` (that one
 * server's tools), CLAUDE_WORKER_TOOLS (below) and {tools}.
 *
 * Both built-ins pass `--add-dir {worktrees}` (TDM-115). The process starts in
 * the repo's main checkout, and its claim makes the ticket's worktree in
 * `<repo>-tandem/` beside it: outside the folder the agent may use, so without
 * the flag every command and edit there waits on an approval nobody gives.
 *
 * codex: `-c key=value` sets one config value and reads the value as TOML. The
 * three `-c` flags write the `[mcp_servers.tandem]` table for this run only.
 * The prompt is last, as in `codex exec [OPTIONS] [PROMPT]`. No sandbox flag is
 * passed, so the owner's own codex config decides what the agent may write.
 *
 * What `--help` does not show, and so is unproven until a real run: that
 * `mcp__tandem` allows every tool of the server, that claude prefers this
 * `tandem` entry to one of the same name in the project's own MCP config, and
 * that codex accepts an inline table for `env`.
 */
/**
 * What the built-in claude harness lets a worker do in its ticket's worktree
 * besides calling the Tandem tools: read and edit files, commit, build and
 * test. Each `Bash(<prefix>:*)` allows the commands that start with that
 * prefix; claude checks each part of a compound command (`a && b`) on its own.
 *
 * The test runners of the usual stacks are here (TDM-115): pytest, `python -m
 * pytest`, `uv run pytest`, cargo. A bare system `python`, `node` or shell is
 * not: those run any code given on the line. A repo's own Python environments
 * come in by full path through {tools} (launch/workdirs.ts), because git does
 * not track them and so the ticket's worktree has none.
 *
 * Not in the list, so refused in a headless run: `git push`, `git fetch`,
 * `git pull`, `git reset`, `git checkout`, any other git subcommand, `curl`,
 * `wget`, `npm publish`, `npx`, `pnpm exec` (it runs any command on the
 * PATH), `rm`, and every other command. The package runners, `go`, `uv` and
 * `cargo` are the only network access, to fetch dependencies. An owner who
 * wants more adds allow rules to the repo's `.claude/settings.local.json`
 * (the process starts in the main checkout, so claude reads it), or writes
 * his own `claude` entry in harnesses.json, which replaces this one.
 */
export const CLAUDE_WORKER_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(pnpm install:*)",
  "Bash(pnpm run:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm build:*)",
  "Bash(npm install:*)",
  "Bash(npm ci:*)",
  "Bash(npm run:*)",
  "Bash(npm test:*)",
  "Bash(go build:*)",
  "Bash(go test:*)",
  "Bash(pytest:*)",
  "Bash(python -m pytest:*)",
  "Bash(python3 -m pytest:*)",
  "Bash(uv run pytest:*)",
  "Bash(uv sync:*)",
  "Bash(cargo build:*)",
  "Bash(cargo test:*)",
  "Bash(cargo check:*)",
  "Bash(ls:*)",
  "Bash(cat:*)",
  "Bash(grep:*)",
];

export const BUILTIN_HARNESSES: Readonly<Record<string, Harness>> = {
  claude: {
    command: "claude",
    args: [
      "-p",
      "{prompt}",
      "--permission-mode",
      "acceptEdits",
      ["--model", "{model}"],
      ["--add-dir", "{worktrees}"],
      "--allowedTools",
      `mcp__${MCP_SERVER_KEY}`,
      ...CLAUDE_WORKER_TOOLS,
      "{tools}",
      "--mcp-config",
      "{mcp_json}",
    ],
  },
  codex: {
    command: "codex",
    args: [
      "exec",
      ["-m", "{model}"],
      ["--add-dir", "{worktrees}"],
      "-c",
      `mcp_servers.${MCP_SERVER_KEY}.command={mcp_command}`,
      "-c",
      `mcp_servers.${MCP_SERVER_KEY}.args={mcp_args}`,
      ["-c", `mcp_servers.${MCP_SERVER_KEY}.env={mcp_env}`],
      "{prompt}",
    ],
  },
};

// ── The owner's file ─────────────────────────────────────────────────────────

export function harnessesPath(env: Env = process.env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "harnesses.json");
}

export type Harnesses = {
  /** Every harness by name: the built-ins, with the owner's entries on top. */
  harnesses: Map<string, Harness>;
  /** The owner's limit on live launched processes per board, else DEFAULT_MAX_PROCESSES. */
  maxProcesses: number;
  /** The owner's top-level `limits`, for every harness (TDM-101). Empty: none. `limitsFor` lays a harness's own on top. */
  limits: WorkerLimits;
  /** The owner's `room`, else DEFAULT_ROOM. */
  room: Room;
  /** One line saying what in the owner's file was not used. Absent when the file is fine or missing. */
  problem?: string;
};

const HARNESS_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const PLACEHOLDER = new RegExp(`\\{(${HARNESS_PLACEHOLDERS.join("|")})\\}`, "g");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const copyOf = (h: Harness): Harness => ({
  command: h.command,
  args: h.args.map((a) => (typeof a === "string" ? a : [...a])),
  ...(h.limits ? { limits: { ...h.limits } } : {}),
});

/** One owner entry as a Harness, or the reason it cannot be used. `builtin` is the built-in of the same name, if there is one. */
function ownerHarness(raw: unknown, builtin?: Harness): Harness | string {
  if (!isObject(raw)) return "is not an object";
  let limits: WorkerLimits | undefined;
  if (raw.limits !== undefined) {
    const read = parseLimits(raw.limits);
    if (typeof read === "string") return `has "limits" that ${read}`;
    limits = read;
  }
  // Limits for a built-in, with its command left as it is.
  if (raw.command === undefined && raw.args === undefined && builtin && limits) return { ...copyOf(builtin), limits };
  const { command, args = [] } = raw;
  if (typeof command !== "string" || !command.trim()) return "has no command";
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string" || isStrings(a))) {
    return "has args that are not a list of strings and lists of strings";
  }
  const harness: Harness = { command, args: args as HarnessArg[] };
  if (!harness.args.flat().some((a) => a.includes("{prompt}"))) return "has no {prompt} in its args, so the agent would get no instructions";
  return copyOf(limits ? { ...harness, limits } : harness);
}

// ── Limits (TDM-101) ─────────────────────────────────────────────────────────

const LIMIT_KEYS = ["memoryMb", "wallMinutes"] as const;

/** A `limits` object as WorkerLimits, or what is wrong with it. Each key is a number above 0. */
export function parseLimits(raw: unknown): WorkerLimits | string {
  if (!isObject(raw)) return "is not an object";
  const out: WorkerLimits = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key)) return `has ${JSON.stringify(key)}, which is not ${LIMIT_KEYS.join(" or ")}`;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return `has a ${key} that is not a number above 0`;
    out[key as (typeof LIMIT_KEYS)[number]] = value;
  }
  return out;
}

/** The limits a worker started in harness `name` runs under: the top level's, with the harness's own on top. */
export function limitsFor(found: Pick<Harnesses, "harnesses" | "limits">, name: string): WorkerLimits {
  return { ...found.limits, ...found.harnesses.get(name)?.limits };
}

/**
 * The harnesses an agent may name, and the owner's process limit.
 *
 * A missing file is the built-ins and the default limit. A file that cannot be
 * read or is not the shape above is reported in `problem` (one line) and the
 * built-ins still work. So does every entry of the file that is well formed:
 * one bad entry is named in `problem` and left out, the others are used.
 */
export function readHarnesses(env: Env = process.env): Harnesses {
  const harnesses = new Map<string, Harness>();
  for (const [name, h] of Object.entries(BUILTIN_HARNESSES)) harnesses.set(name, copyOf(h));
  const out: Harnesses = { harnesses, maxProcesses: DEFAULT_MAX_PROCESSES, limits: {}, room: { ...DEFAULT_ROOM } };

  const file = harnessesPath(env);
  const unused = (why: string): Harnesses => ({ ...out, problem: oneLine(`${file} ${why}, so only the built-in harnesses are used.`) });

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
    return unused(`could not be read (${err instanceof Error ? err.message : String(err)})`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return unused(`is not valid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!isObject(doc)) return unused("is not a JSON object");

  const problems: string[] = [];
  if (doc.harnesses !== undefined && !isObject(doc.harnesses)) problems.push(`"harnesses" is not an object and was skipped`);
  for (const [key, raw] of Object.entries(isObject(doc.harnesses) ? doc.harnesses : {})) {
    const name = key.toLowerCase();
    const parsed = HARNESS_NAME.test(name) ? ownerHarness(raw, BUILTIN_HARNESSES[name]) : "has a name that is not letters, digits, '.', '_' and '-'";
    if (typeof parsed === "string") problems.push(`harness ${JSON.stringify(key)} ${parsed} and was skipped`);
    else harnesses.set(name, parsed);
  }
  if (doc.maxProcesses !== undefined) {
    if (typeof doc.maxProcesses === "number" && Number.isInteger(doc.maxProcesses) && doc.maxProcesses >= 1) out.maxProcesses = doc.maxProcesses;
    else problems.push(`"maxProcesses" is not a whole number of 1 or more, so the limit is ${DEFAULT_MAX_PROCESSES}`);
  }
  if (doc.limits !== undefined) {
    const limits = parseLimits(doc.limits);
    if (typeof limits === "string") problems.push(`"limits" ${limits}, so no limit is set for every harness`);
    else out.limits = limits;
  }
  const room = ownerRoom(doc.room);
  out.room = room.room;
  problems.push(...room.problems);
  return problems.length ? { ...out, problem: oneLine(`${file}: ${problems.join("; ")}.`) } : out;
}

// ── The child's Tandem MCP server ────────────────────────────────────────────

/**
 * Settings of the launcher's own gateway that the child's gateway must share,
 * copied into the child's MCP entry when they are set: the API it talks to
 * (`API_URL`, and `PUBLIC_URL` for links), the data dir (the launch state and
 * harnesses.json are read from it) and `TANDEM_VCS`.
 *
 * `TANDEM_TOKEN` is not in the list. It is a secret, and the MCP entry is
 * written on the child's command line, which other users of the machine can
 * read. The child gets it only where its harness passes its own environment on
 * to the MCP servers it starts.
 */
export const PASSED_ENV = ["API_URL", "PUBLIC_URL", "TANDEM_DATA_DIR", "TANDEM_VCS"] as const;

/** One stdio MCP server, in the shape `.mcp.json` uses (init.ts `McpServerEntry`). */
export type ChildMcpEntry = { command: string; args: string[]; env: Record<string, string> };

/**
 * The Tandem MCP entry a launched agent is given.
 *
 * `self` is how this gateway was started (pane/open.ts `selfCommand`: the node
 * binary and the script it runs), so the child runs the same build of the same
 * program and needs no setup of its own. `env` is the launcher's environment,
 * read only for PASSED_ENV. `extra` is laid on top: the spawner uses it for
 * `TANDEM_LAUNCH_DEPTH` and `TANDEM_PARENT_AGENT_ID`.
 */
export function childMcpEntry(self: string[], env: Env, extra: Record<string, string> = {}): ChildMcpEntry {
  const [command, ...args] = self;
  if (!command) throw new Error("childMcpEntry: `self` is empty, so there is no command for the child's Tandem MCP server");
  const passed: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = env[name]?.trim();
    // A relative data dir means a different folder once the child starts somewhere else.
    if (value) passed[name] = name === "TANDEM_DATA_DIR" ? path.resolve(value) : value;
  }
  return { command, args, env: { ...passed, ...extra } };
}

/** A TOML basic string. JSON's string form is one, except that TOML also wants DEL escaped. */
const tomlString = (s: string) => JSON.stringify(s).replace(/\u007f/g, "\\u007F");
const tomlArray = (items: string[]) => `[${items.map(tomlString).join(", ")}]`;
const tomlTable = (table: Record<string, string>) =>
  `{ ${Object.entries(table)
    .map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`)
    .join(", ")} }`;

// ── Filling a template ───────────────────────────────────────────────────────

/** A model name: no spaces, and no leading `-`, so a name read from a ticket can never be taken for a flag. */
export function isModelName(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(model);
}

export type LaunchInput = {
  /** The text the agent is given. It becomes one argument, unchanged. */
  prompt: string;
  /** Optional model. Segments that use {model} are left out without it. */
  model?: string;
  /** The folder the process starts in. Only used to fill {cwd}: the spawner sets the real one. */
  cwd: string;
  /** How this gateway was started: the node binary and its script (pane/open.ts `selfCommand`). */
  self: string[];
  /** The launcher's environment, read only for PASSED_ENV. */
  env: Env;
  /** Extra environment for the child's Tandem MCP server, for example `TANDEM_LAUNCH_DEPTH`. */
  mcpEnv?: Record<string, string>;
  /** The folder the repo's ticket worktrees are made in, when it is outside `cwd` (launch/workdirs.ts). Fills {worktrees}. */
  worktrees?: string;
  /** What this launch allows besides the template's own entries (launch/workdirs.ts `pythonTools`). Fills {tools}. */
  tools?: string[];
};

/** What to start: `spawn(command, args, { env: { ...process.env, ...env } })`, never through a shell. */
export type LaunchSpec = { command: string; args: string[]; env: Record<string, string> };

/**
 * Fill a harness template for one launch.
 *
 * The returned `env` is the environment of the child's Tandem MCP server
 * (PASSED_ENV plus `mcpEnv`), to be added to the agent process as well. The
 * launch depth is read by the child's gateway, not by the agent, because the
 * gateway is where agent_launch and its limits run. So the MCP entry is the
 * path that counts: an agent CLI need not pass its own environment on to the
 * MCP servers it starts. The process environment is the second path, for an
 * owner's harness whose template has no MCP placeholder and whose agent starts
 * a Tandem server it was set up with before.
 *
 * Throws when the model is not a model name (see `isModelName`). A caller that
 * answers with refusals checks that first.
 */
export function launchSpec(harness: Harness, input: LaunchInput): LaunchSpec {
  const model = input.model?.trim() || undefined;
  if (model !== undefined && !isModelName(model)) throw new Error(`launchSpec: ${JSON.stringify(model)} is not a model name`);

  const tools = (input.tools ?? []).filter((t) => isToolRule(t));
  const mcp = childMcpEntry(input.self, input.env, input.mcpEnv);
  const hasEnv = Object.keys(mcp.env).length > 0;
  const entry = { command: mcp.command, args: mcp.args, ...(hasEnv ? { env: mcp.env } : {}) };
  const values: Record<Placeholder, string | undefined> = {
    prompt: input.prompt,
    model,
    cwd: input.cwd,
    mcp_json: JSON.stringify({ mcpServers: { [MCP_SERVER_KEY]: entry } }),
    mcp_command: tomlString(mcp.command),
    mcp_args: tomlArray(mcp.args),
    mcp_env: hasEnv ? tomlTable(mcp.env) : undefined,
    worktrees: input.worktrees?.trim() || undefined,
    tools: tools.length ? tools.join(",") : undefined,
  };

  // One pass over the template text, so nothing a value contains is replaced again.
  const fill = (text: string): { text: string; missing: boolean } => {
    let missing = false;
    const filled = text.replace(PLACEHOLDER, (_whole, name: Placeholder) => {
      const value = values[name];
      if (value === undefined) missing = true;
      return value ?? "";
    });
    return { text: filled, missing };
  };

  // {tools} as a whole argument is a list: one argument per entry, none for an empty one.
  const TOOLS = "{tools}";
  const args: string[] = [];
  for (const arg of harness.args) {
    if (typeof arg === "string") {
      if (arg === TOOLS) args.push(...tools);
      else args.push(fill(arg).text);
      continue;
    }
    if (arg.includes(TOOLS) && !tools.length) continue;
    const segment = arg.flatMap((a) => (a === TOOLS ? tools.map((t) => ({ text: t, missing: false })) : [fill(a)]));
    if (!segment.some((s) => s.missing)) args.push(...segment.map((s) => s.text));
  }
  return { command: harness.command, args, env: mcp.env };
}

/**
 * An entry {tools} may carry: one tool rule, never a flag. It starts with a
 * letter, so the agent CLI cannot read it as an option, and has no control
 * character or comma, so it stays one rule.
 */
export function isToolRule(rule: string): boolean {
  return /^[A-Za-z]/.test(rule) && !/[\x00-\x1f\x7f,]/.test(rule);
}

// ── The two prompts ──────────────────────────────────────────────────────────

/** The handoff queue_next attaches to a ready ticket (facade.ts `buildHandoff`). */
export type WorkerHandoff = {
  canvasCode: string;
  taskId: string;
  ticketId?: string;
  title: string;
  parentAgentId: string | null;
  steps: string[];
};

/** Said to both kinds of launched agent: who started it, and that nobody is there to ask. */
const NO_USER =
  "No user is in this session, so nobody can answer a question or approve a step: " +
  `do the steps below with the Tandem MCP tools (the "${MCP_SERVER_KEY}" server), then stop.`;

const SESSION_RULE =
  "Keep the `session` handle canvas_connect returns and pass it as `session` on every later Tandem call. " +
  "When a call returns an updated handle, use that one from then on.";

const TELL_USER_RULE = "When a tool answer says to tell the user something, skip that part: there is no user here.";

const numbered = (steps: string[]) => steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
const bullets = (rules: string[]) => rules.map((rule) => `- ${rule}`).join("\n");

/**
 * The handoff's step for a lost claim (facade.ts `buildHandoff`) sends a worker
 * back to queue_next for a different ticket. That is right for a subagent its
 * planner can hand any ticket to. A launched worker was started for one
 * ticket, so it is given this step in that one's place.
 */
const LOST_CLAIM_STEP =
  "If it comes back claimed:false, another session holds this ticket: stop here. Do not call queue_next and do not take a different task. " +
  "Say who holds the claim (`claimedBy`) and end your turn.";

const isLostClaimStep = (step: string) => /claimed:\s*false/i.test(step) && /queue_next/.test(step);

/**
 * Set when the ticket is not in the ready queue but `executing` under a claim
 * that went quiet (launch/tool.ts `workerPlan`): the worker is started to take
 * that claim over.
 */
export type WorkerTakeover = {
  /** Who holds the quiet claim, as the board names them. */
  holder?: string;
  /** Whole minutes since that claim's last heartbeat. */
  quietMinutes?: number;
};

const HOLDER_CHARS = 80;

/**
 * The one paragraph a worker gets when it is started on a ticket somebody else
 * left `executing`. The holder's name is another agent's text: one line,
 * clipped, in quotes.
 */
function takeoverParagraph(takeover: WorkerTakeover): string {
  const name = (takeover.holder ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
  const holder = name ? ` (${JSON.stringify(name.length > HOLDER_CHARS ? `${name.slice(0, HOLDER_CHARS)}…` : name)})` : "";
  const quiet = takeover.quietMinutes === undefined ? "" : `, with no heartbeat for about ${takeover.quietMinutes} minutes`;
  return (
    `This ticket is not in the ready queue. It is already \`executing\`, under a claim whose holder${holder} has gone quiet${quiet}. ` +
    "Your task_claim in the steps below takes that claim over. " +
    "Work on it may already be done: after task_get, read the ticket's progress notes (task_get returns them) and look at the files already changed " +
    "in your working folder (git status, git diff) before you redo anything, and go on from where that work stopped."
  );
}

/**
 * The prompt of a launched worker: the handoff's steps, in order and as
 * written, except the step for a lost claim (`LOST_CLAIM_STEP`). With
 * `takeover` it has one more paragraph, before the steps. Without it the
 * prompt is what it was before that paragraph existed.
 */
export function workerPrompt(handoff: WorkerHandoff, takeover?: WorkerTakeover): string {
  const ticket = handoff.ticketId ? `ticket ${handoff.ticketId}` : `task ${handoff.taskId}`;
  return [
    `You are a worker launched by a Tandem orchestrator. ${NO_USER}`,
    `Board ${handoff.canvasCode}, ${ticket}: "${handoff.title}".`,
    ...(takeover ? [takeoverParagraph(takeover)] : []),
    `Steps:\n${numbered(handoff.steps.map((step) => (isLostClaimStep(step) ? LOST_CLAIM_STEP : step)))}`,
    `Rules:\n${bullets([
      SESSION_RULE,
      TELL_USER_RULE,
      'If you hold the claim and cannot finish, call task_complete with status "failed" and say why in `error`. Nobody else will close the ticket for you.',
      "Do this one ticket only, and never a different one. When it is complete or failed, or task_claim answered claimed:false, end your turn.",
    ])}`,
  ].join("\n\n");
}

/**
 * The paragraph agent_launch adds to a worker's prompt when the repo has
 * Python environments (launch/workdirs.ts): git does not track them, so the
 * ticket's worktree has none, and their full paths are what the built-in
 * claude harness allows without an approval. Empty for none.
 */
export function pythonParagraph(pythons: { bin: string; folder: string }[]): string {
  if (!pythons.length) return "";
  const lines = pythons.map(({ bin, folder }) => `- ${bin}/python, for ${folder ? `${folder}/` : "the repo root"} (python3 and pytest are in the same folder)`);
  return (
    "Python: git does not track the repo's environments, so the ticket's worktree has none. " +
    "Run Python and pytest from the worktree with the repo's own, by full path (for example `<path> -m pytest -q`). These run without an approval:\n" +
    lines.join("\n")
  );
}

export type OrchestratorScope = {
  /** The board's 8-character code. */
  code: string;
  epicId: string;
  epicTitle: string;
  /** The registered agent id of the orchestrator that launches this one. */
  parentAgentId: string;
};

/** The prompt of a launched child orchestrator: one epic, dispatch only, stop when its queue is empty. */
export function orchestratorPrompt(scope: OrchestratorScope): string {
  const { code, epicId, epicTitle, parentAgentId } = scope;
  return [
    `You are a child orchestrator launched by a Tandem orchestrator. ${NO_USER}`,
    `Board ${code}. Your work is ONE epic: "${epicTitle}" (epicId "${epicId}"). Leave every other ticket on the board alone.`,
    `Steps:\n${numbered([
      `canvas_connect with code "${code}", role "planner", a name for yourself, and parentAgentId "${parentAgentId}". That one call connects you and registers you under the orchestrator that launched you.`,
      `queue_next with epicId "${epicId}". It returns the ready tickets of this epic only, each with a \`handoff\` block.`,
      "Start one worker per ready ticket and give it that ticket's `handoff` as written. Use your harness's own subagents, or the agent_launch tool with `task` set to the ticket when you have that tool. If agent_launch answers `launched: false`, read its `refusal` and `_next` and do not retry the same call.",
      `When those workers have ended, call queue_next with epicId "${epicId}" again, because a finished ticket can make another one ready. Workers started with agent_launch run on their own: board_status shows which are still running.`,
      "When queue_next returns no ready ticket for this epic and none of your workers is still running, call board_status, write a short report (which tickets are done, which failed, which are still executing) and end your turn.",
    ])}`,
    `Rules:\n${bullets([
      "You dispatch. Never call task_claim, and never call task_complete for a worker's ticket. A ticket still executing is something you report, not something you close.",
      "Never give a worker your `session` handle. The board code in the handoff is what a worker connects with.",
      SESSION_RULE,
      TELL_USER_RULE,
      "Do not propose new work, and do not wait with queue_wait for work that is not approved yet.",
    ])}`,
  ].join("\n\n");
}
