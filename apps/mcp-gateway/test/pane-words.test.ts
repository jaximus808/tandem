/**
 * The pane's words: the board screen and home never say you, your, yours,
 * what, where or why. The screens are drawn from the fixed states of
 * pane-fixtures.ts at 50, 80, 120 and 200 columns, with no colour, and read as
 * plain text.
 *
 * Here: the board screen with no view open over it (the section headings, the
 * lines under them, the key hints) and home. A question card, a plan, a ticket
 * and a rule in full are views of their own and are not drawn here.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderHome, type HomeOptions } from "../src/pane/home.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, withState } from "../src/pane/keys.js";
import { PANE_SECTIONS, renderPane, type RenderOptions } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";
import { NOW, paneFleetState, paneRenderBoard, paneRenderRule, paneRenderRules, paneRenderState } from "./pane-fixtures.js";

const PANE_WORDS_WIDTHS = [50, 80, 120, 200] as const;
const PANE_WORDS_BANNED = /\b(?:you|your|yours|what|where|why)\b/i;

/** Fails with every line of `lines` that has one of the words, under `name`. */
function paneWordsCheck(name: string, lines: string[]): void {
  assert.ok(!lines.join("\n").includes("\x1b"), `${name}: plain text`);
  const bad = lines.filter((l) => PANE_WORDS_BANNED.test(l)).map((l) => l.trim());
  assert.deepEqual(bad, [], `${name}: ${bad.length} line(s) with you, your, yours, what, where or why`);
}

/**
 * The screen with Rules focused, without the selected rule in full: that is
 * drawn under the list between a `┌` line and a `└` line, and is a view of its own.
 */
function paneWordsRuleList(lines: string[]): string[] {
  const from = lines.findIndex((l) => /^(?:│ )?\s*┌ /.test(l));
  const to = from < 0 ? -1 : lines.findIndex((l, i) => i >= from && /^(?:│ )?\s*└/.test(l));
  return from < 0 ? lines : [...lines.slice(0, from), ...(to < 0 ? [] : lines.slice(to + 1))];
}

const paneWordsNothing = { questions: [], proposedEpics: 0, proposedTasks: 0 };
const paneWordsTodo = (n: number, state: string, title: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title, state, hasCheck: false });

/** The fixed states, each with no question open (the card is a view of its own). */
const paneWordsStates: [string, PaneState][] = [
  ["claims and landings", paneRenderState({ waitingOnYou: paneWordsNothing })],
  ["an empty board", paneRenderState({ waitingOnYou: paneWordsNothing, working: [], fires: [] })],
  ["no board for the folder", paneRenderState({ canvas: null, code: undefined, waitingOnYou: paneWordsNothing, working: [], fires: [] })],
  ["the newest of two boards for the folder", paneRenderState({ codeSource: { kind: "folder", of: 2 }, waitingOnYou: paneWordsNothing })],
  ["offline", paneRenderState({ canvas: null, offline: true, boardError: "Nothing is listening on http://127.0.0.1:7891.", waitingOnYou: paneWordsNothing, working: [] })],
  ["rules and landings", paneRenderRules()],
  [
    "suggested rules",
    {
      ...paneRenderRules(),
      suggestions: [
        {
          key: "styling||tailwindcss",
          kind: "styling",
          where: "",
          found: "tailwindcss",
          foundIn: "package.json",
          rule: paneRenderRule("keep-one-styling", "ask", "This repo uses tailwindcss for styling. Ask before adding another styling library.", undefined, { deps: ["styled-components"] }, "2026-11-29T09:00:00Z"),
        },
      ],
    },
  ],
  ["retired rules only", { ...paneRenderRules(), rules: { ...paneRenderRules().rules!, active: [], rules: [] } }],
  ["a rules file that cannot be read", paneRenderState({ waitingOnYou: paneWordsNothing, rules: { file: "/Users/owner/.tandem/decisions.json", active: [], retired: [], rules: [], error: "line 3 is not JSON" } })],
  ["a board of three epics", paneRenderBoard({ fires: paneRenderState().fires })],
  [
    "a board with todos and proposed tickets",
    paneRenderBoard({
      todos: [paneWordsTodo(60, "approved", "Call the bank about the card fees"), paneWordsTodo(61, "executing", "Renew the domain"), paneWordsTodo(62, "done", "Pay the invoice")],
      waitingOnYou: {
        questions: [],
        proposedEpics: 1,
        proposedTasks: 2,
        proposedTickets: [
          { id: "p-1", ticketId: "TDM-70", title: "Export as CSV" },
          { id: "p-2", ticketId: "TDM-71", title: "Ship the fixes", yours: true },
        ],
      },
    }),
  ],
  ["a fleet of four agents", paneFleetState({ stalled: ["fleet-bravo"] })],
];

for (const width of PANE_WORDS_WIDTHS) {
  test(`at ${width} columns the board screen has none of the words, in any section, as a snapshot, with keys and framed`, () => {
    for (const [name, state] of paneWordsStates) {
      for (const section of PANE_SECTIONS) {
        const base: RenderOptions = { width, section, color: false, now: NOW, offer: { code: "SHOPCODE", from: "epic" } };
        const drawn: [string, string[]][] = [
          ["snapshot", renderPane(state, { ...base, keys: false })],
          ["with keys", renderPane(state, base)],
          ["with picks", renderPane(state, { ...base, marked: ["p-1"] })],
          ["framed 24 rows", renderPane(state, { ...base, frames: true, height: 24 })],
          ["framed 50 rows", renderPane(state, { ...base, frames: true, height: 50 })],
        ];
        // The live screen: the same sections over the footer's key hints. A plan opened by the read is closed again.
        const ui = { ...withState(initialUi(), state), section, plan: undefined };
        for (const height of [24, 50]) drawn.push([`live ${height} rows`, renderFrame(state, ui, { width, height, color: false, frames: true, feed: "live", now: Date.parse(NOW) })]);
        for (const [how, lines] of drawn) paneWordsCheck(`${name}, ${section}, ${how}`, section === "rules" ? paneWordsRuleList(lines) : lines);
      }
    }
  });

  test(`at ${width} columns home has none of the words`, () => {
    const info = { version: "0.3.0", host: "127.0.0.1:7891", server: "live" as const, folder: "~/work/shop" };
    const boards = [
      { code: "GARD1234", name: "Garden planner" },
      { code: "KITC3456", name: "Kitchen remodel" },
    ];
    const homes: [string, Omit<HomeOptions, "width" | "height">][] = [
      ["two boards", { boards, selected: 0, info }],
      ["a board on screen", { boards, selected: 1, info, current: "KITC3456" }],
      ["no board used here", { boards: [], selected: 0, info: { ...info, server: "offline" } }],
      ["one question and one suggested rule", { boards, selected: 0, info, questions: 1, suggested: 1 }],
      ["questions and suggested rules", { boards, selected: 0, info, questions: 2, suggested: 3 }],
    ];
    for (const [name, home] of homes) for (const height of [12, 24, 60]) paneWordsCheck(`home, ${name}, ${height} rows`, renderHome({ ...home, width, height, color: false }));
  });
}
