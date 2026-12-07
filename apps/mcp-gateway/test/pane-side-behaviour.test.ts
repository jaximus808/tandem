/**
 * TDM-65: from SIDE_COLUMN_MIN columns the side column shows, above Recent,
 * the machine of the epic in flight: its name, then one line per state marked
 * built, being built or planned (chartdraw `shortChart`). With nothing in
 * flight, or an epic in flight with no machine, the block is one line. Under
 * SIDE_COLUMN_MIN nothing changes.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the flag-off path, as the other pane tests
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState, type PaneUi } from "../src/pane/keys.js";
import { SIDE_BEHAVE_ROWS, SIDE_BLOCKS, SIDE_COLUMN_WIDTH } from "../src/pane/render.js";
import { shortChart } from "../src/pane/chartdraw.js";
import { parseStatecharts } from "../src/statechart.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const NOW = Date.parse("2026-12-02T21:00:00Z");
const plainOf = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
const visible = (s: string) => [...plainOf(s)].length;
/** The side column's part of a line: the columns after the main column and the gap. */
const sidePart = (line: string, width: number) => [...plainOf(line)].slice(width - SIDE_COLUMN_WIDTH).join("");

type T = Partial<PaneTicketRow> & { id: string; state: string; title: string; chart?: string };
type E = { id: string; title: string; state: string; tickets: T[] };

/** The refunds epic: the endpoint is built, the bank's answer is being built, the email is planned. */
const REFUNDS: E = {
  id: "e-refunds",
  title: "Refunds: a customer gets money back without a support ticket",
  state: "approved",
  tickets: [
    { id: "t-10", state: "done", title: "Refund endpoint", chart: "Statechart: refund an order\n  paid -> refunding : refund [within 30 days]\n" },
    { id: "t-11", state: "executing", title: "The bank's answer", holder: "worker-a", minutesHeld: 12, chart: "Statechart: refund an order\n  refunding -> refunded [final] : the bank confirms\n  refunding -> paid : the bank refuses\n" },
    { id: "t-12", state: "approved", title: "Refund email", chart: "Statechart: refund an order\n  refunded -> emailed : send the email\n" },
  ],
};
/** An epic in flight whose tickets carry no chart. */
const LOGS: E = {
  id: "e-logs",
  title: "Tidy the logs",
  state: "approved",
  tickets: [
    { id: "p-1", state: "executing", title: "Log change 1", holder: "worker-b" },
    { id: "p-2", state: "approved", title: "Log change 2" },
  ],
};

function board(epics: E[]): PaneState {
  const rows = (e: E): PaneTicketRow[] =>
    e.tickets.map(({ chart, ...t }) => ({ ticketId: `TDM-${t.id.replace(/\D/g, "")}`, epicId: e.id, hasCheck: false, ...t, ...(chart ? { charts: 1, chartText: { body: `Surface: checkout.\n\n${chart}` } } : {}) }) as PaneTicketRow);
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0, proposedTickets: [] },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, counts: {}, drained: e.tickets.every((t) => t.state === "done") })),
    tickets: { epics: epics.map((e) => ({ id: e.id, title: e.title, state: e.state, tickets: rows(e) })), loose: [] },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-02T21:00:00Z",
  } as unknown as PaneState;
}

const frame = (state: PaneState, width: number, height: number, ui?: PaneUi, color: false | "truecolor" = false) =>
  renderFrame(state, ui ?? withState(initialUi(), state), { width, height, color, frames: true, now: NOW, behave: {} });

/** The side column's Behaviour box: its rows from its top border to its bottom one. */
function sideBox(lines: string[], width: number): string[] {
  const side = lines.map((l) => sidePart(l, width));
  const top = side.findIndex((l) => /^╭─ (3 )?Behaviour/.test(l) || /^─+ (3 )?Behaviour/.test(l) || /^── (3 )?Behaviour/.test(l));
  assert.ok(top >= 0, `a Behaviour block in the side column\n${side.join("\n")}`);
  if (!side[top].startsWith("╭")) return [side[top]];
  const end = side.findIndex((l, i) => i > top && l.startsWith("╰"));
  return side.slice(top, end + 1);
}

test("Behaviour is a side block between the Fleet and Recent", () => {
  assert.deepEqual(
    SIDE_BLOCKS.map((b) => b.section),
    ["working", "behave", "recent"]
  );
  assert.equal(SIDE_BLOCKS[1].rows, SIDE_BEHAVE_ROWS);
});

test("at 200x60 with the refunds epic in flight the side column lists its states and marks the one in motion", () => {
  const state = board([REFUNDS, LOGS]);
  for (const color of [false, "truecolor"] as const) {
    const lines = frame(state, 200, 60, undefined, color);
    assert.equal(lines.length, 60);
    for (const l of lines) assert.ok(visible(l) <= 200, `too wide: ${JSON.stringify(l)}`);
    const box = sideBox(lines, 200);
    const text = box.join("\n");
    assert.match(box[0], /Behaviour {2}Refunds/);
    assert.match(text, /│ app \/ refund an order {2}1\/4 built +│/);
    assert.match(text, /│ ● paid +│/);
    assert.match(text, /│ ● refunding +│/);
    assert.match(text, /│ ◐ refunded +│/);
    assert.match(text, /│ ○ emailed +│/);
    assert.equal(box.filter((l) => /^│ ◐ /.test(l)).length, 1, `one state in motion\n${text}`);
    assert.match(text, /● built · ◐ being built · ○ not built yet/);
    // Above Recent, under the Fleet.
    const side = lines.map((l) => sidePart(l, 200));
    const at = (re: RegExp) => side.findIndex((l) => re.test(l));
    assert.ok(at(/^╭─ (4 )?Fleet/) < at(/Behaviour {2}Refunds/) && at(/Behaviour {2}Refunds/) < at(/^╭─ (5 )?Recent|^─+ (5 )?Recent|Recent/), side.join("\n"));
  }
});

test("more states than the block holds: the one in motion is kept and the rest are counted", () => {
  const chart = parseStatecharts("Statechart: long\n  a -> b : go\n  b -> c : go\n  c -> d : go\n  d -> e : go\n  e -> f : go\n  f -> g : go\n")[0];
  // g is being built; e and f are planned.
  const marks = { states: { e: { style: "planned" as const }, f: { style: "planned" as const }, g: { style: "building" as const } } };
  const lines = shortChart(chart, { width: 40, rows: 4, ...marks });
  assert.deepEqual(lines, ["● a", "● b", "◐ g", "and 4 more"]);
  assert.deepEqual(shortChart(chart, { width: 40, ...marks }), ["● a", "● b", "● c", "● d", "○ e", "○ f", "◐ g"]);
});

test("with nothing in flight, or an epic in flight with no machine, the block is one line", () => {
  const cases: [string, E[], RegExp][] = [
    ["no machine", [LOGS], /Behaviour {2}Tidy the … · no state machine/],
    ["nothing in flight", [{ ...REFUNDS, tickets: REFUNDS.tickets.map((t) => ({ ...t, state: t.state === "executing" ? "approved" : t.state })) }], /Behaviour {2}nothing in flight/],
  ];
  for (const [name, epics, says] of cases) {
    const lines = frame(board(epics), 200, 60);
    const box = sideBox(lines, 200);
    assert.equal(box.length, 1, `${name}: one line\n${box.join("\n")}`);
    assert.match(box[0], says, name);
    const flat = SIDE_BLOCKS[1].draw(board(epics), { width: SIDE_COLUMN_WIDTH, color: false }, (_t, s) => s, 10);
    assert.equal(flat.lines.length, 1, name);
  }
});

test("at 120x40 nothing changes: no side column, no short machine", () => {
  const state = board([REFUNDS, LOGS]);
  const lines = frame(state, 120, 40);
  assert.equal(lines.length, 40);
  const text = lines.map(plainOf).join("\n");
  assert.doesNotMatch(text, /● built · ◐ being built · ○ not built yet/);
  assert.doesNotMatch(text, /[◐○] (refunded|emailed)/);
  for (const l of lines) assert.ok(visible(l) <= 120);
});
