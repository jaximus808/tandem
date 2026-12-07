/**
 * The runtime view of the Fleet (TDM-105): the memory and CPU each launched worker uses
 * right now, and the machine's room the keeper starts work into.
 *
 *   - A launched process's usage comes from launch/status.ts `launchUsage`
 *     (the sampler's live file while it runs, its usage.jsonl line after it
 *     ended). The pane keeps the previous sample per launch so CPU is the
 *     share of one core over the last sampled interval, not the lifetime
 *     average (`createUsageReads`).
 *   - The room is read here from node:os: free memory and the 1-minute load
 *     average per core (`readRoom`), with the board's live launches against
 *     the owner's `maxProcesses`. TDM-102 reads the same two numbers for the
 *     keeper; once it lands, the keeper's reading can replace `readRoom`.
 *   - A limit (TDM-101: harnesses.json `limits: { memoryMb, wallMinutes }`,
 *     global and per harness) makes a worker near it draw in the warning
 *     colour. No limit is never near.
 *
 * Pure apart from `readRoom`'s default reads and `harnessLimits`, which is
 * handed the readHarnesses result.
 */
import os from "node:os";
import type { Launch } from "../launch/spawn.js";
import type { LaunchUsage } from "../launch/status.js";
import type { Paint, Tone } from "./theme.js";

/** A worker at or past this share of a limit is near it. */
export const NEAR_LIMIT = 0.9;

/** A worker's limits as harnesses.json sets them (TDM-101). Absent fields: no limit. */
export type PaneLimit = { memoryMb?: number; wallMinutes?: number };

/** One launched process's usage, as the Fleet draws it. */
export type PaneLaunchUsage = {
  /** Resident memory at the last sample, in MB. Only while it runs. */
  rssMb?: number;
  /** The highest resident memory of its tree, in MB. */
  peakRssMb: number;
  /** Share of one core over the last sampled interval (or its whole run, on the first sample), in percent. */
  cpuPct?: number;
  /** Seconds it has run, or ran. */
  wallSec: number;
  /** Its limits; absent: none, never near. */
  limit?: PaneLimit;
};

/** The machine's room for one more worker, as the Fleet heading's line says it. */
export type PaneRoom = {
  /** Free memory, in MB. */
  freeMb: number;
  /** The 1-minute load average divided by the cores. */
  loadPerCore: number;
  /** Live launched processes on this board. */
  running: number;
  /** The owner's `maxProcesses`. */
  max: number;
};

/** The reads behind `readRoom`, injected so a test never depends on the machine. */
export type RoomOs = { freemem(): number; loadavg(): number[]; cores(): number };

const realOs: RoomOs = {
  freemem: () => os.freemem(),
  loadavg: () => os.loadavg(),
  cores: () => (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) || 1,
};

/** The room now: free memory and load per core from node:os, live launches against `max`. */
export function readRoom(launches: readonly Launch[], max: number, o: RoomOs = realOs): PaneRoom {
  const cores = Math.max(1, o.cores());
  const load = o.loadavg()[0] ?? 0;
  return {
    freeMb: Math.max(0, o.freemem() / (1024 * 1024)),
    loadPerCore: Math.max(0, load / cores),
    running: launches.filter((l) => l.alive).length,
    max,
  };
}

/** `1.3 GB` from 1.3 GB up, else `640 MB`. */
export function memoryWords(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** `1.3 GB  42%`: memory now (or the peak once it ended), then CPU when known. */
export function usageWords(u: PaneLaunchUsage): string {
  const mem = memoryWords(u.rssMb ?? u.peakRssMb);
  return typeof u.cpuPct === "number" ? `${mem}  ${Math.round(u.cpuPct)}%` : mem;
}

/** Whether a worker is at NEAR_LIMIT of its memory or wall-time limit. No limit: never. */
export function nearLimit(u: PaneLaunchUsage | undefined): boolean {
  const l = u?.limit;
  if (!u || !l) return false;
  const mem = u.rssMb ?? u.peakRssMb;
  if (typeof l.memoryMb === "number" && l.memoryMb > 0 && mem >= NEAR_LIMIT * l.memoryMb) return true;
  if (typeof l.wallMinutes === "number" && l.wallMinutes > 0 && u.wallSec >= NEAR_LIMIT * l.wallMinutes * 60) return true;
  return false;
}

/**
 * The colour of a worker's memory. With a memory limit, by its share of the
 * limit: green under 70%, yellow up to the limit, red at or over it. With
 * none, by size: green under 1 GB, yellow under 3 GB, red from 3 GB.
 */
export function memoryTone(u: PaneLaunchUsage): Tone {
  const mem = u.rssMb ?? u.peakRssMb;
  const limit = u.limit?.memoryMb;
  if (typeof limit === "number" && limit > 0) return mem >= limit ? "failed" : mem >= 0.7 * limit ? "yellow" : "green";
  return mem >= 3072 ? "failed" : mem >= 1024 ? "yellow" : "green";
}

/** The colour of a worker's CPU, in percent of one core: green under 50%, yellow under 100%, red from a full core. */
export function cpuTone(pct: number): Tone {
  return pct >= 100 ? "failed" : pct >= 50 ? "yellow" : "green";
}

/** The usage words painted: memory and CPU each in its own colour (`memoryTone`, `cpuTone`). */
export function paintUsage(u: PaneLaunchUsage, paint: Paint): string {
  const mem = paint(memoryTone(u), memoryWords(u.rssMb ?? u.peakRssMb));
  return typeof u.cpuPct === "number" ? `${mem}  ${paint(cpuTone(u.cpuPct), `${Math.round(u.cpuPct)}%`)}` : mem;
}

/** The room line's texts, fullest first: `room 6.2 GB free · load 0.4/core · 2 of 3 running`. */
export function roomTexts(r: PaneRoom): string[] {
  const free = `${memoryWords(r.freeMb)} free`;
  const load = `load ${r.loadPerCore.toFixed(1)}/core`;
  const running = `${r.running} of ${r.max} running`;
  return [`room ${free} · ${load} · ${running}`, `room ${free} · ${load} · ${r.running}/${r.max}`, `${free} · ${load} · ${r.running}/${r.max}`, `${free} · ${r.running}/${r.max}`];
}

/** One positive number or undefined. */
const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** A `limits` object as harnesses.json writes it; anything else is no limit. */
function limitOf(raw: unknown): PaneLimit | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const memoryMb = positive(o.memoryMb);
  const wallMinutes = positive(o.wallMinutes);
  return memoryMb || wallMinutes ? { ...(memoryMb ? { memoryMb } : {}), ...(wallMinutes ? { wallMinutes } : {}) } : undefined;
}

/**
 * The limits a launch in `harness` runs under, from the readHarnesses result:
 * its harness's own `limits` over the file's global one, field by field.
 * Read by shape, so a harnesses.json with no limits (or a gateway from before
 * TDM-101) gives none.
 */
export function harnessLimits(harnesses: unknown, harness: string): PaneLimit | undefined {
  if (!harnesses || typeof harnesses !== "object") return undefined;
  const h = harnesses as { limits?: unknown; harnesses?: unknown };
  const global = limitOf(h.limits);
  const entry = h.harnesses instanceof Map ? h.harnesses.get(harness.toLowerCase()) : undefined;
  const own = limitOf(entry && typeof entry === "object" ? (entry as { limits?: unknown }).limits : undefined);
  const merged = { ...(global ?? {}), ...(own ?? {}) };
  return merged.memoryMb || merged.wallMinutes ? merged : undefined;
}

/**
 * The usage the Fleet draws, by launch name, from each read of
 * `launchUsage`. CPU is the CPU seconds added over the wall seconds added
 * since the previous sample of the same launch; a read that finds the same
 * sample keeps the percent it had; the first sample of a launch is its whole
 * run's average.
 */
export function createUsageReads(): { read(used: ReadonlyMap<string, LaunchUsage>, limits?: (name: string) => PaneLimit | undefined): Record<string, PaneLaunchUsage> } {
  const prev = new Map<string, { cpuSec: number; wallSec: number; cpuPct?: number }>();
  return {
    read(used, limits) {
      const out: Record<string, PaneLaunchUsage> = {};
      for (const [name, u] of used) {
        const was = prev.get(name);
        let cpuPct: number | undefined;
        if (was && u.wallSec > was.wallSec) cpuPct = (100 * Math.max(0, u.cpuSec - was.cpuSec)) / (u.wallSec - was.wallSec);
        else if (was && u.wallSec === was.wallSec) cpuPct = was.cpuPct;
        else if (u.wallSec > 0) cpuPct = (100 * u.cpuSec) / u.wallSec;
        prev.set(name, { cpuSec: u.cpuSec, wallSec: u.wallSec, ...(cpuPct !== undefined ? { cpuPct } : {}) });
        const limit = limits?.(name);
        out[name] = {
          ...(u.rssMb !== undefined ? { rssMb: u.rssMb } : {}),
          peakRssMb: u.peakRssMb,
          ...(cpuPct !== undefined ? { cpuPct } : {}),
          wallSec: u.wallSec,
          ...(limit ? { limit } : {}),
        };
      }
      for (const name of [...prev.keys()]) if (!used.has(name)) prev.delete(name);
      return out;
    },
  };
}
