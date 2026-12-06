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
 * Nothing here limits anything. It measures and records. Never throws to its
 * caller: a failed `ps` call skips a sample, a failed write loses that write.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultDataDir } from "../up.js";

type Env = Record<string, string | undefined>;

/** Time between two samples. */
export const USAGE_INTERVAL_MS = 5_000;

/** The file the lines are appended to, in the data dir. */
export const USAGE_FILE = "usage.jsonl";

/** A root pid missing from this many samples in a row, with no `end` call, is taken as ended (`exit: "gone"`). */
const GONE_AFTER_SAMPLES = 3;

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
 */
export type UsageLine = UsageTarget &
  UsageNumbers & {
    pid: number;
    startedAt: string;
    endedAt: string;
    exit: string;
    exitCode?: number;
    signal?: string;
  };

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
};

/** What `track` answers with: call `end` when the process exits. */
export type UsageHandle = {
  end(exitCode: number | null, signal: string | null): void;
  /** The numbers so far. */
  numbers(): UsageNumbers;
};

export type SamplerOptions = {
  intervalMs?: number;
  /** The process table's text. Default one `ps` call. */
  ps?: () => Promise<string>;
  /** Install a hook that writes `unwatched` lines when this process exits. Default true. */
  exitHook?: boolean;
};

export class UsageSampler {
  private readonly tracked = new Map<number, Tracked>();
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private intervalMs: number;
  private readonly ps: () => Promise<string>;
  private hooked = false;
  private readonly exitHook: boolean;

  constructor(options: SamplerOptions = {}) {
    this.intervalMs = options.intervalMs ?? USAGE_INTERVAL_MS;
    this.ps = options.ps ?? psAll;
    this.exitHook = options.exitHook ?? true;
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
      end: (exitCode, signal) => {
        if (entry.done) return;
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
    }
  }

  private finish(entry: Tracked, how: { exit: string; exitCode?: number; signal?: string }): void {
    if (entry.done) return;
    entry.done = true;
    if (this.tracked.get(entry.pid) === entry) this.tracked.delete(entry.pid);
    this.disarm();
    const line: UsageLine = {
      ...entry.target,
      pid: entry.pid,
      startedAt: new Date(entry.started).toISOString(),
      endedAt: new Date().toISOString(),
      ...this.numbersOf(entry),
      ...how,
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
