/**
 * The board's keeper in board_status: whether it is alive, what it covers, when
 * it last ticked, why it stopped, and the tickets it gave up on.
 *
 * What it reads is keep.json (keep/state.ts `readKeep`) and the board as
 * board_status already holds it. It changes nothing and asks the API nothing.
 * A board with no keep.json costs one failed file read and gets no key, so its
 * answer is what it was before the keeper existed.
 *
 * Three states, worked out on each read:
 *   alive     the file has no `stopped` and a process with its pid exists
 *   stopped   the file has `stopped`: the keeper said why (`KeepStopReason`)
 *   died      the file has no `stopped` and its pid is gone: the keeper was
 *             killed outright. Reported as `stopped.reason: "died"` with no
 *             `at`, because nobody saw it end. `lastTickMinutesAgo` is the
 *             last sign of it.
 *
 * There is no "stalled" keeper. One whose process exists is `alive` however
 * old its last tick is, and `lastTickMinutesAgo` is the number to read. The
 * pid probe has the limit keep/state.ts describes: a killed keeper's pid can
 * be given to another process, and the file then reads as alive.
 *
 * A ticket in `gaveUp` is reported while it still needs its owner: one the
 * board now has as done, failed or rejected is left out. The keeper itself
 * never takes a ticket out of the file's `gaveUp`.
 *
 * A keeper that is not alive is shown for KEPT_SHOWN_MS after it stopped, and
 * for as long as a ticket it gave up on still needs its owner.
 *
 * The block never carries a pid, a command line, an environment or a session
 * handle. Log paths are given, and no log is read.
 */
import path from "node:path";

import { launchesDir } from "../launch/spawn.js";
import { keeperAlive, pidAlive, readKeep, type KeepFile, type KeepStopReason } from "./state.js";

type Env = Record<string, string | undefined>;

/** A keeper that stopped with no ticket left for its owner is shown this long. */
export const KEPT_SHOWN_MS = 24 * 3_600_000;
/** A ticket in one of these states no longer needs anybody. */
const FINISHED = new Set(["done", "failed", "rejected"]);
/** `_kept` names this many tickets, and counts the rest. */
const NAMED_TICKETS = 4;

/** Text from a file or the server, safe for one line. */
const oneLine = (s: string | undefined): string => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** What the keeper covers: every ticket of the board, or one epic's. `title` is absent when the board no longer has the epic. */
export type KeptScope = "board" | { epicId: string; title?: string };

/** Why a keeper is not alive: what it wrote when it stopped, or `died` when its process is gone and it wrote nothing. */
export type KeptStopReason = KeepStopReason | "died";

/** A ticket the keeper gave up on that still needs its owner. */
export type KeptGaveUp = {
  /** The ticket, e.g. `TDM-12`. Absent only for a task that has no ticket id: `taskId` is given then. */
  ticketId?: string;
  taskId?: string;
  /** The starts the keeper counted for it: workers it started, and starts whose command could not be started. */
  starts: number;
  /** The log of its last start, when keep.json has it. */
  log?: string;
};

/** The board's keeper, as board_status reports it. Every time is ISO 8601. */
export type Kept = {
  alive: boolean;
  /** When the keeper started. */
  since: string;
  scope: KeptScope;
  /** The run's time limit. Absent: none. */
  until?: string;
  /** Whole minutes since its last tick, rounded down. A failed tick counts as a tick. */
  lastTickMinutesAgo: number;
  gaveUp: KeptGaveUp[];
  /** Absent while it is alive. `at` is absent for `died`. */
  stopped?: { at?: string; reason: KeptStopReason };
};

export type KeptBlock = { kept: Kept; _kept: string };

/** The board, as far as a keeper is read against it. */
export type KeptBoard = {
  /** The board's tasks, for the state each given-up ticket is in now. */
  tasks: readonly { id: string; state: string }[];
  /** An epic's title, or undefined when the board does not have the epic. */
  epicTitle(epicId: string): string | undefined;
};

/**
 * keep.json against the board at `at` (ms), or undefined when there is nothing
 * to show: the keeper is not alive, it stopped more than KEPT_SHOWN_MS ago and
 * no ticket it gave up on still needs its owner. A dead keeper's stop is dated
 * by its last tick. Also undefined for a file whose `lastTickAt` is not a time.
 *
 * `alive` is the caller's probe of the file's pid (state.ts `keeperAlive`).
 */
export function keptOf(keep: KeepFile, board: KeptBoard, at: number, alive: boolean): Kept | undefined {
  const lastTick = Date.parse(keep.lastTickAt);
  if (!Number.isFinite(lastTick)) return undefined;

  const stateOf = new Map(board.tasks.map((t) => [t.id, t.state]));
  // A ticket the board does not list is kept: nothing says it is finished.
  const gaveUp = keep.gaveUp
    .filter((g) => !FINISHED.has(stateOf.get(g.taskId) ?? ""))
    .map((g): KeptGaveUp => {
      const ticketId = oneLine(g.ticketId);
      const log = oneLine(g.log);
      return { ...(ticketId ? { ticketId } : { taskId: g.taskId }), starts: g.starts, ...(log ? { log } : {}) };
    });

  if (!alive && !gaveUp.length) {
    const stoppedAt = Date.parse(keep.stopped?.at ?? "");
    if (at - (Number.isFinite(stoppedAt) ? stoppedAt : lastTick) > KEPT_SHOWN_MS) return undefined;
  }

  const { epicId } = keep.scope;
  const title = epicId ? oneLine(board.epicTitle(epicId)) : "";
  const until = oneLine(keep.until);
  return {
    alive,
    since: oneLine(keep.startedAt),
    scope: epicId ? { epicId, ...(title ? { title } : {}) } : "board",
    ...(until ? { until } : {}),
    lastTickMinutesAgo: Math.max(0, Math.floor((at - lastTick) / 60_000)),
    gaveUp,
    ...(alive ? {} : { stopped: keep.stopped ? { at: oneLine(keep.stopped.at), reason: keep.stopped.reason } : { reason: "died" as const } }),
  };
}

const WHY: Record<KeepStopReason, string> = {
  drained: "nothing was ready and nothing was in flight",
  time_up: "its time limit was reached",
  signal: "the owner or a signal stopped it",
  once: "it was started for one tick",
};

/** "TDM-1", "TDM-1 and TDM-2", "TDM-1, TDM-2 and TDM-3", and past NAMED_TICKETS "TDM-1, TDM-2, TDM-3, TDM-4 and 2 more". */
function listed(names: string[]): string {
  const shown = names.length > NAMED_TICKETS ? [...names.slice(0, NAMED_TICKETS), `${names.length - NAMED_TICKETS} more`] : names;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/**
 * `_kept`: one sentence on what the block means for whoever dispatches this
 * board. `log` is the keeper's own log file, named for a keeper that died.
 * `launchOn` is whether this gateway can launch (`launchEnabled`): only then
 * does the sentence name agent_launch.
 */
export function keptSentence(kept: Kept, opts: { log?: string; launchOn: boolean }): string {
  const scope = kept.scope === "board" ? "this board" : kept.scope.title ? `epic ${JSON.stringify(kept.scope.title)}` : "one epic (`scope.epicId`)";
  const names = kept.gaveUp.map((g) => g.ticketId ?? `task ${(g.taskId ?? "").slice(0, 8)}`);
  const gave = names.length ? `; it gave up on ${listed(names)}, which ${names.length === 1 ? "needs" : "need"} the owner` : "";
  if (kept.alive) {
    return `A keeper is alive for ${scope}: it starts a worker for every ready ticket there and starts a ticket again when its worker dies, so dispatch nothing there by hand${gave}.`;
  }
  const reason = kept.stopped?.reason ?? "died";
  if (reason === "died") {
    return `The keeper for ${scope} ended without saying why (its process is gone and keep.json records no stop), and it starts nothing now${opts.log ? `: its log is ${opts.log}` : ""}${gave}.`;
  }
  const again = opts.launchOn ? "with agent_launch `keep`, or by the owner with `tdm keep`" : "by the owner with `tdm keep`";
  // Drained with tickets given up on (TDM-135): those were ready or in flight, so "nothing was ready" would not be true.
  const why = reason === "drained" && names.length ? "it gave up on tickets and nothing else was ready or in flight" : WHY[reason];
  return `The keeper for ${scope} stopped because ${why}, and it starts nothing now: a new one is started ${again}${gave}.`;
}

// ── board_status: the `kept` block ───────────────────────────────────────────

/** The reads of the keeper's files. Injected, so a test needs no file, no process and no real time. */
export type BoardKeepIo = {
  /** The board's keep.json (`readKeep`), or undefined when there is none. */
  read(code: string): KeepFile | undefined;
  /** Whether a process with this pid exists (`pidAlive`). */
  alive(pid: number): boolean;
  /** The keeper's own log file. The path only: the file is not looked for. */
  logPath(code: string): string | undefined;
};

/** `launches/<CODE>/keep.log` in the data dir, beside keep.json, or undefined when `code` is not a board code. */
export function keepLogPath(code: string, env: Env = process.env): string | undefined {
  const dir = launchesDir(code, env);
  return dir ? path.join(dir, "keep.log") : undefined;
}

/** The real thing: the data dir `env` names. */
export function boardKeepIo(env: Env = process.env): BoardKeepIo {
  return {
    read: (code) => readKeep(code, env),
    alive: pidAlive,
    logPath: (code) => keepLogPath(code, env),
  };
}

export type KeptInput = KeptBoard & {
  /** The board's code. */
  code: string;
  /** Whether this gateway can launch (`launchEnabled`). The block is the same either way; only `_kept` names agent_launch. */
  launchOn: boolean;
  env?: Env;
  io?: BoardKeepIo;
  now?: number;
};

/**
 * board_status's block for the board's keeper, or undefined when there is
 * nothing to show: the board has no keep.json, or its keeper stopped long ago
 * and left no ticket for the owner (`keptOf`). The caller then adds no key.
 *
 * Never throws: the block is an addition to a board read that has its answer
 * already.
 */
export function keptForBoard(input: KeptInput): KeptBlock | undefined {
  try {
    const io = input.io ?? boardKeepIo(input.env);
    const { code } = input;
    if (!code) return undefined;
    const keep = io.read(code);
    if (!keep) return undefined;
    const kept = keptOf(keep, input, input.now ?? Date.now(), keeperAlive(keep, io.alive));
    if (!kept) return undefined;
    return { kept, _kept: keptSentence(kept, { log: io.logPath(code), launchOn: input.launchOn }) };
  } catch {
    return undefined;
  }
}
