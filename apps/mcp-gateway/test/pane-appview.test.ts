/**
 * The app chart view (`c`, pane/appview.ts): the board's machines with the
 * open and recent tickets numbered on them, and a legend. Fakes only: the
 * stored chart is parsed from note text, the board from a task list.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.TANDEM_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "pane-appview-"));

import { parseAppChartNotes, type StoredAppChart } from "../src/appchart.js";
import { appModel, loadAppChart, machineMarks, renderAppChart, type AppChartView } from "../src/pane/appview.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withAppChart, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { ticketsOf, type PaneState } from "../src/pane/state.js";

const visible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
const fence = (lines: string[]) => ["```text", ...lines, "```"].join("\n");

/** Two regions: checkout / payment (TDM-1 finished adding a refund to it) and auth / session. */
const STORED: StoredAppChart = parseAppChartNotes([
  {
    noteId: "n-1",
    body: `## checkout\n\n### payment\n\n${fence([
      "Statechart: checkout / payment",
      "start: idle",
      "idle -> pending : charge",
      "pending -> paid : captured",
      "pending -> failed : timeout",
      "paid -> refunded : refund  # TDM-1 added",
      "paid -> archived : archive  # TDM-6 added",
      "archived -> paid : restore  # TDM-6 added",
    ])}\n`,
  },
  { noteId: "n-2", body: `## auth\n\n### session\n\n${fence(["Statechart: auth / session", "start: out", "out -> in : sign in", "in -> out : sign out"])}\n` },
]);

const NOW = "2026-12-01T12:00:00Z";
const TASKS = [
  { n: 1, state: "done", title: "Refunds", body: "Statechart: checkout / payment\n  paid -> refunded : refund", result: "Statechart: checkout / payment\n  paid -> refunded : refund" },
  // Adds the state `locked` (and a transition into it) and changes where `sign out` goes.
  { n: 2, state: "proposed", title: "Lock after too many tries", body: "Statechart: auth / session\n  in -> locked : too many tries\n  in -> locked : sign out" },
  // TDM-3 and TDM-4 send `timeout` from `pending` to different states.
  { n: 3, state: "approved", title: "Timeout goes back to idle", body: "Statechart: checkout / payment\n  pending -> idle : timeout" },
  { n: 4, state: "proposed", title: "Timeout retries", body: "Statechart: checkout / payment\n  pending -> retrying : timeout\n  retrying -> paid : captured" },
  { n: 5, state: "approved", title: "No chart here", body: "Done when it works." },
  // Built a `restore` it did not plan.
  { n: 6, state: "done", title: "Archive a payment", body: "Statechart: checkout / payment\n  paid -> archived : archive", result: "Statechart: checkout / payment\n  paid -> archived : archive\n  archived -> paid : restore" },
  // Planned a reset and stated no built chart: the app chart was never updated for it.
  { n: 7, state: "done", title: "Reset a failed payment", body: "Statechart: checkout / payment\n  failed -> idle : reset", result: "Reset works." },
];

function boardState(tasks = TASKS): PaneState {
  const epics = [{ id: "e-1", title: "Shop", state: "approved", counts: {}, drained: false }];
  const rows = tasks.map((t) => ({ id: `t-${t.n}`, ticketId: `TDM-${t.n}`, ticket: t.n, state: t.state, updatedAt: "2026-12-01T11:00:00Z", ...(t.result ? { result: t.result } : {}), payload: { title: t.title, body: t.body, epicId: "e-1" } }));
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 2 },
    working: [],
    epics,
    tickets: ticketsOf(rows, epics, []),
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: NOW,
  };
}

const rowsOf = (s: PaneState) => s.tickets.epics.flatMap((e) => e.tickets);
const at = Date.parse(NOW);
const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) => keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k } : k), { ui });

test("the board read keeps a charted ticket's body and result on its row, and nothing for one without a chart", () => {
  const rows = rowsOf(boardState());
  assert.equal(rows.find((r) => r.id === "t-2")?.chartText?.body, TASKS[1].body);
  assert.equal(rows.find((r) => r.id === "t-1")?.chartText?.result, TASKS[0].result);
  assert.equal(rows.find((r) => r.id === "t-5")?.chartText, undefined);
});

test("opening the view reads the tab once, and a failed read is a reason", async () => {
  const paths: string[] = [];
  const gateway = {
    getIfAvailable: async (p: string) => {
      paths.push(p);
      return { document: { id: "d", name: "App chart" }, notes: [{ id: "n-1", body: "## checkout\n" }] };
    },
    get: async () => assert.fail("no other read"),
    patch: async () => assert.fail("no write"),
  };
  const read = await loadAppChart(gateway);
  assert.deepEqual(paths, ["/api/canvas/documents/App%20chart/notes"]);
  assert.equal(read.ok && read.chart.exists, true);
  const failed = await loadAppChart({ ...gateway, getIfAvailable: async () => Promise.reject(new Error("HTTP 500")) });
  assert.deepEqual(failed, { ok: false, why: "HTTP 500" });
});

test("machines list by region with their open tickets; a ticket that adds a state and changes a transition is numbered on exactly those; a done ticket's addition is drawn built; a collision carries both numbers", () => {
  const model = appModel(STORED, rowsOf(boardState()), at);
  assert.deepEqual(model.regions.map((r) => [r.region, r.machines.map((m) => [m.view.label, m.legend.filter((e) => e.open).length])]), [
    ["checkout", [["checkout / payment", 2]]],
    ["auth", [["auth / session", 1]]],
  ]);
  assert.deepEqual([...model.numbers], [["TDM-1", 1], ["TDM-2", 2], ["TDM-3", 3], ["TDM-4", 4], ["TDM-6", 5], ["TDM-7", 6]]);

  const [payment, session] = model.machines;
  const s = machineMarks(session, model.numbers);
  assert.deepEqual(s.states, { locked: { marker: "2", tone: "proposed", style: "planned" } });
  const marked = session.chart.transitions.flatMap((t, i) => (s.transitions[i] ? [`${t.from} -> ${t.to} : ${t.event} (${s.transitions[i]!.marker}, ${s.transitions[i]!.style})`] : []));
  assert.deepEqual(marked, ["in -> locked : sign out (2, planned)", "in -> locked : too many tries (2, planned)"]);

  const p = machineMarks(payment, model.numbers);
  const refund = payment.chart.transitions.findIndex((t) => t.event === "refund");
  assert.deepEqual([p.transitions[refund], p.states.refunded], [{ marker: "1", tone: "done", style: "built" }, { marker: "1", tone: "done", style: "built" }], "TDM-1 finished: built, numbered");
  const timeout = payment.chart.transitions.findIndex((t) => t.event === "timeout");
  assert.deepEqual(p.transitions[timeout], { marker: "3·4", tone: "failed", style: "planned" });
  assert.deepEqual(payment.collisions.map((c) => [c.a.ref, c.b.ref]), [["TDM-3", "TDM-4"]]);

  // Drawn: the list beside the diagram, the counts and the collision mark, the numbers on the diagram, the legend under it.
  const view: AppChartView = { read: { ok: true, chart: STORED }, at, focus: "machines", scroll: 0 };
  const text = renderAppChart(boardState(), view, { width: 140, height: 39 }).join("\n");
  assert.match(text, /payment +! 2/);
  assert.match(text, /session +1/);
  assert.match(text, /\(3·4\)/);
  assert.match(text, /3·4 collide: in checkout \/ payment, TDM-3 sends "timeout"/);
  assert.match(text, /\(1\) TDM-1 +● done +Refunds/);
});

test("selecting a legend row keeps its marks in its colour and dims the other tickets'; the collision stays in the failed tone", () => {
  const model = appModel(STORED, rowsOf(boardState()), at);
  const payment = model.machines[0];
  const refund = payment.chart.transitions.findIndex((t) => t.event === "refund");
  const timeout = payment.chart.transitions.findIndex((t) => t.event === "timeout");
  const on3 = machineMarks(payment, model.numbers, "TDM-3");
  assert.equal(on3.transitions[refund]?.tone, "dim");
  assert.equal(on3.transitions[timeout]?.tone, "failed");
  const on1 = machineMarks(payment, model.numbers, "TDM-1");
  assert.equal(on1.transitions[refund]?.tone, "done");
  assert.equal(on1.states.retrying?.tone, "dim");
});

test("c opens the view and asks for the read; tab to the legend, enter opens the ticket and esc comes back to the same row; esc closes", () => {
  const state = boardState();
  const opened = press(withState(initialUi(), state), "c");
  assert.deepEqual(opened.intent, { type: "appChart" });
  const read = withAppChart(opened.ui, { ok: true, chart: STORED }, at);
  const legend = press(read, "tab", "j");
  assert.deepEqual([legend.ui.appChart?.focus, legend.ui.appChart?.ticket], ["legend", "TDM-3"]);
  const open = press(legend.ui, "return");
  assert.deepEqual(open.intent, { type: "ticket", id: "t-3" });
  assert.equal(open.ui.appChart?.open?.id, "t-3");
  const shown = renderFrame(state, open.ui, { width: 100, height: 30, color: false }).join("\n");
  assert.match(shown, /TDM-3 {2}APPROVED/);
  const back = press(open.ui, "escape").ui;
  assert.deepEqual([back.appChart?.open, back.appChart?.focus, back.appChart?.ticket], [undefined, "legend", "TDM-3"]);
  assert.equal(press(back, "escape").ui.appChart, undefined);
  // h/l switch machines from anywhere; the answer and approve keys do nothing here.
  assert.equal(press(read, "l").ui.appChart?.machine, "auth / session");
  for (const k of ["y", "n", { name: "a", sequence: "A", shift: true }]) assert.equal(press(read, k).intent, undefined);
});

test("a board with no app chart says so in one line; a failed read says why and the view stays usable", () => {
  const none = renderAppChart(boardState([TASKS[4]]), { read: { ok: true, chart: { regions: [], problems: [], exists: false } }, focus: "machines", scroll: 0 }, { width: 80, height: 23 });
  assert.deepEqual(none.slice(2), ["▸ App chart", "  No app chart yet. A ticket finished with a built chart starts one."]);
  const failed = renderAppChart(boardState(), { read: { ok: false, why: "HTTP 500" }, focus: "machines", scroll: 0 }, { width: 80, height: 23 }).join("\n");
  assert.match(failed, /Could not read the app chart: HTTP 500\. Esc closes this view\./);
});

test("every line fits at 80x24 and 140x40, with colour and without, in every focus and with a ticket open", () => {
  const state = boardState();
  const base = withAppChart(press(withState(initialUi(), state), "c").ui, { ok: true, chart: STORED }, at);
  const M: PaneKey = { name: "m", sequence: "M", shift: true };
  const uis = [base, press(base, "tab").ui, press(base, "tab", "tab").ui, press(base, "l", "tab").ui, press(base, "tab", "return").ui, press(base, "tab", "j", "j", "j", "f").ui, press(base, "tab", M).ui];
  for (const [width, height] of [[80, 24], [140, 40]]) {
    for (const color of [false, "256"] as const) {
      for (const ui of uis) {
        const lines = renderFrame(state, ui, { width, height, color, frames: true });
        assert.equal(lines.length, height);
        for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
      }
    }
  }
});

test("a finished ticket that built what it did not plan says built differently, and f shows that transition only as built; one with no built chart says not stated and its plan draws as not built; the header counts both", () => {
  const model = appModel(STORED, rowsOf(boardState()), at);
  const payment = model.machines[0];
  const legend = Object.fromEntries(payment.legend.map((e) => [e.ref, e.verdict]));
  assert.deepEqual([legend["TDM-1"], legend["TDM-6"], legend["TDM-7"]], [undefined, "differs", "not_stated"]);

  // TDM-7's reset was never built: drawn dashed, in its number.
  const p = machineMarks(payment, model.numbers);
  const reset = payment.chart.transitions.findIndex((t) => t.event === "reset");
  assert.deepEqual(p.transitions[reset], { marker: "6", tone: "done", style: "planned" });

  const base: AppChartView = { read: { ok: true, chart: STORED }, at, focus: "legend", scroll: 0, ticket: "TDM-6" };
  const asBuilt = renderAppChart(boardState(), base, { width: 140, height: 60 }).join("\n");
  const asPlanned = renderAppChart(boardState(), { ...base, flip: true }, { width: 140, height: 60 }).join("\n");
  const diagram = (text: string) => text.slice(0, text.indexOf("Tickets"));
  assert.match(diagram(asBuilt), /restore/);
  assert.doesNotMatch(diagram(asPlanned), /restore/);
  assert.match(asBuilt, /\(5\) TDM-6 +● done +Archive a payment {2}built differently/);
  assert.match(asBuilt, /drawn as built · f draws it as planned/);
  assert.match(asBuilt, /built, not planned {2}archived -> paid : restore/);
  assert.match(asPlanned, /drawn as planned · f draws it as built/);
  assert.match(asBuilt, /\(6\) TDM-7 +● done +Reset a failed payment {2}built chart not stated/);
  assert.match(asBuilt, /App chart .*1 built differently · 1 not stated/);

  // f and M through the keys: f flips only on a ticket that built differently; M lists the moves for the legend's ticket.
  const ui = withAppChart(press(withState(initialUi(), boardState()), "c").ui, { ok: true, chart: STORED }, at);
  const on6 = { ...ui, appChart: { ...ui.appChart!, focus: "legend" as const, ticket: "TDM-6" } };
  assert.equal(press(on6, "f").ui.appChart?.flip, true);
  assert.equal(press(on6, "f", "f").ui.appChart?.flip, false);
  assert.equal(press(on6, "k").ui.appChart?.flip, false, "another ticket shows as built again");
  const moving = press(on6, { name: "m", sequence: "M", shift: true }).ui;
  assert.equal(moving.mode, "move");
  assert.deepEqual([moving.moving?.target.id, moving.moving?.target.ref], ["t-6", "TDM-6"]);
  assert.equal(press(ui, { name: "m", sequence: "M", shift: true }).ui.mode, "browse", "with the machines focused there is no ticket to move");
});
