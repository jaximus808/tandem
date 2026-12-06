/**
 * The keeper in the pane's Fleet: its line at the top of the section, the red
 * row of a ticket it gave up on, the heading's word for it, and `T`.
 *
 * The Fleet is drawn from a `PaneKeep` built by hand. The reads go through a
 * fake, or through the real reader on a temp data dir. Stop goes through a
 * fake that records what it was asked; the one test that sends a real signal
 * sends it to a child process the test itself started.
 */
process.env.TZ = "UTC"; // `until 18:00` is this machine's time: the tests read it in UTC
import "./vcs-off.js"; // TANDEM_VCS=0: the facade's tool list reads the flag when it is imported
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PANE_KEEP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "pane-keep-"));
process.env.TANDEM_DATA_DIR = PANE_KEEP_DATA;
after(() => fs.rmSync(PANE_KEEP_DATA, { recursive: true, force: true }));

import { keepPath, writeKeep, type KeepFile } from "../src/keep/state.js";
import { stopKeeper, KEEP_START_SLACK_MS, type KeepStopResult } from "../src/keep/stop.js";
import { KEPT_SHOWN_MS } from "../src/keep/status.js";
import { launchLogPath, type Launch } from "../src/launch/spawn.js";
import { fleetOf, fleetPicks, renderFleet } from "../src/pane/fleet.js";
import { renderFrame } from "../src/pane/index.js";
import { createKeepReads, gaveUpPickKey, keepIo, keepLine, keepView, KEEPER_PICK, stopKeeperFromPane, type KeepIo, type PaneKeep } from "../src/pane/keep.js";
import { initialUi, keeperTarget, reduceKey, switchedUi, withState, type PaneIntent, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";
import { painter } from "../src/pane/theme.js";

const PANE_KEEP_NOW = Date.parse("2026-12-02T12:00:00Z");
const PANE_KEEP_CODE = "PANEKP01";
const PANE_KEEP_EPIC = "Keep: a run goes on with no agent session alive, and a dead worker is started again";
const paneKeepAgo = (min: number) => new Date(PANE_KEEP_NOW - min * 60_000).toISOString();
const paneKeepStrip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const paneKeepWidth = (s: string) => [...paneKeepStrip(s)].length;
/** Escape as Node really sends it (pane-escape.test.ts). */
const PANE_KEEP_ESC: PaneKey = { name: "escape", meta: true };
const paneKeepKey = (ch: string): PaneKey => (/^[A-Z]$/.test(ch) ? { name: ch.toLowerCase(), sequence: ch, shift: true } : { name: ch, sequence: ch });

/** keep.json of a keeper that started 134 minutes ago and ticked just now. */
function paneKeepFile(o: Partial<KeepFile> = {}): KeepFile {
  return { pid: 4100, startedAt: paneKeepAgo(134), scope: {}, starts: {}, gaveUp: [], lastTickAt: paneKeepAgo(0), ...o };
}

/** What the screen holds of a keeper: alive unless the file says `stopped` or `alive` says otherwise. */
const paneKeepHeld = (file: KeepFile, o: Partial<Omit<PaneKeep, "keep">> = {}): PaneKeep => ({ keep: file, alive: !file.stopped, ...o });

const PANE_KEEP_LIVE = paneKeepHeld(paneKeepFile({ scope: { epicId: "ke-1" }, until: new Date(PANE_KEEP_NOW + 6 * 3600_000).toISOString(), starts: { "kt-12": 1, "kt-13": 1 } }));
const PANE_KEEP_DRAINED = paneKeepHeld(paneKeepFile({ lastTickAt: paneKeepAgo(12), stopped: { at: paneKeepAgo(12), reason: "drained" } }));
const PANE_KEEP_DEAD = paneKeepHeld(paneKeepFile({ lastTickAt: paneKeepAgo(12) }), { alive: false });
/** A keeper that drained after it gave up on TDM-14 (a log to open) and TDM-15 (none). */
const PANE_KEEP_GAVE_UP = paneKeepHeld(
  paneKeepFile({
    lastTickAt: paneKeepAgo(12),
    stopped: { at: paneKeepAgo(12), reason: "drained" },
    starts: { "kt-14": 3, "kt-15": 1 },
    gaveUp: [
      { taskId: "kt-14", ticketId: "TDM-14", starts: 3, log: "/data/launches/PANEKP01/tdm-14-claude-77aa.log" },
      { taskId: "kt-15", ticketId: "TDM-15", starts: 1 },
    ],
  }),
  { logs: { "kt-14": "tdm-14-claude-77aa" } }
);

type PaneKeepTask = { n: number; state: string; holder?: string };

const paneKeepLaunch = (n: number, harness: string, o: Partial<Launch> = {}): Launch => ({
  name: `tdm-${n}-${harness}-3f9a`,
  for: { kind: "task", taskId: `kt-${n}`, ticketId: `TDM-${n}` },
  harness,
  pid: 4200 + n,
  parentAgentId: "p",
  depth: 1,
  cwd: "/Users/owner/work/tandem",
  launcherPid: 4100,
  // Before its worker registered (8 minutes ago): the process is drawn on that worker's card.
  startedAt: paneKeepAgo(9),
  exitCode: null,
  status: "running",
  alive: true,
  ...o,
});

/**
 * A board: the planner `keeper` (id `p`), one worker per held ticket
 * (`worker-<n>`, registered under it), the tickets given under the epic
 * `ke-1`, and the launches and the keeper given. `agents: false`: nobody is on
 * the roster at all.
 */
function paneKeepState(o: { tasks?: PaneKeepTask[]; launches?: Launch[]; keep?: PaneKeep; agents?: false } = {}): PaneState {
  const held = (o.tasks ?? []).filter((t) => t.holder);
  const agents =
    o.agents === false
      ? []
      : [
          { id: "p", name: "keeper", role: "planner", registeredAt: paneKeepAgo(134), lastActivityAt: paneKeepAgo(1) },
          ...held.map((t) => ({ id: `w${t.n}`, name: t.holder as string, role: "executor", parentAgentId: "p", registeredAt: paneKeepAgo(8) })),
        ];
  const epics = [{ id: "ke-1", title: PANE_KEEP_EPIC, state: "approved", counts: {}, drained: false }];
  const tasks = (o.tasks ?? []).map((t) => ({
    id: `kt-${t.n}`,
    ticketId: `TDM-${t.n}`,
    ticket: t.n,
    state: t.state,
    createdAt: paneKeepAgo(300),
    updatedAt: paneKeepAgo(2),
    proposedBy: "human",
    ...(t.holder ? { claimedBy: t.holder } : {}),
    payload: {
      title: `Keep ticket ${t.n}`,
      epicId: "ke-1",
      ...(t.holder ? { claim: { at: paneKeepAgo(5), generation: 1 }, progress: [{ at: paneKeepAgo(3), agent: t.holder, note: `step for ${t.n}` }] } : {}),
    },
  }));
  const working = held.map((t) => ({ taskId: `kt-${t.n}`, ticketId: `TDM-${t.n}`, title: `Keep ticket ${t.n}`, holder: t.holder as string, minutesHeld: 5, lastProgress: `step for ${t.n}`, stalled: false }));
  return {
    canvas: { name: "Keep demo", code: PANE_KEEP_CODE, url: "" },
    code: PANE_KEEP_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: new Date(PANE_KEEP_NOW).toISOString(),
    fleet: fleetOf({ agents }, tasks, []),
    ...(o.launches ? { launches: o.launches } : {}),
    ...(o.keep ? { keep: o.keep } : {}),
  };
}

/** The board the renders are of: two launched workers on TDM-12 and TDM-13, and TDM-14 and TDM-15 approved. */
function paneKeepBusy(keep?: PaneKeep): PaneState {
  return paneKeepState({
    tasks: [
      { n: 12, state: "executing", holder: "worker-12" },
      { n: 13, state: "executing", holder: "worker-13" },
      { n: 14, state: "approved" },
      { n: 15, state: "approved" },
    ],
    launches: [paneKeepLaunch(13, "codex"), paneKeepLaunch(12, "claude")],
    ...(keep ? { keep } : {}),
  });
}

type PaneKeepSection = "waiting" | "board" | "working" | "recent" | "rules";

/** The live screen's frame, the Fleet focused unless said otherwise. */
function paneKeepFrame(state: PaneState, o: { width: number; height?: number; ui?: PaneUi; color?: false | "16"; section?: PaneKeepSection }): string[] {
  const ui = o.ui ?? withState({ ...withState(initialUi(), state), section: o.section ?? "working" }, state);
  return renderFrame(state, ui, { width: o.width, height: o.height ?? 40, color: o.color ?? false, frames: true, now: PANE_KEEP_NOW });
}

/** The ui with the Fleet focused and the pick named `name` selected. */
function paneKeepSelect(state: PaneState, name: string): PaneUi {
  let ui = withState({ ...withState(initialUi(), state), section: "working" }, state);
  for (let i = 0; i < ui.fleet.length && ui.fleet[ui.selected]?.name !== name; i++) ui = reduceKey(ui, paneKeepKey("j")).ui;
  assert.equal(ui.fleet[ui.selected]?.name, name, `no pick named ${name}`);
  return ui;
}

/** Nothing is wider than the screen, and every box border on a line closes. */
function paneKeepAssertFits(lines: string[], width: number, label: string) {
  for (const l of lines) assert.ok(paneKeepWidth(l) <= width, `${label}: wider than ${width} (${paneKeepWidth(l)}): ${JSON.stringify(paneKeepStrip(l))}`);
  for (const l of lines.map(paneKeepStrip).filter((x) => /^[│╭╰]/.test(x))) assert.equal([...l].length, width, `${label}: a framed line is not the full width: ${JSON.stringify(l)}`);
}

/** The Fleet alone, plain: its lines with the trailing spaces off, and what it reports. */
function paneKeepFleet(state: PaneState, width: number, o: { color?: false | "16"; maxRows?: number; selected?: string } = {}) {
  const draw = renderFleet(state, { width, now: PANE_KEEP_NOW, paint: painter(o.color ?? false), ...(o.maxRows !== undefined ? { maxRows: o.maxRows } : {}), ...(o.selected ? { view: { selected: o.selected } } : {}) });
  for (const l of draw.lines) assert.equal(paneKeepWidth(l), width, `a Fleet line is not ${width} columns: ${JSON.stringify(paneKeepStrip(l))}`);
  return { draw, text: draw.lines.map((l) => paneKeepStrip(l).trimEnd()) };
}

/** The heading line of the Fleet in a frame, plain. */
const paneKeepHeading = (lines: string[]) => paneKeepStrip(lines.find((l) => /Fleet {2}/.test(paneKeepStrip(l))) ?? "");

/** What the Fleet's heading says after its title, whole (a frame cuts it to the section's width): the warning first, then the counts. */
function paneKeepSaid(state: PaneState): string {
  const draw = renderFleet(state, { width: 116, now: PANE_KEEP_NOW, paint: painter(false) });
  return [draw.alert, draw.detail].filter(Boolean).join(" · ");
}

// ── no keeper ───────────────────────────────────────────────────────────────

test("with no keep.json the Fleet renders exactly as it does without the keeper, at 80 and 120 columns, in every section", () => {
  const without = paneKeepBusy();
  assert.equal("keep" in without, false, "the baseline state carries no keeper at all");
  // The keeper's code path taken and drawing nothing: a keeper that drained more than a day ago and gave up on nothing.
  const longAgo = (KEPT_SHOWN_MS + 60_000) / 60_000;
  const expired: PaneState = { ...without, keep: paneKeepHeld(paneKeepFile({ lastTickAt: paneKeepAgo(longAgo), stopped: { at: paneKeepAgo(longAgo), reason: "drained" } })) };
  assert.equal(keepView(expired), undefined);
  assert.deepEqual(fleetPicks(expired), fleetPicks(without));
  assert.ok(fleetPicks(without).every((p) => !p.keeper), "no pick is a keeper");
  for (const width of [80, 120]) {
    for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
      for (const color of [false, "16"] as const) {
        assert.deepEqual(paneKeepFrame(expired, { width, section, color }), paneKeepFrame(without, { width, section, color }), `${width} columns, ${section}`);
      }
    }
    for (const maxRows of [undefined, 30, 9, 4, 1]) {
      const fleet = (s: PaneState) => renderFleet(s, { width: width - 4, now: PANE_KEEP_NOW, paint: painter("16"), ...(maxRows !== undefined ? { maxRows } : {}) });
      assert.deepEqual(fleet(expired), fleet(without), `${width} columns, ${maxRows ?? "any"} rows`);
      assert.equal("alert" in fleet(without), false, "the draw reports nothing for the heading's warning");
    }
  }
  // A board with no launches either: the same, and nothing of the keeper is on the screen.
  const bare = paneKeepState({ tasks: [{ n: 12, state: "executing", holder: "worker-12" }] });
  assert.deepEqual(paneKeepFrame({ ...bare, keep: expired.keep! }, { width: 120 }), paneKeepFrame(bare, { width: 120 }));
  const text = paneKeepFrame(without, { width: 120 }).map(paneKeepStrip).join("\n");
  for (const word of ["KEEPING", "KEEP STOPPED", "keeping", "keep stopped", "needs the owner", "◆", "◇"]) assert.ok(!text.includes(word), `"${word}" on a board with no keeper`);
});

test("a board with no keep.json costs one stat per refresh and reads nothing", () => {
  const calls = { stamp: 0, read: 0, alive: 0, stop: 0 };
  const io: KeepIo = {
    stamp: () => (calls.stamp++, undefined),
    read: () => (calls.read++, undefined),
    alive: () => (calls.alive++, false),
    logName: () => undefined,
    stop: () => (calls.stop++, { stopped: false, outcome: "no_keeper", detail: "" }),
  };
  const reads = createKeepReads(io);
  for (let i = 0; i < 5; i++) assert.equal(reads.refresh(PANE_KEEP_CODE), undefined);
  assert.deepEqual(calls, { stamp: 5, read: 0, alive: 0, stop: 0 });
  // No board: not even the stat.
  assert.equal(reads.refresh(undefined), undefined);
  assert.equal(calls.stamp, 5);
  // The real reads, on a data dir with no launches folder: nothing, and nothing is created.
  const real = createKeepReads(keepIo({ TANDEM_DATA_DIR: PANE_KEEP_DATA }));
  assert.equal(real.refresh("NOKEEPER"), undefined);
  assert.equal(fs.existsSync(path.join(PANE_KEEP_DATA, "launches", "NOKEEPER")), false, "reading made no folder");
});

// ── the keeper line ─────────────────────────────────────────────────────────

test("the keeper line: a live keeper says KEEPING, its scope, how long it has run and its limit, at 80 and 120 columns", () => {
  const epic = paneKeepBusy(PANE_KEEP_LIVE);
  const board = paneKeepBusy(paneKeepHeld(paneKeepFile()));
  // The whole board, no limit.
  assert.equal(paneKeepFleet(board, 80).text[0], "  ◆ KEEPING  the board  2h 14m");
  assert.equal(paneKeepFleet(board, 120).text[0], "  ◆ KEEPING  the board  2h 14m");
  // One epic, with a limit: the title is cut to what the rest leaves it, and the limit is never what goes.
  assert.equal(paneKeepFleet(epic, 80).text[0], "  ◆ KEEPING  Keep: a run goes on with no agent session ali…  2h 14m  until 18:00");
  assert.equal(paneKeepFleet(epic, 120).text[0], `  ◆ KEEPING  ${PANE_KEEP_EPIC}  2h 14m  until 18:00`);
  // A limit more than a day away has its date; an epic the board read does not hold is named by its id.
  const far = paneKeepBusy(paneKeepHeld(paneKeepFile({ scope: { epicId: "0a1b2c3d-gone" }, until: new Date(PANE_KEEP_NOW + 3 * 24 * 3600_000).toISOString() })));
  assert.equal(paneKeepFleet(far, 80).text[0], "  ◆ KEEPING  epic 0a1b2c3d  2h 14m  until Dec 5 12:00");

  for (const width of [80, 120]) {
    for (const state of [epic, board]) {
      const lines = paneKeepFrame(state, { width });
      paneKeepAssertFits(lines, width, `a live keeper at ${width}`);
      const text = lines.map(paneKeepStrip);
      // The first row of the section, above the cards and the launched processes.
      const head = text.findIndex((l) => /Fleet {2}/.test(l));
      assert.match(text[head + 1], /│ › ◆ KEEPING {2}/, `${width}: the keeper line is the Fleet's first row, selected`);
      assert.match(text[head + 1], state === epic ? / {2}2h 14m {2}until 18:00 *│$/ : /KEEPING {2}the board {2}2h 14m *│$/);
      assert.ok(text.findIndex((l) => l.includes("worker-12")) > head + 1, "the cards come under it");
      // The heading counts it, after the agents and the launched processes.
      assert.match(text[head], /Fleet {2}3 agents · 2 working · 2 launched · keeping /);
      assert.equal(paneKeepSaid(state), "3 agents · 2 working · 2 launched · keeping");
    }
    // Another section has the focus (at 80 columns the Fleet is folded to its heading): the heading still says it.
    assert.match(paneKeepHeading(paneKeepFrame(epic, { width, section: "board" })), /Fleet {2}3 agents · 2 working · 2 launched · keeping /);
  }
  assert.ok(!paneKeepFrame(epic, { width: 80, section: "board" }).some((l) => paneKeepStrip(l).includes("KEEPING")), "folded: the line itself is not drawn");
  // Calm: nothing of a live keeper is in the warning colour or in red.
  const colored = paneKeepFrame(epic, { width: 120, color: "16" }).filter((l) => /KEEPING|Fleet {2}/.test(paneKeepStrip(l)));
  assert.equal(colored.length, 2);
  for (const l of colored) assert.ok(!/\x1b\[(33|31|1;31)m(keep|KEEP|◆)/.test(l), JSON.stringify(l));
});

test("the keeper line: a drained keeper and a dead one say KEEP STOPPED and why, at 80 and 120 columns", () => {
  const drained = paneKeepBusy(PANE_KEEP_DRAINED);
  const dead = paneKeepBusy(PANE_KEEP_DEAD);
  for (const width of [80, 120]) {
    assert.equal(paneKeepFleet(drained, width).text[0], "  ◇ KEEP STOPPED  drained: nothing left to do  12m ago");
    assert.equal(paneKeepFleet(dead, width).text[0], "  ◇ KEEP STOPPED  died: no reason recorded  last tick 12m ago");
    for (const state of [drained, dead]) {
      const lines = paneKeepFrame(state, { width });
      paneKeepAssertFits(lines, width, `a stopped keeper at ${width}`);
      const text = lines.map(paneKeepStrip);
      const head = text.findIndex((l) => /Fleet {2}/.test(l));
      // At 120 columns the Fleet is the right column, 56 wide inside: the dead keeper's `last tick 12m ago` does not fit there and goes, the reason stays.
      assert.match(text[head + 1], state === drained ? /│ › ◇ KEEP STOPPED {2}drained: nothing left to do {2}12m ago *│$/ : width === 80 ? /│ › ◇ KEEP STOPPED {2}died: no reason recorded {2}last tick 12m ago *│$/ : /│ › ◇ KEEP STOPPED {2}died: no reason recorded *│$/);
    }
    // One that drained and needs nothing: the heading says so with the counts. One that died: before them, where a narrow heading keeps it.
    // (The right column at 120 cuts the calm word's end; the warning is first so that it is never what is cut.)
    assert.match(paneKeepHeading(paneKeepFrame(drained, { width, section: "board" })), width === 80 ? /4 Fleet {2}3 agents · 2 working · 2 launched · keep stopped / : /4 Fleet {2}3 agents · 2 working · 2 launched · keep sto/);
    assert.match(paneKeepHeading(paneKeepFrame(dead, { width, section: "board" })), /4 Fleet {2}keep stopped · 3 agents · 2 working · 2 /);
  }
  assert.equal(paneKeepSaid(drained), "3 agents · 2 working · 2 launched · keep stopped");
  assert.equal(paneKeepSaid(dead), "keep stopped · 3 agents · 2 working · 2 launched");
  // The warning colour (yellow, 33 at 16 colours): the dead keeper's heading word and its line. The drained one's are dim.
  const paint16 = (state: PaneState) => paneKeepFrame(state, { width: 120, color: "16", section: "board" }).find((l) => /Fleet {2}/.test(paneKeepStrip(l)))!;
  assert.ok(paint16(dead).includes("\x1b[33mkeep stopped\x1b[0m"), JSON.stringify(paint16(dead)));
  assert.ok(!paint16(drained).includes("\x1b[33m"), JSON.stringify(paint16(drained)));
  const line16 = (state: PaneState) => renderFleet(state, { width: 116, now: PANE_KEEP_NOW, paint: painter("16") }).lines[0];
  assert.ok(line16(dead).includes("\x1b[33mKEEP STOPPED\x1b[0m") && line16(dead).includes("\x1b[33mdied: no reason recorded\x1b[0m"));
  assert.ok(!line16(drained).includes("\x1b[33m") && line16(drained).includes("\x1b[2mdrained: nothing left to do\x1b[0m"));

  // Every reason a keeper writes, in plain words.
  const said = (reason: "drained" | "time_up" | "signal" | "once") => {
    const state = paneKeepBusy(paneKeepHeld(paneKeepFile({ lastTickAt: paneKeepAgo(3), stopped: { at: paneKeepAgo(3), reason } })));
    return paneKeepStrip(keepLine(keepView(state)!, { width: 80, now: PANE_KEEP_NOW, selected: false, paint: painter(false) })).trim();
  };
  assert.equal(said("drained"), "◇ KEEP STOPPED  drained: nothing left to do  3m ago");
  assert.equal(said("time_up"), "◇ KEEP STOPPED  time limit reached  3m ago");
  assert.equal(said("signal"), "◇ KEEP STOPPED  stopped by the owner  3m ago");
  assert.equal(said("once"), "◇ KEEP STOPPED  one tick  3m ago");
  // On a narrow screen the reason stays and `ago` goes.
  assert.equal(paneKeepFleet(drained, 48).text[0], "  ◇ KEEP STOPPED  drained: nothing left to do");
});

test("a stopped keeper's line is shown for 24 hours, or for as long as a ticket it gave up on still needs its owner", () => {
  const hours = (h: number, o: Partial<KeepFile> = {}, alive?: false) =>
    paneKeepBusy(paneKeepHeld(paneKeepFile({ lastTickAt: paneKeepAgo(h * 60), ...(alive === false ? {} : { stopped: { at: paneKeepAgo(h * 60), reason: "drained" } }), ...o }), alive === false ? { alive: false } : {}));
  assert.equal(paneKeepFleet(hours(23), 80).text[0], "  ◇ KEEP STOPPED  drained: nothing left to do  23h ago");
  assert.equal(keepView(hours(25)), undefined);
  assert.ok(!paneKeepFrame(hours(25), { width: 80 }).some((l) => /KEEP|keep stopped/.test(paneKeepStrip(l))));
  // A dead keeper's 24 hours run from its last tick.
  assert.equal(paneKeepFleet(hours(23, {}, false), 80).text[0], "  ◇ KEEP STOPPED  died: no reason recorded  last tick 23h ago");
  assert.equal(keepView(hours(25, {}, false)), undefined);
  // With a ticket it gave up on, it stays past the day.
  const gaveUp = [{ taskId: "kt-14", ticketId: "TDM-14", starts: 3 }];
  assert.deepEqual(paneKeepFleet(hours(50, { gaveUp }), 80).text.slice(0, 2), ["  ◇ KEEP STOPPED  drained: nothing left to do  2d 2h ago", "    ✗ TDM-14  needs the owner: started 3 times"]);
  // Until the board has that ticket as finished: the rule board_status reports by (keep/status.ts `keptOf`).
  const closed = (state: string) => {
    const s = hours(50, { gaveUp });
    return { ...s, tickets: { ...s.tickets, epics: s.tickets.epics.map((e) => ({ ...e, tickets: e.tickets.map((t) => (t.id === "kt-14" ? { ...t, state } : t)) })) } };
  };
  for (const state of ["done", "failed", "rejected"]) assert.equal(keepView(closed(state)), undefined, state);
  assert.equal(keepView(closed("executing"))?.gaveUp.length, 1);
});

test("a Fleet with a keeper and no agent shows the keeper, not the empty Fleet's sentence", () => {
  const state = paneKeepState({ agents: false, keep: paneKeepHeld(paneKeepFile()) });
  const text = paneKeepFrame(state, { width: 80 }).map(paneKeepStrip);
  const head = text.findIndex((l) => /Fleet {2}/.test(l));
  assert.match(text[head], /Fleet {2}keeping /);
  assert.match(text[head + 1], /^│ › ◆ KEEPING {2}the board {2}2h 14m *│$/);
  assert.ok(!text.some((l) => l.includes("No agent has worked")));
  assert.deepEqual(fleetPicks(state), [{ name: KEEPER_PICK, keeper: { pid: 4100, alive: true, scope: "the board" } }]);
});

// ── a ticket the keeper gave up on ──────────────────────────────────────────

test("a gave-up ticket is one red row under the keeper line: its ref, needs the owner and the starts, and the log's key only when there is a log", () => {
  const state = paneKeepBusy(PANE_KEEP_GAVE_UP);
  for (const width of [80, 120]) {
    assert.deepEqual(paneKeepFleet(state, width).text.slice(0, 3), [
      "  ◇ KEEP STOPPED  drained: nothing left to do  12m ago",
      "    ✗ TDM-14  needs the owner: started 3 times  o log",
      "    ✗ TDM-15  needs the owner: started 1 time",
    ]);
    const lines = paneKeepFrame(state, { width });
    paneKeepAssertFits(lines, width, `gave-up rows at ${width}`);
    // It stopped with tickets it gave up on: the heading says so first, in the warning colour.
    assert.match(paneKeepHeading(paneKeepFrame(state, { width, section: "board" })), /Fleet {2}keep stopped · 3 agents · 2 working · 2 /);
  }
  assert.equal(paneKeepSaid(state), "keep stopped · 3 agents · 2 working · 2 launched");
  const colored = renderFleet(state, { width: 116, now: PANE_KEEP_NOW, paint: painter("16") }).lines;
  assert.ok(colored[0].includes("\x1b[33mKEEP STOPPED\x1b[0m"), "the keeper line is in the warning colour");
  // Red at 16 colours: 1;31 (the mark and the ref) and 31 (the words).
  assert.ok(colored[1].includes("\x1b[1;31m✗\x1b[0m") && colored[1].includes("\x1b[1;31mTDM-14\x1b[0m") && colored[1].includes("\x1b[31mneeds the owner: started 3 times\x1b[0m"), JSON.stringify(colored[1]));
  assert.ok(paint16Heading(state).includes("\x1b[33mkeep stopped\x1b[0m"));

  // A keeper still keeping that gave up on a ticket: the row is there, and the heading says a ticket needs the owner.
  const keeping = paneKeepBusy(paneKeepHeld(paneKeepFile({ gaveUp: [{ taskId: "kt-14", ticketId: "TDM-14", starts: 3 }] })));
  assert.deepEqual(paneKeepFleet(keeping, 80).text.slice(0, 2), ["  ◆ KEEPING  the board  2h 14m", "    ✗ TDM-14  needs the owner: started 3 times"]);
  assert.equal(paneKeepSaid(keeping), "1 needs the owner · 3 agents · 2 working · 2 launched · keeping");
  assert.match(paneKeepHeading(paneKeepFrame(keeping, { width: 80, section: "board" })), /Fleet {2}1 needs the owner · 3 agents · 2 working · 2 launched · keeping /);
  assert.ok(paint16Heading(keeping).includes("\x1b[33m1 needs the owner\x1b[0m"));

  // More than fit: four rows at most, the selected one always among them, the rest counted.
  const many = paneKeepBusy(paneKeepHeld(paneKeepFile({ gaveUp: [21, 22, 23, 24, 25, 26].map((n) => ({ taskId: `kt-${n}`, ticketId: `TDM-${n}`, starts: 3 })) })));
  const cut = paneKeepFleet(many, 80, { selected: gaveUpPickKey("kt-26") });
  assert.deepEqual(cut.text.slice(0, 5), [
    "  ◆ KEEPING  the board  2h 14m",
    "    ✗ TDM-21  needs the owner: started 3 times",
    "    ✗ TDM-22  needs the owner: started 3 times",
    "    ✗ TDM-23  needs the owner: started 3 times",
    "›   ✗ TDM-26  needs the owner: started 3 times",
  ]);
  assert.equal(cut.draw.more, 2);
  // With one row to draw in, it is the keeper line.
  assert.deepEqual(paneKeepFleet(many, 80, { maxRows: 1 }).text, ["  ◆ KEEPING  the board  2h 14m"]);
});

const paint16Heading = (state: PaneState) => paneKeepFrame(state, { width: 120, color: "16", section: "board" }).find((l) => /Fleet {2}/.test(paneKeepStrip(l)))!;

test("the picks: the keeper line first, then each gave-up ticket, then the cards; o opens a gave-up ticket's log as a launched process's", () => {
  const state = paneKeepBusy(PANE_KEEP_GAVE_UP);
  assert.deepEqual(
    fleetPicks(state).map((p) => [p.name, p.taskId ?? null, p.keeper ?? p.launch?.name ?? null]),
    [
      [KEEPER_PICK, null, { pid: 4100, alive: false, scope: "the board" }],
      [gaveUpPickKey("kt-14"), "kt-14", "tdm-14-claude-77aa"],
      [gaveUpPickKey("kt-15"), "kt-15", null],
      ["keeper", null, null],
      ["worker-12", "kt-12", "tdm-12-claude-3f9a"],
      ["worker-13", "kt-13", "tdm-13-codex-3f9a"],
    ]
  );
  // The log is the last worker's, which has ended: a pick like a launched process's own row.
  assert.deepEqual(fleetPicks(state)[1].launch, { name: "tdm-14-claude-77aa", ref: "TDM-14", alive: false, own: true });

  const row = paneKeepSelect(state, gaveUpPickKey("kt-14"));
  assert.match(paneKeepFrame(state, { width: 80, ui: row }).map(paneKeepStrip).join("\n"), /│ › {3}✗ TDM-14 {2}needs the owner: started 3 times {2}o log/);
  const hint = (ui: PaneUi, width = 120) => paneKeepStrip(paneKeepFrame(state, { width, ui }).at(-1)!);
  assert.match(hint(row), /o log · b boards/);
  assert.ok(!/T stop|w watch/.test(hint(row)), "an ended worker's log: nothing to stop, and no session to watch");
  // `o`: the same view and intent a launched process's log has. It stays open though no launch row is left for it.
  const opened = reduceKey(row, paneKeepKey("o"));
  assert.deepEqual(opened.intent, { type: "launchLog", name: "tdm-14-claude-77aa" });
  assert.deepEqual(opened.ui.launchLog, { name: "tdm-14-claude-77aa", scroll: 0 });
  assert.equal(state.launches!.some((l) => l.name === "tdm-14-claude-77aa"), false);
  assert.deepEqual(withState(opened.ui, state).launchLog, { name: "tdm-14-claude-77aa", scroll: 0 });
  const log = { name: "tdm-14-claude-77aa", path: "/data/launches/PANEKP01/tdm-14-claude-77aa.log", lines: ["error: the build failed", "exit 1"] };
  const shown = renderFrame(state, opened.ui, { width: 80, height: 30, color: false, frames: true, now: PANE_KEEP_NOW, launchLog: log }).map(paneKeepStrip).join("\n");
  assert.match(shown, /Log {2}tdm-14-claude-77aa · following/);
  assert.match(shown, /error: the build failed/);
  // Esc: back on the same row. Once the keeper no longer names it, the log closes.
  const back = reduceKey(opened.ui, PANE_KEEP_ESC).ui;
  assert.equal(back.launchLog, undefined);
  assert.equal(back.fleet[back.selected].name, gaveUpPickKey("kt-14"));
  assert.equal(withState(opened.ui, paneKeepBusy()).launchLog, undefined);

  // A gave-up ticket with no log: `o` does nothing and the hint names no key for it. `i` opens the ticket on either.
  const bare = paneKeepSelect(state, gaveUpPickKey("kt-15"));
  assert.deepEqual(reduceKey(bare, paneKeepKey("o")), { ui: bare });
  assert.ok(!/o log|w watch|T stop/.test(hint(bare)));
  assert.deepEqual(reduceKey(bare, paneKeepKey("w")), { ui: bare });
  assert.deepEqual(reduceKey(bare, paneKeepKey("i")).intent, { type: "ticket", id: "kt-15" });
  // The keeper line is no agent and holds no ticket.
  const line = paneKeepSelect(state, KEEPER_PICK);
  for (const key of ["w", "o", "i"]) assert.deepEqual(reduceKey(line, paneKeepKey(key)), { ui: line }, key);
});

// ── stop ────────────────────────────────────────────────────────────────────

test("T on the keeper line asks first and says its workers keep running; only y stops, with the keeper's pid and nothing else", () => {
  const state = paneKeepBusy(PANE_KEEP_LIVE);
  const stops: [string, number][] = [];
  const reads = { stop: (code: string, pid: number): KeepStopResult => (stops.push([code, pid]), { stopped: true, outcome: "signalled", pid, detail: `Sent SIGTERM to the keeper (pid ${pid}). Its workers keep running.` }) };
  /** What the live screen does with an intent (index.ts handleIntent). */
  const carry = (intent: PaneIntent | undefined, check: () => string[] = () => []) => (intent?.type === "stopKeeper" ? stopKeeperFromPane(reads, PANE_KEEP_CODE, intent.pid, check) : undefined);
  const line = paneKeepSelect(state, KEEPER_PICK);
  assert.equal(line.selected, 0, "the keeper line is where the Fleet's selection starts");
  assert.deepEqual(keeperTarget(line), { pid: 4100, alive: true, scope: PANE_KEEP_EPIC });
  const hint = (ui: PaneUi, width: number) => paneKeepStrip(paneKeepFrame(state, { width, ui }).at(-1)!);
  for (const width of [80, 120]) {
    assert.match(hint(line, width), /T stop/);
    assert.ok(!/w watch|o log/.test(hint(line, width)));
  }

  const asked = reduceKey(line, paneKeepKey("T"));
  assert.equal(asked.intent, undefined, "T sends nothing");
  assert.equal(asked.ui.mode, "stop");
  assert.deepEqual(asked.ui.stopping, { name: KEEPER_PICK, ref: PANE_KEEP_EPIC, keeper: { pid: 4100 } });
  for (const width of [80, 120]) {
    const lines = paneKeepFrame(state, { width, ui: asked.ui });
    paneKeepAssertFits(lines, width, `the question at ${width}`);
    const text = lines.map(paneKeepStrip).join(" ").replace(/\s+/g, " ");
    assert.match(text, /Stop the keeper \(pid 4100\)\. The workers it started keep running\./);
    assert.equal(paneKeepStrip(lines.at(-1)!), "y stop · any key cancels");
  }
  // Esc as Node sends it, and every other key: nothing is stopped.
  for (const key of [PANE_KEEP_ESC, paneKeepKey("n"), paneKeepKey("T"), paneKeepKey("q"), { name: "return" }, paneKeepKey("j")]) {
    const out = reduceKey(asked.ui, key);
    assert.equal(out.intent, undefined, JSON.stringify(key));
    assert.equal(out.ui.mode, "browse");
    assert.equal(out.ui.stopping, undefined);
    assert.equal(carry(out.intent), undefined);
  }
  assert.deepEqual(stops, [], "nothing was asked to stop");

  const yes = reduceKey(asked.ui, paneKeepKey("y"));
  assert.deepEqual(yes.intent, { type: "stopKeeper", pid: 4100 }, "the keeper's pid, and no launched process's name");
  assert.equal(yes.ui.mode, "browse");
  assert.equal(carry(yes.intent), "Sent SIGTERM to the keeper (pid 4100). Its workers keep running.");
  assert.deepEqual(stops, [[PANE_KEEP_CODE, 4100]], "once, on y, with the keeper's pid");

  // The terminal check refuses: nothing is asked of the process.
  assert.match(carry(yes.intent, () => ["it is running inside a Claude Code session"])!, /^Not stopped: it is running inside a Claude Code session\./);
  assert.equal(stopKeeperFromPane(reads, undefined, 4100, () => []), "Not stopped: no board is open here.");
  assert.equal(stopKeeperFromPane({ stop: (_c, pid) => ({ stopped: false, outcome: "already_stopped", pid, detail: `The keeper (pid ${pid}) has already stopped.` }) }, PANE_KEEP_CODE, 4100, () => []), "Not stopped: The keeper (pid 4100) has already stopped.");
  assert.equal(stops.length, 1);

  // A keeper that stopped or died, a pane where answering is off, and any other pick: T asks nothing about the keeper.
  for (const held of [PANE_KEEP_DRAINED, PANE_KEEP_DEAD]) {
    const ui = paneKeepSelect(paneKeepBusy(held), KEEPER_PICK);
    assert.deepEqual(reduceKey(ui, paneKeepKey("T")), { ui });
    assert.ok(!paneKeepStrip(paneKeepFrame(paneKeepBusy(held), { width: 120, ui }).at(-1)!).includes("T stop"));
  }
  const blocked = { ...line, answerBlocked: "stdin is not a terminal" };
  assert.deepEqual(reduceKey(blocked, paneKeepKey("T")), { ui: blocked });
  assert.ok(!hint(blocked, 120).includes("T stop"));
  // On a worker's card T is still the launched process's stop, by its name.
  const card = reduceKey(paneKeepSelect(state, "worker-12"), paneKeepKey("T"));
  assert.deepEqual(card.ui.stopping, { name: "tdm-12-claude-3f9a", ref: "TDM-12" });
  assert.deepEqual(reduceKey(card.ui, paneKeepKey("y")).intent, { type: "stopLaunch", name: "tdm-12-claude-3f9a" });
  // A switch to another board drops the question.
  assert.equal(switchedUi(asked.ui).mode, "browse");
  assert.equal(switchedUi(asked.ui).stopping, undefined);
});

test("no key in the pane starts a keeper: on the keeper line and on a board with none, no key sends an intent that could", () => {
  const sent = new Set<string>();
  for (const state of [paneKeepBusy(), paneKeepBusy(PANE_KEEP_DRAINED), paneKeepBusy(PANE_KEEP_LIVE)]) {
    const ui = withState({ ...withState(initialUi(), state), section: "working" }, state);
    for (const ch of "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      const out = reduceKey(ui, paneKeepKey(ch));
      if (out.intent) sent.add(out.intent.type);
    }
  }
  for (const type of sent) assert.ok(!/keep/i.test(type), `an intent named ${type}`);
});

test("stopKeeper checks the pid is the keeper's before one SIGTERM to that pid, and signals nothing otherwise", () => {
  const started = Date.parse(paneKeepAgo(134));
  const file = paneKeepFile({ starts: { "kt-12": 1 } });
  const run = (o: { keep?: KeepFile | undefined; alive?: boolean; startedAt?: number | undefined; pid?: number; kill?: (pid: number, signal: string) => void } = {}) => {
    const kills: [number, string][] = [];
    const probes: number[] = [];
    const out = stopKeeper(
      PANE_KEEP_CODE,
      o.pid ?? 4100,
      {},
      {
        read: () => ("keep" in o ? o.keep : file),
        alive: () => o.alive ?? true,
        startedAt: (pid) => (probes.push(pid), "startedAt" in o ? o.startedAt : started - 4000),
        kill: (pid, signal) => (kills.push([pid, signal]), o.kill?.(pid, signal)),
      }
    );
    return { out, kills, probes };
  };

  // The keeper's own process: it started a few seconds before it wrote `startedAt`. One SIGTERM, to its pid: not to its group, not to a worker.
  const ok = run();
  assert.deepEqual(ok.out, { stopped: true, outcome: "signalled", pid: 4100, detail: "Sent SIGTERM to the keeper (pid 4100). Its workers keep running." });
  assert.deepEqual(ok.kills, [[4100, "SIGTERM"]]);
  assert.deepEqual(ok.probes, [4100], "one start-time check, of that pid");
  // A keeper that took a minute to connect before it wrote its file is still the keeper.
  assert.deepEqual(run({ startedAt: started - 90_000 }).kills, [[4100, "SIGTERM"]]);
  // `ps` reads a start to the second: within the slack is the keeper.
  assert.deepEqual(run({ startedAt: started + KEEP_START_SLACK_MS }).kills, [[4100, "SIGTERM"]]);
  // `ps` gave no answer: the signal is sent, as for a launched process.
  assert.equal(run({ startedAt: undefined }).out.outcome, "signalled");

  // The pid belongs to a process that started after the keeper did: left alone.
  const reused = run({ startedAt: started + 3600_000 });
  assert.deepEqual(reused.out, { stopped: false, outcome: "pid_reused", pid: 4100, detail: "The keeper has ended and pid 4100 now belongs to another process, which was left alone." });
  assert.deepEqual(reused.kills, []);
  assert.equal(run({ startedAt: started + KEEP_START_SLACK_MS + 1000 }).out.outcome, "pid_reused");

  // Nothing to stop, and nothing signalled.
  const none: [Parameters<typeof run>[0], KeepStopResult["outcome"]][] = [
    [{ keep: undefined }, "no_keeper"],
    [{ keep: { ...file, pid: 5200 } }, "another_keeper"],
    [{ keep: { ...file, stopped: { at: paneKeepAgo(1), reason: "drained" } } }, "already_stopped"],
    [{ alive: false }, "already_exited"],
    [{ keep: { ...file, startedAt: "not a time" } }, "error"],
    [{ pid: 1, keep: { ...file, pid: 1 } }, "error"],
    [{ pid: -4100, keep: { ...file, pid: -4100 } }, "error"],
    [{ pid: 0, keep: { ...file, pid: 0 } }, "error"],
  ];
  for (const [o, outcome] of none) {
    const got = run(o);
    assert.equal(got.out.outcome, outcome, JSON.stringify(o));
    assert.equal(got.out.stopped, false);
    assert.deepEqual(got.kills, [], `${outcome}: nothing was signalled`);
  }
  assert.match(run({ keep: { ...file, pid: 5200 } }).out.detail, /The board's keeper is now pid 5200, not the one you were asked about \(pid 4100\)\. Nothing was signalled\./);
  // It ended between the probe and the signal.
  const gone = run({ kill: () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); } });
  assert.equal(gone.out.outcome, "already_exited");
  assert.equal(gone.out.stopped, false);
  // A reader that throws is an answer, not a throw.
  assert.equal(stopKeeper(PANE_KEEP_CODE, 4100, {}, { read: () => { throw new Error("EACCES"); }, kill: () => assert.fail("signalled") }).outcome, "error");
});

/** A child process of this test that does nothing until it is signalled. */
function paneKeepChild(): ChildProcess {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
}

test("stopKeeper for real, on a child of this test: the keeper's own pid gets SIGTERM, a pid that is another process's by now does not", async () => {
  const env = { TANDEM_DATA_DIR: PANE_KEEP_DATA };
  const children: ChildProcess[] = [];
  try {
    // A keeper: keep.json names the child and says it started now.
    const keeper = paneKeepChild();
    children.push(keeper);
    await once(keeper, "spawn");
    const pid = keeper.pid!;
    const now = new Date().toISOString();
    assert.deepEqual(writeKeep("REALKEEP", { pid, startedAt: now, scope: {}, starts: {}, gaveUp: [], lastTickAt: now }, env), { written: true });
    const exited = once(keeper, "exit");
    const out = stopKeeper("REALKEEP", pid, env);
    assert.deepEqual(out, { stopped: true, outcome: "signalled", pid, detail: `Sent SIGTERM to the keeper (pid ${pid}). Its workers keep running.` });
    const [, signal] = await exited;
    assert.equal(signal, "SIGTERM");
    assert.equal(stopKeeper("REALKEEP", pid, env).outcome, "already_exited");

    // A keeper that died an hour ago, whose pid a later process has: that process is left alone.
    const other = paneKeepChild();
    children.push(other);
    await once(other, "spawn");
    const old = new Date(Date.now() - 3600_000).toISOString();
    assert.deepEqual(writeKeep("REUSEDPI", { pid: other.pid!, startedAt: old, scope: {}, starts: {}, gaveUp: [], lastTickAt: old }, env), { written: true });
    const left = stopKeeper("REUSEDPI", other.pid!, env);
    assert.equal(left.outcome, "pid_reused", left.detail);
    assert.equal(left.stopped, false);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null, "the other process is still running");
  } finally {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  }
});

// ── reading keep.json ───────────────────────────────────────────────────────

test("keep.json is read again only when it changed; a live keeper's pid is probed each refresh, and one that died says so", () => {
  const calls = { stamp: 0, read: 0, alive: 0 };
  let stamp: string | undefined = "1:1";
  let file: KeepFile | undefined = paneKeepFile({ gaveUp: [{ taskId: "kt-14", ticketId: "TDM-14", starts: 3, log: "/own/tdm-14-claude-77aa.log" }, { taskId: "kt-15", ticketId: "TDM-15", starts: 3, log: "/etc/passwd" }] });
  let alive = true;
  let outcome: KeepStopResult["outcome"] = "signalled";
  const stops: [string, number][] = [];
  const io: KeepIo = {
    stamp: () => (calls.stamp++, stamp),
    read: () => (calls.read++, file),
    alive: () => (calls.alive++, alive),
    logName: (_code, f) => (f.startsWith("/own/") ? path.basename(f, ".log") : undefined),
    stop: (code, pid) => (stops.push([code, pid]), { stopped: outcome === "signalled", outcome, pid, detail: "" }),
  };
  const reads = createKeepReads(io);
  const first = reads.refresh(PANE_KEEP_CODE);
  // Only a log of this board's launches gets a name to be opened by.
  assert.deepEqual(first, { keep: file, alive: true, logs: { "kt-14": "tdm-14-claude-77aa" } });
  for (let i = 0; i < 3; i++) assert.equal(reads.refresh(PANE_KEEP_CODE), first, "the same object while nothing changed: the caller sees no change");
  assert.deepEqual(calls, { stamp: 4, read: 1, alive: 4 });

  // The owner stops it: the stop gets the pid, and the line says `stopping` until the file changes.
  assert.equal(reads.stop(PANE_KEEP_CODE, 4100).stopped, true);
  assert.deepEqual(stops, [[PANE_KEEP_CODE, 4100]]);
  const stopping = reads.refresh(PANE_KEEP_CODE)!;
  assert.equal(stopping.stopping, true);
  assert.equal(calls.read, 1, "no read: the file did not change");
  assert.equal(paneKeepFleet(paneKeepBusy(stopping), 80).text[0], "  ◆ KEEPING  the board  2h 14m  stopping");
  // The keeper wrote why: read once more, not probed, and it is the stopped line.
  file = { ...file!, stopped: { at: paneKeepAgo(0), reason: "signal" } };
  stamp = "2:2";
  const stopped = reads.refresh(PANE_KEEP_CODE)!;
  assert.deepEqual([stopped.alive, stopped.stopping, calls.read, calls.alive], [false, undefined, 2, 5]);
  assert.equal(paneKeepFleet(paneKeepBusy(stopped), 80).text[0], "  ◇ KEEP STOPPED  stopped by the owner  0s ago");
  reads.refresh(PANE_KEEP_CODE);
  assert.deepEqual([calls.read, calls.alive], [2, 5], "a stopped keeper costs one stat");

  // A new keeper that is killed outright: its file never changes, and the probe says it died.
  file = paneKeepFile({ pid: 4300 });
  stamp = "3:3";
  assert.equal(reads.refresh(PANE_KEEP_CODE)!.alive, true);
  alive = false;
  const died = reads.refresh(PANE_KEEP_CODE)!;
  assert.equal(died.alive, false);
  assert.equal(calls.read, 3);
  assert.match(paneKeepFleet(paneKeepBusy(died), 80).text[0], /KEEP STOPPED {2}died: no reason recorded/);

  // A pid the stop found to be another process's: held as dead from then on, though the probe finds a process.
  file = paneKeepFile({ pid: 4400 });
  stamp = "4:4";
  alive = true;
  assert.equal(reads.refresh(PANE_KEEP_CODE)!.alive, true);
  outcome = "pid_reused";
  assert.equal(reads.stop(PANE_KEEP_CODE, 4400).stopped, false);
  assert.equal(reads.refresh(PANE_KEEP_CODE)!.alive, false);

  // The file is gone, or another board is open: nothing is held.
  stamp = undefined;
  assert.equal(reads.refresh(PANE_KEEP_CODE), undefined);
  assert.equal(reads.refresh(undefined), undefined);
});

test("the real reads, from a keep.json in the data dir: a live keeper by its pid, its gave-up ticket's log by the launch's name", () => {
  const env = { TANDEM_DATA_DIR: PANE_KEEP_DATA };
  const code = "REALREAD";
  const log = launchLogPath(code, "tdm-14-claude-77aa", env)!;
  const now = new Date().toISOString();
  // This test's own pid: a process that exists. Nothing signals it (the probe is signal 0).
  const file: KeepFile = { pid: process.pid, startedAt: now, scope: {}, starts: { "kt-14": 3 }, gaveUp: [{ taskId: "kt-14", ticketId: "TDM-14", starts: 3, log }, { taskId: "kt-15", starts: 3, log: path.join(PANE_KEEP_DATA, "elsewhere.log") }], lastTickAt: now };
  assert.deepEqual(writeKeep(code, file, env), { written: true });
  const reads = createKeepReads(keepIo(env));
  const held = reads.refresh(code);
  assert.deepEqual(held, { keep: file, alive: true, logs: { "kt-14": "tdm-14-claude-77aa" } });
  assert.equal(reads.refresh(code), held);
  // A file that is not keep.json's shape is no keeper.
  fs.writeFileSync(keepPath(code, env)!, "{ not json");
  assert.equal(reads.refresh(code), undefined);
});
