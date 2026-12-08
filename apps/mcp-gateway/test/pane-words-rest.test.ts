/**
 * The pane's words, the rest of them (TDM-72): the board list, `pane --line`,
 * the NEW EPIC STARTED pop-up, the keeper's rows in the Fleet, the splash and
 * the desktop notifications hold none of the words you, your, yours, what,
 * where or why. So do the footer sentences that name a section (Rules,
 * Waiting, Todos). Drawn with no colour at 50, 80, 120 and 200 columns and
 * read as plain text, as test/pane-words.test.ts reads the board screen.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { notifications, type PaneAlert } from "../src/pane/alert.js";
import { describeCreated, type ComposeOutcome } from "../src/pane/compose.js";
import { describeCorrection } from "../src/pane/correction.js";
import { renderFrame } from "../src/pane/index.js";
import { renderKeep, stopKeeperFromPane, type PaneKeep } from "../src/pane/keep.js";
import { initialUi, withState } from "../src/pane/keys.js";
import { noMoveSentence } from "../src/pane/move.js";
import { BOARD_LIST_NOTE, boardListHint, renderBoardList, renderLine, renderPane, startedPopup, type BoardListView } from "../src/pane/render.js";
import { renderSplash, splashConnecting } from "../src/pane/splash.js";
import type { PaneState } from "../src/pane/state.js";
import { painter } from "../src/pane/theme.js";
import { describeSuggestion, type Suggestion } from "../src/suggest.js";
import type { KeepFile } from "../src/keep/state.js";
import { NOW, paneFleetState, paneRenderBoard, paneRenderFire, paneRenderQuestion, paneRenderRule, paneRenderState } from "./pane-fixtures.js";

const REST_WIDTHS = [50, 80, 120, 200] as const;
const REST_BANNED = /\b(?:you|your|yours|what|where|why)\b/i;
const REST_NOW = Date.parse(NOW);
const restAgo = (min: number) => new Date(REST_NOW - min * 60_000).toISOString();

/** Fails with every line of `lines` that has one of the words, under `name`. */
function restCheck(name: string, lines: string[]): void {
  assert.ok(lines.length > 0, `${name}: drawn`);
  assert.ok(!lines.join("\n").includes("\x1b"), `${name}: plain text`);
  const bad = lines.filter((l) => REST_BANNED.test(l)).map((l) => l.trim());
  assert.deepEqual(bad, [], `${name}: ${bad.length} line(s) with you, your, yours, what, where or why`);
}

// ── the board list ──

const restBoardViews = (): [string, BoardListView][] => {
  const boards = [
    { code: "SHOP0001", name: "Shop", updatedAt: restAgo(120), createdAt: restAgo(3 * 24 * 60), approvalPolicy: "epic" },
    { code: "GARD1234", name: "Garden planner", updatedAt: restAgo(600), approvalPolicy: "strict" },
    { code: "KITC3456", name: "Kitchen remodel", updatedAt: restAgo(5000) },
  ];
  const links = [
    { folder: "~/code/shop", code: "SHOP0001", lastUsed: restAgo(5) },
    { folder: "~/elsewhere", code: "SHOP0001", lastUsed: restAgo(300) },
  ];
  const base: BoardListView = { read: { ok: true, boards }, current: "SHOP0001", folderCodes: ["SHOP0001"], folderName: "~/code/shop", links, readAt: REST_NOW };
  return [
    ["being read", { folderName: "~/code/shop" }],
    ["counted", { ...base, stats: { SHOP0001: { ok: true, total: 5, done: 2, states: { done: 2, executing: 1, proposed: 2 }, waiting: 2, working: 1 } } }],
    ["counts being read", { ...base, stats: { SHOP0001: { reading: true } } }],
    ["counts not read", { ...base, stats: { SHOP0001: { ok: false } } }],
    ["this folder only", { ...base, scope: "folder" }],
    ["filtered", { ...base, filter: "shop" }],
    ["filtered to nothing", { ...base, filter: "zzz" }],
    ["no boards", { read: { ok: true, boards: [] }, readAt: REST_NOW }],
    ["the read failed", { read: { ok: false, onTheWeb: false, why: "the server did not answer" } }],
    ["listed on the web", { read: { ok: false, onTheWeb: true, why: "" } }],
  ];
};

for (const width of REST_WIDTHS) {
  test(`at ${width} columns the board list has none of the words: its rows, counts, note and hint`, () => {
    for (const [name, view] of restBoardViews()) {
      for (const state of [null, paneRenderState()]) {
        for (const height of [undefined, 12, 40]) {
          restCheck(`board list, ${name}, ${height ?? "all"} rows`, renderBoardList(state, view, { width, color: false, now: REST_NOW, folder: "~/code/shop", ...(height ? { height } : {}) }));
        }
        restCheck(`board list, ${name}, framed`, renderBoardList(state, view, { width, height: 30, color: false, now: REST_NOW, frames: true, feed: "live" }));
      }
      restCheck(`board list, ${name}, its hint`, [boardListHint(view, width)]);
    }
  });
}

test("the board list's note and counts say the facts: opened here, and waiting", () => {
  restCheck("the board list's note", [BOARD_LIST_NOTE]);
  assert.equal(BOARD_LIST_NOTE, "A board opened here is listed for this folder from then on. F forgets it.");
  const counted = restBoardViews().find(([n]) => n === "counted")![1];
  const text = renderBoardList(null, counted, { width: 140, color: false, now: REST_NOW }).join("\n");
  assert.match(text, /2\/5 done · 2 waiting · 1 working/);
});

// ── pane --line ──

test("pane --line has none of the words: waiting, working, stalled, offline", () => {
  const busy = paneRenderState();
  const lines = [
    renderLine(busy),
    renderLine(paneRenderState({ offline: true })),
    renderLine(paneRenderBoard()),
    renderLine(paneFleetState({ stalled: ["fleet-bravo"] })),
  ];
  restCheck("pane --line", lines.filter(Boolean));
  assert.match(renderLine(busy), /^\d+ waiting · /);
  assert.match(renderLine(paneRenderState({ offline: true })), /^board offline · \d+ waiting/);
});

// ── the NEW EPIC STARTED pop-up ──

/** The board with the approved epic given a description and a proposer, as an epic born approved arrives. */
function restStartedBoard(intro?: string): PaneState {
  const board = paneRenderBoard();
  const epics = board.tickets.epics.map((e) => (e.id === "e-board" ? { ...e, proposedBy: "agent:planner-7", ...(intro ? { intro } : {}) } : e));
  return { ...board, tickets: { ...board.tickets, epics } };
}

for (const width of REST_WIDTHS) {
  test(`at ${width} columns the NEW EPIC STARTED pop-up has none of the words, with and without a description`, () => {
    for (const intro of ["Every ticket on the board, its epic and its result, in the pane.", undefined]) {
      for (const height of [undefined, 12, 40]) {
        const popup = startedPopup(restStartedBoard(intro), { epicId: "e-board", of: 2 }, { width, color: false, ...(height ? { height } : {}) });
        restCheck(`pop-up, ${intro ? "described" : "no description"}, ${height ?? "all"} rows`, popup);
      }
    }
  });
}

test("the pop-up's headings are DOES and CHANGES", () => {
  const text = startedPopup(restStartedBoard("Every ticket on the board, in the pane."), { epicId: "e-board", of: 1 }, { width: 80, color: false }).join("\n");
  assert.match(text, /│ DOES +│/);
  assert.match(text, /│ CHANGES +│/);
});

// ── the keeper's rows ──

const restKeepFile = (o: Partial<KeepFile> = {}): KeepFile => ({ pid: 4100, startedAt: restAgo(134), scope: {}, starts: {}, gaveUp: [], lastTickAt: restAgo(0), ...o });
const restGaveUp = [
  { taskId: "kt-14", ticketId: "TDM-14", starts: 3, log: "/data/launches/SHOPCODE/tdm-14-claude-77aa.log" },
  { taskId: "kt-15", ticketId: "TDM-15", starts: 1 },
];

const restKeepers: [string, PaneKeep][] = [
  ["keeping", { keep: restKeepFile({ until: new Date(REST_NOW + 6 * 3600_000).toISOString() }), alive: true }],
  ["keeping, being stopped", { keep: restKeepFile(), alive: true, stopping: true }],
  ["keeping, gave up on two", { keep: restKeepFile({ gaveUp: restGaveUp }), alive: true, logs: { "kt-14": "tdm-14-claude-77aa" } }],
  ["keeping, gave up on one", { keep: restKeepFile({ gaveUp: restGaveUp.slice(1) }), alive: true }],
  ["drained", { keep: restKeepFile({ lastTickAt: restAgo(12), stopped: { at: restAgo(12), reason: "drained" } }), alive: false }],
  ["drained after giving up", { keep: restKeepFile({ lastTickAt: restAgo(12), stopped: { at: restAgo(12), reason: "drained" }, gaveUp: restGaveUp }), alive: false }],
  ["time up", { keep: restKeepFile({ lastTickAt: restAgo(3), stopped: { at: restAgo(3), reason: "time_up" } }), alive: false }],
  ["stopped by a signal", { keep: restKeepFile({ lastTickAt: restAgo(3), stopped: { at: restAgo(3), reason: "signal" } }), alive: false }],
  ["one tick", { keep: restKeepFile({ lastTickAt: restAgo(3), stopped: { at: restAgo(3), reason: "once" } }), alive: false }],
  ["died", { keep: restKeepFile({ lastTickAt: restAgo(12) }), alive: false }],
];

/** The Fleet of four agents with `keep` as the board's keeper; the board lists no ticket, so every gave-up one is kept. */
const restKeepState = (keep: PaneKeep): PaneState => ({ ...paneFleetState(), tickets: { epics: [], loose: [] }, keep });

for (const width of REST_WIDTHS) {
  test(`at ${width} columns the keeper's rows and the Fleet heading's words have none of the words`, () => {
    const paint = painter(false);
    for (const [name, keep] of restKeepers) {
      const state = restKeepState(keep);
      for (const selected of [undefined, "keeper", "keep:kt-14"]) {
        const drawn = renderKeep(state, { width, now: REST_NOW, paint, ...(selected ? { selected } : {}) });
        assert.ok(drawn, `${name}: a keeper to show`);
        restCheck(`keeper, ${name}, ${selected ?? "nothing"} selected`, [...drawn.lines, drawn.say ?? "", drawn.alert ?? ""].filter(Boolean));
      }
      for (const height of [24, 50]) {
        restCheck(`keeper, ${name}, the Fleet focused, ${height} rows`, renderPane(state, { width, height, section: "working", color: false, now: NOW, frames: true }));
        const ui = { ...withState(initialUi(), state), section: "working" as const, plan: undefined };
        restCheck(`keeper, ${name}, live, ${height} rows`, renderFrame(state, ui, { width, height, color: false, frames: true, feed: "live", now: REST_NOW }));
      }
    }
  });
}

test("the keeper's rows name the owner, and stopping it from the pane names the owner's terminal", () => {
  const paint = painter(false);
  const gave = renderKeep(restKeepState(restKeepers[2][1]), { width: 80, now: REST_NOW, paint })!;
  assert.match(gave.lines[1], /✗ TDM-14 {2}needs the owner: started 3 times {2}o log/);
  assert.equal(gave.alert, "2 need the owner");
  assert.equal(renderKeep(restKeepState(restKeepers[3][1]), { width: 80, now: REST_NOW, paint })!.alert, "1 needs the owner");
  assert.match(renderKeep(restKeepState(restKeepers[7][1]), { width: 80, now: REST_NOW, paint })!.lines[0], /KEEP STOPPED {2}stopped by the owner/);
  const refused = stopKeeperFromPane({ stop: () => ({ stopped: true, detail: "Stopped." }) as never }, "SHOPCODE", 4100, () => ["stdin is not a terminal"]);
  restCheck("stopping the keeper, refused", [refused]);
  assert.equal(refused, "Not stopped: stdin is not a terminal. Stop it from the owner's terminal.");
});

// ── the splash ──

test("the splash has none of the words, at every size and for every start", () => {
  const starts = [
    ["a board", splashConnecting("http://127.0.0.1:7891/", { kind: "board", code: "SHOPCODE" })],
    ["the board list", splashConnecting("http://127.0.0.1:7891", { kind: "list" })],
    ["no board", splashConnecting("http://127.0.0.1:7891", { kind: "none" })],
    ["nothing said", splashConnecting("http://127.0.0.1:7891", undefined)],
  ] as const;
  assert.equal(starts[2][1], "reading the decision questions");
  for (const [name, connecting] of starts) {
    restCheck(`splash line, ${name}`, [connecting]);
    for (const width of REST_WIDTHS) {
      for (const height of [12, 24, 50]) {
        const lines = renderSplash({ width, height, color: false, version: "0.3.0", connecting });
        restCheck(`splash, ${name}, ${width}x${height}`, lines.filter((l) => l.trim()));
      }
    }
  }
});

// ── the notifications ──

test("the desktop notifications have none of the words: questions, refusals, plans, proposals, stalls, failures and the count past the cap", () => {
  const rule = paneRenderRule("factory-sdk", "ask", "Use the Factory SDK, not the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, NOW);
  const detector = paneRenderQuestion("q-1", "TDM-7", "Add billing", "new dependency stripe (package.json)", { about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" } });
  const ruled = paneRenderQuestion("q-2", "TDM-8", "Wire the model", "rule factory-sdk", { about: { source: "rule", kind: "rule", name: "factory-sdk", say: rule.say } as never });
  const ruledBare = paneRenderQuestion("q-3", "TDM-9", "", "rule factory-sdk", { about: { source: "rule", kind: "rule", name: "factory-sdk", say: rule.say } as never });
  const landing = paneRenderFire(NOW, "factory-sdk", "deny", 3, "shop");
  const check = { ...paneRenderFire(NOW, "factory-sdk", "deny", 4, "shop"), taskId: undefined, ticketId: undefined, branch: "main", from: "commit" } as never;
  const working = { taskId: "t-33", ticketId: "TDM-33", title: "Plan view", holder: "plan-worker", minutesHeld: 47, stalled: true };
  const alerts: [string, PaneAlert[]][] = [
    ["a detector's question", [{ kind: "question", taskId: "t-7", ref: "TDM-7", question: detector }]],
    ["a rule's question", [{ kind: "question", taskId: "t-8", ref: "TDM-8", question: ruled }]],
    ["a rule's question, no title", [{ kind: "question", taskId: "t-9", ref: "TDM-9", question: ruledBare }]],
    ["a landing refused by one rule", [{ kind: "refused", taskId: "t-3", ref: "TDM-3", fire: landing }]],
    ["a landing refused by two rules", [{ kind: "refused", taskId: "t-3", ref: "TDM-3", fire: landing }, { kind: "refused", taskId: "t-3", ref: "TDM-3", fire: { ...landing, ruleId: "no-redis" } }]],
    ["a check refused", [{ kind: "refused", taskId: "shop on main", ref: "shop on main", fire: check }]],
    ["a plan", [{ kind: "plan", taskId: "e-bill", ref: "Billing", tickets: 4 }]],
    ["a plan of one", [{ kind: "plan", taskId: "e-bill", ref: "Billing", tickets: 1 }]],
    ["a proposal", [{ kind: "proposed", taskId: "t-61", ref: "TDM-61", title: "Ticket 61" }]],
    ["two proposals", [{ kind: "proposed", taskId: "t-61", ref: "TDM-61", title: "Ticket 61" }, { kind: "proposed", taskId: "t-62", ref: "TDM-62", title: "" }]],
    ["a stall", [{ kind: "stalled", taskId: "t-33", ref: "TDM-33", row: working }]],
    ["a failure", [{ kind: "failed", taskId: "t-34", ref: "TDM-34", title: "Reject" }]],
  ];
  const all = alerts.flatMap(([, a]) => a);
  alerts.push(["everything at once", all]);
  const said: string[] = [];
  for (const [name, a] of alerts) {
    const lines = notifications(a);
    restCheck(`notification, ${name}`, lines);
    said.push(...lines);
  }
  const text = said.join("\n");
  for (const part of [
    'TDM-8 Wire the model hit a rule: "Use the Factory SDK, not the Claude API."',
    "TDM-3 landing refused by rule factory-sdk in shop.",
    "refused by rules factory-sdk and no-redis",
    'epic "Billing" waits for approval, 4 tickets.',
    'TDM-61 "Ticket 61" waits for approval.',
    "2 tickets wait for approval: TDM-61 and TDM-62.",
    "more alerts in the pane.",
  ])
    assert.ok(text.includes(part), `said: ${part}`);
});

// ── the sentences that name a section ──

test("the footer sentences that name a section name it as it is now, and hold none of the words", () => {
  const suggestion = { key: "styling||tailwindcss", kind: "styling", where: "", found: "tailwindcss", foundIn: "package.json", rule: paneRenderRule("keep-one-styling", "ask", "Ask before adding another styling library.", undefined, { deps: ["styled-components"] }, NOW) } as unknown as Suggestion;
  const saved = paneRenderRule("no-sdk", "deny", "Do not add the Claude API.", ["/Users/owner/work/shop"], { deps: ["@anthropic-ai/sdk"] }, NOW);
  const draft = { title: "Call the bank" } as ComposeOutcome["draft"];
  const said: [string, string][] = [
    ["a suggestion taken", describeSuggestion({ action: "accept", suggestion, done: true })],
    ["a suggestion dismissed", describeSuggestion({ action: "dismiss", suggestion, done: true })],
    ["a suggestion put back", describeSuggestion({ action: "restore", suggestion, done: true })],
    ["a suggestion not put back", describeSuggestion({ action: "restore", suggestion, done: false, refused: "writing is off here: stdin is not a terminal" })],
    ["a correction saved", describeCorrection({ saved })],
    ["a correction saved in every repo", describeCorrection({ saved: { ...saved, scope: {} } })],
    ["no move for a proposed ticket", noMoveSentence({ kind: "ticket", id: "t-35", ref: "TDM-35", title: "Switch boards", state: "proposed" })],
    ["no move for a proposed epic", noMoveSentence({ kind: "epic", id: "e-plan", title: "Board export", state: "proposed" })],
    ["a todo added", describeCreated({ draft, assignee: "human", created: true, ref: "TDM-61", state: "approved" })],
    ["a task added for agents", describeCreated({ draft, assignee: "agent", created: true, ref: "TDM-62", state: "approved" })],
  ];
  for (const [name, text] of said) {
    restCheck(name, [text]);
    assert.doesNotMatch(text, /Your rules|Your todos|Waiting on/, `${name}: no section by its old name`);
  }
  const text = said.map(([, t]) => t).join("\n");
  for (const part of ["x on it in Rules retires it.", "u puts it back.", "is suggested again under Rules.", "x in Rules retires it.", "(A, under Waiting or in its epic)", 'Added the todo TDM-61 "Call the bank", under Todos on the Board.']) assert.ok(text.includes(part), `said: ${part}`);
});
