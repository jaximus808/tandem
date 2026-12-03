/**
 * `tandem-mcp keep`: the keeper of one board. A process with no model in it
 * that starts a worker for every ready ticket while there is room, and starts
 * one again for a ticket a dead worker left executing, until the board has
 * nothing ready and nothing in flight.
 *
 *   tandem-mcp keep                    keep this folder's board
 *   tandem-mcp keep --code ABCD1234    that board
 *   tandem-mcp keep --epic "Refunds"   only that epic's tickets
 *   tandem-mcp keep --for 8h           stop after 8 hours
 *   tandem-mcp keep --max-starts 2     at most 2 workers per ticket
 *   tandem-mcp keep --interval 1m      a tick every minute (default 30s)
 *   tandem-mcp keep --once             one tick, then exit
 *
 * `runKeepCli` reads the flags, finds the board, connects to it as a planner
 * named `keeper-<4 chars>` and calls `runKeep`, which is the loop.
 *
 * One tick: read the ready queue and the executing tickets through the
 * facade's own reads (facade.ts `keepReads`), read the board's launch rows,
 * ask `decide` (decide.ts), record every ticket it gives up on, call
 * `agentLaunch` (launch/tool.ts) for every start it planned, and write
 * keep.json (state.ts). A start is counted when `agentLaunch` answers
 * `launched: true` and at no other time: a refusal starts nothing and counts
 * nothing. No launch rule is here. `decide` plans with spawn.ts `canStart`,
 * and `agentLaunch` checks everything again on the board as it is by then.
 *
 * The keeper dispatches and does nothing else. It never claims, completes,
 * fails or releases a ticket, and its session is in nothing it starts: a
 * worker's prompt is the ticket's handoff, built by `agentLaunch`, and the
 * keeper keeps no handle at all (its binding is in its Gateway's memory).
 *
 * A tick that fails (the server is down, a read throws) is one printed line.
 * The loop goes on, and the next tick connects again first, so a canvas token
 * that expired in a long run is replaced. Only the first connect is fatal.
 *
 * The run stops when `decide` says so (`drained`, `time_up`), on SIGINT or
 * SIGTERM, and after one tick with `--once`. Each of those writes `stopped`
 * to keep.json. Workers that are running are left running: they are detached
 * processes (spawn.ts) and the keeper signals none of them.
 *
 * Exit codes: 0 drained, time_up, or the one tick of `--once` was made;
 * 1 the board already has a live keeper; 2 `--epic` names no epic, or several;
 * 3 the board could not be connected, launching is off here, or the one tick
 * of `--once` failed; 64 usage; 130 SIGINT; 143 SIGTERM.
 */
import { randomUUID } from "node:crypto";

import { keepReads, type KeepReads } from "../facade.js";
import { boardsForFolder } from "../folders.js";
import { Gateway } from "../gateway.js";
import { readHarnesses } from "../launch/harness.js";
import { canStart, launchDepth, launchLogPath, readLaunches } from "../launch/spawn.js";
import { agentLaunch, launchEnabled } from "../launch/tool.js";
import { DEFAULT_API_URL } from "../server.js";
import { handleTool } from "../tools.js";
import { decide, type KeepEntry, type KeepStop } from "./decide.js";
import { keepPath, keeperAlive, pidAlive, readKeep, writeKeep, type KeepFile, type KeepStopReason } from "./state.js";

type Env = Record<string, string | undefined>;

export const KEEP_EXIT = { ok: 0, kept: 1, noEpic: 2, error: 3, usage: 64, sigint: 130, sigterm: 143 } as const;

/** The time between two ticks when `--interval` is not given. */
export const DEFAULT_KEEP_INTERVAL_MS = 30_000;

/** Workers started per ticket at most, the first one included, when `--max-starts` is not given. */
export const DEFAULT_MAX_STARTS = 3;

export type KeepSignal = "SIGINT" | "SIGTERM";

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
  const keep: KeepFile = {
    pid: deps.pid ?? process.pid,
    startedAt: iso(startedAt),
    scope: epicId ? { epicId } : {},
    ...(until === undefined ? {} : { until: iso(until) }),
    starts: {},
    gaveUp: [],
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

  let signal: KeepSignal | undefined;
  const wake = new AbortController();
  const unsubscribe = (deps.onSignal ?? processSignals)((name) => {
    signal ??= name;
    wake.abort();
  });

  /** The last thing printed about a ticket that was not started. The same thing is not printed again on every tick. */
  const said = new Map<string, string>();
  const sayOnce = (taskId: string, what: string, text: string) => {
    if (said.get(taskId) === what) return;
    said.set(taskId, what);
    say(text);
  };
  const labelOf = (e: KeepEntry) => e.ticketId || `task ${e.taskId}`;

  /** One tick. Changes `keep.starts` and `keep.gaveUp`, and returns `decide`'s `stop`. Throws when the board cannot be read. */
  const tick = async (at: number): Promise<KeepStop | undefined> => {
    const [ready, executing] = await Promise.all([board.ready(epicId), board.executing(epicId)]);
    const decision = decide({
      ready,
      inFlight: executing.map((ticket) => ({ ticket, lease: board.launch.claimLease(ticket) })),
      launches: readLaunches(code, env),
      starts: keep.starts,
      gaveUp: keep.gaveUp,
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
    // A stale claim held by an agent nobody launched is the one ticket left alone that the owner has to hear about.
    for (const e of decision.leftAlone) {
      if (e.why === "not_launched") sayOnce(e.taskId, e.why, `left alone: ${e.reason}`);
    }

    // Restarts first, as `decide` gave them room first.
    for (const e of [...decision.startAgain, ...decision.start]) {
      if (signal) break;
      const answer = await launch(gateway, { task: e.taskId }, board.launch, env);
      if (!answer.launched) {
        sayOnce(e.taskId, `refused:${answer.refusal}`, `not started: ${labelOf(e)}, ${answer.refusal}. ${oneLine(answer.reason)}`);
        continue;
      }
      keep.starts[e.taskId] = (keep.starts[e.taskId] ?? 0) + 1;
      said.delete(e.taskId);
      say(`started ${answer.name} (${answer.harness}${answer.model ? ` ${answer.model}` : ""}) for ${labelOf(e)}: ${e.reason} Log: ${answer.log}`);
    }
    return decision.stop;
  };

  const exitOf = (reason: KeepStopReason, failed: boolean): number => {
    if (reason === "signal") return signal === "SIGINT" ? KEEP_EXIT.sigint : KEEP_EXIT.sigterm;
    return reason === "once" && failed ? KEEP_EXIT.error : KEEP_EXIT.ok;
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
        const started = Object.values(keep.starts).reduce((a, b) => a + b, 0);
        const needs = keep.gaveUp.length ? `, ${plural(keep.gaveUp.length, "ticket needs", "tickets need")} the owner` : "";
        say(`stopped: ${reason}${reason === "signal" ? ` (${signal})` : ""}. ${plural(started, "worker")} started on ${plural(Object.keys(keep.starts).length, "ticket")}${needs}. Workers that are running are left running.`);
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
    `Usage: tandem-mcp keep [--code CODE] [--epic EPIC] [--for DURATION] [--max-starts N] [--interval DURATION] [--once]\n` +
    `\n` +
    `Keeps a board's run going with no agent session alive. On every tick it\n` +
    `starts a worker for each ready ticket while there is room, and starts one\n` +
    `again for a ticket whose launched worker exited and whose claim is past the\n` +
    `lease. It stops when nothing is ready and nothing is in flight, at its time\n` +
    `limit, or on Ctrl-C. It claims and completes nothing: workers do their own.\n` +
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
    `  --help, -h           Show this help.\n` +
    `\n` +
    `A worker runs in the harness its ticket's "Agent:" line names, else claude,\n` +
    `and at most maxProcesses (harnesses.json) run at once, as for agent_launch.\n` +
    `\n` +
    `Exit codes: 0 drained, time limit reached, or --once made its tick; 1 the\n` +
    `board already has a live keeper; 2 no such epic; 3 the board could not be\n` +
    `connected or launching is off here; 64 usage; 130 SIGINT; 143 SIGTERM.\n`
  );
}

export class KeepUsageError extends Error {}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * A duration as ms: one or more `<number><unit>` parts (`8h`, `90m`, `1h30m`,
 * `500ms`), or a bare number, which is seconds. undefined when the text is not
 * one, or is not more than zero.
 */
export function parseDuration(text: string): number | undefined {
  const t = text.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) > 0 ? Number(t) * 1000 : undefined;
  if (!/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(t)) return undefined;
  let ms = 0;
  for (const part of t.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) ms += Number(part[1]) * UNIT_MS[part[2]];
  return ms > 0 ? Math.round(ms) : undefined;
}

export type KeepArgs = {
  help: boolean;
  code?: string;
  /** `--epic` as written: an id or a title. */
  epic?: string;
  intervalMs: number;
  /** `--for`, in ms. */
  forMs?: number;
  maxStarts: number;
  once: boolean;
};

/** The flags of `tandem-mcp keep` (argv after the subcommand). Throws KeepUsageError. */
export function parseKeepArgs(argv: string[]): KeepArgs {
  const args: KeepArgs = { help: false, intervalMs: DEFAULT_KEEP_INTERVAL_MS, maxStarts: DEFAULT_MAX_STARTS, once: false };
  const duration = (flag: string, value: string) => {
    const ms = parseDuration(value);
    if (ms === undefined) throw new KeepUsageError(`${flag} takes a duration like 30s, 90m or 8h, not "${value}"`);
    return ms;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const value = () => {
      if (eq > 0) return a.slice(eq + 1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) throw new KeepUsageError(`${flag} needs a value`);
      i += 1;
      return next;
    };
    if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--once") args.once = true;
    else if (flag === "--code") args.code = value().trim().toUpperCase();
    else if (flag === "--epic") args.epic = value().trim();
    else if (flag === "--interval") args.intervalMs = duration(flag, value());
    else if (flag === "--for") args.forMs = duration(flag, value());
    else if (flag === "--max-starts") {
      const text = value();
      const n = Number(text);
      if (!/^\d+$/.test(text.trim()) || n < 1) throw new KeepUsageError(`--max-starts takes a whole number of 1 or more, not "${text}"`);
      args.maxStarts = n;
    } else throw new KeepUsageError(`unknown argument "${a}"`);
  }
  if (args.code === "" || args.epic === "") throw new KeepUsageError(`${args.code === "" ? "--code" : "--epic"} needs a value`);
  if (args.intervalMs < 1000) throw new KeepUsageError("--interval is 1s at the least");
  return args;
}

export type KeepCliDeps = KeepDeps & {
  /** The folder the command runs in: its board is the default, and workers start in its repo. */
  cwd?: string;
  /** Where a problem with the command itself is written. Default: stderr. */
  err?: (text: string) => void;
  /** The keeper's Gateway, not yet connected. */
  gateway?: (env: Env) => Gateway;
};

/**
 * The Gateway a keeper reads and launches through: API_URL, else the local
 * server, which is what a worker it starts is given (harness.ts `PASSED_ENV`).
 * It starts no server: a server that is down is a failed tick. Its request log
 * goes nowhere, so the keeper's output is its own lines only.
 */
function keepGateway(env: Env): Gateway {
  const apiUrl = (env.API_URL?.trim() || DEFAULT_API_URL).replace(/\/$/, "");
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
    },
    deps
  );
  return result.exit;
}
