/**
 * TDM-64: from SIDE_COLUMN_MIN columns a side column at the right keeps Recent
 * and the Fleet on screen, whatever the main column holds. Under it nothing
 * changes (the frame tests at 80 and 120 columns in pane-render.test.ts).
 */
import "./vcs-off.js"; // TANDEM_VCS=0: the flag-off path, as the other pane tests
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState, type PaneUi } from "../src/pane/keys.js";
import { renderPane, SIDE_BLOCKS, SIDE_COLUMN_MIN, SIDE_COLUMN_WIDTH } from "../src/pane/render.js";
import type { PaneState } from "../src/pane/state.js";
import { NOW, paneFleetState, panePlanBoard, panePlanDecisions, panePlanRead, paneRenderBoard, paneRenderState, paneTicketRead } from "./pane-fixtures.js";

const sideVisible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
/** The board with a proposed plan, rule fires for Recent and agents for the Fleet. */
const sideState = (): PaneState => {
  const fleet = paneFleetState();
  return { ...panePlanBoard(), fires: paneRenderState().fires, working: fleet.working, ...(fleet.fleet ? { fleet: fleet.fleet } : {}) };
};
/** The side column's part of a line: the columns after the main column and the gap. */
const sidePart = (line: string, width: number) => [...line].slice(width - SIDE_COLUMN_WIDTH).join("");

test("the side column holds the Fleet, Behaviour (TDM-65) and Recent, in that list, and starts at 150 columns", () => {
  assert.equal(SIDE_COLUMN_MIN, 150);
  assert.deepEqual(
    SIDE_BLOCKS.map((b) => b.section),
    ["working", "behave", "recent"]
  );
});

test("at 200x60 with a plan open in full: the side column has the Fleet and Recent boxes, every line fits, the plan keeps the main column", () => {
  const state = sideState();
  const plan = { epicId: "e-plan", read: panePlanRead(), decisions: panePlanDecisions() };
  for (const section of ["board", "waiting"] as const) {
    const ui: PaneUi = { ...withState(initialUi(), state), section, plan: { epicId: "e-plan", from: section, selected: 0 } };
    for (const color of [false, "truecolor"] as const) {
      const lines = renderFrame(state, ui, { width: 200, height: 60, color, frames: true, now: Date.parse(NOW), plan });
      assert.equal(lines.length, 60);
      for (const l of lines) assert.ok(sideVisible(l) <= 200, `${section}: too wide (${sideVisible(l)}): ${JSON.stringify(l)}`);
      const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
      const side = plain.slice(1, -1).map((l) => sidePart(l, 200));
      assert.ok(side.some((l) => /^╭─ Fleet {2}4 agents/.test(l)), `${section}: the Fleet's box in the side column\n${side.join("\n")}`);
      assert.ok(side.some((l) => /^╭─ Recent /.test(l)), `${section}: Recent's box in the side column`);
      assert.ok(side.some((l) => /refused +TDM-3/.test(l)), `${section}: Recent's rows`);
      assert.ok(side.some((l) => /fleet-alpha/.test(l)), `${section}: a Fleet card`);
      // The plan is drawn whole in the main column, the side column beside it.
      const text = plain.join("\n");
      assert.match(text, /PLAN {2}Board export/);
      assert.match(text, /IF APPROVED/);
      // The side column is never the focused box: the plan's is.
      if (color) assert.equal(lines.join("\n").split("\x1b[38;2;210;165;83m╭").length - 1, 1, `${section}: one box in the accent, the plan's`);
    }
  }
});

test("at 200x60 a ticket open in full, the rules list and the Board keep Recent and the Fleet in the side column; numbers stay on their headings", () => {
  const state: PaneState = { ...paneRenderBoard({ fires: paneRenderState().fires }) };
  const base = withState(initialUi(), state);
  const screens: [string, PaneUi, object][] = [
    ["a ticket", { ...base, section: "board", boardOpen: "t-32" }, { ticket: paneTicketRead() }],
    ["the rules", { ...base, section: "rules" }, {}],
    ["the Board", { ...base, section: "board" }, {}],
    ["Waiting", { ...base, section: "waiting" }, {}],
  ];
  for (const [name, ui, more] of screens) {
    const lines = renderFrame(state, ui, { width: 200, height: 60, color: false, frames: true, now: Date.parse(NOW), ...more });
    assert.equal(lines.length, 60, name);
    for (const l of lines) assert.ok(sideVisible(l) <= 200, `${name}: too wide: ${JSON.stringify(l)}`);
    const side = lines.map((l) => sidePart(l, 200));
    assert.ok(side.some((l) => /^╭─ (4 )?Fleet /.test(l)), `${name}: the Fleet in the side column\n${side.join("\n")}`);
    assert.ok(side.some((l) => /^╭─ (5 )?Recent /.test(l)), `${name}: Recent in the side column`);
  }
  // The board screen: number keys jump to sections, and a section in the side column keeps its number.
  const board = renderFrame(state, { ...base, section: "waiting" }, { width: 200, height: 60, color: false, frames: true, now: Date.parse(NOW) });
  const side = board.map((l) => sidePart(l, 200));
  assert.ok(side.some((l) => l.startsWith("╭─ 4 Fleet ")), side.join("\n"));
  assert.ok(side.some((l) => l.startsWith("╭─ 5 Recent ")));
  // In the main column the two are their heading lines, one each.
  const main = board.map((l) => [...l].slice(0, 200 - SIDE_COLUMN_WIDTH - 1).join(""));
  assert.equal(main.filter((l) => l.startsWith("── 4 Fleet ")).length, 1, main.join("\n"));
  assert.equal(main.filter((l) => l.startsWith("── 5 Recent ")).length, 1);
});

test("focused, Recent and the Fleet open in the main column as before, and stay in the side column", () => {
  const state = sideState();
  const base = withState(initialUi(), state);
  for (const section of ["recent", "working"] as const) {
    const lines = renderFrame(state, { ...base, section }, { width: 200, height: 60, color: false, frames: true, now: Date.parse(NOW) });
    const main = lines.map((l) => [...l].slice(0, 200 - SIDE_COLUMN_WIDTH - 1).join(""));
    const name = section === "recent" ? "Recent" : "Fleet";
    assert.ok(main.some((l) => new RegExp(`^╭─ \\d ${name} `).test(l)), `${section}: its box in the main column\n${main.join("\n")}`);
    assert.ok(lines.some((l) => new RegExp(`^╭─ \\d ${name} `).test(sidePart(l, 200))), `${section}: and in the side column`);
  }
});

test("under 150 columns there is no side column: the plan takes the screen and the strip under it (TDM-73) holds Recent and the Fleet", () => {
  const state = sideState();
  const plan = { epicId: "e-plan", read: panePlanRead(), decisions: panePlanDecisions() };
  const ui: PaneUi = { ...withState(initialUi(), state), section: "board", plan: { epicId: "e-plan", from: "board", selected: 0 } };
  for (const [width, height] of [
    [120, 40],
    [149, 40],
  ] as const) {
    const lines = renderFrame(state, ui, { width, height, color: false, frames: true, now: Date.parse(NOW), plan });
    assert.ok(!lines.some((l) => /╭─ Recent|╭─ Fleet/.test(l)), `${width}: the plan takes the screen, the others their heading lines\n${lines.join("\n")}`);
    assert.ok(!lines.some((l) => /^── (Recent|Fleet)/.test(l)), `${width}: no heading lines as well as the strip`);
    assert.ok(lines.some((l) => /^ {2}Recent {5}\S/.test(l)), `${width}: Recent in the strip`);
    assert.ok(lines.some((l) => /^ {2}Fleet {6}\d+ working/.test(l)), `${width}: the Fleet in the strip`);
  }
});

test("pane --once at 200 columns prints both columns: flat, no escape codes, Working and Recent at the right", () => {
  // The snapshot's own call (index.ts runPane): the terminal's width, no colour, no keys.
  const state = paneRenderBoard({ fires: paneRenderState().fires });
  const once = renderPane(state, { width: 200, color: false, keys: false, now: NOW });
  assert.ok(!once.join("\n").includes("\x1b"));
  for (const l of once) assert.ok(sideVisible(l) <= 200, JSON.stringify(l));
  assert.equal(once.filter((l) => l === l.trimEnd()).length, once.length, "no trailing blanks");
  const at = 200 - SIDE_COLUMN_WIDTH;
  const right = once.map((l) => [...l].slice(at).join(""));
  assert.ok(right.some((l) => /^ {2}Working {2}1 working · 1 stalled/.test(l)), right.join("\n"));
  assert.ok(right.some((l) => /^ {2}Recent/.test(l)));
  assert.ok(right.some((l) => /refused +TDM-3/.test(l)));
  // The main column on the left: Waiting first, the Board, the rest as heading lines.
  assert.match(once[0], /^Tandem {2}Shop · SHOPCODE/);
  assert.ok(once.some((l) => l.startsWith("  Waiting  ")));
  assert.ok(once.some((l) => l.startsWith("  Rules")));
  // At 149 columns the snapshot is one column, as at 140.
  const narrow = renderPane(state, { width: 149, color: false, keys: false, now: NOW });
  assert.ok(!narrow.some((l) => /\S {2,}(Working|Recent) /.test(l.slice(10))), narrow.join("\n"));
});
