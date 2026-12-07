/**
 * `tdmcli keep`: the keeper of one board. A process with no model in it
 * that starts a worker for every ready ticket while there is room, and starts
 * one again for a ticket a dead worker left executing or the server failed as
 * quiet, until the board has nothing ready and nothing in flight.
 *
 *   tdmcli keep                        keep this folder's board
 *   tdmcli keep --code ABCD1234        that board
 *   tdmcli keep --epic "Refunds"       only that epic's tickets
 *   tdmcli keep --for 8h               stop after 8 hours
 *   tdmcli keep --max-starts 2         at most 2 workers per ticket
 *   tdmcli keep --interval 1m          a tick every minute (default 30s)
 *   tdmcli keep --once                 one tick, then exit
 *   tdmcli keep --continue             go on from the last run's counts
 *
 * `runKeepCli` reads the flags, finds the board, connects to it as a planner
 * named `keeper-<4 chars>` and calls `runKeep`, which is the loop.
 *
 * One tick: read the board's launch rows, read the ready queue, the executing
 * tickets and the failed tickets through the facade's own reads (facade.ts
 * `keepReads`), ask `decide` (decide.ts), record every ticket it gives up on,
 * call `agentLaunch` (launch/tool.ts) for every start it planned, and write
 * keep.json (state.ts). A start is counted when `agentLaunch` answers
 * `launched: true`, and when it answers the refusal `spawn_failed`: the
 * harness's command could not be started, and it will not start on the next
 * tick either, so a ticket whose agent CLI is missing is given up on after
 * `maxStarts` tries like any other. Every other refusal starts nothing and
 * counts nothing. No launch rule is here. `decide` plans with spawn.ts
 * `canStart`, and `agentLaunch` checks everything again on the board as it is
 * by then.
 *
 * One start is taken off the count again: a worker started for a ticket left
 * executing whose process is gone while the claim is as it was before that
 * start, with the same holder and the same time of its last heartbeat. No
 * takeover happened: the server refused that worker's task_claim (its lease
 * is longer than this gateway assumes), or the worker never asked. The count
 * goes back by one, once for that start and never below zero, and one
 * `start not counted:` line is printed. `decide` then waits until the claim is
 * one more lease older before it plans the next start (decide.ts
 * `refusedAtMinutes`), so such starts are one per lease and not one per tick.
 * A start that took the claim is never taken off, whatever happened to the
 * worker after: the claim's holder or time changed. Nor is a `spawn_failed`,
 * a start for a ready ticket, or a start whose claim had no known time. Nor
 * is a worker the sampler stopped over a limit (TDM-101: its launch row has
 * `overLimit`), whatever its claim: a worker that outgrows its limit before
 * it claims would otherwise be started again once per lease for ever. The
 * keeper prints one `over limit:` line for such a worker and starts the ticket
 * again like any dead worker's, within `maxStarts`. What
 * this needs is kept in memory for the run and is not in keep.json: a run that
 * goes on with `--continue` leaves a start the last run made counted.
 *
 * A ticket the server failed because its agent stopped reporting (TDM-66:
 * `failed`, with the error "no report from <holder> for <n> min: stopped by
 * Tandem") is a dead worker's ticket the server got to first. When `decide`
 * plans a start for one (`failed_quiet`), the keeper first sends it back to
 * the ready queue through the server's requeue call (`KeepReads.requeue`) and
 * prints a `requeued:` line, then starts its worker like any other. That
 * start is counted as one for a ready ticket is. A requeue the server refuses
 * is one `not requeued:` line: nothing is started, nothing is counted and the
 * ticket stays failed. A ticket failed for any other reason is never touched.
 *
 * A worker this run started that has ended, while its ticket is still ready,
 * executing or failed, gets one `ended:` line (TDM-135): the ticket, the exit
 * code, how long it ran and the last non-empty line of its log, cut to
 * LOG_LINE_CHARS. A keeper an agent started prints to keep.log (start.ts), so
 * the line is there too. A worker that ended within KEEP_QUICK_END_MS of its
 * start is a quick end; KEEP_QUICK_ENDS of them in a row on one ticket and
 * `decide` gives the ticket up (`quick_ends`). A start taken off the count is
 * not a quick end and does not break a row of them. What this needs is in
 * memory, like the starts taken off.
 *
 * The counts (`starts`, `gaveUp`) begin at zero, unless the run was started
 * with `--continue`: then they are taken from the keep.json this run replaces
 * when that run had the same scope and ended less than a day ago
 * (`carriedFrom`). agent_launch's `keep` form always passes the flag, so an
 * agent that starts the keeper again does not get three more starts for a
 * ticket the last run gave up on. The owner running the command by hand gets
 * new counts unless he passes it.
 *
 * The keeper dispatches, and its one write to a ticket is that requeue. It
 * never claims, completes, fails or releases a ticket, and its session is in
 * nothing it starts: a worker's prompt is the ticket's handoff, built by
 * `agentLaunch`, and the keeper keeps no handle at all (its binding is in its
 * Gateway's memory).
 *
 * A tick that fails (the server is down, a read throws) is one printed line.
 * The loop goes on, and the next tick connects again first, so a canvas token
 * that expired in a long run is replaced. Only the first connect is fatal.
 *
 * The run stops when `decide` says so (`drained`, `time_up`), on SIGINT or
 * SIGTERM, and after one tick with `--once`. Each of those writes `stopped`
 * to keep.json. Workers that are running are left running: they are detached
 * processes (spawn.ts) and the keeper signals none of them. The last line
 * counts the tickets this run started that landed (the board has them done)
 * and the tickets given up on, and one `landed on <branch>:` line follows per
 * branch, read from each done ticket's `Landed <sha> on <branch>` result line.
 *
 * Exit codes: 0 drained, time_up, or the one tick of `--once` was made, with
 * no ticket given up on; 1 the board already has a live keeper; 2 `--epic`
 * names no epic, or several; 3 the board could not be connected, launching is
 * off here, or the one tick of `--once` failed; 4 as 0, but keep.json has a
 * ticket given up on; 64 usage; 130 SIGINT; 143 SIGTERM.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";

import { keepReads, type KeepReads } from "../facade.js";
import { boardsForFolder } from "../folders.js";
import { Gateway } from "../gateway.js";
import { readHarnesses } from "../launch/harness.js";
import { canStart, launchDepth, launchLogPath, readLaunches, type Launch } from "../launch/spawn.js";
import { agentLaunch, launchEnabled, type LaunchTicket } from "../launch/tool.js";
import { landedFrom } from "../shipped.js";
import { handleTool } from "../tools.js";
import { resolveApiUrl } from "../up.js";
import { DEFAULT_KEEP_INTERVAL_MS, DEFAULT_MAX_STARTS, KeepUsageError, parseKeepArgs, type KeepArgs } from "./args.js";
import { decide, KEEP_QUICK_END_MS, type KeepEntry, type KeepInFlight, type KeepStop } from "./decide.js";
import { keepRoomNow, type KeepRoom } from "./room.js";
import { keepPath, keeperAlive, pidAlive, readKeep, writeKeep, type KeepFile, type KeepStopReason } from "./state.js";

type Env = Record<string, string | undefined>;

export const KEEP_EXIT = { ok: 0, kept: 1, noEpic: 2, error: 3, gaveUp: 4, usage: 64, sigint: 130, sigterm: 143 } as const;

/** The most of a worker's last log line an `ended:` line carries. */
export const LOG_LINE_CHARS = 200;

/** The most of a worker log's end that is read for its last line. */
const LOG_TAIL_BYTES = 65_536;

// The flags and their defaults are in args.ts, which launch/tool.ts reads too.
export { DEFAULT_KEEP_INTERVAL_MS, DEFAULT_MAX_STARTS, KeepUsageError, parseDuration, parseKeepArgs, type KeepArgs } from "./args.js";

export type KeepSignal = "SIGINT" | "SIGTERM";

/** The key of the `waiting for room:` line among the per-ticket lines `sayOnce` keeps: no task id looks like it. */
const ROOM_KEY = "(room)";

/** The key of the `folder:` or `warning:` line about where workers start (TDM-126), said once per run unless it changes. */
const FOLDER_KEY = "(folder)";

export type KeepOptions = {
  /** Keep only this epic's tickets. Left out: the whole board. `title` is only for the first printed line. */
  epic?: { id: string; title?: string };
  /** The time between two ticks, in ms. Default DEFAULT_KEEP_INTERVAL_MS. */
  intervalMs?: number;
  /** The run's time limit, in ms since the epoch. Left out: no limit. */
  until?: number;
  /** Workers started per ticket at most, the first one included. Default DEFAULT_MAX_STARTS. */
  maxStarts?: number;
  /** Make one tick, then stop. */
  once?: boolean;
  /** Take `starts` and `gaveUp` from the keep.json this run replaces, when `carriedFrom` says it is the same run going on. */
  continue?: boolean;
};

/** Everything the loop touches outside itself. Each has the real thing as its default, and a test passes its own. */
export type KeepDeps = {
  /** This process's environment: the data dir, the launch flag and depth, and what a started worker inherits. */
  env?: Env;
  /** The clock, in ms since the epoch. */
  now?: () => number;
  /** Wait `ms` between two ticks, or until `wake` aborts (a signal came). */
  sleep?: (ms: number, wake: AbortSignal) => Promise<void>;
  /** The board reads, and what `agentLaunch` borrows from the facade. Default: facade.ts `keepReads(gateway)`. */
  board?: KeepReads;
  /** Starts one worker. Default: launch/tool.ts `agentLaunch`. */
  agentLaunch?: typeof agentLaunch;
  /** Connect again after a failed tick, with the agent the keeper registered as. */
  reconnect?: () => Promise<void>;
  /** Subscribe to SIGINT and SIGTERM. Returns the unsubscribe. */
  onSignal?: (stop: (signal: KeepSignal) => void) => () => void;
  /** One printed line, without its newline. Default: stdout. */
  out?: (line: string) => void;
  /** This keeper's pid, as keep.json records it. */
  pid?: number;
  /** Whether a process with that pid exists (state.ts `pidAlive`). */
  pidAlive?: (pid: number) => boolean;
  /**
   * The machine's room on a tick (keep/room.ts `keepRoomNow`). Default: that,
   * when `board.launch` checks room for agent_launch (`LaunchDeps.room`), so
   * the keeper plans by the check its starts are made against; else none, and
   * only `maxProcesses` limits the starts.
   */
  room?: () => KeepRoom | undefined;
};

export type KeepResult = {
  /** One of KEEP_EXIT. */
  exit: number;
  /** keep.json as this run last had it. Absent when the run never had the board. */
  keep?: KeepFile;
  /** With KEEP_EXIT.kept: the live keeper that has the board. */
  holder?: KeepFile;
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Text from the server or an error, safe for one printed line. */
const oneLine = (v: string) => v.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

const iso = (ms: number) => new Date(ms).toISOString();

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A worker started for a ticket left executing: its launch row, and the claim as the board had it before that start. */
type Restart = {
  /** The launch row's name. */
  launch: string;
  /** The ticket's `claimedBy` before the start. */
  holder: string;
  /** The ticket's `claimedAt` before the start: every claim and every heartbeat moves it. */
  claimedAt: string;
  /** How old the claim was at the start, in minutes as the lease counts them. */
  ageMinutes: number;
};

/** Whether the ticket's claim is the one `r` was started to take over: nobody took it and nobody renewed it. */
const sameClaim = (ticket: LaunchTicket | undefined, r: Restart) => !!ticket && text(ticket.claimedBy) === r.holder && ticket.claimedAt === r.claimedAt;

/** "30s", "5m", "8h", "1h30m" for a whole number of seconds, else the ms. */
function durationText(ms: number): string {
  if (ms % 1000 !== 0) return `${ms}ms`;
  const s = ms / 1000;
  const parts = [
    [Math.floor(s / 3600), "h"],
    [Math.floor((s % 3600) / 60), "m"],
    [s % 60, "s"],
  ] as const;
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n}${unit}`).join("") || "0s";
}

/** "0.4s" under 10 seconds, else as `durationText` in whole seconds. */
const ranText = (ms: number) => (ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : durationText(Math.round(ms / 1000) * 1000));

/** How long a launched process ran, from its row: undefined when its end or start is not a time. */
function ranMs(l: Launch): number | undefined {
  const ran = Date.parse(l.endedAt ?? "") - Date.parse(l.startedAt);
  return Number.isFinite(ran) ? ran : undefined;
}

/** The last non-empty line of a log, on one line and cut to LOG_LINE_CHARS, or undefined when it has none or cannot be read. */
export function lastLogLine(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const { size } = fs.statSync(file);
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const last = buffer.toString("utf8").split("\n").map(oneLine).filter(Boolean).pop();
    return last === undefined ? undefined : last.slice(0, LOG_LINE_CHARS);
  } catch {
    return undefined;
  }
}

/** How a launched process ended, from its row. */
const endText = (l: Launch) => (l.signal ? `was ended by ${l.signal}` : l.exitCode === null ? "ended (exit code not known)" : `exited with code ${l.exitCode}`);

function realSleep(ms: number, wake: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (wake.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      wake.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wake.addEventListener("abort", done, { once: true });
  });
}

function processSignals(stop: (signal: KeepSignal) => void): () => void {
  const int = () => stop("SIGINT");
  const term = () => stop("SIGTERM");
  process.on("SIGINT", int);
  process.on("SIGTERM", term);
  return () => {
    process.off("SIGINT", int);
    process.off("SIGTERM", term);
  };
}

/** What a live keeper in the way is called in a printed line. */
const holderText = (holder: KeepFile) =>
  `pid ${holder.pid}, started ${holder.startedAt}${holder.scope.epicId ? `, for epic ${holder.scope.epicId}` : ""}, last tick ${holder.lastTickAt}`;

/** A run that ended longer ago than this is not gone on from: `--continue` then starts the counts at zero. */
export const KEEP_CONTINUE_MS = 24 * 3_600_000;

/**
 * The run a `--continue` run goes on from: the board's keep.json as it is
 * before this run writes its own, when it had the same scope (the same epic,
 * or the whole board both times) and ended less than KEEP_CONTINUE_MS before
 * `at`. It ended at `stopped.at`, or at its last tick when it was killed and
 * wrote no `stopped`. undefined when there is no such file. Whether that
 * file's keeper is still alive is not asked here: the first write refuses then.
 */
export function carriedFrom(before: KeepFile | undefined, epicId: string | undefined, at: number): KeepFile | undefined {
  if (!before || (before.scope.epicId ?? undefined) !== epicId) return undefined;
  const ended = Date.parse(before.stopped?.at ?? before.lastTickAt);
  return Number.isFinite(ended) && at - ended < KEEP_CONTINUE_MS ? before : undefined;
}

/**
 * Keep the board `gateway` is connected to until the run stops. The gateway
 * must be registered as a planner on it (`runKeepCli` does that): workers
 * register under that agent. Never throws: what goes wrong at the start is an
 * exit code and a printed line, and what goes wrong in a tick is a printed
 * line.
 */
export async function runKeep(gateway: Gateway, opts: KeepOptions = {}, deps: KeepDeps = {}): Promise<KeepResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  const launch = deps.agentLaunch ?? agentLaunch;
  const alive = deps.pidAlive ?? pidAlive;
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const say = (text: string) => out(`${iso(now()).replace(/\.\d{3}Z$/, "Z")} ${text}`);

  const intervalMs = opts.intervalMs ?? DEFAULT_KEEP_INTERVAL_MS;
  const maxStarts = opts.maxStarts ?? DEFAULT_MAX_STARTS;
  const { until } = opts;
  const epicId = opts.epic?.id;

  let code: string;
  let board: KeepReads;
  try {
    code = gateway.getSession().canvasCode;
    board = deps.board ?? keepReads(gateway);
  } catch (err) {
    say(`not started: ${oneLine(message(err))}`);
    return { exit: KEEP_EXIT.error };
  }
  const reconnect =
    deps.reconnect ??
    (async () => {
      // A new token for the same board, and the agent the keeper already is: workers go on registering under it.
      const { agentId, agentName } = gateway.getSession();
      await gateway.connectWithCode(code);
      if (agentId) gateway.setAgentId(agentId, agentName);
    });

  const startedAt = now();
  // Read before the first write replaces it. Copies: this run adds to them.
  const carried = opts.continue ? carriedFrom(readKeep(code, env), epicId, startedAt) : undefined;
  const keep: KeepFile = {
    pid: deps.pid ?? process.pid,
    startedAt: iso(startedAt),
    scope: epicId ? { epicId } : {},
    ...(until === undefined ? {} : { until: iso(until) }),
    starts: carried ? { ...carried.starts } : {},
    gaveUp: carried ? carried.gaveUp.map((g) => ({ ...g })) : [],
    lastTickAt: iso(startedAt),
  };

  // The first write takes the board. A live keeper's file is never replaced.
  try {
    const took = writeKeep(code, keep, env, alive);
    if (!took.written) {
      say(`not started: board ${code} already has a live keeper (${holderText(took.holder)}). One keeper per board: stop that one first, or leave it to its run.`);
      return { exit: KEEP_EXIT.kept, holder: took.holder };
    }
  } catch (err) {
    say(`not started: ${keepPath(code, env) ?? "keep.json"} could not be written: ${oneLine(message(err))}`);
    return { exit: KEEP_EXIT.error };
  }

  const scope = opts.epic ? `epic ${opts.epic.title ? JSON.stringify(oneLine(opts.epic.title)) : opts.epic.id}` : "every epic";
  say(
    `keeping board ${code}, ${scope}: a tick every ${durationText(intervalMs)}, at most ${plural(maxStarts, "start")} per ticket` +
      `${until === undefined ? "" : `, until ${iso(until)}`}${opts.once ? ", one tick only" : ""}. State: ${keepPath(code, env)}`
  );
  if (carried) {
    const before = Object.values(carried.starts).reduce((a, b) => a + b, 0);
    say(
      `continuing the run that ended ${carried.stopped?.at ?? carried.lastTickAt}: ${plural(before, "start")} on ${plural(Object.keys(carried.starts).length, "ticket")} ` +
        `and ${plural(carried.gaveUp.length, "ticket")} given up on are counted on.`
    );
  }

  let signal: KeepSignal | undefined;
  const wake = new AbortController();
  const unsubscribe = (deps.onSignal ?? processSignals)((name) => {
    signal ??= name;
    wake.abort();
  });

  const roomNow = deps.room ?? (board.launch.room ? () => keepRoomNow(env) : () => undefined);
  /** The last thing printed about a ticket that was not started. The same thing is not printed again on every tick. */
  const said = new Map<string, string>();
  const sayOnce = (taskId: string, what: string, text: string) => {
    if (said.get(taskId) === what) return;
    said.set(taskId, what);
    say(text);
  };
  const labelOf = (e: KeepEntry) => e.ticketId || `task ${e.taskId}`;
  /** The workers this run started, for its last line. `keep.starts` also holds the counts carried in and the starts that failed. */
  const started = { workers: 0, tickets: new Set<string>() };

  /** By task id: the worker this run started for a ticket left executing, until its process is seen gone. */
  const restarts = new Map<string, Restart>();
  /** By task id: the last such start that was not counted, while the claim stays the one it found. */
  const refused = new Map<string, Restart>();
  /** The launches this run started, by name, with their task id; and those whose stop over a limit was printed. */
  const mine = new Map<string, string>();
  const limitSaid = new Set<string>();
  /** The launches of this run whose end was seen. */
  const endSeen = new Set<string>();
  /** By task id: its workers in a row that ended within KEEP_QUICK_END_MS of their start, the ticket not done (`decide`'s `quickEnds`). */
  const quickEnds: Record<string, number> = {};

  /** One tick. Changes `keep.starts` and `keep.gaveUp`, and returns `decide`'s `stop`. Throws when the board cannot be read. */
  const tick = async (at: number): Promise<KeepStop | undefined> => {
    // The rows are read before the board. A worker that is gone in them had ended before the board was read, so the board
    // shows everything it did, its claim included. And `decide` gets the same rows, so a worker still alive in them holds
    // its ticket (`live_process`) on this tick.
    const launches = readLaunches(code, env);
    const [ready, executing, failed] = await Promise.all([board.ready(epicId), board.executing(epicId), board.failed(epicId)]);

    // A worker the sampler stopped over a limit (TDM-101). It stays counted.
    for (const l of launches) {
      const taskId = mine.get(l.name);
      if (!taskId || !l.overLimit || limitSaid.has(l.name)) continue;
      limitSaid.add(l.name);
      const label = (l.for.kind === "task" && l.for.ticketId) || `task ${taskId}`;
      say(
        `over limit: ${label}'s worker ${l.name}, ${oneLine(l.limitLine ?? l.overLimit)}. ` +
          `It counts as start ${keep.starts[taskId] ?? 0} of ${maxStarts}; the keeper starts ${label} again like any dead worker's ticket while starts are left.`
      );
    }

    // A worker of this run that ended with its ticket not done: one line on how it ended (TDM-135). A ticket the reads
    // no longer list was finished, or moved by somebody, and gets no line.
    const open = new Map([...ready, ...executing, ...failed].map((t) => [t.id, t]));
    const endedNow: Launch[] = [];
    for (const l of launches) {
      const taskId = mine.get(l.name);
      if (!taskId || l.alive || endSeen.has(l.name)) continue;
      endSeen.add(l.name);
      const ticket = open.get(taskId);
      if (!ticket) continue;
      endedNow.push(l);
      const label = ticket.ticketId || `task ${taskId}`;
      const ran = ranMs(l);
      const now = ticket.state === "executing" ? "still executing" : ticket.state === "failed" ? "failed" : "ready";
      const last = lastLogLine(launchLogPath(code, l.name, env));
      say(`ended: ${label}'s worker ${l.name} ${endText(l)}${ran === undefined ? "" : ` after ${ranText(ran)}`}, and ${label} is ${now}. ${last === undefined ? "Its log is empty." : `Last log line: ${last}`}`);
    }

    // A restart that ended with the claim as it was is not counted. See the top of this file.
    const uncounted = new Set<string>();
    for (const [taskId, r] of restarts) {
      if (launches.some((l) => l.name === r.launch && l.alive)) continue;
      restarts.delete(taskId);
      // Stopped over a limit: counted, whatever the claim.
      if (launches.some((l) => l.name === r.launch && l.overLimit)) continue;
      const ticket = executing.find((t) => t.id === taskId);
      if (!ticket || !sameClaim(ticket, r)) continue;
      const n = Math.max(0, (keep.starts[taskId] ?? 0) - 1);
      if (n > 0) keep.starts[taskId] = n;
      else delete keep.starts[taskId];
      uncounted.add(r.launch);
      refused.set(taskId, r);
      said.delete(taskId);
      const label = ticket.ticketId || `task ${taskId}`;
      say(
        `start not counted: ${label}'s worker ${r.launch} ended and the claim is as it was before that start (held by ${JSON.stringify(oneLine(r.holder))}, last heartbeat ${oneLine(r.claimedAt)}), so it was not taken over. ` +
          `${label} is back at ${n} of ${plural(maxStarts, "start")}. The keeper starts it again when the claim is ${plural(board.launch.claimLease(ticket).leaseMinutes, "minute")} older.`
      );
    }
    for (const [taskId, r] of refused) {
      if (!sameClaim(executing.find((t) => t.id === taskId), r)) refused.delete(taskId);
    }
    // A quick end adds one to the ticket's row of them, any other end starts the row again. A start not counted changes nothing.
    for (const l of endedNow) {
      if (uncounted.has(l.name)) continue;
      const taskId = mine.get(l.name) as string;
      const ran = ranMs(l);
      quickEnds[taskId] = ran !== undefined && ran < KEEP_QUICK_END_MS ? (quickEnds[taskId] ?? 0) + 1 : 0;
    }

    const inFlight: KeepInFlight[] = executing.map((ticket) => {
      const r = refused.get(ticket.id);
      return { ticket, lease: board.launch.claimLease(ticket), ...(r ? { refusedAtMinutes: r.ageMinutes } : {}) };
    });
    const room = roomNow();
    const decision = decide({
      ...(room ? { room } : {}),
      ready,
      inFlight,
      failed,
      launches,
      starts: keep.starts,
      gaveUp: keep.gaveUp,
      quickEnds,
      maxProcesses: readHarnesses(env).maxProcesses,
      maxStarts,
      now: at,
      ...(until === undefined ? {} : { until }),
    });

    // Recorded before `stop` is looked at: a run can drain on the tick that gives a ticket up.
    for (const e of decision.giveUp) {
      const log = e.launch ? launchLogPath(code, e.launch, env) : undefined;
      keep.gaveUp.push({ taskId: e.taskId, ...(e.ticketId ? { ticketId: e.ticketId } : {}), starts: e.starts, ...(log ? { log } : {}) });
      said.delete(e.taskId);
      say(`gave up: ${e.reason}${log ? ` Its log: ${log}` : ""}`);
    }
    // A stale claim held by an agent nobody launched, and a ticket the server failed as quiet that nobody launched, are the tickets left alone that the owner has to hear about.
    for (const e of decision.leftAlone) {
      if (e.why === "not_launched" || e.why === "failed_not_launched") sayOnce(e.taskId, e.why, `left alone: ${e.reason}`);
    }
    // One line while the machine has no room, said again only when the tickets waiting or what the machine is short of change.
    const waiting = decision.leftAlone.filter((e) => e.why === "no_room_machine");
    if (waiting.length) {
      const first = waiting[0];
      const names = waiting.map(labelOf).join(", ");
      sayOnce(ROOM_KEY, `${first.room?.short}:${names}`, `${first.reason.replace(/^.*?is waiting for room: /, "waiting for room: ")} Waiting: ${names}.`);
    } else said.delete(ROOM_KEY);

    // Restarts first, as `decide` gave them room first.
    for (const e of [...decision.startAgain, ...decision.start]) {
      if (signal) break;
      if (e.why === "failed_quiet") {
        // Back to the ready queue first: a worker can claim only a ticket that is approved. A refusal is a line, not a failed tick, so the other starts are still made.
        try {
          const ticket = failed.find((t) => t.id === e.taskId);
          if (!ticket) throw new Error("it is not among the failed tickets read on this tick");
          await board.requeue(ticket, `keeper: the server failed it as quiet. Sent back to the queue for start ${e.starts + 1} of ${maxStarts}.`);
        } catch (err) {
          sayOnce(e.taskId, "not_requeued", `not requeued: ${labelOf(e)} stays failed, and no worker is started for it. ${oneLine(message(err))}`);
          continue;
        }
        said.delete(e.taskId);
        say(`requeued: ${labelOf(e)}, which the server failed as quiet, is back in the ready queue.`);
      }
      const answer = await launch(gateway, { task: e.taskId }, board.launch, env);
      if (!answer.launched) {
        if (answer.refusal === "spawn_failed") {
          // The command could not be started, and nothing on the board changes that. Counted, so the ticket is given up on and not tried for ever.
          const n = (keep.starts[e.taskId] = (keep.starts[e.taskId] ?? 0) + 1);
          said.delete(e.taskId);
          say(`not started: ${labelOf(e)}, ${answer.refusal}. ${oneLine(answer.reason)} Counted as start ${n} of ${maxStarts}.`);
          continue;
        }
        sayOnce(e.taskId, `refused:${answer.refusal}`, `not started: ${labelOf(e)}, ${answer.refusal}. ${oneLine(answer.reason)}`);
        continue;
      }
      keep.starts[e.taskId] = (keep.starts[e.taskId] ?? 0) + 1;
      mine.set(answer.name, e.taskId);
      // A worker for a ticket left executing is remembered with the claim it was started to take over. A claim with no time is not: nothing could show it unchanged.
      const before = decision.startAgain.includes(e) ? inFlight.find((f) => f.ticket.id === e.taskId) : undefined;
      if (before?.ticket.claimedAt && before.lease.ageMinutes !== undefined) {
        restarts.set(e.taskId, { launch: answer.name, holder: text(before.ticket.claimedBy), claimedAt: before.ticket.claimedAt, ageMinutes: before.lease.ageMinutes });
      }
      started.workers += 1;
      started.tickets.add(e.taskId);
      said.delete(e.taskId);
      // Where agentLaunch started it, when that is not plain (launch/board-folder.ts): the board's own repo, or a warning.
      if (answer.folder) sayOnce(FOLDER_KEY, `folder:${answer.folder}`, `folder: workers start in ${answer.folder}, the board's repo (its .mcp.json names ${code}).`);
      else if (answer.warning) sayOnce(FOLDER_KEY, `warning:${answer.warning}`, `warning: ${oneLine(answer.warning)}`);
      say(`started ${answer.name} (${answer.harness}${answer.model ? ` ${answer.model}` : ""}) for ${labelOf(e)}: ${e.reason} Log: ${answer.log}`);
    }
    return decision.stop;
  };

  const exitOf = (reason: KeepStopReason, failed: boolean): number => {
    if (reason === "signal") return signal === "SIGINT" ? KEEP_EXIT.sigint : KEEP_EXIT.sigterm;
    if (reason === "once" && failed) return KEEP_EXIT.error;
    return keep.gaveUp.length ? KEEP_EXIT.gaveUp : KEEP_EXIT.ok;
  };

  /**
   * The tickets this run started that the board has as done, by the branch each
   * one's result says it landed on (one key per branch, and per repo when the
   * landing names one). `unrecorded`: done with no landing line. `unread`: how
   * many could not be read. Never throws.
   */
  const landings = async () => {
    const byBranch = new Map<string, string[]>();
    const unrecorded: string[] = [];
    let unread = 0;
    const read = await Promise.all(
      [...started.tickets].map(async (id) => {
        try {
          return { id, ticket: await board.task(id) };
        } catch {
          return { id, ticket: undefined, failed: true };
        }
      })
    );
    for (const { id, ticket, failed } of read) {
      if (failed) unread += 1;
      if (ticket?.state !== "done") continue;
      const label = ticket.ticketId || `task ${id}`;
      const where = [...new Set(landedFrom(ticket.result).map((l) => `${l.branch}${l.repo ? ` in ${l.repo}` : ""}`))];
      if (!where.length) unrecorded.push(label);
      for (const w of where) byBranch.set(w, [...(byBranch.get(w) ?? []), label]);
    }
    const landed = read.filter((r) => r.ticket?.state === "done").length - unrecorded.length;
    return { byBranch, unrecorded, unread, landed };
  };

  try {
    let failed = false;
    for (;;) {
      const at = now();
      let stop: KeepStop | undefined;
      if (!signal) {
        try {
          if (failed) await reconnect();
          stop = await tick(at);
          failed = false;
        } catch (err) {
          failed = true;
          say(`tick failed: ${oneLine(message(err))}`);
          // The time limit needs no board to be reached.
          if (until !== undefined && at >= until) stop = "time_up";
        }
        keep.lastTickAt = iso(at);
      }

      const reason: KeepStopReason | undefined = stop ?? (signal ? "signal" : opts.once ? "once" : undefined);
      if (reason) keep.stopped = { at: iso(now()), reason };
      try {
        const wrote = writeKeep(code, keep, env, alive);
        if (!wrote.written) {
          // Two keepers started at the same moment and the other's file is the one that stayed. This one stops and leaves it.
          delete keep.stopped;
          say(`stopping: board ${code} has another live keeper (${holderText(wrote.holder)}), and its keep.json is left as it is.`);
          return { exit: KEEP_EXIT.kept, keep, holder: wrote.holder };
        }
      } catch (err) {
        say(`keep.json could not be written: ${oneLine(message(err))}`);
      }
      if (reason) {
        // What landed, and on which branch (TDM-135). Read only when the last tick could read the board.
        const land = failed ? undefined : await landings();
        const gave = keep.gaveUp.length;
        const counts = [
          `${plural(started.workers, "worker")} started on ${plural(started.tickets.size, "ticket")}`,
          land ? `${plural(land.landed, "ticket")} landed` : "tickets landed not known (the board could not be read)",
          ...(land?.unrecorded.length ? [`${plural(land.unrecorded.length, "ticket")} done with no landing recorded`] : []),
          ...(land?.unread ? [`${plural(land.unread, "ticket")} not read`] : []),
          `${plural(gave, "ticket")} given up${gave ? ` (${gave === 1 ? "needs" : "need"} the owner)` : ""}`,
        ];
        say(`stopped: ${reason}${reason === "signal" ? ` (${signal})` : ""}. ${counts.join(", ")}. Workers that are running are left running.`);
        for (const [branch, refs] of land?.byBranch ?? []) say(`landed on ${branch}: ${refs.join(", ")}`);
        if (land?.unrecorded.length) say(`done with no landing recorded: ${land.unrecorded.join(", ")}`);
        return { exit: exitOf(reason, failed), keep };
      }

      await sleep(until === undefined ? intervalMs : Math.min(intervalMs, Math.max(0, until - now())), wake.signal);
    }
  } finally {
    unsubscribe();
  }
}

// ── The command ──────────────────────────────────────────────────────────────

export function keepHelp(): string {
  return (
    `Usage: tdmcli keep [--code CODE] [--epic EPIC] [--for DURATION] [--max-starts N] [--interval DURATION] [--once] [--continue]\n` +
    `\n` +
    `Keeps a board's run going with no agent session alive. On every tick it\n` +
    `starts a worker for each ready ticket while there is room, and starts one\n` +
    `again for a ticket whose launched worker exited and whose claim is a minute\n` +
    `past the lease. It stops when nothing is ready and nothing is in flight, at\n` +
    `its time limit, or on Ctrl-C. It claims and completes nothing: workers do\n` +
    `their own.\n` +
    `A ticket the server failed because its agent stopped reporting (its error\n` +
    `ends "stopped by Tandem") is started again too, when its launched worker\n` +
    `exited: the keeper sends it back to the queue and starts a worker, inside\n` +
    `the same --max-starts count. A ticket failed for any other reason is left\n` +
    `failed.\n` +
    `A worker that ends with its ticket not done gets an "ended:" line with its\n` +
    `exit code and the last line of its log. Two workers in a row on one ticket\n` +
    `that each end within 10 seconds of starting get the ticket given up on: an\n` +
    `agent CLI that is not signed in ends that fast. The last lines count the\n` +
    `tickets landed and given up, and name the branch the landed ones are on.\n` +
    `One keeper per board. Its state is launches/<CODE>/keep.json in the Tandem\n` +
    `data dir.\n` +
    `\n` +
    `  --code CODE          The board. Default: the one board used from this folder.\n` +
    `  --epic EPIC          Only that epic's tickets, by id or title. Default: every epic.\n` +
    `  --for DURATION       Stop after this long: 8h, 90m, 1h30m. Default: no limit.\n` +
    `  --max-starts N       Workers started per ticket at most, the first included.\n` +
    `                       After that the ticket needs its owner. Default: ${DEFAULT_MAX_STARTS}.\n` +
    `  --interval DURATION  The time between two ticks: 30s, 2m. Default: ${durationText(DEFAULT_KEEP_INTERVAL_MS)}.\n` +
    `  --once               One tick, then exit.\n` +
    `  --continue           Count on from the last run's starts and given-up tickets,\n` +
    `                       when it kept the same tickets and ended less than a day ago.\n` +
    `                       Default: the counts start at zero.\n` +
    `  --help, -h           Show this help.\n` +
    `\n` +
    `A worker runs in the harness its ticket's "Agent:" line names, else in the\n` +
    `repo's agent setting (tdmcli repos), else claude, and at most maxProcesses\n` +
    `(harnesses.json) run at once, as for agent_launch.\n` +
    `It starts in the board's repo, the folder whose .mcp.json names the board:\n` +
    `this one, else the one other folder the board is used from. With none or\n` +
    `several, this one, and a warning line.\n` +
    `\n` +
    `Exit codes: 0 drained, time limit reached, or --once made its tick; 1 the\n` +
    `board already has a live keeper; 2 no such epic; 3 the board could not be\n` +
    `connected or launching is off here; 4 as 0, with a ticket given up on;\n` +
    `64 usage; 130 SIGINT; 143 SIGTERM.\n`
  );
}

export type KeepCliDeps = KeepDeps & {
  /** The folder the command runs in: its board is the default, and workers start in its repo unless another folder is the board's (launch/board-folder.ts). */
  cwd?: string;
  /** Where a problem with the command itself is written. Default: stderr. */
  err?: (text: string) => void;
  /** The keeper's Gateway, not yet connected. */
  gateway?: (env: Env) => Gateway;
};

/**
 * The Gateway a keeper reads and launches through: API_URL, else the local
 * server on the port `up` recorded (up.ts resolveApiUrl), which is what a
 * worker it starts finds too (harness.ts `PASSED_ENV` carries the data dir).
 * It starts no server: a server that is down is a failed tick. Its request log
 * goes nowhere, so the keeper's output is its own lines only.
 */
function keepGateway(env: Env): Gateway {
  const apiUrl = resolveApiUrl(env);
  const timeout = Number(env.REQUEST_TIMEOUT_MS);
  return new Gateway({
    apiUrl,
    webUrl: (env.PUBLIC_URL?.trim() || apiUrl).replace(/\/$/, ""),
    userToken: env.TANDEM_TOKEN?.trim() || undefined,
    ...(Number.isFinite(timeout) && timeout > 0 ? { requestTimeoutMs: timeout } : {}),
    log: () => {},
  });
}

export async function runKeepCli(argv: string[], deps: KeepCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((text: string) => void process.stderr.write(text));
  const now = deps.now ?? Date.now;

  let args: KeepArgs;
  try {
    args = parseKeepArgs(argv);
  } catch (e) {
    if (!(e instanceof KeepUsageError)) throw e;
    err(`tandem keep: ${e.message}\n${keepHelp()}`);
    return KEEP_EXIT.usage;
  }
  if (args.help) {
    out(keepHelp().trimEnd());
    return KEEP_EXIT.ok;
  }

  // A keeper that can start nothing would hold the board's one keeper place and do nothing. Both answers are the launch rules' own.
  if (!launchEnabled(env)) {
    err("tandem keep: launching is off here (TANDEM_LAUNCH), so a keeper could start no worker.\n");
    return KEEP_EXIT.error;
  }
  const deep = canStart([], { kind: "task", taskId: "" }, { maxProcesses: 1, depth: launchDepth(env) });
  if (!deep.ok) {
    err(`tandem keep: ${deep.reason} A keeper started here could start no worker.\n`);
    return KEEP_EXIT.error;
  }

  let code = args.code;
  if (!code) {
    const boards = boardsForFolder(cwd, env);
    if (boards.length > 1) {
      // A keeper starts agents, so it does not pick one of several boards by itself.
      err(`tandem keep: ${boards.length} boards are used from this folder. Pass --code CODE for one of them:\n${boards.map((b) => `  ${b.code.toUpperCase()}  ${oneLine(b.name)}`).join("\n")}\n`);
      return KEEP_EXIT.usage;
    }
    code = boards[0]?.code.toUpperCase();
  }
  if (!code) {
    err("tandem keep: no board. Pass --code CODE, or run it in a folder a board is used from.\n");
    return KEEP_EXIT.usage;
  }

  // Asked before anything is sent to the server, so a refused keeper leaves no agent on the board. `runKeep` asks again when it writes.
  const pid = deps.pid ?? process.pid;
  const holder = readKeep(code, env);
  if (holder && holder.pid !== pid && keeperAlive(holder, deps.pidAlive)) {
    err(`tandem keep: board ${code} already has a live keeper (${holderText(holder)}). One keeper per board: stop that one first, or leave it to its run.\n`);
    return KEEP_EXIT.kept;
  }

  const gateway = (deps.gateway ?? keepGateway)(env);
  let epic: KeepOptions["epic"];
  try {
    // The connect an agent makes, routed as the server routes it: with a role, it also registers. The handle it answers with is not kept anywhere.
    const connected = (await handleTool(gateway, "canvas_connect", { code, role: "planner", name: `keeper-${randomUUID().slice(0, 4)}` })) as {
      agentId?: string;
      agent?: { problem?: string };
    };
    if (!connected.agentId) {
      err(`tandem keep: connected to board ${code}, but the keeper could not register as a planner, so no worker could register under it. ${oneLine(connected.agent?.problem ?? "")}\n`);
      return KEEP_EXIT.error;
    }
    if (args.epic) {
      // The epic named the way agent_launch's `epic` names one.
      const found = await (deps.board ?? keepReads(gateway)).launch.findEpic(args.epic);
      if (!found.epic) {
        const listed = (found.several.length > 1 ? found.several : found.all).map((e) => `  ${e.id}  ${oneLine(e.title)}`).join("\n");
        err(
          found.several.length > 1
            ? `tandem keep: "${args.epic}" names ${found.several.length} epics on board ${code}:\n${listed}\n`
            : `tandem keep: no epic on board ${code} is named "${args.epic}".${listed ? ` The epics here:\n${listed}` : ""}\n`
        );
        return KEEP_EXIT.noEpic;
      }
      epic = { id: found.epic.id, ...(found.epic.title ? { title: found.epic.title } : {}) };
    }
  } catch (e) {
    err(`tandem keep: board ${code} could not be connected: ${oneLine(message(e))}\n`);
    return KEEP_EXIT.error;
  }

  const result = await runKeep(
    gateway,
    {
      ...(epic ? { epic } : {}),
      intervalMs: args.intervalMs,
      maxStarts: args.maxStarts,
      ...(args.forMs === undefined ? {} : { until: now() + args.forMs }),
      once: args.once,
      continue: args.continue,
    },
    deps
  );
  return result.exit;
}
