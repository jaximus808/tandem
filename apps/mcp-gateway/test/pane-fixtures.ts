/**
 * The pane's fixed states, shared by the render tests and the words test: a
 * PaneState with questions and claims, one with rules and landings, one with a
 * board of three epics, and one with a fleet of four agents; then what the
 * views of their own are drawn from (a card's questions and rules, held-back
 * tickets, a plan read whole, a ticket read whole, every kind of rule row, the
 * repos, the settings). No terminal, no files, no clock (`NOW` is passed in).
 */
import type { ProposalReason, Rule } from "../src/decisions.js";
import type { HeldTicket } from "../src/pane/answer.js";
import { fleetOf } from "../src/pane/fleet.js";
import type { HeldGroup } from "../src/pane/render.js";
import type { ReposData, ReposView } from "../src/pane/repos.js";
import type { SettingsRead } from "../src/pane/settings.js";
import { paneRulesOf, type PaneState, type PaneTicket, type PaneTicketRow, type PaneWorkingRow, type PlanDecisions, type PlanRead } from "../src/pane/state.js";
import type { Suggestion } from "../src/suggest.js";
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

// ── a question card ──

/**
 * Questions for cards of every kind: the state's own (two lines on one card,
 * one line on the next), one a rule raised (it carries the rule's sentence),
 * and three from checks, which have no ticket.
 */
export function paneCardQuestions(): DecisionQuestion[] {
  const check = (id: string, branch: string, from: NonNullable<DecisionQuestion["from"]>, name: string) =>
    paneRenderQuestion(id, "", "", "", { ticket: undefined, branch, from, about: { source: "detector", kind: "dependency", name, file: "package.json", line: 9, text: `"${name}": "^1.0.0",` } });
  return [
    ...paneRenderState().waitingOnYou.questions,
    paneRenderQuestion("q-7a8b9c0d", "TDM-14", "Call the rates API", "a call to api.example.com (src/rates.ts:3)", {
      reason: "The rates come from the provider's API",
      about: { source: "rule", kind: "hosts", name: "api.example.com", file: "src/rates.ts", line: 3, text: 'fetch("https://api.example.com/rates")', ruleId: "ask-new-host", say: "Ask before calling a new host." },
    }),
    check("q-9c0d1e2f", "main", { kind: "staged", branch: "main" }, "left-pad"),
    check("q-1e2f3a4b", "main", { kind: "worktree", branch: "main" }, "is-odd"),
    check("q-3a4b5c6d", "feature", { kind: "range", branch: "feature", range: "main..feature" }, "is-even"),
  ];
}

/**
 * Rules beside those questions: three that name the same things elsewhere (one
 * of each verdict, so RULES NEAR THIS lists them), and a deny rule on
 * POSTMARK_TOKEN scoped to the very file that adds it, which outranks any
 * allow rule an answer can write.
 */
export function paneCardRules(): Rule[] {
  return [
    paneRenderRule("notes-stripe", "deny", "Payments go through the billing service.", ["/Users/owner/work/notes-12"], { deps: ["stripe"] }, "2026-11-20T09:00:00Z"),
    paneRenderRule("notes-stripe-key", "allow", "Allow the env var STRIPE_SECRET_KEY in notes-12.", ["/Users/owner/work/notes-12"], { env: ["STRIPE_SECRET_KEY"] }, "2026-11-21T09:00:00Z"),
    paneRenderRule("ask-new-host", "ask", "Ask before calling a new host.", undefined, { hosts: ["api.example.com"] }, "2026-11-22T09:00:00Z"),
    { ...paneRenderRule("no-postmark", "deny", "Mail goes through SendGrid.", undefined, { env: ["POSTMARK_TOKEN"] }, "2026-11-23T09:00:00Z"), scope: { repos: ["/Users/owner/work/shop"], paths: ["src/mail.ts"] } },
  ];
}

// ── held-back tickets ──

const paneHeldReasons: ProposalReason[] = [
  { source: "rule", kind: "deps", name: "@anthropic-ai/sdk", text: "Add @anthropic-ai/sdk to apps/billing.", verdict: "deny", reason: "A rule names it.", ruleId: "factory-sdk", say: "Use the Factory SDK, not the Claude API." },
  { source: "detector", kind: "env", name: "STRIPE_SECRET_KEY", text: "Read STRIPE_SECRET_KEY from the env.", verdict: "ask", reason: "The ticket names a new secret.", has: ["SENDGRID_KEY"] },
  { source: "detector", kind: "dependency", name: "stripe", text: "Add stripe.", verdict: "ask", reason: "The ticket names a new dependency.", has: [] },
  { source: "detector", kind: "datastore", name: "redis", text: "Cache it in redis.", verdict: "ask", reason: "The ticket names a new datastore.", has: ["sqlite"] },
];

/** Held-back tickets: one with a reason of every kind, one whose reasons cannot be worked out again, one outside a repo, and six under one epic. */
export function paneHeld(): { ticket: HeldTicket; bare: HeldTicket; noRepo: HeldTicket; group: HeldGroup } {
  const body = "Charge a card for the Pro plan.\n\nAdd @anthropic-ai/sdk to apps/billing.\nDone when a card is charged.\nCheck: `pnpm --filter billing test`";
  const ticket: HeldTicket = { id: "t-40", ref: "TDM-40", title: "Card payments", body, repo: "/Users/owner/work/shop", reasons: paneHeldReasons };
  const one = (n: number, reasons?: ProposalReason[]): HeldTicket => ({ id: `t-${n}`, ref: `TDM-${n}`, title: `Deployment piece ${n}`, body, repo: "/Users/owner/work/shop", ...(reasons ? { reasons } : {}) });
  return {
    ticket,
    bare: { id: "t-41", ref: "TDM-41", title: "Sort the invoices", body: "Sort the invoice list by date.\nDone when the list is sorted." },
    noRepo: { ...ticket, repo: undefined },
    group: {
      epicId: "e-deploy",
      title: "Deployments: scheduled policy runs",
      state: "approved",
      intro: "A customer sets up a deployment in the console: a model, an instruction, robots and a schedule.",
      tickets: [one(50, paneHeldReasons), one(51, [paneHeldReasons[1]]), one(52), one(53), one(54), one(55)],
    },
  };
}

// ── a plan read whole ──

const PANE_PLAN_BODIES: Record<string, string> = {
  "t-40": "Add @anthropic-ai/sdk to apps/billing and export each invoice.\nDone when an invoice exports.\nCheck: `pnpm --filter billing test`",
  "t-41": "Export the list in apps/web/src/Export.tsx with STRIPE_SECRET_KEY.\nDone when the list exports.\nCheck: `pnpm --filter web test`",
  "t-42": "Make the export page look nicer.",
};

/** The board's proposed epic (`e-plan`) read whole: the epic's two paragraphs, two tickets read and one that could not be. */
export function panePlanRead(): PlanRead {
  const ticket = (n: number): PaneTicket => {
    const body = PANE_PLAN_BODIES[`t-${n}`];
    const check = /^check:\s*`([^`]+)`/im.exec(body)?.[1];
    return { ok: true, id: `t-${n}`, ticketId: `TDM-${n}`, title: `Export piece ${n}`, state: "proposed", body, ...(check ? { check } : {}), progress: [], links: [] };
  };
  return {
    epic: { ok: true, id: "e-plan", title: "Board export", state: "proposed", body: "Export every list on the board as CSV.\n\nOne file a list, with a header row.", proposedBy: "agent:planner", createdAt: "2026-11-29T10:00:00Z" },
    tickets: { "t-40": ticket(40), "t-41": ticket(41), "t-42": { ok: false, id: "t-42", error: "The server did not answer. It may be down." } },
  };
}

/** The decisions in that plan: a rule's deny hit and a detector's finding on two tickets, and a rule's ask hit on the epic's own text. */
export function panePlanDecisions(): PlanDecisions {
  return {
    hits: [
      { verdict: "deny", source: "rule", kind: "deps", ruleId: "factory-sdk", say: "Use the Factory SDK, not the Claude API.", found: "@anthropic-ai/sdk", text: "Add @anthropic-ai/sdk to apps/billing", taskId: "t-40" },
      { verdict: "ask", source: "detector", kind: "env", found: "STRIPE_SECRET_KEY", text: "with STRIPE_SECRET_KEY", taskId: "t-41" },
      { verdict: "ask", source: "detector", kind: "dependency", found: "papaparse", text: "papaparse", taskId: "t-41" },
      { verdict: "ask", source: "detector", kind: "datastore", found: "redis", text: "redis", taskId: "t-41" },
      { verdict: "ask", source: "rule", kind: "hosts", ruleId: "ask-new-host", say: "Ask before calling a new host.", found: "api.example.com", text: "api.example.com", epic: true },
    ],
  };
}

/**
 * The board with its proposed epic (`e-plan`) in `epicState`, its third ticket
 * holding out for its own approval, and its three tickets in `states` (all
 * proposed when absent; an executing one has a holder).
 */
export function panePlanBoard(epicState = "proposed", states: string[] = []): PaneState {
  const board = paneRenderBoard();
  const ticket = (t: PaneTicketRow, i: number): PaneTicketRow => ({
    ...t,
    state: states[i] ?? t.state,
    ...(i === 2 ? { requiresApproval: true as const } : {}),
    ...(states[i] === "executing" ? { holder: "export-worker", minutesHeld: 12, stalled: false } : {}),
  });
  const epics = board.tickets!.epics.map((e) =>
    e.id !== "e-plan" ? e : { ...e, state: epicState, intro: "Export every list on the board as CSV.", proposedBy: "agent:planner", createdAt: "2026-11-29T10:00:00Z", tickets: e.tickets.map(ticket) }
  );
  return { ...board, epics: board.epics.map((e) => (e.id === "e-plan" ? { ...e, state: epicState } : e)), tickets: { ...board.tickets!, epics } };
}

// ── a ticket read whole ──

/** A ticket with every block the view in full has: a body with a list, a check, a result, progress, links, linked items, edits. */
export function paneTicketRead(over: Partial<PaneTicket> = {}): PaneTicket {
  return {
    ok: true,
    id: "t-32",
    ticketId: "TDM-32",
    title: "Board view: epics, their tickets, and a ticket opened in full",
    state: "executing",
    body: "Surface: src/pane/render.ts.\n\n- A Board section that tab reaches.\n- Every epic is a heading with its tickets under it.\n\nDone when the Board lists every ticket.\nCheck: `pnpm test`",
    check: "pnpm test",
    result: "The Board lists every ticket.\n\nCommit 6cba4a5.",
    progress: [
      { at: "2026-11-29T11:58:00Z", by: "board-view-worker", note: "writing the ticket view" },
      { at: "2026-11-29T11:40:00Z", note: "read the brief" },
    ],
    links: ["https://github.com/owner/shop/commit/6cba4a5"],
    epic: { id: "e-board", title: "The board in the pane" },
    proposedBy: "agent:planner",
    approvedBy: "human",
    linked: [
      { id: "n-1", kind: "note", body: "# Export format\nCSV with a header row.\nDates in ISO 8601.\nOne file a list." },
      { id: "r-1", kind: "roadmap", title: "Exports", status: "doing", body: "Every list can be exported." },
      { id: "n-2", kind: "note", title: "Empty note", body: "" },
    ],
    audit: [
      { at: "2026-11-29T11:50:00Z", actor: "human", change: ["state"], fromState: "executing", toState: "approved", reverted: false },
      { at: "2026-11-29T10:00:00Z", actor: "agent:planner", change: ["body"], reverted: true, summary: 'body: "Export" changed' },
      { change: ["title"], reverted: false },
    ],
    ...over,
  };
}

// ── every kind of rule row ──

/**
 * The rules and landings, with every kind of row the list has: deny, ask and
 * allow rules (one limited to paths, one written by hand, one written by an
 * answer to a check), a suggested rule, and four retired entries: one that
 * still parses, one whose id an active rule holds, one with no day, and one
 * that is no longer a rule.
 */
export function paneRuleRows(): PaneState {
  const base = paneRenderRules();
  const ask: Rule = { ...paneRenderRule("ask-new-host", "ask", "Ask before calling a new host.", undefined, { hosts: ["api.example.com"] }, "2026-11-22T09:00:00Z"), scope: { paths: ["src/**"], except: ["src/test/**"] } };
  const byHand: Rule = { ...paneRenderRule("no-moment", "deny", "Use the built-in dates, not moment.", undefined, { deps: ["moment"] }, ""), provenance: undefined, example: { text: '"moment": "^2.0.0",' } };
  const fromCheck = (id: string, from: "staged" | "worktree" | "range"): Rule => ({
    ...paneRenderRule(id, "allow", `Allow the dependency ${id} in shop.`, ["/Users/owner/work/shop"], { deps: [id] }, "2026-11-25T09:00:00Z"),
    provenance: { by: "owner", at: "2026-11-25T09:00:00Z", branch: "main", from },
  });
  const rules = [...base.rules!.rules, ask, byHand, fromCheck("left-pad", "staged"), fromCheck("is-odd", "worktree"), fromCheck("is-even", "range")];
  const check = (at: string, ruleId: string, from: "staged" | "worktree" | "range"): RuleFire => ({ at: `2026-11-29T${at}:00Z`, ruleId, verdict: "allow", repo: "/Users/owner/work/shop", branch: "main", from, ...(from === "range" ? { range: "main..feature" } : {}) });
  const fires = [...base.fires, check("11:30", "left-pad", "staged"), check("11:31", "is-odd", "worktree"), check("11:32", "is-even", "range")];
  const retiredRule = paneRulesOf([paneRenderRule("allow-old-key", "allow", "Allow the env var AWS_SECRET_ACCESS_KEY in notes-23.", ["/Users/owner/work/notes-23"], { env: ["AWS_SECRET_ACCESS_KEY"] }, "2026-11-27T09:00:00Z")], fires)[0];
  const clashRule = paneRulesOf([paneRenderRule("factory-sdk", "ask", "Ask before adding the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, "2026-11-26T09:00:00Z")], fires)[0];
  const noDay = paneRulesOf([paneRenderRule("deny-old-host", "deny", "Do not call the old rates host.", undefined, { hosts: ["rates.example.com"] }, "2026-11-20T09:00:00Z")], fires)[0];
  const suggestion: Suggestion = {
    key: "styling||tailwindcss",
    kind: "styling",
    where: "",
    found: "tailwindcss",
    foundIn: "package.json",
    rule: paneRenderRule("keep-one-styling", "ask", "This repo uses tailwindcss for styling. Ask before adding another styling library.", undefined, { deps: ["styled-components"] }, "2026-11-29T09:00:00Z"),
  };
  const perPackage: Suggestion = { ...suggestion, key: "ui|apps/web|react", kind: "ui", where: "apps/web", found: "react", rule: { ...suggestion.rule, id: "keep-one-ui", say: "apps/web uses react for its UI. Ask before adding another UI framework.", scope: { paths: ["apps/web/**"] }, match: { paths: ["apps/web/**"], deps: ["vue"] } } };
  return {
    ...base,
    fires,
    suggestions: [suggestion, perPackage],
    rules: {
      ...base.rules!,
      active: paneRulesOf(rules, fires),
      rules,
      retired: [
        { id: "allow-old-key", verdict: "allow", say: retiredRule.say, scope: "notes-23", retiredAt: "2026-11-28", rule: retiredRule },
        { id: "factory-sdk", verdict: "ask", say: clashRule.say, retiredAt: "2026-11-27", rule: clashRule },
        { id: "deny-old-host", verdict: "deny", say: noDay.say, rule: noDay },
        { id: "not-a-rule", say: "Keep the old exporter.", retiredAt: "2026-11-26" },
        { id: "no-sentence" },
      ],
    },
  };
}

// ── the repos ──

/**
 * A workspace of four repos, as the repos view holds them once read: one at
 * its defaults on a branch off its line, one on a detached HEAD, one with
 * every setting set and a worktree and two branches of Tandem's, and one whose
 * base is missing and whose read failed.
 */
export function paneReposData(over: Partial<ReposData> = {}): ReposData {
  const repo = (name: string, branch: string) => ({ name, root: `/Users/owner/ws/${name}`, mainRoot: `/Users/owner/ws/${name}`, branch });
  return {
    root: "/Users/owner/ws",
    file: "/Users/owner/.tandem/repos.json",
    entries: [
      { repo: repo("alpha", "v1.2"), refs: { base: "v1.2", baseExists: true, line: "main" }, now: { refs: { base: "v1.2", baseExists: true, line: "main" }, worktrees: [], branches: [], calls: 2 } },
      { repo: repo("gamma", "HEAD"), refs: { base: "HEAD", baseExists: true }, reading: true },
      {
        repo: repo("beta", "dev"),
        settings: { base: "main", worktrees: "~/trees", name: "title", land: "ticket", check: "pnpm test", checkTimeout: 120, gate: "off", adopt: "never" },
        refs: { base: "main", baseExists: true, upstream: { name: "origin/main", behind: 2 }, line: "main" },
        branches: ["main", "dev", "tandem/epic-x"],
        now: {
          refs: { base: "main", baseExists: true, upstream: { name: "origin/main", behind: 2 }, line: "main" },
          worktrees: [
            { ticket: "TDM-5", path: "/Users/owner/ws/beta-tandem/TDM-5", branch: "tandem-wip/tdm-5", adopted: false, missing: false },
            { ticket: "TDM-6", path: "/Users/owner/ws/beta-own", adopted: true, missing: true },
          ],
          branches: [
            { name: "tandem/epic-x", kind: "epic", epicKey: "e-board", ahead: 2, behind: 1, log: ["Show the calibration", "Calibrate the gripper"], push: "git -C ~/ws/beta push -u origin tandem/epic-x" },
            { name: "tandem/tdm-7", kind: "ticket", ahead: 1, behind: 0, log: ["Sort the invoices"], push: "git -C ~/ws/beta push -u origin tandem/tdm-7" },
          ],
          calls: 4,
        },
      },
      { repo: repo("delta", "main"), settings: { base: "release" }, refs: { base: "release", baseExists: false, upstream: { name: "origin/release", behind: 0, gone: true }, line: "main" }, now: { error: "git did not answer" } },
    ],
    ...over,
  };
}

/** The repos view over that workspace, one repo selected. */
export function paneReposView(selected = "/Users/owner/ws/beta", over: Partial<ReposView> = {}): ReposView {
  return { data: paneReposData(), selected, focus: "repos", row: 0, scroll: 0, ...over };
}

// ── the settings ──

/** The board's settings as read: the policy, a gate record with the server's own caveat and definition, the webhooks. */
export function paneSettingsRead(policy: "strict" | "epic" | "auto" | "peer" = "epic"): SettingsRead {
  const tally = { decided: 17, pending: 2, rejected: 3, amended: 1, intervened: 4, ratePct: 23.5, hasRate: true, ungatedAuto: 1, rejectionsUndone: 1, postWorkBounces: 2 };
  return {
    policy: { ok: true, policy },
    gate: { ok: true, windowDays: 30, window: tally, allTime: { ...tally, decided: 40, intervened: 7, ratePct: 17.5 }, caveat: "A small sample: read it as a count, not a rate.", definition: ["Decided: approved or rejected by a person.", "Intervened: rejected, or rewritten before an agent built it."] },
    webhooks: { ok: true, webhooks: 2, dead: 1 },
    gateOn: true,
  };
}
