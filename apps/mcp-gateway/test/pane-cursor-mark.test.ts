/**
 * The row cursor is the one arrow on screen (TDM-61). The focused section has
 * no mark of its own (its frame takes the accent), and a plan's group heads
 * (TOUCHES and its packages) carry none either. Drawn at 80 and 140 columns:
 * the board screen with each section focused, a plan in full, and a ticket in
 * full; each frame holds at most one `›` and no `▸`.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState, type PaneUi } from "../src/pane/keys.js";
import { PANE_SECTIONS } from "../src/pane/render.js";
import type { PaneState } from "../src/pane/state.js";
import { NOW, paneFleetState, panePlanBoard, panePlanDecisions, panePlanRead, paneRenderBoard, paneRenderState, paneTicketRead } from "./pane-fixtures.js";

const PANE_CURSOR_NOW = Date.parse(NOW);

/** The live screen, framed, at 24 and 50 rows, with no colour and with it, as plain text. */
function paneCursorFrames(state: PaneState, ui: PaneUi, width: number, more: Partial<Parameters<typeof renderFrame>[2]> = {}): [string, string][] {
  const out: [string, string][] = [];
  for (const height of [24, 50]) {
    for (const color of [false, "truecolor"] as const) {
      const lines = renderFrame(state, ui, { width, height, color, frames: true, feed: "live", now: PANE_CURSOR_NOW, ...more });
      out.push([`${height} rows, colour ${color}`, lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n")]);
    }
  }
  return out;
}

function paneCursorCheck(name: string, text: string): void {
  assert.doesNotMatch(text, /▸/, `${name}: no focus mark\n${text}`);
  assert.ok((text.match(/›/g) ?? []).length <= 1, `${name}: at most one cursor\n${text}`);
}

for (const width of [80, 140]) {
  test(`at ${width} columns the board screen has at most one › and no ▸, whichever section is focused`, () => {
    const states: [string, PaneState][] = [
      ["a board", paneRenderBoard({ fires: paneRenderState().fires })],
      ["a fleet", paneFleetState()],
    ];
    for (const [name, state] of states) {
      for (const section of PANE_SECTIONS) {
        const ui: PaneUi = { ...withState(initialUi(), state), section };
        for (const [how, text] of paneCursorFrames(state, ui, width)) paneCursorCheck(`${name}, ${section} focused, ${how}`, text);
      }
    }
  });

  test(`at ${width} columns a plan in full has at most one › and no ▸: the selected ticket is the cursor, TOUCHES and its packages are not`, () => {
    const state = panePlanBoard();
    const read = panePlanRead();
    const decisions = panePlanDecisions();
    for (const section of ["waiting", "board"] as const) {
      for (const at of [undefined, "TOUCHES", "tickets"]) {
        for (const selected of [0, 1]) {
          const view = { epicId: "e-plan", read, decisions, selected, ...(at ? { at } : {}) };
          const ui: PaneUi = { ...withState(initialUi(), state), section, plan: { epicId: "e-plan", from: section, selected, ...(at ? { at } : {}) } };
          for (const [how, text] of paneCursorFrames(state, ui, width, { plan: view })) {
            const name = `plan under ${section}, at ${at ?? "the top"}, ticket ${selected + 1}, ${how}`;
            paneCursorCheck(name, text);
            assert.doesNotMatch(text, /› (TOUCHES|apps|~|\(no folder\)|checks)\b/, `${name}: a group head has no arrow`);
          }
        }
      }
    }
  });

  test(`at ${width} columns a ticket in full has at most one › and no ▸`, () => {
    const state = paneRenderBoard();
    const ui: PaneUi = { ...withState(initialUi(), state), section: "board", plan: undefined, boardOpen: "t-32" };
    for (const ticket of [paneTicketRead(), undefined]) {
      for (const [how, text] of paneCursorFrames(state, ui, width, ticket ? { ticket } : {})) paneCursorCheck(`ticket ${ticket ? "read" : "unread"}, ${how}`, text);
    }
  });
}
