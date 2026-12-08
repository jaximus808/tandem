/**
 * The pane's words: no screen says you, your, yours, what, where or why. The
 * screens are drawn from the fixed states of pane-fixtures.ts at 50, 80, 120
 * and 200 columns, with no colour, and read as plain text.
 *
 * Here: the board screen (the section headings, the lines under them, the key
 * hints), home, and the views of their own: a question card with one line and
 * with several, a held-back ticket's card and an epic's, a plan in full, a
 * ticket in full, a rule in full (active, suggested, retired), the repos, the
 * settings, every confirm the footer can hold; then the sentences rules.ts,
 * answer.ts, settings.ts and repos.ts hand the footer, and `tdmcli pane --help`.
 *
 * Text that comes from the board is not what is read here: the rule sentences,
 * ticket titles and bodies, reasons and notes are the fixtures' own and hold
 * none of the words. A rule's sentence is the owner's text, shown as written.
 * A line the owner allowed although it holds one of the words is on
 * PANE_WORDS_ALLOWED, by name, and passes; every other line still fails.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { describeHeld, describeOutcome, describeUndo, type AnswerOutcome } from "../src/pane/answer.js";
import { HOME_TAGLINE, renderHome, type HomeOptions } from "../src/pane/home.js";
import { frameFooter, paneHelp, renderFrame } from "../src/pane/index.js";
import { initialUi, withState, type PaneUi } from "../src/pane/keys.js";
import {
  CARD_LEVELS,
  PANE_SECTIONS,
  questionCards,
  renderCard,
  renderHeldCard,
  renderHeldGroupCard,
  renderPane,
  renderPlanView,
  renderRuleRowView,
  renderTicketView,
  RULE_VIEW_LEVELS,
  type CardOptions,
  type PlanRenderView,
  type RenderOptions,
} from "../src/pane/render.js";
import { describeRepoSave, renderRepos, reposHint, reposStepLines, ROW_KEYS, type ReposStep, type ReposView } from "../src/pane/repos.js";
import { describeRuleChange, ruleConsequence, ruleKeys, ruleList, type RuleTarget } from "../src/pane/rules.js";
import {
  describePolicyChange,
  EXCEPTION_LIMIT,
  EXCEPTION_NAME,
  EXCEPTION_SENTENCE,
  POLICIES,
  POLICY_WORDS,
  policyAct,
  policyConsequence,
  policyLabel,
  policyQuestion,
  policySentence,
  renderSettings,
  settingsHint,
  type SettingsView,
} from "../src/pane/settings.js";
import { paneRulesOf, type PaneState, type PaneTicketRow } from "../src/pane/state.js";
import {
  NOW,
  paneCardQuestions,
  paneCardRules,
  paneConfirms,
  paneFleetState,
  paneHeld,
  panePlanBoard,
  panePlanDecisions,
  panePlanRead,
  paneRenderBoard,
  paneRenderRule,
  paneRenderRules,
  paneRenderState,
  paneReposData,
  paneReposView,
  paneRuleRows,
  paneSettingsRead,
  paneTicketRead,
} from "./pane-fixtures.js";

const PANE_WORDS_WIDTHS = [50, 80, 120, 200] as const;
const PANE_WORDS_BANNED = /\b(?:you|your|yours|what|where|why)\b/i;
const PANE_WORDS_NOW = Date.parse(NOW);
/** Why the answer keys are off, as the terminal check says it. */
const PANE_WORDS_BLOCKED = "stdin is not a terminal";

/**
 * Lines the pane may draw although they hold one of the words: the owner's own
 * quoted words, or a name the pane shows as written (a ticket title, an agent's
 * name). Each entry is one exact line, as drawn with the box's edges and the
 * space around it taken off, and a comment above it saying who allowed it and
 * on what date.
 *
 * Adding an entry is the owner's call. The ask rule `pane-words` asks him when
 * a line under apps/mcp-gateway/src/pane adds one of the words; an entry goes
 * here only after he said yes to it.
 */
const PANE_WORDS_ALLOWED: readonly string[] = [
  // Empty on 2026-12-05 (TDM-75): no line has been allowed yet.
];

/** A drawn line with the box's edges, the row cursor and the space around it taken off. */
const paneWordsBare = (line: string): string => line.replace(/^[\s│┌└›╭╰─]+/, "").replace(/[\s│╮╯─]+$/, "");

/** The lines of `lines` that hold one of the words and are not on `allowed`, trimmed. */
function paneWordsBad(lines: string[], allowed: readonly string[] = PANE_WORDS_ALLOWED): string[] {
  return lines.filter((l) => PANE_WORDS_BANNED.test(l) && !allowed.includes(paneWordsBare(l))).map((l) => l.trim());
}

/** Fails with every line of `lines` that has one of the words and is not on the allowed list, under `name`. */
function paneWordsCheck(name: string, lines: string[], allowed: readonly string[] = PANE_WORDS_ALLOWED): void {
  assert.ok(!lines.join("\n").includes("\x1b"), `${name}: plain text`);
  const bad = paneWordsBad(lines, allowed);
  assert.deepEqual(bad, [], `${name}: ${bad.length} line(s) with you, your, yours, what, where or why`);
}

test("a line on the allowed list passes, the same line off it fails, and the list holds only exact lines", () => {
  const line = "TDM-9  Ship what the owner asked for";
  const drawn = ["│ TDM-9  Ship what the owner asked for                │", "│ TDM-10  Ship the fix │"];
  // On the list: the line passes, as drawn inside the box.
  paneWordsCheck("an allowed line", drawn, [line]);
  assert.deepEqual(paneWordsBad(drawn, [line]), []);
  // Off the list: the same line fails.
  assert.throws(() => paneWordsCheck("the same line, not allowed", drawn, []), /1 line\(s\) with you, your/);
  assert.deepEqual(paneWordsBad(drawn, []), ["│ TDM-9  Ship what the owner asked for                │"]);
  // An entry allows that one line only: a longer or shorter line with the same words still fails.
  assert.throws(() => paneWordsCheck("a longer line", ["│ TDM-9  Ship what the owner asked for, and more │"], [line]));
  assert.throws(() => paneWordsCheck("a shorter line", ["│ TDM-9  Ship what the owner asked │"], [line]));
  // The list itself: each entry one line, holding one of the words (else it allows nothing), and none twice.
  for (const entry of PANE_WORDS_ALLOWED) {
    assert.ok(!entry.includes("\n") && entry === paneWordsBare(entry), `one bare line: ${entry}`);
    assert.match(entry, PANE_WORDS_BANNED, `holds one of the words: ${entry}`);
  }
  assert.equal(new Set(PANE_WORDS_ALLOWED).size, PANE_WORDS_ALLOWED.length, "no entry twice");
});

test("the home screen's headline is checked like any other line: no special case for it", () => {
  assert.equal(HOME_TAGLINE, "Trust the code agents write.");
  assert.ok(!PANE_WORDS_ALLOWED.includes(HOME_TAGLINE));
  paneWordsCheck("the headline", [HOME_TAGLINE]);
});

/**
 * Checks every screen it is handed and keeps the lines, so a test can also say
 * a view was drawn at all: `has` fails unless the text, read with the box's
 * edges and the line breaks taken out, holds `part`.
 */
function paneWordsDrawn() {
  const all: string[] = [];
  return {
    draw(name: string, lines: string[]): void {
      assert.ok(lines.length > 0, `${name}: drawn`);
      paneWordsCheck(name, lines);
      all.push(...lines);
    },
    has(part: string): void {
      const text = all.map(paneWordsBare).join(" ").replace(/\s+/g, " ");
      assert.ok(text.includes(part), `drawn somewhere: ${part}`);
    },
  };
}

/** The live screen over `state`, at 24 and 50 rows. */
function paneWordsFrames(state: PaneState | null, ui: PaneUi, width: number, more: Parameters<typeof renderFrame>[2] extends infer O ? Partial<O> : never = {}): [string, string[]][] {
  return [24, 50].map((height) => [`live ${height} rows`, renderFrame(state, ui, { width, height, color: false, frames: true, feed: "live", now: PANE_WORDS_NOW, ...more })]);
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
        drawn.push(...paneWordsFrames(state, ui, width));
        // With Rules focused the selected rule is drawn in full under the list, and is read with it.
        for (const [how, lines] of drawn) paneWordsCheck(`${name}, ${section}, ${how}`, lines);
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

  test(`at ${width} columns a question card has none of the words: one line and several, a rule's question, a check's, at every level, with its keys on and off`, () => {
    const questions = paneCardQuestions();
    const cards = questionCards(questions);
    const rules = paneCardRules();
    assert.deepEqual(
      cards.map((c) => c.questions.length),
      [2, 1, 1, 2, 1],
      "a card with several lines, cards with one, and the checks' cards"
    );
    const seen = paneWordsDrawn();
    cards.forEach((card, at) => {
      const base: CardOptions = { width, card: at, now: PANE_WORDS_NOW, rules, fresh: [card.taskId] };
      for (let level = 0; level < CARD_LEVELS; level++) seen.draw(`card ${at + 1}, level ${level}`, renderCard(cards, { ...base, level }));
      card.questions.forEach((_, picked) => seen.draw(`card ${at + 1}, line ${picked + 1} picked`, renderCard(cards, { ...base, picked })));
      seen.draw(`card ${at + 1}, no rules yet`, renderCard(cards, { width, card: at }));
      seen.draw(`card ${at + 1}, a snapshot`, renderCard(cards, { ...base, keys: false }));
      seen.draw(`card ${at + 1}, another section focused`, renderCard(cards, { ...base, elsewhere: true }));
      seen.draw(`card ${at + 1}, another section focused, answering off`, renderCard(cards, { ...base, elsewhere: true, answerBlocked: PANE_WORDS_BLOCKED }));
      seen.draw(`card ${at + 1}, answering off`, renderCard(cards, { ...base, answerBlocked: PANE_WORDS_BLOCKED }));
      seen.draw(`card ${at + 1}, the rules file unreadable`, renderCard(cards, { ...base, rulesError: "line 3 is not JSON" }));
    });
    // On the screen: under Waiting, in every section's layout, and live over the footer.
    const state = paneRenderState({ waitingOnYou: { questions, proposedEpics: 0, proposedTasks: 0 }, rules: { file: "/Users/owner/.tandem/decisions.json", active: paneRulesOf(rules, []), retired: [], rules } });
    cards.forEach((_, card) => {
      for (const section of PANE_SECTIONS) {
        seen.draw(`screen, card ${card + 1}, ${section}`, renderPane(state, { width, section, card, color: false, now: NOW }));
        seen.draw(`screen, card ${card + 1}, ${section}, a snapshot`, renderPane(state, { width, section, card, color: false, now: NOW, keys: false }));
        for (const [how, lines] of paneWordsFrames(state, { ...withState(initialUi(), state), section, card }, width)) seen.draw(`screen, card ${card + 1}, ${section}, ${how}`, lines);
      }
    });
    for (const [how, lines] of paneWordsFrames(state, { ...withState(initialUi({ answerBlocked: PANE_WORDS_BLOCKED }), state), picked: 0 }, width)) seen.draw(`screen, answering off, ${how}`, lines);
    for (const part of [
      "NEW 2 things",
      "asked by rule",
      "THE AGENT'S REASON",
      "RULES NEAR THIS",
      "OWN WORDS The typed text becomes the rule's sentence, word for word.",
      "ALLOW ONCE Lets this landing through. No rule is saved.",
      "DENY, SAVE A RULE",
      "STRIPE_SECRET_KEY still waits; this ticket lands once it is answered.",
      "Answer from the owner's terminal.",
      "No answer can be saved: the rules file cannot be read.",
    ])
      seen.has(part);
  });

  test(`at ${width} columns a held-back ticket's card and an epic's have none of the words`, () => {
    const { ticket, bare, noRepo, group } = paneHeld();
    const rules = paneCardRules();
    const seen = paneWordsDrawn();
    const place = { width, at: 0, of: 3, now: PANE_WORDS_NOW };
    for (const [name, t] of [
      ["with reasons", ticket],
      ["with no reason worked out", bare],
      ["outside a repo", noRepo],
    ] as const) {
      for (let level = 0; level < CARD_LEVELS; level++) seen.draw(`held ${name}, level ${level}`, renderHeldCard(t, { ...place, level, rules, fresh: [t.id] }));
      seen.draw(`held ${name}, no rules yet`, renderHeldCard(t, place));
      seen.draw(`held ${name}, a snapshot`, renderHeldCard(t, { ...place, keys: false }));
      seen.draw(`held ${name}, another section focused`, renderHeldCard(t, { ...place, elsewhere: true }));
      seen.draw(`held ${name}, answering off`, renderHeldCard(t, { ...place, answerBlocked: PANE_WORDS_BLOCKED }));
      seen.draw(`held ${name}, another section focused, answering off`, renderHeldCard(t, { ...place, elsewhere: true, answerBlocked: PANE_WORDS_BLOCKED }));
      seen.draw(`held ${name}, the rules file unreadable`, renderHeldCard(t, { ...place, rulesError: "line 3 is not JSON" }));
    }
    // A deny rule scoped to the manifest outranks any allow rule the pane can write: no "always" answer.
    const settled = { ...paneRenderRule("no-sdk", "deny", "Do not add the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, "2026-11-20T09:00:00Z"), scope: { repos: ["/Users/owner/work/shop"], paths: ["package.json"] } };
    seen.draw("held, the one thing settled by a rule", renderHeldCard({ ...ticket, reasons: ticket.reasons!.slice(0, 1) }, { ...place, rules: [settled] }));
    for (let level = 0; level < CARD_LEVELS; level++) seen.draw(`an epic's held-back tickets, level ${level}`, renderHeldGroupCard(group, { ...place, level, fresh: [group.tickets[0].id] }));
    seen.draw("an epic's held-back tickets, a snapshot", renderHeldGroupCard(group, { ...place, keys: false }));
    seen.draw("an epic's held-back tickets, another section focused", renderHeldGroupCard(group, { ...place, elsewhere: true }));
    seen.draw("an epic's held-back tickets, answering off", renderHeldGroupCard(group, { ...place, answerBlocked: PANE_WORDS_BLOCKED }));
    seen.draw("an epic with no description", renderHeldGroupCard({ ...group, intro: undefined, tickets: group.tickets.slice(0, 2) }, place));

    // On the screen: the board with one ticket held back by itself and two under an epic.
    const board = paneRenderBoard();
    const held = (id: string, n: number, epicId?: string) => ({ id, ticketId: `TDM-${n}`, title: `Export piece ${n}`, held: true as const, body: ticket.body, ...(epicId ? { epicId } : {}) });
    const state: PaneState = {
      ...board,
      waitingOnYou: { ...board.waitingOnYou, proposedTickets: [held("t-90", 90), held("t-40", 40, "e-plan"), held("t-41", 41, "e-plan")] },
      heldReasons: { "t-90": ticket.reasons!, "t-40": ticket.reasons! },
      repoRoot: "/Users/owner/work/shop",
    };
    for (const card of [0, 1]) {
      seen.draw(`screen, held card ${card + 1}`, renderPane(state, { width, card, color: false, now: NOW }));
      seen.draw(`screen, held card ${card + 1}, a snapshot`, renderPane(state, { width, card, color: false, now: NOW, keys: false }));
      for (const [how, lines] of paneWordsFrames(state, { ...withState(initialUi(), state), card, plan: undefined }, width)) seen.draw(`screen, held card ${card + 1}, ${how}`, lines);
    }
    for (const part of [
      "HELD BY 4 things",
      'rule factory-sdk: "Use the Factory SDK, not the Claude API."',
      "HELD BY rule factory-sdk (deny)",
      "It asked for approval, and nothing in the rules or this repo gives the reason now",
      "Asks for a reason; the agent that proposed TDM-40 gets it back with it.",
      "saves the reason as a deny rule for",
      "its landing refused with that reason.",
      'No "always" answer here: an existing rule outranks any rule the pane can write.',
      'No "always" answer here: this pane is not in the ticket\'s repo.',
      "DESCRIPTION A customer sets up a deployment in the console",
      "Answer from the owner's terminal, or on the board.",
    ])
      seen.has(part);
  });

  test(`at ${width} columns a plan in full has none of the words: unread, read, with and without decisions, approved, started, rejected`, () => {
    const read = panePlanRead();
    const decisions = panePlanDecisions();
    const full = { epicId: "e-plan", read, decisions };
    const plans: [string, PaneState, PlanRenderView, Partial<RenderOptions>][] = [
      ["nothing read yet", panePlanBoard(), { epicId: "e-plan" }, {}],
      ["read", panePlanBoard(), full, {}],
      ["at its decisions", panePlanBoard(), { ...full, at: "DECISIONS" }, {}],
      ["at the files it touches", panePlanBoard(), { ...full, at: "TOUCHES" }, {}],
      ["at its second ticket", panePlanBoard(), { ...full, selected: 1, at: "tickets" }, {}],
      ["at its last ticket", panePlanBoard(), { ...full, selected: 2, at: "tickets" }, {}],
      ["no decision in it", paneRenderBoard(), { ...full, decisions: { hits: [] } }, {}],
      ["a ticket held back with no reason worked out", panePlanBoard(), { ...full, decisions: { hits: [] } }, {}],
      ["the rules file unreadable", panePlanBoard(), { ...full, decisions: { hits: [], error: "line 3 is not JSON" } }, {}],
      ["a snapshot", panePlanBoard(), full, { keys: false }],
      ["approving off", panePlanBoard(), full, { answerBlocked: PANE_WORDS_BLOCKED }],
      ["approved, the board not read again yet", panePlanBoard("approved", ["approved", "executing", "proposed"]), { ...full, approved: "reading" }, {}],
      ["approved", panePlanBoard("approved", ["approved", "executing", "proposed"]), { ...full, approved: "read" }, {}],
      ["started with a ticket waiting", panePlanBoard("approved", ["approved", "done", "proposed"]), { ...full, started: true }, {}],
      ["started with two waiting", panePlanBoard("approved", ["approved", "proposed", "proposed"]), { ...full, started: true }, {}],
      ["started with nothing waiting", panePlanBoard("approved", ["approved", "executing", "done"]), { ...full, started: true }, {}],
      ["started, a snapshot", panePlanBoard("approved", ["approved", "done", "proposed"]), { ...full, started: true }, { keys: false }],
      ["rejected, its tickets still proposed", panePlanBoard("rejected"), full, {}],
      ["rejected, no ticket still proposed", panePlanBoard("rejected", ["rejected", "rejected", "rejected"]), full, {}],
      ["an approved epic's plan", paneRenderBoard(), { epicId: "e-board" }, {}],
      ["an epic no longer on the board", panePlanBoard(), { epicId: "e-gone" }, {}],
      ["a ticket of it open in full", panePlanBoard(), { ...full, open: { id: "t-40", read: read.tickets["t-40"] } }, {}],
    ];
    const seen = paneWordsDrawn();
    for (const [name, state, view, more] of plans) {
      const whole = renderPlanView(state, view, { width, color: false, now: NOW, ...more });
      seen.draw(`plan ${name}, every line`, [...whole.body, ...whole.action]);
      for (const section of ["waiting", "board"] as const) {
        for (const height of [24, 200]) seen.draw(`plan ${name}, under ${section}, ${height} rows`, renderPane(state, { width, height, section, plan: view, color: false, now: NOW, ...more }));
        const ui: PaneUi = {
          ...withState(initialUi(more.answerBlocked ? { answerBlocked: more.answerBlocked } : {}), state),
          section,
          plan: { epicId: view.epicId, from: section, selected: view.selected ?? 0, ...(view.at ? { at: view.at } : {}), ...(view.started ? { started: true as const } : {}), ...(view.open ? { open: view.open.id } : {}) },
        };
        const ticket = view.open?.read;
        for (const [how, lines] of paneWordsFrames(state, ui, width, { plan: view, ...(ticket ? { ticket } : {}) })) seen.draw(`plan ${name}, under ${section}, ${how}`, lines);
      }
    }
    for (const part of [
      "DESCRIPTION Export every list on the board as CSV.",
      "No state machine in this epic.",
      'DENY rule "Use the Factory SDK, not the Claude API."',
      "No decision found in this epic.",
      "IF APPROVED",
      "rejects it, with a reason",
      "APPROVED as the server has it now",
      "Reading the board again…",
      "STARTED 1 ticket waiting",
      "STARTED nothing waiting",
      "REJECTED as the server has it now",
      "each waiting for its own approval.",
      "Its tickets were not touched.",
      "This epic is no longer on the board.",
    ])
      seen.has(part);
    // DECISIONS is cut to three lines an entry at 50 columns and sits beside TOUCHES from 104: its sentences are read whole at 80.
    if (width === 80) for (const part of ["Reading the tickets, to check their text against the rules and this repo…", "The rules file cannot be read, so the epic was not checked: line 3 is not JSON", "asked for its own approval; nothing in the rules or this repo gives the reason now"]) seen.has(part);
  });

  test(`at ${width} columns a ticket in full has none of the words: its row alone, read, came back, held, stalled, unread`, () => {
    const board = paneRenderBoard();
    const rows = board.tickets!.epics[1].tickets;
    const read = paneTicketRead();
    const seen = paneWordsDrawn();
    const opts = { width, color: false as const, now: PANE_WORDS_NOW };
    seen.draw("ticket, its row alone", renderTicketView(rows[1], undefined, opts));
    seen.draw("ticket, a row with a done condition and a chart", renderTicketView({ ...rows[3], doneWhen: "Done when a ticket is rejected with its reason.", charts: 1 }, undefined, opts));
    seen.draw("ticket, read", renderTicketView(rows[1], read, opts));
    seen.draw("ticket, read, no ages", renderTicketView(rows[1], read, { width, color: false }));
    seen.draw("ticket, stalled", renderTicketView(rows[2], paneTicketRead({ id: "t-33", ticketId: "TDM-33" }), opts));
    seen.draw("ticket, done", renderTicketView(rows[0], paneTicketRead({ id: "t-31", ticketId: "TDM-31", state: "done" }), opts));
    seen.draw("ticket, needs its own approval", renderTicketView(rows[4], paneTicketRead({ id: "t-35", ticketId: "TDM-35", state: "proposed", requiresApproval: true, result: undefined, progress: [] }), opts));
    seen.draw("ticket, rejected", renderTicketView(undefined, paneTicketRead({ state: "rejected", review: { outcome: "rejected", reason: "The Board already lists them.", by: "human", at: "2026-11-29T11:00:00Z" } }), opts));
    seen.draw("ticket, sent back", renderTicketView(undefined, paneTicketRead({ state: "approved", review: { outcome: "rework" } }), opts));
    seen.draw("ticket, a todo", renderTicketView({ ...rows[3], epicId: undefined }, undefined, { ...opts, todo: true }));
    seen.draw("ticket, no body and no check", renderTicketView(undefined, paneTicketRead({ body: "", check: undefined, result: undefined, progress: [], links: [], linked: undefined, audit: undefined, proposedBy: undefined, approvedBy: undefined }), opts));
    seen.draw("ticket, a check not on its own line", renderTicketView(undefined, paneTicketRead({ body: "Sort the list. Check: `pnpm test`", check: undefined }), opts));
    seen.draw("ticket, the read failed", renderTicketView(rows[1], { ok: false, id: "t-32", error: "The server did not answer. It may be down." }, opts));
    seen.draw("ticket, the read failed and no row", renderTicketView(undefined, { ok: false, id: "0a1b2c3d4e5f", error: "No such ticket." }, { ...opts, epicTitle: "The board in the pane" }));
    // On the screen: opened from the Board, read and not yet read, live over the footer.
    for (const ticket of [read, undefined]) {
      for (const height of [24, 200]) seen.draw(`screen, ticket open, ${height} rows`, renderPane(board, { width, height, section: "board", color: false, now: NOW, board: { open: { id: "t-32", ...(ticket ? { read: ticket } : {}) } } }));
      for (const [how, lines] of paneWordsFrames(board, { ...withState(initialUi(), board), section: "board", plan: undefined, boardOpen: "t-32" }, width, ticket ? { ticket } : {})) seen.draw(`screen, ticket open, ${how}`, lines);
    }
    for (const part of ["ASKS Surface: src/pane/render.ts.", "CAME BACK REJECTED", "HELD BY", "The ticket has no body.", "reading the ticket…", "Could not read the whole ticket: The server did not answer."]) seen.has(part);
  });

  test(`at ${width} columns a rule in full has none of the words: active, suggested and retired, with its keys on and off`, () => {
    const state = paneRuleRows();
    const rows = ruleList(state.rules, state.suggestions);
    assert.deepEqual(
      [...new Set(rows.map((r) => `${r.kind}${r.kind === "active" ? ` ${r.rule.verdict}` : r.kind === "retired" ? (r.clash ? " clash" : r.retired.rule ? " rule" : " entry") : ""}`))].sort(),
      ["active allow", "active ask", "active deny", "retired clash", "retired entry", "retired rule", "suggested"],
      "every kind of row"
    );
    const seen = paneWordsDrawn();
    rows.forEach((row, i) => {
      const name = `rule ${i + 1} (${row.kind} ${row.id})`;
      for (let level = 0; level < RULE_VIEW_LEVELS; level++) seen.draw(`${name}, level ${level}`, renderRuleRowView(row, { width, now: PANE_WORDS_NOW, level }));
      seen.draw(`${name}, no ages`, renderRuleRowView(row, { width }));
      seen.draw(`${name}, a snapshot`, renderRuleRowView(row, { width, now: PANE_WORDS_NOW, keys: false }));
      seen.draw(`${name}, its keys off`, renderRuleRowView(row, { width, now: PANE_WORDS_NOW, blocked: PANE_WORDS_BLOCKED }));
      // On the screen: under the list with Rules focused, at its fullest (i) and not, and live over the footer.
      for (const ruleFull of [false, true]) seen.draw(`screen, ${name}${ruleFull ? ", opened" : ""}`, renderPane(state, { width, height: 60, section: "rules", selected: i, ruleFull, color: false, now: NOW }));
      seen.draw(`screen, ${name}, a snapshot`, renderPane(state, { width, section: "rules", selected: i, color: false, now: NOW, keys: false }));
      for (const [how, lines] of paneWordsFrames(state, { ...withState(initialUi(), state), section: "rules", selected: i }, width)) seen.draw(`screen, ${name}, ${how}`, lines);
      for (const [how, lines] of paneWordsFrames(state, { ...withState(initialUi({ answerBlocked: PANE_WORDS_BLOCKED }), state), section: "rules", selected: i, expanded: true }, width)) seen.draw(`screen, ${name}, opened, its keys off, ${how}`, lines);
    });
    for (const part of [
      "DENY refuses a landing it matches, and the agent is shown this sentence",
      "ASK parks a landing it matches until it is answered",
      "ALLOW lets a landing it matches through without asking",
      "was allow lets a landing it matches through without asking",
      "f makes it an ask rule: a landing it matches parks with a question for the owner",
      "x retires it. Anything it matches will no longer be refused in any repo, and may be asked about instead.",
      "x brings it back. It is enforced again from the next landing.",
      "f and x are off here: stdin is not a terminal.",
      "In a terminal: tdmcli rules drop factory-sdk",
      "In the owner's terminal: tdmcli rules drop factory-sdk retires it.",
      "SUGGESTED ASK not saved: it would park a landing that adds something it matches until it is answered",
      "REASON This repo has exactly one of this kind: tailwindcss, in package.json.",
      "REASON apps/web has exactly one of this kind: react, in package.json.",
      "KEYS a saves it at once. x dismisses it in this repo at once, and u puts it back.",
      "KEYS Take it or dismiss it under Rules in the live pane.",
      "KEYS a and x are off here: stdin is not a terminal.",
      "This entry is no longer a valid rule",
    ])
      seen.has(part);
  });

  test(`at ${width} columns the repos view has none of the words: every repo, focus and step`, () => {
    const env = {};
    const seen = paneWordsDrawn();
    const roots = paneReposData().entries.map((e) => e.repo.mainRoot);
    const views: [string, ReposView][] = [
      ["being read", { focus: "repos", row: 0, scroll: 0 }],
      ["a folder with no repo", { data: paneReposData({ entries: [] }), focus: "repos", row: 0, scroll: 0 }],
      ["git handling off", { ...paneReposView(), data: paneReposData({ vcsOff: true }) }],
      ["repos.json with an error", { ...paneReposView(), data: paneReposData({ problem: { message: "line 4: land must be epic, ticket or off", file: "/Users/owner/.tandem/repos.json" } }) }],
      ["a value refused", paneReposView(roots[2], { focus: "settings", row: 5, said: "checkTimeout must be a number of seconds." })],
      ...roots.flatMap((root) => (["repos", "settings", "now"] as const).map((focus): [string, ReposView] => [`${root.split("/").pop()}, ${focus} focused`, paneReposView(root, { focus, row: focus === "settings" ? 3 : 0 })])),
    ];
    for (const [name, view] of views) {
      for (const height of [undefined, 24]) seen.draw(`repos ${name}, ${height ?? "all"} rows`, renderRepos(null, view, { width, color: false, env, folder: "~/ws", ...(height ? { height } : {}) }));
      seen.draw(`repos ${name}, over a board`, renderRepos(paneRenderBoard(), view, { width, height: 40, color: false, frames: true, feed: "live", env }));
      seen.draw(`repos ${name}, its hint`, [reposHint(view, width)]);
      for (const [how, lines] of paneWordsFrames(null, { ...initialUi(), repos: view }, width, { env, folder: "~/ws" })) seen.draw(`repos ${name}, ${how}`, lines);
    }
    // Every step the footer can hold, for the repo at its defaults and the one with every setting set.
    for (const root of [roots[0], roots[2]]) {
      const steps: ReposStep[] = [
        ...(["name", "land", "check", "gate", "adopt"] as const).map((key): ReposStep => ({ kind: "list", root, key })),
        { kind: "list", root, key: "agent", harnesses: ["claude", "codex"] },
        ...(["worktrees", "check", "checkTimeout"] as const).map((key): ReposStep => ({ kind: "type", root, key, text: key === "checkTimeout" ? "90" : "~/trees" })),
        { kind: "type", root, key: "agent", text: "claude opus" },
        { kind: "branches", root, filter: "", filtering: false, at: 0 },
        { kind: "branches", root, branches: ["main", "dev", "tandem/epic-x"], filter: "", filtering: false, at: 1 },
        { kind: "branches", root, branches: ["main", "dev"], filter: "zz", filtering: true, at: 0 },
        ...(
          [
            ["base", "main"],
            ["base", undefined],
            ["worktrees", "~/trees"],
            ["worktrees", undefined],
            ["name", "title"],
            ["name", "ticket"],
            ["land", "epic"],
            ["land", "ticket"],
            ["land", "off"],
            ["check", "none"],
            ["check", "ticket"],
            ["check", "pnpm test"],
            ["checkTimeout", 90],
            ["checkTimeout", undefined],
            ["gate", "on"],
            ["gate", "off"],
            ["adopt", "ask"],
            ["adopt", "never"],
            ["agent", "codex gpt-5"],
            ["agent", undefined],
          ] as const
        ).map(([key, value]): ReposStep => ({ kind: "confirm", root, key, word: `${key}=${value ?? ""}`, from: "the default", to: String(value ?? "the default"), ...(value !== undefined ? { value } : {}) })),
      ];
      assert.deepEqual([...new Set(steps.flatMap((s) => ("key" in s ? [s.key] : ["base"])))].sort(), [...ROW_KEYS].sort(), "a step for every setting");
      for (const step of steps) {
        const view = paneReposView(root, { focus: "settings", step });
        const name = `repos step ${step.kind}${"key" in step ? ` ${step.key}` : ""}${step.kind === "confirm" ? ` to ${step.to}` : ""}`;
        seen.draw(name, reposStepLines(view, width, false, env));
        for (const [how, lines] of paneWordsFrames(null, { ...initialUi(), repos: view }, width, { env, folder: "~/ws" })) seen.draw(`${name}, ${how}`, lines);
      }
    }
    seen.draw("repos step, no repo for it", reposStepLines(paneReposView(roots[0], { step: { kind: "list", root: "/gone", key: "land" } }), width, false, env));
    // The footer cuts a long sentence short on a narrow screen, and the detail wraps beside the list on a wider one: each is on one line at 200 columns.
    if (width >= 200) {
      for (const part of [
        "Checked out: v1.2. Work will build on v1.2 until base names the line this repo develops on.",
        "Checked out: a detached HEAD. Work will build on that commit until base names the line this repo develops on.",
        "the decision gate checks every landing here against the rules and detectors.",
        "it declined, with the reason.",
        "a typed command: a typed command runs instead of the ticket's Check: command.",
      ])
        seen.has(part);
    }
  });

  test(`at ${width} columns the settings have none of the words: every policy, and each read that failed`, () => {
    const board = paneRenderState();
    const seen = paneWordsDrawn();
    const failed = { ok: false as const, why: "the server did not answer" };
    const views: [string, SettingsView][] = [
      ...POLICIES.map((p): [string, SettingsView] => [`on ${p}`, { read: paneSettingsRead(p), scroll: 0 }]),
      ["scrolled", { read: paneSettingsRead(), scroll: 3 }],
      ["being read", { scroll: 0 }],
      ["no board on screen", { scroll: 0, none: "No board is open here. b lists the boards." }],
      ["nothing could be read", { read: { policy: failed, gate: failed, webhooks: failed }, scroll: 0 }],
      ["no webhooks and no rate", { read: { ...paneSettingsRead(), gate: { ...paneSettingsRead().gate, ok: true, windowDays: 30, window: { decided: 0, pending: 0, rejected: 0, amended: 0, intervened: 0, ratePct: 0, hasRate: false, ungatedAuto: 0, rejectionsUndone: 0, postWorkBounces: 0 }, allTime: { decided: 0, pending: 0, rejected: 0, amended: 0, intervened: 0, ratePct: 0, hasRate: false, ungatedAuto: 0, rejectionsUndone: 0, postWorkBounces: 0 }, caveat: "Nothing decided yet.", definition: [] }, webhooks: { ok: true, webhooks: 0, dead: 0 } }, scroll: 0 }],
    ];
    for (const [name, view] of views) {
      for (const height of [undefined, 12, 40]) seen.draw(`settings ${name}, ${height ?? "all"} rows`, renderSettings(board, view, { width, color: false, ...(height ? { height } : {}) }));
      seen.draw(`settings ${name}, no board`, renderSettings(null, view, { width, color: false, frames: true, feed: "live" }));
      seen.draw(`settings ${name}, its hint`, [settingsHint(view, width)]);
      for (const [how, lines] of paneWordsFrames(board, { ...withState(initialUi(), board), settings: view }, width)) seen.draw(`settings ${name}, ${how}`, lines);
    }
    for (const part of ["Approval policy strict Every agent-proposed task waits for approval.", "Approval policy auto Agents start at once. A ticket waits only when it trips a rule or names something new.", "not only the owner.", "Could not read the approval policy: the server did not answer."]) seen.has(part);
  });

  test(`at ${width} columns every confirm has none of the words: its lines alone, and on the screen under the view it is asked on`, () => {
    const seen = paneWordsDrawn();
    for (const c of paneConfirms()) {
      seen.draw(`confirm, ${c.name}`, frameFooter(c.state, c.ui, { width, height: 30, color: false, ...c.more }));
      for (const [how, lines] of paneWordsFrames(c.state, c.ui, width, c.more)) seen.draw(`confirm, ${c.name}, ${how}`, lines);
    }
    // The acts are read whole at 80 columns and wider; narrower, the line is cut.
    if (width >= 80) for (const part of ["Stop the keeper (pid 4100). The workers it started keep running.", "y add for agents · h add as a todo · any key cancels", "tdm there stops listing it. The board itself is not touched.", "Approve TDM-91 and save an allow rule in shop"]) seen.has(part);
  });
}

test("the sentences rules.ts, answer.ts, settings.ts and repos.ts hand the footer have none of the words", () => {
  const said: [string, string][] = [];
  // rules.ts: retiring a rule and bringing one back, for each verdict, in one repo and in every repo.
  for (const action of ["retire", "restore"] as const) {
    for (const verdict of ["deny", "ask", "allow"] as const) {
      for (const scope of [undefined, "notes-31"]) {
        const t: RuleTarget = { action, id: `${verdict}-rule`, verdict, say: "Use the Factory SDK, not the Claude API.", ...(scope ? { scope } : {}) };
        const name = `${action} ${verdict}${scope ? ` in ${scope}` : ""}`;
        said.push([`${name}: consequence`, ruleConsequence(t)], ...ruleKeys(t).flatMap((k): [string, string][] => [[`${name}: ${k.key}`, `${k.key} ${k.does}`], [`${name}: ${k.key} hint`, k.hint]]));
        said.push([`${name}: done`, describeRuleChange({ target: t, refused: [], done: true })]);
        said.push([`${name}: refused`, describeRuleChange({ target: t, refused: [PANE_WORDS_BLOCKED], done: false })]);
        said.push([`${name}: failed`, describeRuleChange({ target: t, refused: [], done: false, error: "the rule is gone" })]);
      }
    }
  }
  // answer.ts: an answer written, one refused, one undone, and a held-back ticket's answer with a rule saved and one not.
  const written = (verdict: "allow" | "deny", name: string, scope?: string) => ({ questionId: `q-${name}`, ruleId: `${verdict}-${name}`, path: "/Users/owner/.tandem/decisions.json", name, repo: "shop", ticket: "Add billing", verdict, say: `${verdict === "allow" ? "Allow" : "Do not add"} ${name}.`, ...(scope ? { scope } : {}) });
  const outcome = (o: Partial<AnswerOutcome>): AnswerOutcome => ({ answer: { verdict: "allow" }, refused: [], written: [], ruleIds: [], closed: [], failed: [], ...o });
  const one = [written("allow", "stripe", "shop")];
  const three = [...one, written("deny", "left-pad"), written("allow", "is-odd", "shop")];
  for (const [name, o] of [
    ["one rule", outcome({ written: one as AnswerOutcome["written"] })],
    ["two rules", outcome({ written: three.slice(0, 2) as AnswerOutcome["written"] })],
    ["three rules and a failure", outcome({ written: three as AnswerOutcome["written"], failed: [{ questionId: "q-9", error: "the question is gone" }] })],
    ["refused", outcome({ refused: [PANE_WORDS_BLOCKED] })],
    ["nothing", outcome({})],
  ] as const)
    said.push([`answer, ${name}`, describeOutcome(o)]);
  for (const [name, o] of [
    ["refused", { refused: [PANE_WORDS_BLOCKED], retired: [], failed: [], tickets: [], checks: [] }],
    ["one ticket", { refused: [], retired: ["allow-stripe"], failed: [], tickets: ["Add billing"], checks: [] }],
    ["two tickets, a check and a failure", { refused: [], retired: ["allow-stripe", "deny-left-pad"], failed: [{ ruleId: "allow-is-odd", error: "the rule is gone" }], tickets: ["Add billing", "Send receipts"], checks: ["shop on main"] }],
    ["nothing", { refused: [], retired: [], failed: [], tickets: [], checks: [] }],
  ] as const)
    said.push([`undo, ${name}`, describeUndo({ ...o, refused: [...o.refused], retired: [...o.retired], failed: [...o.failed], tickets: [...o.tickets], checks: [...o.checks] })]);
  said.push([
    "a held-back ticket's answer",
    describeHeld({
      verdict: "allow",
      saved: [paneRenderRule("allow-stripe", "allow", "Allow the dependency stripe in shop.", ["/Users/owner/work/shop"], { deps: ["stripe"] }, NOW), paneRenderRule("deny-redis", "deny", "Do not add redis.", undefined, { deps: ["redis"] }, NOW)],
      notSaved: ["no rule saved for stripe: an existing rule outranks any rule the pane can write", "no rule saved: the pane is not in a repo, so there is no repo to scope one to"],
    }),
  ]);
  // settings.ts: each policy as a sentence, as a label, as a few words, as a question and as a consequence.
  said.push(["approve by exception: its name", EXCEPTION_NAME], ["approve by exception: its sentence", EXCEPTION_SENTENCE], ["approve by exception: its limit", EXCEPTION_LIMIT]);
  for (const p of POLICIES) {
    said.push([`${p}: sentence`, policySentence(p)], [`${p}: consequence`, policyConsequence(p)], [`${p}: words`, POLICY_WORDS[p]], [`${p}: label`, policyLabel(p)]);
    for (const from of POLICIES) {
      if (from === p) continue;
      said.push([`${from} to ${p}: question`, policyQuestion(from, p)], [`${from} to ${p}: confirm`, policyAct(from, p)]);
      said.push([`${from} to ${p}: changed`, describePolicyChange({ from, to: p, changed: true })]);
      said.push([`${from} to ${p}: refused`, describePolicyChange({ from, to: p, changed: false, refused: "the server did not answer" })]);
    }
    said.push([`${p}: unchanged`, describePolicyChange({ from: p, to: p, changed: false })]);
  }
  // repos.ts: a setting saved, and one refused.
  said.push(["a repo setting saved", describeRepoSave({ ok: true, path: "/Users/owner/.tandem/repos.json", name: "beta", key: "land", from: "epic", to: "ticket" })]);
  said.push(["a repo setting refused", describeRepoSave({ ok: false, name: "beta", why: "refusing to write: stdin is not a terminal." })]);
  for (const [name, text] of said) {
    assert.ok(text.trim().length > 0, `${name}: says something`);
    paneWordsCheck(name, text.split("\n"));
  }
  const all = said.map(([, text]) => text).join("\n");
  for (const part of [
    "The next ticket that adds something it matches in notes-31 will ask again.",
    "Anything it matches will no longer be refused in any repo, and may be asked about instead.",
    "Anything it matches will no longer stop to ask in any repo.",
    "f makes it a deny rule: a landing it matches is refused",
    "f makes it an ask rule: a landing it matches parks with a question for the owner",
    "x retires it. Anything it matches will no longer stop to ask in any repo.",
    "x brings it back. It is enforced again from the next landing.",
    "Change the approval policy from strict to plan. No ticket on the board moves.",
    "Epics and rejecting stay with the owner",
    "each epic needs approval",
  ])
    assert.ok(all.includes(part), `said somewhere: ${part}`);
});

test("tdmcli pane --help has none of the words, and names the sections as the pane does", () => {
  const help = paneHelp();
  paneWordsCheck("pane --help", help.split("\n"));
  assert.match(help, /^Usage: tdmcli pane \[options\]/);
  assert.doesNotMatch(help, /Waiting on|Your rules/i, "no section by its old name");
  for (const part of ["under Waiting offering", "Rules lists every rule, deny first", "In Rules, rules suggested from this repo", "then Todos", "Space under Waiting picks"]) assert.ok(help.includes(part), part);
});
