/**
 * Behaviour on the pane's main view: one machine of one plan drawn under the
 * Board, `m` to the next, the reads behind it. Fakes only: the board is a task
 * list, the gateway a recorder, and nothing is written anywhere.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TANDEM_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "pane-behave-main-"));

import { parseAppChartNotes } from "../src/appchart.js";
import type { Gateway } from "../src/gateway.js";
import { planChartLines, planChartParts } from "../src/pane/appview.js";
import { createBehaveReads, renderFrame, type BehaveData } from "../src/pane/index.js";
import { behavePlanOf, initialUi, reduceKey, withState, type PaneUi } from "../src/pane/keys.js";
import { BEHAVE_BARE_MIN_ROWS, BEHAVE_CUT_MIN, BOARD_BESIDE_MACHINE, behavePlan, boardModel, renderPane, unchartedPlan } from "../src/pane/render.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";
import type { DecisionQuestion } from "../src/vcs.js";

const BEHAVE_MAIN_NOW = Date.parse("2026-12-02T12:00:00Z");
const behaveMainVisible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;

/** "Launch agents from the board": the epic carries a chart of its own; TDM-14 and TDM-15 change one machine, TDM-16 another, TDM-17 none. */
const BEHAVE_MAIN_LAUNCH_EPIC =
  "Launch an agent on a ticket straight from the board.\n\nStatechart: one ticket, launched\n  approved -> executing : agent_launch\n  executing -> done [final] : task_complete\n  executing -> approved : the process dies";
const BEHAVE_MAIN_LAUNCH = [
  { n: 14, state: "executing", title: "Start a process for a ticket", body: "Add agent_launch.\n\nStatechart: app / a launched process\n  queued -> starting : launch\n  starting -> running : the process answers\n  starting -> failed : it exits [before answering]\n  running -> done [final] : it completes its ticket\n  running -> failed : it exits\n\nDone when a launched process claims its ticket." },
  { n: 15, state: "approved", title: "Stall detection", body: "Mark a silent process stalled.\n\nStatechart: app / a launched process\n  running -> stalled : no heartbeat [15 minutes]\n  stalled -> running : heartbeat\n  stalled -> failed : stop\n\nDone when a silent process shows as stalled." },
  { n: 16, state: "approved", title: "L launches the selected ticket", body: "Add L to the Board.\n\nStatechart: pane / the launch prompt\n  closed -> asking : L\n  asking -> closed : esc\n  asking -> launched [final] : y\n\nDone when y starts the process." },
  { n: 17, state: "approved", title: "Docs for agent_launch", body: "Write docs/LAUNCH.md.\nDone when the doc lists every flag." },
];
/** "Share a note by email": one ticket with a chart, none on the epic. */
const BEHAVE_MAIN_SHARE = [
  { n: 51, title: "Share button", body: "Add a Share button.\n\nStatechart: the send form\n  closed -> open : click Share\n  open -> closed : cancel\n  open -> sent [final] : send\n\nDone when the form sends the note." },
  { n: 52, title: "Delivery log", body: "Log every send.\nDone when each send writes a line." },
];

function behaveMainQuestion(): DecisionQuestion {
  return {
    id: "q-1a2b3c4d",
    key: "k-q-1a2b3c4d",
    status: "open",
    question: 'TDM-14 "Start a process for a ticket": new dependency execa (package.json). Allow it?',
    repo: "/Users/owner/work/tandem",
    branch: "tandem/tdm-14",
    ticket: { taskId: "bm-14", ticketId: "TDM-14", title: "Start a process for a ticket" },
    about: { source: "detector", kind: "dependency", name: "execa", file: "package.json" },
    askedAt: "2026-12-02T11:56:00Z",
    reason: "Spawning the child with execa keeps the stdio handling short",
    has: [],
  };
}

/**
 * A board of three epics, in board order: "Release prep" (no chart, the newest),
 * "Share a note by email" (`share`: its state; proposed is waiting on the owner)
 * and "Launch agents from the board". `charts: false` takes every statechart out
 * of every body; `question`: a decision card waiting; `launch`: the launch
 * tickets' states, by number.
 */
function behaveMainState(o: { share?: "proposed" | "approved" | "done"; charts?: boolean; question?: boolean; launch?: Record<number, string> } = {}): PaneState {
  const share = o.share ?? "approved";
  const strip = (body: string) => (o.charts === false ? body.replace(/Statechart:[^\n]*\n(?: {2}[^\n]*\n?)*/g, "") : body);
  const shareTicket = share === "done" ? "done" : share;
  const epics = [
    { id: "be-prep", title: "Release prep", state: "approved", counts: { approved: 1 }, drained: false },
    { id: "be-share", title: "Share a note by email", state: share === "proposed" ? "proposed" : "approved", counts: { [shareTicket]: 2 }, drained: share === "done" },
    { id: "be-launch", title: "Launch agents from the board", state: "approved", counts: { executing: 1, approved: 3 }, drained: false },
  ];
  const tasks = [
    { id: "bm-1", ticketId: "TDM-1", ticket: 1, state: "approved", payload: { title: "Tag the release", body: "Tag it.\nDone when the tag exists.", epicId: "be-prep" } },
    ...BEHAVE_MAIN_SHARE.map((t) => ({ id: `bm-${t.n}`, ticketId: `TDM-${t.n}`, ticket: t.n, state: shareTicket, payload: { title: t.title, body: strip(t.body), epicId: "be-share" } })),
    ...BEHAVE_MAIN_LAUNCH.map((t) => ({ id: `bm-${t.n}`, ticketId: `TDM-${t.n}`, ticket: t.n, state: o.launch?.[t.n] ?? t.state, payload: { title: t.title, body: strip(t.body), epicId: "be-launch" } })),
  ];
  const working = [{ taskId: "bm-14", ticketId: "TDM-14", title: "Start a process for a ticket", holder: "launch-worker", minutesHeld: 9, stalled: false }];
  const listed = [
    { id: "be-prep", createdAt: "2026-12-02T11:30:00Z", payload: { title: "Release prep", body: "Tag and publish." } },
    { id: "be-share", createdAt: "2026-12-02T10:00:00Z", payload: { title: "Share a note by email", body: "Let a user share a note by email." } },
    { id: "be-launch", createdAt: "2026-12-02T11:00:00Z", payload: { title: "Launch agents from the board", body: strip(BEHAVE_MAIN_LAUNCH_EPIC) } },
  ];
  return {
    canvas: { name: "Demo", code: "DEMOCODE", url: "" },
    code: "DEMOCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: o.question ? [behaveMainQuestion()] : [], proposedEpics: share === "proposed" ? 1 : 0, proposedTasks: share === "proposed" ? 2 : 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, listed),
    fires: [
      { at: "2026-12-02T11:20:00Z", ruleId: "factory-sdk", verdict: "deny", repo: "/Users/owner/work/tandem", taskId: "bm-3", ticketId: "TDM-3" },
      { at: "2026-12-02T11:48:00Z", ruleId: "allow-zod", verdict: "allow", repo: "/Users/owner/work/tandem", taskId: "bm-7", ticketId: "TDM-7" },
    ],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-02T12:00:00Z",
  };
}

/** What the screen holds once both reads for the launch plan are in: the epic's text, and an app chart with nothing built. */
const behaveMainRead = (): BehaveData => ({
  epicId: "be-launch",
  epic: { ok: true, id: "be-launch", title: "Launch agents from the board", state: "approved", body: BEHAVE_MAIN_LAUNCH_EPIC },
  appChart: { regions: [], problems: [], exists: false },
});

/** The live screen's frame, with Behaviour on (as `draw` passes it) unless `behave` is false. */
function behaveMainFrame(state: PaneState, ui: PaneUi, width: number, height: number, behave: { read?: BehaveData } | false = { read: behaveMainRead() }): string[] {
  return renderFrame(state, ui, { width, height, color: false, frames: true, now: BEHAVE_MAIN_NOW, ...(behave ? { behave } : {}) });
}

const behaveMainUi = (state: PaneState) => withState(initialUi(), state);
const behaveMainPress = (ui: PaneUi, name: string, sequence = name) => reduceKey(ui, { name, sequence }).ui;
/** The Board focused, its selection moved to the row `key`: to the top, then j until it is there. */
function behaveMainSelect(ui: PaneUi, key: string): PaneUi {
  let next = ui;
  for (let i = 0; i < 5 && next.section !== "board"; i++) next = behaveMainPress(next, "tab");
  assert.equal(next.section, "board");
  next = behaveMainPress(next, "home");
  for (let i = 0; i < 40 && next.boardKey !== key; i++) next = behaveMainPress(next, "j");
  assert.equal(next.boardKey, key, `the Board has a row ${key}`);
  return next;
}
const behaveMainHead = (lines: string[]) => lines.find((l) => /Behaviour {2}/.test(l));

test("a main view with a charted plan draws its first machine under the Board, headed with the epic, machine 1 of N and the key; every line fits at 60 and at 130 columns", () => {
  const state = behaveMainState();
  const ui = behaveMainUi(state);
  for (const [width, height] of [[60, 60], [130, 50], [80, 60]] as const) {
    const lines = behaveMainFrame(state, ui, width, height);
    assert.equal(lines.length, height);
    for (const l of lines) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
    const text = lines.join("\n");
    assert.match(behaveMainHead(lines) ?? "", /^╭─ 3 Behaviour {2}La[^·]* · in motion(?: · TDM-14)? · machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next ─+╮/, `at ${width}`);
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    // The first machine: its label and what is built of it, its drawing, what each ticket does to it.
    assert.ok(at(/Behaviour {2}/) < at(/app \/ a launched process {2}\d+\/\d+ built/) && at(/app \/ a launched process/) < at(/\(1\) TDM-14 {2}being built by launch-worker/));
    // How far its ticket is leads the ticket's line; what it does to the machine follows (on the next line when the pane is narrow).
    assert.match(text, /being built by launch-worker(?: · \d+m)? · creates/);
    assert.match(text, /\(2\) TDM-15 {2}adds 1 state and 3 transitions/);
    assert.match(text, /no heartbeat \[15 minutes\]/);
    // One machine at a time: the plan's other machine and the epic's own chart are not on screen.
    assert.doesNotMatch(text, /pane \/ the launch prompt|one ticket, launched|TDM-16 {2}creates/);
    // Under the Board, above Recent.
    assert.ok(at(/Board {2}/) < at(/Behaviour {2}/) && at(/Behaviour {2}/) < at(/─ 5 Recent/));
  }
  // In two columns it is a band across the whole width, where the machine is a diagram and the title is whole.
  const wide = behaveMainFrame(state, ui, 130, 50);
  const head = behaveMainHead(wide)!;
  assert.equal(behaveMainVisible(head), 130);
  assert.match(head, /3 Behaviour {2}Launch agents from the board · in motion · TDM-14 · machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  // TDM-14 is executing: what it adds is in the heavy dash of work under way, not the light dash of a plan.
  assert.match(wide.join("\n"), /╏ queued ├/);
  assert.ok(wide.some((l) => /1 Waiting.*╮ ╭─ 4 Fleet/.test(l)), "the two columns are still above it");
  // The footer names the key while a plan is drawn.
  assert.match(wide.at(-1)!, / · m machine · /);
  // Flat (no frames), every line the screen has: the same section, indented under its heading.
  const flat = renderPane(state, { width: 70, now: BEHAVE_MAIN_NOW, behave: { read: behaveMainRead() } });
  const i = flat.findIndex((l) => /^ {2}Behaviour {2}Launch a[^·]* · in motion · TDM-14 · machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next$/.test(l));
  assert.ok(i > 0 && /^ {2}app \/ a launched process {2}\d+\/\d+ built/.test(flat[i + 1]), flat.slice(i, i + 2).join("\n"));
  for (const l of flat) assert.ok(behaveMainVisible(l) <= 70);
  // A snapshot names no key.
  assert.match(renderPane(state, { width: 70, keys: false, behave: {} }).join("\n"), /Behaviour {2}Launch agents f[^·]* · in motion · TDM-14 · machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)?\n/);
});

test("the heading never loses the count or the key: the epic's title is what is cut, down to nothing", () => {
  const state = behaveMainState();
  const ui = behaveMainUi(state);
  for (let width = 44; width <= 140; width += 3) {
    const head = behaveMainHead(behaveMainFrame(state, ui, width, 70))!;
    assert.ok(head, `a heading at ${width}`);
    assert.ok(behaveMainVisible(head) <= width);
    assert.match(head, /machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/, `at ${width}: ${head}`);
  }
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 60, 70))!, /3 Behaviour {2}La… · in motion · machine 1 of 3/);
  // The plan's state is kept before the title is: the word from 56 columns, the executing ticket's ref with it from 80.
  for (let width = 56; width <= 140; width += 4) {
    const head = behaveMainHead(behaveMainFrame(state, ui, width, 70))!;
    assert.match(head, width >= 80 ? / · in motion · TDM-14 · machine 1 of 3/ : /in motion(?: · TDM-14)? · machine 1 of 3/, `at ${width}: ${head}`);
  }
  assert.doesNotMatch(behaveMainHead(behaveMainFrame(state, ui, 44, 70))!, /in motion/, "44 columns hold the count and the key and no more");
});

test("m goes to the next machine and wraps after the last; the epic's own chart is the last, and says so while its text is being read or cannot be", () => {
  const state = behaveMainState();
  const ui = behaveMainUi(state);
  assert.equal(ui.behave, undefined);
  const second = behaveMainPress(ui, "m");
  assert.deepEqual(second.behave, { epicId: "be-launch", machine: 1 });
  const two = behaveMainFrame(state, second, 60, 60).join("\n");
  assert.match(two, /3 Behaviour {2}La… · in motion · machine 2 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  assert.match(two, /pane \/ the launch prompt {2}\d+\/\d+ built/);
  assert.match(two, /\(3\) TDM-16 {2}creates pane \/ the launch prompt/);
  assert.doesNotMatch(two, /app \/ a launched process {2}not built|one ticket, launched/);

  const third = behaveMainPress(second, "m");
  const three = behaveMainFrame(state, third, 60, 60).join("\n");
  assert.match(three, /machine 3 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  assert.match(three, /one ticket, launched {2}the epic's own chart/);
  assert.match(three, /agent_launch/);
  assert.match(three, /the process dies/);
  assert.doesNotMatch(three, /pane \/ the launch prompt/);
  // Before the epic's text is read it is counted from the board row, and says it is coming.
  const early = behaveMainFrame(state, third, 60, 60, {}).join("\n");
  assert.match(early, /machine 3 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  assert.match(early, /the epic's statechart {2}the epic's own chart *│\n│ reading it…/);
  const failed = behaveMainFrame(state, third, 60, 60, { read: { epicId: "be-launch", epic: { ok: false, id: "be-launch", error: "HTTP 500. Try again." } } }).join("\n");
  assert.match(failed, /Could not read the epic itself: HTTP 500\./);

  // After the last: the first again.
  const wrapped = behaveMainPress(third, "m");
  const one = behaveMainFrame(state, wrapped, 60, 60).join("\n");
  assert.match(one, /machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  assert.match(one, /app \/ a launched process {2}\d+\/\d+ built/);
  assert.deepEqual(behaveMainFrame(state, wrapped, 60, 60), behaveMainFrame(state, ui, 60, 60), "the same screen as at the start");

  // M is still the move key, and with a plan open (it draws them all) m does nothing.
  assert.equal(reduceKey(ui, { name: "m", sequence: "M", shift: true }).ui.behave, undefined);
  const open = reduceKey(behaveMainSelect(ui, "epic:be-launch"), { name: "p", sequence: "p" }).ui;
  assert.equal(open.plan?.epicId, "be-launch");
  assert.equal(behaveMainPress(open, "m").behave, undefined);
  // The open plan draws its machines itself; under 150 columns the strip under it (TDM-73) has the machine in flight on one line.
  assert.deepEqual(
    behaveMainFrame(state, open, 60, 60).filter((l) => /Behaviour {2}/.test(l)),
    behaveMainFrame(state, open, 60, 60).filter((l) => /^ {2}Behaviour {2}app \/ a launch… {2}◐ queued/.test(l)),
    "the open plan draws its machines itself; the strip's one line is the only Behaviour"
  );
  assert.match(behaveMainFrame(state, open, 60, 60).join("\n"), /HOW IT WILL BEHAVE {2}2 machines it changes/);
});

test("which plan: the epic the selection is on, else the newest in motion, else the first waiting on the owner, else the newest with work not finished; only epics that carry a chart", () => {
  const model = (s: PaneState) => boardModel(s);
  // Nothing selected: the epic in motion (TDM-14 is executing), which is also the newest unfinished one that carries a chart (Release prep is newer and has none).
  const approved = behaveMainState();
  assert.equal(behavePlan(model(approved))?.id, "be-launch");
  assert.equal(behavePlan(model(approved), { section: "recent" })?.id, "be-launch");
  // The epic in motion comes before one waiting on the owner.
  const waiting = behaveMainState({ share: "proposed" });
  assert.equal(behavePlan(model(waiting), { section: "recent" })?.id, "be-launch");
  // With nothing executing, an epic waiting on the owner comes first, whatever its age; with none waiting, the newest with work not finished.
  const idle = { 14: "approved" };
  const idleWaiting = behaveMainState({ share: "proposed", launch: idle });
  assert.equal(behavePlan(model(idleWaiting), { section: "recent" })?.id, "be-share");
  assert.equal(behavePlan(model(behaveMainState({ launch: idle })), { section: "recent" })?.id, "be-launch");
  // Of two in motion, the newest: Share (10:00) has a ticket executing too, and Launch (11:00) is newer.
  const both = behaveMainState();
  both.tickets!.epics.find((e) => e.id === "be-share")!.tickets[0].state = "executing";
  assert.equal(behavePlan(model(both), { section: "recent" })?.id, "be-launch");
  // The selection wins: an epic heading or one of its tickets on the focused Board, an epic's row under Waiting.
  assert.equal(behavePlan(model(waiting), { section: "board", boardKey: "epic:be-share" })?.id, "be-share");
  assert.equal(behavePlan(model(waiting), { section: "board", boardKey: "ticket:bm-16" })?.id, "be-launch");
  assert.equal(behavePlan(model(approved), { section: "board", boardKey: "ticket:bm-51" })?.id, "be-share");
  assert.equal(behavePlan(model(approved), { section: "waiting", approval: { kind: "epic", id: "be-share", title: "Share a note by email", proposed: 2 } })?.id, "be-share");
  // A selection on an epic with no chart picks nothing: the next rule answers.
  assert.equal(behavePlan(model(approved), { section: "board", boardKey: "epic:be-prep" })?.id, "be-launch");
  assert.equal(behavePlan(model(waiting), { section: "board", boardKey: "ticket:bm-1" })?.id, "be-launch");
  assert.equal(behavePlan(model(idleWaiting), { section: "board", boardKey: "ticket:bm-1" })?.id, "be-share");
  // A finished epic is shown only while the selection is on it.
  const done = behaveMainState({ share: "done", launch: { 14: "done", 15: "done", 16: "done", 17: "done" } });
  assert.equal(behavePlan(model(done)), undefined);
  assert.equal(behavePlan(model(done), { section: "board", boardKey: "ticket:bm-15" })?.id, "be-launch");

  // On screen: the waiting epic's one machine, with no key to name (there is no next one).
  // With Waiting focused and nothing but this plan waiting, the plan itself is on screen (it draws its machines); Esc gives the rows back, and Behaviour.
  const shown = behaveMainUi(waiting);
  assert.deepEqual(shown.plan, { epicId: "be-share", from: "waiting", selected: 0 });
  // Not drawn over an open plan: the one Behaviour line is the strip's (TDM-73), the machine in flight on one line.
  assert.match(behaveMainHead(behaveMainFrame(waiting, shown, 80, 60, {})) ?? "", /^ {2}Behaviour {2}app \/ a launched .* {2}◐ queued/, "not drawn over an open plan");
  const ui = behaveMainPress(shown, "escape");
  assert.equal(behavePlanOf(ui)?.id, "be-share");
  const lines = behaveMainFrame(waiting, ui, 80, 60, {});
  // Its heading says it waits on the owner, and names the epic being worked meanwhile.
  assert.match(behaveMainHead(lines)!, /3 Behaviour {2}(?:Sha\S* · )?waiting · in motion: Launch agents f… · machine 1 of 1(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? ─/);
  assert.match(lines.join("\n"), /app \/ the send form {2}\d+\/\d+ built/);
  assert.equal(behaveMainPress(ui, "m").behave?.machine, 1, "m still counts; the screen wraps it onto the one machine");
  assert.match(behaveMainHead(behaveMainFrame(waiting, behaveMainPress(ui, "m"), 80, 60, {}))!, /machine 1 of 1/);
});

test("selecting another epic's ticket on the Board switches the plan, at its first machine; coming back starts at the first machine again", () => {
  const state = behaveMainState();
  let ui = behaveMainSelect(behaveMainUi(state), "ticket:bm-16");
  ui = behaveMainPress(ui, "m");
  for (const width of [60, 130]) {
    const launch = behaveMainFrame(state, ui, width, 60).join("\n");
    assert.match(launch, /3 Behaviour {2}La.* · in motion.* · machine 2 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
    assert.match(launch, /pane \/ the launch prompt {2}\d+\/\d+ built/);
  }
  // Moving inside the same plan keeps the machine.
  ui = behaveMainPress(ui, "j");
  assert.equal(ui.boardKey, "ticket:bm-17");
  assert.deepEqual(ui.behave, { epicId: "be-launch", machine: 1 });

  // A ticket of another epic: its plan, its first machine, and the position on the old plan is gone.
  ui = behaveMainSelect(ui, "ticket:bm-51");
  assert.equal(ui.behave, undefined);
  for (const width of [60, 130]) {
    const share = behaveMainFrame(state, ui, width, 60, {});
    // Nobody is on it: `approved`. At 130 columns the heading also names the epic that is being worked.
    assert.match(behaveMainHead(share)!, width === 60 ? /3 Behaviour {2}Share a note by… · ready · machine 1 of 1 ─/ : /3 Behaviour {2}Share a note by email · ready · in motion: Launch agents f… · machine 1 of 1(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? ─/);
    assert.match(share.join("\n"), /app \/ the send form {2}\d+\/\d+ built/);
    assert.doesNotMatch(share.join("\n"), /pane \/ the launch prompt|a launched process {2}not/);
    for (const l of share) assert.ok(behaveMainVisible(l) <= width);
  }
  // A read held for the other plan is not drawn on this one.
  assert.deepEqual(behaveMainFrame(state, ui, 60, 60, { read: behaveMainRead() }), behaveMainFrame(state, ui, 60, 60, {}));

  // Back on the first plan: its first machine.
  ui = behaveMainSelect(ui, "ticket:bm-16");
  assert.equal(ui.behave, undefined);
  assert.match(behaveMainFrame(state, ui, 60, 60).join("\n"), /machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next[\s\S]*app \/ a launched process {2}\d+\/\d+ built/);

  // The same when the board changes under the position: the plan it was set on finished and another is shown.
  const parked = behaveMainPress(behaveMainUi(state), "m");
  assert.equal(parked.behave?.epicId, "be-launch");
  const after = withState(parked, behaveMainState({ launch: { 14: "done", 15: "done", 16: "done", 17: "done" } }));
  assert.equal(behavePlanOf(after)?.id, "be-share");
  assert.equal(after.behave, undefined);
});

test("a short terminal shows only the heading line, on one column and on two; with rows for four lines of the machine, its first lines and a line counting the rest", () => {
  const state = behaveMainState();
  const ui = behaveMainUi(state);
  const more = /↓ (\d+) more lines? · tab to Behaviour, then j\/k scrolls/;
  for (const [width, height] of [[60, 20], [130, 16], [60, 14]] as const) {
    const lines = behaveMainFrame(state, ui, width, height);
    assert.equal(lines.length, height);
    const head = behaveMainHead(lines)!;
    assert.match(head, /^── 3 Behaviour {2}La.* · in motion.* · machine 1 of 3(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next ─+$/, `${width}x${height}`);
    assert.equal(behaveMainVisible(head), width);
    assert.doesNotMatch(lines.join("\n"), /a launched process|TDM-14 {2}creates/);
    // m still moves, and the heading says where it is.
    assert.match(behaveMainHead(behaveMainFrame(state, behaveMainPress(ui, "m"), width, height))!, /machine 2 of 3/);
  }
  // Rows for some of the machine and not all of it: it is cut at the bottom, and the last line counts what is not shown.
  for (const [width, height] of [[60, 26], [130, 24]] as const) {
    const lines = behaveMainFrame(state, ui, width, height);
    assert.equal(lines.length, height);
    for (const l of lines) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
    const top = lines.findIndex((l) => /^╭─ 3 Behaviour {2}/.test(l));
    const last = lines.findIndex((l) => more.test(l));
    assert.ok(top >= 0 && last > top + BEHAVE_CUT_MIN && lines[last + 1].startsWith("╰"), lines.join("\n"));
    assert.match(lines[top + 1], /app \/ a launched process {2}\d+\/\d+ built/);
    // The lines shown and the lines counted are the whole machine, as a tall screen draws it.
    const tall = behaveMainFrame(state, ui, width, 90);
    const from = tall.findIndex((l) => /^╭─ 3 Behaviour {2}/.test(l));
    const whole = tall.slice(from + 1, tall.findIndex((l, i) => i > from && l.startsWith("╰")));
    assert.deepEqual(lines.slice(top + 1, last), whole.slice(0, last - top - 1));
    assert.equal(Number(more.exec(lines[last])![1]), whole.length - (last - top - 1));
  }
  // The terminal grows: the drawing is whole.
  const grown = behaveMainFrame(state, ui, 60, 60).join("\n");
  assert.match(grown, /app \/ a launched process {2}\d+\/\d+ built[\s\S]*solid built · ╍ being built/);
  assert.doesNotMatch(grown, more);
  // The Board focused: the machine whole under its list; cut when the Board is down to its 8 rows; its heading line when not four lines of it fit, and with a ticket open in full.
  const board = behaveMainSelect(ui, "ticket:bm-15");
  assert.match(behaveMainFrame(state, board, 60, 60).join("\n"), /╭─ 2 Board[\s\S]*TDM-17[\s\S]*├─ 3 Behaviour[\s\S]*app \/ a launched process[\s\S]*solid built · ╍ being built/);
  const tight = behaveMainFrame(state, board, 60, 30);
  const divider = tight.findIndex((l) => /^├─ 3 Behaviour {2}/.test(l));
  assert.equal(divider - tight.findIndex((l) => /^╭─ 2 Board/.test(l)) - 1, BOARD_BESIDE_MACHINE, "the Board keeps 8 rows of list");
  assert.ok(tight.slice(0, divider).some((l) => /^│ › +TDM-15/.test(l)), "the selected row is among them");
  assert.match(tight.slice(divider).join("\n"), more);
  const short = behaveMainFrame(state, board, 60, 18);
  assert.match(behaveMainHead(short)!, /^── 3 Behaviour/);
  assert.match(short.join("\n"), /TDM-17/, "the Board still lists its tickets");
  const opened = behaveMainPress(board, "i");
  assert.equal(opened.boardOpen, "bm-15");
  // With a ticket open in full the strip under it (TDM-73) has the machine in flight on one line, in place of the heading line.
  assert.match(behaveMainHead(behaveMainFrame(state, opened, 60, 60))!, /^ {2}3 Behaviour {2}app \/ a launch… {2}◐ queued/);
});

test("a decision card is never drawn smaller, and Waiting never moves, because of the section", () => {
  const state = behaveMainState({ question: true });
  const ui = behaveMainUi(state);
  /** The card as drawn: every line of it, in the column it is in. */
  const card = (lines: string[]) => lines.filter((l) => /^│ {3}[┌│└]/.test(l)).map((l) => l.slice(0, 58));
  let drawn = 0;
  let headed = 0;
  for (const width of [50, 60, 80, 130, 160]) {
    for (let height = 8; height <= 90; height++) {
      const without = behaveMainFrame(state, ui, width, height, false);
      const lines = behaveMainFrame(state, ui, width, height);
      assert.equal(lines.length, height);
      for (const l of lines) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
      assert.deepEqual(card(lines), card(without), `the card at ${width}x${height}`);
      const at = (ls: string[]) => ls.findIndex((l) => /Waiting/.test(l));
      assert.equal(at(lines), at(without), `Waiting at ${width}x${height}`);
      if (lines.some((l) => /a launched process {2}\d+\/\d+ built/.test(l))) drawn++;
      else if (behaveMainHead(lines)) headed++;
      // With no room to spare the screen is the one it was without the section.
      else assert.deepEqual(lines, without, `${width}x${height}`);
    }
  }
  assert.ok(drawn > 0 && headed > 0, `drawn whole on ${drawn} screens, as a heading on ${headed}`);
  // Room for everything: the card at its fullest and the machine whole under it.
  const tall = behaveMainFrame(state, ui, 60, 90).join("\n");
  assert.match(tall, /enter {2}OWN WORDS[\s\S]*╭─ 3 Behaviour[\s\S]*app \/ a launched process {2}\d+\/\d+ built/);
});

test("a board with no charts gets one heading line saying its plan has no state machine, and nothing else: m does nothing and nothing is read", async () => {
  for (const question of [false, true]) {
    const state = behaveMainState({ charts: false, question, share: "proposed" });
    assert.ok(state.tickets!.epics.every((e) => !e.charts && e.tickets.every((t) => !t.charts && !t.chartText)), "no chart on the board");
    // Esc first: with nothing but the proposed epic waiting its plan shows by itself, and a plan is drawn without Behaviour.
    let ui = behaveMainPress(behaveMainUi(state), "escape");
    assert.equal(behavePlanOf(ui), undefined);
    assert.deepEqual(behaveMainPress(ui, "m"), ui);
    for (let section = 0; section < 5; section++) {
      for (const width of [50, 60, 80, 130]) {
        for (const height of [10, 24, 40, 60]) {
          const lines = behaveMainFrame(state, ui, width, height, {});
          const said = lines.filter((l) => /Behaviour/.test(l));
          assert.doesNotMatch(lines.join("\n"), /m machine|machine \d+ of/, `${ui.section} at ${width}x${height}`);
          if (height < BEHAVE_BARE_MIN_ROWS) {
            // A short pane keeps its rows for the board: the line is left out and the frame is as without the option.
            assert.deepEqual(lines, behaveMainFrame(state, ui, width, height, false), `${ui.section} at ${width}x${height}`);
          } else {
            // One line at most (it gives way as Behaviour's heading always has), and with room to spare it is there.
            assert.ok(said.length <= 1, `one line at most, ${ui.section} at ${width}x${height}`);
            if (said.length) assert.match(said[0], /Behaviour {2}.*no state machine in this epic/);
            // Under the strip (TDM-73: the rules list, a question card on one column) the line is left out: the strip shows no machine and no heading line.
            const strip = ui.section === "rules" || (question && ui.section === "waiting" && width < 120);
            if (height >= 60) assert.equal(said.length, strip ? 0 : 1, `drawn with room to spare, ${ui.section} at ${width}x${height}`);
          }
        }
      }
      ui = behaveMainPress(ui, "tab");
    }
    const plain = renderPane(state, { width: 70, behave: {} });
    assert.equal(plain.filter((l) => /Behaviour/.test(l)).length, 1);
    // The plan it names: the one the selection is on, else the one waiting on the owner.
    assert.match(plain.find((l) => /Behaviour/.test(l))!, /Behaviour {2}Share a note by email · no state machine in this epic/);
    assert.equal(unchartedPlan(boardModel(state), { section: "board", boardKey: "epic:be-launch" })?.id, "be-launch");
  }
  // A board with no open epic says nothing, and so does one where an open epic carries a chart (that one is drawn, or the selection is elsewhere).
  const finished = behaveMainState({ charts: false, share: "done", launch: { 14: "done", 15: "done", 16: "done", 17: "done" } });
  const drained = { ...finished, epics: finished.epics.map((e) => ({ ...e, drained: true })), tickets: { ...finished.tickets!, epics: finished.tickets!.epics.map((e) => ({ ...e, drained: true })) } } as PaneState;
  assert.equal(unchartedPlan(boardModel(drained)), undefined);
  assert.doesNotMatch(renderPane(drained, { width: 70, behave: {} }).join("\n"), /Behaviour/);
  assert.equal(unchartedPlan(boardModel(behaveMainState())), undefined);
  // A charted board without the option (a snapshot, an older caller) is drawn as before too.
  assert.doesNotMatch(renderPane(behaveMainState(), { width: 70 }).join("\n"), /Behaviour/);

  const paths: string[] = [];
  const gateway = { get: async (p: string) => void paths.push(p), getIfAvailable: async (p: string) => void paths.push(p) } as unknown as Gateway;
  const reads = createBehaveReads(gateway, () => assert.fail("nothing was read"));
  reads.sync(behavePlanOf(behaveMainUi(behaveMainState({ charts: false }))));
  reads.sync(undefined);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(paths, []);
  assert.equal(reads.data(), undefined);
});

test("the reads: the app chart and the epic's own text, for the plan shown only, once each; again when the plan changes or a charted ticket of it changes state", async () => {
  const paths: string[] = [];
  let answered = 0;
  const gateway = {
    get: async (p: string) => {
      paths.push(p);
      const id = p.split("/").pop()!;
      return { action: { id, type: "epic", state: "approved", payload: { title: "Launch agents from the board", body: BEHAVE_MAIN_LAUNCH_EPIC } } };
    },
    getIfAvailable: async (p: string) => {
      paths.push(p);
      return { document: { id: "d", name: "App chart" }, notes: [] };
    },
    patch: async () => assert.fail("no write"),
  } as unknown as Gateway;
  const reads = createBehaveReads(gateway, () => answered++);
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const epicOf = (s: PaneState, id: string) => boardModel(s).epics.find((e) => e.id === id)!;
  const state = behaveMainState();

  reads.sync(epicOf(state, "be-launch"));
  assert.deepEqual(reads.data(), { epicId: "be-launch" }, "held at once, before any answer");
  await settle();
  assert.deepEqual([...paths].sort(), ["/api/canvas/actions/be-launch", "/api/canvas/documents/App%20chart/notes"], "one request each, and no ticket is read");
  assert.equal(answered, 2);
  const held = reads.data()!;
  assert.equal(held.epic?.ok && held.epic.body, BEHAVE_MAIN_LAUNCH_EPIC);
  assert.ok(held.appChart);

  // The same plan, frame after frame, and a new board read that changed nothing of it: no request.
  for (let i = 0; i < 5; i++) reads.sync(epicOf(behaveMainState(), "be-launch"));
  await settle();
  assert.equal(paths.length, 2);

  // A charted ticket of it changed state: both again, and what is on screen stays until the answers.
  reads.sync(epicOf(behaveMainState({ launch: { 15: "executing" } }), "be-launch"));
  assert.equal(reads.data(), held);
  await settle();
  assert.equal(paths.length, 4);
  // A ticket with no chart changing state reads nothing.
  reads.sync(epicOf(behaveMainState({ launch: { 15: "executing", 17: "done" } }), "be-launch"));
  await settle();
  assert.equal(paths.length, 4);

  // Another plan: only what it needs (its tickets carry a chart, the epic itself none), and nothing of the old plan's own text
  // is kept. The app chart is the board's, not the plan's: it stays on screen until the new answer (TDM-108).
  reads.sync(epicOf(state, "be-share"));
  assert.deepEqual(reads.data(), { epicId: "be-share", appChart: held.appChart });
  await settle();
  assert.deepEqual(paths.slice(4), ["/api/canvas/documents/App%20chart/notes"]);
  assert.equal(reads.data()?.epic, undefined);

  // No plan left: nothing held.
  reads.sync(undefined);
  assert.equal(reads.data(), undefined);
});

test("the machine is drawn on what is built once the app chart is read, and a ticket whose chart has an error is named under it", () => {
  const stored = parseAppChartNotes([
    { noteId: "n-1", body: `## app\n\n### a launched process\n\n${["```text", "Statechart: app / a launched process", "start: queued", "queued -> starting : launch", "starting -> running : the process answers", "```"].join("\n")}\n` },
  ]);
  const state = behaveMainState();
  const ui = behaveMainUi(state);
  const read: BehaveData = { ...behaveMainRead(), appChart: stored };
  const built = behaveMainFrame(state, ui, 130, 60, { read }).join("\n");
  assert.match(built, /app \/ a launched process/);
  assert.match(built, /app \/ a launched process {2}\d+\/\d+ built[^\n]* · on 3 states already built/);
  assert.match(built, /\(1\) TDM-14 {2}being built by launch-worker(?: · \d+m)? · adds /);

  // TDM-16's chart has a line that cannot be read: its machine is not drawn, and every machine of the plan says so.
  const broken = behaveMainState();
  const row = broken.tickets!.epics.find((e) => e.id === "be-launch")!.tickets.find((t) => t.id === "bm-16")!;
  row.chartText = { body: "Statechart: pane / the launch prompt\n  closed then asking\n  closed -> asking : L" };
  const lines = behaveMainFrame(broken, behaveMainUi(broken), 80, 70).join("\n");
  assert.match(lines, /machine 1 of 2(?: · \d+(?:\/| of )\d+(?: transitions?)? built(?: · \d+ being built)?)? · m next/);
  assert.match(lines, /\(3\) TDM-16's chart has an error, so it is not drawn; its entry in the epic +│\n│ shows it/);
});

test("the plan view's lines are the machines' lines joined: one drawing code for both views", () => {
  const tickets = BEHAVE_MAIN_LAUNCH.map((t, i) => ({ num: i + 1, ref: `TDM-${t.n}`, state: t.state, title: t.title, body: t.body }));
  for (const width of [40, 58, 100]) {
    const parts = planChartParts(undefined, tickets, { width })!;
    const all = planChartLines(undefined, tickets, { width })!;
    assert.deepEqual(all.machines, parts.machines.map((m) => m.key));
    assert.equal(parts.machines.length, 2);
    assert.deepEqual(all.lines, [...parts.machines[0].lines(), "", ...parts.machines[1].lines(), parts.style]);
  }
  assert.equal(planChartParts(undefined, tickets.slice(3), { width: 60 }), undefined, "no ticket carries a chart");
});

// ── the machine being built (TDM-39) ──

/** One machine three tickets build between them: TDM-1 its first two transitions, TDM-2 the next two, TDM-3 the last. */
const BUILD_TICKETS = [
  { num: 1, ref: "TDM-1", title: "Open the form", body: "Statechart: app / the send form\n  closed -> open : click Share\n  open -> closed : cancel" },
  { num: 2, ref: "TDM-2", title: "Send it", body: "Statechart: app / the send form\n  open -> sending : send\n  sending -> sent [final] : the server answers" },
  { num: 3, ref: "TDM-3", title: "Retry a failure", body: "Statechart: app / the send form\n  sending -> open : the server refuses" },
];
const buildPlain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");

test("what a plan's tickets add to a machine is drawn by how far each ticket is: done solid, executing in the heavy dash, waiting dashed; with a count, and who is building", () => {
  const tickets = [
    { ...BUILD_TICKETS[0], state: "done", built: "same" as const },
    { ...BUILD_TICKETS[1], state: "executing", holder: "send-worker", minutesHeld: 12 },
    { ...BUILD_TICKETS[2], state: "approved" },
  ];
  for (const color of [undefined, "truecolor" as const]) {
    for (const width of [50, 120]) {
      const parts = planChartParts(undefined, tickets, { width, ...(color ? { color } : {}) })!;
      assert.deepEqual(parts.progress, { total: 5, built: 2, building: 2 });
      assert.deepEqual(parts.machines[0].progress, { total: 5, built: 2, building: 2 });
      const lines = parts.machines[0].lines();
      for (const l of lines) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
      const text = buildPlain(lines);
      // The three strokes differ without colour: the legend names each, and all three are on the machine.
      assert.match(buildPlain([parts.style]), /solid built · ╍ being built · ┄ dashed not built/);
      assert.match(text, /╍|╏/, "the executing ticket's part is in the heavy dash");
      assert.match(text, /┄|┆/, "the approved ticket's part is dashed");
      assert.match(text, /^app \/ the send form {2}2\/5 built · 2 being built/);
      // Under the machine each ticket's line leads with how far it is.
      assert.match(text, /\(1\) TDM-1 {2}done · /);
      assert.match(text, /\(2\) TDM-2 {2}being built by send-worker · 12m · /);
      assert.match(text, /\(3\) TDM-3 {2}(?!done|being built)/);
      if (color) assert.notEqual(lines.join("\n"), text, "colour is on top of the strokes, not instead of them");
    }
  }
  // As a list (narrow), each line's first glyph is the stroke: solid has none.
  const narrow = buildPlain(planChartParts(undefined, tickets, { width: 50 })!.machines[0].lines());
  assert.match(narrow, /^ {4,}click Share → open {2}\(1\)$/m);
  assert.match(narrow, /╍ send → sending {2}\(2\)/);
  assert.match(narrow, /┄ the server refuses → open {2}\(3\)/);
});

test("a done ticket that stated no chart is drawn solid as planned and says so; one whose note states another chart keeps dashed what the app chart does not hold", () => {
  const unstated = planChartParts(undefined, [{ ...BUILD_TICKETS[0], state: "done", built: "not_stated" as const }, { ...BUILD_TICKETS[2], state: "approved" }], { width: 50 })!;
  assert.deepEqual(unstated.progress, { total: 3, built: 2, building: 0 });
  const text = buildPlain(unstated.machines[0].lines());
  assert.match(text, /\(1\) TDM-1 {2}done, no chart stated · /);
  // Drawn as a diagram here: TDM-1's two transitions and states in solid strokes, TDM-3's still dashed.
  assert.match(text, /─◀ cancel \(1\) ─/);
  assert.match(text, /│ closed {2}├─── click Share \(1\) ─/);
  assert.match(text, /┆ sending ├┄/);

  // TDM-1 planned two transitions; the app chart, as its completion note left it, holds only the first.
  const stored = parseAppChartNotes([{ noteId: "n-1", body: `## app\n\n### the send form\n\n${["```text", "Statechart: app / the send form", "start: closed", "closed -> open : click Share  # TDM-1 added", "```"].join("\n")}\n` }]);
  const differs = planChartParts(stored, [{ ...BUILD_TICKETS[0], state: "done", built: "differs" as const }], { width: 50 })!;
  assert.deepEqual(differs.progress, { total: 2, built: 1, building: 0 });
  const drawn = buildPlain(differs.machines[0].lines());
  assert.match(drawn, /┄◀ cancel \(1\) ┄|┄ cancel → closed {2}\(1\)/, drawn);
  assert.match(drawn, /─ click Share \(1\) ─|^ {4,}click Share → open {2}\(1\)$/m, drawn);
  assert.match(drawn, /done, its note states a different\s+chart/);
});

test("the Behaviour heading and the plan's HOW IT WILL BEHAVE carry the count over every machine of the plan, in words where they fit", () => {
  const state = behaveMainState({ launch: { 14: "executing", 15: "approved", 16: "approved" } });
  const ui = behaveMainUi(state);
  // 149 columns (the widest screen without the side column): the epic's title whole and the count in words. 130: the shorter count, since the state is on the line too. 60: the title cut, the count short or gone, never the machine count or the key.
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 149, 50))!, /Launch agents from the board · in motion · TDM-14 · machine 1 of 3 · 0 of 11 transitions built · 5 being built · m next/);
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 130, 50))!, /Launch agents from the board · in motion · TDM-14 · machine 1 of 3 · 0\/11 built · 5 being built · m next/);
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 60, 60))!, /machine 1 of 3(?: · 0\/11 built(?: · 5 being built)?)? · m next/);
  const model = boardModel(state);
  const epic = model.epics.find((e) => e.id === "be-launch")!;
  const all = planChartLines(undefined, epic.tickets.map((t, i) => ({ num: i + 1, ref: t.ticketId!, state: t.state, title: t.title, ...(t.chartText?.body ? { body: t.chartText.body } : {}) })), { width: 100 })!;
  assert.deepEqual(all.progress, { total: 11, built: 0, building: 5 });
});

// ── tab reaches Behaviour (TDM-40) ──

test("tab goes from the Board to Behaviour and on to the Fleet, shift-tab back; with no machine drawn tab passes it by, and so do the arrows", () => {
  const state = behaveMainState();
  let ui = behaveMainUi(state);
  ui = behaveMainPress(ui, "tab");
  assert.equal(ui.section, "board");
  ui = behaveMainPress(ui, "tab");
  assert.equal(ui.section, "behave");
  // The plan it showed when the focus arrived is kept, at the machine it was on.
  assert.deepEqual(ui.behave, { epicId: "be-launch", machine: 0 });
  assert.equal(behavePlanOf(ui)?.id, "be-launch");
  ui = behaveMainPress(ui, "tab");
  assert.equal(ui.section, "working");
  ui = reduceKey(ui, { name: "tab", sequence: "\x1b[Z", shift: true }).ui;
  assert.equal(ui.section, "behave");
  ui = reduceKey(ui, { name: "tab", sequence: "\x1b[Z", shift: true }).ui;
  assert.equal(ui.section, "board");

  // No plan carries a chart: the one line saying so is not a stop.
  const bare = behaveMainState({ charts: false });
  let plain = behaveMainPress(behaveMainUi(bare), "tab");
  assert.equal(plain.section, "board");
  plain = behaveMainPress(plain, "tab");
  assert.equal(plain.section, "working");

  // The arrows move over rows: from the Board's last row down is the Fleet, never Behaviour.
  let arrows = behaveMainPress(behaveMainUi(state), "tab");
  for (let i = 0; i < 40 && arrows.section === "board"; i++) arrows = behaveMainPress(arrows, "j");
  assert.equal(arrows.section, "working");
  // A board read that takes the plan's machine away sends the focus back to the Board.
  const focused = behaveMainPress(behaveMainPress(behaveMainUi(state), "tab"), "tab");
  assert.equal(withState(focused, bare).section, "board");
});

test("Behaviour focused is a divider row with no mark and its machine is drawn whole, where unfocused it was only a heading line", () => {
  const state = behaveMainState();
  const onBoard = behaveMainPress(behaveMainUi(state), "tab");
  const focused = behaveMainPress(onBoard, "tab");
  for (const [width, height] of [[60, 34], [130, 30]] as const) {
    const before = behaveMainFrame(state, onBoard, width, height);
    const after = behaveMainFrame(state, focused, width, height);
    assert.equal(after.length, height);
    for (const l of after) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
    const text = after.join("\n");
    assert.match(behaveMainHead(after)!, /^├─ 3 Behaviour {2}.*┤$/, `${width}x${height}: the divider row, no focus mark`);
    // It is the Board's box: its heading is the box's title, with the plan's row under it and one box bottom.
    const boxTop = after.findIndex((l) => /^╭─ 2 Board {2}/.test(l));
    assert.ok(boxTop >= 0, text);
    assert.match(after[boxTop + 1], /^│ +Launch agents from the b\S* {2}in motion/);
    assert.equal(after.indexOf(behaveMainHead(after)!), boxTop + 2);
    assert.equal(after.filter((l) => l.startsWith("╭")).length, 1, "one box");
    assert.equal(after.filter((l) => l.startsWith("╰")).length, 1);
    // Whole: from its first line to its last ticket line and the legend, with nothing left out.
    assert.match(text, /app \/ a launched process {2}\d+\/\d+ built/);
    assert.match(text, /\(2\) TDM-15 {2}adds 1 state and 3 transitions/);
    assert.match(text, /solid built · ╍ being built/);
    assert.doesNotMatch(text, /more lines? · j\/k scroll/);
    // The other sections are their heading lines.
    assert.doesNotMatch(text, /launch-worker ─/);
    assert.match(after.at(-1)!, /j\/k scroll · h\/l machine · p epic/);
    if (width === 60) assert.doesNotMatch(before.join("\n"), /\(2\) TDM-15 {2}adds/, "unfocused at this height it had no room for the machine");
  }
});

test("with Behaviour focused h and l go round the plan's machines, j scrolls a machine taller than the screen, and p opens the plan", () => {
  const state = behaveMainState();
  const focused = behaveMainPress(behaveMainPress(behaveMainUi(state), "tab"), "tab");
  const next = behaveMainPress(focused, "l");
  assert.deepEqual([next.section, next.behave], ["behave", { epicId: "be-launch", machine: 1 }]);
  assert.match(behaveMainFrame(state, next, 80, 50).join("\n"), /machine 2 of 3[\s\S]*pane \/ the launch prompt/);
  const back = behaveMainPress(behaveMainPress(next, "h"), "h");
  assert.deepEqual(back.behave, { epicId: "be-launch", machine: -1 });
  assert.match(behaveMainHead(behaveMainFrame(state, back, 80, 50))!, /machine 3 of 3/, "before the first is the last");
  assert.equal(behaveMainPress(focused, "m").behave?.machine, 1, "m still goes to the next one");

  // 60 columns, 22 rows: the machine (a list here) is taller than the room. j scrolls it; the screen says how far it goes.
  const draw = (scroll: number) => {
    const layout: { behaveScrollMax?: number } = {};
    const lines = renderPane(state, { width: 60, height: 22, frames: true, section: "behave", now: BEHAVE_MAIN_NOW, layout, behave: { at: { epicId: "be-launch", machine: 0 }, read: behaveMainRead(), ...(scroll ? { scroll } : {}) } });
    return { text: lines.join("\n"), max: layout.behaveScrollMax ?? 0, lines };
  };
  const top = draw(0);
  assert.ok(top.max > 0, "the machine does not fit");
  assert.equal(top.lines.length, 22);
  assert.match(top.text, /Behaviour {2}/);
  assert.doesNotMatch(top.text, /▸/);
  assert.match(top.text, /… \d+ more lines? · j\/k scroll/);
  assert.match(top.text, /╍ queued {2}\(start\)/);
  const end = draw(top.max);
  assert.doesNotMatch(end.text, /╍ queued {2}\(start\)/, "the top scrolled off");
  assert.match(end.text, /solid built · ╍ being built/, "the last line is on screen");
  assert.match(end.text, /the end · k scrolls back/);
  assert.equal(draw(top.max + 50).text, end.text, "a scroll past the end draws the end");
  // The key: j adds a line, k takes one back and stops at the top; another machine starts at its top.
  const scrolled = behaveMainPress(behaveMainPress(focused, "j"), "j");
  assert.equal(scrolled.behaveScroll, 2);
  assert.equal(behaveMainPress(behaveMainPress(behaveMainPress(scrolled, "k"), "k"), "k").behaveScroll, 0);
  assert.equal(behaveMainPress(scrolled, "l").behaveScroll, undefined);

  // p: that plan, whole, on the Board.
  const plan = reduceKey(focused, { name: "p", sequence: "p" });
  assert.deepEqual([plan.ui.section, plan.ui.plan?.epicId, plan.ui.plan?.from], ["board", "be-launch", "board"]);
  assert.deepEqual(plan.intent, { type: "plan", epicId: "be-launch" });
});

// ── Behaviour inside the Board's box (TDM-42) ──

test("with the Board focused on one column, the machine is inside the Board's box under a divider row, and there is no second box", () => {
  const state = behaveMainState();
  const onBoard = behaveMainPress(behaveMainUi(state), "tab");
  const lines = behaveMainFrame(state, onBoard, 60, 60);
  for (const l of lines) assert.ok(behaveMainVisible(l) <= 60, l);
  const top = lines.findIndex((l) => /^╭─ 2 Board {2}/.test(l));
  const divider = lines.findIndex((l) => /^├─ 3 Behaviour {2}.*┤$/.test(l));
  const bottom = lines.findIndex((l) => l.startsWith("╰"));
  assert.ok(top >= 0 && divider > top && bottom > divider, lines.join("\n"));
  assert.equal(lines.filter((l) => l.startsWith("╭")).length, 1, "one box top");
  assert.equal(lines.filter((l) => l.startsWith("╰")).length, 1, "one box bottom");
  // The list above the divider, the machine and its legend under it, all inside the one box.
  const inside = (from: number, to: number) => lines.slice(from + 1, to).join("\n");
  assert.match(inside(top, divider), /TDM-14 {2}● executing/);
  assert.match(inside(divider, bottom), /app \/ a launched process/);
  assert.match(inside(divider, bottom), /solid built · ╍ being built/);
  for (const l of lines.slice(top + 1, bottom)) assert.match(l, /^[│├]/, l);
  // No heading carries a focus mark: the focus is the frame's colour.
  assert.doesNotMatch(lines.join("\n"), /▸/);

  // With the Fleet focused nothing is merged: Behaviour is its own heading or box, as before.
  let onFleet = onBoard;
  for (let i = 0; i < 4 && onFleet.section !== "working"; i++) onFleet = behaveMainPress(onFleet, "tab");
  assert.doesNotMatch(behaveMainFrame(state, onFleet, 60, 60).join("\n"), /├─ 3 Behaviour/);
});

test("on two columns the machine's band takes the focus colour while the Board has the focus, and not while the Fleet has it", () => {
  const state = behaveMainState();
  const onBoard = behaveMainPress(behaveMainUi(state), "tab");
  let onFleet = onBoard;
  for (let i = 0; i < 4 && onFleet.section !== "working"; i++) onFleet = behaveMainPress(onFleet, "tab");
  const band = (ui: PaneUi) => renderFrame(state, ui, { width: 130, height: 60, color: true, frames: true, now: BEHAVE_MAIN_NOW, behave: { read: behaveMainRead() } }).find((l) => l.includes("Behaviour") && l.includes("╭"))!;
  const plain = renderFrame(state, onBoard, { width: 130, height: 60, color: false, frames: true, now: BEHAVE_MAIN_NOW, behave: { read: behaveMainRead() } });
  assert.match(plain.find((l) => l.includes("Behaviour"))!, /^╭─ 3 Behaviour {2}/, "the band over the whole width, with no mark of its own");
  const focusedCorner = band(onBoard).slice(0, band(onBoard).indexOf("╭"));
  const plainCorner = band(onFleet).slice(0, band(onFleet).indexOf("╭"));
  assert.notEqual(focusedCorner, plainCorner, "the frame's colour differs");
  // The Board's own box top, drawn with the Board focused, starts with the same colour as the band's.
  const boardTop = renderFrame(state, onBoard, { width: 130, height: 60, color: true, frames: true, now: BEHAVE_MAIN_NOW, behave: { read: behaveMainRead() } }).find((l) => l.includes("Board") && l.includes("╭"))!;
  assert.ok(boardTop.includes(`${focusedCorner}╭`), "the focus colour");
});

// ── the plan in motion, and what the heading says of the plan shown (TDM-55) ──

/** The Keep epic as the board has it: two charts on the epic itself, none on its tickets. */
const KEEP_TITLE = "Keep: a run goes on with no agent session alive, and a dead worker is started again";
const KEEP_EPIC =
  "A small process with no model in it keeps a run going.\n\nStatechart: keep / a kept run\n  off -> watching : keep started [no live keeper on the board]\n  off -> off : keep started [a keeper is alive]\n  watching -> watching : tick [a ticket is ready and there is room]\n  watching -> watching : tick [a worker exited, its claim is past the lease, starts left]\n  watching -> watching : tick [a worker exited, no starts left]\n  watching -> stopped [final] : tick [nothing ready, nothing in flight]\n  watching -> stopped [final] : time limit reached\n  watching -> stopped [final] : the owner stops it\n\nStatechart: keep / a ticket in a kept run\n  ready -> launched : the keeper starts a worker [starts left]\n  ready -> needs owner [final] : tick [no starts left]\n  launched -> executing : the worker claims it\n  launched -> ready : the worker exits before claiming\n  executing -> done [final] : the worker completes it\n  executing -> failed [final] : the worker reports failure\n  executing -> stale : the worker dies\n  stale -> launched : lease passed [starts left]\n  stale -> needs owner [final] : lease passed [no starts left]";
const KEEP_TICKETS = ["The decision function", "tdmcli keep runs the loop", "agent_launch starts a keeper", "board_status names the keeper", "The pane shows the keeper", "Docs and the kill-a-worker run"];

/**
 * A board with the Keep epic (six tickets, TDM-47 done and TDM-48 executing
 * unless `idle`), a finished epic whose first ticket carries a chart, three
 * todos of the owner's, and `loose` tickets outside an epic.
 */
function keepState(o: { idle?: boolean; loose?: number } = {}): PaneState {
  const states = ["done", o.idle ? "approved" : "executing", "approved", "approved", "approved", "approved"];
  const epics = [
    { id: "ke-share", title: "Share a note by email", state: "approved", counts: { done: 2 }, drained: true },
    { id: "ke-keep", title: KEEP_TITLE, state: "approved", counts: { done: 1, approved: 5 }, drained: false },
  ];
  const tasks = [
    ...BEHAVE_MAIN_SHARE.map((t, i) => ({ id: `kt-${41 + i}`, ticketId: `TDM-${41 + i}`, ticket: 41 + i, state: "done", payload: { title: t.title, body: t.body, epicId: "ke-share" } })),
    ...KEEP_TICKETS.map((title, i) => ({ id: `kt-${47 + i}`, ticketId: `TDM-${47 + i}`, ticket: 47 + i, state: states[i], payload: { title, body: "Done when its test passes.", epicId: "ke-keep" } })),
    ...Array.from({ length: o.loose ?? 0 }, (_, i) => ({ id: `kt-${10 + i}`, ticketId: `TDM-${10 + i}`, ticket: 10 + i, state: "approved", payload: { title: `Loose end ${i + 1}`, body: "Tidy it." } })),
  ];
  const working = o.idle ? [] : [{ taskId: "kt-48", ticketId: "TDM-48", title: KEEP_TICKETS[1], holder: "keep-loop-worker", minutesHeld: 9, stalled: false }];
  const listed = [
    { id: "ke-share", createdAt: "2026-12-01T10:00:00Z", payload: { title: "Share a note by email", body: "Let a user share a note by email." } },
    { id: "ke-keep", createdAt: "2026-12-02T11:00:00Z", payload: { title: KEEP_TITLE, body: KEEP_EPIC } },
  ];
  const todo = (n: number, title: string) => ({ id: `kt-${n}`, ticketId: `TDM-${n}`, title, state: "approved", hasCheck: false });
  return {
    ...behaveMainState(),
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf(tasks, epics, working, listed),
    todos: [todo(60, "Call the bank"), todo(61, "Renew the domain"), todo(62, "Record the demo")],
  } as unknown as PaneState;
}

/** What the screen holds once the Keep epic's own text is read. */
const keepRead = (): BehaveData => ({ epicId: "ke-keep", epic: { ok: true, id: "ke-keep", title: KEEP_TITLE, state: "approved", body: KEEP_EPIC } });
const KEEP_MORE = /↓ (\d+) more lines? · tab to Behaviour, then j\/k scrolls/;
/** The rows of the focused Board's list above Behaviour's divider row, and the lines of Behaviour's box (or of its part of the Board's box). */
function keepParts(lines: string[]): { list: string[]; machine: string[] } {
  const top = lines.findIndex((l) => /^╭─ 2 Board {2}/.test(l));
  const head = lines.findIndex((l) => /^[├╭]─ 3 Behaviour {2}/.test(l));
  assert.ok(top >= 0 && head > top, lines.join("\n"));
  const end = lines.findIndex((l, i) => i > head && l.startsWith("╰"));
  const boxEnd = lines.findIndex((l, i) => i > top && /^[╰├]/.test(l));
  // The Board's box reaches down to the headings under it: the blank rows that fill it are not the machine's.
  const machine = lines.slice(head + 1, end);
  while (machine.length && /^│ +│$/.test(machine.at(-1)!)) machine.pop();
  return { list: lines.slice(top + 1, boxEnd), machine };
}

test("with the selection on a todo, Behaviour draws the machine of the epic in motion, whole on a 50-row screen at 80 and at 120 columns, and its heading says in motion with the executing ticket", async () => {
  const state = keepState({ loose: 15 });
  const ui = behaveMainSelect(behaveMainUi(state), "ticket:kt-60");
  assert.equal(behavePlanOf(ui)?.id, "ke-keep", "a todo names no epic: the epic in motion is shown");
  for (const width of [80, 120]) {
    const lines = behaveMainFrame(state, ui, width, 50, { read: keepRead() });
    assert.equal(lines.length, 50);
    for (const l of lines) assert.ok(behaveMainVisible(l) <= width, `over ${width}: ${l}`);
    assert.match(behaveMainHead(lines)!, /3 Behaviour {2}Keep: a run g[^·]* · in motion · TDM-48 · machine 1 of 2 · m next/, `at ${width}`);
    const { list, machine } = keepParts(lines);
    // Whole: every line a screen with rows to spare draws, and no line counting lines left out.
    assert.match(machine[0], /keep \/ a kept run {2}the epic's own chart/);
    assert.match(machine.join("\n"), /║ stopped ║[\s\S]*the owner stops/);
    assert.deepEqual(machine, keepParts(behaveMainFrame(state, ui, width, 120, { read: keepRead() })).machine);
    assert.doesNotMatch(lines.join("\n"), KEEP_MORE);
    // Beside it the Board keeps its rows, the selected todo among them.
    assert.ok(list.length >= BOARD_BESIDE_MACHINE, `${list.length} rows of the Board at ${width}`);
    assert.ok(list.some((l) => /^│ › □ TDM-60/.test(l)), list.join("\n"));
  }
  // The same plan from every section the selection is not on an epic in, and with nothing but the default selection.
  assert.equal(behavePlanOf(behaveMainUi(state))?.id, "ke-keep");
  assert.match(behaveMainHead(behaveMainFrame(state, behaveMainUi(state), 100, 50, { read: keepRead() }))!, /3 Behaviour {2}Keep: a run goes on with no agent… · in motion · TDM-48 · machine 1 of 2 · m next/);
  // The reads follow the plan the fallback picks: the Keep epic's own text, since its charts are on the epic.
  const paths: string[] = [];
  const gateway = { get: async (p: string) => void paths.push(p), getIfAvailable: async (p: string) => void paths.push(p) } as unknown as Gateway;
  createBehaveReads(gateway, () => {}).sync(behavePlanOf(ui));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(paths, ["/api/canvas/actions/ke-keep"]);
});

test("with the selection on a finished charted epic its machine is drawn, and the heading says finished and names the epic in motion", () => {
  const state = keepState({ loose: 15 });
  const ui = behaveMainSelect(behaveMainUi(state), "epic:ke-share");
  assert.equal(behavePlanOf(ui)?.id, "ke-share", "the selection wins over the epic in motion");
  for (const [width, height] of [[100, 45], [120, 50]] as const) {
    const lines = behaveMainFrame(state, ui, width, height, {});
    assert.match(behaveMainHead(lines)!, /3 Behaviour {2}Share a note by email · finished · in motion: Keep: a run goe… · machine 1 of 1/, `at ${width}`);
    const { list, machine } = keepParts(lines);
    assert.match(machine.join("\n"), /app \/ the send form {2}3\/3 built[\s\S]*click Share[\s\S]*solid built/);
    assert.ok(list.length >= BOARD_BESIDE_MACHINE && list.some((l) => /^│ › ▾ Share a note by email/.test(l)), list.join("\n"));
  }
  // 80 columns: the state and the epic in motion stay, and the title of the plan shown (the selected row names it) is what is cut.
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 80, 50, {}))!, /3 Behaviour {2}Sh… · finished · in motion: Keep: a run goe… · machine 1 of 1/);
  // Back on a row with no charted epic: the epic in motion again.
  const back = behaveMainSelect(ui, "ticket:kt-61");
  assert.equal(behavePlanOf(back)?.id, "ke-keep");
});

test("with the selection on the heading row of the epic in motion, unfolded over fifteen loose tickets, the machine is drawn on a 45-row screen at 100 columns and the Board keeps 8 rows with the selected row", () => {
  const state = keepState({ loose: 15 });
  const ui = behaveMainSelect(behaveMainUi(state), "epic:ke-keep");
  const lines = behaveMainFrame(state, ui, 100, 45, { read: keepRead() });
  assert.equal(lines.length, 45);
  const { list, machine } = keepParts(lines);
  assert.match(lines.join("\n"), /├─ 3 Behaviour {2}Keep: a run goes on with no agent… · in motion · TDM-48 · machine 1 of 2 · m next ─+┤/);
  assert.match(machine.join("\n"), /keep \/ a kept run {2}the epic's own chart[\s\S]*║ stopped ║[\s\S]*the owner stops it/);
  assert.doesNotMatch(lines.join("\n"), KEEP_MORE, "whole at this height");
  assert.ok(list.length >= BOARD_BESIDE_MACHINE, `${list.length} rows of the Board`);
  assert.ok(list.some((l) => /^│ › ▾ Keep: a run goes on/.test(l)), "the selected row is on screen");
  // The epic is unfolded, and the tickets outside an epic are under it: the old rule gave the list these rows and Behaviour its heading line.
  assert.match(list.join("\n"), /TDM-47[\s\S]*TDM-52[\s\S]*Outside an epic/);

  // A shorter screen: the Board is down to its heading and 8 rows, scrolled to the selected row, and the machine is cut at the bottom.
  const short = behaveMainFrame(state, ui, 100, 30, { read: keepRead() });
  const cut = keepParts(short);
  assert.equal(cut.list.length, BOARD_BESIDE_MACHINE);
  assert.ok(cut.list.some((l) => /^│ › ▾ Keep: a run goes on/.test(l)));
  const left = Number(KEEP_MORE.exec(cut.machine.at(-1)!)?.[1]);
  assert.ok(left > 0, cut.machine.join("\n"));
  assert.deepEqual(cut.machine.slice(0, -1), machine.slice(0, cut.machine.length - 1), "its first lines, as the tall screen draws them");
  assert.equal(cut.machine.length - 1 + left, machine.length, "the line counts every line not shown");
  // The selection further down the list: the 8 rows follow it.
  const low = behaveMainSelect(ui, "ticket:kt-20");
  const lowList = keepParts(behaveMainFrame(state, low, 100, 30, { read: keepRead() })).list;
  assert.equal(lowList.length, BOARD_BESIDE_MACHINE);
  assert.ok(lowList.some((l) => /^│ › +TDM-20/.test(l)), lowList.join("\n"));
  // Not four lines of the machine left beside the Board's 8 rows: the heading line, under the Board's box.
  assert.match(behaveMainHead(behaveMainFrame(state, ui, 100, 20, { read: keepRead() }))!, /^── 3 Behaviour {2}Keep/);
  // A ticket open in full and a plan open with p take the room as before.
  const open = behaveMainPress(behaveMainSelect(ui, "ticket:kt-48"), "i");
  // With a ticket open in full the strip (TDM-73) is under it, and leaves Behaviour out: no ticket of the epic in flight carries a chart.
  assert.equal(behaveMainHead(behaveMainFrame(state, open, 100, 45, { read: keepRead() })), undefined);
  const plan = reduceKey(ui, { name: "p", sequence: "p" }).ui;
  assert.equal(behaveMainHead(behaveMainFrame(state, plan, 100, 45, { read: keepRead() })), undefined);
});

test("with nothing executing the plan chosen is the one chosen before, and the heading names its state: ready, waiting, finished, rejected", () => {
  const idle = keepState({ idle: true, loose: 15 });
  // No epic in motion and none proposed: the newest with work not finished, whatever row of no charted epic the selection is on.
  assert.equal(behavePlanOf(behaveMainUi(idle))?.id, "ke-keep");
  const onTodo = behaveMainSelect(behaveMainUi(idle), "ticket:kt-60");
  assert.equal(behavePlanOf(onTodo)?.id, "ke-keep");
  const head = behaveMainHead(behaveMainFrame(idle, onTodo, 100, 50, { read: keepRead() }))!;
  assert.match(head, /3 Behaviour {2}Keep: a run goes on with no agent session aliv… · ready · machine 1 of 2 · m next/);
  assert.doesNotMatch(head, /in motion/);
  // A finished epic selected while nothing is executing: `finished`, and no epic to name beside it.
  const fin = behaveMainHead(behaveMainFrame(idle, behaveMainSelect(behaveMainUi(idle), "epic:ke-share"), 100, 50, {}))!;
  assert.match(fin, /3 Behaviour {2}Share a note by email · finished · machine 1 of 1/);
  assert.doesNotMatch(fin, /in motion/);

  // Waiting on the owner, with nothing executing: that epic is the one shown, and the heading says whose move it is.
  const waiting = behaveMainState({ share: "proposed", launch: { 14: "approved" } });
  const flat = (s: PaneState, o: Parameters<typeof renderPane>[1] = { width: 110 }) => renderPane(s, { behave: {}, ...o }).find((l) => /Behaviour {2}/.test(l))!;
  assert.match(flat(waiting), /Behaviour {2}Share a note by email · waiting · machine 1 of 1/);
  // A rejected epic is drawn only while the selection is on it, and says so.
  const rejected = behaveMainState();
  rejected.tickets!.epics.find((e) => e.id === "be-share")!.state = "rejected";
  assert.match(flat(rejected, { width: 110, section: "board", board: { selected: "epic:be-share" } }), /Behaviour {2}Share a note by email · rejected · in motion: Launch agents f… · machine 1 of 1/);
  // Several tickets executing: the first two by ref, the rest counted.
  const busy = behaveMainState({ launch: { 15: "executing", 16: "executing", 17: "executing" } });
  assert.match(flat(busy, { width: 130 }), /Behaviour {2}Launch agents from the board · in motion · TDM-14, TDM-15 \+2 · machine 1 of 3/);
});
