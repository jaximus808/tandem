/**
 * Where a launched process stands on its board: which registered agent it is,
 * whether its ticket was left open, and whether it has gone quiet.
 *
 * The rule is here once. The pane's Fleet (pane/fleet.ts `launchViews`) and
 * board_status (`launchedForBoard`, below) both call `launchStandings`, each
 * with the board as it holds it (`LaunchBoard`), so the two never say different
 * things about the same row of state.json.
 *
 * What it reads is the rows of launch/spawn.ts (`readLaunches`) and the board.
 * It changes nothing: a process that ended and left its ticket open is
 * reported, and nobody completes or fails the ticket for it. A ticket left
 * `executing` stays `executing`, as for any agent that went away: the server
 * has no sweeper, and nothing returns the ticket to the queue. After about 15
 * minutes with no heartbeat (the server's CLAIM_TTL_MINUTES) another agent's
 * task_claim takes the claim over, and agent_launch on the ticket then works
 * (launch/tool.ts). Before that it answers `not_ready`. The owner can release
 * the ticket sooner on the board.
 *
 * `stalled` is not a status in state.json. It is worked out on each read: a
 * running process for a ticket whose claim has outlived its lease with no
 * heartbeat. The caller says which claims those are (board_status
 * `staleClaim`, the pane's `stalled` on a ticket row, which is the same flag),
 * so there is one number for it, the facade's lease. A claim that went quiet
 * before the process started was never the process's own: a worker launched
 * to take such a claim over (launch/tool.ts) is `running` while it has yet to
 * claim, not `stalled`.
 *
 * Statechart of a launched process, with `stalled`:
 *   starting -> running   the spawn succeeded
 *   starting -> exited    the spawn failed, or the start was never finished
 *   running  -> stalled   its ticket's claim has had no heartbeat for the lease,
 *                         and that claim is not older than the process
 *   stalled  -> running   a heartbeat, or the claim is no longer its own
 *   running  -> stopping  the owner stopped it        (also from stalled)
 *   running  -> exited    the process ended           (also from stalled, stopping)
 *
 * board_status's block (`launchedForBoard`) and the `launched` of a queue row
 * (`liveTicketLaunches`): a board with no state.json costs
 * one `stat`, reads nothing, asks the API nothing more and gets no key. The
 * block never carries a session handle, an environment, a command line, a pid
 * or a working folder. The log's path is given, and the log is not read. A
 * row carries `usage` (usage.ts) once its process tree has been sampled: the
 * live file while it runs, its usage.jsonl line once it ended.
 */
import fs from "node:fs";

import { launchLogPath, launchStatePath, launchesDir, readLaunches, type Launch } from "./spawn.js";
import { liveUsagePath, readLiveUsage, readUsage } from "./usage.js";

type Env = Record<string, string | undefined>;

/** An ended process that left its ticket open, or never started, is shown this long. */
export const LAUNCH_PROBLEM_SHOWN_MS = 24 * 3_600_000;
/** Any other ended process is shown this long: the Fleet's active window (pane/fleet.ts `FLEET_ACTIVE_MS`, the same number). */
export const LAUNCH_SHOWN_MS = 30 * 60_000;
/** An agent's registration this far outside a process's life is not that process's. */
const LAUNCH_SLACK_MS = 5_000;
/** A ticket still in one of these states was left open by a process that ended. */
const LEFT_OPEN = new Set(["approved", "executing"]);

/** Text from a file or the server, safe for one line. */
const oneLine = (s: string | undefined): string => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

// ── Who an actor is ──────────────────────────────────────────────────────────

const NOT_AN_AGENT = new Set(["", "human", "agent", "owner", "anonymous", "unknown"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An actor as the board names one, as an agent's name: by roster name, by id, `agent:<name>`. undefined for a human, a policy, or an id nobody is named by. */
export function agentNamer(agents: readonly { name: string; id?: string }[]): (actor: string | undefined) => string | undefined {
  const names = new Set(agents.map((a) => a.name));
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id as string, a.name]));
  return (actor) => {
    const s = (actor ?? "").trim();
    const bare = s.startsWith("agent:") ? s.slice(6).trim() : s;
    if (names.has(bare)) return bare;
    if (byId.has(s)) return byId.get(s);
    if (NOT_AN_AGENT.has(bare.toLowerCase()) || /^(policy|human|owner|user):/i.test(bare) || UUID.test(bare)) return undefined;
    return bare;
  };
}

// ── The board, as far as a launched process is read against it ───────────────

/** One agent of the roster (GET /api/canvas/agents). */
export type LaunchBoardAgent = {
  name: string;
  id?: string;
  role?: string;
  /** The agent it registered under. */
  parentId?: string;
  /** When it registered (ms). */
  registeredAt?: number;
};

/** One ticket of the board. */
export type LaunchBoardTicket = {
  id: string;
  ticketId?: string;
  /** The server's state word: proposed, approved, executing, done, rejected, failed. */
  state: string;
  epicId?: string;
  /** Executing, and its claim outlived its lease with no heartbeat (board_status `staleClaim`). */
  stalled?: boolean;
  /** Executing: whole minutes since its claim was taken or last had a heartbeat (board_status `claimAgeMinutes`, the pane's `minutesHeld`). */
  minutesHeld?: number;
};

/** The board a caller holds. Agents are named as `agentNamer` names them. */
export type LaunchBoard = {
  agents: readonly LaunchBoardAgent[];
  tickets: readonly LaunchBoardTicket[];
  /** This agent holds the ticket's claim now. */
  holds(agent: string, taskId: string): boolean;
  /** This agent claimed the ticket, reported on it, completed it or released it, at any time. */
  worked(agent: string, taskId: string): boolean;
};

/**
 * Why somebody should look at a process that is not alive:
 *   not_started      it has no process: the spawn failed or the start was lost (`text` is the reason)
 *   never_claimed    it ended and its ticket is still approved, with no sign it worked it
 *   not_completed    it ended and left its own work open: its claim, or a ticket it worked that is back in the queue
 *   still_executing  it ended, its ticket is executing, and no agent is known to be this process
 *   epic_open        a child orchestrator ended with tickets of its epic still open
 */
export type LaunchProblemKind = "not_started" | "never_claimed" | "not_completed" | "still_executing" | "epic_open";
export type LaunchProblem = { kind: LaunchProblemKind; text: string };

/** One launched process against the board. */
export type LaunchStanding = {
  launch: Launch;
  /** The registered agent it is, by name. Absent: no agent is provably it. */
  agent?: string;
  /** Its ticket, when it is for one and the board has it. */
  ticket?: LaunchBoardTicket;
  /** For a child orchestrator: how many tickets of its epic are approved or executing. */
  open?: number;
  problem?: LaunchProblem;
  /** Running, and its ticket's claim has outlived its lease with no heartbeat. */
  stalled?: true;
};

const sameTarget = (a: Launch, b: Launch) => (a.for.kind === "task" ? b.for.kind === "task" && a.for.taskId === b.for.taskId : b.for.kind === "epic" && a.for.epicId === b.for.epicId);

/**
 * The agent each launched process registered as. A process with no entry has
 * no agent that is provably it. Never a guess.
 *
 * A worker (launched for a ticket): the one agent registered under the row's
 * parent, during the process's life, that holds or worked the row's ticket.
 * A child orchestrator (launched for an epic): the one planner registered
 * under the row's parent during the process's life; with several, the one
 * whose own agents hold or worked a ticket of that epic. A roster without ids
 * or registration times (an older server) matches nothing. One agent, one
 * process: an agent two rows could both be is neither's.
 */
function launchAgents(launches: readonly Launch[], board: LaunchBoard): Map<Launch, LaunchBoardAgent> {
  const agents = board.agents.filter((a) => a.id && a.registeredAt !== undefined);
  const out = new Map<Launch, LaunchBoardAgent>();
  if (!agents.length) return out;
  const inLife = (l: Launch, at: number) => {
    const from = Date.parse(l.startedAt);
    const to = l.alive ? Infinity : Date.parse(l.endedAt ?? "");
    return at >= from - LAUNCH_SLACK_MS && !(at > to + LAUNCH_SLACK_MS);
  };
  const under = (l: Launch) => agents.filter((a) => (a.parentId ?? null) === l.parentAgentId && inLife(l, a.registeredAt as number));
  const touched = (a: LaunchBoardAgent, taskId: string) => board.holds(a.name, taskId) || board.worked(a.name, taskId);
  const candidates = new Map<Launch, LaunchBoardAgent[]>();
  for (const l of launches) {
    const target = l.for;
    let found: LaunchBoardAgent[];
    if (target.kind === "task") found = under(l).filter((a) => touched(a, target.taskId));
    else {
      found = under(l).filter((a) => a.role === "planner");
      if (found.length > 1) {
        const inEpic = board.tickets.filter((t) => t.epicId === target.epicId).map((t) => t.id);
        const works = (p: LaunchBoardAgent) => board.agents.some((a) => a.parentId === p.id && inEpic.some((id) => touched(a, id)));
        found = found.filter(works);
      }
    }
    candidates.set(l, found);
  }
  const wanted = new Map<string, number>();
  for (const found of candidates.values()) if (found.length === 1) wanted.set(found[0].name, (wanted.get(found[0].name) ?? 0) + 1);
  for (const [l, found] of candidates) if (found.length === 1 && wanted.get(found[0].name) === 1) out.set(l, found[0]);
  return out;
}

/**
 * The launched processes worth showing at `at` (ms), in the order given
 * (`readLaunches` gives newest first): every live one, one that ended with a
 * `problem` for LAUNCH_PROBLEM_SHOWN_MS after it ended, any other for
 * LAUNCH_SHOWN_MS. Pass every row, shown or not: a newer process for the same
 * ticket or epic answers for what an older one left open.
 */
export function launchStandings(launches: readonly Launch[], board: LaunchBoard, at: number): LaunchStanding[] {
  if (!launches.length) return [];
  const matched = launchAgents(launches, board);
  const out: LaunchStanding[] = [];
  for (const l of launches) {
    const agent = matched.get(l)?.name;
    const target = l.for;
    const ticket = target.kind === "task" ? board.tickets.find((t) => t.id === target.taskId) : undefined;
    const open = target.kind === "epic" ? board.tickets.filter((t) => t.epicId === target.epicId && LEFT_OPEN.has(t.state)).length : undefined;
    const newer = launches.some((o) => o !== l && o.startedAt > l.startedAt && sameTarget(l, o));
    let problem: LaunchProblem | undefined;
    if (!l.alive && l.pid === null && l.error) problem = { kind: "not_started", text: oneLine(l.error) };
    else if (!l.alive && !newer && target.kind === "task" && ticket && LEFT_OPEN.has(ticket.state)) {
      if (ticket.state === "approved") {
        problem = agent && board.worked(agent, target.taskId) ? { kind: "not_completed", text: "exited without completing" } : { kind: "never_claimed", text: "exited without claiming" };
      } else if (agent) {
        // Executing: this process's own claim, left behind. Somebody else's claim is not its to answer for.
        if (board.holds(agent, target.taskId)) problem = { kind: "not_completed", text: "exited without completing" };
      } else problem = { kind: "still_executing", text: "ticket still executing" }; // no agent known to be it: only what the board says
    } else if (!l.alive && !newer && open) problem = { kind: "epic_open", text: `exited with ${open} ticket${open === 1 ? "" : "s"} open` };
    if (!l.alive) {
      const ended = Date.parse(l.endedAt ?? l.startedAt);
      if (!(at - ended <= (problem ? LAUNCH_PROBLEM_SHOWN_MS : LAUNCH_SHOWN_MS))) continue;
    }
    // Stalled: the claim on its ticket went quiet while the process is still there. A claim another agent is known to hold is not its own,
    // and neither is one last stamped before the process started (a minute of slack: the age is in whole minutes): that is the quiet claim
    // a relaunched worker was started to take over, and has yet to.
    const older = ticket?.minutesHeld !== undefined && at - (ticket.minutesHeld - 1) * 60_000 < Date.parse(l.startedAt);
    const stalled =
      l.alive && l.status === "running" && target.kind === "task" && ticket?.state === "executing" && ticket.stalled === true && !older && (!agent || board.holds(agent, target.taskId));
    out.push({
      launch: l,
      ...(agent ? { agent } : {}),
      ...(ticket ? { ticket } : {}),
      ...(open !== undefined ? { open } : {}),
      ...(problem ? { problem } : {}),
      ...(stalled ? { stalled: true as const } : {}),
    });
  }
  return out;
}

// ── board_status: the `launched` block ───────────────────────────────────────

/** A task as board_status's own read lists it (`GET /api/canvas/actions?type=task&assignee=agent`). */
export type LaunchBoardTask = {
  id: string;
  ticketId?: string;
  state: string;
  claimedBy?: string;
  /** When its claim was taken or last had a heartbeat. */
  claimedAt?: string;
  payload?: { epicId?: string; progress?: unknown; claim?: unknown };
};

/** The reads of launch/spawn.ts's files. Injected, so a test can count them. */
export type BoardLaunchIo = {
  /** Whether the board has a state.json: one `stat`, and nothing is read. */
  exists(code: string): boolean;
  /** The board's launched processes (`readLaunches`). */
  read(code: string): Launch[];
  /** One launch's log file (`launchLogPath`). */
  logPath(code: string, name: string): string | undefined;
  /**
   * What these launches used (usage.ts), by name: the live file of one that
   * runs, the line of usage.jsonl of one that ended. A launch with neither has
   * no entry. Left out: no usage is shown.
   */
  usage?(code: string, launches: readonly Launch[]): Map<string, LaunchUsage>;
};

/** What one launched process used: its whole process tree, sampled every 5 s (usage.ts). */
export type LaunchUsage = {
  /** The highest resident memory of the tree at one sample, in MB. */
  peakRssMb: number;
  /** Resident memory at the last sample, in MB. Only while it runs. */
  rssMb?: number;
  /** CPU time of every process seen in the tree, in seconds. */
  cpuSec: number;
  /** Seconds it has run, or ran. */
  wallSec: number;
};

/** The usage of `launches` from the files in the data dir `env` names. usage.jsonl is read only when one of them has ended. */
export function launchUsage(code: string, launches: readonly Launch[], env: Env = process.env): Map<string, LaunchUsage> {
  const out = new Map<string, LaunchUsage>();
  const dir = launchesDir(code, env);
  if (!dir) return out;
  const board = code.trim().toUpperCase();
  for (const l of launches) {
    if (!l.alive || l.pid === null) continue;
    const live = readLiveUsage(liveUsagePath(dir, l.name));
    if (live && live.pid === l.pid) out.set(l.name, { peakRssMb: live.peakRssMb, rssMb: live.rssMb, cpuSec: live.cpuSec, wallSec: live.wallSec });
  }
  const ended = new Set(launches.filter((l) => !l.alive && l.pid !== null).map((l) => l.name));
  if (ended.size) {
    for (const line of readUsage(env)) {
      if (line.launch && ended.has(line.launch) && (line.board ?? "").toUpperCase() === board) {
        out.set(line.launch, { peakRssMb: line.peakRssMb, cpuSec: line.cpuSec, wallSec: line.wallSec });
      }
    }
  }
  return out;
}

/** The real thing: the data dir `env` names. */
export function boardLaunchIo(env: Env = process.env): BoardLaunchIo {
  return {
    exists: (code) => {
      const file = launchStatePath(code, env);
      if (!file) return false;
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
    read: (code) => readLaunches(code, env),
    logPath: (code, name) => launchLogPath(code, name, env),
    usage: (code, launches) => launchUsage(code, launches, env),
  };
}

/**
 * Per task id, the name of the live launched process that is for that ticket:
 * the `launched` a queue_next or queue_wait row carries, so an orchestrator
 * does not dispatch a ticket a launched worker is about to claim. undefined
 * when there is none: the board has no state.json (one `stat`, nothing read)
 * or no live process is for a ticket. Never throws.
 */
export function liveTicketLaunches(code: string, io: BoardLaunchIo = boardLaunchIo()): Map<string, string> | undefined {
  try {
    if (!code || !io.exists(code)) return undefined;
    const out = new Map<string, string>();
    // Newest first, and one live process per ticket is the rule: the first row found is the one.
    for (const l of io.read(code)) if (l.alive && l.for.kind === "task" && !out.has(l.for.taskId)) out.set(l.for.taskId, l.name);
    return out.size ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One launched process in board_status.
 *
 * `state`: `starting`, `running`, `stopping` and `exited` are the row's status
 * in state.json. `stalled` is a running process for a ticket whose claim has
 * had no heartbeat for the lease.
 */
export type LaunchedRow = {
  /** The launch's name on this board, also its log file's name. */
  name: string;
  /** What it was launched for: `TDM-12`, or `epic: <title>`. */
  for: string;
  harness: string;
  model?: string;
  /** The registered agent it is, when one is provably it: the name on its claims. */
  agent?: string;
  state: "starting" | "running" | "stalled" | "stopping" | "exited";
  /** How it ended: its exit code, or the signal's name. Absent while it is alive and when nobody saw it end. */
  exit?: number | string;
  /** Whole minutes it has been running, or ran. */
  minutes?: number;
  /** Whole minutes since it ended. */
  endedMinutesAgo?: number;
  /** What its process tree used: peak and current memory, CPU and wall seconds. Absent before the first sample. */
  usage?: LaunchUsage;
  /** For a worker: its ticket's state now. */
  ticket?: string;
  /** For a child orchestrator: how many tickets of its epic are approved or executing. */
  openTickets?: number;
  /** Somebody should look: `note` says why and `log` is the file to read. */
  needsAttention?: true;
  note?: string;
  log?: string;
};

export type LaunchedBlock = { launched: LaunchedRow[]; _launched?: string };

export type LaunchedInput = {
  /** The board's code. */
  code: string;
  /** The agent tasks board_status already read. */
  tasks: readonly LaunchBoardTask[];
  /** The executing tasks board_status marks `staleClaim`, by id. */
  staleIds: ReadonlySet<string>;
  /** The lease those claims outlived, in minutes: the facade's one number for it. */
  leaseMinutes: number;
  /** An epic's title, for a row whose launch did not record one. */
  epicTitle(epicId: string): string | undefined;
  /** The roster (GET /api/canvas/agents), read only when there is a row to show. null: not available. */
  roster(): Promise<unknown>;
  /** Whether this gateway can launch (`launchEnabled`). The block is the same either way; only `_launched` names agent_launch. */
  launchOn: boolean;
  env?: Env;
  io?: BoardLaunchIo;
  now?: number;
};

const NOTE_CHARS = 200;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** The roster answer as agents: what matching reads, and no more. */
function rosterAgents(answer: unknown): LaunchBoardAgent[] {
  const list = obj(answer).agents;
  if (!Array.isArray(list)) return [];
  const out: LaunchBoardAgent[] = [];
  for (const raw of list) {
    const a = obj(raw);
    const name = str(a.name);
    if (!name) continue;
    const at = Date.parse(str(a.registeredAt) ?? "");
    out.push({
      name,
      ...(str(a.id) ? { id: str(a.id) } : {}),
      ...(str(a.role) ? { role: str(a.role) } : {}),
      ...(str(a.parentAgentId) ? { parentId: str(a.parentAgentId) } : {}),
      ...(Number.isFinite(at) ? { registeredAt: at } : {}),
    });
  }
  return out;
}

/** The board as board_status holds it: its task rows and the roster. */
function boardOfTasks(tasks: readonly LaunchBoardTask[], agents: LaunchBoardAgent[], staleIds: ReadonlySet<string>, now: number): LaunchBoard {
  const who = agentNamer(agents);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const holderOf = (t: LaunchBoardTask) => str(t.claimedBy) ?? str(obj(t.payload?.claim).holder);
  return {
    agents,
    tickets: tasks.map((t) => {
      const held = t.state === "executing" ? minutesBetween(Date.parse(t.claimedAt ?? ""), now) : undefined;
      return {
        id: t.id,
        ...(t.ticketId ? { ticketId: t.ticketId } : {}),
        state: t.state,
        ...(t.payload?.epicId ? { epicId: t.payload.epicId } : {}),
        ...(t.state === "executing" && staleIds.has(t.id) ? { stalled: true } : {}),
        ...(held !== undefined ? { minutesHeld: held } : {}),
      };
    }),
    holds: (agent, taskId) => {
      const t = byId.get(taskId);
      return !!t && t.state === "executing" && who(t.claimedBy) === agent;
    },
    // The same facts the pane's Fleet reads off a task row: its claim's holder, and who wrote each progress note.
    worked: (agent, taskId) => {
      const t = byId.get(taskId);
      if (!t) return false;
      const holder = holderOf(t);
      if (who(holder) === agent) return true;
      const progress = Array.isArray(t.payload?.progress) ? (t.payload?.progress as unknown[]) : [];
      return progress.some((entry) => who(str(obj(entry).agent) ?? holder) === agent);
    },
  };
}

const minutesBetween = (from: number, to: number): number | undefined => (Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, Math.round((to - from) / 60_000)) : undefined);

const clip = (text: string) => (text.length > NOTE_CHARS ? `${text.slice(0, NOTE_CHARS)}…` : text);

/** Why the orchestrator should look at this row, in one line. undefined: nothing to look at. */
function noteOf(s: LaunchStanding, leaseMinutes: number): string | undefined {
  if (s.stalled) return `no heartbeat on its ticket's claim for over ${leaseMinutes}m`;
  if (!s.problem) return undefined;
  if (s.problem.kind === "not_started") return clip(`not started: ${s.problem.text}`);
  if (s.problem.kind === "not_completed") {
    // Executing: nothing returns the ticket to the queue. What the lease changes is that another claim then takes it over.
    return `${s.problem.text}; ${s.ticket?.state === "executing" ? `its ticket stays executing, and another claim takes it over after about ${leaseMinutes}m with no heartbeat` : "its ticket is back in the queue"}`;
  }
  return s.problem.text;
}

/**
 * board_status's block for the board's launched processes, or undefined when
 * there is none worth showing: the board has no state.json (one `stat`,
 * nothing read, the roster not asked for), or every row ended too long ago.
 * The caller then adds no key, so its answer is what it was before launching
 * existed.
 *
 * Never throws: the block is an addition to a board read that has its answer
 * already.
 */
export async function launchedForBoard(input: LaunchedInput): Promise<LaunchedBlock | undefined> {
  try {
    const io = input.io ?? boardLaunchIo(input.env);
    const { code } = input;
    if (!code || !io.exists(code)) return undefined;
    const now = input.now ?? Date.now();
    const launches = io.read(code);
    // Before the roster is asked for: a file of rows that all ended long ago shows nothing.
    if (!launches.some((l) => l.alive || now - Date.parse(l.endedAt ?? l.startedAt) <= LAUNCH_PROBLEM_SHOWN_MS)) return undefined;
    const agents = rosterAgents(await input.roster().catch(() => null));
    const standings = launchStandings(launches, boardOfTasks(input.tasks, agents, input.staleIds, now), now);
    if (!standings.length) return undefined;
    let used: Map<string, LaunchUsage> | undefined;
    try {
      used = io.usage?.(code, standings.map((s) => s.launch));
    } catch {
      used = undefined;
    }

    const launched = standings.map((s): LaunchedRow => {
      const l = s.launch;
      const target = l.for;
      const title = target.kind === "epic" ? oneLine(target.title) || oneLine(input.epicTitle(target.epicId)) : "";
      const what = target.kind === "task" ? oneLine(target.ticketId) || oneLine(s.ticket?.ticketId) || `task ${target.taskId.slice(0, 8)}` : `epic: ${title || target.epicId.slice(0, 8)}`;
      const started = Date.parse(l.startedAt);
      const ended = l.alive ? NaN : Date.parse(l.endedAt ?? "");
      const ran = l.pid === null && !l.alive ? undefined : minutesBetween(started, l.alive ? now : ended);
      const endedAgo = l.alive ? undefined : minutesBetween(ended, now);
      const exit = l.alive ? undefined : typeof l.exitCode === "number" ? l.exitCode : oneLine(l.signal) || undefined;
      const note = noteOf(s, input.leaseMinutes);
      const log = note ? io.logPath(code, l.name) : undefined;
      return {
        name: l.name,
        for: what,
        harness: oneLine(l.harness) || "agent",
        ...(l.model ? { model: oneLine(l.model) } : {}),
        ...(s.agent ? { agent: s.agent } : {}),
        state: s.stalled ? "stalled" : l.alive ? l.status : "exited",
        ...(exit !== undefined ? { exit } : {}),
        ...(ran !== undefined ? { minutes: ran } : {}),
        ...(endedAgo !== undefined ? { endedMinutesAgo: endedAgo } : {}),
        ...(used?.has(l.name) ? { usage: used.get(l.name) as LaunchUsage } : {}),
        ...(s.ticket ? { ticket: s.ticket.state } : {}),
        ...(s.open !== undefined ? { openTickets: s.open } : {}),
        ...(note ? { needsAttention: true as const, note, ...(log ? { log } : {}) } : {}),
      };
    });

    const attention = launched.filter((r) => r.needsAttention).length;
    if (!attention) return { launched };
    const again = input.launchOn ? "launch its ticket again with agent_launch" : "dispatch its ticket again";
    const quiet = `its claim has had no heartbeat for about ${input.leaseMinutes} minutes`;
    return {
      launched,
      _launched:
        `${attention} launched process(es) need attention (\`needsAttention\`, with a \`note\`): read the row's \`log\` file, tell the human, ` +
        `and ${again} only once the row says \`exited\`. Do NOT complete or fail a ticket on a process's behalf, and do not claim it ` +
        `unless you will do the work yourself. A ticket a dead process left \`executing\` stays \`executing\` (nothing returns it to the queue): ` +
        (input.launchOn
          ? `agent_launch on it answers \`not_ready\` until ${quiet}, then starts a worker whose task_claim takes the claim over, `
          : `another agent's task_claim takes the claim over once ${quiet}, `) +
        `and the owner can release it sooner on the board.`,
    };
  } catch {
    return undefined;
  }
}
