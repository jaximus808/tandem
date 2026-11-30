/**
 * The plan view: a proposed epic read whole, with the decisions the owner's
 * rules find in its text, its tickets in order, and one approval for all of
 * it. Fakes only: the rules file is a temp file, the gateway a recorder, and
 * nothing is approved anywhere.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Gateway } from "../src/gateway.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane } from "../src/pane/render.js";
import { loadPlan, planDecisions, ticketsOf, type PaneState, type PaneTicket, type PaneTicketRow, type PlanRead } from "../src/pane/state.js";

const visible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;

const FACTORY_SDK = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  match: { deps: ["@anthropic-ai/sdk"] },
  example: { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0",' },
};

/** The three tickets of "Billing": one names @anthropic-ai/sdk, one is plain, one has no done condition and no check. */
const TICKETS = [
  { n: 41, title: "Summarise invoices", body: "Add @anthropic-ai/sdk to apps/billing and summarise each invoice.\nDone when an invoice shows its summary.\nCheck: `pnpm --filter billing test`" },
  { n: 42, title: "Invoice list", body: "List invoices in apps/web/src/Invoices.tsx.\nDone when the list shows every invoice.\nCheck: `pnpm --filter web test`" },
  { n: 43, title: "Tidy the billing page", body: "Make the billing page look nicer." },
];

function planRow(n: number, title: string, body: string, own = false): PaneTicketRow {
  const done = /^done when[^\n]*/im.exec(body)?.[0];
  const check = /^check:\s*`([^`]+)`/im.exec(body)?.[1];
  return { id: `t-${n}`, ticketId: `TDM-${n}`, title, state: "proposed", epicId: "e-bill", hasCheck: !!check, ...(check ? { check } : {}), ...(done ? { doneWhen: done } : {}), ...(own ? { requiresApproval: true as const } : {}) };
}

function planState(rows = TICKETS.map((t) => planRow(t.n, t.title, t.body)), epicState = "proposed"): PaneState {
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: epicState === "proposed" ? 1 : 0, proposedTasks: rows.length },
    working: [],
    epics: [{ id: "e-bill", title: "Billing", state: epicState, counts: { proposed: rows.length }, drained: false }],
    tickets: {
      epics: [{ id: "e-bill", title: "Billing", state: epicState, tickets: rows, intro: "Charge for the Pro plan.", proposedBy: "agent:planner", createdAt: "2026-11-29T10:00:00Z" }],
      loose: [],
    },
    fires: [],
    rules: { file: "", active: [], retired: [], rules: [] },
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

function planRead(): PlanRead {
  const tickets: PlanRead["tickets"] = {};
  for (const t of TICKETS) {
    const check = /^check:\s*`([^`]+)`/im.exec(t.body)?.[1];
    tickets[`t-${t.n}`] = { ok: true, id: `t-${t.n}`, ticketId: `TDM-${t.n}`, title: t.title, state: "proposed", body: t.body, ...(check ? { check } : {}), progress: [], links: [] } satisfies PaneTicket;
  }
  return { epic: { ok: true, id: "e-bill", title: "Billing", state: "proposed", body: "Charge for the Pro plan.\n\nMore detail." }, tickets };
}

/** `planDecisions` over the plan's text with `rules` in a temp rules file (none: no file at all). */
async function decide(rules?: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-plan-"));
  const file = path.join(dir, "decisions.json");
  if (rules) fs.writeFileSync(file, JSON.stringify({ rules }));
  try {
    return await planDecisions({ epic: { title: "Billing", body: "Charge for the Pro plan." }, tickets: TICKETS.map((t) => ({ id: `t-${t.n}`, title: t.title, body: t.body })) }, { TANDEM_DECISIONS: file, TANDEM_VCS_REPO: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the plan puts the deny hit, its ticket and the rule's sentence above the tickets; each ticket shows its done condition and check or says it has none; every line fits", async () => {
  const decisions = await decide([FACTORY_SDK]);
  assert.deepEqual(decisions.hits.map((h) => [h.verdict, h.taskId, h.found]), [["deny", "t-41", "@anthropic-ai/sdk"]]);
  for (const width of [100, 50]) {
    const lines = renderPane(planState(), { width, section: "board", plan: { epicId: "e-bill", read: planRead(), decisions } });
    for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    const text = lines.join("\n").replace(/\n {2}│ +/g, " ");
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/DECISIONS IN THIS PLAN {2}1 deny/) > 0 && at(/DECISIONS IN THIS PLAN/) < at(/TICKETS/), `decisions before the tickets at ${width}`);
    assert.match(text, /◆ DENY {2}TDM-41 Summarise invoices/);
    assert.match(text, /your rule "Use the Factory SDK, not the Claude API\."/);
    assert.ok(at(/your rule/) < at(/TICKETS/));
    assert.match(text, /1 {2}TDM-41 {2}Summarise invoices {2}◆ DENY Done when an invoice shows its summary\. check pnpm --filter billing test/);
    assert.match(text, /2 {2}TDM-42 {2}Invoice list Done when the list shows every invoice\. check pnpm --filter web test/);
    assert.match(text, /3 {2}TDM-43 {2}Tidy the billing page no done condition no check/);
    assert.match(text, /IF YOU APPROVE/);
    assert.match(text, /with a deny hit is refused when it lands unless it is changed: TDM-41/);
  }
});

test("with no rules file the decisions block is the one-line form, and the list shows before any body is read", async () => {
  const decisions = await decide();
  assert.deepEqual(decisions, { hits: [] });
  const text = renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill", read: planRead(), decisions } }).join("\n");
  assert.match(text, /DECISIONS IN THIS PLAN\n {2}│ {3}No rule of yours is touched by this plan's text\./);
  assert.doesNotMatch(text, /◆/);
  // Nothing read yet: the rows from the board state, and the decisions say they are being read.
  const early = renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill" } }).join("\n");
  assert.match(early, /Reading the tickets/);
  assert.match(early, /TDM-41 {2}Summarise invoices/);
  assert.match(early, /check pnpm --filter billing test/, "the check command comes from the board row");
  // Agent-written text reaches the terminal without its control characters.
  const read = planRead();
  read.tickets["t-42"] = { ...(read.tickets["t-42"] as PaneTicket), title: "Invoice\x1b[2J list\x07" };
  const dirty = renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill", read, decisions } }).join("\n");
  assert.doesNotMatch(dirty, /[\x00-\x09\x0b-\x1f]/);
});

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k } : k), { ui });
const SHIFT_A: PaneKey = { name: "a", sequence: "A", shift: true };
const EPIC_TARGET = { type: "approve", target: { kind: "epic", id: "e-bill", title: "Billing", proposed: 3 } };

test("i on a proposed epic opens its plan from the Board and from Waiting on you; A then y approves the epic, A then another key does not; esc goes back to the row", () => {
  const ui = withState(initialUi(), planState());
  const board = press(ui, "tab").ui;
  assert.equal(board.boardKey, "epic:e-bill");
  const fromBoard = press(board, "i");
  assert.deepEqual(fromBoard.intent, { type: "plan", epicId: "e-bill" });
  assert.deepEqual(fromBoard.ui.plan, { epicId: "e-bill", from: "board", selected: 0 });
  assert.deepEqual(press(fromBoard.ui, SHIFT_A, "y").intent, EPIC_TARGET);
  for (const other of ["n", "escape", "return", "q"]) assert.equal(press(fromBoard.ui, SHIFT_A, other).intent, undefined, other);

  // j/k over its tickets; i opens one, esc comes back to the plan on it, esc again to the same row.
  const moved = press(fromBoard.ui, "j", "j", "j").ui;
  assert.equal(moved.plan?.selected, 2, "j stops at the last ticket");
  const open = press(moved, "i");
  assert.deepEqual([open.intent, open.ui.plan?.open], [{ type: "ticket", id: "t-43" }, "t-43"]);
  assert.equal(press(open.ui, SHIFT_A).ui.mode, "browse", "A does not approve from a ticket opened in full");
  const back = press(open.ui, "escape").ui;
  assert.deepEqual([back.plan?.open, back.plan?.selected], [undefined, 2]);
  const closed = press(back, "escape").ui;
  assert.deepEqual([closed.plan, closed.section, closed.boardKey], [undefined, "board", "epic:e-bill"]);

  // The same plan from its row under Waiting on you.
  const fromWaiting = press(ui, "i");
  assert.deepEqual([fromWaiting.intent, fromWaiting.ui.plan?.from], [{ type: "plan", epicId: "e-bill" }, "waiting"]);
  assert.deepEqual(press(fromWaiting.ui, SHIFT_A, "y").intent, EPIC_TARGET);
  assert.deepEqual([press(fromWaiting.ui, "escape").ui.plan, press(fromWaiting.ui, "escape").ui.selected], [undefined, 0]);

  // An epic that is not proposed still folds.
  const approved = press(withState(initialUi(), planState(undefined, "approved")), "tab", "i").ui;
  assert.deepEqual([approved.plan, approved.boardFolds["e-bill"]], [undefined, true]);
});

test("with a plan open under Waiting on you the answer keys do nothing: the card is not on screen", () => {
  const cards = [
    { taskId: "t-a", ids: ["q-a1", "q-a2"] },
    { taskId: "t-b", ids: ["q-b1"] },
  ];
  const ui = { ...withState(initialUi(), planState()), cards };
  assert.deepEqual(press(ui, "y").intent, { type: "answer", ids: ["q-a1", "q-a2"], answer: { verdict: "allow" } }, "without the plan, y answers");
  const planned = press(ui, "i").ui;
  for (const k of ["y", "n", "return", "1", "2", "right", "left", "l", "h"]) {
    const r = press(planned, k);
    assert.equal(r.intent, undefined, k);
    assert.deepEqual([r.ui.mode, r.ui.card, r.ui.picked], ["browse", 0, undefined], k);
  }
});

test("opening a plan reads the epic and each of its tickets once, all at once, and a failed read is one entry", async () => {
  const paths: string[] = [];
  let inFlight = 0;
  let most = 0;
  const gateway = {
    get: async (p: string) => {
      paths.push(p);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (p.endsWith("/t-43")) throw new Error("HTTP 500. Try again.");
      const id = p.split("/").pop()!;
      return id === "e-bill"
        ? { action: { id, type: "epic", state: "proposed", authoredBy: "agent:planner", payload: { title: "Billing", body: "Charge.\n\nMore." } } }
        : { action: { id, ticketId: `TDM-${id.slice(2)}`, state: "proposed", payload: { title: "T", body: "Done when x.\nCheck: `pnpm test`" } } };
    },
  } as unknown as Gateway;
  const read = await loadPlan(gateway, "e-bill", ["t-41", "t-42", "t-43"]);
  assert.deepEqual(paths.sort(), ["/api/canvas/actions/e-bill", "/api/canvas/actions/t-41", "/api/canvas/actions/t-42", "/api/canvas/actions/t-43"]);
  assert.equal(most, 4, "in parallel");
  assert.deepEqual([read.epic.ok, read.tickets["t-41"].ok, read.tickets["t-43"].ok], [true, true, false]);
  assert.equal((read.tickets["t-41"] as PaneTicket).check, "pnpm test");
});

test("the board row carries its check command; A's hint shows only where A works; the snapshot counts a plan's decisions", async () => {
  const epics = [{ id: "e", title: "E", state: "proposed", counts: {}, drained: false }];
  const listed = [{ id: "e", authoredBy: "agent:planner", createdAt: "2026-11-29T10:00:00Z", payload: { body: "First   paragraph,\nstill first.\n\nSecond." } }];
  const rows = ticketsOf([{ id: "t-1", ticketId: "TDM-1", state: "proposed", payload: { title: "X", body: "Check: `pnpm exec tsx --test test/x.test.ts`", epicId: "e" } }], epics, [], listed);
  assert.equal(rows.epics[0].tickets[0].check, "pnpm exec tsx --test test/x.test.ts");
  assert.deepEqual([rows.epics[0].intro, rows.epics[0].proposedBy], ["First paragraph, still first.", "agent:planner"], "the epic's first paragraph and proposer, from the list the board read holds");

  const state = planState();
  const waiting = renderPane(state, { width: 100 }).join("\n");
  assert.match(waiting, /A approves the selected one, after a y · i opens its plan/);
  for (const section of ["working", "recent"] as const) {
    const text = renderPane(state, { width: 100, section }).join("\n");
    assert.doesNotMatch(text, /A approves/, section);
    assert.match(text, /Tab here to approve one, or approve on the board\./, section);
  }

  const counted = { ...state, tickets: { ...state.tickets, epics: [{ ...state.tickets.epics[0], decisionHits: { deny: 2, ask: 1 } }] } };
  assert.match(renderPane(counted, { width: 100, keys: false }).join("\n"), /Billing {2}3 proposed · 3 decisions/);
});

test("after A then y the plan stays open and shows what the server now says for each ticket", () => {
  const rows = [planRow(41, "Summarise invoices", TICKETS[0].body), planRow(44, "Refunds", "Done when a refund lands.", true)];
  const after = planState(rows.map((r) => (r.requiresApproval ? r : { ...r, state: "approved" })), "approved");
  const ui = { ...withState(initialUi(), after), section: "board" as const, plan: { epicId: "e-bill", from: "board" as const, selected: 0 } };
  const lines = renderFrame(after, ui, { width: 62, height: 50, color: false, plan: { epicId: "e-bill", approved: "read" } });
  const text = lines.join("\n");
  assert.match(text, /APPROVED {2}what the server says now/);
  assert.match(text, /TDM-41 {2}approved {2}released to agents/);
  assert.match(text, /TDM-44 {2}proposed {2}still waits for its own approval/);
  const reading = renderFrame(after, ui, { width: 62, height: 50, color: false, plan: { epicId: "e-bill", approved: "reading" } }).join("\n");
  assert.match(reading, /Reading what the server now says/);
  assert.equal(lines.length, 50);
});
