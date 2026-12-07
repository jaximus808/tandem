/**
 * The keeper's decision for one tick: which tickets get a worker now, which it
 * gives up on, which it leaves alone, and whether the run is over.
 *
 * `decide` is pure. It reads no file, no network, no clock and no environment:
 * everything it knows is in the snapshot its caller hands it, `now` included,
 * and the same snapshot always gives the same answer. It starts nothing. The
 * loop that calls it each tick then calls `agentLaunch` (launch/tool.ts) for
 * every entry of `start` and `startAgain`, and `agentLaunch` checks again on
 * the board as it is by then. So an answer here is a plan, and a start it
 * planned can still be refused.
 *
 * No launch rule is written a second time. Whether a ticket has a live
 * process, whether a child orchestrator dispatches its epic and whether the
 * board has room are spawn.ts `canStart`'s answers. Whether a ticket's
 * `Agent:` line says `human` is agent-line.ts `parseAgentLine`'s. Whether a
 * claim is past the lease is the `ClaimLease` the caller got from
 * `LaunchDeps.claimLease`.
 *
 * The one rule that is the keeper's own is how long it waits past the lease
 * (`waitLeft`). board_status and agent_launch call a claim stale at the lease,
 * counted in whole minutes, rounded, which can be up to 30 seconds before the
 * server lets another agent take it. A worker started in those seconds is
 * refused its task_claim and stops. So the keeper starts a ticket again only
 * when its claim has had no heartbeat for the lease and KEEP_LEASE_WAIT_MINUTES
 * more, as the gateway counts: at least 30 seconds past the lease in real
 * time. And after a start that was not counted, because the claim was not
 * taken over (`KeepInFlight.refusedAtMinutes`, run.ts), it waits until the
 * claim is one more lease older than it was at that start: the server holds
 * a longer lease than this gateway assumes, and a worker started on every tick
 * would be refused on every tick.
 *
 * A second rule of the keeper's own is which failed tickets it starts again
 * (`failedAsQuiet`): only one the server failed because its agent stopped
 * reporting, which is known by the error line the server wrote on it.
 *
 * Every ticket of the snapshot ends in exactly one of the four lists. A ticket
 * listed twice (the reads were made at different moments) is decided once: as
 * in flight when one of them says so, else as failed when one of them says so.
 *
 * A ready ticket, in this order:
 *   human_ticket       assigned to a human, or its `Agent:` line says `human`: never started
 *   held               approved, and somebody already holds it
 *   live_process       a launched process for it is alive and has not claimed yet
 *   epic_orchestrator  a launched orchestrator is alive on its epic and dispatches it
 *   gave_up            the keeper gave up on it on an earlier tick (`snapshot.gaveUp`)
 *   no_starts_left     `maxStarts` starts were counted for it       -> giveUp
 *   quick_ends         its last KEEP_QUICK_ENDS workers each ended within
 *                      KEEP_QUICK_END_MS of their start (`snapshot.quickEnds`) -> giveUp
 *   time_up            `now` is at or past `until`
 *   no_room            the board is at `maxProcesses`, counting this tick's starts
 *   no_room_machine    the machine has no room for its worker (`snapshot.room`, keep/room.ts
 *                      `roomCheck`): free memory less this tick's planned starts less the
 *                      worker's expected size is under `minFreeMb`, or the load per core is
 *                      past `maxLoadPerCore`. The entry carries the numbers (`room`)
 *   ready              none of the above, no worker started before  -> start
 *   ready_again        none of the above, a worker was started for it before and it
 *                      is ready again: that worker exited before claiming, or the
 *                      ticket was released or sent back             -> start
 *
 * A ticket in flight (executing), in this order:
 *   human_ticket, live_process, epic_orchestrator   as above. A live process is
 *                      left alone whether its claim is fresh or stale: stopping a
 *                      process is the owner's.
 *   claim_fresh        the keeper still waits on its claim: it is inside the lease,
 *                      inside the minute the keeper waits past the lease, inside the
 *                      further lease it waits after a start that was not counted, or
 *                      has no known age. The reason says how long is left.
 *   gave_up            as above
 *   not_launched       the wait is over and no launch row is for it: an agent
 *                      nobody launched holds it, so it is reported and not restarted
 *   no_starts_left, quick_ends, time_up, no_room, no_room_machine   as above
 *   exited_claim_stale its launched process exited and the wait is over  -> startAgain
 *
 * A failed ticket, in this order:
 *   human_ticket       as above
 *   failed             its error is not the server's line for a quiet agent: its own
 *                      worker failed it, or a person did. It is never touched.
 *   live_process, epic_orchestrator, gave_up        as above
 *   failed_not_launched  the server failed it as quiet and no launch row is for it:
 *                      an agent nobody launched held it, so it is reported and left failed
 *   no_starts_left, quick_ends, time_up, no_room, no_room_machine   as above
 *   failed_quiet       the server failed it as quiet and its launched process
 *                      exited                                            -> startAgain
 *
 * A ticket the server failed as quiet is a dead worker's ticket the server got
 * to before the keeper did, so it is treated as one. The server waits longer
 * than the keeper does (the lease and its grace on top), so no wait is counted
 * here. Before its worker is started the caller sends the ticket back to the
 * ready queue through the server's requeue call (run.ts): that is what
 * `failed_quiet` in `startAgain` says to do.
 *
 * Tickets in flight are decided first, then failed tickets, then ready ones,
 * so a ticket a dead worker left gets room before a ticket nobody has begun:
 * its work is half done and its `After:` successors wait on it.
 *
 * Starts are counted by the caller, in `snapshot.starts`: one per worker
 * started for a ready ticket, whether or not that worker ever claimed. A
 * worker that exited before claiming therefore counts, and so does a start
 * whose command could not be started (run.ts). A worker started for a ticket
 * left executing counts too, unless it ended with the claim as it was before
 * the start: run.ts then takes that start off the count again. A worker
 * started for a ticket the server failed as quiet counts as one for a ready
 * ticket does. `decide` compares the count with `maxStarts` and never changes it.
 *
 * Quick ends are counted by the caller too (`snapshot.quickEnds`, run.ts): per
 * ticket, how many of its workers in a row ended within KEEP_QUICK_END_MS of
 * their start with the ticket not done. A worker that ends that fast did no
 * work (an agent CLI that is not signed in ends in under a second), so after
 * KEEP_QUICK_ENDS of them the ticket is given up on and not started a third
 * time, whatever starts are left. A start the caller took off the count is
 * not a quick end either.
 *
 * `stop`:
 *   drained   nothing was started on this tick, no ticket holds the run open and
 *             no launched process is alive on the board. A ticket holds the run
 *             open unless it is a human's, the keeper gave up on it ("needs
 *             owner" is final for the run), or it is failed and the keeper does
 *             not start it (`failed`, `failed_not_launched`): only its owner
 *             moves it. So a ready ticket, a ticket executing under anybody's
 *             claim and a stale claim nobody launched all hold it open.
 *   time_up   `now` is at or past `until`. Nothing is started on that tick: what
 *             would have been is in `leftAlone` as `time_up`. Tickets are still
 *             given up on, because that is a report and starts nothing. When the
 *             run is also drained the answer is `drained`.
 */
import { parseAgentLine } from "../launch/agent-line.js";
import { canStart, type Launch, type LaunchFor } from "../launch/spawn.js";
import { DEFAULT_HARNESS, type ClaimLease, type LaunchTicket } from "../launch/tool.js";
import { roomCheck, workerMbFor, type KeepRoom, type RoomNumbers } from "./room.js";

/** A ticket that is executing, with where its claim stands. */
export type KeepInFlight = {
  ticket: LaunchTicket;
  /** Its claim against the lease, from `LaunchDeps.claimLease(ticket)`. */
  lease: ClaimLease;
  /** Who holds the claim, as the board names them. Left out: the ticket's `claimedBy`. */
  holder?: string;
  /**
   * Set when the keeper's last start for this ticket was not counted, and the
   * claim is still the same one: how old the claim was at that start, in
   * minutes as the lease counts them. The keeper then waits until the claim
   * is one more lease older than that. Left out: no such start.
   */
  refusedAtMinutes?: number;
};

/** The whole minutes past the lease, as the gateway counts them, that the keeper waits before it starts a ticket again. */
export const KEEP_LEASE_WAIT_MINUTES = 1;

/** A worker that ends within this many ms of its start, with its ticket not done, ended quickly. */
export const KEEP_QUICK_END_MS = 10_000;

/** Quick ends in a row on one ticket after which the keeper gives the ticket up. */
export const KEEP_QUICK_ENDS = 2;

/**
 * How many minutes are left before the keeper acts on an executing ticket's
 * claim: 0 when it does now, undefined when the claim's age is not known (it
 * then never does). The claim has to be past the lease by the facade's test,
 * KEEP_LEASE_WAIT_MINUTES more than the lease old, and after a start that was
 * not counted one more lease older than at that start.
 */
export function waitLeft(flight: KeepInFlight): number | undefined {
  const { leaseMinutes, ageMinutes, stale } = flight.lease;
  if (ageMinutes === undefined) return undefined;
  const from = Math.max(leaseMinutes + KEEP_LEASE_WAIT_MINUTES, flight.refusedAtMinutes === undefined ? 0 : flight.refusedAtMinutes + leaseMinutes);
  // A lease that says the claim is not stale is never acted on, whatever its numbers say.
  return Math.max(stale ? 0 : 1, from - ageMinutes);
}

/**
 * The fixed parts of the error the server writes on a ticket it failed because
 * its agent stopped reporting (apps/api/internal/store/quiet.go `QuietError`):
 * "no report from <holder> for <n> min: stopped by Tandem".
 */
export const QUIET_ERROR_START = "no report from ";
export const QUIET_ERROR_END = ": stopped by Tandem";

/**
 * Whether `error` is that line. Only its fixed parts are compared: the holder
 * and the minutes are whatever they were. The error is all that is read, so a
 * ticket some other writer failed with the same words is taken as quiet too.
 */
export function failedAsQuiet(error: unknown): boolean {
  if (typeof error !== "string") return false;
  const line = error.trim();
  return line.length > QUIET_ERROR_START.length + QUIET_ERROR_END.length && line.startsWith(QUIET_ERROR_START) && line.endsWith(QUIET_ERROR_END);
}

/** Everything one tick is decided from. */
export type KeepSnapshot = {
  /** The ready tickets, in the order queue_next lists them. */
  ready: readonly LaunchTicket[];
  /** The executing tickets. */
  inFlight: readonly KeepInFlight[];
  /** The failed tickets, each with the `error` it failed with. Left out: none. */
  failed?: readonly LaunchTicket[];
  /** Every launch row of the board (spawn.ts `readLaunches`), not only this run's: the limit counts them all. */
  launches: readonly Launch[];
  /** Starts counted per task id so far (keep.json `starts`): workers started, and starts whose command failed. A task with no entry has had none. */
  starts: Readonly<Record<string, number>>;
  /** The tickets given up on at earlier ticks (keep.json `gaveUp` fits as it is). Left out: none. */
  gaveUp?: readonly { taskId: string }[];
  /** Per task id: its workers in a row that ended within KEEP_QUICK_END_MS of their start, the ticket not done (run.ts). Left out: none. */
  quickEnds?: Readonly<Record<string, number>>;
  /** Live launched processes allowed on the board (harness.ts `readHarnesses(env).maxProcesses`). */
  maxProcesses: number;
  /** Workers started per ticket at most, the first one included. */
  maxStarts: number;
  /** The time of this tick, in ms since the epoch. */
  now: number;
  /** The run's time limit, in ms since the epoch. Left out: no limit. */
  until?: number;
  /**
   * The machine's room (keep/room.ts `keepRoomNow`): free memory, load per
   * core, the owner's `room` and the expected size of a worker per harness.
   * Left out: only `maxProcesses` limits the starts.
   */
  room?: KeepRoom;
};

/** Why a ticket is in the list it is in. Stable: the keeper's state and reports may branch on them. */
export type KeepWhy =
  | "ready"
  | "ready_again"
  | "exited_claim_stale"
  | "failed_quiet"
  | "failed"
  | "failed_not_launched"
  | "no_starts_left"
  | "quick_ends"
  | "human_ticket"
  | "held"
  | "live_process"
  | "epic_orchestrator"
  | "claim_fresh"
  | "not_launched"
  | "gave_up"
  | "time_up"
  | "no_room"
  | "no_room_machine";

/** One ticket and what was decided for it. */
export type KeepEntry = {
  /** The task's uuid. `agentLaunch` takes it as `task`. */
  taskId: string;
  /** Its ticket ref ("TDM-12"). Absent only for a task that has none. */
  ticketId?: string;
  why: KeepWhy;
  /** One or two plain sentences. */
  reason: string;
  /** Starts counted for it before this tick (`snapshot.starts`). */
  starts: number;
  /** Who holds its claim, when somebody does. */
  holder?: string;
  /** The newest launch row for it, by name: the row a restart follows, and `<name>.log` is its log. */
  launch?: string;
  /** For `no_room_machine`: the numbers the machine was found short with. */
  room?: RoomNumbers & { short: "memory" | "load"; harness: string };
};

export type KeepStop = "drained" | "time_up";

export type KeepDecision = {
  /** Ready tickets to start a worker on now (`ready`, `ready_again`). */
  start: KeepEntry[];
  /**
   * Tickets to start a worker on again: one left executing (`exited_claim_stale`),
   * and one the server failed as quiet (`failed_quiet`), which the caller
   * sends back to the ready queue before it starts the worker.
   */
  startAgain: KeepEntry[];
  /** Tickets with no starts left, or whose workers ended quickly twice in a row, each listed on one tick only when the caller passes `gaveUp` (`no_starts_left`, `quick_ends`). */
  giveUp: KeepEntry[];
  /** Every other ticket. */
  leftAlone: KeepEntry[];
  /** Set when the run is over. */
  stop?: KeepStop;
};

/** A ticket left alone for one of these does not hold the run open. */
const FINAL: ReadonlySet<KeepWhy> = new Set<KeepWhy>(["human_ticket", "gave_up", "failed", "failed_not_launched"]);

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const minutes = (n: number) => `${n} minute${n === 1 ? "" : "s"}`;

/** A human's ticket by the two marks agent_launch refuses with `human_ticket`: the assignee, and an `Agent: human` line. */
const isHumanTicket = (ticket: LaunchTicket) => ticket.payload?.assignee === "human" || parseAgentLine(ticket.payload?.body)?.kind === "human";

/** The decision for one tick. See the top of this file. */
export function decide(snapshot: KeepSnapshot): KeepDecision {
  const { launches, maxProcesses, maxStarts } = snapshot;
  const out: KeepDecision = { start: [], startAgain: [], giveUp: [], leftAlone: [] };
  const timeUp = snapshot.until !== undefined && snapshot.now >= snapshot.until;
  const gaveUp = new Set((snapshot.gaveUp ?? []).map((g) => g.taskId));
  const alive = launches.filter((l) => l.alive).length;
  const decided = new Set<string>();
  /** Starts planned on this tick. Each takes one place under `maxProcesses`. */
  let planned = 0;
  /** The expected sizes of the starts planned on this tick, in MB: memory the machine does not show as taken yet. */
  let plannedMb = 0;

  const consider = (ticket: LaunchTicket, flight?: KeepInFlight, failed = false) => {
    if (decided.has(ticket.id)) return;
    decided.add(ticket.id);

    const label = ticket.ticketId || `task ${ticket.id}`;
    const count = snapshot.starts[ticket.id];
    const starts = typeof count === "number" && count > 0 ? count : 0;
    const rows = launches.filter((l) => l.for.kind === "task" && l.for.taskId === ticket.id);
    const newest = rows.reduce<Launch | undefined>((a, b) => (!a || b.startedAt > a.startedAt ? b : a), undefined);
    const holder = text(flight?.holder) || text(ticket.claimedBy);
    const by = holder ? ` by ${JSON.stringify(holder)}` : "";
    const entry = (why: KeepWhy, reason: string, launch: Launch | undefined = newest): KeepEntry => ({
      taskId: ticket.id,
      ...(ticket.ticketId ? { ticketId: ticket.ticketId } : {}),
      why,
      reason,
      starts,
      ...(holder ? { holder } : {}),
      ...(launch ? { launch: launch.name } : {}),
    });
    const leave = (why: KeepWhy, reason: string, launch?: Launch) => void out.leftAlone.push(entry(why, reason, launch));

    if (isHumanTicket(ticket)) return leave("human_ticket", `${label} is a human's ticket, and a human's ticket is never started.`);
    if (failed && !failedAsQuiet(ticket.error)) {
      return leave("failed", `${label} is failed, and not by the server's rule for an agent that stopped reporting. It is left failed: its owner sends it back to the queue.`);
    }
    if (!flight && !failed && holder) return leave("held", `${label} is approved but already held${by}.`);

    // The launch rules, asked of the one function that has them. Depth 0 and no epic of its own: what is asked here is
    // what the rows say, and `agentLaunch` applies this process's own depth when the start is made. The limit is lowered
    // by the starts already planned on this tick, which no row shows yet.
    const epicId = text(ticket.payload?.epicId);
    const target: LaunchFor = { kind: "task", taskId: ticket.id, ...(ticket.ticketId ? { ticketId: ticket.ticketId } : {}), ...(epicId ? { epicId } : {}) };
    const check = canStart(launches, target, { maxProcesses: maxProcesses - planned, depth: 0 });
    if (!check.ok && check.refusal !== "at_limit") {
      const quiet = failed
        ? ` The server failed ${label} as quiet all the same. It stays failed while that process is alive, and stopping a process is the owner's.`
        : flight?.lease.stale
          ? " Its claim is past the lease all the same, and stopping a process is the owner's."
          : "";
      return leave(check.refusal === "epic_already_launched" ? "epic_orchestrator" : "live_process", `${check.reason}${quiet}`, check.holder);
    }

    const wait = flight ? waitLeft(flight) : 0;
    if (flight && wait !== 0) {
      const { lease, refusedAtMinutes } = flight;
      const past = `the keeper waits ${minutes(KEEP_LEASE_WAIT_MINUTES)} past the lease, so that the server lets the claim be taken`;
      const left =
        wait === undefined || lease.ageMinutes === undefined
          ? "When its claim last had a heartbeat is not known, so nothing says its holder has gone quiet."
          : refusedAtMinutes !== undefined && refusedAtMinutes + lease.leaseMinutes - lease.ageMinutes === wait
            ? `The last start for it was not counted: the claim was ${minutes(refusedAtMinutes)} old and was not taken over. The keeper waits one more lease of ${minutes(lease.leaseMinutes)} from then: about ${minutes(wait)} ${wait === 1 ? "is" : "are"} left.`
            : lease.stale
              ? `Its claim is past the lease of ${minutes(lease.leaseMinutes)}, and ${past}: about ${minutes(wait)} ${wait === 1 ? "is" : "are"} left.`
              : `Its claim has about ${minutes(Math.max(1, lease.leaseMinutes - lease.ageMinutes))} of its lease left, and ${past}: about ${minutes(wait)} in all.`;
      return leave("claim_fresh", `${label} is executing, held${by}.${newest ? ` Its launched process ${newest.name} has exited.` : ""} ${left}`);
    }

    const ended = newest ? ` The last one was ${newest.name}.` : "";
    if (gaveUp.has(ticket.id)) return leave("gave_up", `${label} needs its owner: the keeper gave up on it after ${starts} start${starts === 1 ? "" : "s"} and does not start it again.`);
    if (flight && !rows.length) {
      return leave("not_launched", `${label} is executing under a claim${by} that is past its lease, and no launch row is for it. The keeper restarts only what a launch started.`);
    }
    const quietBy = holder ? ` after no report from ${JSON.stringify(holder)}` : " after no report from its agent";
    if (failed && !rows.length) {
      return leave("failed_not_launched", `${label} was failed by the server${quietBy}, and no launch row is for it. The keeper restarts only what a launch started, so it is left failed.`);
    }
    if (starts >= maxStarts) {
      // True for a worker that died and for a command that could not be started: both are counted starts (run.ts).
      out.giveUp.push(
        entry("no_starts_left", `${label} needs its owner: its ${starts} start${starts === 1 ? "" : "s"} did not finish it and the limit is ${maxStarts}, so it is left ${failed ? "failed" : "as it is"}.${ended}`)
      );
      return;
    }
    const quick = snapshot.quickEnds?.[ticket.id] ?? 0;
    if (quick >= KEEP_QUICK_ENDS) {
      out.giveUp.push(
        entry(
          "quick_ends",
          `${label} needs its owner: its last ${quick} workers each ended within ${KEEP_QUICK_END_MS / 1000} seconds of starting, so it is not started again and is left ${failed ? "failed" : "as it is"}. ` +
            `An agent CLI that is not signed in ends that fast.${ended}`
        )
      );
      return;
    }
    if (timeUp) return leave("time_up", `${label} is not started: the run's time limit was reached.`);
    if (!check.ok) {
      const more = planned ? ` and ${planned} more ${planned === 1 ? "starts" : "start"} on this tick` : "";
      return leave("no_room", `${label} waits for room: ${alive} launched ${alive === 1 ? "process is" : "processes are"} alive${more}, and the limit is ${maxProcesses}.`);
    }
    let needMb = 0;
    if (snapshot.room) {
      // The harness the launch will pick when the call names none (launch/tool.ts `harnessForTicket`): the `Agent:` line's, else the default.
      // A repo's `agent` setting (TDM-130) is not read here, which reads no file: agentLaunch applies it, and only this size estimate is the default's.
      const line = parseAgentLine(ticket.payload?.body);
      const harness = line?.kind === "agent" ? line.harness : DEFAULT_HARNESS;
      needMb = workerMbFor(harness, snapshot.room.workerMb);
      const fit = roomCheck(snapshot.room, snapshot.room.room, needMb, plannedMb);
      if (!fit.ok) {
        out.leftAlone.push({ ...entry("no_room_machine", `${label} ${fit.reason.replace(/^waiting/, "is waiting")}`), room: { ...fit.numbers, short: fit.short, harness } });
        return;
      }
    }

    planned += 1;
    plannedMb += needMb;
    const nth = `start ${starts + 1} of ${maxStarts}`;
    if (failed) {
      out.startAgain.push(
        entry("failed_quiet", `${label} was failed by the server${quietBy}, and its launched process${newest ? ` ${newest.name}` : ""} has exited. It is sent back to the queue and started again. This is ${nth}.`)
      );
    } else if (flight) {
      out.startAgain.push(entry("exited_claim_stale", `${label} was left executing: its launched process${newest ? ` ${newest.name}` : ""} exited and its claim${by} is past the lease. This is ${nth}.`));
    } else if (starts > 0) {
      out.start.push(entry("ready_again", `${label} is ready again after ${starts} start${starts === 1 ? "" : "s"}: no worker holds it.${ended} This is ${nth}.`));
    } else {
      out.start.push(entry("ready", `${label} is ready and there is room. This is ${nth}.`));
    }
  };

  for (const flight of snapshot.inFlight) consider(flight.ticket, flight);
  for (const ticket of snapshot.failed ?? []) consider(ticket, undefined, true);
  for (const ticket of snapshot.ready) consider(ticket);

  // Every started ticket holds the run open, and a ticket given up on never does, so only `leftAlone` is looked at.
  const open = out.leftAlone.some((e) => !FINAL.has(e.why));
  if (planned === 0 && !open && alive === 0) out.stop = "drained";
  else if (timeUp) out.stop = "time_up";
  return out;
}
