/**
 * Held-back tickets of one epic are ONE decision in the pane: one card for the
 * epic, and `y` on it approves the epic (the server then releases every
 * proposed ticket under it). A held-back ticket under no epic keeps its own
 * card. In the epic's plan, `A` approves one ticket by itself.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { approveQuestion } from "../src/pane/approve.js";
import { approveTarget, initialUi, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { heldEntries, renderPane } from "../src/pane/render.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

const EPIC = "epic-deploy";
const REFS = ["TDM-29", "TDM-30", "TDM-31", "TDM-32", "TDM-33", "TDM-34"];

/** An approved epic with six tickets still proposed and held back under it, and one held-back ticket under no epic. */
function state(extra: { loose?: boolean } = { loose: true }): PaneState {
  const under = REFS.map((ref, i) => ({ id: `t-${i}`, ticketId: ref, title: `Deployment ticket ${i + 1}`, body: "Surface: cloud.", held: true as const, epicId: EPIC }));
  const rows: PaneTicketRow[] = under.map((t) => ({ id: t.id, ticketId: t.ticketId, title: t.title, state: "proposed", epicId: EPIC, requiresApproval: true as const, hasCheck: false }));
  const loose = extra.loose ? [{ id: "t-loose", ticketId: "TDM-60", title: "Card payments", body: "Take card payments.", held: true as const }] : [];
  return {
    canvas: { name: "Dreamscale", code: "HELD0002", url: "" },
    code: "HELD0002",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: under.length + loose.length, proposedTickets: [...under, ...loose] },
    working: [],
    epics: [{ id: EPIC, title: "Deployments: scheduled policy runs", state: "approved", counts: { proposed: 6 }, drained: false }],
    tickets: {
      epics: [{ id: EPIC, title: "Deployments: scheduled policy runs", state: "approved", tickets: rows, intro: "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule." }],
      loose: [],
    },
    fires: [],
    problems: [],
    readAt: "2026-12-02T17:00:00Z",
  } as unknown as PaneState;
}

test("six held-back tickets under one epic are one entry and one card; a held-back ticket under no epic keeps its own", () => {
  const s = state();
  const entries = heldEntries(s);
  assert.deepEqual(entries.map((e) => e.kind), ["epic", "ticket"]);
  assert.equal(entries[0].kind === "epic" && entries[0].group.tickets.length, 6);

  const text = renderPane(s, { width: 100, now: Date.parse(s.readAt) }).join("\n");
  assert.match(text, /Waiting on you +1 plan with 6 held back · 1 held back/);
  assert.match(text, /PLAN DECISION 1 of 2 +Deployments: scheduled policy runs/);
  assert.match(text, /6 tickets held back before any work · the epic is approved/);
  assert.match(text, /WHAT IT DOES\n.*A customer sets up a deployment in the console/);
  for (const ref of REFS) assert.match(text, new RegExp(`${ref} +Deployment ticket`), `${ref} has its line`);
  assert.equal((text.match(/its proposer asked/g) ?? []).length, 6, "each ticket says why it waits");
  assert.match(text, /y {2}APPROVE THE PLAN/);
  assert.doesNotMatch(text, /REJECT/, "rejecting is per ticket, in the plan");

  // The second card is the loose ticket's own.
  const ui = press(withState(initialUi(), s), "right").ui;
  const second = renderPane(s, { width: 100, now: Date.parse(s.readAt), card: ui.card }).join("\n");
  assert.match(second, /PLAN DECISION 2 of 2 +TDM-60 Card payments/);
});

test("two held-back tickets are needed for a group: one under an epic keeps its own card", () => {
  const s = state({ loose: false });
  s.waitingOnYou.proposedTickets = s.waitingOnYou.proposedTickets!.slice(0, 1);
  assert.deepEqual(heldEntries(s).map((e) => e.kind), ["ticket"]);
});

test("y on the epic's card asks, naming the tickets it releases, and a second y approves the EPIC", () => {
  const s = state();
  const ui = withState(initialUi(), s);
  const asked = press(ui, "y");
  assert.equal(asked.ui.mode, "approve");
  assert.equal(asked.intent, undefined, "nothing is sent on the first y");
  const target = { kind: "epic" as const, id: EPIC, title: "Deployments: scheduled policy runs", proposed: 6, refs: REFS };
  assert.deepEqual(asked.ui.approving, target);
  assert.match(approveQuestion(target), /It releases its 6 proposed tickets: TDM-29, TDM-30, TDM-31, TDM-32, TDM-33, TDM-34\./);
  assert.deepEqual(press(asked.ui, "y").intent, { type: "approve", target });
  // Any other key cancels, and n on this card does nothing.
  assert.equal(press(asked.ui, "x").intent, undefined);
  assert.equal(press(ui, "n").ui.mode, "browse");
  assert.equal(press(ui, "n").intent, undefined);
});

test("i on the epic's card opens its plan; there A on the plan approves the epic again, and A on one open ticket approves that ticket", () => {
  const s = state();
  const opened = press(withState(initialUi(), s), "i");
  assert.deepEqual(opened.intent, { type: "plan", epicId: EPIC });
  assert.equal(opened.ui.plan?.epicId, EPIC);
  const again = approveTarget(opened.ui);
  assert.equal(again?.kind, "epic");
  assert.equal(again?.kind === "epic" && again.proposed, 6);

  // One of its tickets open in full: A is that ticket alone.
  const one = { ...opened.ui, plan: { ...opened.ui.plan!, open: "t-2" } };
  assert.deepEqual(approveTarget(one), { kind: "ticket", id: "t-2", ref: "TDM-31", title: "Deployment ticket 3" });
});
