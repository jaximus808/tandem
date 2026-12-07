/**
 * The plan view: a proposed epic read whole, with the decisions the owner's
 * rules find in its text, its tickets in order, and one approval for all of
 * it. Fakes only: the rules file is a temp file, the gateway a recorder, and
 * nothing is approved anywhere.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Gateway } from "../src/gateway.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withPlanBlock, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane, renderPlanView, renderTicketView } from "../src/pane/render.js";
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
    // The selected ticket is open; the others are one line each.
    const view = (selected: number) => renderPane(planState(), { width, height: 200, section: "board", plan: { epicId: "e-bill", selected, ...(selected ? { at: "tickets" as const } : {}), read: planRead(), decisions } });
    const lines = view(0);
    for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    const flatOf = (ls: string[]) => ls.join("\n").replace(/\n {2}│ +/g, " ");
    const text = flatOf(lines);
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/DECISIONS {2}1 waiting · 1 deny/) > 0 && at(/DECISIONS/) < at(/TICKETS/), `decisions before the tickets at ${width}`);
    assert.match(text, /◆ TDM-41 +waiting +DENY rule "Use the Factory SDK, not the Claude API\."/);
    assert.ok(at(/DENY rule/) < at(/TICKETS/));
    assert.match(text, /1 {2}TDM-41 {2}Summarise invoices {2}◆ DENY Done when an invoice shows its summary\. check pnpm --filter billing test/);
    assert.match(lines.find((l) => /TDM-42 {2}Invoice list/.test(l)) ?? "", /^ {2}│ {3}2 {2}TDM-42 {2}Invoice list$/, "folded to one line");
    assert.match(flatOf(view(1)), /2 {2}TDM-42 {2}Invoice list Done when the list shows every invoice\. check pnpm --filter web test/);
    assert.match(flatOf(view(2)), /3 {2}TDM-43 {2}Tidy the billing page no done condition no check/);
    assert.match(text, /IF APPROVED/);
    assert.match(text, /with a deny hit is refused when it lands unless it is changed: TDM-41/);
  }
});

test("with no rules file the decisions block is the one-line form, and the list shows before any body is read", async () => {
  const decisions = await decide();
  assert.deepEqual(decisions, { hits: [] });
  const text = renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill", read: planRead(), decisions } }).join("\n");
  assert.match(text, /DECISIONS\n {2}│ {3}No decision found in this epic\./);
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

test("i on a proposed epic opens its plan from the Board and from Waiting; A then y approves the epic, A then another key does not; esc goes back to the row", () => {
  const ui = withState(initialUi(), planState());
  const board = press(ui, "tab").ui;
  assert.equal(board.boardKey, "epic:e-bill");
  const fromBoard = press(board, "i");
  assert.deepEqual(fromBoard.intent, { type: "plan", epicId: "e-bill" });
  assert.deepEqual(fromBoard.ui.plan, { epicId: "e-bill", from: "board", selected: 0 });
  assert.deepEqual(press(fromBoard.ui, SHIFT_A, "y").intent, EPIC_TARGET);
  for (const other of ["n", "escape", "return", "q"]) assert.equal(press(fromBoard.ui, SHIFT_A, other).intent, undefined, other);

  // j walks the plan as one document: its landmarks, then its tickets; i opens one, esc comes back to the plan on it, esc again to the same row.
  assert.deepEqual([press(fromBoard.ui, "j").ui.plan?.at, press(fromBoard.ui, "j", "j").ui.plan?.at, press(fromBoard.ui, "j", "j", "j").ui.plan?.at], ["DECISIONS", "TOUCHES", "tickets"]);
  assert.equal(press(fromBoard.ui, "j", "j", "j", "k").ui.plan?.at, "TOUCHES", "k on the first ticket goes back up");
  const moved = press(fromBoard.ui, "j", "j", "j", "j", "j", "j", "j").ui;
  assert.equal(moved.plan?.selected, 2, "j stops at the last ticket");
  assert.deepEqual([press(moved, "down").ui.section, press(fromBoard.ui, "up").ui.section, press(fromBoard.ui, "up").ui.plan?.epicId], ["board", "board", "e-bill"], "up/down never leave a plan for another section");
  const open = press(moved, "i");
  assert.deepEqual([open.intent, open.ui.plan?.open], [{ type: "ticket", id: "t-43" }, "t-43"]);
  assert.equal(press(open.ui, SHIFT_A).ui.mode, "browse", "A does not approve from a ticket opened in full");
  const back = press(open.ui, "escape").ui;
  assert.deepEqual([back.plan?.open, back.plan?.selected], [undefined, 2]);
  const closed = press(back, "escape").ui;
  assert.deepEqual([closed.plan, closed.section, closed.boardKey], [undefined, "board", "epic:e-bill"]);

  // Under Waiting the plan shows by itself, with no key: nothing but this plan waits there. A approves from it.
  assert.deepEqual(ui.plan, { epicId: "e-bill", from: "waiting", selected: 0 });
  assert.deepEqual(press(ui, SHIFT_A, "y").intent, EPIC_TARGET);
  // esc gives the rows back, and neither a board read nor a key shows it by itself again; i on its row opens it.
  const rows = press(ui, "escape").ui;
  assert.deepEqual([rows.plan, rows.selected, rows.planClosed], [undefined, 0, ["e-bill"]]);
  assert.equal(withState(rows, planState()).plan, undefined);
  assert.equal(press(rows, "j").ui.plan, undefined);
  // Once it no longer waits it is forgotten: proposed again, it shows again.
  assert.equal(withState(rows, planState(undefined, "approved")).planClosed, undefined);
  const fromWaiting = press(rows, "i");
  assert.deepEqual([fromWaiting.intent, fromWaiting.ui.plan?.from], [{ type: "plan", epicId: "e-bill" }, "waiting"]);
  assert.deepEqual(press(fromWaiting.ui, SHIFT_A, "y").intent, EPIC_TARGET);
  assert.deepEqual([press(fromWaiting.ui, "escape").ui.plan, press(fromWaiting.ui, "escape").ui.selected], [undefined, 0]);

  // An epic that is not proposed still folds with i; p opens its plan.
  const approved = press(withState(initialUi(), planState(undefined, "approved")), "tab", "i").ui;
  assert.deepEqual([approved.plan, approved.boardFolds["e-bill"]], [undefined, true]);
  // X in the plan of a proposed epic still asks for the reason to reject it.
  assert.equal(press(fromBoard.ui, { name: "x", sequence: "X", shift: true }).ui.prompt?.purpose.kind, "reason");
});

test("with a plan open under Waiting the answer keys do nothing: the card is not on screen", () => {
  const cards = [
    { taskId: "t-a", ids: ["q-a1", "q-a2"] },
    { taskId: "t-b", ids: ["q-b1"] },
  ];
  // With cards to answer the plan does not show by itself (the state here has none, so the plan it opened is dropped).
  const ui = { ...withState(initialUi(), planState()), plan: undefined, cards };
  assert.deepEqual(press(ui, "y", "y").intent, { type: "answer", ids: ["q-a1", "q-a2"], answer: { verdict: "allow", once: true } }, "without the plan, y answers");
  assert.equal(press(ui, "j").ui.plan, undefined, "a card to answer comes first: no plan by itself");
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
  assert.match(waiting, /A approves the selected one, after a y · i opens it in full/);
  for (const section of ["working", "recent"] as const) {
    const text = renderPane(state, { width: 100, section }).join("\n");
    assert.doesNotMatch(text, /A approves/, section);
    assert.match(text, /tab: approve one, or approve on the board/, section);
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
  assert.match(text, /APPROVED {2}as the server has it now/);
  assert.match(text, /TDM-41 {2}ready +released to agents/);
  assert.match(text, /TDM-44 {2}proposed {2}still waits for its own approval/);
  const reading = renderFrame(after, ui, { width: 62, height: 50, color: false, plan: { epicId: "e-bill", approved: "reading" } }).join("\n");
  assert.match(reading, /Reading the board again/);
  assert.equal(lines.length, 50);
});

// ── statecharts in the plan ──

/** "Share a note": the epic carries a chart of the whole flow; TDM-51 a clean chart, TDM-52 one with an unreadable line and an unreachable state, TDM-53 none. */
const SHARE_EPIC = "Let a user share a note by email.\n\nStatechart: share a note by email\n  idle -> sending : share [has a recipient]\n  sending -> sent [final] : delivered\n  sending -> failed : bounced\n  failed -> sending : retry\n  failed -> idle : give up";
const SHARE = [
  { n: 51, title: "Share button", body: "Add a Share button to apps/web/src/NoteMenu.tsx.\n\nStatechart: the send form\n  closed -> open : click Share\n  open -> closed : cancel\n  open -> sent [final] : send\n\nDone when the form sends the note.\nCheck: `pnpm --filter web test`" },
  { n: 52, title: "Retry a bounced send", body: "Retry in apps/api/internal/share/retry.go.\n\nStatechart: retry\n  failed -> sending : retry\n  sending -> sent [final] : delivered\n  sending then failed when bounced\n  archived -> failed : restore\n\nDone when a bounced note is retried once.\nCheck: `go test ./internal/share`" },
  { n: 53, title: "Delivery log", body: "Log every send in apps/api/internal/share/log.go.\nDone when each send writes a line.\nCheck: `go test ./internal/share`" },
];

/** The lines inside the box on one line, spaces collapsed: what a wrapped sentence says. */
const flat = (lines: string[]) => lines.map((l) => l.replace(/^ {2}[┌│└] ?/, "").trim()).join(" ").replace(/ +/g, " ");

/** The board state as `ticketsOf` builds it from the list the board read holds (so the rows count their charts), and the plan's read. */
function shareState(): { state: PaneState; read: PlanRead } {
  const epics = [{ id: "e-share", title: "Share a note", state: "proposed", counts: { proposed: 3 }, drained: false }];
  const tasks = SHARE.map((t) => ({ id: `t-${t.n}`, ticketId: `TDM-${t.n}`, ticket: t.n, state: "proposed", payload: { title: t.title, body: t.body, epicId: "e-share" } }));
  const tickets = ticketsOf(tasks, epics, [], [{ id: "e-share", payload: { title: "Share a note", body: SHARE_EPIC } }]);
  const state: PaneState = { ...planState(), canvas: { name: "Notes", code: "NOTESCOD", url: "" }, epics, tickets };
  const read: PlanRead = { epic: { ok: true, id: "e-share", title: "Share a note", state: "proposed", body: SHARE_EPIC }, tickets: {} };
  for (const t of SHARE) {
    const check = /^check:\s*`([^`]+)`/im.exec(t.body)?.[1];
    read.tickets[`t-${t.n}`] = { ok: true, id: `t-${t.n}`, ticketId: `TDM-${t.n}`, title: t.title, state: "proposed", body: t.body, ...(check ? { check } : {}), progress: [], links: [] };
  }
  return { state, read };
}

test("a plan draws the epic's chart above the decisions and each ticket's chart under its check, with its problems; the head marks a chart error; every line fits", () => {
  const { state, read } = shareState();
  assert.deepEqual([state.tickets!.epics[0].charts, ...state.tickets!.epics[0].tickets.map((t) => t.charts)], [1, 1, 1, undefined], "the board rows count the charts");
  for (const width of [100, 50]) {
    const lines = renderPane(state, { width, section: "board", plan: { epicId: "e-share", read, decisions: { hits: [] } } });
    // TDM-52 open: its chart and its problems are its entry's.
    const lines52 = renderPane(state, { width, section: "board", plan: { epicId: "e-share", selected: 1, read, decisions: { hits: [] } } });
    for (const l of [...lines, ...lines52]) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    const at52 = (re: RegExp) => lines52.findIndex((l) => re.test(l));
    assert.match(lines.join("\n"), /3 tickets · 2 carry a chart · 2 chart problems/);
    // HOW IT WILL BEHAVE, after the intro: the machine TDM-51 changes, drawn with its number; then the epic's chart, drawn; both before the decisions.
    // (The NOW block at the top names the same machine in short: the drawing is the one under HOW IT WILL BEHAVE.)
    assert.ok(at(/Let a user share/) < at(/HOW IT WILL BEHAVE {2}1 machine it changes/) && lines.findIndex((l, n) => n > at(/HOW IT WILL BEHAVE/) && /app \/ the send form {2}\d+\/\d+ built/.test(l)) > 0);
    assert.ok(at(/app \/ the send form/) < at(/click Share/) && at(/click Share/) < at(/\(1\) TDM-51 {2}creates/));
    assert.match(lines.slice(at(/app \/ the send form/), at(/\(1\) TDM-51 {2}creates/)).join("\n"), /┆ closed ├/, "what TDM-51 adds is drawn dashed");
    assert.match(flat(lines), /\(2\) TDM-52's chart has an error, so it is not drawn here/);
    const epicName = /^ {2}│ {3}share a note by email$/;
    assert.ok(at(/\(1\) TDM-51 {2}creates/) < at(/the epic's statechart/) && at(/the epic's statechart/) < at(epicName));
    assert.ok(at(epicName) < at(/give up/) && at(/give up/) < at(/DECISIONS/));
    // TDM-51's chart, its states and transitions, under its check and before TDM-52.
    const t51 = at(/\d {2}TDM-51/);
    assert.ok(t51 < at(/check pnpm --filter web/) && at(/check pnpm --filter web/) < at(/Statechart: the send form/) && at(/send +→ sent/) < at(/\d {2}TDM-52/));
    const t52 = at(/\d {2}TDM-52/);
    for (const re of [/closed {2}\(start\)/, /click Share +→ open/, /cancel +→ closed/, /sent {2}\(final\)/]) {
      const i = lines.findIndex((l, n) => n > t51 && re.test(l));
      assert.ok(i > t51 && i < t52, `${re} at ${width}`);
    }
    // TDM-52's problems with its drawing, and the mark on its head, folded or open.
    assert.match(lines[at(/\d {2}TDM-52/)], /Retry a bounced send {2}chart error/);
    assert.match(lines52[at52(/\d {2}TDM-52/)], /Retry a bounced send {2}chart error/);
    assert.ok(at52(/archived {2}\(unreachable\)/) > at52(/\d {2}TDM-52/));
    assert.match(flat(lines52), /2 problems line 6 error cannot read "sending then failed when bounced", no arrow .* line 7 warning nothing leads to "archived" from the start state "failed"/);
    assert.doesNotMatch(lines[at(/\d {2}TDM-51/)], /chart error/);
  }
  // The same chart's problem in TDM-52 opened in full: the drawing in its own block.
  const full = flat(renderTicketView(state.tickets!.epics[0].tickets[1], read.tickets["t-52"], { width: 62 }));
  assert.match(full, /STATECHART chart error Statechart: retry failed \(start\)/);
  assert.match(full, /archived \(unreachable\) restore → failed 2 problems line 6 error cannot read/);
  assert.match(full, /nothing leads to "archived" from the start state "failed"/);
  // A chart's names are agent text: no control character reaches the terminal.
  const dirty = { ...read, tickets: { ...read.tickets, "t-51": { ...(read.tickets["t-51"] as PaneTicket), body: "Statechart: the\x1b[2J form\x07\n  closed -> open\x1b]0;x\x07 : click" } } };
  assert.doesNotMatch(renderPane(state, { width: 62, section: "board", plan: { epicId: "e-share", read: dirty, decisions: { hits: [] } } }).join("\n"), /[\x00-\x09\x0b-\x1f]/);
});

test("before the bodies arrive a charted ticket says one dim line and the header counts from the board rows; a plan with no chart has no chart line", () => {
  const { state } = shareState();
  const early = renderPane(state, { width: 62, section: "board", plan: { epicId: "e-share" } }).join("\n");
  assert.match(early, /3 tickets · 2 carry a chart\n/);
  // The tickets' machines draw from the bodies the board read holds; the epic's chart waits for its read.
  assert.match(early, /HOW IT WILL BEHAVE {2}1 machine it changes/);
  assert.match(early, /\n {2}│ {3}the epic's statechart, reading it…/);
  assert.equal(early.match(/a statechart, reading it…/g)?.length, 1, "the open ticket's; the folded one is one line");
  assert.doesNotMatch(early, /Statechart:|problem/);
  const plain = renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill", read: planRead(), decisions: { hits: [] } } }).join("\n");
  // A plan with no chart says so once, in one line at the top (the NOW block, TDM-71): before the description, the decisions and the tickets.
  assert.match(plain, /│ 3 tickets\n {2}│ 1 names no surface · 1 no done condition\n {2}│\n {2}│ No state machine in this epic\.\n {2}│ TDM-41 {2}proposed\n/);
  assert.equal(plain.match(/state machine/gi)?.length, 1);
  assert.doesNotMatch(plain, /HOW IT WILL BEHAVE/);
});

test("taller entries still scroll ticket by ticket: the first ticket shows the plan's top, a later one its whole entry, and the hints count the lines left out", () => {
  const { state, read } = shareState();
  const view = (selected: number) => ({ epicId: "e-share", selected, read, decisions: { hits: [] } });
  const ui = { ...withState(initialUi(), state), section: "board" as const, plan: { epicId: "e-share", from: "board" as const, selected: 0 } };
  for (const selected of [0, 1, 2]) {
    const all = renderPlanView(state, view(selected), { width: 62 }).body;
    const lines = renderFrame(state, { ...ui, plan: { ...ui.plan, selected } }, { width: 62, height: 44, color: false, plan: view(selected) });
    const box = lines.filter((l) => /^ {2}[┌│└]/.test(l)).map((l) => l.replace(/^ {2}[┌│└] ?/, ""));
    const up = Number(/↑ (\d+) more line/.exec(box[0])?.[1] ?? 0);
    const downAt = box.findIndex((l) => /↓ \d+ more line/.test(l));
    const down = downAt < 0 ? 0 : Number(/↓ (\d+)/.exec(box[downAt])![1]);
    const shown = box.slice(up ? 1 : 0, downAt < 0 ? box.findIndex((l) => /^IF APPROVED/.test(l)) - 1 : downAt);
    assert.equal(up + shown.length + down, all.length, `the hints count every line left out, ticket ${selected + 1}`);
    if (selected === 0) assert.match(box[0], /^EPIC {2}Share a note/);
    const text = box.map((l) => l.trim()).join(" ");
    if (selected === 1) assert.ok(/› 2 {2}TDM-52/.test(text) && /start state "failed"/.test(text), "the whole entry of TDM-52");
    if (selected === 2) assert.match(text, /› 3 {2}TDM-53 .*check go test/);
  }
});

test("a Check: that does not start its line is no check, and the plan and the ticket in full say why", () => {
  const body = "Make the billing page look nicer. Done when it looks nicer. Check: `pnpm --filter web test`";
  const read = planRead();
  read.tickets["t-43"] = { ...(read.tickets["t-43"] as PaneTicket), body };
  const textAt = (selected: number) => renderPane(planState(), { width: 62, section: "board", plan: { epicId: "e-bill", selected, read, decisions: { hits: [] } } }).join("\n").replace(/\n {2}│ +/g, " ");
  assert.match(textAt(2), /3 {2}TDM-43 {2}Tidy the billing page no done condition no check: a Check: must start its own line, so the gate will not run this one/);
  assert.match(textAt(1), /2 {2}TDM-42 {2}Invoice list Done when the list shows every invoice\. check pnpm --filter web test/, "a check on its own line is unchanged");
  const full = renderTicketView(undefined, read.tickets["t-43"], { width: 62, color: false }).join("\n").replace(/\n {2}[│└] +/g, " ");
  assert.match(full, /CHECK no check: a Check: must start its own line, so the gate will not run this one/);
});

// ── the ticket-quality contract in the plan ──

test("the plan names what each ticket touches and its quality warnings, counts them in its heading, and a clean plan shows none; every line fits", () => {
  const big = {
    n: 44,
    title: "Invoices and refunds",
    body: "Add invoices to apps/billing/src/invoices.ts and refunds to apps/web/src/Refunds.tsx, plus apps/api/src/refund.go.\nDone when a refund shows on its invoice.\nCheck: `pnpm --filter billing test`",
  };
  const rows = [...TICKETS, big].map((t) => planRow(t.n, t.title, t.body));
  const read = planRead();
  read.tickets["t-44"] = { ok: true, id: "t-44", ticketId: "TDM-44", title: big.title, state: "proposed", body: big.body, check: "pnpm --filter billing test", progress: [], links: [] };
  for (const width of [80, 140]) {
    const at = (selected: number) => {
      const lines = renderPane(planState(rows), { width, height: 200, section: "board", plan: { epicId: "e-bill", selected, read, decisions: { hits: [] } } });
      for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
      return lines.join("\n").replace(/\n {2}│ +/g, " ");
    };
    const text = at(0);
    // The heading: how many tickets carry each warning; what the plan touches is its own block.
    assert.match(text, /4 tickets 1 names no surface · 1 no done condition · 1 bigger than one sitting/);
    assert.match(text, /TOUCHES {2}3 packages/);
    // Each ticket open: what it touches (2, then +N), its warnings; the check command is not counted as a surface.
    assert.match(text, /TDM-41 {2}Summarise invoices Done when an invoice shows its summary\. check pnpm --filter billing test touches apps\/billing\n/);
    assert.match(at(2), /TDM-43 {2}Tidy the billing page no done condition no check names no surface\n/, "no done condition is said once, by the done line");
    assert.match(at(3), /TDM-44 {2}Invoices and refunds Done when .* touches apps\/billing\/src\/invoices\.ts,? apps\/web\/src\/Refunds\.tsx \+1 bigger than one sitting/);
    // Warnings never stand in the way of A.
    assert.match(text, /A approves the epic, after a y/);
  }
  // A clean plan: no warning, and one line that says so.
  const clean = TICKETS.slice(0, 2);
  const cleanRead = planRead();
  delete cleanRead.tickets["t-43"];
  const text = renderPane(planState(clean.map((t) => planRow(t.n, t.title, t.body))), { width: 80, section: "board", plan: { epicId: "e-bill", read: cleanRead, decisions: { hits: [] } } }).join("\n");
  assert.match(text, /Every ticket names a surface and states a done condition\./);
  assert.doesNotMatch(text, /names no surface|bigger than one sitting|no done condition/);
  // Before the bodies are read the plan says nothing about them.
  assert.doesNotMatch(renderPane(planState(), { width: 80, section: "board", plan: { epicId: "e-bill" } }).join("\n"), /touches|names no surface|Every ticket names/);
});

// ── the plan as a document: decisions, what it touches, progress, tickets ──

test("p opens the plan of an approved epic and of a finished one; decisions, touches and progress come before the tickets", () => {
  for (const [epicState, ticketState] of [["approved", "approved"], ["done", "done"]] as const) {
    const rows = TICKETS.map((t) => ({ ...planRow(t.n, t.title, t.body), state: ticketState }));
    const state = planState(rows, epicState);
    const onBoard = press(withState(initialUi(), state), "tab").ui;
    // Open as the Board shows it (a finished epic folded), from its heading or from one of its tickets.
    const opened = press(onBoard, "p");
    assert.deepEqual([opened.intent, opened.ui.plan?.epicId], [{ type: "plan", epicId: "e-bill" }, "e-bill"], epicState);
    const read = planRead();
    for (const id of Object.keys(read.tickets)) read.tickets[id] = { ...(read.tickets[id] as PaneTicket), state: ticketState };
    for (const [width, height] of [[80, 60], [140, 60]]) {
      const lines = renderFrame(state, opened.ui, { width, height, color: false, frames: true, plan: { epicId: "e-bill", read, decisions: { hits: [] } } });
      for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
      const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
      // An approved epic with nothing executing reads `ready`; the server's other words are shown as they are.
      assert.ok(at(new RegExp(`EPIC {2}Billing · ${epicState === "approved" ? "ready" : epicState}`)) >= 0, `${epicState} ${width}`);
      assert.ok(at(/DECISIONS/) < at(/TOUCHES/) || (width >= 140 && at(/DECISIONS/) === at(/TOUCHES/)), `${width}`);
      assert.ok(at(/TOUCHES/) < at(/PROGRESS/) && at(/PROGRESS/) < at(/TICKETS/), `${epicState} ${width}`);
      assert.match(lines.join("\n"), new RegExp(`PROGRESS {2}\\S+ ${epicState === "done" ? "3/3" : "0/3"}`));
    }
  }
});

test("DECISIONS lists a held-back ticket and what tripped, or says none was found; a file two tickets name is marked in TOUCHES", () => {
  const rows = [
    planRow(41, TICKETS[0].title, TICKETS[0].body),
    { ...planRow(45, "Store invoices", "Add Supabase for the invoices table in apps/api/src/invoices.ts.\nDone when an invoice survives a restart."), requiresApproval: true as const },
    planRow(46, "Invoice PDF", "Render the PDF in apps/api/src/invoices.ts.\nDone when it downloads."),
  ];
  const read = planRead();
  read.tickets["t-45"] = { ok: true, id: "t-45", ticketId: "TDM-45", title: "Store invoices", state: "proposed", body: "Add Supabase for the invoices table in apps/api/src/invoices.ts.\nDone when an invoice survives a restart.", progress: [], links: [] };
  read.tickets["t-46"] = { ok: true, id: "t-46", ticketId: "TDM-46", title: "Invoice PDF", state: "proposed", body: "Render the PDF in apps/api/src/invoices.ts.\nDone when it downloads.", progress: [], links: [] };
  const hits = [{ verdict: "ask" as const, source: "detector" as const, kind: "datastore", found: "supabase", reason: "New datastore or service supabase.", text: "Add Supabase for the invoices table in apps/api/src/invoices.ts.", taskId: "t-45" }];
  for (const width of [80, 140]) {
    const flatText = (h: typeof hits, selected = 1) =>
      renderPane(planState(rows), { width, height: 200, section: "board", plan: { epicId: "e-bill", selected, at: "tickets", read, decisions: { hits: h } } })
        .map((l) => (assert.ok(visible(l) <= width, `over ${width}: ${l}`), l))
        .join("\n");
    const text = flatText(hits);
    assert.match(text.replace(/\n {2}│ +/g, " "), /◆ TDM-45 +waiting +ASK names a new datastore or service:/);
    // TOUCHES: the file both tickets name, marked as a collision, and under its package.
    assert.match(text, /TOUCHES {2}2 packages · 1 file · 1 collision/);
    assert.match(text, /◆ apps\/api\/src\/invoices\.ts +TDM-45, TDM-46/);
    const lines = text.split("\n");
    const pkg = lines.findIndex((l) => / {3}apps\/api {2}1 file · 2 tickets/.test(l));
    assert.doesNotMatch(text, /› apps/, `a package is a group head, not a row the cursor goes to, at ${width}`);
    assert.ok(pkg > 0 && /◆ src\/invoices\.ts +TDM-45, TDM-46/.test(lines[pkg + 1]), `the file under its package, marked, at ${width}`);
    // The held-back ticket stays listed even when nothing in the text says why now.
    assert.match(flatText([]).replace(/\n {2}│ +/g, " "), /◆ TDM-45 +waiting +asked for its own approval/);
  }
  // A plan where nothing tripped and nothing waits on its own approval.
  const plain = renderPane(planState(), { width: 80, section: "board", plan: { epicId: "e-bill", read: planRead(), decisions: { hits: [] } } }).join("\n");
  assert.match(plain, /DECISIONS\n {2}│ {3}No decision found in this epic\./);
});

test("FLOW draws the After: order as waves: a ticket waiting on two others is in the second wave, a blocked one is marked, under 88 columns the waves stack, with no order it is one line; j stops at FLOW only when there is an order", () => {
  // TDM-43 waits on TDM-41 and TDM-42; TDM-44 waits on TDM-40, which failed.
  const rows: PaneTicketRow[] = [
    { ...planRow(41, "Invoice table", "x"), state: "done" },
    { ...planRow(42, "Invoice API", "x"), state: "approved" },
    { ...planRow(43, "Invoice page", "x"), state: "approved", after: ["TDM-41", "TDM-42"] },
    { ...planRow(40, "Retry spike", "x"), state: "failed" },
    { ...planRow(44, "Dunning", "x"), state: "approved", after: ["TDM-40"] },
  ];
  const flowOf = (width: number, r = rows) => {
    const lines = renderPane(planState(r), { width, height: 300, section: "board", plan: { epicId: "e-bill", at: "FLOW" } });
    for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    // j's landmark is marked in the box's edge by a heavy bar, not an arrow.
    assert.ok(lines.some((l) => l.startsWith("  ┃ FLOW")), `FLOW marked at ${width}`);
    const plain = lines.map((l) => l.replace(/^ {2}[│┃┌└] ?/, ""));
    return plain.slice(plain.findIndex((l) => /^FLOW/.test(l)), plain.findIndex((l) => /^PROGRESS/.test(l)));
  };

  // Wide: waves are columns; each box sits under its wave's heading.
  const wide = flowOf(140);
  assert.match(wide[0], /^FLOW {2}2 waves · up to 3 at once · 1 blocked/);
  const head = wide.find((l) => /wave 1 +wave 2/.test(l)) ?? "";
  const col = (re: RegExp) => wide.map((l) => l.search(re)).find((x) => x >= 0) ?? -1;
  const w2 = head.indexOf("wave 2");
  assert.ok(head.indexOf("wave 1") >= 0 && w2 > 0, "two wave headings");
  for (const ref of ["TDM-41", "TDM-42", "TDM-40"]) assert.ok(col(new RegExp(ref)) < w2, `${ref} in wave 1`);
  for (const ref of ["TDM-43", "TDM-44"]) assert.equal(col(new RegExp(`╭ ${ref}`)), w2, `${ref} in wave 2`);
  assert.match(wide.join("\n"), /● blocked/);
  assert.match(wide.join("\n"), /├─+┬─+┤|├─+┤/, "a line joins a box to the one that waits on it");

  // Narrow: the waves stack, each ticket that waits says on what.
  const narrow = flowOf(80).join("\n");
  assert.match(narrow, /wave 1 {2}3 at once\n +TDM-41 +● done +Invoice table\n +TDM-42 .*\n +TDM-40 +● failed/);
  assert.match(narrow, /wave 2 {2}2 at once\n +TDM-43 +● waiting +Invoice page\n +waits on TDM-41, TDM-42\n +TDM-44 +● blocked +Dunning\n +waits on TDM-40 \(failed\)/);
  assert.doesNotMatch(narrow, /[╭╮╰╯]/, "no boxes in the stacked form");

  // No After: line anywhere: one line, no diagram.
  for (const width of [80, 140]) {
    const none = flowOf(width, rows.map(({ after: _a, ...r }) => r));
    assert.equal(none.filter((l) => l.trim()).length, 1);
    assert.match(none[0], /^FLOW {2}No order declared \(no After: lines\): all 5 can run at once\.$/);
  }

  // j walks DECISIONS, TOUCHES, FLOW, then the tickets.
  const ui = press(withState(initialUi(), planState(rows)), "tab", "p").ui;
  assert.deepEqual([1, 2, 3, 4].map((n) => press(ui, ...Array(n).fill("j")).ui.plan?.at), ["DECISIONS", "TOUCHES", "FLOW", "tickets"]);
});

// ── the plan on a wide screen ──

/** The row and column where the section whose heading starts `title` begins: its box's top corner, or its rule. */
function sectionAt(lines: string[], title: string) {
  for (const [row, l] of lines.entries()) {
    // A section's number key (TDM-63) shows before its name while the number keys jump to sections; not while a plan is open.
    const col = l.search(new RegExp(`[╭─]─ (▸ )?(\\d )?${title}`));
    if (col >= 0) return { row, col };
  }
  return undefined;
}

/** "Billing" with an order: TDM-43 waits on TDM-41 and TDM-42, TDM-44 on TDM-40 (failed), TDM-45 on TDM-43. */
function orderedRows(): PaneTicketRow[] {
  return [
    { ...planRow(41, "Invoice table", "x"), state: "done" },
    { ...planRow(42, "Invoice API", "x"), state: "approved" },
    { ...planRow(43, "Invoice page", "x"), state: "approved", after: ["TDM-41", "TDM-42"] },
    { ...planRow(40, "Retry spike", "x"), state: "failed" },
    { ...planRow(44, "Dunning", "x"), state: "approved", after: ["TDM-40"] },
    { ...planRow(45, "Receipts", "x"), state: "approved", after: ["TDM-43"] },
  ];
}

test("an open plan takes the whole width from 120 columns: FLOW is the diagram, the Fleet is a line of the strip under it; closing it brings the two columns back; a ticket in full from the Board keeps its column", () => {
  const state = planState(orderedRows(), "approved");
  const plan = { epicId: "e-bill", decisions: { hits: [] } };
  const frame = (ui: PaneUi, width = 140, height = 40) => {
    const lines = renderFrame(state, ui, { width, height, color: false, frames: true, plan }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    return lines;
  };
  const onBoard = press(withState(initialUi(), state), "tab").ui;
  const opened = press(onBoard, "p").ui;
  for (const [width, height] of [[120, 40], [140, 40]]) {
    const lines = frame(opened, width, height);
    const text = lines.join("\n");
    assert.match(text, /╭ TDM-43 ─/, `a ticket's box at ${width}`);
    assert.match(text, /├─+┬─+┤|├─+┤/, `a connector at ${width}`);
    assert.doesNotMatch(text, /wave 1 {2}\d+ at once/, `not the stacked list at ${width}`);
    // The Fleet gives way to one line of the strip (TDM-73), under the plan; no heading line of its own.
    assert.equal(sectionAt(lines, "Fleet"), undefined, `no Fleet heading at ${width}`);
    const fleet = lines.findIndex((l) => /^ {2}Fleet {2,}\d+ working/.test(l));
    assert.ok(fleet > sectionAt(lines, "Board")!.row, `the Fleet under the plan at ${width}\n${text}`);
    assert.match(lines[sectionAt(lines, "Board")!.row], /^╭─ Board.*╮$/, `the plan the whole width at ${width}`);
  }
  // Esc closes the plan: the Board in its column again, the Fleet beside it.
  const closed = frame(press(opened, "escape").ui);
  assert.deepEqual([sectionAt(closed, "Board")?.col, sectionAt(closed, "Fleet")?.col], [0, 70]);
  // A ticket in full from the Board reads in its column; the Fleet stays beside it.
  const ticket = press(onBoard, "j", "i").ui;
  assert.ok(ticket.boardOpen, "a ticket is open");
  const full = frame(ticket);
  assert.deepEqual([sectionAt(full, "Board")?.col, sectionAt(full, "Fleet")?.col], [0, 70]);
});

test("j on a FLOW taller than the view scrolls through it before it moves to the tickets, k scrolls back; the pinned IF APPROVED block is only on a proposed epic", () => {
  const state = planState(orderedRows(), "approved");
  const plan = { epicId: "e-bill", decisions: { hits: [] } };
  /** Draw, then keep what the screen drew of the block on the plan, as the live pane does. */
  const draw = (ui: PaneUi) => {
    const layout: { planBlock?: { more: number; step: number } } = {};
    const lines = renderFrame(state, ui, { width: 80, height: 18, color: false, frames: true, plan, layout }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    return { lines, ui: withPlanBlock(ui, layout.planBlock) };
  };
  let ui = draw(press(withState(initialUi(), state), "tab", "p").ui).ui;
  // At 18 rows the plan's top is taller than the view: j scrolls it first (TDM-87), then DECISIONS, TOUCHES, FLOW.
  for (let n = 0; ui.plan?.at !== "FLOW" && n < 60; n++) ui = draw(press(ui, "j").ui).ui;
  assert.equal(ui.plan?.at, "FLOW");
  assert.ok((ui.plan?.block?.more ?? 0) > 0, "FLOW goes on below the view");
  const seen = new Set<string>();
  const shown = (lines: string[]) => lines.forEach((l) => /TDM-4\d/.test(l) && seen.add(/TDM-4\d/.exec(l)![0]));
  shown(draw(ui).lines);
  let presses = 0;
  while (ui.plan?.at === "FLOW" && presses < 20) {
    const d = draw(press(ui, "j").ui);
    if (d.ui.plan?.at === "FLOW") shown(d.lines);
    ui = d.ui;
    presses++;
  }
  assert.ok(presses > 1, "j scrolled within FLOW first");
  assert.equal(ui.plan?.at, "tickets", "then moved on to the tickets");
  for (const ref of ["TDM-40", "TDM-41", "TDM-42", "TDM-43", "TDM-44", "TDM-45"]) assert.ok(seen.has(ref), `${ref} was on screen in FLOW`);
  // k: back to FLOW at its top, then to TOUCHES; scrolled into FLOW, k first scrolls back.
  const back = draw(press(ui, "k").ui).ui;
  assert.deepEqual([back.plan?.at, back.plan?.into ?? 0], ["FLOW", 0]);
  const into = draw(press(back, "j").ui).ui;
  assert.ok((into.plan?.into ?? 0) > 0);
  assert.deepEqual([press(into, "k").ui.plan?.at, press(into, "k").ui.plan?.into], ["FLOW", 0]);
  assert.equal(press(back, "k").ui.plan?.at, "TOUCHES");

  // IF APPROVED: pinned on a proposed epic, absent on an approved one (no "nothing to approve" line either).
  const approvedText = renderPane(state, { width: 80, height: 40, section: "board", plan: { epicId: "e-bill" } }).join("\n");
  assert.doesNotMatch(approvedText, /IF APPROVED|nothing to approve/);
  const proposedText = renderPane(planState(), { width: 80, height: 40, section: "board", plan: { epicId: "e-bill" } }).join("\n");
  assert.match(proposedText, /IF APPROVED/);
});

// ── the cursor line stays on screen (TDM-62) ──

/**
 * j from the plan's top to its end and k back, drawn as the live pane draws
 * after each key (the block j is in kept on the plan). After every press the
 * line carrying the cursor is drawn: at the top the plan's head, at a landmark
 * the bar in the box's edge, on the tickets the selected one's `›`. Only one of
 * them is on screen, and a ticket is marked only with the view on the tickets.
 */
function cursorWalk(state: PaneState, epicId: string, plan: { epicId: string; read?: PlanRead; decisions: { hits: [] } }, width: number, height: number) {
  const last = state.tickets!.epics.find((e) => e.id === epicId)!.tickets.length - 1;
  const draw = (ui: PaneUi) => {
    const layout: { planBlock?: { more: number; step: number } } = {};
    const lines = renderFrame(state, ui, { width, height, color: false, frames: true, plan, layout }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    return { lines, ui: withPlanBlock(ui, layout.planBlock) };
  };
  const check = (ui: PaneUi, lines: string[], how: string) => {
    const p = ui.plan!;
    const name = `${width}x${height}, ${how}, at ${p.at ?? "the top"}, ticket ${p.selected + 1}, ${p.into ?? 0} lines in\n${lines.join("\n")}`;
    assert.equal(lines.length, height, name);
    const arrows = lines.filter((l) => l.includes("›"));
    const bars = lines.filter((l) => l.includes("┃"));
    if (!p.at) {
      assert.ok(lines.some((l) => /┌ EPIC {2}/.test(l)), `the plan's head is drawn: ${name}`);
      assert.deepEqual([arrows.length, bars.length], [0, 0], `nothing else marked: ${name}`);
    } else if (p.at === "tickets") {
      assert.equal(arrows.length, 1, `one cursor: ${name}`);
      assert.match(arrows[0], new RegExp(`› +${p.selected + 1} {2}TDM-`), `on the selected ticket: ${name}`);
      assert.equal(bars.length, 0, name);
    } else {
      assert.equal(bars.length, 1, `the landmark's bar is drawn: ${name}`);
      assert.equal(arrows.length, 0, name);
    }
  };
  let { ui, lines } = draw({ ...withState(initialUi(), state), section: "board", plan: { epicId, from: "board", selected: 0 } });
  check(ui, lines, "opened");
  let presses = 0;
  const step = (key: string) => {
    ({ ui, lines } = draw(press(ui, key).ui));
    check(ui, lines, `after ${key}`);
    presses++;
  };
  while (!(ui.plan?.at === "tickets" && ui.plan.selected === last) && presses < 300) step("j");
  step("j");
  assert.deepEqual([ui.plan?.at, ui.plan?.selected], ["tickets", last], `j reached the last ticket at ${width}x${height}`);
  while ((ui.plan?.at || (ui.plan?.into ?? 0) > 0) && presses < 600) step("k");
  step("k");
  assert.deepEqual([ui.plan?.at, ui.plan?.selected], [undefined, 0], `k came back to the top at ${width}x${height}`);
}

test("in the largest plan, at 80x24 and 120x40, j from the top to the end and k back keep the line carrying the cursor on screen", () => {
  const { state, read } = shareState();
  for (const [width, height] of [[80, 24], [120, 40]]) cursorWalk(state, "e-share", { epicId: "e-share", read, decisions: { hits: [] } }, width, height);
});

test("in a FLOW taller than the view, j and k scroll it one line at a time and its bar stays on the block's top line drawn", () => {
  const state = planState(orderedRows(), "approved");
  for (const [width, height] of [[80, 24], [80, 16], [120, 40]]) cursorWalk(state, "e-bill", { epicId: "e-bill", decisions: { hits: [] } }, width, height);
  // One j, one line: the block's lines below the view go down by one.
  let ui = press(withState(initialUi(), state), "tab", "p").ui;
  const draw = (u: PaneUi) => {
    const layout: { planBlock?: { more: number; step: number } } = {};
    renderFrame(state, u, { width: 80, height: 16, color: false, frames: true, plan: { epicId: "e-bill", decisions: { hits: [] } }, layout });
    return withPlanBlock(u, layout.planBlock);
  };
  for (const _ of [1, 2, 3]) ui = draw(press(ui, "j").ui);
  assert.equal(ui.plan?.at, "FLOW");
  const more = ui.plan?.block?.more ?? 0;
  assert.ok(more > 1, "FLOW goes on below the view");
  const next = draw(press(ui, "j").ui);
  assert.deepEqual([next.plan?.into, next.plan?.block?.more], [1, more - 1]);
});

// ── the tickets beside the machine, at the top (TDM-71) ──

/** A machine's text in a ticket's body: `name`, its states `a -> b -> c`, the last one this ticket's own. */
const tdm71Chart = (name: string, own: string) => `Statechart: ${name}\n  idle -> loading : open\n  loading -> shown : loaded\n  loading -> failed : error\n  failed -> loading : retry\n  shown -> ${own} : ${own}`;

/**
 * "Pane", an approved epic in motion with six tickets: one done, one executing
 * under a long holder name, one waiting on it by an After: line, one failed, one
 * ready, one with no chart. Two machines: "the plan view" (TDM-71, TDM-72, the
 * one in motion) and "the side column" (TDM-74).
 */
function tdm71Rows(charts = true): PaneTicketRow[] {
  const row = (n: number, state: string, body: string, more: Partial<PaneTicketRow> = {}): PaneTicketRow => ({
    id: `t-${n}`,
    ticketId: `TDM-${n}`,
    title: `Ticket ${n} with a title long enough to wrap at eighty columns, which the top block never shows`,
    state,
    epicId: "e-bill",
    hasCheck: false,
    ...(charts && body ? { chartText: { body }, charts: 1 } : {}),
    ...more,
  });
  return [
    row(71, "done", tdm71Chart("the plan view", "pinned")),
    row(72, "executing", tdm71Chart("the plan view", "scrolled"), { holder: "tdm72-worker" }),
    row(73, "approved", "", { after: ["TDM-72"] }),
    row(74, "failed", tdm71Chart("the side column", "boxed")),
    row(75, "approved", ""),
    row(76, "approved", ""),
  ];
}

/** The live screen on that plan, opened from the Board, `width` by `height`, without colour. */
function tdm71Frame(rows: PaneTicketRow[], width: number, height: number): string[] {
  const state = planState(rows, "approved");
  const ui = { ...withState(initialUi(), state), section: "board" as const, plan: { epicId: "e-bill", from: "board" as const, selected: 0 } };
  const lines = renderFrame(state, ui, { width, height, color: false, frames: true, plan: { epicId: "e-bill", decisions: { hits: [] } } }).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
  for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
  return lines;
}

/** Each ticket's row in the top block, by ref: one line, never wrapped, its ref then its state word (and a holder for one in flight). */
const TDM71_ROWS: [string, RegExp][] = [
  ["TDM-71", /TDM-71 {2}done\b/],
  ["TDM-72", /TDM-72 {2}executing +tdm72-worker/],
  ["TDM-73", /TDM-73 {2}waits on TDM-72/],
  ["TDM-74", /TDM-74 {2}failed\b/],
  ["TDM-75", /TDM-75 {2}ready\b/],
  ["TDM-76", /TDM-76 {2}ready\b/],
];

test("at 84x50 the first 20 lines of a plan in full hold every ticket's row and the machine's states, side by side, and no ticket row wraps", () => {
  const lines = tdm71Frame(tdm71Rows(), 84, 50);
  const top = lines.slice(0, 20);
  const text = lines.join("\n");
  for (const [ref, re] of TDM71_ROWS) {
    const at = top.findIndex((l) => re.test(l));
    assert.ok(at >= 0, `${ref}'s row in the first 20 lines:\n${top.join("\n")}`);
    // Never wrapped: its next line is another ticket's row, the machine's, or the blank under the block, never the rest of this one.
    assert.doesNotMatch(top[at + 1].replace(/^[│ ┌]+/, ""), /^(?:executing|waits|tdm72|done|ready|failed)/, `${ref}'s row goes on to a second line`);
  }
  // The machine in motion, beside the tickets: its name on TDM-71's line, then one line per state with its mark.
  const head = top.findIndex((l) => /TDM-71 {2}done/.test(l));
  assert.match(top[head], /TDM-71 {2}done +app \/ the plan view/);
  for (const [i, re] of [/● idle/, /● loading/, /● shown/, /● failed/, /● pinned/, /◐ scrolled/].entries()) assert.match(top[head + 1 + i], re, `the machine's states beside the tickets:\n${top.join("\n")}`);
  assert.match(top[head + 1], /TDM-72 {2}executing .* ● idle/);
  assert.ok(top.some((l) => /1 more machine in this epic/.test(l)), "the other machine is counted, not drawn");
  assert.doesNotMatch(top.join("\n"), /boxed/, "the machine shown is the one in motion");
  // Before the plan's text.
  assert.ok(head < lines.findIndex((l) => /DESCRIPTION/.test(l)));
  assert.match(text, /EPIC {2}Billing · in motion/);
});

test("under 80 columns the machine's lines come before the ticket rows", () => {
  const lines = tdm71Frame(tdm71Rows(), 60, 50);
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  const name = at(/the plan view {2}\d+\/\d+ built/);
  assert.ok(name > 0 && name < at(/◐ scrolled/) && at(/◐ scrolled/) < at(/1 more machine in this epic/));
  assert.ok(at(/1 more machine in this epic/) < at(/TDM-71 {2}done/), `the machine first:\n${lines.join("\n")}`);
  for (const [ref, re] of TDM71_ROWS) assert.ok(at(re) > at(/1 more machine/), `${ref} under the machine`);
  // Nothing beside the rows at 60 columns.
  assert.doesNotMatch(lines[at(/TDM-71 {2}done/)], /[●◐○]/);
  assert.ok(at(/TDM-76 {2}ready/) < at(/DESCRIPTION/));
  // The edge is the screen's 80 columns, framed or flat: 80 side by side, 79 stacked.
  for (const frames of [true, false]) {
    const draw = (width: number) => {
      const state = planState(tdm71Rows(), "approved");
      const ui = { ...withState(initialUi(), state), section: "board" as const, plan: { epicId: "e-bill", from: "board" as const, selected: 0 } };
      return renderFrame(state, ui, { width, height: 50, color: false, frames, plan: { epicId: "e-bill", decisions: { hits: [] } } });
    };
    assert.match(draw(80).find((l) => /TDM-71 {2}done/.test(l)) ?? "", /TDM-71 {2}done +app \/ the plan view/, `80, frames ${frames}`);
    assert.doesNotMatch(draw(79).find((l) => /TDM-71 {2}done/.test(l)) ?? "", /the plan view/, `79, frames ${frames}`);
  }
});

test("a plan with no machine has one line saying so, and its ticket rows take the full width", () => {
  for (const width of [84, 60]) {
    const lines = tdm71Frame(tdm71Rows(false), width, 50);
    const said = lines.filter((l) => /state machine/i.test(l));
    assert.equal(said.length, 1, `one line at ${width}:\n${lines.join("\n")}`);
    assert.match(said[0], /│ No state machine in this epic\. +│$/);
    const at = lines.indexOf(said[0]);
    for (const [i, [ref, re]] of TDM71_ROWS.entries()) assert.match(lines[at + 1 + i], re, `${ref} right under it at ${width}`);
    assert.doesNotMatch(lines.join("\n"), /HOW IT WILL BEHAVE|[●◐○] idle/);
  }
});

test("the started plan's ticket list keeps one line per ticket at 84 columns", () => {
  const state = planState(tdm71Rows(), "approved");
  const { action } = renderPlanView(state, { epicId: "e-bill", started: true }, { width: 84 });
  const rows = action.slice(1);
  assert.equal(rows.length, TDM71_ROWS.length, action.join("\n"));
  for (const [i, [ref]] of TDM71_ROWS.entries()) assert.match(rows[i], new RegExp(`^ {2}${ref} `));
  assert.match(rows[2], /TDM-73 {2}waits on TDM-72 +released; starts once that ticket is done$/);
});
