/**
 * Room on the machine for one more launched process: free memory after the
 * process's expected size, and the 1-minute load per core (TDM-102).
 *
 * The keeper (keep/decide.ts, `no_room_machine`) and agent_launch
 * (launch/tool.ts, refusal `no_room`) ask the same question, `roomCheck`, of
 * the same numbers:
 *
 *   free memory   `readMachine`. On Linux it is `os.freemem()`, which libuv
 *                 reads from MemAvailable: memory the kernel can hand out
 *                 without swapping, page cache included. On macOS
 *                 `os.freemem()` is only the pages nobody uses at all, which
 *                 on a machine that has run for a while is a small part of
 *                 what can be had (the file cache and inactive pages are left
 *                 out), so there it is read from `vm_stat` as free + inactive
 *                 + speculative pages. When `vm_stat` cannot be run or read,
 *                 `os.freemem()` is used, and `source` says so.
 *   load          `os.loadavg()[0]` divided by `os.availableParallelism()`.
 *   expected size the median `peakRssMb` of the finished workers of that
 *                 harness in usage.jsonl (launch/usage.ts), else the
 *                 harness's `memoryMb` limit (harness.ts `limitsFor`), else
 *                 DEFAULT_WORKER_MB.
 *   the limits    harnesses.json `room` (launch/harness.ts, DEFAULT_ROOM).
 *
 * A process is started while BOTH hold:
 *   free memory - starts already planned - expected size >= minFreeMb
 *   load per core <= maxLoadPerCore
 * Load is not lowered or raised for starts planned on the same tick: a
 * process that has just started has not shown up in the load yet.
 *
 * `TANDEM_ROOM=0` in the environment turns the machine check off: only
 * `maxProcesses` limits the starts then, as before the check existed. The
 * gateway's own tests set it (test/launch-on.ts), so a busy machine does not
 * refuse their launches.
 *
 * `roomCheck` and `workerSizes` are pure. `readMachine` reads the machine,
 * and `roomNow` puts the three reads together for agent_launch.
 */
import { execFileSync } from "node:child_process";
import os from "node:os";

import { limitsFor, readHarnesses, type Room } from "../launch/harness.js";
import { readUsage, type UsageLine } from "../launch/usage.js";

type Env = Record<string, string | undefined>;

/** The size a worker is expected to reach, in MB, when nothing better is known: no usage line for its harness and no `memoryMb`. */
export const DEFAULT_WORKER_MB = 1500;

/** The machine at one moment. */
export type Machine = {
  /** Memory that can be had now, in MB. See the top of this file for what is counted. */
  freeMb: number;
  /** The 1-minute load average. */
  load1: number;
  /** Cores the load is divided by (`os.availableParallelism()`). */
  cores: number;
  /** `load1 / cores`. */
  loadPerCore: number;
  /** Where `freeMb` was read: `vm_stat` on macOS, `os.freemem` elsewhere and when vm_stat failed. */
  source: "vm_stat" | "os.freemem";
};

/**
 * Free + inactive + speculative pages from `vm_stat`'s output, in MB, or
 * undefined when the text is not vm_stat's (no page size, or a count missing).
 */
export function parseVmStat(text: string): number | undefined {
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return undefined;
  const pages = (name: string) => {
    const m = new RegExp(`^Pages ${name}:\\s+(\\d+)\\.?\\s*$`, "m").exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const counts = [pages("free"), pages("inactive"), pages("speculative")];
  if (counts.some((c) => c === undefined)) return undefined;
  const total = (counts as number[]).reduce((a, b) => a + b, 0);
  return (total * Number(size[1])) / (1024 * 1024);
}

/** What `readMachine` reads. Each has the real thing as its default, and a test passes its own. */
export type MachineIo = {
  platform?: NodeJS.Platform;
  /** vm_stat's output, or undefined when it could not be run. */
  vmStat?: () => string | undefined;
  freemem?: () => number;
  loadavg?: () => number[];
  cores?: () => number;
};

function runVmStat(): string | undefined {
  try {
    return execFileSync("vm_stat", [], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
}

/** The machine now. Never throws. */
export function readMachine(io: MachineIo = {}): Machine {
  const platform = io.platform ?? process.platform;
  const fromVm = platform === "darwin" ? parseVmStat((io.vmStat ?? runVmStat)() ?? "") : undefined;
  const freeMb = fromVm ?? (io.freemem ?? os.freemem)() / (1024 * 1024);
  const load1 = (io.loadavg ?? os.loadavg)()[0] ?? 0;
  const cores = Math.max(1, (io.cores ?? os.availableParallelism)());
  return { freeMb, load1, cores, loadPerCore: load1 / cores, source: fromVm === undefined ? "os.freemem" : "vm_stat" };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * The expected size of a worker per harness, in MB: the median `peakRssMb` of
 * that harness's worker lines (`kind: "task"`) that were sampled at least
 * once. A harness with no such line is not in the answer: `workerMbFor` then
 * falls back.
 */
export function workerSizes(lines: readonly UsageLine[]): Record<string, number> {
  const by = new Map<string, number[]>();
  for (const l of lines) {
    if (l.kind !== "task" || !(l.samples > 0) || !(l.peakRssMb > 0)) continue;
    const name = l.harness.toLowerCase();
    by.set(name, [...(by.get(name) ?? []), l.peakRssMb]);
  }
  return Object.fromEntries([...by].map(([name, peaks]) => [name, median(peaks)]));
}

/** One harness's expected size: from `sizes` (`workerSizes`), else `memoryMb`, else DEFAULT_WORKER_MB. */
export function workerMbFor(harness: string, sizes: Readonly<Record<string, number>>, memoryMb?: number): number {
  const seen = sizes[harness.toLowerCase()];
  if (typeof seen === "number" && seen > 0) return seen;
  return typeof memoryMb === "number" && memoryMb > 0 ? memoryMb : DEFAULT_WORKER_MB;
}

/** MB as `1.1 GB`. */
export const gb = (mb: number) => `${(Math.max(0, mb) / 1024).toFixed(1)} GB`;

/** The numbers a room check was made with, for a reason and for a report. */
export type RoomNumbers = {
  freeMb: number;
  /** The expected size of the process to be started. */
  needMb: number;
  /** MB already taken by starts planned before this one, on the same tick. */
  plannedMb: number;
  minFreeMb: number;
  loadPerCore: number;
  maxLoadPerCore: number;
};

export type RoomCheck =
  | { ok: true; numbers: RoomNumbers }
  | {
      ok: false;
      /** `memory`: too little would be left free. `load`: the load per core is past the cap. Memory is checked first. */
      short: "memory" | "load";
      numbers: RoomNumbers;
      /** One line, starting `waiting for room:`. */
      reason: string;
    };

/** Whether one more process of `needMb` fits, with `plannedMb` already promised to starts on this tick. Pure. */
export function roomCheck(machine: Pick<Machine, "freeMb" | "loadPerCore">, room: Room, needMb: number, plannedMb = 0): RoomCheck {
  const numbers: RoomNumbers = {
    freeMb: Math.round(machine.freeMb),
    needMb: Math.round(needMb),
    plannedMb: Math.round(plannedMb),
    minFreeMb: room.minFreeMb,
    loadPerCore: Math.round(machine.loadPerCore * 100) / 100,
    maxLoadPerCore: room.maxLoadPerCore,
  };
  const free = machine.freeMb - plannedMb;
  if (free - needMb < room.minFreeMb) {
    const planned = plannedMb > 0 ? ` (${gb(plannedMb)} of it promised to the starts before this one)` : "";
    return {
      ok: false,
      short: "memory",
      numbers,
      reason: `waiting for room: ${gb(machine.freeMb)} free${planned}, needs ${gb(needMb)} and keeps ${gb(room.minFreeMb)} free.`,
    };
  }
  if (machine.loadPerCore > room.maxLoadPerCore) {
    return {
      ok: false,
      short: "load",
      numbers,
      reason: `waiting for room: load ${machine.loadPerCore.toFixed(2)} per core, and the cap is ${room.maxLoadPerCore.toFixed(2)}.`,
    };
  }
  return { ok: true, numbers };
}

/** What a caller passes to `decide` (keep/decide.ts `KeepSnapshot.room`): the machine, the owner's room and the expected sizes. */
export type KeepRoom = {
  freeMb: number;
  loadPerCore: number;
  room: Room;
  /** Expected size per harness: `workerSizes`, and a harness's `memoryMb` limit where no line sizes it. A harness missing here is DEFAULT_WORKER_MB. */
  workerMb: Readonly<Record<string, number>>;
};

/** Whether `TANDEM_ROOM=0` turns the machine check off. */
export const roomOff = (env: Env = process.env) => env.TANDEM_ROOM?.trim() === "0";

/**
 * The room now, read from the machine, harnesses.json and usage.jsonl: what
 * the keeper passes to `decide` on a tick. Undefined with TANDEM_ROOM=0.
 * Never throws.
 */
export function keepRoomNow(env: Env = process.env, io?: MachineIo): KeepRoom | undefined {
  if (roomOff(env)) return undefined;
  const machine = readMachine(io);
  const found = readHarnesses(env);
  const workerMb = workerSizes(readUsage(env));
  // A harness no usage line sizes is sized by its memory limit, when it has one.
  for (const name of found.harnesses.keys()) {
    const limit = limitsFor(found, name).memoryMb;
    if (workerMb[name] === undefined && typeof limit === "number" && limit > 0) workerMb[name] = limit;
  }
  return { freeMb: machine.freeMb, loadPerCore: machine.loadPerCore, room: found.room, workerMb };
}

/** agent_launch's check (launch/tool.ts `LaunchDeps.room`): one process of `harness`, on the machine as it is now. Undefined with TANDEM_ROOM=0. Never throws. */
export function roomNow(harness: string, env: Env = process.env, io?: MachineIo): RoomCheck | undefined {
  const now = keepRoomNow(env, io);
  return now && roomCheck(now, now.room, workerMbFor(harness, now.workerMb));
}
