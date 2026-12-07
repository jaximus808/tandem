/**
 * The spawner for agent_launch: start an agent process, record it, and enforce
 * the limits.
 *
 * `startProcess` fills a harness template (harness.ts `launchSpec`) and starts
 * the command from an argv array, never through a shell. The process is
 * detached, so it outlives the gateway that started it, and its stdout and
 * stderr are appended to a log file. Nothing here talks to the API: the
 * launched agent connects, claims and completes by itself, and nobody closes
 * its ticket for it when it dies.
 *
 * Files, per board, in the Tandem data dir (`~/.tandem`, or `TANDEM_DATA_DIR`):
 *   launches/<CODE>/state.json    one row per launched process
 *   launches/<CODE>/<name>.log    that process's stdout and stderr
 * state.json is the only interface to the pane and to board_status. They read
 * it with `readLaunches`, which never throws.
 *
 * File shape:
 *   { "launches": [ { "name": "tdm-12-codex-3f9a", "for": { "kind": "task", "taskId": "...", "ticketId": "TDM-12" },
 *       "harness": "codex", "pid": 4242, "parentAgentId": "...", "depth": 2, "cwd": "/abs/path", "launcherPid": 4100,
 *       "startedAt": "<ISO time>", "status": "running", "exitCode": null } ] }
 * Newest first. See `LaunchRow` for every key.
 *
 * A row's `status` follows the ticket's statechart:
 *   starting -> running   the spawn succeeded
 *   starting -> exited    the spawn failed (`error` says why)
 *   running  -> exited    the process ended
 *   running  -> stopping  `stopProcess` sent SIGTERM, or the sampler stopped it over a
 *                         limit (`overLimit` and `limitLine` say which; TDM-101)
 *   stopping -> exited    the process ended
 *
 * The limits (`canStart`): at most `maxProcesses` live processes on a board, no
 * launch from a process at depth 2, no child orchestrator from depth 1 (it
 * would be at depth 2 and could dispatch nothing), one live process per ticket
 * and one live child orchestrator per epic. While that orchestrator is alive
 * it is the epic's one dispatcher: a worker for a ticket of the epic is started
 * by it and by nobody else. That orchestrator in turn starts workers for its
 * own epic's tickets only (`outside_epic`). A worker is started at depth 2
 * whoever launches it, so a launched worker launches nothing (`childDepthFor`).
 * They count every gateway on the machine, because
 * a child orchestrator's gateway writes the same state.json. They stop runaway
 * launching by mistake. They are not a security boundary.
 *
 * Several gateways can write state.json at once. Every write is a temp file and
 * a rename, so a reader never sees half a file, and a writer reads the file
 * again just before the rename and starts over when it changed, so one writer
 * does not drop another's row. What remains: two writers that both read the
 * file in the moment between the other's last read and its rename. The later
 * rename then wins and the earlier change is lost. So two starts at the same
 * instant can both pass the limit check, and a board can run one process over
 * its limit. A row lost that way comes back with its gateway's next write for
 * it (the pid, then the exit: each adds the row when it is not there). If the
 * lost write was that gateway's last one, the row stays as the file has it.
 * There is no lock for this.
 *
 * "Alive" is a signal-0 probe of the recorded pid (`process.kill(pid, 0)`). The
 * operating system can give the pid of an ended process to a new one. When the
 * gateway that started the process is still running it sees the exit and
 * records it, so the probe only decides for rows whose gateway is gone. For
 * those, a reused pid makes a dead row read as alive until that other process
 * ends. Reads do not check further, because that needs a `ps` call per row.
 * `stopProcess` does make that call, once, before it sends a signal.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultDataDir } from "../up.js";
import { cgroupMemoryLimit, type CgroupLimit } from "./cgroup.js";
import { isModelName, launchSpec, type Harness, type LaunchSpec, type WorkerLimits } from "./harness.js";
import { liveUsagePath, trackUsage, type LimitExit, type LimitStop, type UsageHandle } from "./usage.js";

type Env = Record<string, string | undefined>;

/** The deepest a launched process may be. See the comparison in `canStart`. */
export const MAX_LAUNCH_DEPTH = 2;

/** Exited rows kept per board. Older ones are dropped on write, with their log files. */
export const MAX_EXITED_ROWS = 50;

/** How long a `starting` row may stand before a read takes the start for lost. A spawn answers in milliseconds. */
const STARTING_GRACE_MS = 30_000;

/** How far a process's start time may be from the row's `startedAt` and still be the process the row is for. */
const START_TIME_SLACK_MS = 60_000;

const WRITE_ATTEMPTS = 5;

// ── Rows ─────────────────────────────────────────────────────────────────────

/**
 * What a launched process is for: a worker on one ticket, or a child
 * orchestrator on one epic. A ticket's `epicId` is the epic it belongs to, when
 * it has one: `canStart` reads it for the one-dispatcher-per-epic rule.
 */
export type LaunchFor = { kind: "task"; taskId: string; ticketId?: string; epicId?: string } | { kind: "epic"; epicId: string; title?: string };

export type LaunchStatus = "starting" | "running" | "stopping" | "exited";

/** One row of state.json. */
export type LaunchRow = {
  /** Short and unique on the board. Also the log file's name, without `.log`. */
  name: string;
  for: LaunchFor;
  /** The harness name the launch asked for. */
  harness: string;
  model?: string;
  /** null until the spawn succeeded. It stays null when the spawn failed. */
  pid: number | null;
  /** The registered agent that launched it, when it had one. */
  parentAgentId: string | null;
  /** The launched process's own depth, as its gateway reads it from `TANDEM_LAUNCH_DEPTH` (`childDepthFor`). */
  depth: number;
  cwd: string;
  /** The gateway process that started it. */
  launcherPid: number;
  startedAt: string;
  status: LaunchStatus;
  /**
   * The exit code, when the gateway that started the process was still running
   * to see it end. null while the process is alive, when a signal ended it
   * (`signal` is set then), and when nobody saw it end: a later read found the
   * pid gone, so there is an `endedAt` and neither a code nor a signal.
   */
  exitCode: number | null;
  /** The signal that ended it, when the gateway that started it saw that. */
  signal?: string;
  /** When it ended, or when a read first found it gone (so at the latest then). */
  endedAt?: string;
  /** When `stopProcess` sent SIGTERM, or the sampler did over a limit. */
  stopRequestedAt?: string;
  /** Set when the sampler stopped it over a limit (TDM-101): which one. A keeper counts such a worker as a start. */
  overLimit?: LimitExit;
  /** The line the ticket got for that stop: `stopped: memory 4.2 GB over the 4 GB limit`. */
  limitLine?: string;
  /** Why there is no process: the spawn failed, or the start was lost. */
  error?: string;
};

/** A row as readers get it. `alive` is true for every status but `exited`, after the pid was probed. */
export type Launch = LaunchRow & { alive: boolean };

const STATUSES: readonly string[] = ["starting", "running", "stopping", "exited"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isOptionalText = (v: unknown) => v === undefined || typeof v === "string";
/** A pid that may be probed or signalled. Never 0, 1 or a negative number: those name a group or every process. */
const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 1;

const isFor = (v: unknown): v is LaunchFor =>
  isObject(v) &&
  ((v.kind === "task" && isText(v.taskId) && isOptionalText(v.ticketId) && isOptionalText(v.epicId)) || (v.kind === "epic" && isText(v.epicId) && isOptionalText(v.title)));

const isRow = (v: unknown): v is LaunchRow =>
  isObject(v) &&
  isText(v.name) &&
  LAUNCH_NAME.test(v.name) &&
  isFor(v.for) &&
  isText(v.harness) &&
  isOptionalText(v.model) &&
  (v.pid === null || isPid(v.pid)) &&
  (v.parentAgentId === null || isText(v.parentAgentId)) &&
  typeof v.depth === "number" &&
  isText(v.cwd) &&
  typeof v.launcherPid === "number" &&
  isText(v.startedAt) &&
  isText(v.status) &&
  STATUSES.includes(v.status) &&
  (v.exitCode === null || typeof v.exitCode === "number") &&
  isOptionalText(v.signal) &&
  isOptionalText(v.endedAt) &&
  isOptionalText(v.stopRequestedAt) &&
  isOptionalText(v.error);

const toLaunch = (row: LaunchRow): Launch => ({ ...row, alive: row.status !== "exited" });

const sameTarget = (a: LaunchFor, b: LaunchFor) =>
  a.kind === "task" ? b.kind === "task" && a.taskId === b.taskId : b.kind === "epic" && a.epicId === b.epicId;

const targetLabel = (t: LaunchFor) => (t.kind === "task" ? t.ticketId || `task ${t.taskId}` : `epic ${t.title ? JSON.stringify(t.title) : t.epicId}`);

// ── Paths and names ──────────────────────────────────────────────────────────

/**
 * A path under `launches` is built from two parts only, and each must match its
 * pattern whole: neither pattern allows `/`, `\` or `.`, so no board code and
 * no name can leave the folder. A part that does not match gives no path.
 */
const BOARD_CODE = /^[A-Za-z0-9]{4,32}$/;
const LAUNCH_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** `launches/<CODE>` in the data dir, or undefined when `code` is not a board code. */
export function launchesDir(code: string, env: Env = process.env): string | undefined {
  const clean = typeof code === "string" ? code.trim() : "";
  if (!BOARD_CODE.test(clean)) return undefined;
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "launches", clean.toUpperCase());
}

/**
 * Build caches every worker shares, under `<data dir>/cache` (`~/.tandem/cache`):
 * one pnpm store, one Go build and module cache, one pip cache for every
 * worktree, instead of one per worktree. Each variable is set only when the
 * owner has not set it; for pnpm, `PNPM_STORE_DIR` and `npm_config_store_dir`
 * count as one setting. `CARGO_TARGET_DIR` is never set: one target folder
 * for several worktrees makes their builds collide.
 */
export function sharedCacheEnv(env: Env = process.env): Env {
  const root = path.join(defaultDataDir(env as NodeJS.ProcessEnv), "cache");
  const unset = (...names: string[]) => names.every((n) => !env[n]?.trim());
  const out: Env = {};
  if (unset("PNPM_STORE_DIR", "npm_config_store_dir")) {
    out.PNPM_STORE_DIR = path.join(root, "pnpm-store");
    out.npm_config_store_dir = out.PNPM_STORE_DIR;
  }
  if (unset("GOCACHE")) out.GOCACHE = path.join(root, "go-build");
  if (unset("GOMODCACHE")) out.GOMODCACHE = path.join(root, "go-mod");
  if (unset("PIP_CACHE_DIR")) out.PIP_CACHE_DIR = path.join(root, "pip");
  return out;
}

/** The board's state.json, or undefined when `code` is not a board code. */
export function launchStatePath(code: string, env: Env = process.env): string | undefined {
  const dir = launchesDir(code, env);
  return dir ? path.join(dir, "state.json") : undefined;
}

/** The log file of one launch, or undefined when `code` or `name` is not one this module could have made. */
export function launchLogPath(code: string, name: string, env: Env = process.env): string | undefined {
  const dir = launchesDir(code, env);
  return dir && typeof name === "string" && LAUNCH_NAME.test(name) ? path.join(dir, `${name}.log`) : undefined;
}

/** Lower case, with every run of other characters as one `-`. Empty when nothing is left. */
const slug = (text: string, max: number) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, max)
    .replace(/-+$/, "");

/** `<ticket or epic>-<harness>-<4 chars>`, for example `tdm-12-codex-3f9a`. Always matches LAUNCH_NAME. */
function launchName(target: LaunchFor, harness: string, taken: (name: string) => boolean): string {
  const what =
    target.kind === "task"
      ? slug(target.ticketId ?? "", 24) || ["task", slug(target.taskId, 8)].filter(Boolean).join("-")
      : ["epic", slug(target.title ?? "", 24) || slug(target.epicId, 8)].filter(Boolean).join("-");
  const stem = `${what}-${slug(harness, 16) || "agent"}`;
  for (;;) {
    const name = `${stem}-${randomUUID().slice(0, 4)}`;
    if (!taken(name)) return name;
  }
}

// ── Reading and writing state.json ───────────────────────────────────────────

/** The file's text, or undefined when it does not exist. Other read errors throw. */
function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** The rows of the file text. A missing file is no rows. null when the text is not the expected shape. */
function parseState(text: string | undefined): LaunchRow[] | null {
  if (text === undefined) return [];
  try {
    const doc = JSON.parse(text) as unknown;
    if (!isObject(doc) || !Array.isArray(doc.launches)) return null;
    return doc.launches.filter(isRow);
  } catch {
    return null;
  }
}

/**
 * Whether a process with this pid exists. EPERM counts as alive: a process is
 * there, and this one may not signal it (a gateway inside a harness's sandbox
 * asking about a process started outside it).
 */
function pidAlive(pid: number | null): boolean {
  if (!isPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Mark the rows whose process is gone as exited, with the exit code unknown. Rows that stay are the same objects. */
function sweep(rows: LaunchRow[], now: Date): LaunchRow[] {
  return rows.map((row) => {
    if (row.status === "exited") return row;
    const ended = { status: "exited" as const, exitCode: null, endedAt: now.toISOString() };
    if (row.pid === null) {
      // Not started yet. It counts as alive for a short time, so a start in progress holds its place under the limit.
      const fresh = now.getTime() - Date.parse(row.startedAt) < STARTING_GRACE_MS;
      if (fresh && pidAlive(row.launcherPid)) return row;
      return { ...row, ...ended, error: row.error ?? "The start was never finished: the gateway that began it ended or could not record it." };
    }
    return pidAlive(row.pid) ? row : { ...row, ...ended };
  });
}

const newestFirst = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);

/** Newest first, every live row, and the newest MAX_EXITED_ROWS exited ones. */
function capped(rows: LaunchRow[]): { kept: LaunchRow[]; dropped: LaunchRow[] } {
  const ended = (r: LaunchRow) => r.endedAt ?? r.startedAt;
  const old = rows
    .filter((r) => r.status === "exited")
    .sort((a, b) => newestFirst(ended(a), ended(b)))
    .slice(MAX_EXITED_ROWS);
  if (old.length === 0) return { kept: [...rows].sort((a, b) => newestFirst(a.startedAt, b.startedAt)), dropped: [] };
  const gone = new Set(old.map((r) => r.name));
  return { kept: rows.filter((r) => !gone.has(r.name)).sort((a, b) => newestFirst(a.startedAt, b.startedAt)), dropped: old };
}

/**
 * Change the board's rows and write them. `change` gets the rows as they are
 * now, dead ones already marked exited, and returns the rows to keep, or null
 * to write nothing. It can run more than once: the file is read again just
 * before the rename, and when another gateway wrote in between, the change is
 * made again on what that gateway wrote. The last attempt renames without
 * looking, because a row for a running process is worth more than the wait.
 *
 * Returns the rows now in the file, or undefined when the file is not the
 * expected shape: such a file is left untouched. Throws on I/O errors.
 */
function updateState(code: string, env: Env, change: (rows: LaunchRow[]) => LaunchRow[] | null): LaunchRow[] | undefined {
  const file = launchStatePath(code, env);
  if (!file) return undefined;
  for (let attempt = 1; ; attempt++) {
    const before = readText(file);
    const rows = parseState(before);
    if (!rows) return undefined;
    const current = sweep(rows, new Date());
    const next = change(current);
    if (!next) return current;
    const { kept, dropped } = capped(next);
    const text = `${JSON.stringify({ launches: kept }, null, 2)}\n`;
    if (text === before) return kept;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try {
      if (attempt < WRITE_ATTEMPTS && readText(file) !== before) continue; // another gateway wrote: change again
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    for (const row of dropped) {
      const log = launchLogPath(code, row.name, env);
      if (log) fs.rmSync(log, { force: true });
    }
    return kept;
  }
}

/** Change one row by name. Never throws: the record is not part of the process it describes. */
function amendRow(code: string, env: Env, name: string, change: (row: LaunchRow) => LaunchRow): void {
  try {
    updateState(code, env, (rows) => (rows.some((r) => r.name === name) ? rows.map((r) => (r.name === name ? change(r) : r)) : null));
  } catch {
    // a later read marks the row from the pid
  }
}

/**
 * The board's launched processes, newest first, each with `alive` worked out.
 * A row whose process is gone comes back `exited`, and that is written to the
 * file so its `endedAt` stays the time it was first found gone. Never throws:
 * a missing, unreadable or malformed file, or a `code` that is not a board
 * code, is no rows.
 */
export function readLaunches(code: string, env: Env = process.env): Launch[] {
  try {
    const file = launchStatePath(code, env);
    if (!file) return [];
    const rows = parseState(readText(file));
    if (!rows) return [];
    const now = sweep(rows, new Date());
    let out = capped(now).kept;
    if (now.some((row, i) => row !== rows[i])) {
      try {
        out = updateState(code, env, (fresh) => fresh) ?? out;
      } catch {
        // the answer is right without the write
      }
    }
    return out.map(toLaunch);
  } catch {
    return [];
  }
}

// ── The limits ───────────────────────────────────────────────────────────────

/**
 * The depth a launched process is given. A worker (one ticket) gets
 * MAX_LAUNCH_DEPTH whatever its launcher's depth, so its gateway refuses every
 * launch with `too_deep`: a launched worker launches nothing. A child
 * orchestrator (one epic) gets its launcher's depth + 1, so the one the main
 * orchestrator starts is at depth 1 and can launch workers. One started from
 * depth 1 would be at depth 2 and could not launch, so `canStart` refuses it.
 */
export function childDepthFor(target: LaunchFor, launcherDepth: number): number {
  return target.kind === "task" ? MAX_LAUNCH_DEPTH : launcherDepth + 1;
}

/** This process's own depth: 0 for the main orchestrator, else what its launcher set in `TANDEM_LAUNCH_DEPTH`. */
export function launchDepth(env: Env = process.env): number {
  const n = Number(env.TANDEM_LAUNCH_DEPTH);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * The epic this process was launched to orchestrate, from `TANDEM_LAUNCH_EPIC`
 * in its environment (`startProcess` sets it for a child orchestrator, beside
 * its depth). undefined for the main orchestrator and for a worker.
 */
export function launchEpic(env: Env = process.env): string | undefined {
  return env.TANDEM_LAUNCH_EPIC?.trim() || undefined;
}

/** Every reason a start is refused. Stable: agent_launch passes them on as its `refusal`. */
export type LaunchRefusal =
  | "too_deep"
  | "outside_epic"
  | "already_launched"
  | "epic_already_launched"
  | "at_limit"
  | "bad_board_code"
  | "bad_model"
  | "state_unavailable"
  | "spawn_failed";

export type LaunchLimits = {
  /** Live launched processes allowed on the board (harness.ts `readHarnesses(env).maxProcesses`). */
  maxProcesses: number;
  /** The depth of the process that wants to launch (`launchDepth()`). */
  depth: number;
  /** The epic the process that wants to launch is the child orchestrator of (`launchEpic()`), when it is one. */
  orchestrates?: string;
};

export type StartCheck =
  | { ok: true }
  | {
      ok: false;
      /** One of `too_deep`, `outside_epic`, `already_launched`, `epic_already_launched`, `at_limit`. */
      refusal: LaunchRefusal;
      /** One plain sentence. */
      reason: string;
      /** The live process that is in the way, for the two `already` refusals. For a ticket refused with `epic_already_launched` it is the epic's orchestrator. */
      holder?: Launch;
    };

/**
 * Whether a process may be started for `target`, given the board's launches
 * (`readLaunches`). Changes nothing. `startProcess` runs the same check again
 * on the file as it is when it writes, so an answer here can be out of date by
 * the time of the start, and the start then refuses with the same codes.
 */
export function canStart(launches: readonly Launch[], target: LaunchFor, limits: LaunchLimits): StartCheck {
  // The one depth comparison. The main orchestrator is depth 0. A child
  // orchestrator it launches is depth 1 and may launch. A process at
  // MAX_LAUNCH_DEPTH (2) launches nothing: that is every launched worker.
  // What is compared is the depth of the process that will dispatch. For a
  // ticket that is this process. For an epic it is the child orchestrator
  // (`childDepthFor`), because an orchestrator at MAX_LAUNCH_DEPTH could launch
  // no worker: so depth 1 may launch a worker and no orchestrator. Written as
  // "not less than" so a depth that is not a number refuses too.
  const dispatcherDepth = target.kind === "epic" ? childDepthFor(target, limits.depth) : limits.depth;
  if (!(dispatcherDepth < MAX_LAUNCH_DEPTH)) {
    return {
      ok: false,
      refusal: "too_deep",
      reason:
        limits.depth < MAX_LAUNCH_DEPTH
          ? `This process is at launch depth ${limits.depth}, so an orchestrator it launched would be at depth ${dispatcherDepth} and could launch no worker.`
          : `This process is at launch depth ${limits.depth}, and a process at depth ${MAX_LAUNCH_DEPTH} cannot launch another.`,
    };
  }
  // A child orchestrator was launched for one epic (`launchEpic`) and starts
  // workers for that epic's tickets only. A ticket of another epic, and a
  // ticket with no epic, are outside it. Decided before the live rows are
  // looked at: nothing on the board changes which epic this process has.
  if (limits.orchestrates && target.kind === "task" && target.epicId !== limits.orchestrates) {
    return {
      ok: false,
      refusal: "outside_epic",
      reason:
        `This process is the child orchestrator of epic ${limits.orchestrates}, and ${targetLabel(target)} ` +
        `${target.epicId ? `belongs to another epic (${target.epicId})` : "belongs to no epic"}: a child orchestrator launches its own epic's tickets only.`,
    };
  }
  const live = launches.filter((l) => l.alive);
  const holder = live.find((l) => sameTarget(l.for, target));
  if (holder) {
    const pid = holder.pid === null ? "being started" : `pid ${holder.pid}`;
    return target.kind === "task"
      ? { ok: false, refusal: "already_launched", reason: `A launched process for this ticket is still alive: ${holder.name} (${pid}).`, holder }
      : { ok: false, refusal: "epic_already_launched", reason: `A launched orchestrator for this epic is still alive: ${holder.name} (${pid}).`, holder };
  }
  // One dispatcher per epic. While a child orchestrator is alive on the
  // ticket's epic, only that orchestrator starts workers for the epic's
  // tickets. It is known by the epic its own gateway was started with
  // (`launchEpic`), so its launcher and every other gateway are refused.
  if (target.kind === "task" && target.epicId && target.epicId !== limits.orchestrates) {
    const { epicId } = target;
    const orchestrator = live.find((l) => l.for.kind === "epic" && l.for.epicId === epicId);
    if (orchestrator) {
      const pid = orchestrator.pid === null ? "being started" : `pid ${orchestrator.pid}`;
      return {
        ok: false,
        refusal: "epic_already_launched",
        reason: `A launched orchestrator is alive on this ticket's epic and dispatches its tickets: ${orchestrator.name} (${pid}).`,
        holder: orchestrator,
      };
    }
  }
  if (live.length >= limits.maxProcesses) {
    return {
      ok: false,
      refusal: "at_limit",
      reason: `${live.length} launched ${live.length === 1 ? "process is" : "processes are"} alive on this board and the limit is ${limits.maxProcesses}.`,
    };
  }
  return { ok: true };
}

// ── Starting ─────────────────────────────────────────────────────────────────

export type StartInput = {
  /** The board's code. */
  code: string;
  /** What the process is for. Recorded in the row and used for the one-per-ticket and one-per-epic checks. */
  target: LaunchFor;
  /** The harness's name, for the row and the launch's name. */
  harnessName: string;
  /** The harness itself, from harness.ts `readHarnesses`. A caller never builds one from an agent's or a ticket's text. */
  harness: Harness;
  /** The text the agent is given (harness.ts `workerPrompt` or `orchestratorPrompt`). */
  prompt: string;
  model?: string;
  /** The folder the process starts in. */
  cwd: string;
  /** The folder the repo's ticket worktrees are made in, when it is outside `cwd` (launch/workdirs.ts). The harness's {worktrees}. */
  worktrees?: string;
  /** What this launch allows besides the harness's own entries (launch/workdirs.ts `pythonTools`). The harness's {tools}. */
  tools?: string[];
  /** How this gateway was started: the node binary and its script (pane/open.ts `selfCommand`). */
  self: string[];
  /** The registered agent that launches. The child registers under it. */
  parentAgentId?: string | null;
  /** The depth of this process, the one that launches (`launchDepth()`). The child's depth is `childDepthFor(target, depth)`. */
  depth: number;
  /** The owner's limit (`readHarnesses(env).maxProcesses`). */
  maxProcesses: number;
  /** The epic this process is the child orchestrator of (`launchEpic()`), when it is one. Only it may start workers for that epic's tickets while it is alive. */
  orchestrates?: string;
  /** This gateway's environment. The child gets it, with the launch values on top. */
  env?: Env;
  /** What a worker may use (harness.ts `limitsFor`). The sampler stops it past one. Ignored for a child orchestrator. */
  limits?: WorkerLimits;
  /**
   * Told when the sampler stops the worker over a limit, after the row and the
   * log have it: agent_launch posts `stop.line` to the ticket. Never throws to
   * the sampler.
   */
  onLimit?: (stop: LimitStop, launch: Launch) => void;
};

export type StartResult =
  | { started: true; launch: Launch; log: string }
  | {
      started: false;
      refusal: LaunchRefusal;
      /** One plain sentence. */
      reason: string;
      /** The live process in the way, for `already_launched` and `epic_already_launched`. */
      holder?: Launch;
      /** The row that was written, for `spawn_failed`. */
      launch?: Launch;
    };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Start one agent process for a ticket or an epic, detached, and record it.
 *
 * In order: check the limits and write a `starting` row in one write of
 * state.json, start the process, then write the pid (`running`) or the reason
 * the spawn failed (`exited`). The child's stdout and stderr go to the launch's
 * log file. The child gets `TANDEM_LAUNCH_DEPTH` (`childDepthFor`: 2 for a
 * worker, this process's depth + 1 for a child orchestrator),
 * `TANDEM_PARENT_AGENT_ID` and, when it is a child orchestrator,
 * `TANDEM_LAUNCH_EPIC` (its epic's id), or, when it is a worker,
 * `TANDEM_LAUNCH_ID` (the launch's name) and `TANDEM_LAUNCH_HARNESS`, which its
 * gateway writes into the `Tandem-Launch` trailer of the commit it lands, all
 * in its Tandem MCP entry and in its own environment. Its own environment
 * also gets the shared build caches the owner has not set (`sharedCacheEnv`).
 *
 * The exit code is recorded only if this gateway is still running when the
 * process ends. Otherwise a later read finds the pid gone and marks the row
 * `exited` with `exitCode: null`.
 *
 * Never throws. A refusal is data: `started: false`, a stable `refusal` code
 * and a `reason`.
 */
export async function startProcess(input: StartInput): Promise<StartResult> {
  const env = input.env ?? process.env;
  const { code, target } = input;
  const dir = launchesDir(code, env);
  if (!dir) return { started: false, refusal: "bad_board_code", reason: `${JSON.stringify(code)} is not a board code.` };

  const model = input.model?.trim() || undefined;
  if (model !== undefined && !isModelName(model)) {
    return { started: false, refusal: "bad_model", reason: `${JSON.stringify(model)} is not a model name.` };
  }

  const parentAgentId = input.parentAgentId?.trim() || null;
  const childDepth = childDepthFor(target, input.depth);
  // `launch`: a worker's own launch name and harness, known once its row is named. The
  // worker's gateway writes them into the trailers of the commit it lands (vcs.ts `landingProvenance`).
  const specFor = (launch?: { name: string; harness: string }) =>
    launchSpec(input.harness, {
      prompt: input.prompt,
      model,
      cwd: input.cwd,
      ...(input.worktrees ? { worktrees: input.worktrees } : {}),
      ...(input.tools?.length ? { tools: input.tools } : {}),
      self: input.self,
      env,
      mcpEnv: {
        TANDEM_LAUNCH_DEPTH: String(childDepth),
        ...(target.kind === "epic" ? { TANDEM_LAUNCH_EPIC: target.epicId } : {}),
        ...(parentAgentId ? { TANDEM_PARENT_AGENT_ID: parentAgentId } : {}),
        ...(launch ? { TANDEM_LAUNCH_ID: launch.name, TANDEM_LAUNCH_HARNESS: launch.harness } : {}),
      },
    });
  let spec: LaunchSpec;
  try {
    spec = specFor();
  } catch (err) {
    return { started: false, refusal: "spawn_failed", reason: `The command for harness ${JSON.stringify(input.harnessName)} could not be built: ${message(err)}` };
  }

  // Check and reserve in one write, so a start in progress counts against the limit.
  let row: LaunchRow | undefined;
  let refused: StartCheck | undefined;
  try {
    const written = updateState(code, env, (rows) => {
      row = undefined;
      const check = canStart(rows.map(toLaunch), target, {
        maxProcesses: input.maxProcesses,
        depth: input.depth,
        ...(input.orchestrates ? { orchestrates: input.orchestrates } : {}),
      });
      refused = check.ok ? undefined : check;
      if (!check.ok) return null;
      row = {
        name: launchName(target, input.harnessName, (name) => rows.some((r) => r.name === name)),
        for: target,
        harness: input.harnessName,
        ...(model ? { model } : {}),
        pid: null,
        parentAgentId,
        depth: childDepth,
        cwd: input.cwd,
        launcherPid: process.pid,
        startedAt: new Date().toISOString(),
        status: "starting",
        exitCode: null,
      };
      return [row, ...rows];
    });
    if (refused && !refused.ok) return { started: false, refusal: refused.refusal, reason: refused.reason, ...(refused.holder ? { holder: refused.holder } : {}) };
    if (!written || !row) {
      return {
        started: false,
        refusal: "state_unavailable",
        reason: `${launchStatePath(code, env)} is not valid launch state, so the board's live processes cannot be counted. Move the file away to launch again.`,
      };
    }
  } catch (err) {
    return { started: false, refusal: "state_unavailable", reason: `The launch state in ${dir} could not be read or written: ${message(err)}` };
  }

  // From here the row exists. `latest` is what this gateway knows of it, and is written back whole if the row was lost.
  let latest: LaunchRow = row;
  const { name } = latest;
  const record = (change: (row: LaunchRow) => LaunchRow) => {
    let written = false;
    try {
      updateState(code, env, (rows) => {
        const at = rows.findIndex((r) => r.name === name);
        latest = change(at >= 0 ? rows[at] : latest);
        written = true;
        return at >= 0 ? rows.map((r, i) => (i === at ? latest : r)) : [latest, ...rows];
      });
    } catch {
      written = false;
    }
    // The file could not be written: this gateway still answers with what it saw, and a later read marks the row from the pid.
    if (!written) latest = change(latest);
  };
  const log = path.join(dir, `${name}.log`);
  const failed = (err: unknown): StartResult => {
    const reason = `${spec.command} could not be started: ${message(err)}`;
    try {
      fs.appendFileSync(log, `[tandem] ${reason}\n`, { mode: 0o600 });
    } catch {
      // the row carries the reason
    }
    record((r) => ({ ...r, status: "exited", exitCode: null, endedAt: new Date().toISOString(), error: reason }));
    return { started: false, refusal: "spawn_failed", reason, launch: toLaunch(latest) };
  };

  // A worker is told its launch. The same template with two more variables builds again.
  if (target.kind === "task") {
    try {
      spec = specFor({ name, harness: input.harnessName });
    } catch (err) {
      return failed(err);
    }
  }
  // The shared build caches fill only what the owner left unset; the harness's own env still wins.
  const childEnv: Env = { ...env, ...sharedCacheEnv(env), ...spec.env };
  // Without a parent of its own, the child must not inherit the one this process was launched under.
  if (!parentAgentId) delete childEnv.TANDEM_PARENT_AGENT_ID;
  // A worker orchestrates nothing, also when the orchestrator that launches it has an epic of its own.
  if (target.kind !== "epic") delete childEnv.TANDEM_LAUNCH_EPIC;
  // Only a worker is a launch of its own ticket: a child orchestrator does not inherit one.
  if (target.kind !== "task") {
    delete childEnv.TANDEM_LAUNCH_ID;
    delete childEnv.TANDEM_LAUNCH_HARNESS;
  }

  let child: ChildProcess;
  let fd: number | undefined;
  try {
    fd = fs.openSync(log, "a", 0o600);
    fs.writeSync(fd, `[tandem] ${latest.startedAt} starting ${name}: harness ${input.harnessName} for ${targetLabel(target)} in ${input.cwd}\n`);
    // Detached: its own session and process group, so it outlives this gateway and `stopProcess` can signal the group.
    child = spawn(spec.command, spec.args, {
      cwd: input.cwd,
      env: childEnv as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
  } catch (err) {
    return failed(err);
  } finally {
    if (fd !== undefined) fs.closeSync(fd); // the child holds its own copy
  }

  const spawned = new Promise<Error | undefined>((resolve) => {
    child.once("spawn", () => resolve(undefined));
    child.once("error", (err) => resolve(err));
  });
  child.on("error", () => {}); // a later error event must not end the gateway
  // What it uses, sampled while this gateway runs (usage.ts). Registered once the pid is known.
  let usage: UsageHandle | undefined;
  // A worker's memory limit in a cgroup, on Linux when one can be made (cgroup.ts).
  let cgroup: CgroupLimit | undefined;
  // Seen only while this gateway is running. That is the one way an exit code is ever known.
  child.once("exit", (exitCode, signal) => {
    usage?.end(exitCode, signal, { oomKilled: cgroup?.oomKilled() ?? false });
    cgroup?.remove();
    record((r) => ({
      ...r,
      pid: r.pid ?? child.pid ?? null,
      status: "exited",
      exitCode,
      ...(signal ? { signal } : {}),
      endedAt: new Date().toISOString(),
    }));
  });
  child.unref();

  const spawnError = await spawned;
  if (spawnError || !isPid(child.pid)) return failed(spawnError ?? new Error("the process has no pid"));
  const pid = child.pid;
  // A process that has already ended keeps what its exit recorded.
  record((r) => (r.status === "exited" ? { ...r, pid } : { ...r, pid, status: "running" }));
  // Only a worker on a ticket runs under limits.
  const limits = target.kind === "task" && input.limits && (input.limits.memoryMb !== undefined || input.limits.wallMinutes !== undefined) ? input.limits : undefined;
  const onLimit = (stop: LimitStop) => {
    try {
      fs.appendFileSync(log, `[tandem] ${stop.at} ${stop.line}. Sent SIGTERM to the process group; SIGKILL follows in 10 s if any of it is left.\n`, { mode: 0o600 });
    } catch {
      // the row and the usage line carry it
    }
    record((r) =>
      r.status === "exited"
        ? { ...r, overLimit: stop.exit, limitLine: stop.line }
        : { ...r, status: "stopping", stopRequestedAt: stop.at, overLimit: stop.exit, limitLine: stop.line }
    );
    try {
      input.onLimit?.(stop, toLaunch(latest));
    } catch {
      // the stop stands
    }
  };
  if (latest.status !== "exited") {
    if (limits?.memoryMb !== undefined) cgroup = cgroupMemoryLimit(name, pid, limits.memoryMb);
    usage = trackUsage(
      pid,
      {
        kind: target.kind,
        ...(target.kind === "task" ? { taskId: target.taskId, ...(target.ticketId ? { ticketId: target.ticketId } : {}) } : {}),
        ...(target.epicId ? { epicId: target.epicId } : {}),
        board: code.trim().toUpperCase(),
        launch: name,
        harness: input.harnessName,
        ...(model ? { model } : {}),
      },
      { env, live: liveUsagePath(dir, name), startedAt: Date.parse(latest.startedAt), ...(limits ? { limits, onLimit } : {}) },
    );
  }
  return { started: true, launch: toLaunch(latest), log };
}

// ── Stopping ─────────────────────────────────────────────────────────────────

/** `ps`'s elapsed time, `[[dd-]hh:]mm:ss`, as seconds. undefined when the text is not one. */
export function parseElapsed(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!m) return undefined;
  const [days, hours, minutes, seconds] = m.slice(1).map((part) => Number(part ?? 0));
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** When the process with this pid started, in ms, from one `ps` call. undefined when that cannot be known. */
export function processStartedAt(pid: number): number | undefined {
  try {
    const out = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 });
    const elapsed = parseElapsed(out);
    return elapsed === undefined ? undefined : Date.now() - elapsed * 1000;
  } catch {
    return undefined;
  }
}

export type StopResult = {
  /** true when SIGTERM was sent. The process may take a moment to end, and may ignore it. */
  stopped: boolean;
  /**
   * What happened: `signalled_group` (the process and what it started),
   * `signalled_process` (the pid only), `already_exited`, `not_found` (no such
   * row), `not_started` (no pid yet), `pid_reused` (the pid now belongs to a
   * different process, which was left alone), or `error`.
   */
  outcome: "signalled_group" | "signalled_process" | "already_exited" | "not_found" | "not_started" | "pid_reused" | "error";
  name: string;
  pid?: number;
  /** One plain sentence. */
  detail: string;
};

/**
 * Ask a launched process to end. Sends SIGTERM to its process group, so what
 * the agent started ends with it, and to the pid alone when the group cannot
 * be signalled. Marks the row `stopping`. The row becomes `exited` when the
 * process is gone. Never throws, also when the process ended long ago.
 *
 * Before the signal, one `ps` call compares the process's start time with the
 * row's: a pid that was given to another process since is left alone and the
 * row is marked `exited`. When `ps` gives no answer the signal is sent.
 */
export function stopProcess(code: string, name: string, env: Env = process.env): StopResult {
  try {
    const row = launchLogPath(code, name, env) ? readLaunches(code, env).find((l) => l.name === name) : undefined;
    if (!row) return { stopped: false, outcome: "not_found", name, detail: `No launched process named ${JSON.stringify(name)} is recorded on this board.` };
    if (!row.alive) return { stopped: false, outcome: "already_exited", name, ...(row.pid ? { pid: row.pid } : {}), detail: `${name} has already ended.` };
    if (!isPid(row.pid)) return { stopped: false, outcome: "not_started", name, detail: `${name} is still being started and has no process yet.` };
    const pid = row.pid;
    const ended = { status: "exited" as const, exitCode: null, endedAt: new Date().toISOString() };

    const startedAt = processStartedAt(pid);
    if (startedAt !== undefined && Math.abs(startedAt - Date.parse(row.startedAt)) > START_TIME_SLACK_MS) {
      amendRow(code, env, name, (r) => (r.status === "exited" ? r : { ...r, ...ended }));
      return { stopped: false, outcome: "pid_reused", name, pid, detail: `${name} has ended and pid ${pid} now belongs to another process, which was left alone.` };
    }

    let outcome: "signalled_group" | "signalled_process" | undefined;
    try {
      process.kill(-pid, "SIGTERM");
      outcome = "signalled_group";
    } catch {
      try {
        process.kill(pid, "SIGTERM");
        outcome = "signalled_process";
      } catch {
        // gone between the read and the signal
      }
    }
    if (!outcome) {
      amendRow(code, env, name, (r) => (r.status === "exited" ? r : { ...r, ...ended }));
      return { stopped: false, outcome: "already_exited", name, pid, detail: `${name} has already ended.` };
    }
    amendRow(code, env, name, (r) => (r.status === "exited" ? r : { ...r, status: "stopping", stopRequestedAt: new Date().toISOString() }));
    const what = outcome === "signalled_group" ? `${name} and the processes it started (group ${pid})` : `${name} (pid ${pid})`;
    return { stopped: true, outcome, name, pid, detail: `Sent SIGTERM to ${what}.` };
  } catch (err) {
    return { stopped: false, outcome: "error", name: String(name), detail: `${String(name)} could not be stopped: ${message(err)}` };
  }
}
