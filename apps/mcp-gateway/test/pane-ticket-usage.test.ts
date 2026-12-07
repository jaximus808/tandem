/**
 * A held ticket's full view shows its worker's memory and CPU (TDM-125): one
 * line under HELD BY's holder, with the launched process's name and its usage
 * in room.ts `paintUsage` colours. An ended process shows its peak memory; a
 * ticket held by a session that was not launched has no such line.
 *
 * Nothing here reads the machine or the data dir: the launches and their
 * usage are built by hand.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Launch } from "../src/launch/spawn.js";
import { fleetOf, ticketLaunch } from "../src/pane/fleet.js";
import { renderPane } from "../src/pane/render.js";
import { paintUsage, type PaneLaunchUsage } from "../src/pane/room.js";
import { painter } from "../src/pane/theme.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";
import { paneTicketRead } from "./pane-fixtures.js";

const TU_NOW = Date.parse("2026-12-07T09:00:00Z");
const TU_CODE = "TKUSAGE1";
const tuAgo = (min: number) => new Date(TU_NOW - min * 60_000).toISOString();
const tuStrip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const tuWidth = (s: string) => [...tuStrip(s)].length;

/** The process launched for TDM-n; `ended` makes it one that exited 4 minutes ago. */
function tuLaunch(n: number, ended = false): Launch {
  return {
    name: `tdm-${n}-claude-bd${n}`,
    for: { kind: "task", taskId: `tu-${n}`, ticketId: `TDM-${n}` },
    harness: "claude",
    pid: 6100 + n,
    parentAgentId: "tu-p",
    depth: 1,
    cwd: "/Users/owner/work/tandem",
    launcherPid: 4100,
    startedAt: tuAgo(12),
    exitCode: ended ? 1 : null,
    status: ended ? "exited" : "running",
    ...(ended ? { endedAt: tuAgo(4) } : {}),
    alive: !ended,
  } as Launch;
}

/**
 * Three executing tickets: TDM-9 held by the launched worker `tu-worker-9`
 * (its process alive, or ended), TDM-10 by `tu-worker-10` whose process has
 * no usage read yet, and TDM-11 by a session nobody launched.
 */
function tuState(o: { ended?: boolean; usage?: Record<string, PaneLaunchUsage> } = {}): PaneState {
  const agents = [
    { id: "tu-p", name: "tu-planner", role: "planner", model: "claude-opus-5-5", registeredAt: tuAgo(60), lastActivityAt: tuAgo(1) },
    { id: "tu-w9", name: "tu-worker-9", role: "executor", parentAgentId: "tu-p", model: "claude-opus-5-5", registeredAt: tuAgo(11) },
    { id: "tu-w10", name: "tu-worker-10", role: "executor", parentAgentId: "tu-p", model: "claude-opus-5-5", registeredAt: tuAgo(11) },
    { id: "tu-s", name: "owner-session", role: "executor", model: "claude-opus-5-5", registeredAt: tuAgo(30) },
  ];
  const holders: Record<number, string> = { 9: "tu-worker-9", 10: "tu-worker-10", 11: "owner-session" };
  const epics = [{ id: "tu-e", title: "Ticket usage", state: "approved", counts: {}, drained: false }];
  const tasks = [9, 10, 11].map((n) => ({
    id: `tu-${n}`,
    ticketId: `TDM-${n}`,
    ticket: n,
    state: "executing",
    createdAt: tuAgo(60),
    updatedAt: tuAgo(2),
    proposedBy: "tu-p",
    claimedBy: holders[n],
    payload: { title: `Ticket usage ${n}`, epicId: "tu-e", claim: { at: tuAgo(10), generation: 1 }, progress: [{ at: tuAgo(3), agent: holders[n], note: "step one" }] },
  }));
  const working = [9, 10, 11].map((n) => ({ taskId: `tu-${n}`, ticketId: `TDM-${n}`, title: `Ticket usage ${n}`, holder: holders[n], minutesHeld: 10, lastProgress: "step one", stalled: false }));
  return {
    canvas: { name: "Ticket usage", code: TU_CODE, url: "" },
    code: TU_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: new Date(TU_NOW).toISOString(),
    fleet: fleetOf({ agents }, tasks, []),
    launches: [tuLaunch(9, o.ended), tuLaunch(10)],
    ...(o.usage ? { launchUsage: o.usage } : {}),
  } as PaneState;
}

const TU_LIVE: PaneLaunchUsage = { rssMb: 473, peakRssMb: 520, cpuPct: 10, wallSec: 720 };
/** Read from usage.jsonl after it ended: no memory now, and the CPU is the run's average. */
const TU_ENDED: PaneLaunchUsage = { peakRssMb: 1331, cpuPct: 37, wallSec: 480 };

/** TDM-n open in full on the Board. */
function tuOpen(state: PaneState, n: number, width: number, color: false | "16" = false): string[] {
  const read = paneTicketRead({ id: `tu-${n}`, ticketId: `TDM-${n}`, title: `Ticket usage ${n}`, state: "executing", result: undefined, epic: { id: "tu-e", title: "Ticket usage" } });
  return renderPane(state, { width, height: 200, section: "board", color, now: TU_NOW, board: { open: { id: `tu-${n}`, read } } });
}

/** The HELD BY block's lines, plain: from its label to the blank line that ends it. */
function heldBlock(lines: string[]): string[] {
  const plain = lines.map(tuStrip);
  const at = plain.findIndex((l) => /HELD BY/.test(l));
  assert.ok(at >= 0, "the HELD BY block is drawn");
  const end = plain.findIndex((l, i) => i > at && /│\s*$/.test(l));
  return plain.slice(at, end < 0 ? undefined : end);
}

test("a ticket held by a live launched worker: its process and usage under the holder", () => {
  const state = tuState({ usage: { "tdm-9-claude-bd9": TU_LIVE } });
  const held = heldBlock(tuOpen(state, 9, 100));
  assert.match(held[1], /tu-worker-9 for 10m/, "the holder first");
  assert.match(held[2], /tdm-9-claude-bd9 {2}473 MB {2}10%/, "then its process, memory and CPU");
});

test("at 16 colours the memory and the CPU each keep their own colour", () => {
  const state = tuState({ usage: { "tdm-9-claude-bd9": TU_LIVE } });
  const lines = tuOpen(state, 9, 100, "16");
  const painted = paintUsage(TU_LIVE, painter("16"));
  assert.notEqual(painted, tuStrip(painted), "paintUsage paints at 16 colours");
  const line = lines.find((l) => tuStrip(l).includes("tdm-9-claude-bd9"));
  assert.ok(line, "the process line is drawn");
  assert.ok(line.includes(painted), "the usage is painted as the Fleet paints it");
});

test("an ended process shows its peak memory, not a CPU share", () => {
  const state = tuState({ ended: true, usage: { "tdm-9-claude-bd9": TU_ENDED } });
  const held = heldBlock(tuOpen(state, 9, 100));
  assert.match(held[2], /tdm-9-claude-bd9 {2}ended · peak 1\.3 GB\s*$/);
  assert.doesNotMatch(held.join("\n"), /%/);
});

test("no line for a session that was not launched, nor for a launch with no usage read yet", () => {
  const state = tuState({ usage: { "tdm-9-claude-bd9": TU_LIVE } });
  for (const n of [10, 11]) {
    const held = heldBlock(tuOpen(state, n, 100));
    assert.doesNotMatch(held.join("\n"), /MB|GB|tdm-\d+-claude/, `TDM-${n}: no process line`);
  }
  assert.equal(ticketLaunch(state, "tu-11", "owner-session"), undefined);
  assert.equal(ticketLaunch(tuState(), "tu-9", "tu-worker-9"), undefined, "no usage read at all: none");
});

test("a launch the board proves is another agent than the holder is not the holder's", () => {
  const state = tuState({ usage: { "tdm-9-claude-bd9": TU_LIVE } });
  assert.equal(ticketLaunch(state, "tu-9", "tu-worker-9")?.name, "tdm-9-claude-bd9");
  assert.equal(ticketLaunch(state, "tu-9", "owner-session"), undefined);
});

test("the full view still fits its width, and a narrow one keeps the usage before the name", () => {
  for (const ended of [false, true]) {
    const state = tuState({ ended, usage: { "tdm-9-claude-bd9": ended ? TU_ENDED : TU_LIVE } });
    for (const width of [120, 80, 48, 36]) {
      const lines = tuOpen(state, 9, width);
      for (const l of lines) assert.ok(tuWidth(l) <= width, `${width}: wider (${tuWidth(l)}): ${JSON.stringify(tuStrip(l))}`);
      assert.match(lines.map(tuStrip).join("\n"), ended ? /peak 1\.3 GB/ : /473 MB {2}10%/, `${width}: the usage stays`);
    }
  }
});
