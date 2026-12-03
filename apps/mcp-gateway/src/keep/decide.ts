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
 * Every ticket of the snapshot ends in exactly one of the four lists. A ticket
 * listed twice (the two reads were made at different moments) is decided once,
 * as in flight when one of them says so.
 *
 * A ready ticket, in this order:
 *   human_ticket       assigned to a human, or its `Agent:` line says `human`: never started
 *   held               approved, and somebody already holds it
 *   live_process       a launched process for it is alive and has not claimed yet
 *   epic_orchestrator  a launched orchestrator is alive on its epic and dispatches it
 *   gave_up            the keeper gave up on it on an earlier tick (`snapshot.gaveUp`)
 *   no_starts_left     `maxStarts` starts were counted for it       -> giveUp
 *   time_up            `now` is at or past `until`
 *   no_room            the board is at `maxProcesses`, counting this tick's starts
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
 *   no_starts_left, time_up, no_room                as above
 *   exited_claim_stale its launched process exited and the wait is over  -> startAgain
 *
 * Tickets in flight are decided first, so a ticket left executing by a dead
 * worker gets room before a ticket nobody has begun: its work is half done and
 * its `After:` successors wait on it.
 *
 * Starts are counted by the caller, in `snapshot.starts`: one per worker
 * started for a ready ticket, whether or not that worker ever claimed. A
 * worker that exited before claiming therefore counts, and so does a start
 * whose command could not be started (run.ts). A worker started for a ticket
 * left executing counts too, unless it ended with the claim as it was before
 * the start: run.ts then takes that start off the count again. `decide`
 * compares the count with `maxStarts` and never changes it.
 *
 * `stop`:
 *   drained   nothing was started on this tick, no ticket holds the run open and
 *             no launched process is alive on the board. A ticket holds the run
 *             open unless it is a human's or the keeper gave up on it ("needs
 *             owner" is final for the run). So a ready ticket, a ticket
 *             executing under anybody's claim and a stale claim nobody launched
 *             all hold it open.
 *   time_up   `now` is at or past `until`. Nothing is started on that tick: what
 *             would have been is in `leftAlone` as `time_up`. Tickets are still
 *             given up on, because that is a report and starts nothing. When the
 *             run is also drained the answer is `drained`.
 */
import { parseAgentLine } from "../launch/agent-line.js";
import { canStart, type Launch, type LaunchFor } from "../launch/spawn.js";
import type { ClaimLease, LaunchTicket } from "../launch/tool.js";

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

/** Everything one tick is decided from. */
export type KeepSnapshot = {
  /** The ready tickets, in the order queue_next lists them. */
  ready: readonly LaunchTicket[];
  /** The executing tickets. */
  inFlight: readonly KeepInFlight[];
  /** Every launch row of the board (spawn.ts `readLaunches`), not only this run's: the limit counts them all. */
  launches: readonly Launch[];
  /** Starts counted per task id so far (keep.json `starts`): workers started, and starts whose command failed. A task with no entry has had none. */
  starts: Readonly<Record<string, number>>;
  /** The tickets given up on at earlier ticks (keep.json `gaveUp` fits as it is). Left out: none. */
  gaveUp?: readonly { taskId: string }[];
  /** Live launched processes allowed on the board (harness.ts `readHarnesses(env).maxProcesses`). */
  maxProcesses: number;
  /** Workers started per ticket at most, the first one included. */
  maxStarts: number;
  /** The time of this tick, in ms since the epoch. */
  now: number;
  /** The run's time limit, in ms since the epoch. Left out: no limit. */
  until?: number;
};

/** Why a ticket is in the list it is in. Stable: the keeper's state and reports may branch on them. */
export type KeepWhy =
  | "ready"
  | "ready_again"
  | "exited_claim_stale"
  | "no_starts_left"
  | "human_ticket"
  | "held"
  | "live_process"
  | "epic_orchestrator"
  | "claim_fresh"
  | "not_launched"
  | "gave_up"
  | "time_up"
  | "no_room";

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
};

export type KeepStop = "drained" | "time_up";

export type KeepDecision = {
  /** Ready tickets to start a worker on now (`ready`, `ready_again`). */
  start: KeepEntry[];
  /** Executing tickets to start a worker on again (`exited_claim_stale`). */
  startAgain: KeepEntry[];
  /** Tickets with no starts left, each listed on one tick only when the caller passes `gaveUp` (`no_starts_left`). */
  giveUp: KeepEntry[];
  /** Every other ticket. */
  leftAlone: KeepEntry[];
  /** Set when the run is over. */
  stop?: KeepStop;
};

/** A ticket left alone for one of these does not hold the run open. */
const FINAL: ReadonlySet<KeepWhy> = new Set<KeepWhy>(["human_ticket", "gave_up"]);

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

  const consider = (ticket: LaunchTicket, flight?: KeepInFlight) => {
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
    if (!flight && holder) return leave("held", `${label} is approved but already held${by}.`);

    // The launch rules, asked of the one function that has them. Depth 0 and no epic of its own: what is asked here is
    // what the rows say, and `agentLaunch` applies this process's own depth when the start is made. The limit is lowered
    // by the starts already planned on this tick, which no row shows yet.
    const epicId = text(ticket.payload?.epicId);
    const target: LaunchFor = { kind: "task", taskId: ticket.id, ...(ticket.ticketId ? { ticketId: ticket.ticketId } : {}), ...(epicId ? { epicId } : {}) };
    const check = canStart(launches, target, { maxProcesses: maxProcesses - planned, depth: 0 });
    if (!check.ok && check.refusal !== "at_limit") {
      const quiet = flight?.lease.stale ? " Its claim is past the lease all the same, and stopping a process is the owner's." : "";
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
    if (starts >= maxStarts) {
      // True for a worker that died and for a command that could not be started: both are counted starts (run.ts).
      out.giveUp.push(entry("no_starts_left", `${label} needs its owner: its ${starts} start${starts === 1 ? "" : "s"} did not finish it and the limit is ${maxStarts}, so it is left as it is.${ended}`));
      return;
    }
    if (timeUp) return leave("time_up", `${label} is not started: the run's time limit was reached.`);
    if (!check.ok) {
      const more = planned ? ` and ${planned} more ${planned === 1 ? "starts" : "start"} on this tick` : "";
      return leave("no_room", `${label} waits for room: ${alive} launched ${alive === 1 ? "process is" : "processes are"} alive${more}, and the limit is ${maxProcesses}.`);
    }

    planned += 1;
    const nth = `start ${starts + 1} of ${maxStarts}`;
    if (flight) {
      out.startAgain.push(entry("exited_claim_stale", `${label} was left executing: its launched process${newest ? ` ${newest.name}` : ""} exited and its claim${by} is past the lease. This is ${nth}.`));
    } else if (starts > 0) {
      out.start.push(entry("ready_again", `${label} is ready again after ${starts} start${starts === 1 ? "" : "s"}: no worker holds it.${ended} This is ${nth}.`));
    } else {
      out.start.push(entry("ready", `${label} is ready and there is room. This is ${nth}.`));
    }
  };

  for (const flight of snapshot.inFlight) consider(flight.ticket, flight);
  for (const ticket of snapshot.ready) consider(ticket);

  // Every started ticket holds the run open, and a ticket given up on never does, so only `leftAlone` is looked at.
  const open = out.leftAlone.some((e) => !FINAL.has(e.why));
  if (planned === 0 && !open && alive === 0) out.stop = "drained";
  else if (timeUp) out.stop = "time_up";
  return out;
}
