/**
 * What each launched process uses: memory, CPU time and wall time, sampled
 * over its whole process tree and recorded per ticket when it ends (TDM-100).
 *
 * Who registers: spawn.ts `startProcess` registers every worker and child
 * orchestrator it starts, and keep/start.ts `startKeeper` registers the keeper
 * it starts. Each passes the pid and what the process is for, and calls the
 * handle's `end` from the child's `exit` event, so the exit code is known.
 *
 * Sampling: every USAGE_INTERVAL_MS (5 s) one `ps -A -o pid=,ppid=,rss=,time=`
 * call lists every process on the machine (macOS and Linux, no native module).
 * For each registered pid the sampler walks the tree of its descendants by
 * ppid and adds up their resident memory, so a worker's tool calls, MCP
 * servers and builds are counted with it. Per tree it keeps:
 *   rssMb       resident memory of the tree at the last sample
 *   peakRssMb   the highest such sum over every sample
 *   cpuSec      CPU time of every process seen in the tree, each at the last
 *               value ps gave for it (a process that ended between two samples
 *               counts what it had at the earlier one)
 *   wallSec     time since the start
 * A tree can leave subtrees out (`exclude`): the keeper's tree leaves out the
 * workers it launched, which are rows of state.json counted on their own.
 *
 * A process that ran shorter than one interval is never sampled: its line has
 * `samples: 0` and zero memory. A grandchild the process left running when it
 * ended is no longer in its tree (it is the init process's child then), and
 * is not counted after that.
 *
 * The sampler lives in the process that started the worker: the agent's
 * gateway for agent_launch, the keeper for a kept run. When that process ends
 * first, the worker is not sampled any more; the line is written then, with
 * the numbers so far and `exit: "unwatched"`.
 *
 * Files, in the Tandem data dir (`~/.tandem`, or `TANDEM_DATA_DIR`):
 *   usage.jsonl                         one line per ended process (`UsageLine`), appended, mode 0600
 *   launches/<CODE>/<name>.usage.json   the live numbers of a running launch (`LiveUsage`), replaced
 *                                       each sample and removed when the line is written
 * board_status's `launched` (status.ts) reads both; `tdmcli usage [TDM-n]`
 * (`runUsageCli`) prints the lines.
 *
 * Limits (TDM-101): a process registered with `limits` (harness.ts
 * `WorkerLimits`) is checked at every sample. When its tree's resident memory
 * is over `memoryMb`, or its wall time over `wallMinutes`, the sampler stops
 * it: SIGTERM to its process group (the pid alone when the group cannot be
 * signalled), and SIGKILL to the group KILL_AFTER_MS (10 s) later when any of
 * it is still there. Its line then records `exit: "over_memory"` or
 * `"over_wall_time"` and `stoppedOver` (the limit and the reading), and the
 * `onLimit` callback gets the same with a one-line text for the ticket,
 * `stopped: memory 4.2 GB over the 4 GB limit`. So a limit is checked every
 * USAGE_INTERVAL_MS and is not instant: a tree can grow past its memory limit
 * for up to one interval before it is stopped. On Linux, spawn.ts also puts
 * the worker in a cgroup v2 with `memory.max` when one can be made
 * (cgroup.ts); the kernel then ends it at the limit, and `end` with
 * `oomKilled` records that as `over_memory` too.
 *
 * Never throws to its caller: a failed `ps` call skips a sample, a failed
 * write loses that write.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultDataDir } from "../up.js";
import type { WorkerLimits } from "./harness.js";

type Env = Record<string, string | undefined>;

/** Time between two samples. */
export const USAGE_INTERVAL_MS = 5_000;

/** The file the lines are appended to, in the data dir. */
export const USAGE_FILE = "usage.jsonl";

/** A root pid missing from this many samples in a row, with no `end` call, is taken as ended (`exit: "gone"`). */
const GONE_AFTER_SAMPLES = 3;

/** Time between the SIGTERM a limit sends and the SIGKILL that follows when the group is still there. */
export const KILL_AFTER_MS = 10_000;

// ── Shapes ───────────────────────────────────────────────────────────────────

/** What a sampled process is: a worker on a ticket, a child orchestrator on an epic, or a board's keeper. */
export type UsageKind = "task" | "epic" | "keeper";

/** What the process is for, as its line records it. */
export type UsageTarget = {
  kind: UsageKind;
  ticketId?: string;
  taskId?: string;
  epicId?: string;
  /** The board's code. */
  board?: string;
  /** The launch's name on its board (spawn.ts), `keep` for the keeper. */
  launch?: string;
  harness: string;
  model?: string;
};

/** The numbers of one tree at one time. */
export type UsageNumbers = {
  /** Resident memory of the tree at the last sample, in MB. */
  rssMb: number;
  /** The highest `rssMb` of any sample, in MB. */
  peakRssMb: number;
  /** CPU time of every process seen in the tree, in seconds. */
  cpuSec: number;
  /** Seconds since the process started. */
  wallSec: number;
  /** Processes in the tree at the last sample. */
  processes: number;
  /** Samples taken. */
  samples: number;
};

/** The file `launches/<CODE>/<name>.usage.json`, while the process runs. */
export type LiveUsage = UsageNumbers & { pid: number; startedAt: string; sampledAt: string };

/**
 * One line of usage.jsonl. `exit` says how it ended:
 *   `exit <code>`   it ended with that code, seen by the process that started it
 *   `signal <NAME>` a signal ended it
 *   `gone`          its pid left the process table and nobody saw the code
 *   `unwatched`     the process that sampled it ended first; the numbers stop there
 *   `over_memory`   the sampler (or the kernel, through a cgroup) stopped it past its memory limit
 *   `over_wall_time` the sampler stopped it past its wall-time limit
 * With the last two, `stoppedOver` says which limit and what was read, and
 * `exitCode` or `signal` is still how the process then ended, when seen.
 */
export type UsageLine = UsageTarget &
  UsageNumbers & {
    pid: number;
    startedAt: string;
    endedAt: string;
    exit: string;
    exitCode?: number;
    signal?: string;
    stoppedOver?: OverLimit;
  };

/** How a process stopped over a limit ended, as `UsageLine.exit` and spawn.ts's row record it. */
export type LimitExit = "over_memory" | "over_wall_time";

/** Which limit a process was stopped over: its value and the reading past it, in MB for memory and seconds for wall time. */
export type OverLimit = { limit: "memory" | "wall_time"; max: number; reading: number; unit: "MB" | "s" };

/** What `onLimit` is told when the sampler stops a process. `line` is the ticket's progress line. */
export type LimitStop = OverLimit & { exit: LimitExit; pid: number; at: string; line: string };

/** One process as `ps` lists it. */
export type PsRow = { pid: number; ppid: number; rssKb: number; cpuSec: number };

// ── ps ───────────────────────────────────────────────────────────────────────

/**
 * `ps`'s cumulative CPU time as seconds: `[dd-][hh:]mm:ss[.ff]`. macOS prints
 * `0:01.23` or `12:03:04.50`, Linux `00:00:01` or `1-02:03:04`. undefined when
 * the text is none of those.
 */
export function parseCpuTime(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!m) return undefined;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const minutes = Number(m[3]);
  const seconds = Number(m[4]);
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

/** The rows of `ps -A -o pid=,ppid=,rss=,time=`. A line that does not read is skipped. */
export function parsePs(text: string): PsRow[] {
  const out: PsRow[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [pid, ppid, rss] = parts.slice(0, 3).map(Number);
    const cpu = parseCpuTime(parts[3]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isFinite(rss) || cpu === undefined) continue;
    out.push({ pid, ppid, rssKb: rss, cpuSec: cpu });
  }
  return out;
}

/** One `ps` call over every process. Rejects when ps fails. */
function psAll(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], { encoding: "utf8", timeout: 4_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });
}

/** `root` and every descendant of it in `rows`, leaving out the subtree of any pid in `exclude` (never the root itself). */
export function processTree(rows: readonly PsRow[], root: number, exclude: ReadonlySet<number> = new Set()): PsRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map<number, number[]>();
  for (const r of rows) {
    if (r.pid === r.ppid) continue;
    const list = children.get(r.ppid);
    if (list) list.push(r.pid);
    else children.set(r.ppid, [r.pid]);
  }
  const top = byPid.get(root);
  if (!top) return [];
  const out: PsRow[] = [];
  const seen = new Set<number>();
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (pid !== root && exclude.has(pid)) continue;
    const row = byPid.get(pid);
    if (!row) continue;
    out.push(row);
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return out;
}

// ── Paths ────────────────────────────────────────────────────────────────────

/** usage.jsonl in the data dir `env` names. */
export function usagePath(env: Env = process.env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), USAGE_FILE);
}

/** The live file of one launch, beside its log in the board's launches folder. */
export function liveUsagePath(launchesFolder: string, name: string): string {
  return path.join(launchesFolder, `${name}.usage.json`);
}

// ── The sampler ──────────────────────────────────────────────────────────────

const round1 = (n: number) => Math.round(n * 10) / 10;
const mb = (kb: number) => round1(kb / 1024);

type Tracked = {
  pid: number;
  target: UsageTarget;
  started: number;
  /** Where the line goes. */
  file: string;
  live?: string;
  exclude?: () => Iterable<number>;
  rssKb: number;
  peakRssKb: number;
  processes: number;
  samples: number;
  /** Per pid seen in the tree, the last CPU time ps gave for it. */
  cpu: Map<number, number>;
  /** CPU time of processes whose pid was given to a new process since. */
  banked: number;
  missed: number;
  done: boolean;
  limits?: WorkerLimits;
  onLimit?: (stop: LimitStop) => void;
  /** Set once the sampler stopped it over a limit. */
  stopped?: LimitStop;
  killTimer?: NodeJS.Timeout;
};

export type TrackOptions = {
  /** Its environment: the data dir usage.jsonl is in. */
  env?: Env;
  /** The live file to keep (`liveUsagePath`). Left out: none. */
  live?: string;
  /** Pids whose subtrees are not this tree's, asked on every sample. */
  exclude?: () => Iterable<number>;
  /** When it started, in ms. Default now. */
  startedAt?: number;
  /** What the tree may use (TDM-101). Past one, the sampler stops the process group. Left out: no limit. */
  limits?: WorkerLimits;
  /** Told once, when the sampler stops the process over a limit. Never throws to the sampler. */
  onLimit?: (stop: LimitStop) => void;
};

/** What `track` answers with: call `end` when the process exits. */
export type UsageHandle = {
  /** `oomKilled`: the kernel ended it at the memory limit of its cgroup (cgroup.ts). Recorded as `over_memory`. */
  end(exitCode: number | null, signal: string | null, how?: { oomKilled?: boolean }): void;
  /** The numbers so far. */
  numbers(): UsageNumbers;
};

export type SamplerOptions = {
  intervalMs?: number;
  /** The process table's text. Default one `ps` call. */
  ps?: () => Promise<string>;
  /** Install a hook that writes `unwatched` lines when this process exits. Default true. */
  exitHook?: boolean;
  /** Time from a limit's SIGTERM to its SIGKILL. Default KILL_AFTER_MS. */
  killAfterMs?: number;
};

export class UsageSampler {
  private readonly tracked = new Map<number, Tracked>();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private intervalMs: number;
  private readonly ps: () => Promise<string>;
  private hooked = false;
  private readonly exitHook: boolean;
  private readonly killAfterMs: number;

  constructor(options: SamplerOptions = {}) {
    this.intervalMs = options.intervalMs ?? USAGE_INTERVAL_MS;
    this.ps = options.ps ?? psAll;
    this.exitHook = options.exitHook ?? true;
    this.killAfterMs = options.killAfterMs ?? KILL_AFTER_MS;
  }

  /** Change the time between samples. Takes effect at once. */
  setInterval(ms: number): void {
    this.intervalMs = Math.max(10, ms);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.arm();
    }
  }

  /** Start sampling `pid`'s tree. A pid tracked already is replaced: the earlier process is over. */
  track(pid: number, target: UsageTarget, options: TrackOptions = {}): UsageHandle {
    const old = this.tracked.get(pid);
    if (old) this.finish(old, { exit: "gone" });
    const entry: Tracked = {
      pid,
      target,
      started: options.startedAt ?? Date.now(),
      file: usagePath(options.env),
      ...(options.live ? { live: options.live } : {}),
      ...(options.exclude ? { exclude: options.exclude } : {}),
      ...(options.limits && (options.limits.memoryMb !== undefined || options.limits.wallMinutes !== undefined) ? { limits: { ...options.limits } } : {}),
      ...(options.onLimit ? { onLimit: options.onLimit } : {}),
      rssKb: 0,
      peakRssKb: 0,
      processes: 0,
      samples: 0,
      cpu: new Map(),
      banked: 0,
      missed: 0,
      done: false,
    };
    this.tracked.set(pid, entry);
    this.arm();
    this.hook();
    return {
      end: (exitCode, signal, how) => {
        if (entry.done) return;
        // The kernel ended it at its cgroup's memory.max: the same limit, enforced sooner than a sample.
        if (how?.oomKilled && !entry.stopped && entry.limits?.memoryMb !== undefined) {
          this.overLimit(entry, { limit: "memory", max: entry.limits.memoryMb, reading: Math.max(mb(entry.peakRssKb), entry.limits.memoryMb), unit: "MB" }, false);
        }
        this.finish(entry, signal ? { exit: `signal ${signal}`, signal } : typeof exitCode === "number" ? { exit: `exit ${exitCode}`, exitCode } : { exit: "gone" });
      },
      numbers: () => this.numbersOf(entry),
    };
  }

  /** Pids being sampled. */
  pids(): number[] {
    return [...this.tracked.keys()];
  }

  /** Take one sample now. Resolves when it is taken; a sample already under way is waited for instead. */
  sample(): Promise<void> {
    if (!this.running) {
      this.running = this.tick().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private arm(): void {
    if (this.timer || this.tracked.size === 0) return;
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer && this.tracked.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private hook(): void {
    if (this.hooked || !this.exitHook) return;
    this.hooked = true;
    process.once("exit", () => {
      for (const entry of [...this.tracked.values()]) this.finish(entry, { exit: "unwatched" });
    });
  }

  private numbersOf(entry: Tracked): UsageNumbers {
    let cpu = entry.banked;
    for (const v of entry.cpu.values()) cpu += v;
    return {
      rssMb: mb(entry.rssKb),
      peakRssMb: mb(entry.peakRssKb),
      cpuSec: round1(cpu),
      wallSec: round1(Math.max(0, Date.now() - entry.started) / 1000),
      processes: entry.processes,
      samples: entry.samples,
    };
  }

  private async tick(): Promise<void> {
    if (this.tracked.size === 0) return;
    let rows: PsRow[];
    try {
      rows = parsePs(await this.ps());
    } catch {
      return; // no sample this time
    }
    if (rows.length === 0) return;
    const now = new Date();
    for (const entry of [...this.tracked.values()]) {
      if (entry.done) continue;
      let exclude: Set<number> = new Set();
      try {
        if (entry.exclude) exclude = new Set(entry.exclude());
      } catch {
        // sampled with nothing left out
      }
      const tree = processTree(rows, entry.pid, exclude);
      if (tree.length === 0) {
        entry.missed += 1;
        if (entry.missed >= GONE_AFTER_SAMPLES) this.finish(entry, { exit: "gone" });
        continue;
      }
      entry.missed = 0;
      let rss = 0;
      for (const r of tree) {
        rss += r.rssKb;
        const before = entry.cpu.get(r.pid);
        // Less CPU time than last seen: the pid now names another process. The earlier one's time is kept.
        if (before !== undefined && r.cpuSec + 0.05 < before) entry.banked += before;
        entry.cpu.set(r.pid, r.cpuSec);
      }
      entry.rssKb = rss;
      entry.peakRssKb = Math.max(entry.peakRssKb, rss);
      entry.processes = tree.length;
      entry.samples += 1;
      if (entry.live) {
        const live: LiveUsage = { pid: entry.pid, startedAt: new Date(entry.started).toISOString(), sampledAt: now.toISOString(), ...this.numbersOf(entry) };
        writeAtomic(entry.live, `${JSON.stringify(live)}\n`);
      }
      const over = entry.stopped ? undefined : overLimitOf(entry.limits, this.numbersOf(entry));
      if (over) this.overLimit(entry, over, true);
    }
  }

  /**
   * Stop a tree past a limit, once: record why, tell `onLimit`, and with
   * `signal` send SIGTERM to the process group now and SIGKILL to it
   * `killAfterMs` later if any of it is left. The pid was in this sample's
   * process table under this sampler's own registration, so it is the process
   * that was started, not a later one with the same pid.
   */
  private overLimit(entry: Tracked, over: OverLimit, signal: boolean): void {
    if (entry.stopped || entry.done) return;
    const stop: LimitStop = { ...over, exit: over.limit === "memory" ? "over_memory" : "over_wall_time", pid: entry.pid, at: new Date().toISOString(), line: limitLine(over) };
    entry.stopped = stop;
    if (signal) {
      signalTree(entry.pid, "SIGTERM");
      const pid = entry.pid;
      entry.killTimer = setTimeout(() => {
        if (groupAlive(pid)) signalTree(pid, "SIGKILL");
      }, this.killAfterMs);
    }
    try {
      entry.onLimit?.(stop);
    } catch {
      // the stop stands; only the report is lost
    }
  }

  private finish(entry: Tracked, how: { exit: string; exitCode?: number; signal?: string }): void {
    if (entry.done) return;
    entry.done = true;
    if (this.tracked.get(entry.pid) === entry) this.tracked.delete(entry.pid);
    this.disarm();
    // The SIGKILL is still owed only while something of the group is left.
    if (entry.killTimer && !groupAlive(entry.pid)) clearTimeout(entry.killTimer);
    const stopped = entry.stopped;
    const line: UsageLine = {
      ...entry.target,
      pid: entry.pid,
      startedAt: new Date(entry.started).toISOString(),
      endedAt: new Date().toISOString(),
      ...this.numbersOf(entry),
      ...how,
      ...(stopped ? { exit: stopped.exit, stoppedOver: { limit: stopped.limit, max: stopped.max, reading: stopped.reading, unit: stopped.unit } } : {}),
    };
    try {
      fs.mkdirSync(path.dirname(entry.file), { recursive: true });
      fs.appendFileSync(entry.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {
      // the line is lost; the process it describes is not affected
    }
    if (entry.live) {
      try {
        fs.rmSync(entry.live, { force: true });
      } catch {
        // a stale live file names a pid that is gone; readers check
      }
    }
  }
}

// ── Limits (TDM-101) ─────────────────────────────────────────────────────────

/** The first limit `numbers` is past, or undefined. Memory is the tree's resident memory now; wall time is since the start. */
export function overLimitOf(limits: WorkerLimits | undefined, numbers: Pick<UsageNumbers, "rssMb" | "wallSec">): OverLimit | undefined {
  if (!limits) return undefined;
  if (limits.memoryMb !== undefined && numbers.rssMb > limits.memoryMb) return { limit: "memory", max: limits.memoryMb, reading: numbers.rssMb, unit: "MB" };
  if (limits.wallMinutes !== undefined && numbers.wallSec > limits.wallMinutes * 60) {
    return { limit: "wall_time", max: round1(limits.wallMinutes * 60), reading: numbers.wallSec, unit: "s" };
  }
  return undefined;
}

/** MB as `150 MB`, `4 GB`, `4.2 GB`: GB from 1024 MB up, one decimal at most. */
export function formatMb(value: number): string {
  const trim = (n: number) => String(Math.round(n * 10) / 10);
  return value >= 1024 ? `${trim(value / 1024)} GB` : `${trim(value)} MB`;
}

/** The progress line of a stop: `stopped: memory 4.2 GB over the 4 GB limit`, `stopped: wall time 1h31m over the 1h30m limit`. */
export function limitLine(over: OverLimit): string {
  return over.limit === "memory"
    ? `stopped: memory ${formatMb(over.reading)} over the ${formatMb(over.max)} limit`
    : `stopped: wall time ${wallText(over.reading)} over the ${wallText(over.max)} limit`;
}

/** formatWall, with a tenth of a second under a minute, so a short limit and its reading read apart. */
const wallText = (sec: number) => (sec < 60 ? `${Math.round(sec * 10) / 10}s` : formatWall(sec));

/** Signal a launched process's group, else the pid alone. Never throws. spawn.ts starts every worker detached, so its pid is its group's id. */
function signalTree(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/** Whether any process is left in the group `pid` led. */
function groupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing more to do
    }
  }
}

let shared: UsageSampler | undefined;

/** This process's sampler: the one spawn.ts and keep/start.ts register with. */
export function usageSampler(): UsageSampler {
  shared ??= new UsageSampler();
  return shared;
}

/** Register a started process with this process's sampler. Never throws. */
export function trackUsage(pid: number, target: UsageTarget, options: TrackOptions = {}): UsageHandle | undefined {
  try {
    return usageSampler().track(pid, target, options);
  } catch {
    return undefined;
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function isLine(v: unknown): v is UsageLine {
  return (
    isObject(v) &&
    typeof v.kind === "string" &&
    typeof v.harness === "string" &&
    num(v.pid) &&
    num(v.peakRssMb) &&
    num(v.cpuSec) &&
    num(v.wallSec) &&
    typeof v.exit === "string" &&
    typeof v.endedAt === "string"
  );
}

/** Every line of usage.jsonl, oldest first. A line that does not read is skipped; no file is no lines. Never throws. */
export function readUsage(env: Env = process.env): UsageLine[] {
  let text: string;
  try {
    text = fs.readFileSync(usagePath(env), "utf8");
  } catch {
    return [];
  }
  const out: UsageLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const v = JSON.parse(raw) as unknown;
      if (isLine(v)) out.push(v);
    } catch {
      // a torn or foreign line
    }
  }
  return out;
}

/** A launch's live numbers, or undefined when there is no file or it is not one. Never throws. */
export function readLiveUsage(file: string): LiveUsage | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (isObject(v) && num(v.pid) && num(v.rssMb) && num(v.peakRssMb) && num(v.cpuSec) && num(v.wallSec)) return v as LiveUsage;
  } catch {
    // none
  }
  return undefined;
}

/**
 * Whether a line is for the ticket `ref` names: `TDM-12`, `tdm-12`, `#12` or
 * `12`. A bare number matches that number under any prefix.
 */
export function lineForTicket(line: UsageLine, ref: string): boolean {
  const want = ref.trim().replace(/^#/, "");
  const have = (line.ticketId ?? "").trim();
  if (!have || !want) return false;
  if (/^\d+$/.test(want)) return new RegExp(`(^|-)0*${Number(want)}$`).test(have);
  return have.toUpperCase() === want.toUpperCase();
}

// ── Printing ─────────────────────────────────────────────────────────────────

/** Seconds as `42s`, `12m05s`, `3h07m`. */
export function formatWall(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

const oneLine = (s: string | undefined): string => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** What a line is for, in one word: the ticket, `epic <id>`, `keeper`. */
function forOf(line: UsageLine): string {
  if (line.kind === "keeper") return `keeper${line.board ? ` ${oneLine(line.board)}` : ""}`;
  if (line.kind === "epic") return `epic ${oneLine(line.epicId).slice(0, 8) || "?"}`;
  return oneLine(line.ticketId) || `task ${oneLine(line.taskId).slice(0, 8)}`;
}

/** The lines as a table, one row each, oldest first. */
export function formatUsage(lines: readonly UsageLine[]): string {
  const head = ["ended", "for", "harness", "model", "peak MB", "cpu s", "wall", "exit"];
  const rows = lines.map((l) => [
    oneLine(l.endedAt).replace("T", " ").slice(0, 16),
    forOf(l),
    oneLine(l.harness) || "-",
    oneLine(l.model) || "-",
    l.peakRssMb.toFixed(1),
    l.cpuSec.toFixed(1),
    formatWall(l.wallSec),
    oneLine(l.exit),
  ]);
  const right = new Set([4, 5, 6]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r: string[]) =>
    r
      .map((cell, i) => (right.has(i) ? cell.padStart(widths[i]) : cell.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  return [fmt(head), ...rows.map(fmt)].join("\n") + "\n";
}

// ── tdmcli usage ─────────────────────────────────────────────────────────────

export const USAGE_HELP =
  `tdmcli usage [TDM-n] [--json]\n` +
  `\n` +
  `Memory, CPU time and wall time of each launched worker, one row per\n` +
  `process that ended, from usage.jsonl in the Tandem data dir.\n` +
  `\n` +
  `  TDM-n     only that ticket's workers (also tdm-n, #n, n)\n` +
  `  --json    the lines as they are stored, one JSON object per line\n` +
  `\n` +
  `peak MB is the highest resident memory of the worker's whole process\n` +
  `tree at one sample (every 5 s); cpu s is the CPU time of every process\n` +
  `seen in it. Exit codes: 0 printed, 1 no line for the ticket, 64 usage.\n`;

export type UsageCliIo = { env?: Env; out?: (text: string) => void; err?: (text: string) => void };

/** `tdmcli usage [TDM-n] [--json]`. Returns the exit code. */
export function runUsageCli(args: readonly string[], io: UsageCliIo = {}): number {
  const env = io.env ?? process.env;
  const out = io.out ?? ((t: string) => void process.stdout.write(t));
  const err = io.err ?? ((t: string) => void process.stderr.write(t));
  let ref: string | undefined;
  let json = false;
  for (const a of args) {
    if (a === "--help" || a === "-h") {
      out(USAGE_HELP);
      return 0;
    }
    if (a === "--json") json = true;
    else if (a.startsWith("-") || ref !== undefined) {
      err(`tdmcli usage: ${JSON.stringify(a)} is not an option here.\n\n${USAGE_HELP}`);
      return 64;
    } else ref = a;
  }
  const all = readUsage(env);
  const lines = ref === undefined ? all : all.filter((l) => lineForTicket(l, ref as string));
  if (lines.length === 0) {
    const file = usagePath(env);
    out(ref === undefined ? `No usage recorded yet in ${file}.\n` : `No usage recorded for ${ref} in ${file}.\n`);
    return ref === undefined ? 0 : 1;
  }
  out(json ? lines.map((l) => JSON.stringify(l)).join("\n") + "\n" : formatUsage(lines));
  return 0;
}
