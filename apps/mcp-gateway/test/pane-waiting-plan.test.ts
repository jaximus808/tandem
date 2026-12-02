/**
 * An epic waiting on the owner is shown as its plan, with no key pressed: what
 * he approves is its description, its machine and its tickets, not a row with
 * a title. Esc gives the rows back and the plan does not show by itself again;
 * with several waiting, left and right move between them. With anything else
 * waiting the rows stay, and an epic's row carries the start of its description.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderFrame } from "../src/pane/index.js";
import { approveTarget, initialUi, reduceKey, withState, withWaitingPlan, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { planDescription, renderPane } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow, PlanRead } from "../src/pane/state.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });
const SHIFT_A: PaneKey = { name: "a", sequence: "A", shift: true };

const BODY = [
  "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule.",
  "Defaults I chose: runs are capped at 30 minutes, and a robot that is busy is skipped, not queued.",
  "Statechart: cloud / a deployment\n  draft -> scheduled : save\n  scheduled -> running : window opens",
].join("\n\n");

type EpicSpec = { id: string; title: string; refs: number[] };
const DEPLOY: EpicSpec = { id: "e-deploy", title: "Deployments", refs: [29, 30] };
const BILLING: EpicSpec = { id: "e-bill", title: "Billing", refs: [41, 42] };

function waitingState(epics: EpicSpec[], loose: number[] = []): PaneState {
  const row = (n: number, epicId?: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state: "proposed", ...(epicId ? { epicId } : {}), hasCheck: false });
  return {
    canvas: { name: "Dreamscale", code: "WAITPLAN", url: "" },
    code: "WAITPLAN",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: epics.length,
      proposedTasks: epics.reduce((n, e) => n + e.refs.length, 0) + loose.length,
      proposedTickets: loose.map((n) => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}` })),
    },
    working: [],
    epics: epics.map((e) => ({ id: e.id, title: e.title, state: "proposed", counts: { proposed: e.refs.length }, drained: false })),
    tickets: {
      epics: epics.map((e) => ({ id: e.id, title: e.title, state: "proposed", tickets: e.refs.map((n) => row(n, e.id)), intro: "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule.", proposedBy: "agent:planner", createdAt: "2026-12-02T16:00:00Z" })),
      loose: loose.map((n) => row(n)),
    },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-12-02T17:00:00Z",
  } as unknown as PaneState;
}

const deployRead = (): PlanRead => ({
  epic: { ok: true, id: DEPLOY.id, title: DEPLOY.title, state: "proposed", body: BODY },
  tickets: Object.fromEntries(DEPLOY.refs.map((n) => [`t-${n}`, { ok: true, id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state: "proposed", body: `Surface: cloud/deploy${n}.go. Done when the test passes.`, progress: [], links: [] }])),
}) as unknown as PlanRead;

test("a board read with one proposed epic draws its plan under Waiting on you with no key pressed: PLAN, WHAT IT DOES, IF YOU APPROVE", () => {
  const state = waitingState([DEPLOY]);
  const ui = withState(initialUi(), state);
  assert.deepEqual(ui.plan, { epicId: DEPLOY.id, from: "waiting", selected: 0 });

  // As the board read has it, before the epic itself is read: the first paragraph of its description.
  const early = renderFrame(state, ui, { width: 100, height: 60, color: false }).join("\n");
  assert.match(early, /▸ Waiting on you {2}1 epic to approve/);
  assert.match(early, /┌ PLAN {2}Deployments/);
  assert.match(early, /│ WHAT IT DOES\n {2}│ {3}A customer sets up a deployment in the console: a model, an instruction, robots and a\n {2}│ {3}schedule\.\n/);
  assert.match(early, /│ IF YOU APPROVE\n {2}│ {3}2 tickets go to agents now: TDM-29 and TDM-30\./);

  // Once read: every paragraph of the body, and the statechart block left to HOW IT WILL BEHAVE.
  const read = renderFrame(state, ui, { width: 100, height: 70, color: false, plan: { epicId: DEPLOY.id, read: deployRead(), decisions: { hits: [] } } }).join("\n");
  assert.match(read, /│ WHAT IT DOES\n {2}│ {3}A customer sets up a deployment[^\n]*\n {2}│ {3}schedule\.\n {2}│\n {2}│ {3}Defaults I chose: runs are capped at 30 minutes, and a robot that is busy is skipped, not\n {2}│ {3}queued\./);
  assert.doesNotMatch(read.split("HOW IT WILL BEHAVE")[0], /Statechart:|draft -> scheduled/);
  assert.match(read, /HOW IT WILL BEHAVE/);
  assert.ok(read.indexOf("WHAT IT DOES") < read.indexOf("HOW IT WILL BEHAVE") && read.indexOf("HOW IT WILL BEHAVE") < read.indexOf("TICKETS"), "the description, then the machine, then the tickets");

  // A approves from there, as in a plan opened with i.
  const asked = press(ui, SHIFT_A);
  assert.equal(asked.ui.mode, "approve");
  assert.deepEqual(press(asked.ui, "y").intent, { type: "approve", target: { kind: "epic", id: DEPLOY.id, title: "Deployments", proposed: 2 } });
});

test("esc gives the rows back, and the plan does not show by itself again for that epic; i on its row opens it", () => {
  const state = waitingState([DEPLOY]);
  const rows = press(withState(initialUi(), state), "escape").ui;
  assert.equal(rows.plan, undefined);
  assert.equal(withState(rows, state).plan, undefined, "a board read does not bring it back");
  assert.equal(press(rows, "k").ui.plan, undefined, "nor does a key");
  const text = renderFrame(state, rows, { width: 100, height: 40, color: false }).join("\n");
  assert.match(text, /› epic {2}Deployments {2}2 tasks\n\s+A customer sets up a deployment in the console/);
  assert.doesNotMatch(text, /┌ PLAN/);
  assert.deepEqual(press(rows, "i").ui.plan, { epicId: DEPLOY.id, from: "waiting", selected: 0 });
  // Another epic arriving still shows by itself: only the closed one is remembered.
  assert.equal(withState(rows, waitingState([DEPLOY, BILLING])).plan?.epicId, BILLING.id);
});

test("several plans waiting: the heading says which, and left and right move between them", () => {
  const state = waitingState([DEPLOY, BILLING]);
  const ui = withState(initialUi(), state);
  assert.equal(ui.plan?.epicId, DEPLOY.id);
  assert.match(renderFrame(state, ui, { width: 100, height: 50, color: false }).join("\n"), /▸ Waiting on you {2}plan 1 of 2 · ←\/→ the others · 2 epics to approve/);
  const next = press(ui, "right");
  assert.deepEqual(next.intent, { type: "plan", epicId: BILLING.id });
  assert.deepEqual([next.ui.plan?.epicId, next.ui.plan?.from, next.ui.selected], [BILLING.id, "waiting", 1]);
  assert.match(renderFrame(state, next.ui, { width: 100, height: 50, color: false }).join("\n"), /plan 2 of 2/);
  assert.equal(press(next.ui, "right").ui.plan?.epicId, DEPLOY.id, "it wraps");
  assert.equal(press(ui, "left").ui.plan?.epicId, BILLING.id);
  assert.equal(approveTarget(next.ui)?.id, BILLING.id, "A is the plan on screen");
  // One plan waiting: no count, and the keys do nothing.
  const one = withState(initialUi(), waitingState([DEPLOY]));
  assert.equal(press(one, "right").ui.plan?.epicId, DEPLOY.id);
  assert.doesNotMatch(renderFrame(waitingState([DEPLOY]), one, { width: 100, height: 50, color: false }).join("\n"), /plan 1 of/);
});

test("with anything else waiting the rows stay: a ticket row, a card to answer, another section focused", () => {
  // A loose proposed ticket beside the epic: the plan would hide its row.
  const mixed = waitingState([DEPLOY], [60]);
  const ui = withState(initialUi(), mixed);
  assert.equal(ui.plan, undefined);
  const text = renderPane(mixed, { width: 100, now: Date.parse(mixed.readAt) }).join("\n");
  assert.match(text, /› epic {2}Deployments {2}2 tasks\n {8}A customer sets up a deployment in the console: a model, an instruction, robots and a\n {8}schedule\.\n {2}task {2}TDM-60/);

  const state = waitingState([DEPLOY]);
  const base = { ...withState(initialUi(), state), plan: undefined };
  assert.equal(withWaitingPlan({ ...base, cards: [{ taskId: "t-q", ids: ["q-1"] }] }).plan, undefined, "a question comes first");
  assert.equal(withWaitingPlan({ ...base, section: "board" }).plan, undefined, "only with Waiting on you focused");
  assert.equal(withWaitingPlan({ ...base, mode: "prompt" }).plan, undefined, "not under a prompt");
  assert.equal(withWaitingPlan(base).plan?.epicId, DEPLOY.id);
  // Tabbing back to Waiting on you shows it.
  const away = press(withState(initialUi(), state), "escape", "tab").ui;
  assert.equal(away.section, "board");
  const fresh = { ...away, planClosed: undefined };
  let back = fresh;
  for (let i = 0; i < 6 && back.section !== "waiting"; i++) back = press(back, "tab").ui;
  assert.equal(back.plan?.epicId, DEPLOY.id);
});

test("the description is the epic's paragraphs without its statechart blocks or fenced code, and a long one is cut with a count", () => {
  assert.deepEqual(planDescription(BODY), [
    "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule.",
    "Defaults I chose: runs are capped at 30 minutes, and a robot that is busy is skipped, not queued.",
  ]);
  assert.deepEqual(planDescription("One.\n\n```\ncode here\n```\n\nTwo\nlines."), ["One.", "Two lines."]);
  assert.deepEqual(planDescription(undefined), []);

  const state = waitingState([DEPLOY]);
  const long = Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1} of the plan.`).join("\n\n");
  const read = { ...deployRead(), epic: { ok: true, id: DEPLOY.id, title: DEPLOY.title, state: "proposed", body: long } } as unknown as PlanRead;
  const text = renderPane(state, { width: 100, section: "waiting", plan: { epicId: DEPLOY.id, read, decisions: { hits: [] } } }).join("\n");
  assert.match(text, /Paragraph 6 of the plan\.\n {2}│ {3}… 12 more lines of the epic's text\n/);
  assert.doesNotMatch(text, /Paragraph 7 of the plan/);
  // No description at all is said.
  const none = { ...deployRead(), epic: { ok: true, id: DEPLOY.id, title: DEPLOY.title, state: "proposed", body: "" } } as unknown as PlanRead;
  assert.match(renderPane(state, { width: 100, section: "waiting", plan: { epicId: DEPLOY.id, read: none, decisions: { hits: [] } } }).join("\n"), /│ WHAT IT DOES\n {2}│ {3}The epic has no description\./);
});
