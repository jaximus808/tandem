/**
 * Stopping a keeper from outside it: what the pane's `T` on the keeper line
 * does (pane/keep.ts).
 *
 * One SIGTERM, to the keeper's pid and to nothing else: never its process
 * group, and never a worker. The keeper answers SIGTERM itself (run.ts): it
 * writes `stopped: { reason: "signal" }` to keep.json and exits, and the
 * workers it started keep running. Nothing here writes keep.json: the keeper
 * is its only writer.
 *
 * Before the signal the pid is checked, because keep.json can outlive its
 * keeper (state.ts) and the operating system gives a dead keeper's pid to
 * another process:
 *
 *   1. keep.json is read again, now. It must name the pid the owner was asked
 *      about, and must not say `stopped`.
 *   2. A process with that pid must exist (signal 0).
 *   3. One `ps` call gives when that process started. The keeper's process
 *      started before it wrote `startedAt`, and a process that got the pid
 *      later started after the keeper ended. So a process that started more
 *      than KEEP_START_SLACK_MS after `startedAt` is not the keeper, and it is
 *      left alone. When `ps` gives no answer the signal is sent, as
 *      spawn.ts `stopProcess` does for a launched process.
 */
import { processStartedAt } from "../launch/spawn.js";
import { pidAlive, readKeep, type KeepFile } from "./state.js";

type Env = Record<string, string | undefined>;

/** `ps` gives whole seconds, and its answer is read a moment after it was made: a keeper's start can read this much later than it was. */
export const KEEP_START_SLACK_MS = 10_000;

export type KeepStopResult = {
  /** true when SIGTERM was sent. The keeper takes a moment to write `stopped` and end. */
  stopped: boolean;
  /**
   * What happened: `signalled` (SIGTERM to the pid), `no_keeper` (the board
   * has no keep.json), `another_keeper` (keep.json names a different pid from
   * the one asked about), `already_stopped` (the file says `stopped`),
   * `already_exited` (no process has the pid), `pid_reused` (the pid now
   * belongs to a process that started after the keeper did, which was left
   * alone), or `error`.
   */
  outcome: "signalled" | "no_keeper" | "another_keeper" | "already_stopped" | "already_exited" | "pid_reused" | "error";
  pid?: number;
  /** One plain sentence. */
  detail: string;
};

/** What `stopKeeper` reads and does outside its own memory. Injected in tests, so none of them signals a process it did not start. */
export type KeepStopDeps = {
  /** The board's keep.json (`readKeep`). */
  read?: (code: string) => KeepFile | undefined;
  /** Whether a process with this pid exists (`pidAlive`). */
  alive?: (pid: number) => boolean;
  /** When the process with this pid started, in ms; undefined when that cannot be known (spawn.ts `processStartedAt`). */
  startedAt?: (pid: number) => number | undefined;
  /** Send the signal (`process.kill`). */
  kill?: (pid: number, signal: "SIGTERM") => void;
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Ask the keeper of board `code` to stop. `pid` is the keeper the owner was
 * asked about: when keep.json names another by now, nothing is signalled.
 * Never throws.
 */
export function stopKeeper(code: string, pid: number, env: Env = process.env, deps: KeepStopDeps = {}): KeepStopResult {
  try {
    // 0, 1 and a negative number name a group or every process: never signalled.
    if (!Number.isInteger(pid) || pid <= 1) return { stopped: false, outcome: "error", detail: `${String(pid)} is not a keeper's pid.` };
    const keep = (deps.read ?? ((c: string) => readKeep(c, env)))(code);
    if (!keep) return { stopped: false, outcome: "no_keeper", detail: "No keeper is recorded on this board." };
    if (keep.pid !== pid) {
      return { stopped: false, outcome: "another_keeper", pid: keep.pid, detail: `The board's keeper is now pid ${keep.pid}, not the one you were asked about (pid ${pid}). Nothing was signalled.` };
    }
    if (keep.stopped) return { stopped: false, outcome: "already_stopped", pid, detail: `The keeper (pid ${pid}) has already stopped.` };
    if (!(deps.alive ?? pidAlive)(pid)) return { stopped: false, outcome: "already_exited", pid, detail: `The keeper (pid ${pid}) has already ended.` };

    const wrote = Date.parse(keep.startedAt);
    if (!Number.isFinite(wrote)) return { stopped: false, outcome: "error", pid, detail: `keep.json does not say when the keeper started, so pid ${pid} cannot be checked. Nothing was signalled.` };
    const began = (deps.startedAt ?? processStartedAt)(pid);
    if (began !== undefined && began > wrote + KEEP_START_SLACK_MS) {
      return { stopped: false, outcome: "pid_reused", pid, detail: `The keeper has ended and pid ${pid} now belongs to another process, which was left alone.` };
    }

    try {
      (deps.kill ?? ((p: number, signal: "SIGTERM") => void process.kill(p, signal)))(pid, "SIGTERM");
    } catch (err) {
      // Gone between the probe and the signal.
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return { stopped: false, outcome: "already_exited", pid, detail: `The keeper (pid ${pid}) has already ended.` };
      return { stopped: false, outcome: "error", pid, detail: `The keeper (pid ${pid}) could not be signalled: ${message(err)}` };
    }
    return { stopped: true, outcome: "signalled", pid, detail: `Sent SIGTERM to the keeper (pid ${pid}). Its workers keep running.` };
  } catch (err) {
    return { stopped: false, outcome: "error", detail: `The keeper could not be stopped: ${message(err)}` };
  }
}
