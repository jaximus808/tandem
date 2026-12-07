/**
 * The runtime view (TDM-105): each launched worker's Fleet row or card shows
 * its memory and CPU now, a worker near its limit is drawn in the warning
 * colour, and the line under the Fleet heading shows the machine's room.
 *
 * Nothing here reads the machine or the data dir: the usage, the limits and
 * the room are built by hand, and readRoom is handed a fake node:os.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Launch } from "../src/launch/spawn.js";
import { fleetOf, launchViews } from "../src/pane/fleet.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState } from "../src/pane/keys.js";
import { cpuTone, createUsageReads, harnessLimits, memoryTone, nearLimit, paintUsage, readRoom, roomTexts, usageWords, type PaneLaunchUsage, type PaneRoom } from "../src/pane/room.js";
import { painter } from "../src/pane/theme.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";

const RV_NOW = Date.parse("2026-12-06T12:00:00Z");
const RV_CODE = "RUNVIEW1";
const rvAgo = (min: number) => new Date(RV_NOW - min * 60_000).toISOString();
const rvStrip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const rvWidth = (s: string) => [...rvStrip(s)].length;

function rvLaunch(n: number, harness: string, pid: number): Launch {
  return {
    name: `tdm-${n}-${harness}-ab${n}`,
    for: { kind: "task", taskId: `rv-${n}`, ticketId: `TDM-${n}` },
    harness,
    pid,
    parentAgentId: "p",
    depth: 1,
    cwd: "/Users/owner/work/tandem",
    launcherPid: 4100,
    startedAt: rvAgo(9),
    exitCode: null,
    status: "running",
    alive: true,
  } as Launch;
}

/**
 * Two launched workers: `rv-worker-21` registered and holds TDM-21 (its
 * process is on its card's bottom border), and the process for TDM-22 has no
 * agent yet (a row of its own under the cards).
 */
function rvState(o: { usage?: Record<string, PaneLaunchUsage>; room?: PaneRoom } = {}): PaneState {
  const agents = [
    { id: "p", name: "rv-planner", role: "planner", model: "claude-opus-5-5", registeredAt: rvAgo(40), lastActivityAt: rvAgo(1) },
    { id: "w21", name: "rv-worker-21", role: "executor", parentAgentId: "p", model: "claude-opus-5-5", registeredAt: rvAgo(8) },
  ];
  const epics = [{ id: "rv-e", title: "Runtime", state: "approved", counts: {}, drained: false }];
  const tasks = [21, 22].map((n) => ({
    id: `rv-${n}`,
    ticketId: `TDM-${n}`,
    ticket: n,
    state: n === 21 ? "executing" : "approved",
    createdAt: rvAgo(60),
    updatedAt: rvAgo(2),
    proposedBy: "p",
    ...(n === 21 ? { claimedBy: "rv-worker-21" } : {}),
    payload: {
      title: `Runtime ticket ${n}`,
      epicId: "rv-e",
      ...(n === 21 ? { claim: { at: rvAgo(7), generation: 1 }, progress: [{ at: rvAgo(3), agent: "rv-worker-21", note: "step one" }] } : {}),
    },
  }));
  const working = [{ taskId: "rv-21", ticketId: "TDM-21", title: "Runtime ticket 21", holder: "rv-worker-21", minutesHeld: 7, lastProgress: "step one", stalled: false }];
  return {
    canvas: { name: "Runtime view", code: RV_CODE, url: "" },
    code: RV_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: new Date(RV_NOW).toISOString(),
    fleet: fleetOf({ agents }, tasks, []),
    launches: [rvLaunch(21, "claude", 5101), rvLaunch(22, "codex", 5102)],
    ...(o.usage ? { launchUsage: o.usage } : {}),
    ...(o.room ? { room: o.room } : {}),
  } as PaneState;
}

const RV_USAGE: Record<string, PaneLaunchUsage> = {
  "tdm-21-claude-ab21": { rssMb: 1331, peakRssMb: 1400, cpuPct: 42, wallSec: 540 },
  "tdm-22-codex-ab22": { rssMb: 640, peakRssMb: 700, cpuPct: 7.4, wallSec: 540 },
};
const RV_ROOM: PaneRoom = { freeMb: 6.2 * 1024, loadPerCore: 0.43, running: 2, max: 3 };

function rvFrame(state: PaneState, width: number, color: false | "16" = false): string[] {
  const ui = withState({ ...withState(initialUi(), state), section: "working" }, state);
  return renderFrame(state, ui, { width, height: 40, color, frames: true, now: RV_NOW });
}

test("two launched workers: memory, CPU and the room line appear and fit an 80-column pane", () => {
  const state = rvState({ usage: RV_USAGE, room: RV_ROOM });
  const lines = rvFrame(state, 80);
  for (const l of lines) assert.ok(rvWidth(l) <= 80, `wider than 80 (${rvWidth(l)}): ${JSON.stringify(rvStrip(l))}`);
  const text = lines.map(rvStrip).join("\n");
  assert.match(text, /1\.3 GB {2}42%/, "the carded worker's memory and CPU, on its card");
  assert.match(text, /640 MB {2}7%/, "the uncarded worker's memory and CPU, on its row");
  assert.match(text, /room 6\.2 GB free · load 0\.4\/core · 2 of 3 running/, "the room line");
  // The room line sits right under the Fleet heading.
  const plain = lines.map(rvStrip);
  const head = plain.findIndex((l) => /Fleet/.test(l) && /launched/.test(l));
  assert.ok(head >= 0, "the Fleet heading is drawn");
  assert.match(plain[head + 1], /room 6\.2 GB free/);
  // The pane-words rule: none of the room words or usage words address the reader.
  for (const t of [...roomTexts(RV_ROOM), usageWords(RV_USAGE["tdm-21-claude-ab21"])]) assert.doesNotMatch(t, /\b(you|your|what|where|why)\b/i);
});

test("narrower panes keep the usage before the harness and shorten the room line", () => {
  const state = rvState({ usage: RV_USAGE, room: RV_ROOM });
  for (const width of [60, 48]) {
    const lines = rvFrame(state, width);
    for (const l of lines) assert.ok(rvWidth(l) <= width, `${width}: wider (${rvWidth(l)}): ${JSON.stringify(rvStrip(l))}`);
    const text = lines.map(rvStrip).join("\n");
    assert.match(text, /640 MB {2}7%/, `${width}: the row keeps its usage`);
    assert.match(text, /6\.2 GB free/, `${width}: the room's free memory stays`);
  }
});

test("a state with no usage and no room draws what it drew before", () => {
  const before = rvState();
  const lines = rvFrame(before, 80).map(rvStrip).join("\n");
  assert.doesNotMatch(lines, /room |GB|MB/);
  assert.ok(launchViews(before).every((v) => !v.usage));
});

test("a worker near its memory limit is drawn in the warning colour; no limit is never near", () => {
  const near: PaneLaunchUsage = { rssMb: 3800, peakRssMb: 3900, cpuPct: 90, wallSec: 60, limit: { memoryMb: 4096 } };
  const far: PaneLaunchUsage = { rssMb: 1000, peakRssMb: 1000, cpuPct: 5, wallSec: 60, limit: { memoryMb: 4096 } };
  const none: PaneLaunchUsage = { rssMb: 64_000, peakRssMb: 64_000, cpuPct: 400, wallSec: 99_999 };
  assert.equal(nearLimit(near), true);
  assert.equal(nearLimit(far), false);
  assert.equal(nearLimit(none), false, "no limit: never near");
  assert.equal(nearLimit({ rssMb: 10, peakRssMb: 10, wallSec: 28 * 60, limit: { wallMinutes: 30 } }), true, "near the wall-time limit");

  const warn = "\x1b[33m"; // the warning colour at 16 colours (theme.ts `yellow`)
  const rowOf = (u: PaneLaunchUsage) => rvFrame(rvState({ usage: { "tdm-22-codex-ab22": u }, room: RV_ROOM }), 80, "16").find((l) => rvStrip(l).includes("TDM-22")) ?? "";
  const nearRow = rowOf(near);
  assert.ok(nearRow.includes(`${warn}3.7 GB`) && nearRow.includes(`${warn}90%`), `the near worker's memory and CPU in the warning colour: ${JSON.stringify(nearRow)}`);
  const farRow = rowOf(far);
  assert.ok(!farRow.includes(`${warn}1000 MB`), "the far worker is not");
});

test("readRoom reads free memory and load per core; harnessLimits reads limits by shape", () => {
  const room = readRoom([rvLaunch(1, "claude", 1), { ...rvLaunch(2, "codex", 2), alive: false } as Launch], 3, { freemem: () => 2 * 1024 ** 3, loadavg: () => [4, 3, 2], cores: () => 8 });
  assert.deepEqual(room, { freeMb: 2048, loadPerCore: 0.5, running: 1, max: 3 });
  assert.equal(roomTexts(room)[0], "room 2.0 GB free · load 0.5/core · 1 of 3 running");

  assert.equal(harnessLimits({ harnesses: new Map(), maxProcesses: 3 }, "claude"), undefined, "no limits: none");
  const h = { limits: { memoryMb: 4096, wallMinutes: 60 }, harnesses: new Map([["codex", { command: "codex", args: [], limits: { memoryMb: 2048 } }]]) };
  assert.deepEqual(harnessLimits(h, "claude"), { memoryMb: 4096, wallMinutes: 60 });
  assert.deepEqual(harnessLimits(h, "codex"), { memoryMb: 2048, wallMinutes: 60 });
});

test("CPU is the share over the last sampled interval", () => {
  const reads = createUsageReads();
  const first = reads.read(new Map([["w", { peakRssMb: 100, rssMb: 100, cpuSec: 10, wallSec: 20 }]]));
  assert.equal(first.w.cpuPct, 50, "first sample: the run's average");
  const second = reads.read(new Map([["w", { peakRssMb: 100, rssMb: 100, cpuSec: 14, wallSec: 25 }]]));
  assert.equal(second.w.cpuPct, 80, "4 s of CPU over 5 s");
  const same = reads.read(new Map([["w", { peakRssMb: 100, rssMb: 100, cpuSec: 14, wallSec: 25 }]]));
  assert.equal(same.w.cpuPct, 80, "the same sample keeps its percent");
});

test("memory and CPU each carry a colour: green, yellow, red", () => {
  const u = (rssMb: number, limit?: number): PaneLaunchUsage => ({ rssMb, peakRssMb: rssMb, wallSec: 60, ...(limit ? { limit: { memoryMb: limit } } : {}) });
  // With a limit: by its share of the limit.
  assert.equal(memoryTone(u(1000, 4096)), "green");
  assert.equal(memoryTone(u(2900, 4096)), "yellow", "70% of the limit");
  assert.equal(memoryTone(u(4096, 4096)), "failed", "at the limit");
  // With none: by size.
  assert.equal(memoryTone(u(473)), "green");
  assert.equal(memoryTone(u(1024)), "yellow");
  assert.equal(memoryTone(u(3072)), "failed");
  // An ended worker's peak is what is coloured.
  assert.equal(memoryTone({ peakRssMb: 1500, wallSec: 60 }), "yellow");
  assert.equal(cpuTone(10), "green");
  assert.equal(cpuTone(50), "yellow");
  assert.equal(cpuTone(100), "failed");
  assert.equal(cpuTone(240), "failed");

  // Painted: each word in its own colour, the words themselves unchanged.
  const paint = painter("16");
  const painted = paintUsage({ rssMb: 473, peakRssMb: 473, cpuPct: 120, wallSec: 60 }, paint);
  assert.equal(rvStrip(painted), "473 MB  120%");
  assert.ok(painted.includes("\x1b[32m473 MB") && painted.includes("\x1b[1;31m120%"), JSON.stringify(painted));

  // A card's footer keeps the usage colours apart from the rest of its line.
  const row = rvFrame(rvState({ usage: { "tdm-22-codex-ab22": { rssMb: 473, peakRssMb: 473, cpuPct: 10, wallSec: 60 } }, room: RV_ROOM }), 80, "16").find((l) => rvStrip(l).includes("473 MB")) ?? "";
  assert.ok(row.includes("\x1b[32m473 MB") && row.includes("\x1b[32m10%"), `the usage in green: ${JSON.stringify(row)}`);
});
