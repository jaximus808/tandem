/**
 * TDM-47: keep/decide.ts, the keeper's decision for one tick.
 *
 * `decide` is pure, so nothing here touches a file, the network or a clock, and
 * no process is started: a snapshot is built by hand and the answer is read.
 * The launch rows are plain objects of the shape spawn.ts `readLaunches`
 * returns, and a claim's lease is the `ClaimLease` `LaunchDeps.claimLease`
 * would give. Every snapshot is frozen, so a `decide` that changed its input
 * would throw.
 *
 * TDM-57: the keeper waits a whole minute past the lease, as the gateway
 * counts, and one more lease after a start that was not counted.
 *
 * TDM-67: a ticket the server failed because its agent stopped reporting is
 * requeued and started again inside the same starts count, and a ticket failed
 * for any other reason is never touched.
 *
 * TDM-102: a ticket waits for room on the machine as well as under
 * `maxProcesses`: free memory after its worker's expected size, and load.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { decide, failedAsQuiet, type KeepDecision, type KeepEntry, type KeepInFlight, type KeepSnapshot } from "../src/keep/decide.js";
import { DEFAULT_ROOM } from "../src/launch/harness.js";
import { DEFAULT_WORKER_MB, parseVmStat, readMachine, roomCheck, workerMbFor, workerSizes, type KeepRoom } from "../src/keep/room.js";
import type { UsageLine } from "../src/launch/usage.js";
import type { Launch, LaunchFor } from "../src/launch/spawn.js";
import type { ClaimLease, LaunchTicket } from "../src/launch/tool.js";

const NOW_TDM47 = Date.parse("2026-12-02T12:00:00Z");
const EPIC_TDM47 = "00000900-aaaa-4bbb-8ccc-ffffffffffff";

const uuidTdm47 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-ffffffffffff`;

/** One agent ticket. `holder` holds its claim. */
function ticketTdm47(n: number, state: "approved" | "executing", o: { holder?: string; assignee?: string; body?: string; epicId?: string } = {}): LaunchTicket {
  return {
    id: uuidTdm47(n),
    type: "task",
    state,
    ticketId: `TDM-${n}`,
    proposedBy: "agent:planner",
    createdAt: "2026-12-02T00:00:00Z",
    ...(o.holder ? { claimedBy: o.holder } : {}),
    payload: {
      title: `Ticket number ${n}`,
      assignee: o.assignee ?? "agent",
      body: o.body ?? `Surface: file-${n}.ts\n\nDone when: it works.`,
      ...(o.epicId ? { epicId: o.epicId } : {}),
    },
  };
}

const readyTdm47 = (n: number, o: Parameters<typeof ticketTdm47>[2] = {}) => ticketTdm47(n, "approved", o);

/** A claim with its last heartbeat `age` minutes ago, against the 15 minute lease. No `age`: the claim's time is not known. */
const leaseTdm47 = (age?: number): ClaimLease => ({ leaseMinutes: 15, ...(age === undefined ? {} : { ageMinutes: age }), stale: age !== undefined && age >= 15 });

/** An executing ticket whose claim last had a heartbeat `age` minutes ago. */
const flightTdm47 = (n: number, age: number | undefined, o: Parameters<typeof ticketTdm47>[2] = {}): KeepInFlight => ({
  ticket: ticketTdm47(n, "executing", { holder: `worker-${n}`, ...o }),
  lease: leaseTdm47(age),
});

/** A launch row for ticket `n`, or for an epic. `ago` is how many minutes ago it started, so a smaller one is newer. */
function rowTdm47(target: number | LaunchFor, status: Launch["status"], ago = 30): Launch {
  const forWhat: LaunchFor = typeof target === "number" ? { kind: "task", taskId: uuidTdm47(target), ticketId: `TDM-${target}` } : target;
  const exited = status === "exited";
  return {
    name: `${typeof target === "number" ? `tdm-${target}` : "epic"}-fake-${ago}m`,
    for: forWhat,
    harness: "fake",
    pid: 40_000 + ago,
    parentAgentId: null,
    depth: 2,
    cwd: "/work",
    launcherPid: 4_000,
    startedAt: new Date(NOW_TDM47 - ago * 60_000).toISOString(),
    status,
    exitCode: exited ? 1 : null,
    ...(exited ? { endedAt: new Date(NOW_TDM47 - (ago - 1) * 60_000).toISOString() } : {}),
    alive: !exited,
  };
}

function freezeTdm47<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) freezeTdm47(v);
  }
  return value;
}

/** A snapshot with room for three processes and three starts per ticket, at NOW, with no time limit. */
const snapshotTdm47 = (o: Partial<KeepSnapshot>): KeepSnapshot => freezeTdm47({ ready: [], inFlight: [], launches: [], starts: {}, maxProcesses: 3, maxStarts: 3, now: NOW_TDM47, ...o });

const LISTS_TDM47 = ["start", "startAgain", "giveUp", "leftAlone"] as const;

const refsTdm47 = (entries: KeepEntry[]) => entries.map((e) => e.ticketId);

/** Which list ticket `n` is in and why. A ticket in no list, or in two, fails here. */
function whereTdm47(d: KeepDecision, n: number): { list: (typeof LISTS_TDM47)[number]; entry: KeepEntry } {
  const hits = LISTS_TDM47.flatMap((list) => d[list].filter((e) => e.taskId === uuidTdm47(n)).map((entry) => ({ list, entry })));
  assert.equal(hits.length, 1, `TDM-${n} is in exactly one list`);
  assert.equal(hits[0].entry.ticketId, `TDM-${n}`, "an entry names its ticket by ref as well as by id");
  assert.ok(hits[0].entry.reason.trim().length > 0, "an entry says why in words as well as by code");
  return hits[0];
}

const whyTdm47 = (d: KeepDecision, n: number) => {
  const { list, entry } = whereTdm47(d, n);
  return `${list}:${entry.why}`;
};

test("TDM-47 ready tickets are started only up to the room left", () => {
  // Three may be alive. One is: the worker on TDM-1, which holds a fresh claim.
  const d = decide(
    snapshotTdm47({
      ready: [readyTdm47(2), readyTdm47(3), readyTdm47(4)],
      inFlight: [flightTdm47(1, 2)],
      launches: [rowTdm47(1, "running")],
    })
  );
  assert.deepEqual(refsTdm47(d.start), ["TDM-2", "TDM-3"], "two places are left, and the queue's order is kept");
  assert.equal(whyTdm47(d, 2), "start:ready");
  assert.equal(whyTdm47(d, 4), "leftAlone:no_room");
  assert.equal(whyTdm47(d, 1), "leftAlone:live_process");
  assert.equal(d.start[0].starts, 0);
  assert.equal(d.stop, undefined);

  // A board that is full starts nothing.
  const full = decide(snapshotTdm47({ ready: [readyTdm47(2)], maxProcesses: 1, launches: [rowTdm47({ kind: "epic", epicId: EPIC_TDM47 }, "running")] }));
  assert.deepEqual(full.start, []);
  assert.equal(whyTdm47(full, 2), "leftAlone:no_room");

  // A restart takes room too, and takes it first.
  const both = decide(snapshotTdm47({ ready: [readyTdm47(2), readyTdm47(3)], inFlight: [flightTdm47(1, 40)], launches: [rowTdm47(1, "exited")], starts: { [uuidTdm47(1)]: 1 }, maxProcesses: 2 }));
  assert.deepEqual(refsTdm47(both.startAgain), ["TDM-1"]);
  assert.deepEqual(refsTdm47(both.start), ["TDM-2"]);
  assert.equal(whyTdm47(both, 3), "leftAlone:no_room");
});

test("TDM-47 a ticket that has a live process is never started", () => {
  const d = decide(
    snapshotTdm47({
      // TDM-1: launched and not yet claimed. TDM-2: its process is being started.
      ready: [readyTdm47(1), readyTdm47(2)],
      // TDM-3: its claim went quiet and its process is still there. TDM-4: its process is being stopped.
      inFlight: [flightTdm47(3, 40), flightTdm47(4, 40)],
      launches: [rowTdm47(1, "running", 1), rowTdm47(2, "starting", 0), rowTdm47(3, "running", 50), rowTdm47(4, "stopping", 50), rowTdm47(3, "exited", 90)],
      starts: { [uuidTdm47(3)]: 2 },
      maxProcesses: 10,
    })
  );
  assert.deepEqual(d.start, []);
  assert.deepEqual(d.startAgain, []);
  assert.deepEqual(d.giveUp, []);
  for (const n of [1, 2, 3, 4]) assert.equal(whyTdm47(d, n), "leftAlone:live_process");
  assert.equal(whereTdm47(d, 3).entry.launch, "tdm-3-fake-50m", "the live process is named, not the older one that exited");
  assert.equal(d.stop, undefined);

  // A live orchestrator on the ticket's epic dispatches it, so the keeper does not.
  const epic = decide(snapshotTdm47({ ready: [readyTdm47(5, { epicId: EPIC_TDM47 })], launches: [rowTdm47({ kind: "epic", epicId: EPIC_TDM47 }, "running")] }));
  assert.equal(whyTdm47(epic, 5), "leftAlone:epic_orchestrator");
});

test("TDM-47 a ticket is started again only when its launched process exited and its claim is stale", () => {
  const d = decide(
    snapshotTdm47({
      inFlight: [
        flightTdm47(1, 40), // exited, stale
        flightTdm47(2, 5), // exited, claim still inside the lease
        flightTdm47(3, 40), // stale, process alive
        flightTdm47(4, undefined), // exited, and nobody knows when its claim last had a heartbeat
        flightTdm47(5, 3), // somebody is working it, and nothing launched it
      ],
      launches: [rowTdm47(1, "exited", 45), rowTdm47(1, "exited", 90), rowTdm47(2, "exited"), rowTdm47(3, "running"), rowTdm47(4, "exited")],
      starts: { [uuidTdm47(1)]: 2, [uuidTdm47(2)]: 1, [uuidTdm47(3)]: 1, [uuidTdm47(4)]: 1 },
      maxProcesses: 10,
    })
  );
  assert.deepEqual(refsTdm47(d.startAgain), ["TDM-1"]);
  assert.deepEqual(d.start, []);
  const again = whereTdm47(d, 1).entry;
  assert.equal(again.why, "exited_claim_stale");
  assert.equal(again.taskId, uuidTdm47(1));
  assert.equal(again.launch, "tdm-1-fake-45m", "the newest process that ended, for the restart to follow");
  assert.equal(again.holder, "worker-1");
  assert.equal(again.starts, 2);
  assert.equal(whyTdm47(d, 2), "leftAlone:claim_fresh");
  assert.equal(whyTdm47(d, 3), "leftAlone:live_process");
  assert.equal(whyTdm47(d, 4), "leftAlone:claim_fresh");
  assert.equal(whyTdm47(d, 5), "leftAlone:claim_fresh");
});

test("TDM-47 a stale claim with no launch row is left alone", () => {
  const d = decide(snapshotTdm47({ inFlight: [flightTdm47(1, 600, { holder: "somebody-else" })], launches: [rowTdm47(2, "exited")], starts: {} }));
  assert.deepEqual(d.startAgain, []);
  assert.deepEqual(d.giveUp, []);
  const { list, entry } = whereTdm47(d, 1);
  assert.equal(list, "leftAlone");
  assert.equal(entry.why, "not_launched");
  assert.equal(entry.holder, "somebody-else");
  assert.equal(entry.launch, undefined);
  assert.equal(d.stop, undefined, "it is still in flight, so the run is not drained");
});

test("TDM-47 a ticket at maxStarts is given up on once and never started again", () => {
  const stale = { inFlight: [flightTdm47(1, 40)], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 3 } };

  const first = decide(snapshotTdm47(stale));
  assert.deepEqual(first.startAgain, []);
  assert.deepEqual(refsTdm47(first.giveUp), ["TDM-1"]);
  const gone = whereTdm47(first, 1).entry;
  assert.equal(gone.why, "no_starts_left");
  assert.equal(gone.starts, 3);
  assert.equal(gone.launch, "tdm-1-fake-45m", "the process whose log says what went wrong");
  // The count is of starts, so the sentence is as true for a command that could not be started as for a worker that died.
  assert.equal(gone.reason, "TDM-1 needs its owner: its 3 starts did not finish it and the limit is 3, so it is left as it is. The last one was tdm-1-fake-45m.");
  const once = decide(snapshotTdm47({ ...stale, starts: { [uuidTdm47(1)]: 1 }, maxStarts: 1 })).giveUp[0];
  assert.match(once.reason, /^TDM-1 needs its owner: its 1 start did not finish it and the limit is 1, /);

  // The next ticks are told what was given up on (keep.json `gaveUp`), and the ticket is not listed again.
  const gaveUp = first.giveUp.map((e) => ({ taskId: e.taskId, ticketId: e.ticketId, starts: e.starts, log: `${e.launch}.log` }));
  for (const later of [decide(snapshotTdm47({ ...stale, gaveUp })), decide(snapshotTdm47({ ...stale, gaveUp, now: NOW_TDM47 + 3_600_000 }))]) {
    assert.deepEqual(later.giveUp, []);
    assert.deepEqual(later.start, []);
    assert.deepEqual(later.startAgain, []);
    assert.equal(whyTdm47(later, 1), "leftAlone:gave_up");
  }

  // The same when the owner released it: it is ready, has room, and is still not started.
  const released = { ready: [readyTdm47(1)], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 3 } };
  assert.equal(whyTdm47(decide(snapshotTdm47(released)), 1), "giveUp:no_starts_left");
  const after = decide(snapshotTdm47({ ...released, gaveUp }));
  assert.deepEqual(after.start, []);
  assert.equal(whyTdm47(after, 1), "leftAlone:gave_up");

  // One start short of the limit, it is started once more. A higher limit lets it go on.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...stale, starts: { [uuidTdm47(1)]: 2 } })), 1), "startAgain:exited_claim_stale");
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...stale, maxStarts: 4 })), 1), "startAgain:exited_claim_stale");
});

test("TDM-47 a worker that exited before claiming counts as a start", () => {
  // TDM-1 never left `approved`: each worker started for it ended without a claim. The count is of workers started.
  const unclaimed = (starts: number) => ({ ready: [readyTdm47(1)], launches: [rowTdm47(1, "exited", 10)], starts: { [uuidTdm47(1)]: starts } });

  const second = whereTdm47(decide(snapshotTdm47(unclaimed(1))), 1);
  assert.equal(second.list, "start");
  assert.equal(second.entry.why, "ready_again");
  assert.equal(second.entry.starts, 1);
  assert.match(second.entry.reason, /start 2 of 3/);

  assert.equal(whyTdm47(decide(snapshotTdm47(unclaimed(2))), 1), "start:ready_again");

  const third = decide(snapshotTdm47(unclaimed(3)));
  assert.deepEqual(third.start, []);
  assert.equal(whyTdm47(third, 1), "giveUp:no_starts_left");
});

test("TDM-135 two quick ends in a row give a ticket up with starts left; one does not, the starts limit is said first, and a fresh claim still waits", () => {
  const id = uuidTdm47(1);
  const ready = (quick: number, starts = 2) => ({ ready: [readyTdm47(1)], launches: [rowTdm47(1, "exited", 10)], starts: { [id]: starts }, quickEnds: { [id]: quick } });

  assert.equal(whyTdm47(decide(snapshotTdm47(ready(1))), 1), "start:ready_again", "one quick end is not two");
  const two = decide(snapshotTdm47(ready(2)));
  assert.deepEqual([two.start, two.stop], [[], "drained"], "not started a third time, and a ticket given up on holds nothing open");
  const gone = whereTdm47(two, 1);
  assert.equal(`${gone.list}:${gone.entry.why}`, "giveUp:quick_ends");
  assert.equal(
    gone.entry.reason,
    "TDM-1 needs its owner: its last 2 workers each ended within 10 seconds of starting, so it is not started again and is left as it is. An agent CLI that is not signed in ends that fast. The last one was tdm-1-fake-10m."
  );
  assert.equal(gone.entry.launch, "tdm-1-fake-10m");
  // Out of starts too: the starts limit is the reason given.
  assert.equal(whyTdm47(decide(snapshotTdm47(ready(2, 3))), 1), "giveUp:no_starts_left");
  // Another ticket's quick ends are not this one's.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...ready(0), quickEnds: { [uuidTdm47(2)]: 2 } })), 1), "start:ready_again");
  // A ticket a quick worker claimed and left executing is decided when its claim is past the wait, as any other.
  const flight = (age: number) => ({ inFlight: [flightTdm47(1, age)], launches: [rowTdm47(1, "exited", 45)], starts: { [id]: 2 }, quickEnds: { [id]: 2 } });
  assert.equal(whyTdm47(decide(snapshotTdm47(flight(3))), 1), "leftAlone:claim_fresh");
  assert.equal(whyTdm47(decide(snapshotTdm47(flight(40))), 1), "giveUp:quick_ends");
});

test("TDM-47 drained only when nothing is ready, nothing is in flight and no process is alive", () => {
  assert.equal(decide(snapshotTdm47({})).stop, "drained");
  assert.equal(decide(snapshotTdm47({ launches: [rowTdm47(1, "exited"), rowTdm47(2, "exited")], starts: { [uuidTdm47(1)]: 1 } })).stop, "drained", "processes that ended do not hold it open");

  // Something is ready: it is started, and the run goes on.
  assert.equal(decide(snapshotTdm47({ ready: [readyTdm47(1)] })).stop, undefined);
  // Something is ready and held by somebody.
  assert.equal(decide(snapshotTdm47({ ready: [readyTdm47(1, { holder: "somebody-else" })] })).stop, undefined);
  // Something is in flight: under a fresh claim, under a stale claim nobody launched, or about to be started again.
  assert.equal(decide(snapshotTdm47({ inFlight: [flightTdm47(1, 2)] })).stop, undefined);
  assert.equal(decide(snapshotTdm47({ inFlight: [flightTdm47(1, 40)] })).stop, undefined);
  assert.equal(decide(snapshotTdm47({ inFlight: [flightTdm47(1, 40)], launches: [rowTdm47(1, "exited")] })).stop, undefined);
  // A process is alive with no ticket listed: a worker that completed and has not ended yet, or a child orchestrator.
  assert.equal(decide(snapshotTdm47({ launches: [rowTdm47(1, "running")] })).stop, undefined);
  assert.equal(decide(snapshotTdm47({ launches: [rowTdm47(1, "stopping")] })).stop, undefined);
  assert.equal(decide(snapshotTdm47({ launches: [rowTdm47({ kind: "epic", epicId: EPIC_TDM47 }, "running")] })).stop, undefined);

  // A ticket the keeper gave up on needs its owner and no longer holds the run open, on the tick it gives up and after.
  const broken = { ready: [readyTdm47(1)], launches: [rowTdm47(1, "exited")], starts: { [uuidTdm47(1)]: 3 } };
  const gives = decide(snapshotTdm47(broken));
  assert.deepEqual(refsTdm47(gives.giveUp), ["TDM-1"]);
  assert.equal(gives.stop, "drained");
  assert.equal(decide(snapshotTdm47({ ...broken, gaveUp: [{ taskId: uuidTdm47(1) }] })).stop, "drained");
  // With another ticket still in flight beside it, the run goes on.
  assert.equal(decide(snapshotTdm47({ ...broken, inFlight: [flightTdm47(2, 2)] })).stop, undefined);
});

test("TDM-47 time_up at until, with nothing started on that tick", () => {
  const work = {
    ready: [readyTdm47(1), readyTdm47(2)],
    inFlight: [flightTdm47(3, 40), flightTdm47(4, 40)],
    launches: [rowTdm47(3, "exited"), rowTdm47(4, "exited")],
    starts: { [uuidTdm47(3)]: 1, [uuidTdm47(4)]: 3 },
    maxProcesses: 10,
  };

  // A minute before the limit the tick works as any other.
  const before = decide(snapshotTdm47({ ...work, until: NOW_TDM47 + 60_000 }));
  assert.deepEqual(refsTdm47(before.start), ["TDM-1", "TDM-2"]);
  assert.deepEqual(refsTdm47(before.startAgain), ["TDM-3"]);
  assert.equal(before.stop, undefined);

  // At the limit, and past it.
  for (const until of [NOW_TDM47, NOW_TDM47 - 60_000]) {
    const d = decide(snapshotTdm47({ ...work, until }));
    assert.equal(d.stop, "time_up");
    assert.deepEqual(d.start, []);
    assert.deepEqual(d.startAgain, []);
    for (const n of [1, 2, 3]) assert.equal(whyTdm47(d, n), "leftAlone:time_up");
    assert.equal(whyTdm47(d, 4), "giveUp:no_starts_left", "giving up starts nothing, so it is still reported");
  }

  // No limit: a far later tick still starts.
  assert.deepEqual(refsTdm47(decide(snapshotTdm47({ ...work, now: NOW_TDM47 + 86_400_000 })).start), ["TDM-1", "TDM-2"]);
  // Nothing left at the limit is a run that finished.
  assert.equal(decide(snapshotTdm47({ until: NOW_TDM47 })).stop, "drained");
});

test("TDM-47 a human's ticket is never started", () => {
  const d = decide(
    snapshotTdm47({
      ready: [
        readyTdm47(1, { assignee: "human" }),
        readyTdm47(2, { body: "Record the voice-over.\n\nAgent: human" }),
        readyTdm47(3, { body: "Agent: fake\n\nSurface: file-3.ts" }),
      ],
      // Left executing by a launched process, stale: an agent's ticket would be started again.
      inFlight: [flightTdm47(4, 40, { assignee: "human" })],
      launches: [rowTdm47(4, "exited")],
      starts: { [uuidTdm47(4)]: 1 },
    })
  );
  assert.deepEqual(refsTdm47(d.start), ["TDM-3"], "an Agent: line that names a harness is an agent's ticket");
  assert.deepEqual(d.startAgain, []);
  assert.deepEqual(d.giveUp, []);
  for (const n of [1, 2, 4]) assert.equal(whyTdm47(d, n), "leftAlone:human_ticket");

  // Out of starts, it is still a human's ticket and not one the keeper gave up on.
  const spent = decide(snapshotTdm47({ ready: [readyTdm47(1, { assignee: "human" })], starts: { [uuidTdm47(1)]: 3 } }));
  assert.equal(whyTdm47(spent, 1), "leftAlone:human_ticket");
  // Alone on the board it does not keep the run going: no agent will ever work it.
  assert.equal(spent.stop, "drained");
});

test("TDM-57 a ticket is started again only a whole minute past the lease, and a claim_fresh reason says how long is left", () => {
  const at = (age: number, more: Partial<KeepInFlight> = {}) =>
    decide(snapshotTdm47({ inFlight: [{ ...flightTdm47(1, age), ...more }], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 1 } }));

  // At the lease: board_status and agent_launch call this claim stale, and the server may not let it be taken for 30 seconds more.
  const atLease = at(15);
  assert.equal(leaseTdm47(15).stale, true);
  assert.deepEqual(atLease.startAgain, []);
  assert.equal(whyTdm47(atLease, 1), "leftAlone:claim_fresh");
  assert.equal(
    whereTdm47(atLease, 1).entry.reason,
    'TDM-1 is executing, held by "worker-1". Its launched process tdm-1-fake-45m has exited. Its claim is past the lease of 15 minutes, and the keeper waits 1 minute past the lease, so that the server lets the claim be taken: about 1 minute is left.'
  );
  assert.equal(atLease.stop, undefined, "the ticket still holds the run open");

  // A minute past it.
  assert.equal(whyTdm47(at(16), 1), "startAgain:exited_claim_stale");

  // Inside the lease the reason counts the lease and the minute.
  assert.match(whereTdm47(at(9), 1).entry.reason, /Its claim has about 6 minutes of its lease left, and the keeper waits 1 minute past the lease, .*: about 7 minutes in all\.$/);

  // The same minute for a claim nobody launched: it is reported a minute later, not at the lease.
  const nobody = (age: number) => decide(snapshotTdm47({ inFlight: [flightTdm47(1, age)] }));
  assert.equal(whyTdm47(nobody(15), 1), "leftAlone:claim_fresh");
  assert.equal(whyTdm47(nobody(16), 1), "leftAlone:not_launched");

  // After a start that was not counted (the claim was 16 minutes old and was not taken over): one more lease from then.
  for (const age of [16, 17, 30]) assert.equal(whyTdm47(at(age, { refusedAtMinutes: 16 }), 1), "leftAlone:claim_fresh", `${age} minutes`);
  assert.match(
    whereTdm47(at(20, { refusedAtMinutes: 16 }), 1).entry.reason,
    /The last start for it was not counted: the claim was 16 minutes old and was not taken over\. The keeper waits one more lease of 15 minutes from then: about 11 minutes are left\.$/
  );
  assert.equal(whyTdm47(at(31, { refusedAtMinutes: 16 }), 1), "startAgain:exited_claim_stale");
  // A ticket with no starts left is given up on only when the wait is over, as it is started only then.
  const spent = (age: number) => decide(snapshotTdm47({ inFlight: [flightTdm47(1, age)], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 3 } }));
  assert.equal(whyTdm47(spent(15), 1), "leftAlone:claim_fresh");
  assert.equal(whyTdm47(spent(16), 1), "giveUp:no_starts_left");
});

// ── TDM-67: a ticket the server failed as quiet ──────────────────────────────

/** The error the server writes on a ticket it failed as quiet (apps/api/internal/store/quiet.go `QuietError`). */
const quietTdm67 = (holder = "worker-1", min = 30) => `no report from ${holder} for ${min} min: stopped by Tandem`;

/** A failed ticket. A failure leaves the claim's holder on the row, so `holder` is still there. */
const failedTdm67 = (n: number, error: string | undefined, o: Parameters<typeof ticketTdm47>[2] = {}): LaunchTicket => ({
  ...ticketTdm47(n, "executing", { holder: `worker-${n}`, ...o }),
  state: "failed",
  ...(error === undefined ? {} : { error }),
});

test("TDM-67 a ticket the server failed as quiet is requeued and started while it has starts left", () => {
  const quiet = { failed: [failedTdm67(1, quietTdm67())], launches: [rowTdm47(1, "exited", 45), rowTdm47(1, "exited", 90)], starts: { [uuidTdm47(1)]: 1 } };

  const d = decide(snapshotTdm47(quiet));
  // `failed_quiet` in `startAgain` is what tells run.ts to requeue the ticket and then start its worker.
  assert.deepEqual(refsTdm47(d.startAgain), ["TDM-1"]);
  assert.deepEqual(d.start, []);
  assert.deepEqual(d.giveUp, []);
  const again = whereTdm47(d, 1).entry;
  assert.equal(again.why, "failed_quiet");
  assert.equal(again.taskId, uuidTdm47(1));
  assert.equal(again.starts, 1);
  assert.equal(again.holder, "worker-1");
  assert.equal(again.launch, "tdm-1-fake-45m");
  assert.equal(
    again.reason,
    'TDM-1 was failed by the server after no report from "worker-1", and its launched process tdm-1-fake-45m has exited. It is sent back to the queue and started again. This is start 2 of 3.'
  );
  assert.equal(d.stop, undefined, "a start was planned, so the run is not drained");

  // The fixed parts of the line are what is matched: any holder, any number of minutes.
  for (const error of [quietTdm67("opus executor 3", 4127), quietTdm67("agent", 0), `  ${quietTdm67()}\n`]) {
    assert.equal(whyTdm47(decide(snapshotTdm47({ ...quiet, failed: [failedTdm67(1, error)] })), 1), "startAgain:failed_quiet", JSON.stringify(error));
  }

  // The count is the one every start is counted in: a keeper with no start counted for it yet starts at 1, and the last start is still made.
  assert.match(whereTdm47(decide(snapshotTdm47({ ...quiet, starts: {} })), 1).entry.reason, /This is start 1 of 3\.$/);
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...quiet, starts: { [uuidTdm47(1)]: 2 } })), 1), "startAgain:failed_quiet");

  // It takes room as any start does: after a ticket left executing, and before a ticket nobody has begun.
  const room = decide(
    snapshotTdm47({
      ready: [readyTdm47(3)],
      inFlight: [flightTdm47(2, 40)],
      failed: quiet.failed,
      launches: [...quiet.launches, rowTdm47(2, "exited")],
      starts: { [uuidTdm47(1)]: 1, [uuidTdm47(2)]: 1 },
      maxProcesses: 2,
    })
  );
  assert.deepEqual(refsTdm47(room.startAgain), ["TDM-2", "TDM-1"]);
  assert.equal(whyTdm47(room, 3), "leftAlone:no_room");
  const full = decide(snapshotTdm47({ ...quiet, maxProcesses: 1, launches: [...quiet.launches, rowTdm47(9, "running")] }));
  assert.equal(whyTdm47(full, 1), "leftAlone:no_room");

  // The rules for a dead worker's ticket hold for it. A launched process for it that is still alive is never stopped or doubled.
  const alive = decide(snapshotTdm47({ ...quiet, launches: [rowTdm47(1, "running", 50)] }));
  assert.equal(whyTdm47(alive, 1), "leftAlone:live_process");
  assert.match(whereTdm47(alive, 1).entry.reason, /The server failed TDM-1 as quiet all the same\. It stays failed while that process is alive, and stopping a process is the owner's\.$/);
  // No launch row is for it: an agent nobody launched held it. It is reported, left failed, and does not hold the run open.
  const nobody = decide(snapshotTdm47({ failed: [failedTdm67(1, quietTdm67("somebody-else"), { holder: "somebody-else" })], launches: [rowTdm47(2, "exited")] }));
  assert.equal(whyTdm47(nobody, 1), "leftAlone:failed_not_launched");
  assert.equal(
    whereTdm47(nobody, 1).entry.reason,
    'TDM-1 was failed by the server after no report from "somebody-else", and no launch row is for it. The keeper restarts only what a launch started, so it is left failed.'
  );
  assert.equal(nobody.stop, "drained");
  // At the time limit nothing is started, and a human's ticket is never started.
  const late = decide(snapshotTdm47({ ...quiet, until: NOW_TDM47 }));
  assert.equal(whyTdm47(late, 1), "leftAlone:time_up");
  assert.equal(late.stop, "time_up");
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...quiet, failed: [failedTdm67(1, quietTdm67(), { assignee: "human" })] })), 1), "leftAlone:human_ticket");

  // Read as failed and as ready on one tick (it was requeued between the two reads): decided once, as failed.
  const twice = decide(snapshotTdm47({ ...quiet, ready: [readyTdm47(1)] }));
  assert.equal(whyTdm47(twice, 1), "startAgain:failed_quiet");
});

test("TDM-67 a quiet-failed ticket at maxStarts is left failed and reported", () => {
  const spent = { failed: [failedTdm67(1, quietTdm67())], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 3 } };

  const first = decide(snapshotTdm47(spent));
  assert.deepEqual(first.startAgain, [], "it is not requeued");
  assert.deepEqual(first.start, []);
  assert.deepEqual(refsTdm47(first.giveUp), ["TDM-1"], "giveUp is what run.ts prints as `gave up:` and records in keep.json");
  const gone = whereTdm47(first, 1).entry;
  assert.equal(gone.why, "no_starts_left");
  assert.equal(gone.starts, 3);
  assert.equal(gone.launch, "tdm-1-fake-45m", "the process whose log says what went wrong");
  assert.equal(gone.reason, "TDM-1 needs its owner: its 3 starts did not finish it and the limit is 3, so it is left failed. The last one was tdm-1-fake-45m.");
  assert.equal(first.stop, "drained", "a ticket given up on does not hold the run open");

  // --max-starts is the limit: 1 start is the limit of 1, and 3 starts leave one under a limit of 4.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...spent, starts: { [uuidTdm47(1)]: 1 }, maxStarts: 1 })), 1), "giveUp:no_starts_left");
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...spent, maxStarts: 4 })), 1), "startAgain:failed_quiet");

  // Reported once. On the next ticks it is left failed and nothing is planned for it.
  const gaveUp = first.giveUp.map((e) => ({ taskId: e.taskId, ticketId: e.ticketId, starts: e.starts }));
  const later = decide(snapshotTdm47({ ...spent, gaveUp }));
  assert.deepEqual(later.giveUp, []);
  assert.deepEqual(later.startAgain, []);
  assert.equal(whyTdm47(later, 1), "leftAlone:gave_up");
  assert.equal(later.stop, "drained");
  // A ticket the keeper gave up on while it was executing, and the server then failed as quiet, stays given up on.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ...spent, starts: { [uuidTdm47(1)]: 1 }, gaveUp })), 1), "leftAlone:gave_up");
});

test("TDM-67 a ticket failed by its own worker is not touched", () => {
  // What a worker or a person wrote when it failed the ticket, a failure with no error, and lines that only look like the server's.
  const errors = [
    "The build fails: 3 of 40 tests are red and the fix is outside this ticket.",
    undefined,
    "",
    "stopped by Tandem",
    "no report from worker-1 for 30 min",
    "no report from worker-1 for 30 min: stopped by Tandem, then started again by hand",
    "worker-1 said: no report from the build for 30 min: stopped by Tandem",
    "no report from : stopped by Tandem",
  ];
  for (const error of errors) {
    assert.equal(failedAsQuiet(error), false, JSON.stringify(error));
    // Everything else says "start it": a launch row whose process exited, starts left, room, no time limit.
    const d = decide(snapshotTdm47({ failed: [failedTdm67(1, error)], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 1 } }));
    assert.deepEqual(d.start, [], JSON.stringify(error));
    assert.deepEqual(d.startAgain, [], JSON.stringify(error));
    assert.deepEqual(d.giveUp, [], JSON.stringify(error));
    const { list, entry } = whereTdm47(d, 1);
    assert.equal(`${list}:${entry.why}`, "leftAlone:failed");
    assert.equal(entry.reason, "TDM-1 is failed, and not by the server's rule for an agent that stopped reporting. It is left failed: its owner sends it back to the queue.");
    assert.equal(d.stop, "drained", "it does not hold the run open, as before the keeper read failed tickets");
  }
  assert.equal(failedAsQuiet(quietTdm67()), true);

  // Out of starts it is not given up on either: the keeper never had it to give up.
  const spent = decide(snapshotTdm47({ failed: [failedTdm67(1, errors[0])], launches: [rowTdm47(1, "exited", 45)], starts: { [uuidTdm47(1)]: 3 } }));
  assert.deepEqual(spent.giveUp, []);
  assert.equal(whyTdm47(spent, 1), "leftAlone:failed");

  // Beside it, a quiet-failed ticket is still started and a ready one too.
  const mixed = decide(
    snapshotTdm47({
      ready: [readyTdm47(3)],
      failed: [failedTdm67(1, errors[0]), failedTdm67(2, quietTdm67("worker-2"))],
      launches: [rowTdm47(1, "exited"), rowTdm47(2, "exited")],
      starts: { [uuidTdm47(1)]: 1, [uuidTdm47(2)]: 1 },
    })
  );
  assert.deepEqual(refsTdm47(mixed.startAgain), ["TDM-2"]);
  assert.deepEqual(refsTdm47(mixed.start), ["TDM-3"]);
  assert.equal(whyTdm47(mixed, 1), "leftAlone:failed");

  // A snapshot with no failed tickets is decided as before.
  assert.equal(decide(snapshotTdm47({})).stop, "drained");
});

// ── TDM-102: room on the machine ─────────────────────────────────────────────

/** The machine with `freeMb` free and `loadPerCore`, a room of 2048 MB kept free and load 1.0 per core (tighter than DEFAULT_ROOM's load), and a 1.5 GB claude worker. */
const roomTdm102 = (freeMb: number, loadPerCore = 0.3, workerMb: Record<string, number> = { claude: 1536 }): KeepRoom => ({
  freeMb,
  loadPerCore,
  room: { minFreeMb: 2048, maxLoadPerCore: 1.0 },
  workerMb,
});

test("TDM-102 1 GB free and a 1.5 GB worker: the ticket waits for room, with the numbers", () => {
  const d = decide(snapshotTdm47({ ready: [readyTdm47(1)], room: roomTdm102(1024) }));
  assert.deepEqual(d.start, []);
  const { list, entry } = whereTdm47(d, 1);
  assert.equal(`${list}:${entry.why}`, "leftAlone:no_room_machine");
  assert.equal(entry.reason, "TDM-1 is waiting for room: 1.0 GB free, needs 1.5 GB and keeps 2.0 GB free.");
  assert.deepEqual(entry.room, { freeMb: 1024, needMb: 1536, plannedMb: 0, minFreeMb: 2048, loadPerCore: 0.3, maxLoadPerCore: 1, short: "memory", harness: "claude" });
  assert.equal(d.stop, undefined, "a ticket waiting for room holds the run open");
});

test("TDM-102 8 GB free: the ticket starts, and the starts of one tick share the memory", () => {
  const one = decide(snapshotTdm47({ ready: [readyTdm47(1)], room: roomTdm102(8192) }));
  assert.equal(whyTdm47(one, 1), "start:ready");

  // 8192 - 2048 kept free leaves 6144: four 1.5 GB workers fit, a fifth does not. maxProcesses is raised out of the way.
  const many = decide(snapshotTdm47({ ready: [1, 2, 3, 4, 5].map((n) => readyTdm47(n)), maxProcesses: 9, room: roomTdm102(8192) }));
  assert.deepEqual(refsTdm47(many.start), ["TDM-1", "TDM-2", "TDM-3", "TDM-4"]);
  assert.equal(whyTdm47(many, 5), "leftAlone:no_room_machine");
  assert.equal(whereTdm47(many, 5).entry.room?.plannedMb, 6144);
});

test("TDM-102 load past the cap waits, with memory to spare", () => {
  const d = decide(snapshotTdm47({ ready: [readyTdm47(1)], room: roomTdm102(16_384, 1.4) }));
  const { entry } = whereTdm47(d, 1);
  assert.equal(entry.why, "no_room_machine");
  assert.equal(entry.room?.short, "load");
  assert.equal(entry.reason, "TDM-1 is waiting for room: load 1.40 per core, and the cap is 1.00.");
  // At the cap is still room.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ready: [readyTdm47(1)], room: roomTdm102(16_384, 1.0) })), 1), "start:ready");
});

test("TDM-110 the default room allows a load of 2.0 per core: 1.5 per core starts, 2.5 waits", () => {
  assert.deepEqual(DEFAULT_ROOM, { minFreeMb: 2048, maxLoadPerCore: 2.0 });
  const room = (loadPerCore: number): KeepRoom => ({ freeMb: 16_384, loadPerCore, room: { ...DEFAULT_ROOM }, workerMb: { claude: 1536 } });
  assert.equal(whyTdm47(decide(snapshotTdm47({ ready: [readyTdm47(1)], room: room(1.5) })), 1), "start:ready");
  assert.equal(whyTdm47(decide(snapshotTdm47({ ready: [readyTdm47(1)], room: room(2.0) })), 1), "start:ready", "at the cap is still room");
  const busy = decide(snapshotTdm47({ ready: [readyTdm47(1)], room: room(2.5) }));
  const { entry } = whereTdm47(busy, 1);
  assert.equal(entry.why, "no_room_machine");
  assert.equal(entry.room?.short, "load");
  assert.equal(entry.reason, "TDM-1 is waiting for room: load 2.50 per core, and the cap is 2.00.");
});

test("TDM-102 the count is checked first, a restart waits for room too, and each ticket's harness has its own size", () => {
  // At maxProcesses the answer is still `no_room`, whatever the machine has.
  const full = decide(snapshotTdm47({ ready: [readyTdm47(1)], maxProcesses: 1, launches: [rowTdm47({ kind: "epic", epicId: EPIC_TDM47 }, "running")], room: roomTdm102(512) }));
  assert.equal(whyTdm47(full, 1), "leftAlone:no_room");

  // A ticket left executing by a dead worker waits for room like a ready one.
  const restart = decide(snapshotTdm47({ inFlight: [flightTdm47(1, 40)], launches: [rowTdm47(1, "exited")], starts: { [uuidTdm47(1)]: 1 }, room: roomTdm102(1024) }));
  assert.equal(whyTdm47(restart, 1), "leftAlone:no_room_machine");

  // A codex ticket is sized by codex's lines; a harness with none is DEFAULT_WORKER_MB (1500).
  const sizes = { claude: 4096, codex: 500 };
  const mixed = decide(snapshotTdm47({ ready: [readyTdm47(1), readyTdm47(2, { body: "Agent: codex\n\nSurface: x.ts" }), readyTdm47(3, { body: "Agent: opencode" })], room: roomTdm102(4000, 0.1, sizes) }));
  assert.equal(whyTdm47(mixed, 1), "leftAlone:no_room_machine");
  assert.equal(whyTdm47(mixed, 2), "start:ready");
  assert.equal(whereTdm47(mixed, 3).entry.room?.needMb, DEFAULT_WORKER_MB);

  // No `room` in the snapshot: only the count limits, as before.
  assert.equal(whyTdm47(decide(snapshotTdm47({ ready: [readyTdm47(1)] })), 1), "start:ready");
});

test("TDM-102 expected sizes, the room check and vm_stat", () => {
  const line = (harness: string, peakRssMb: number, kind: UsageLine["kind"] = "task", samples = 4) => ({ harness, peakRssMb, kind, samples }) as UsageLine;
  const sizes = workerSizes([line("claude", 1000), line("claude", 3000), line("claude", 2000), line("Codex", 800), line("codex", 1200), line("claude", 9000, "keeper"), line("codex", 99_999, "task", 0)]);
  assert.deepEqual(sizes, { claude: 2000, codex: 1000 }, "the median of sampled worker lines, by harness in lower case");
  assert.equal(workerMbFor("claude", sizes, 700), 2000);
  assert.equal(workerMbFor("opencode", sizes, 700), 700, "memoryMb when no line is for the harness");
  assert.equal(workerMbFor("opencode", sizes), DEFAULT_WORKER_MB);

  assert.equal(roomCheck({ freeMb: 3584, loadPerCore: 0 }, { minFreeMb: 2048, maxLoadPerCore: 1 }, 1536).ok, true, "exactly minFreeMb left is room");
  assert.equal(roomCheck({ freeMb: 3583, loadPerCore: 0 }, { minFreeMb: 2048, maxLoadPerCore: 1 }, 1536).ok, false);

  const vm = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                    37676.",
    "Pages active:                                 452943.",
    "Pages inactive:                               431790.",
    "Pages speculative:                             20585.",
    "Pages wired down:                             196783.",
  ].join("\n");
  assert.equal(parseVmStat(vm), ((37676 + 431790 + 20585) * 16384) / 1048576);
  assert.equal(parseVmStat("not vm_stat"), undefined);
  const mac = readMachine({ platform: "darwin", vmStat: () => vm, freemem: () => 1, loadavg: () => [5, 1, 1], cores: () => 10 });
  assert.equal(mac.source, "vm_stat");
  assert.equal(mac.loadPerCore, 0.5);
  const fallback = readMachine({ platform: "darwin", vmStat: () => undefined, freemem: () => 2 * 1048576, loadavg: () => [1], cores: () => 2 });
  assert.deepEqual([fallback.source, fallback.freeMb], ["os.freemem", 2]);
  assert.equal(readMachine({ platform: "linux", vmStat: () => vm, freemem: () => 1048576, loadavg: () => [0], cores: () => 1 }).source, "os.freemem");
});
