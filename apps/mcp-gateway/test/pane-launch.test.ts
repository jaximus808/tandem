/**
 * Launched processes in the pane's Fleet: a process on its agent's card, a
 * process with no card as a row of its own, the tail of its log, and stop.
 *
 * Nothing here starts or signals a process. The Fleet is drawn from `Launch`
 * rows built by hand; the one test that goes through launch/spawn.ts's reader
 * writes a state.json of ended rows only (no pid is probed) into a temp data
 * dir; and stop goes through a fake that records what it was asked.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PANE_LAUNCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "pane-launch-"));
process.env.TANDEM_DATA_DIR = PANE_LAUNCH_DATA;
after(() => fs.rmSync(PANE_LAUNCH_DATA, { recursive: true, force: true }));

import type { Launch, StopResult } from "../src/launch/spawn.js";
import { cleanLogLines, fleetOf, fleetPicks, launchLogLines, launchPickKey, launchViews, renderFleet, LAUNCH_LOG_LINES } from "../src/pane/fleet.js";
import { createLaunchReads, launchIo, readLogTail, renderFrame, stopLaunchFromPane, type LaunchIo } from "../src/pane/index.js";
import { initialUi, KEYMAPS, LAUNCH_LOG_KEYS, launchTarget, reduceKey, switchedUi, withState, type PaneIntent, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";
import { painter } from "../src/pane/theme.js";

const PANE_LAUNCH_NOW = Date.parse("2026-12-02T12:00:00Z");
const PANE_LAUNCH_CODE = "LAUNCH01";
const paneLaunchAgo = (min: number) => new Date(PANE_LAUNCH_NOW - min * 60_000).toISOString();
const paneLaunchStrip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const paneLaunchWidth = (s: string) => [...paneLaunchStrip(s)].length;
/** Escape as Node really sends it (pane-escape.test.ts). */
const PANE_LAUNCH_ESC: PaneKey = { name: "escape", meta: true };
const paneLaunchKey = (ch: string): PaneKey => (/^[A-Z]$/.test(ch) ? { name: ch.toLowerCase(), sequence: ch, shift: true } : { name: ch, sequence: ch });

type PaneLaunchAgent = { id: string; name: string; role: string; model?: string; parentAgentId?: string; registeredAt: string; lastActivityAt?: string };
type PaneLaunchTask = { n: number; state: string; holder?: string; stalled?: boolean; worked?: string; epicId?: string };

/** One launched process's row, as `readLaunches` gives it. Running under the planner `p` unless said otherwise. */
function paneLaunchRow(o: Partial<Launch> & { name: string; for: Launch["for"]; harness: string }): Launch {
  const status = o.status ?? "running";
  return {
    pid: 4242,
    parentAgentId: "p",
    depth: 1,
    cwd: "/Users/owner/work/tandem",
    launcherPid: 4100,
    startedAt: paneLaunchAgo(7),
    exitCode: null,
    ...o,
    status,
    alive: o.alive ?? status !== "exited",
  };
}

const paneLaunchFor = (n: number): Launch["for"] => ({ kind: "task", taskId: `lt-${n}`, ticketId: `TDM-${n}` });

/**
 * A board: the planner `launch-planner` (id `p`), the agents given, and the
 * tickets given under one epic `le-1`. A ticket with a `holder` is claimed by
 * it (executing: a row of Working); `worked` names an agent that left a
 * progress note on it without holding it now.
 */
function paneLaunchState(o: { agents?: PaneLaunchAgent[]; tasks?: PaneLaunchTask[]; launches?: Launch[] } = {}): PaneState {
  const agents: PaneLaunchAgent[] = [{ id: "p", name: "launch-planner", role: "planner", model: "claude-opus-5-5", registeredAt: paneLaunchAgo(40), lastActivityAt: paneLaunchAgo(1) }, ...(o.agents ?? [])];
  const epics = [{ id: "le-1", title: "Launch agents", state: "approved", counts: {}, drained: false }];
  const tasks = (o.tasks ?? []).map((t) => ({
    id: `lt-${t.n}`,
    ticketId: `TDM-${t.n}`,
    ticket: t.n,
    state: t.state,
    createdAt: paneLaunchAgo(60),
    updatedAt: paneLaunchAgo(2),
    proposedBy: "p",
    ...(t.holder ? { claimedBy: t.holder } : {}),
    payload: {
      title: `Launch ticket ${t.n}`,
      epicId: t.epicId ?? "le-1",
      ...(t.holder ? { claim: { at: paneLaunchAgo(5), generation: 1 } } : {}),
      ...(t.holder || t.worked ? { progress: [{ at: paneLaunchAgo(3), agent: t.holder ?? t.worked, note: `step for ${t.n}` }] } : {}),
    },
  }));
  const working = (o.tasks ?? [])
    .filter((t) => t.holder && t.state === "executing")
    .map((t) => ({ taskId: `lt-${t.n}`, ticketId: `TDM-${t.n}`, title: `Launch ticket ${t.n}`, holder: t.holder as string, minutesHeld: 5, lastProgress: `step for ${t.n}`, stalled: !!t.stalled }));
  return {
    canvas: { name: "Launch demo", code: PANE_LAUNCH_CODE, url: "" },
    code: PANE_LAUNCH_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: new Date(PANE_LAUNCH_NOW).toISOString(),
    fleet: fleetOf({ agents }, tasks, []),
    ...(o.launches ? { launches: o.launches } : {}),
  };
}

const paneLaunchWorker = (id: string, name: string, registeredMinAgo: number, model?: string): PaneLaunchAgent => ({ id, name, role: "executor", parentAgentId: "p", registeredAt: paneLaunchAgo(registeredMinAgo), ...(model ? { model } : {}) });

/**
 * The realistic board: a codex worker alive on TDM-12, a claude worker that
 * exited with its claim on TDM-13 still open, and a process for TDM-14 still
 * starting (no pid, no agent yet).
 */
function paneLaunchBusy(): PaneState {
  return paneLaunchState({
    agents: [paneLaunchWorker("w12", "worker-twelve", 6, "gpt-5-codex"), paneLaunchWorker("w13", "worker-thirteen", 11, "claude-sonnet-5-5")],
    tasks: [
      { n: 12, state: "executing", holder: "worker-twelve" },
      { n: 13, state: "executing", holder: "worker-thirteen", stalled: true },
      { n: 14, state: "approved" },
    ],
    launches: [
      paneLaunchRow({ name: "tdm-14-claude-9c1e", for: paneLaunchFor(14), harness: "claude", pid: null, status: "starting", startedAt: new Date(PANE_LAUNCH_NOW - 4000).toISOString() }),
      paneLaunchRow({ name: "tdm-12-codex-3f9a", for: paneLaunchFor(12), harness: "codex", model: "gpt-5-codex", startedAt: paneLaunchAgo(7) }),
      paneLaunchRow({ name: "tdm-13-claude-51be", for: paneLaunchFor(13), harness: "claude", model: "claude-sonnet-5-5", pid: 4190, status: "exited", exitCode: 1, startedAt: paneLaunchAgo(12), endedAt: paneLaunchAgo(8) }),
    ],
  });
}

/** The live screen's frame with the Fleet focused, as plain lines. */
function paneLaunchFrame(state: PaneState, o: { width: number; height?: number; ui?: PaneUi; color?: false | "16"; log?: Parameters<typeof renderFrame>[2]["launchLog"] }): { lines: string[]; ui: PaneUi } {
  const ui = o.ui ?? withState({ ...withState(initialUi(), state), section: "working" }, state);
  const lines = renderFrame(state, ui, { width: o.width, height: o.height ?? 36, color: o.color ?? false, frames: true, now: PANE_LAUNCH_NOW, ...(o.log ? { launchLog: o.log } : {}) });
  return { lines, ui };
}

/** The ui with the Fleet focused and the pick named `name` selected. */
function paneLaunchSelect(state: PaneState, name: string): PaneUi {
  let ui = withState({ ...withState(initialUi(), state), section: "working" }, state);
  for (let i = 0; i < ui.fleet.length && ui.fleet[ui.selected]?.name !== name; i++) ui = reduceKey(ui, paneLaunchKey("j")).ui;
  assert.equal(ui.fleet[ui.selected]?.name, name, `no pick named ${name}`);
  return ui;
}

/** Every box border on a line closes: nothing drawn over a frame, nothing cut through one. */
function paneLaunchAssertFits(lines: string[], width: number, label: string) {
  for (const l of lines) assert.ok(paneLaunchWidth(l) <= width, `${label}: wider than ${width} (${paneLaunchWidth(l)}): ${JSON.stringify(paneLaunchStrip(l))}`);
  for (const l of lines.map(paneLaunchStrip).filter((x) => /^[│╭╰]/.test(x))) assert.equal([...l].length, width, `${label}: a framed line is not the full width: ${JSON.stringify(l)}`);
}

// ── the Fleet ───────────────────────────────────────────────────────────────

test("a board with no launches draws what it draws without the feature, at 60 and 130 columns, in every section", () => {
  const without = paneLaunchState({ agents: [paneLaunchWorker("w12", "worker-twelve", 6)], tasks: [{ n: 12, state: "executing", holder: "worker-twelve" }, { n: 14, state: "approved" }] });
  const empty: PaneState = { ...without, launches: [] };
  assert.equal("launches" in without, false, "the baseline state carries no launches at all");
  assert.deepEqual(launchViews(empty), []);
  assert.deepEqual(fleetPicks(empty), fleetPicks(without));
  assert.ok(fleetPicks(without).every((p) => !p.launch), "no pick names a launched process");
  for (const width of [60, 130]) {
    for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
      for (const color of [false, "16"] as const) {
        const frame = (s: PaneState) => {
          const ui = withState({ ...withState(initialUi(), s), section }, s);
          return renderFrame(s, ui, { width, height: 36, color, frames: true, now: PANE_LAUNCH_NOW });
        };
        assert.deepEqual(frame(empty), frame(without), `${width} columns, ${section}`);
      }
    }
    const fleet = (s: PaneState) => renderFleet(s, { width: width - 4, now: PANE_LAUNCH_NOW, paint: painter(false) });
    assert.deepEqual(fleet(empty), fleet(without));
    assert.equal("rows" in fleet(without), false, "the draw reports no launched rows");
  }
  // Nothing of the feature is on that screen: no key in the hint, no word in the heading.
  const text = paneLaunchFrame(without, { width: 130 }).lines.map(paneLaunchStrip).join("\n");
  for (const word of ["launched", "exited", "o log", "T stop", "◌", "✗"]) assert.ok(!text.includes(word), `"${word}" on a board with no launches`);
});

test("a board with no launches costs one stat per refresh and reads nothing", () => {
  const calls = { stamp: 0, read: 0, tail: 0, stop: 0 };
  const io: LaunchIo = {
    stamp: () => (calls.stamp++, undefined),
    read: () => (calls.read++, []),
    logPath: () => undefined,
    logStamp: () => undefined,
    tail: () => (calls.tail++, { ok: false, missing: true }),
    stop: (_code, name) => (calls.stop++, { stopped: false, outcome: "not_found", name, detail: "" }),
  };
  const reads = createLaunchReads(io);
  const first = reads.refresh(PANE_LAUNCH_CODE);
  for (let i = 0; i < 4; i++) assert.equal(reads.refresh(PANE_LAUNCH_CODE), first, "the same empty array each time: the caller sees no change");
  assert.deepEqual(first, []);
  assert.deepEqual(calls, { stamp: 5, read: 0, tail: 0, stop: 0 });
  // No board: not even the stat.
  assert.deepEqual(reads.refresh(undefined), []);
  assert.equal(calls.stamp, 5);
  // The real reads, on a data dir with no launches folder: no stamp, and nothing is created.
  const real = createLaunchReads(launchIo({ TANDEM_DATA_DIR: PANE_LAUNCH_DATA }));
  assert.deepEqual(real.refresh("NOLAUNCH"), []);
  assert.equal(fs.existsSync(path.join(PANE_LAUNCH_DATA, "launches")), false, "reading made no folder");
});

test("Fleet: an alive codex worker and an exited claude worker on their cards, a starting process as its own row, at 60 and 130 columns", () => {
  const state = paneLaunchBusy();
  const views = launchViews(state, { now: PANE_LAUNCH_NOW });
  assert.deepEqual(
    views.map((v) => [v.launch.name, v.card ?? null, v.word, v.problem ?? null]),
    [
      ["tdm-14-claude-9c1e", null, "starting", null],
      ["tdm-12-codex-3f9a", "worker-twelve", "alive 7m", null],
      ["tdm-13-claude-51be", "worker-thirteen", "exit 1", "exited without completing"],
    ]
  );
  for (const width of [60, 130]) {
    const { lines } = paneLaunchFrame(state, { width });
    const plain = lines.map(paneLaunchStrip);
    paneLaunchAssertFits(lines, width, `${width} columns`);
    const text = plain.join("\n");
    // The heading: what needs the owner right after the agents' count.
    assert.match(text, /Fleet {2}3 agents · 1 exited early/);
    // Each launched agent's card names its process in its bottom border, and no other card does.
    const footers = plain.filter((l) => /╰─ \S/.test(l) && !/more lines/.test(l));
    assert.equal(footers.length, 2, `two cards carry a process:\n${text}`);
    const alive = footers.find((l) => l.includes("codex"))!;
    const exited = footers.find((l) => l.includes("claude"))!;
    assert.match(alive, /╰─ codex gpt-5-codex · alive 7m ─+╯/);
    assert.match(exited, width === 130 ? /╰─ claude sonnet 5\.5 · exit 1 · exited without completing ─+╯/ : /╰─ claude · exit 1 · exited without completing ─+╯/);
    // The footer is the bottom border of that agent's own card.
    const top = (name: string) => plain.findIndex((l) => l.includes(name) && l.includes("╭─") && !l.includes("Fleet"));
    assert.ok(top("worker-twelve") >= 0 && plain.indexOf(alive) > top("worker-twelve") && plain.indexOf(alive) - top("worker-twelve") <= 13);
    assert.ok(top("worker-thirteen") >= 0 && plain.indexOf(exited) > top("worker-thirteen") && plain.indexOf(exited) < top("worker-twelve"));
    // The process with no agent yet: one row under the cards, whole.
    const row = plain.find((l) => l.includes("◌ TDM-14"))!;
    assert.ok(row, `the starting process has a row:\n${text}`);
    assert.match(row, /◌ TDM-14 {2}claude {2}starting {2}tdm-14-claude-9c1e/);
    assert.ok(plain.indexOf(row) > plain.indexOf(alive), "under the cards");
    assert.ok(!text.includes("…") || !row.includes("…"), "the row is not cut");
  }
});

test("Fleet: the exited worker's footer is in the failed tone, the alive one's is not", () => {
  const { lines } = paneLaunchFrame(paneLaunchBusy(), { width: 60, color: "16" });
  const exited = lines.find((l) => paneLaunchStrip(l).includes("exited without completing"))!;
  const alive = lines.find((l) => paneLaunchStrip(l).includes("codex gpt-5-codex · alive"))!;
  assert.ok(exited.includes("\x1b[1;31mclaude · exit 1 · exited without completing"), JSON.stringify(exited));
  assert.ok(!alive.includes("\x1b[1;31m"), JSON.stringify(alive));
});

test("Fleet: a process that died before it registered is a failed row within one refresh, on a board with no other agent", () => {
  const launches = [
    paneLaunchRow({ name: "tdm-14-codex-aa01", for: paneLaunchFor(14), harness: "codex", status: "exited", exitCode: 7, startedAt: paneLaunchAgo(2), endedAt: paneLaunchAgo(1) }),
    paneLaunchRow({ name: "tdm-15-claude-bb02", for: paneLaunchFor(15), harness: "claude", pid: null, status: "exited", startedAt: paneLaunchAgo(1), endedAt: paneLaunchAgo(1), error: "claude could not be started: spawn claude ENOENT" }),
    paneLaunchRow({ name: "tdm-16-codex-cc03", for: paneLaunchFor(16), harness: "codex", status: "exited", startedAt: paneLaunchAgo(9), endedAt: paneLaunchAgo(8) }),
    paneLaunchRow({ name: "tdm-17-codex-dd04", for: paneLaunchFor(17), harness: "codex", status: "stopping", stopRequestedAt: paneLaunchAgo(0) }),
  ];
  // No agent but a planner that has been silent for hours: the Fleet would have no card at all.
  const quiet = paneLaunchState({ tasks: [{ n: 14, state: "approved" }, { n: 15, state: "approved" }, { n: 16, state: "executing" }, { n: 17, state: "approved" }], launches });
  quiet.fleet!.agents[0].registeredAt = PANE_LAUNCH_NOW - 600 * 60_000;
  quiet.fleet!.agents[0].lastActivityAt = PANE_LAUNCH_NOW - 600 * 60_000;
  quiet.fleet!.events = quiet.fleet!.events.filter((e) => e.verb !== "registered" && e.verb !== "proposed");
  const views = launchViews(quiet, { now: PANE_LAUNCH_NOW });
  assert.deepEqual(
    views.map((v) => [v.ref, v.card ?? null, v.word, v.problem ?? null]),
    [
      ["TDM-14", null, "exit 7", "exited without claiming"],
      ["TDM-15", null, "not started", "claude could not be started: spawn claude ENOENT"],
      // The board says someone holds it, and no agent is known to be this process: only what is certain is said.
      ["TDM-16", null, "ended", "ticket still executing"],
      ["TDM-17", null, "stopping", null],
    ]
  );
  for (const width of [60, 130]) {
    const { lines } = paneLaunchFrame(quiet, { width });
    const plain = lines.map(paneLaunchStrip);
    paneLaunchAssertFits(lines, width, `${width} columns`);
    const text = plain.join("\n");
    assert.ok(!text.includes("No agent has worked on this board"), "the Fleet is not empty with a launched row");
    assert.match(text, /✗ TDM-14 {2}codex {2}exit 7 · exited without claiming/);
    assert.match(text, /✗ TDM-15 {2}claude {2}not started · claude could not be s/);
    assert.match(text, /✗ TDM-16 {2}codex {2}ended · ticket still executing/);
    assert.match(text, /◌ TDM-17 {2}codex {2}stopping/);
    assert.match(text, /3 exited early/);
  }
});

test("matching: no agent is guessed; a process whose agent cannot be told apart keeps its own row", () => {
  // Two workers launched together, both registered under the planner, neither has claimed: which is which is not known.
  const unclaimed = paneLaunchState({
    agents: [paneLaunchWorker("a", "worker-a", 1), paneLaunchWorker("b", "worker-b", 1)],
    tasks: [{ n: 21, state: "approved" }, { n: 22, state: "approved" }],
    launches: [paneLaunchRow({ name: "tdm-21-codex-0001", for: paneLaunchFor(21), harness: "codex", startedAt: paneLaunchAgo(2) }), paneLaunchRow({ name: "tdm-22-codex-0002", for: paneLaunchFor(22), harness: "codex", startedAt: paneLaunchAgo(2) })],
  });
  assert.deepEqual(launchViews(unclaimed).map((v) => v.card ?? null), [null, null]);
  // One claims its ticket: that one is matched, the other still is not.
  const claimed = paneLaunchState({
    agents: [paneLaunchWorker("a", "worker-a", 1), paneLaunchWorker("b", "worker-b", 1)],
    tasks: [{ n: 21, state: "executing", holder: "worker-a" }, { n: 22, state: "approved" }],
    launches: unclaimed.launches,
  });
  assert.deepEqual(launchViews(claimed).map((v) => v.card ?? null), ["worker-a", null]);
  // An agent that holds the ticket but registered before the process started, or under another parent, is not it.
  const before = paneLaunchState({
    agents: [paneLaunchWorker("a", "worker-a", 30)],
    tasks: [{ n: 21, state: "executing", holder: "worker-a" }],
    launches: [paneLaunchRow({ name: "tdm-21-codex-0001", for: paneLaunchFor(21), harness: "codex", startedAt: paneLaunchAgo(2) })],
  });
  assert.deepEqual(launchViews(before).map((v) => v.card ?? null), [null]);
  const stranger = paneLaunchState({
    agents: [{ ...paneLaunchWorker("a", "worker-a", 1), parentAgentId: "someone" }],
    tasks: [{ n: 21, state: "executing", holder: "worker-a" }],
    launches: before.launches,
  });
  assert.deepEqual(launchViews(stranger).map((v) => v.card ?? null), [null]);
  // A process that ended before the agent registered is not that agent's.
  const late = paneLaunchState({
    agents: [paneLaunchWorker("a", "worker-a", 1)],
    tasks: [{ n: 21, state: "executing", holder: "worker-a" }],
    launches: [paneLaunchRow({ name: "tdm-21-codex-0001", for: paneLaunchFor(21), harness: "codex", status: "exited", exitCode: 0, startedAt: paneLaunchAgo(9), endedAt: paneLaunchAgo(8) })],
  });
  assert.deepEqual(launchViews(late).map((v) => [v.card ?? null, v.problem ?? null]), [[null, "ticket still executing"]]);
});

test("matching: a child orchestrator is the one planner registered under its launcher in its life; two at once are not told apart", () => {
  const child = (id: string, name: string, min: number): PaneLaunchAgent => ({ id, name, role: "planner", parentAgentId: "p", registeredAt: paneLaunchAgo(min), lastActivityAt: paneLaunchAgo(1) });
  const epicRow = (name: string, epicId: string, title: string) => paneLaunchRow({ name, for: { kind: "epic", epicId, title }, harness: "codex", startedAt: paneLaunchAgo(4) });
  const one = paneLaunchState({ agents: [child("c1", "child-one", 3)], tasks: [{ n: 31, state: "approved" }], launches: [epicRow("epic-launch-agents-codex-e001", "le-1", "Launch agents")] });
  assert.deepEqual(launchViews(one).map((v) => [v.ref, v.card ?? null]), [['epic "Launch agents"', "child-one"]]);
  const text = paneLaunchFrame(one, { width: 60 }).lines.map(paneLaunchStrip).join("\n");
  assert.match(text, /╰─ codex · alive 4m ─+╯/);
  const two = paneLaunchState({
    agents: [child("c1", "child-one", 3), child("c2", "child-two", 3)],
    tasks: [{ n: 31, state: "approved" }, { n: 41, state: "approved", epicId: "le-2" }],
    launches: [epicRow("epic-launch-agents-codex-e001", "le-1", "Launch agents"), epicRow("epic-other-codex-e002", "le-2", "Other")],
  });
  assert.deepEqual(launchViews(two).map((v) => v.card ?? null), [null, null]);
  // Told apart once one of them has an agent of its own on a ticket of its epic.
  const told = paneLaunchState({
    agents: [child("c1", "child-one", 3), child("c2", "child-two", 3), { ...paneLaunchWorker("k", "kid", 2), parentAgentId: "c2" }],
    tasks: [{ n: 31, state: "approved" }, { n: 41, state: "executing", holder: "kid", epicId: "le-2" }],
    launches: two.launches,
  });
  assert.deepEqual(launchViews(told).map((v) => [v.launch.name, v.card ?? null]), [["epic-launch-agents-codex-e001", null], ["epic-other-codex-e002", "child-two"]]);
  // An orchestrator that ended with its epic's tickets still open says so.
  const ended = paneLaunchState({
    tasks: [{ n: 31, state: "approved" }, { n: 32, state: "done" }],
    launches: [{ ...epicRow("epic-launch-agents-codex-e001", "le-1", "Launch agents"), status: "exited", alive: false, exitCode: 0, endedAt: paneLaunchAgo(1) }],
  });
  assert.deepEqual(launchViews(ended).map((v) => [v.word, v.problem ?? null]), [["exit 0", "exited with 1 ticket open"]]);
});

test("what an ended process says: by its ticket's state and who worked it, and for how long it is shown", () => {
  const ended = (n: number, o: Partial<Launch> = {}) => paneLaunchRow({ name: `tdm-${n}-claude-000${n % 10}`, for: paneLaunchFor(n), harness: "claude", status: "exited", exitCode: 0, startedAt: paneLaunchAgo(20), endedAt: paneLaunchAgo(10), ...o });
  const state = paneLaunchState({
    agents: [paneLaunchWorker("d", "worker-done", 19), paneLaunchWorker("w", "worker-left", 19)],
    tasks: [
      { n: 51, state: "done", holder: "worker-done" },
      // Back in the queue because the owner released it or it was sent back (a lease running out
      // returns nothing: the ticket stays executing until another claim takes it over). The
      // progress note still says who worked it.
      { n: 52, state: "approved", worked: "worker-left" },
      { n: 53, state: "approved" },
      { n: 54, state: "approved" },
    ],
    launches: [
      ended(51),
      ended(52, { exitCode: null, signal: "SIGKILL" }),
      // 31 minutes ago with nothing wrong: no longer shown. Its ticket still open: shown for a day, then not.
      ended(55, { for: { kind: "task", taskId: "lt-gone" }, endedAt: paneLaunchAgo(31) }),
      ended(53, { exitCode: 2, endedAt: paneLaunchAgo(300) }),
      ended(54, { exitCode: 2, endedAt: paneLaunchAgo(25 * 60) }),
    ],
  });
  assert.deepEqual(
    launchViews(state).map((v) => [v.ref, v.card ?? null, v.word, v.problem ?? null]),
    [
      ["TDM-51", "worker-done", "exit 0", null],
      ["TDM-52", "worker-left", "ended SIGKILL", "exited without completing"],
      ["TDM-53", null, "exit 2", "exited without claiming"],
    ]
  );
  // A newer process for the same ticket answers for it: the older one's row says how it ended and no more.
  const again = paneLaunchState({
    tasks: [{ n: 53, state: "approved" }],
    launches: [paneLaunchRow({ name: "tdm-53-claude-new1", for: paneLaunchFor(53), harness: "claude", startedAt: paneLaunchAgo(1) }), ended(53, { exitCode: 2 })],
  });
  assert.deepEqual(launchViews(again, { now: PANE_LAUNCH_NOW }).map((v) => [v.launch.name, v.word, v.problem ?? null]), [["tdm-53-claude-new1", "alive 1m", null], ["tdm-53-claude-0003", "exit 2", null]]);
  // Stopped by the owner, with no exit code seen.
  const stopped = paneLaunchState({ tasks: [{ n: 53, state: "done" }], launches: [ended(53, { exitCode: null, stopRequestedAt: paneLaunchAgo(11) })] });
  assert.deepEqual(launchViews(stopped).map((v) => v.word), ["stopped"]);
});

test("Fleet: the launched rows take their room before the cards, leave one card its rows, and the selected row always stays", () => {
  const launches = Array.from({ length: 7 }, (_, i) => paneLaunchRow({ name: `tdm-${60 + i}-codex-000${i}`, for: paneLaunchFor(60 + i), harness: "codex", pid: null, status: "starting", startedAt: new Date(PANE_LAUNCH_NOW - 1000 * (i + 1)).toISOString() }));
  launches[6] = { ...launches[6], status: "exited", alive: false, exitCode: 9, endedAt: paneLaunchAgo(0) };
  const state = paneLaunchState({ tasks: Array.from({ length: 7 }, (_, i) => ({ n: 60 + i, state: "approved" })), launches });
  const draw = (o: { maxRows?: number; selected?: string; fill?: boolean }) => renderFleet(state, { width: 56, now: PANE_LAUNCH_NOW, paint: painter(false), ...o, ...(o.selected ? { view: { selected: o.selected } } : {}) });
  const rowsOf = (lines: string[]) => lines.filter((l) => /[◌✗] TDM-/.test(l));
  const free = draw({});
  assert.equal(free.rows, 7);
  assert.equal(rowsOf(free.lines).length, 4, "four rows at most");
  assert.equal(free.more, 3, "the rest are counted");
  assert.match(rowsOf(free.lines).join("\n"), /✗ TDM-66/, "the one that left its ticket open is kept, though it is the oldest");
  for (const l of free.lines) assert.equal([...l].length, 56, "every line is the full width");
  assert.equal(rowsOf(draw({ fill: true }).lines).length, 7, "the Fleet taking the screen shows them all");
  // Eight rows: the planner's card keeps three body-and-border rows... the rows take what is left of the cap.
  const tight = draw({ maxRows: 6 });
  assert.equal(rowsOf(tight.lines).length, 3);
  assert.equal(tight.lines.length, 6, "the card and the rows fill the budget and no more");
  assert.ok(tight.lines[0].startsWith("╭─"), "the card first");
  // One row of budget: the row that needs the owner, no card.
  const one = draw({ maxRows: 1 });
  assert.equal(one.lines.length, 1);
  assert.match(one.lines[0], /✗ TDM-66/);
  // The selection is kept on screen and marked.
  const sel = draw({ selected: launchPickKey("tdm-65-codex-0005") });
  assert.match(rowsOf(sel.lines).join("\n"), /› ◌ TDM-65/);
});

// ── the keys ────────────────────────────────────────────────────────────────

test("the keys were free: neither o nor T was bound in browse mode, and the log's own table closes on Esc", () => {
  // Bound now, and to nothing else: the tables name them once.
  assert.equal(typeof KEYMAPS.browse.o, "function");
  assert.equal(typeof KEYMAPS.browse.T, "function");
  assert.equal(KEYMAPS.browse.t, undefined, "lowercase t stays unbound: a stray key cannot ask to stop");
  assert.equal(KEYMAPS.browse.O, undefined);
  assert.deepEqual(Object.keys(LAUNCH_LOG_KEYS).filter((k) => ["escape", "o", "T", "j", "k", "up", "down", "G", "q"].includes(k)).sort(), ["G", "T", "down", "escape", "j", "k", "o", "q", "up"]);
  // Off a launched process they do nothing, anywhere.
  const state = paneLaunchBusy();
  for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
    const ui = withState({ ...withState(initialUi(), state), section }, state);
    for (const ch of ["o", "T"]) {
      const out = reduceKey(ui, paneLaunchKey(ch));
      assert.equal(out.intent, undefined, `${ch} in ${section}`);
      assert.equal(out.ui.mode, "browse");
      assert.equal(out.ui.launchLog, undefined);
    }
  }
});

test("the picks: a launched agent's card names its process, a process with no card is a pick of its own, and j reaches it", () => {
  const state = paneLaunchBusy();
  assert.deepEqual(
    fleetPicks(state).map((p) => [p.name, p.taskId ?? null, p.launch ?? null]),
    [
      ["launch-planner", null, null],
      ["worker-thirteen", "lt-13", { name: "tdm-13-claude-51be", ref: "TDM-13", alive: false }],
      ["worker-twelve", "lt-12", { name: "tdm-12-codex-3f9a", ref: "TDM-12", alive: true }],
      ["launch:tdm-14-claude-9c1e", "lt-14", { name: "tdm-14-claude-9c1e", ref: "TDM-14", alive: true, own: true }],
    ]
  );
  const ui = paneLaunchSelect(state, launchPickKey("tdm-14-claude-9c1e"));
  assert.equal(ui.selected, 3);
  assert.deepEqual(launchTarget(ui), { name: "tdm-14-claude-9c1e", ref: "TDM-14", alive: true, own: true });
  // The row is drawn selected.
  assert.match(paneLaunchFrame(state, { width: 60, ui }).lines.map(paneLaunchStrip).join("\n"), /› ◌ TDM-14/);
  // `w` has no session to open on a process that is no agent; `i` opens its ticket.
  assert.deepEqual(reduceKey(ui, paneLaunchKey("w")), { ui });
  const info = reduceKey(ui, paneLaunchKey("i"));
  assert.deepEqual(info.intent, { type: "ticket", id: "lt-14" });
  // Once it registers and claims, the row is gone and the selection is on its agent's card.
  const next = paneLaunchBusy();
  const registered = paneLaunchState({
    agents: [paneLaunchWorker("w12", "worker-twelve", 6), paneLaunchWorker("w13", "worker-thirteen", 11), paneLaunchWorker("w14", "worker-fourteen", 0)],
    tasks: [{ n: 12, state: "executing", holder: "worker-twelve" }, { n: 13, state: "executing", holder: "worker-thirteen", stalled: true }, { n: 14, state: "executing", holder: "worker-fourteen" }],
    launches: next.launches!.map((l) => (l.name === "tdm-14-claude-9c1e" ? { ...l, pid: 4300, status: "running" as const } : l)),
  });
  const after = withState(ui, registered);
  assert.equal(after.fleet[after.selected].name, "worker-fourteen");
  assert.equal(after.fleetKey, "worker-fourteen");
  assert.equal(after.fleet.some((p) => p.launch?.own), false);
});

test("the footer names o and T only with a launched process selected, and keeps them at 60 columns", () => {
  const state = paneLaunchBusy();
  const hint = (ui: PaneUi, width: number) => paneLaunchStrip(paneLaunchFrame(state, { width, ui }).lines.at(-1)!);
  const planner = paneLaunchSelect(state, "launch-planner");
  for (const width of [60, 130]) {
    assert.ok(!/o log|T stop/.test(hint(planner, width)), `${width}: the planner's card is no launched process`);
    const alive = hint(paneLaunchSelect(state, "worker-twelve"), width);
    assert.match(alive, /o log · T stop/);
    assert.ok(alive.length <= width && !alive.includes("…"), `${width}: the hint is whole: ${alive}`);
    // An ended process has a log and nothing to stop.
    const ended = hint(paneLaunchSelect(state, "worker-thirteen"), width);
    assert.match(ended, /o log/);
    assert.ok(!ended.includes("T stop"));
    // Its own row: no session to watch.
    const row = hint(paneLaunchSelect(state, launchPickKey("tdm-14-claude-9c1e")), width);
    assert.match(row, /o log · T stop/);
    assert.ok(!row.includes("w watch"));
  }
  assert.match(hint(paneLaunchSelect(state, "worker-twelve"), 130), /o log · T stop · w watch · b boards/);
  // Where answering is off, stop is not offered.
  const blocked = { ...paneLaunchSelect(state, "worker-twelve"), answerBlocked: "it is running inside a Claude Code session" };
  assert.ok(!hint(blocked, 130).includes("T stop"));
});

test("stop asks first, naming the process and its ticket; only y stops, through the injected stop and never a real signal", () => {
  const state = paneLaunchBusy();
  const stops: [string, string][] = [];
  const reads = { stop: (code: string, name: string): StopResult => (stops.push([code, name]), { stopped: true, outcome: "signalled_group", name, pid: 4242, detail: `Sent SIGTERM to ${name} and the processes it started (group 4242).` }) };
  /** What the live screen does with an intent (index.ts handleIntent). */
  const carry = (intent: PaneIntent | undefined, check: () => string[] = () => []) => (intent?.type === "stopLaunch" ? stopLaunchFromPane(reads, PANE_LAUNCH_CODE, intent.name, check) : undefined);
  const card = paneLaunchSelect(state, "worker-twelve");

  const asked = reduceKey(card, paneLaunchKey("T"));
  assert.equal(asked.intent, undefined, "T sends nothing");
  assert.equal(asked.ui.mode, "stop");
  assert.deepEqual(asked.ui.stopping, { name: "tdm-12-codex-3f9a", ref: "TDM-12" });
  for (const width of [60, 130]) {
    const { lines } = paneLaunchFrame(state, { width, ui: asked.ui });
    paneLaunchAssertFits(lines, width, `the question at ${width}`);
    const text = lines.map(paneLaunchStrip).join("\n");
    assert.match(text, width < 80 ? /Stop tdm-12-codex-3f9a and the processes it started\. No tic…\n/ : /Stop tdm-12-codex-3f9a and the processes it started\. No ticket is closed\.\n/);
    assert.equal(paneLaunchStrip(lines.at(-1)!), "y stop · any key cancels");
  }
  // Esc as Node sends it, and every other key: nothing is stopped.
  for (const key of [PANE_LAUNCH_ESC, paneLaunchKey("n"), paneLaunchKey("T"), paneLaunchKey("q"), { name: "return" }, paneLaunchKey("j")]) {
    const out = reduceKey(asked.ui, key);
    assert.equal(out.intent, undefined, JSON.stringify(key));
    assert.equal(out.ui.mode, "browse");
    assert.equal(out.ui.stopping, undefined);
    assert.equal(carry(out.intent), undefined);
  }
  assert.deepEqual(stops, [], "nothing was asked to stop");

  const yes = reduceKey(asked.ui, paneLaunchKey("y"));
  assert.deepEqual(yes.intent, { type: "stopLaunch", name: "tdm-12-codex-3f9a" });
  assert.equal(yes.ui.mode, "browse");
  assert.equal(carry(yes.intent), "Sent SIGTERM to tdm-12-codex-3f9a and the processes it started (group 4242).");
  assert.deepEqual(stops, [[PANE_LAUNCH_CODE, "tdm-12-codex-3f9a"]], "once, on y");

  // The terminal check refuses: nothing is asked of the process.
  assert.match(carry(yes.intent, () => ["it is running inside a Claude Code session"])!, /^Not stopped: it is running inside a Claude Code session\./);
  assert.equal(stops.length, 1);
  // What stopProcess could not do is said as it gave it.
  assert.equal(stopLaunchFromPane({ stop: (_c, name) => ({ stopped: false, outcome: "already_exited", name, detail: `${name} has already ended.` }) }, PANE_LAUNCH_CODE, "x", () => []), "Not stopped: x has already ended.");
  assert.equal(stopLaunchFromPane(reads, undefined, "x", () => []), "Not stopped: no board is open here.");
  assert.equal(stops.length, 1);

  // A process that has ended, a card with no process, and a pane where answering is off: T asks nothing.
  for (const ui of [paneLaunchSelect(state, "worker-thirteen"), paneLaunchSelect(state, "launch-planner"), { ...card, answerBlocked: "stdin is not a terminal" }]) {
    assert.deepEqual(reduceKey(ui, paneLaunchKey("T")), { ui });
  }
  // A switch to another board drops the question.
  assert.equal(switchedUi(asked.ui).mode, "browse");
  assert.equal(switchedUi(asked.ui).stopping, undefined);
});

// ── the log ─────────────────────────────────────────────────────────────────

test("a log's text is cleaned before it is drawn: no escape sequence and no control character survives", () => {
  const dirty = [
    "\x1b[2J\x1b[H\x1b[31mred\x1b[0m plain",
    "\x1b]0;window title\x07titled \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\",
    "bell\x07 back\b\bspace nul\x00 del\x7f",
    "progress 10%\rprogress 55%\rprogress 100%",
    "tab\there",
    "\x9b31mc1 csi\x9b0m and \x1bPdcs payload\x1b\\ gone",
    "cursor\x1b[5A\x1b[10;20Hmoved \x1b7saved\x1b8 \x1b(Bcharset",
    "bidi ‮evil‬ and zero​width",
    "windows line\r",
    "",
    "",
    "",
    "after the blanks",
    "unterminated \x1b]0;never closed",
    "half an escape \x1b[3",
  ].join("\n");
  const lines = cleanLogLines(`${dirty}\n`);
  assert.deepEqual(lines, [
    "red plain",
    "titled link",
    "bell backspace nul del",
    "progress 100%",
    "tab  here",
    "c1 csi and  gone",
    "cursormoved saved charset",
    "bidi evil and zerowidth",
    "windows line",
    "",
    "after the blanks",
    "unterminated 0;never closed",
    "half an escape 3",
  ]);
  for (const l of lines) assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(l), JSON.stringify(l));
  // The newest lines are the ones kept.
  const many = cleanLogLines(Array.from({ length: LAUNCH_LOG_LINES + 50 }, (_, i) => `line ${i}`).join("\n"));
  assert.equal(many.length, LAUNCH_LOG_LINES);
  assert.equal(many.at(-1), `line ${LAUNCH_LOG_LINES + 49}`);
  assert.deepEqual(cleanLogLines(""), []);
});

test("the log is read from its end: a bounded tail, from a whole line, never the whole file", () => {
  const file = path.join(PANE_LAUNCH_DATA, "tail-only.log");
  const all = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(3, "0")} ${"x".repeat(40)}`);
  fs.writeFileSync(file, `${all.join("\n")}\n`);
  const size = fs.statSync(file).size;
  const tail = readLogTail(file, { maxBytes: 1010 });
  assert.ok(tail.ok);
  assert.equal(tail.cut, true);
  assert.equal(tail.size, size);
  assert.ok(Buffer.byteLength(tail.text) <= 1010, "no more than the bound was kept");
  const lines = tail.text.trimEnd().split("\n");
  assert.equal(lines.at(-1), all.at(-1));
  assert.ok(all.includes(lines[0]), `the first line is whole: ${lines[0]}`);
  assert.equal(lines.length, Math.floor(1010 / (all[0].length + 1)), "the whole lines that fit the bound");
  // A short file is read whole, and says so.
  const short = path.join(PANE_LAUNCH_DATA, "short.log");
  fs.writeFileSync(short, "one\ntwo\n");
  assert.deepEqual(readLogTail(short), { ok: true, text: "one\ntwo\n", size: 8, cut: false, added: 0 });
  // The lines ended since the last read: what a scrolled-back view moves by.
  fs.appendFileSync(short, "three\nfour\nfi");
  assert.equal((readLogTail(short, { since: 8 }) as { added: number }).added, 2);
  // No file is not an error, and nothing throws.
  assert.deepEqual(readLogTail(path.join(PANE_LAUNCH_DATA, "none.log")), { ok: false, missing: true });
  const dir = readLogTail(PANE_LAUNCH_DATA);
  assert.ok(!dir.ok && !dir.missing && !!dir.error);
});

test("the log view, from a state file and a log file in the data dir: its last lines, refreshed while open, scrolled, closed on Esc", () => {
  // What launch/spawn.ts writes: ended rows only, so reading it probes no pid.
  const env = { TANDEM_DATA_DIR: PANE_LAUNCH_DATA };
  const dir = path.join(PANE_LAUNCH_DATA, "launches", PANE_LAUNCH_CODE);
  fs.mkdirSync(dir, { recursive: true });
  const { alive: _alive, ...row } = paneLaunchRow({ name: "tdm-13-claude-51be", for: paneLaunchFor(13), harness: "claude", model: "claude-sonnet-5-5", pid: 4190, status: "exited", exitCode: 1, startedAt: paneLaunchAgo(12), endedAt: paneLaunchAgo(8) });
  fs.writeFileSync(path.join(dir, "state.json"), `${JSON.stringify({ launches: [row] }, null, 2)}\n`);
  const logFile = path.join(dir, "tdm-13-claude-51be.log");
  const written = ["[tandem] starting tdm-13-claude-51be: harness claude for TDM-13", ...Array.from({ length: 60 }, (_, i) => `\x1b[32mstep ${i}\x1b[0m of the work\x07`), "\x1b[2J\x1b[1;1Hthe last line of the log"];
  fs.writeFileSync(logFile, `${written.join("\n")}\n`);

  const real = launchIo(env);
  const calls = { read: 0, tail: 0, stop: 0 };
  const io: LaunchIo = { ...real, read: (code) => (calls.read++, real.read(code)), tail: (file, since) => (calls.tail++, real.tail(file, since)), stop: (_c, name) => (calls.stop++, { stopped: false, outcome: "error", name, detail: "" }) };
  const reads = createLaunchReads(io);
  const launches = reads.refresh(PANE_LAUNCH_CODE);
  assert.deepEqual(launches.map((l) => [l.name, l.alive, l.exitCode]), [["tdm-13-claude-51be", false, 1]]);
  // Ended rows in a file that did not change: not read again.
  assert.equal(reads.refresh(PANE_LAUNCH_CODE), launches);
  assert.equal(calls.read, 1);

  const state: PaneState = { ...paneLaunchBusy(), launches };
  const card = paneLaunchSelect(state, "worker-thirteen");
  const opened = reduceKey(card, paneLaunchKey("o"));
  assert.deepEqual(opened.intent, { type: "launchLog", name: "tdm-13-claude-51be" });
  assert.deepEqual(opened.ui.launchLog, { name: "tdm-13-claude-51be", scroll: 0 });
  reads.openLog(PANE_LAUNCH_CODE, "tdm-13-claude-51be");
  assert.equal(calls.tail, 1);
  const log = reads.log()!;
  assert.equal(log.path, logFile);
  assert.equal(log.lines.length, written.length);

  for (const width of [60, 130]) {
    const { lines } = paneLaunchFrame(state, { width, ui: opened.ui, log, color: "16" });
    paneLaunchAssertFits(lines, width, `the log at ${width}`);
    const plain = lines.map(paneLaunchStrip);
    const text = plain.join("\n");
    assert.match(text, /╭─ Log {2}tdm-13-claude-51be · following/);
    // What it is and how it ended, whole; its model and pid where there is room for them.
    assert.match(text, /TDM-13 · claude · exit 1 · exited without completing {2,}│/);
    assert.ok(!/Fleet {2}\d+ agents/.test(text) && !text.includes("task_claim TDM-12"), "the log takes the Fleet's place");
    // The file's last lines, the newest at the bottom of the view, and what did not fit counted above them.
    const body = plain.filter((l) => /step \d+ of the work|the last line of the log/.test(l));
    assert.ok(body.length >= 10, `the lines that fit are shown:\n${text}`);
    assert.match(body.at(-1)!, /the last line of the log/);
    assert.match(body.at(-2)!, /step 59 of the work/);
    assert.match(text, /↑ \d+ earlier lines · k scrolls back/);
    // Nothing of the log's own escapes reaches the screen: every escape left is one of the pane's own colours, and no other control character is.
    for (const l of lines) assert.ok(!/[\x00-\x1a\x1c-\x1f\x7f-\x9f]/.test(l) && !/\x1b(?!\[[0-9;]*m)/.test(l), JSON.stringify(l));
    assert.equal(plain.at(-1), "k/j scroll · G latest · esc back · q quit", "an ended process: nothing to stop");
  }

  // Refreshed while open: an unchanged file is not read again; an appended one is, and the view gets the new line.
  assert.deepEqual(reads.refreshLog(), { changed: false, added: 0 });
  assert.equal(calls.tail, 1);
  fs.appendFileSync(logFile, "one more line\nand another\n");
  fs.utimesSync(logFile, new Date(), new Date(Date.now() + 5000)); // a later change time, whatever the clock's grain
  assert.deepEqual(reads.refreshLog(), { changed: true, added: 2 });
  assert.equal(reads.log()!.lines.at(-1), "and another");
  assert.match(paneLaunchFrame(state, { width: 60, ui: opened.ui, log: reads.log() }).lines.map(paneLaunchStrip).join("\n"), /and another/);

  // k and the up arrow scroll back, j and down forward, G follows the newest line again.
  let ui = opened.ui;
  for (const key of [paneLaunchKey("k"), { name: "up" }, paneLaunchKey("k")]) ui = reduceKey(ui, key).ui;
  assert.equal(ui.launchLog?.scroll, 3);
  const back = paneLaunchFrame(state, { width: 60, ui, log: reads.log() }).lines.map(paneLaunchStrip).join("\n");
  assert.match(back, /scrolled back/);
  assert.match(back, /↓ 3 newer lines · G jumps to the latest/);
  assert.ok(!back.includes("and another"));
  ui = reduceKey(reduceKey(ui, paneLaunchKey("j")).ui, { name: "down" }).ui;
  assert.equal(ui.launchLog?.scroll, 1);
  assert.equal(reduceKey(ui, paneLaunchKey("G")).ui.launchLog?.scroll, 0);
  // No other key acts while it is open.
  for (const ch of ["y", "n", "A", "X", "M", "w", "b", "i"]) assert.deepEqual(reduceKey(ui, paneLaunchKey(ch)), { ui }, ch);
  // Esc as Node sends it closes it, back on the same card; so does o.
  for (const key of [PANE_LAUNCH_ESC, paneLaunchKey("o")]) {
    const closed = reduceKey(ui, key);
    assert.equal(closed.ui.launchLog, undefined);
    assert.equal(closed.intent, undefined);
    assert.equal(closed.ui.fleet[closed.ui.selected].name, "worker-thirteen");
  }
  reads.closeLog();
  assert.equal(reads.log(), undefined);
  // The process dropped from the state (the file keeps the newest fifty ended rows): the log closes with it.
  assert.equal(withState(ui, { ...state, launches: [] }).launchLog, undefined);
  assert.equal(switchedUi(ui).launchLog, undefined);
  assert.equal(calls.stop, 0);
});

test("the log view: T from the log asks to stop a live process and keeps the log open; no file and an unreadable file say so", () => {
  const state = paneLaunchBusy();
  const opened = reduceKey(paneLaunchSelect(state, "worker-twelve"), paneLaunchKey("o")).ui;
  assert.equal(paneLaunchStrip(paneLaunchFrame(state, { width: 60, ui: opened, log: { name: "tdm-12-codex-3f9a", lines: ["hello"] } }).lines.at(-1)!), "k/j scroll · G latest · T stop · esc back · q quit");
  const asked = reduceKey(opened, paneLaunchKey("T"));
  assert.equal(asked.ui.mode, "stop");
  assert.deepEqual(asked.ui.stopping, { name: "tdm-12-codex-3f9a", ref: "TDM-12" });
  const cancelled = reduceKey(asked.ui, PANE_LAUNCH_ESC);
  assert.equal(cancelled.ui.mode, "browse");
  assert.deepEqual(cancelled.ui.launchLog, { name: "tdm-12-codex-3f9a", scroll: 0 }, "Esc cancels the question, not the log");
  const yes = reduceKey(asked.ui, paneLaunchKey("y"));
  assert.deepEqual(yes.intent, { type: "stopLaunch", name: "tdm-12-codex-3f9a" });
  assert.ok(yes.ui.launchLog, "the log stays open to watch it end");

  const paint = painter(false);
  const view = launchViews(state, { now: PANE_LAUNCH_NOW }).find((v) => v.launch.name === "tdm-12-codex-3f9a")!;
  // With the room for it, the first line also names the model and the pid.
  const ended = launchViews(state, { now: PANE_LAUNCH_NOW }).find((v) => v.launch.name === "tdm-13-claude-51be")!;
  assert.equal(launchLogLines({ name: "tdm-13-claude-51be", lines: ["x"] }, { width: 100, rows: 8, scroll: 0, paint, view: ended }).lines[0].trim(), "TDM-13 · claude sonnet 5.5 · exit 1 · exited without completing · pid 4190");
  const none = launchLogLines({ name: "tdm-12-codex-3f9a", path: "/data/launches/LAUNCH01/tdm-12-codex-3f9a.log", lines: [], missing: true }, { width: 56, rows: 8, scroll: 0, paint, view });
  assert.deepEqual(none.lines.map((l) => l.trim()), ["TDM-12 · codex gpt-5-codex · alive 7m · pid 4242", "/data/launches/LAUNCH01/tdm-12-codex-3f9a.log", "No log file yet."]);
  const bad = launchLogLines({ name: "x", lines: [], error: "EACCES: permission denied\x1b[2J" }, { width: 56, rows: 8, scroll: 0, paint });
  assert.deepEqual(bad.lines.map((l) => l.trim()), ["Could not read the log: EACCES: permission denied [2J"]);
  const empty = launchLogLines({ name: "x", lines: [] }, { width: 56, rows: 8, scroll: 0, paint });
  assert.deepEqual(empty.lines.map((l) => l.trim()), ["Nothing written to the log yet."]);
  // Scrolled as far as it goes: the first line is on screen, and a scroll past it is reported as the limit.
  const long = { name: "x", lines: Array.from({ length: 30 }, (_, i) => `l${i}`), cut: true };
  const top = launchLogLines(long, { width: 56, rows: 8, scroll: 999, paint });
  assert.equal(top.lines.length, 8);
  assert.equal(top.lines[0].trim(), "… earlier output not shown");
  assert.match(top.lines.at(-1)!, /newer lines/);
  assert.equal(launchLogLines(long, { width: 56, rows: 8, scroll: top.scrollMax, paint }).lines[0].trim(), "… earlier output not shown");
});
