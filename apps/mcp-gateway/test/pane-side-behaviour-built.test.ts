/**
 * TDM-108: the side column's Behaviour draws the machine of the epic in flight,
 * and its built count is that epic's own, also while the main view picks
 * another plan. A ticket done with a result that states a chart other than its
 * plan counts as built only where the board's app chart holds it, so the app
 * chart is read for the side column's epic too, not only for the plan the main
 * view shows. Fakes only: the board is a task list, the gateway a recorder.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the flag-off path, as the other pane tests
import { test } from "node:test";
import assert from "node:assert/strict";

import { parseAppChartNotes } from "../src/appchart.js";
import type { Gateway } from "../src/gateway.js";
import { createBehaveReads, renderFrame, type BehaveData } from "../src/pane/index.js";
import { behavePlanOf, initialUi, reduceKey, withState, type PaneUi } from "../src/pane/keys.js";
import { SIDE_COLUMN_WIDTH, sideBehaveEpic } from "../src/pane/render.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const plainOf = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
const sidePart = (line: string, width: number) => [...plainOf(line)].slice(width - SIDE_COLUMN_WIDTH).join("");

const MACHINE = "board / ticket claim";
/** The seven transitions of the machine, one per charted ticket of the claim epic (TDM-1..7), in ticket order. */
const PLANNED = [
  "ready -> executing : claim",
  "executing -> executing : progress report",
  "executing -> done : complete",
  "executing -> quiet : lease runs out",
  "quiet -> executing : report",
  "quiet -> failed : no report",
  "failed -> ready : requeue",
];
/** What TDM-6 built instead of its plan, as its result states it: so it is done with a chart other than its plan (`differs`). */
const BUILT_6 = "quiet -> failed : no report, checked once a minute";
const builtLine = (n: number) => (n === 6 ? BUILT_6 : PLANNED[n - 1]);
const chartOf = (lines: string[]) => `Statechart: ${MACHINE}\n${lines.map((l) => `  ${l}`).join("\n")}`;

/**
 * The board's app chart: what TDM-1..7 built, each transition marked with the
 * ticket that added it. Drawn on it, the plan's machine has 8 transitions (the
 * seven built, and TDM-6's planned one the app chart does not hold), 7 built.
 */
const APP_CHART_NOTE = ["## board", "", "### ticket claim", "", "```text", `Statechart: ${MACHINE}`, "start: ready", ...PLANNED.map((_, i) => `${builtLine(i + 1)}  # TDM-${i + 1} added`), "```", ""].join("\n");
const STORED = parseAppChartNotes([{ noteId: "n-board", body: APP_CHART_NOTE }]);

/** "Docs for the claim": a plan whose own body carries a chart and whose tickets carry none. */
const DOCS_EPIC_BODY = "Write the claim down.\n\nStatechart: a doc page\n  draft -> reviewed : review\n  reviewed -> published [final] : publish";

/**
 * Two epics: "Claim lifecycle" (A), in flight: TDM-1..7 each plan one
 * transition of `board / ticket claim` and are done (TDM-6 built a different
 * one), TDM-8 (no chart) is executing. "Docs for the claim" (B), approved,
 * nothing executing, its own chart only. `states`: other states for A's
 * tickets, by number.
 */
function board(o: { states?: Record<number, string> } = {}): PaneState {
  const epics = [
    { id: "e-claim", title: "Claim lifecycle", state: "approved", counts: { done: 7, executing: 1 }, drained: false },
    { id: "e-docs", title: "Docs for the claim", state: "approved", counts: { approved: 2 }, drained: false },
  ];
  const claim = [...PLANNED, undefined].map((line, i) => {
    const n = i + 1;
    const state = o.states?.[n] ?? (n === 8 ? "executing" : "done");
    const body = line ? `Surface: apps/api.\n\n${chartOf([line])}\n\nDone when it holds.` : "Write the claim's page.\nDone when it is published.";
    const result = state === "done" && line ? `Built it.\n\n${chartOf([builtLine(n)])}` : undefined;
    return { id: `t-${n}`, ticketId: `TDM-${n}`, ticket: n, state, payload: { title: `Claim step ${n}`, body, epicId: "e-claim" }, ...(result ? { result } : {}) };
  });
  const docs = [21, 22].map((n) => ({ id: `t-${n}`, ticketId: `TDM-${n}`, ticket: n, state: "approved", payload: { title: `Doc page ${n}`, body: "Write a page.\nDone when it is published.", epicId: "e-docs" } }));
  const working = claim.filter((t) => t.state === "executing").map((t) => ({ taskId: t.id, ticketId: t.ticketId, title: t.payload.title, holder: "claim-worker", minutesHeld: 4, stalled: false }));
  const listed = [
    { id: "e-claim", createdAt: "2026-12-06T09:00:00Z", payload: { title: "Claim lifecycle", body: "Every state a claim goes through." } },
    { id: "e-docs", createdAt: "2026-12-06T10:00:00Z", payload: { title: "Docs for the claim", body: DOCS_EPIC_BODY } },
  ];
  return {
    canvas: { name: "Demo", code: "DEMOCODE", url: "" },
    code: "DEMOCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working,
    epics,
    tickets: ticketsOf([...claim, ...docs], epics, working, listed),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-06T12:00:00Z",
  } as unknown as PaneState;
}

const press = (ui: PaneUi, name: string) => reduceKey(ui, { name, sequence: name }).ui;
/** The Board focused with the selection on epic B's heading: the main view draws B's plan. */
function onDocs(state: PaneState): PaneUi {
  let ui = withState(initialUi(), state);
  for (let i = 0; i < 5 && ui.section !== "board"; i++) ui = press(ui, "tab");
  assert.equal(ui.section, "board");
  ui = press(ui, "home");
  for (let i = 0; i < 40 && ui.boardKey !== "epic:e-docs"; i++) ui = press(ui, "j");
  assert.equal(ui.boardKey, "epic:e-docs");
  return ui;
}

const frame = (state: PaneState, ui: PaneUi, read: BehaveData | undefined) =>
  renderFrame(state, ui, { width: 200, height: 60, color: false, frames: true, now: NOW, behave: read ? { read } : {} });

/** The side column's Behaviour box, plain. */
function sideBox(lines: string[]): string {
  const side = lines.map((l) => sidePart(l, 200));
  const top = side.findIndex((l) => /^╭─ (\d )?Behaviour/.test(l));
  assert.ok(top >= 0, `a Behaviour box in the side column\n${side.join("\n")}`);
  const end = side.findIndex((l, i) => i > top && l.startsWith("╰"));
  return side.slice(top, end + 1).join("\n");
}

test("the fixture: the main view picks B while the side column draws A, and TDM-6, which built a chart other than its plan, is `differs`", () => {
  const state = board();
  const ui = onDocs(state);
  assert.equal(behavePlanOf(ui)?.id, "e-docs");
  assert.equal(sideBehaveEpic(state)?.id, "e-claim");
  const rows = state.tickets!.epics.find((e) => e.id === "e-claim")!.tickets;
  assert.deepEqual(
    rows.map((t) => t.built ?? "-"),
    ["same", "same", "same", "same", "same", "differs", "same", "-"]
  );
});

test("with the app chart read, the side column counts A's machine as A's tickets built it (7/8) while the main view draws B", () => {
  const state = board();
  const ui = onDocs(state);
  const read: BehaveData = { epicId: "e-docs", epic: { ok: true, id: "e-docs", title: "Docs for the claim", state: "approved", body: DOCS_EPIC_BODY }, appChart: STORED };
  const lines = frame(state, ui, read);
  const box = sideBox(lines);
  assert.match(box, /Behaviour {2}Claim lifecycle/);
  assert.match(box, /│ board \/ ticket claim {2}7\/8 built +│/, box);
  // The main view draws B's own chart, not A's machine.
  const main = lines.map(plainOf).join("\n");
  assert.match(main, /Behaviour {2}Docs for the claim/);
  assert.match(main, /a doc page/);
});

test("the reads behind it: the app chart is read for the side column's epic while the main view's plan has no charted ticket, and the side column then counts 7/8", async () => {
  const state = board();
  const ui = onDocs(state);
  const paths: string[] = [];
  let answered = 0;
  const gateway = {
    get: async (p: string) => {
      paths.push(p);
      return { action: { id: "e-docs", type: "epic", state: "approved", payload: { title: "Docs for the claim", body: DOCS_EPIC_BODY } } };
    },
    getIfAvailable: async (p: string) => {
      paths.push(p);
      return { document: { id: "d", name: "App chart" }, notes: [{ noteId: "n-board", body: APP_CHART_NOTE }] };
    },
    patch: async () => assert.fail("no write"),
  } as unknown as Gateway;
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const reads = createBehaveReads(gateway, () => answered++);

  // As the live screen calls it: the plan the main view picks, and the epic the side column draws.
  reads.sync(behavePlanOf(ui), sideBehaveEpic(state));
  await settle();
  assert.deepEqual([...paths].sort(), ["/api/canvas/actions/e-docs", "/api/canvas/documents/App%20chart/notes"]);
  const held = reads.data()!;
  assert.equal(held.epicId, "e-docs");
  assert.ok(held.appChart, "the app chart is held for the side column's epic");
  assert.match(sideBox(frame(state, ui, held)), /board \/ ticket claim {2}7\/8 built/);

  // Frame after frame with nothing changed: no request.
  for (let i = 0; i < 3; i++) reads.sync(behavePlanOf(onDocs(board())), sideBehaveEpic(board()));
  await settle();
  assert.equal(paths.length, 2);

  // A charted ticket of the side column's epic changes state (TDM-7 taken back up): the app chart again, as it may
  // hold what a ticket built; not B's text, which no ticket of B changed.
  const later = board({ states: { 7: "executing" } });
  assert.equal(sideBehaveEpic(later)?.id, "e-claim");
  reads.sync(behavePlanOf(onDocs(later)), sideBehaveEpic(later));
  await settle();
  assert.deepEqual(paths.slice(2), ["/api/canvas/documents/App%20chart/notes"]);
  assert.equal(answered, 3);

  // The main view's plan alone (the call before TDM-108) reads no app chart, as B's tickets carry none.
  const alone = createBehaveReads(gateway, () => {});
  alone.sync(behavePlanOf(ui));
  await settle();
  assert.equal(alone.data()?.appChart, undefined);
});
