/**
 * keep.json: what the keeper of one board is doing, for the keeper itself and
 * for whoever reports on it (board_status, the pane).
 *
 * The file is `launches/<CODE>/keep.json` in the Tandem data dir, beside the
 * board's state.json (launch/spawn.ts), with mode 0600. One file per board,
 * because a board has at most one live keeper. Its whole content is `KeepFile`:
 * no command line, no environment and no session handle are ever in it.
 *
 * File shape:
 *   { "pid": 4242, "startedAt": "<ISO time>", "scope": { "epicId": "..." }, "until": "<ISO time>",
 *     "starts": { "<taskId>": 2 }, "gaveUp": [ { "taskId": "...", "ticketId": "TDM-12", "starts": 3, "log": "/abs/path.log" } ],
 *     "lastTickAt": "<ISO time>", "stopped": { "at": "<ISO time>", "reason": "drained" } }
 *
 * A keeper is live when the file has no `stopped` and a process with its `pid`
 * exists. The probe is signal 0, as for a launch row (spawn.ts), with the same
 * limit: the operating system can give the pid of a keeper that was killed to
 * another process, and the file then reads as a live keeper until that process
 * ends or the owner removes the file. A keeper that ends in any way it can
 * see writes `stopped`, so only a keeper that was killed outright (SIGKILL, a
 * crash, the machine going down) leaves a file that can read that way.
 *
 * Every write is a temp file and a rename, so a reader never sees half a file.
 * The writer reads the file again just before the rename and looks again when
 * it changed. The one other writer is another keeper on the same board, and a
 * write never replaces a live keeper's file: it answers with that keeper
 * (`KeepWrite`). So when two keepers start at the same moment, the one whose
 * file was replaced learns it at its next write and stops.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { launchesDir } from "../launch/spawn.js";

type Env = Record<string, string | undefined>;

const WRITE_ATTEMPTS = 5;

/**
 * Why a keeper stopped:
 *   drained   nothing was ready and nothing was in flight
 *   time_up   its time limit (`until`) was reached
 *   signal    it got SIGINT or SIGTERM
 *   once      it was started to make one tick (`--once`), and made it
 */
export type KeepStopReason = "drained" | "time_up" | "signal" | "once";

/** A ticket the keeper gave up on: it needs its owner. */
export type KeepGaveUp = {
  taskId: string;
  /** Absent only for a task that has no ticket id. */
  ticketId?: string;
  /** The starts counted for it (`KeepFile.starts`) when it was given up on. */
  starts: number;
  /** The log of its last start. Absent when no launch row is left for it. */
  log?: string;
};

/** keep.json, whole. Every time is ISO 8601. */
export type KeepFile = {
  /** The keeper process. */
  pid: number;
  startedAt: string;
  /** What the run covers: one epic's tickets, or with no `epicId` the whole board. */
  scope: { epicId?: string };
  /** The run's time limit. Absent: none. */
  until?: string;
  /**
   * Starts per task id: one per worker started, and one per start whose command
   * could not be started (`spawn_failed`). A worker started for a ticket left
   * executing that ended without the claim being taken over is taken off
   * again (run.ts). They are this run's, and with
   * `--continue` also those of the run it goes on from (run.ts `carriedFrom`).
   * A task with no entry has had none.
   */
  starts: Record<string, number>;
  gaveUp: KeepGaveUp[];
  /** When the keeper last ticked, whether or not the tick could read the board. Before its first tick: when it started. */
  lastTickAt: string;
  /** Set once, when the keeper stops. A file without it whose `pid` is gone is a keeper that was killed. */
  stopped?: { at: string; reason: KeepStopReason };
};

/** The board's keep.json, or undefined when `code` is not a board code. */
export function keepPath(code: string, env: Env = process.env): string | undefined {
  const dir = launchesDir(code, env);
  return dir ? path.join(dir, "keep.json") : undefined;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isOptionalText = (v: unknown) => v === undefined || typeof v === "string";
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
/** A pid that may be probed. Never 0, 1 or a negative number: those name a group or every process. */
const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 1;

const REASONS: readonly string[] = ["drained", "time_up", "signal", "once"];

const isGaveUp = (v: unknown): v is KeepGaveUp => isObject(v) && isText(v.taskId) && isOptionalText(v.ticketId) && isCount(v.starts) && isOptionalText(v.log);

const isKeep = (v: unknown): v is KeepFile =>
  isObject(v) &&
  isPid(v.pid) &&
  isText(v.startedAt) &&
  isObject(v.scope) &&
  isOptionalText(v.scope.epicId) &&
  isOptionalText(v.until) &&
  isObject(v.starts) &&
  Object.values(v.starts).every(isCount) &&
  Array.isArray(v.gaveUp) &&
  v.gaveUp.every(isGaveUp) &&
  isText(v.lastTickAt) &&
  (v.stopped === undefined || (isObject(v.stopped) && isText(v.stopped.at) && isText(v.stopped.reason) && REASONS.includes(v.stopped.reason)));

/** The file's text, or undefined when it does not exist. Other read errors throw. */
function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** The file text as a KeepFile, or undefined when there is no file or it is not the expected shape. */
function parseKeep(text: string | undefined): KeepFile | undefined {
  if (text === undefined) return undefined;
  try {
    const doc = JSON.parse(text) as unknown;
    return isKeep(doc) ? doc : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The board's keep.json. Never throws: a missing, unreadable or malformed
 * file, or a `code` that is not a board code, is undefined.
 */
export function readKeep(code: string, env: Env = process.env): KeepFile | undefined {
  try {
    const file = keepPath(code, env);
    return file ? parseKeep(readText(file)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a process with this pid exists. EPERM counts as alive: a process is
 * there, and this one may not signal it.
 */
export function pidAlive(pid: number): boolean {
  if (!isPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether this file is a live keeper's: it has not stopped and its process exists. See the limit at the top of this file. */
export function keeperAlive(keep: KeepFile, alive: (pid: number) => boolean = pidAlive): boolean {
  return !keep.stopped && alive(keep.pid);
}

/** `written: false` when the board has a live keeper that is not the writer. Nothing was written then, and `holder` is that keeper's file. */
export type KeepWrite = { written: true } | { written: false; holder: KeepFile };

/**
 * Write the keeper's file, unless the board's file is another live keeper's.
 * The first write of a run is how a keeper takes the board, and every later
 * one checks that it still has it. A stopped keeper's file, a dead one's and a
 * malformed file are replaced. A file with the writer's own pid is the
 * writer's: no other live process has that pid.
 *
 * Throws on I/O errors, and when `code` is not a board code.
 */
export function writeKeep(code: string, keep: KeepFile, env: Env = process.env, alive: (pid: number) => boolean = pidAlive): KeepWrite {
  const file = keepPath(code, env);
  if (!file) throw new Error(`${JSON.stringify(code)} is not a board code.`);
  const text = `${JSON.stringify(keep, null, 2)}\n`;
  for (let attempt = 1; ; attempt++) {
    const before = readText(file);
    const holder = parseKeep(before);
    if (holder && holder.pid !== keep.pid && keeperAlive(holder, alive)) return { written: false, holder };
    if (text === before) return { written: true };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try {
      if (attempt < WRITE_ATTEMPTS && readText(file) !== before) continue; // another keeper wrote: look again
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return { written: true };
  }
}
