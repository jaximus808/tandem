/**
 * Starting a board's keeper as a process of its own, for agent_launch's `keep`
 * form (launch/tool.ts `agentKeep`). The keeper is the `tdmcli keep`
 * command (run.ts), so what an agent starts and what the owner starts by hand
 * are the same program.
 *
 * `startKeeper` starts it the way spawn.ts `startProcess` starts a worker:
 * from an argv array, never through a shell, detached in its own session and
 * process group with no stdin, so it outlives the gateway that started it.
 * Its stdout and stderr are appended to `launches/<CODE>/keep.log`
 * (status.ts `keepLogPath`, mode 0600).
 *
 * The command line is `<this gateway's own command> keep --code <CODE>
 * [--epic <id>] [--for=<duration>] [--max-starts=<n>] --continue`
 * (`keepArgv`). Nothing of the caller is in it or in the keeper's environment:
 * no session handle and no agent id. The keeper connects and registers by
 * itself (run.ts `runKeepCli`). Its environment is this gateway's own, without
 * `TANDEM_LAUNCH_DEPTH`, `TANDEM_LAUNCH_EPIC`, `TANDEM_PARENT_AGENT_ID`,
 * `TANDEM_LAUNCH_ID` and `TANDEM_LAUNCH_HARNESS`: a keeper runs at depth 0, as
 * the owner's would, so it can start workers, and is no launch of its own.
 *
 * The keeper is not a row of state.json and takes no place under
 * `maxProcesses`. Its record is keep.json (state.ts), which it writes itself.
 * `startKeeper` waits a short time for that file to name the new process, so
 * its caller can tell a keeper that took the board from one that ended at once
 * (the board has a keeper already, the server is down, launching is off).
 *
 * Never throws. Nothing here talks to the API.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readLaunches } from "../launch/spawn.js";
import { trackUsage, type UsageHandle } from "../launch/usage.js";
import { keeperAlive, readKeep, type KeepFile } from "./state.js";
import { keepLogPath } from "./status.js";

type Env = Record<string, string | undefined>;

/** How long `startKeeper` waits for the keeper to write keep.json, when its caller names no other time. */
export const KEEP_START_WAIT_MS = 2000;

/** The time between two looks at keep.json while it waits. */
const POLL_MS = 50;

/** The last lines of keep.log a failed start is answered with, and the most of each line. */
const TAIL_LINES = 5;
const TAIL_LINE_CHARS = 300;
/** The most of keep.log's end that is read for those lines. */
const TAIL_BYTES = 16_384;

/** What the keeper inherits from nobody: it is at depth 0, orchestrates no one epic's gateway and registers under no parent. */
const NOT_INHERITED = ["TANDEM_LAUNCH_DEPTH", "TANDEM_LAUNCH_EPIC", "TANDEM_PARENT_AGENT_ID", "TANDEM_LAUNCH_ID", "TANDEM_LAUNCH_HARNESS"];

/** What a keeper is started for. `for` and `maxStarts` are text the command's own parser (args.ts) has accepted. */
export type KeeperScope = {
  /** The board's code. */
  code: string;
  /** Keep only this epic's tickets. Left out: the whole board. */
  epicId?: string;
  /** `--for`: the run's time limit, as a duration ("8h"). */
  for?: string;
  /** `--max-starts`: workers started per ticket at most. */
  maxStarts?: string;
};

/**
 * The keeper's arguments after the gateway's own command. `--for` and
 * `--max-starts` are written with `=`, so a value is never read as a flag.
 * `--continue` is always there: a keeper an agent starts goes on from the last
 * run's counts (run.ts `carriedFrom`).
 */
export function keepArgv(scope: KeeperScope): string[] {
  return [
    "keep",
    "--code",
    scope.code,
    ...(scope.epicId ? ["--epic", scope.epicId] : []),
    ...(scope.for ? [`--for=${scope.for}`] : []),
    ...(scope.maxStarts ? [`--max-starts=${scope.maxStarts}`] : []),
    "--continue",
  ];
}

/** The HTTP gateway's entry (http.ts, built as dist/http.js): the one entry of this package that has no subcommands. */
const HTTP_ENTRY = /^http\.[cm]?[jt]s$/i;

/**
 * Whether `self` followed by `keepArgv` is a keeper: whether the command this
 * gateway was started with (pane/open.ts `selfCommand`, the node binary and
 * its script) has the `keep` subcommand.
 *
 * It has, unless the script is the HTTP gateway's entry. http.js reads no
 * arguments, so `http.js keep …` would be a second HTTP server and not a
 * keeper. Every other command is the stdio entry or runs it: index.js, the
 * `tdmcli` and `tdm` bins (tdm.ts hands its arguments to index.js), and
 * the bare `tdmcli` that `selfCommand` answers with when the script is not
 * known.
 *
 * This is the only place that reads the script's file name. agent_launch's
 * `keep` form asks it before it reads the board (launch/tool.ts `agentKeep`,
 * the refusal `keep_unavailable`).
 */
export function canRunKeep(self: readonly string[]): boolean {
  const script = self[1] ?? "";
  return !HTTP_ENTRY.test(script.split(/[\\/]/).pop() ?? "");
}

export type KeeperStartInput = {
  /** The board's code: where keep.json and keep.log are. */
  code: string;
  /** `keepArgv` for the same board. */
  argv: string[];
  /** The folder the keeper starts in. Its workers start in that folder's repo. */
  cwd: string;
  /** How this gateway was started: the node binary and its script (pane/open.ts `selfCommand`). */
  self: string[];
  /** This gateway's environment. The keeper gets it, without NOT_INHERITED. */
  env?: Env;
  /** How long to wait for keep.json to name the new process, in ms. Default KEEP_START_WAIT_MS. */
  waitMs?: number;
};

export type KeeperStart =
  | {
      started: true;
      pid: number;
      /** keep.log. */
      log: string;
      /** keep.json as the keeper wrote it. Absent when the process was alive at the end of the wait and had not written it yet. */
      keep?: KeepFile;
    }
  | {
      started: false;
      /**
       * `kept`: the process ended, and the board's keep.json names another live
       * keeper (`holder`). Two were started at the same moment.
       * `failed`: the command could not be started, or the process ended before
       * it wrote keep.json.
       */
      why: "kept" | "failed";
      /** One plain sentence. */
      reason: string;
      holder?: KeepFile;
      /** keep.log, when there is one. */
      log?: string;
      /** What the process wrote to keep.log, its last lines at most. */
      tail: string[];
    };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 1;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The last lines of keep.log written after byte `from`, each on one line and cut to TAIL_LINE_CHARS. Never throws. */
function logTail(log: string, from: number): string[] {
  try {
    const { size } = fs.statSync(log);
    const start = Math.max(from, size - TAIL_BYTES);
    if (size <= start) return [];
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(log, "r");
    try {
      fs.readSync(fd, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(fd);
    }
    return buffer
      .toString("utf8")
      .split("\n")
      .map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim())
      .filter(Boolean)
      .slice(-TAIL_LINES)
      .map((line) => (line.length > TAIL_LINE_CHARS ? `${line.slice(0, TAIL_LINE_CHARS)}…` : line));
  } catch {
    return [];
  }
}

/**
 * Start the keeper and wait until keep.json names it, it ends, or `waitMs`
 * has passed. A process that is alive at the end of the wait and has written
 * nothing yet is answered as started, without `keep`: it may still be
 * connecting.
 */
export async function startKeeper(input: KeeperStartInput): Promise<KeeperStart> {
  const env = input.env ?? process.env;
  const { code } = input;
  const log = keepLogPath(code, env);
  if (!log) return { started: false, why: "failed", reason: `${JSON.stringify(code)} is not a board code.`, tail: [] };
  const [command, ...own] = input.self;
  if (!command) return { started: false, why: "failed", reason: "This gateway's own command is not known, so the keeper cannot be started.", tail: [] };

  const childEnv: Env = { ...env };
  for (const name of NOT_INHERITED) delete childEnv[name];

  const failed = (reason: string, from?: number): KeeperStart => ({ started: false, why: "failed", reason, log, tail: from === undefined ? [] : logTail(log, from) });

  let child: ChildProcess;
  let fd: number | undefined;
  /** Where this start's own lines begin in keep.log: the file is appended to by every keeper of the board. */
  let from = 0;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fd = fs.openSync(log, "a", 0o600);
    fs.writeSync(fd, `[tandem] ${new Date().toISOString()} starting the keeper: ${input.argv.join(" ")} in ${input.cwd}\n`);
    from = fs.fstatSync(fd).size;
    // Detached: its own session and process group, so it outlives this gateway.
    child = spawn(command, [...own, ...input.argv], {
      cwd: input.cwd,
      env: childEnv as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
  } catch (err) {
    return failed(`${command} could not be started: ${message(err)}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd); // the child holds its own copy
  }

  let spawnError: Error | undefined;
  let ended: { exitCode: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once("error", (err) => (spawnError = err));
  child.on("error", () => {}); // a later error event must not end the gateway
  // What the keeper itself uses (launch/usage.ts), without the workers it launches: each is a launch row, sampled by the keeper.
  let usage: UsageHandle | undefined;
  child.once("exit", (exitCode, signal) => {
    ended = { exitCode, signal };
    usage?.end(exitCode, signal);
  });
  child.unref();
  if (isPid(child.pid)) {
    const workers = () => readLaunches(code, env).flatMap((l) => (l.alive && l.pid !== null ? [l.pid] : []));
    usage = trackUsage(child.pid, { kind: "keeper", board: code.trim().toUpperCase(), launch: "keep", harness: "keeper" }, { env, live: path.join(path.dirname(log), "keep.usage.json"), exclude: workers });
  }

  const deadline = Date.now() + (input.waitMs ?? KEEP_START_WAIT_MS);
  for (;;) {
    if (spawnError) {
      const reason = `${command} could not be started: ${message(spawnError)}`;
      try {
        fs.appendFileSync(log, `[tandem] ${reason}\n`, { mode: 0o600 });
      } catch {
        // the answer carries the reason
      }
      return failed(reason);
    }
    // Looked at before `ended`: a keeper that wrote its file and stopped on its first tick did start.
    const keep = readKeep(code, env);
    if (keep && isPid(child.pid) && keep.pid === child.pid) return { started: true, pid: child.pid, log, keep };
    if (ended) break;
    if (Date.now() >= deadline) {
      return isPid(child.pid) ? { started: true, pid: child.pid, log } : failed("The keeper process has no pid.", from);
    }
    await sleep(POLL_MS);
  }

  const holder = readKeep(code, env);
  if (holder && holder.pid !== child.pid && keeperAlive(holder)) {
    return { started: false, why: "kept", reason: `Another keeper took board ${code} first (pid ${holder.pid}).`, holder, log, tail: logTail(log, from) };
  }
  const how = ended.signal ? `signal ${ended.signal}` : `exit code ${ended.exitCode}`;
  return failed(`The keeper process ended (${how}) before it wrote keep.json.`, from);
}
