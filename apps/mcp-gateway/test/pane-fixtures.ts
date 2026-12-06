/**
 * The pane's fixed states, shared by the render tests and the words test: a
 * PaneState with questions and claims, one with rules and landings, one with a
 * board of three epics, and one with a fleet of four agents. No terminal, no
 * files, no clock (`NOW` is passed in).
 */
import type { Rule } from "../src/decisions.js";
import { fleetOf } from "../src/pane/fleet.js";
import { paneRulesOf, type PaneState, type PaneTicketRow, type PaneWorkingRow } from "../src/pane/state.js";
import type { DecisionQuestion, RuleFire } from "../src/vcs.js";

export const NOW = "2026-11-29T12:00:00Z";

export function paneRenderQuestion(id: string, ticketId: string, title: string, what: string, extra: Partial<DecisionQuestion> = {}): DecisionQuestion {
  return {
    id,
    key: `k-${id}`,
    status: "open",
    question: `${ticketId} "${title}": ${what}. Allow it?`,
    repo: "/Users/owner/work/shop",
    branch: "tandem/shop",
    ticket: { taskId: `task-${ticketId}`, ticketId, title },
    about: { source: "detector", kind: "dependency", name: "x", file: "package.json" },
    askedAt: "2026-11-29T11:00:00Z",
    ...extra,
  };
}

export function paneRenderWorking(ticketId: string, holder: string, minutesHeld: number, stalled: boolean, lastProgress?: string): PaneWorkingRow {
  return { taskId: `t-${ticketId}`, ticketId, title: `Work for ${ticketId}`, holder, minutesHeld, stalled, ...(lastProgress ? { lastProgress } : {}) };
}

export function paneRenderState(over: Partial<PaneState> = {}): PaneState {
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "http://127.0.0.1:7891/c/SHOPCODE" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [
        // Two from one ticket: one card. One from another ticket: a second card.
        paneRenderQuestion("q-1a2b3c4d", "TDM-7", "Add billing", "new dependency stripe (package.json)", {
          reason: "Wired the checkout page to Stripe Checkout. The ticket asks for card payments and the repo has no payment library yet",
          has: [],
          about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
        }),
        paneRenderQuestion("q-3c4d5e6f", "TDM-7", "Add billing", "new env var STRIPE_SECRET_KEY (.env.example:4)", {
          reason: "Wired the checkout page to Stripe Checkout. The ticket asks for card payments and the repo has no payment library yet",
          has: [],
          about: { source: "detector", kind: "env", name: "STRIPE_SECRET_KEY", file: ".env.example", line: 4 },
        }),
        paneRenderQuestion("q-5e6f7a8b", "TDM-9", "Send receipts", "new env var POSTMARK_TOKEN (src/mail.ts:12)", {
          reason: "Receipts go out through Postmark",
          has: ["SENDGRID_KEY"],
          about: { source: "detector", kind: "env", name: "POSTMARK_TOKEN", file: "src/mail.ts", line: 12 },
        }),
      ],
      proposedEpics: 0,
      proposedTasks: 0,
    },
    working: [
      paneRenderWorking("TDM-11", "worker-checkout", 12, false, "wired the webhook handler, writing tests"),
      paneRenderWorking("TDM-12", "worker-search", 41, true),
    ],
    epics: [],
    fires: [
      { at: "2026-11-29T11:20:00Z", ruleId: "factory-sdk", verdict: "deny", repo: "/Users/owner/work/shop", taskId: "t-3", ticketId: "TDM-3" },
      { at: "2026-11-29T11:48:00Z", ruleId: "no-new-db", verdict: "ask", repo: "/Users/owner/work/shop", taskId: "t-5", ticketId: "TDM-5" },
      { at: "2026-11-29T11:57:00Z", ruleId: "allow-zod", verdict: "allow", repo: "/Users/owner/work/shop", taskId: "t-7", ticketId: "TDM-7" },
    ],
    problems: [],
    readAt: NOW,
    ...over,
  };
}

// ── rules and landings ──

export const paneRenderRule = (id: string, verdict: Rule["verdict"], say: string, repos: string[] | undefined, match: Rule["match"], at: string): Rule => ({
  id,
  say,
  verdict,
  scope: repos ? { repos } : {},
  match,
  example: { file: "package.json", text: "x" },
  provenance: { by: "owner", at, ticket: "TDM-2" },
});

export const paneRenderFire = (at: string, ruleId: string, verdict: RuleFire["verdict"], n: number, repo = "notes-23"): RuleFire => ({
  at: `2026-11-29T${at}:00Z`,
  ruleId,
  verdict,
  repo: `/Users/owner/work/${repo}`,
  taskId: `t-${n}`,
  ticketId: `TDM-${n}`,
});

/** Two deny rules and two allow rules (the allows listed first in the file), one retired rule, and landings that hit them. */
export function paneRenderRules(): PaneState {
  const rules = [
    paneRenderRule("allow-resend", "allow", "Allow the dependency resend in notes-31.", ["/Users/owner/work/notes-31"], { deps: ["resend"] }, "2026-11-29T10:40:00Z"),
    paneRenderRule("allow-resend-key", "allow", "Allow the env var RESEND_API_KEY in notes-31.", ["/Users/owner/work/notes-31"], { env: ["RESEND_API_KEY"] }, "2026-11-29T10:40:00Z"),
    paneRenderRule("factory-sdk", "deny", "Use the Factory SDK, not the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, "2026-11-29T07:00:00Z"),
    paneRenderRule("deny-token", "deny", "Do not add the env var AWS_SESSION_TOKEN in notes-23.", ["/Users/owner/work/notes-23"], { env: ["AWS_SESSION_TOKEN"] }, "2026-11-28T09:00:00Z"),
  ];
  const fires = [
    paneRenderFire("08:10", "allow-old-key", "allow", 22),
    paneRenderFire("09:30", "factory-sdk", "deny", 23),
    paneRenderFire("10:05", "ask-new-host", "ask", 27, "notes-27"),
    paneRenderFire("11:20", "deny-token", "deny", 29),
    // One landing that two allow rules let through: one row.
    paneRenderFire("11:52", "allow-resend", "allow", 31, "notes-31"),
    paneRenderFire("11:52", "allow-resend-key", "allow", 31, "notes-31"),
  ];
  return paneRenderState({
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    fires,
    rules: {
      file: "/Users/owner/.tandem/decisions.json",
      active: paneRulesOf(rules, fires),
      retired: [{ id: "allow-old-key", verdict: "allow", say: "Allow the env var AWS_SECRET_ACCESS_KEY in notes-23.", scope: "notes-23", retiredAt: "2026-11-28" }],
      rules,
    },
  });
}

// ── the board ──

export function paneRenderTicket(n: number, state: string, title: string, epicId: string, extra: Partial<PaneTicketRow> = {}): PaneTicketRow {
  return { id: `t-${n}`, ticketId: `TDM-${n}`, title, state, epicId, hasCheck: true, ...extra };
}

/** A finished epic (folded), an approved one with tickets in four states (one executing, one stalled), and a proposed one. */
export function paneRenderBoard(over: Partial<PaneState> = {}): PaneState {
  const gate = [1, 2, 3].map((n) => paneRenderTicket(n, "done", `Gate step ${n}`, "e-gate", { resultLine: `Shipped step ${n}` }));
  const board = [
    paneRenderTicket(31, "done", "The pane's state carries every ticket", "e-board", { resultLine: "commit 6cba4a5" }),
    paneRenderTicket(32, "executing", "Board view: epics, their tickets, and a ticket opened in full", "e-board", { holder: "board-view-worker", minutesHeld: 12, stalled: false }),
    paneRenderTicket(33, "executing", "Plan view for a proposed epic", "e-board", { holder: "plan-worker", minutesHeld: 47, stalled: true }),
    paneRenderTicket(34, "approved", "Reject a ticket with a reason", "e-board"),
    paneRenderTicket(35, "proposed", "Switch boards from the pane", "e-board", { requiresApproval: true }),
  ];
  const plan = [40, 41, 42].map((n) => paneRenderTicket(n, "proposed", `Export piece ${n}`, "e-plan"));
  return paneRenderState({
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 4 },
    epics: [
      { id: "e-gate", title: "Decision gate", state: "approved", counts: { done: 3 }, drained: true },
      { id: "e-board", title: "The board in the pane", state: "approved", counts: {}, drained: false },
      { id: "e-plan", title: "Board export", state: "proposed", counts: { proposed: 3 }, drained: false },
    ],
    tickets: {
      epics: [
        { id: "e-gate", title: "Decision gate", state: "approved", tickets: gate },
        { id: "e-board", title: "The board in the pane", state: "approved", tickets: board },
        { id: "e-plan", title: "Board export", state: "proposed", tickets: plan },
      ],
      loose: [],
    },
    fires: [],
    ...over,
  });
}

// ── the Fleet ──

export const PANE_FLEET_NOW = Date.parse(NOW);
export const paneFleetAgo = (min: number) => new Date(PANE_FLEET_NOW - min * 60_000).toISOString();

/** A planner (holding the queue open unless `waiting` is false) and three executors each holding a claim; `stalled` names the ones past their lease. */
export function paneFleetState(o: { stalled?: string[]; waiting?: boolean } = {}): PaneState {
  const stalled = new Set(o.stalled ?? []);
  const roster = {
    agents: [
      { id: "p", name: "fleet-planner", role: "planner", model: "claude-opus-5-5", registeredAt: paneFleetAgo(30), lastActivityAt: paneFleetAgo(1), ...(o.waiting === false ? {} : { waiting: { since: paneFleetAgo(1), scope: "epic" } }) },
      { id: "a", name: "fleet-alpha", role: "executor", model: "claude-sonnet-5-5", parentAgentId: "p", registeredAt: paneFleetAgo(20) },
      { id: "b", name: "fleet-bravo", role: "executor", model: "claude-sonnet-5-5", parentAgentId: "p", registeredAt: paneFleetAgo(19) },
      { id: "c", name: "fleet-charlie", role: "executor", model: "claude-haiku-5-5", parentAgentId: "p", registeredAt: paneFleetAgo(18) },
      // Registered long ago and silent since: no card.
      { id: "g", name: "fleet-ghost", role: "executor", registeredAt: paneFleetAgo(5000), lastActivityAt: paneFleetAgo(5000) },
    ],
  };
  const holders = ["fleet-alpha", "fleet-bravo", "fleet-charlie"];
  const tasks = holders.map((holder, i) => ({
    id: `ft-${i + 1}`,
    ticketId: `TDM-${i + 1}`,
    state: "executing",
    createdAt: paneFleetAgo(25),
    updatedAt: paneFleetAgo(1),
    proposedBy: "p",
    claimedBy: holder,
    payload: { title: `Fleet ticket ${i + 1}`, claim: { at: paneFleetAgo(10), generation: 1 }, progress: [{ at: paneFleetAgo(5), agent: holder, note: `step for ${i + 1}` }] },
  }));
  return paneRenderState({
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: holders.map((holder, i) => ({ taskId: `ft-${i + 1}`, ticketId: `TDM-${i + 1}`, title: `Fleet ticket ${i + 1}`, holder, minutesHeld: 10, stalled: stalled.has(holder) })),
    fleet: fleetOf(roster, tasks, []),
  });
}
