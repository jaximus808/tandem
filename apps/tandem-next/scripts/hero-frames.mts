/* Generates the landing page hero's frames: an agent session with the Tandem
   pane beside it, as one terminal split.

   The pane half is not a drawing of the pane: it is the pane. This script
   builds the answers a Tandem server would give through one epic's life
   (the owner takes the rules suggested for the repo, the epic is filed and
   approved as filed, four sessions claim its tickets, one ticket is parked by
   a rule until the owner answers, and it finishes), hands each
   moment to `renderFrame` from apps/mcp-gateway/src/pane, and keeps what it
   printed, with its colours. The session half is written here (`transcript`):
   the owner types `/tdm`, the pane slides in, they ask for the work, and the
   orchestrator's calls appear at the moments the pane shows their effect. Both
   halves are laid on one grid of cells and written to
   src/components/hero/frames/*.json. The page plays those back on a canvas
   (TerminalHero.tsx).

   Run it again whenever the pane's look changes:

     cd apps/mcp-gateway && pnpm exec tsx ../tandem-next/scripts/hero-frames.mts

   `--print wide|mid|narrow [t]` prints one size as plain text instead of
   writing (every frame, or the one at `t` ms). Ticket titles, agent names and
   commit hashes are invented. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Rule } from "../../mcp-gateway/src/decisions.js";
import { ruleForAnswer } from "../../mcp-gateway/src/decisions-cli.js";
import { describeSuggestion, suggestRules, type Suggestion } from "../../mcp-gateway/src/suggest.js";
import { createFleetLog, fleetEventOfMessage, fleetOf, FLEET_SETTLE_MS } from "../../mcp-gateway/src/pane/fleet.js";
import { renderFrame } from "../../mcp-gateway/src/pane/index.js";
import { describeOutcome } from "../../mcp-gateway/src/pane/answer.js";
import { initialUi, reduceKey, withState, type PaneKey } from "../../mcp-gateway/src/pane/keys.js";
import { boardChanges, createBoardFlashes } from "../../mcp-gateway/src/pane/live.js";
import { renderSplash, splashConnecting } from "../../mcp-gateway/src/pane/splash.js";
import type { PaneLayout, PaneSection } from "../../mcp-gateway/src/pane/render.js";
import { mapBoardAnswer, paneRulesOf, proposedTicketsOf, ticketsOf, type PaneState } from "../../mcp-gateway/src/pane/state.js";
import type { DecisionQuestion, RuleFire } from "../../mcp-gateway/src/vcs.js";

// ── the story ───────────────────────────────────────────────────────────────

/** The moment the loop starts, on the pane's clock. A whole minute, so the activity strip's cells start aligned. */
const T0 = Date.parse("2026-12-02T18:00:00Z");
const iso = (t: number) => new Date(T0 + t).toISOString();
const REPO = "/Users/you/work/shop";
const CODE = "K7QM2XRD";
const API = "http://127.0.0.1:7891";
const VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../mcp-gateway/package.json"), "utf8")).version as string;

/** The owner types `/tdm` from here, a key every TYPE_SLASH_MS. */
const SLASH = "/tdm";
const TYPE_SLASH = 350;
const TYPE_SLASH_MS = 150;
/** Enter: the pane opens beside the session, sliding in over SLIDE_MS. */
const OPEN = 1_300;
const SLIDE_MS = 420;
/** The pane shows its splash this long after it opens, until its first read is in. */
const SPLASH_MS = 1_100;
/** What the owner asks for, typed from TYPE_ASK and sent at SEND_ASK. */
const ASK = "build refunds with tandem. claude on the app, codex on the webhooks";
/** Before any work: the owner takes the rules Tandem suggests for this repo, in "Rules". `a` on one saves it at once, every RULE_GAP. */
const RULES_FROM = OPEN + SPLASH_MS + 1_500;
const RULE_GAP = 1_900;
const RULE_COUNT = 3;
/** The pane reads the rules file again this long after an `a`, and lists the saved rule. */
const RULE_SAVED = 150;
/** After the last `a`, the footer naming the saved rule is read this long before the owner types. */
const RULE_READ = 2_700;
const TYPE_ASK = RULES_FROM + (RULE_COUNT - 1) * RULE_GAP + RULE_READ;
const TYPE_ASK_MS = 34;
const SEND_ASK = TYPE_ASK + ASK.length * TYPE_ASK_MS + 300;
/** The orchestrator calls epic_propose, and PROPOSE is when the server has it. The board is on `auto`: the epic and its tickets are approved as they are filed, and nothing waits on the owner. */
const CALL_PROPOSE = SEND_ASK + 450;
const PROPOSE = CALL_PROPOSE + 900;
/** The plan's state machine has the focus from KEY_CHART, for CHART_HOLD: how the thing being built will behave, before any of it is written. */
const CHART_HOLD = 5_500;
const KEY_CHART = PROPOSE + 400;
/** The orchestrator dispatches: one worker per interval from here. */
const DISPATCH = PROPOSE + CHART_HOLD + 900;
const DISPATCH_GAP = 900;
/** From here "Rules" has the focus, and from KEY_TAB the Fleet. The tab presses that move it are all in one frame, so the screen changes once. */
const KEY_RULES = OPEN + SPLASH_MS + 300;
const KEY_TAB = DISPATCH - 300;
/** The one ticket whose commit trips a rule: how far into its work the landing is tried, and how long the question waits for the owner. */
const ASKS = 13;
const ASK_AFTER = 0.62;
const ASK_HOLD = 6_000;

type Ticket = { n: number; title: string; surface: string; what: string; doneWhen: string; check: string; work: number; notes: [string, string?]; sha: string };

const TICKETS: Ticket[] = [
  { n: 11, title: "Refund button on the order page", surface: "web/src/orders/OrderPage.tsx", what: "A paid order shows a Refund button; pressing it asks for the amount.", doneWhen: "the button is hidden on an order that is already refunded", check: "pnpm test order-page", work: 4_300, notes: ["button behind a confirm", "hidden when refunded"], sha: "a3f9c1e" },
  { n: 12, title: "POST /orders/:id/refund", surface: "api/src/routes/refunds.ts", what: "The endpoint asks Stripe for the refund and marks the order requested.", doneWhen: "a refund larger than the charge answers 422", check: "pnpm test refunds", work: 3_600, notes: ["422 over the charge"], sha: "e0c5a19" },
  { n: 13, title: "Refund webhook marks the order", surface: "api/src/routes/webhooks.ts", what: "Stripe's refund webhook moves the order to refunded or failed.", doneWhen: "a webhook delivered twice changes the order once", check: "pnpm test webhooks", work: 5_200, notes: ["signature checked", "retries moved to a SQLite table"], sha: "7b21d4c" },
  { n: 14, title: "Partial refunds", surface: "api/src/orders/refund.ts", what: "A refund can be for part of the charge, more than once, up to the charge.", doneWhen: "two partial refunds add up on the order", check: "pnpm test refunds", work: 4_000, notes: ["amounts in cents"], sha: "4d9e2f0" },
  { n: 15, title: "Refund email", surface: "api/src/mail/refund.ts", what: "The customer gets an email when the refund is confirmed.", doneWhen: "the email names the amount and the order", check: "pnpm test mail", work: 3_400, notes: ["template renders"], sha: "c71b3ae" },
  { n: 16, title: "Refunds in the admin list", surface: "web/src/admin/Orders.tsx", what: "The order list shows a refunded amount and filters by it.", doneWhen: "the filter lists refunded orders only", check: "pnpm test admin", work: 3_900, notes: ["filter in the query"], sha: "912f7b5" },
  { n: 17, title: "A refund cannot exceed the charge", surface: "api/test/refunds.test.ts", what: "The total refunded never passes what was charged, whatever the order of requests.", doneWhen: "two requests at once cannot both pass", check: "pnpm test refunds", work: 3_200, notes: ["one transaction"], sha: "2c8e6a1" },
  { n: 18, title: "Docs: how refunds work", surface: "docs/refunds.md", what: "One page: the states of a refund and what each webhook does.", doneWhen: "the page is linked from the README", check: "pnpm run docs:links", work: 2_900, notes: ["linked from the README"], sha: "f04d19b" },
];
/** A ticket's `work` is stretched by this, so a card holds each line long enough to read. */
const WORK_SCALE = 1.4;
for (const tk of TICKETS) tk.work = Math.round(tk.work * WORK_SCALE);
const bodyOf = (tk: Ticket) => `Surface: ${tk.surface}.\n\n${tk.what}\n\nDone when ${tk.doneWhen}.\nCheck: \`${tk.check}\``;

const PLANNER = { id: "a-plan", name: "orchestrator", role: "planner", model: "claude-opus-5-5" };
const WORKERS = [
  { id: "a-w1", name: "worker-web", model: "claude-opus-5-5" },
  { id: "a-w2", name: "worker-api", model: "claude-opus-5-5" },
  { id: "a-w3", name: "worker-hooks", model: "sol", harness: "codex" },
  { id: "a-w4", name: "worker-orders", model: "claude-opus-5-5" },
];

/** An earlier epic, finished before the loop starts: the board is never empty. */
const OLD = {
  id: "e-receipts",
  title: "Receipts by email",
  tickets: [
    { n: 7, title: "Send a receipt after payment", sha: "5fd02b7" },
    { n: 8, title: "Receipt template", sha: "0ab6e3d" },
    { n: 9, title: "Resend from the order page", sha: "d84c17f" },
    { n: 10, title: "Bounce handling", sha: "6e3a9c2" },
  ],
};
const EPIC = {
  id: "e-refunds",
  title: "Refunds",
  body: [
    "Refunds from the order page: staff ask for one, Stripe confirms it by webhook, and the customer gets an email.",
    "",
    "Statechart: a refund",
    "  paid -> requested : refund",
    "  requested -> refunded [final] : ok",
    "  requested -> failed : error",
    "  failed -> requested : retry",
  ].join("\n"),
};

type Fact = { t: number; fn: (w: World) => void };
type TicketLive = {
  state: "absent" | "proposed" | "approved" | "executing" | "done";
  holder?: string;
  claimAt?: number;
  updatedAt: number;
  progress: { at: number; agent: string; note: string }[];
};
type World = {
  epic: "absent" | "proposed" | "approved";
  epicAt: number;
  tickets: Map<number, TicketLive>;
  joined: Map<string, number>;
  /** The orchestrator holds queue_wait open since this moment. */
  waitingSince?: number;
  /** How many of the suggested rules the owner has taken. */
  taken: number;
  /** A rule's question is open since this moment: the ticket that raised it is parked. */
  asked?: number;
  /** The owner answered it at this moment, and the answer is a rule. */
  answered?: number;
  /** Socket-only facts (a refused claim): the lists never hold them. */
  socket: { t: number; actor: string; n: number }[];
};

/** Every change of the story, in order. Built once by a small simulation of the claim loop. */
function story(): { facts: Fact[]; end: number; firstDone: number; lastDone: number; askAt: number; answerAt: number; landAt: number } {
  const facts: Fact[] = [];
  const at = (t: number, fn: (w: World) => void) => facts.push({ t, fn });
  const live = (w: World, n: number) => w.tickets.get(n)!;

  for (let i = 0; i < RULE_COUNT; i++) at(RULES_FROM + i * RULE_GAP + RULE_SAVED, (w) => (w.taken = i + 1));
  at(PROPOSE, (w) => {
    w.epic = "approved";
    w.epicAt = PROPOSE;
    for (const tk of TICKETS) w.tickets.set(tk.n, { state: "approved", updatedAt: PROPOSE, progress: [] });
  });
  const watch = DISPATCH + WORKERS.length * DISPATCH_GAP + 300;
  at(watch, (w) => (w.waitingSince = watch));
  WORKERS.forEach((x, i) => at(DISPATCH + i * DISPATCH_GAP, (w) => w.joined.set(x.name, DISPATCH + i * DISPATCH_GAP)));

  // The claim loop, decided here so every fact has its time: a worker takes the lowest ready ticket.
  const ready = new Set(TICKETS.map((t) => t.n));
  const free: { name: string; t: number }[] = WORKERS.map((x, i) => ({ name: x.name, t: DISPATCH + i * DISPATCH_GAP + 900 }));
  let lastDone = 0;
  let firstDone = Infinity;
  let raced = false;
  let askAt = 0;
  let answerAt = 0;
  let landAt = 0;
  while (ready.size) {
    free.sort((a, b) => a.t - b.t);
    const who = free.shift()!;
    const n = Math.min(...ready);
    ready.delete(n);
    const tk = TICKETS.find((t) => t.n === n)!;
    const claimAt = who.t;
    at(claimAt, (w) => Object.assign(live(w, n), { state: "executing", holder: who.name, claimAt, updatedAt: claimAt }));
    // Once: the next free session goes for the same ticket a moment later and is refused, then takes the one after.
    const other = free[0];
    if (!raced && other && ready.size && other.t - claimAt < 1_200 && n >= 15) {
      raced = true;
      const lostAt = claimAt + 180;
      at(lostAt, (w) => w.socket.push({ t: lostAt, actor: other.name, n }));
      other.t = lostAt + 700;
    }
    // The ticket that trips a rule: its landing is tried, the rule asks, and it lands once the owner has answered.
    let doneAt = claimAt + tk.work;
    if (n === ASKS) {
      askAt = claimAt + Math.round(tk.work * ASK_AFTER);
      answerAt = askAt + ASK_HOLD;
      doneAt = landAt = answerAt + 1_300;
      const asked = askAt;
      const answered = answerAt + 250;
      at(asked, (w) => (w.asked = asked));
      at(answered, (w) => {
        w.asked = undefined;
        w.answered = answered;
      });
    }
    tk.notes.forEach((note, k) => {
      if (!note) return;
      const pt = n === ASKS && k > 0 ? answerAt + 600 : claimAt + Math.round(tk.work * (k === 0 ? 0.38 : 0.74));
      at(pt, (w) => {
        live(w, n).progress.push({ at: pt, agent: who.name, note });
        live(w, n).updatedAt = pt;
      });
    });
    at(doneAt, (w) => Object.assign(live(w, n), { state: "done", updatedAt: doneAt }));
    lastDone = Math.max(lastDone, doneAt);
    firstDone = Math.min(firstDone, doneAt);
    free.push({ name: who.name, t: doneAt + 650 });
  }
  at(lastDone + 900, (w) => (w.waitingSince = lastDone + 900));
  facts.sort((a, b) => a.t - b.t);
  return { facts, end: lastDone + 6_000, firstDone, lastDone, askAt, answerAt, landAt };
}

const STORY = story();

/** From here "Waiting" has the focus: the question is the one thing the owner is asked. */
const KEY_WAITING = STORY.askAt + 500;
/** From here the Board has the focus, to the end. */
const KEY_BOARD = STORY.landAt + 1_800;

/** Where each step under the window starts in the loop (ms): the rules, the work filed and started, a rule asks, the answer. */
const PHASES = [KEY_RULES, PROPOSE, STORY.askAt, STORY.answerAt];
/** The moment shown when nothing moves (reduced motion): the question open, the other workers on their tickets. */
const STILL = STORY.askAt + 2_000;

function worldAt(t: number): World {
  const w: World = { epic: "absent", epicAt: 0, taken: 0, tickets: new Map(), joined: new Map(), socket: [] };
  for (const f of STORY.facts) if (f.t <= t) f.fn(w);
  return w;
}

// ── the server's answers ────────────────────────────────────────────────────

/**
 * The rules Tandem suggests for the shop repo: the real suggester (suggest.ts)
 * run over a throwaway git repo that has the shop's manifests, with the temp
 * path written back as REPO.
 */
function suggested(): Suggestion[] {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hero-frames-"));
  const root = path.join(tmp, "shop");
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), `${JSON.stringify(body, null, 2)}\n`);
  };
  write("package.json", { name: "shop", private: true, devDependencies: { vitest: "^3.0.0" } });
  write("api/package.json", { name: "api", dependencies: { "better-sqlite3": "^11.0.0", hono: "^4.6.0", stripe: "^17.0.0" } });
  write("web/package.json", { name: "web", dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" } });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=hero", "-c", "user.email=hero@localhost", "commit", "-q", "-m", "shop");
  try {
    const found = suggestRules(root, { env: { ...process.env, TANDEM_DATA_DIR: path.join(tmp, "data") }, rules: [], now: T0 });
    return JSON.parse(JSON.stringify(found).split(root).join(REPO)) as Suggestion[];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
const SUGGESTED = suggested();
if (SUGGESTED.length !== RULE_COUNT) throw new Error(`expected ${RULE_COUNT} suggested rules, got ${SUGGESTED.length}: ${SUGGESTED.map((x) => x.rule.id).join(", ")}`);
const STORE_RULE = SUGGESTED.find((x) => x.kind === "datastore")!.rule;

const ASK_TICKET = TICKETS.find((tk) => tk.n === ASKS)!;
/** The question the landing raises, worded as the gateway words a rule's (vcs.ts). */
const QUESTION: DecisionQuestion = {
  id: "q-7c1d2e3f",
  key: `t-${ASKS}|rule:deps:ioredis:${STORE_RULE.id}`,
  status: "open",
  question: `TDM-${ASKS} "${ASK_TICKET.title}": deps ioredis (api/package.json:9). Your rule ${STORE_RULE.id} says: "${STORE_RULE.say}" Allow it?`,
  reason: "Retries go through a Redis queue, so a webhook that fails is tried again.",
  has: ["better-sqlite3"],
  repo: REPO,
  branch: "tandem/refunds",
  ticket: { taskId: `t-${ASKS}`, ticketId: `TDM-${ASKS}`, title: ASK_TICKET.title },
  about: { source: "rule", kind: "deps", name: "ioredis", file: "api/package.json", line: 9, text: '"ioredis": "^5.4.1",', ruleId: STORE_RULE.id, say: STORE_RULE.say },
  askedAt: iso(STORY.askAt),
};
/** What the owner's "no" becomes: a rule, written by the same function the pane's answer key calls. */
const ANSWER_RULE = ruleForAnswer(QUESTION, { verdict: "deny" }, SUGGESTED.map((x) => x.rule), { by: "owner", at: "2026-12-02" })!;
const rulesAt = (w: World): Rule[] => [...SUGGESTED.slice(0, w.taken).map((x) => x.rule), ...(w.answered !== undefined ? [ANSWER_RULE] : [])];
const firesAt = (_w: World, t: number): RuleFire[] => (t >= STORY.askAt ? [{ at: iso(STORY.askAt), ruleId: STORE_RULE.id, verdict: "ask" as const, repo: REPO, taskId: `t-${ASKS}`, ticketId: `TDM-${ASKS}` }] : []);


function stateAt(t: number): PaneState {
  const w = worldAt(t);
  const drained = TICKETS.every((tk) => w.tickets.get(tk.n)?.state === "done");
  const epics = [
    {
      id: OLD.id,
      createdAt: iso(-150 * 60_000),
      updatedAt: iso(-95 * 60_000),
      proposedBy: PLANNER.id,
      authoredBy: `agent:${PLANNER.name}`,
      payload: { title: OLD.title, body: "A receipt goes out by email when a payment lands.", summary: "Receipts go out through Postmark after payment, and can be sent again from the order page." },
    },
    ...(w.epic === "absent" ? [] : [{ id: EPIC.id, createdAt: iso(w.epicAt), updatedAt: iso(w.epicAt), proposedBy: PLANNER.id, authoredBy: `agent:${PLANNER.name}`, payload: { title: EPIC.title, body: EPIC.body, ...(drained ? { summary: "Staff can refund an order, in full or in part. Stripe's webhook settles it and the customer gets an email." } : {}) } }]),
  ];
  const tasks: Record<string, unknown>[] = OLD.tickets.map((x, i) => ({
    id: `t-${x.n}`,
    ticketId: `TDM-${x.n}`,
    ticket: x.n,
    state: "done",
    result: `Done in ${x.sha}.`,
    createdAt: iso(-150 * 60_000),
    updatedAt: iso((-120 + i * 8) * 60_000),
    proposedBy: PLANNER.id,
    payload: { title: x.title, epicId: OLD.id },
  }));
  for (const tk of TICKETS) {
    const l = w.tickets.get(tk.n);
    if (!l || l.state === "absent") continue;
    tasks.push({
      id: `t-${tk.n}`,
      ticketId: `TDM-${tk.n}`,
      ticket: tk.n,
      state: l.state,
      ...(l.state === "done" ? { result: `Done in ${tk.sha}.` } : {}),
      createdAt: iso(w.epicAt),
      updatedAt: iso(l.updatedAt),
      proposedBy: PLANNER.id,
      authoredBy: `agent:${PLANNER.name}`,
      ...(l.holder ? { claimedBy: l.holder, claimedAt: iso(l.claimAt!) } : {}),
      payload: {
        title: tk.title,
        body: bodyOf(tk),
        epicId: EPIC.id,
        ...(l.holder ? { claim: { at: iso(l.claimAt!), generation: 1, holder: l.holder } } : {}),
        progress: l.progress.map((p) => ({ at: iso(p.at), agent: p.agent, note: p.note })),
      },
    });
  }
  const mine = tasks.filter((x) => (x.payload as { epicId: string }).epicId === EPIC.id);
  const byState = (rows: Record<string, unknown>[]) => rows.reduce<Record<string, number>>((m, x) => ((m[x.state as string] = (m[x.state as string] ?? 0) + 1), m), {});
  const board = {
    canvas: { name: "shop", code: CODE, url: `${API}/c/${CODE}` },
    tasks: { byState: byState(tasks) },
    inFlight: mine
      .filter((x) => x.state === "executing")
      .map((x) => {
        const l = w.tickets.get(x.ticket as number)!;
        const last = l.progress[l.progress.length - 1];
        return { id: x.id, ticketId: x.ticketId, title: (x.payload as { title: string }).title, claimedBy: l.holder, staleClaim: false, ...(last ? { lastProgress: { note: last.note } } : {}) };
      }),
    epics: [
      { id: OLD.id, title: OLD.title, state: "approved", tasks: { total: OLD.tickets.length, byState: { done: OLD.tickets.length } }, drained: true },
      ...(w.epic === "absent" ? [] : [{ id: EPIC.id, title: EPIC.title, state: w.epic, tasks: { total: mine.length, byState: byState(mine) }, drained: mine.every((x) => x.state === "done") }]),
    ],
  };
  const roster = {
    agents: [
      { ...PLANNER, registeredAt: iso(-160 * 60_000), lastActivityAt: iso(Math.max(0, t - 400)), ...(w.waitingSince !== undefined ? { waiting: { since: iso(w.waitingSince), scope: "epic" } } : {}) },
      ...WORKERS.filter((x) => w.joined.has(x.name)).map((x) => ({ ...x, role: "executor", parentAgentId: PLANNER.id, registeredAt: iso(w.joined.get(x.name)!), lastActivityAt: iso(t) })),
    ],
  };
  const b = mapBoardAnswer(board);
  return {
    canvas: b.canvas,
    code: CODE,
    codeSource: { kind: "folder", of: 1 },
    offline: false,
    suggestions: SUGGESTED.slice(w.taken),
    waitingOnYou: { questions: w.asked !== undefined ? [QUESTION] : [], proposedEpics: b.proposedEpics, proposedTasks: b.proposedTasks, proposedTickets: proposedTicketsOf(tasks, b.epics) },
    working: b.working,
    epics: b.epics,
    tickets: ticketsOf(tasks, b.epics, b.working, epics),
    fires: firesAt(w, t),
    rules: { file: "/Users/you/.tandem/decisions.json", active: paneRulesOf(rulesAt(w), firesAt(w, t)), retired: [], rules: rulesAt(w) },
    problems: [],
    readAt: iso(t),
    fleet: fleetOf(roster, tasks, epics),
    todos: [],
  };
}

// ── cells ───────────────────────────────────────────────────────────────────

type Style = { fg?: string; bg?: string; bold?: true; dim?: true };
/** One character of the screen. `s` is its style, as JSON, so equal styles compare equal. */
type Cell = { c: string; s: string };
const styleKey = (st: Style) => JSON.stringify(st);
const PLAIN = styleKey({});
const blank = (): Cell => ({ c: " ", s: PLAIN });
const cells = (text: string, st: Style = {}): Cell[] => [...text].map((c) => ({ c, s: styleKey(st) }));

const SGR = /\x1b\[([0-9;]*)m/g;
const hex = (r: string, g: string, b: string) => `#${[r, g, b].map((x) => Number(x).toString(16).padStart(2, "0")).join("")}`;

/** The 16 basic colours a few parts of the pane still print (a statechart's marks), as the palette's own (theme.ts). */
const BASIC: Record<string, string> = { "31": "#e26d64", "32": "#5fbf8a", "33": "#d2a553", "34": "#6d8df8", "35": "#dd8aa6", "36": "#5cb8c4", "37": "#a2a2aa", "90": "#3e3e46", "93": "#e8c27a", "94": "#8fa8f9", "96": "#5ec4b6" };

/** One line the pane printed, as cells. */
function cellsOf(line: string): Cell[] {
  const out: Cell[] = [];
  let style: Style = {};
  let last = 0;
  for (const m of line.matchAll(SGR)) {
    out.push(...cells(line.slice(last, m.index), style));
    last = m.index! + m[0].length;
    const p = m[1].split(";").filter(Boolean);
    if (!p.length) style = {};
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === "0") style = {};
      else if (c === "1") style = { ...style, bold: true };
      else if (c === "2") style = { ...style, dim: true };
      else if (c === "38" && p[i + 1] === "2") (style = { ...style, fg: hex(p[i + 2], p[i + 3], p[i + 4]) }), (i += 4);
      else if (c === "48" && p[i + 1] === "2") (style = { ...style, bg: hex(p[i + 2], p[i + 3], p[i + 4]) }), (i += 4);
      else if (BASIC[c]) style = { ...style, fg: BASIC[c] };
      else throw new Error(`hero-frames: an escape the page cannot draw: ${JSON.stringify(m[0])}`);
    }
  }
  out.push(...cells(line.slice(last), style));
  return out;
}

// ── the session ─────────────────────────────────────────────────────────────

/* The pane's palette (theme.ts), so the two halves read as one terminal. */
const C = { bright: "#e7e7ea", mid: "#a2a2aa", dim: "#6e6e77", frame: "#3e3e46", amber: "#d2a553", green: "#5fbf8a", userBg: "#1c1c21" };
/** The colours the Fleet gives the four workers, in their order: a session's line and its card match. */
const WORKER_COLORS = ["#6d8df8", "#a98bf5", "#5fbf8a", "#e0956f"];
const MODEL_LABEL: Record<string, string> = { "claude-opus-5-5": "opus 5.5", sol: "sol" };

/** One line of the transcript before wrapping. `user` lines are what the owner sent. */
type Line = { cells: Cell[]; indent: number; user?: true };

/** Breaks one line at spaces to fit `width`, later rows indented by `indent`. */
function wrap(line: Cell[], width: number, indent: number): Cell[][] {
  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let fresh = true;
  let i = 0;
  while (i < line.length) {
    let j = i;
    while (j < line.length && line[j].c === " ") j++;
    let k = j;
    while (k < line.length && line[k].c !== " ") k++;
    if (!fresh && row.length + (k - i) > width) {
      rows.push(row);
      row = Array.from({ length: indent }, blank);
      fresh = true;
      i = j;
      continue;
    }
    row.push(...line.slice(i, k));
    fresh = false;
    i = k;
  }
  rows.push(row);
  return rows;
}

/** The transcript at `t`: what the owner sent and what the orchestrator did, each as it happens on the board. */
function transcript(t: number): Line[] {
  const out: Line[] = [];
  const gap = () => out.push({ cells: [], indent: 0 });
  const user = (text: string) => out.push({ cells: [...cells("❯ ", { fg: C.dim }), ...cells(text, { fg: C.bright })], indent: 2, user: true });
  const say = (dot: string, text: string) => out.push({ cells: [...cells("● ", { fg: dot }), ...cells(text)], indent: 2 });
  /** A Tandem call: a spinner until `doneAt`, then a dot and what came back. */
  const call = (name: string, doneAt: number, result: string, extra = "") => {
    const done = t >= doneAt;
    out.push({ cells: [...(done ? cells("● ", { fg: C.green }) : cells("⠋ ", { fg: C.amber })), ...cells("tandem", { fg: C.mid }), ...cells(" · ", { fg: C.dim }), ...cells(name, { fg: C.bright, bold: true }), ...cells(extra, { fg: C.mid })], indent: 2 });
    if (result) out.push({ cells: [...cells("  └ ", { fg: C.dim }), ...cells(result, { fg: C.mid })], indent: 4 });
  };

  if (t >= OPEN) {
    user(SLASH);
    gap();
  }
  if (t >= OPEN + 250) {
    say(C.mid, "The Tandem pane is open beside this session.");
    gap();
  }
  if (t >= SEND_ASK) {
    user(ASK);
    gap();
  }
  if (t >= CALL_PROPOSE) {
    call("epic_propose", PROPOSE, t >= PROPOSE ? `${EPIC.title} · ${TICKETS.length} tickets · approved as filed` : "");
    gap();
  }
  if (t >= PROPOSE + 500) {
    say(C.mid, "Its state machine is in the pane: how a refund will behave.");
    gap();
  }
  if (t >= DISPATCH - 700) {
    say(C.mid, "No rule is tripped, so nothing waits on you. Starting four workers.");
    gap();
  }
  // A worker's line comes a moment before the board shows it joined.
  WORKERS.forEach((x, i) => {
    const at = DISPATCH + i * DISPATCH_GAP - 250;
    if (t < at) return;
    if (x.harness) call("agent_launch", at + 250, `${x.name} · ${x.harness} · ${MODEL_LABEL[x.model]}`, ` ${x.harness}`);
    else out.push({ cells: [...cells("● ", { fg: WORKER_COLORS[i] }), ...cells("Task", { fg: C.bright, bold: true }), ...cells(`(${x.name})`, { fg: C.bright }), ...cells(` · ${MODEL_LABEL[x.model]}`, { fg: C.dim })], indent: 2 });
  });
  const watch = DISPATCH + WORKERS.length * DISPATCH_GAP + 300;
  if (t >= watch) {
    const w = worldAt(t);
    const done = TICKETS.filter((tk) => w.tickets.get(tk.n)?.state === "done").sort((a, b) => w.tickets.get(a.n)!.updatedAt - w.tickets.get(b.n)!.updatedAt);
    const last = done[done.length - 1];
    gap();
    call("queue_wait", STORY.lastDone, last ? `${done.length} of ${TICKETS.length} landed · TDM-${last.n} ${last.sha}` : "4 working");
  }
  if (t >= STORY.askAt + 300) {
    gap();
    say(C.amber, `TDM-${ASKS} adds Redis, and your datastore rule asks first. That one ticket waits on you in the pane. The others keep going.`);
  }
  if (t >= STORY.answerAt + 500) {
    gap();
    say(C.green, "You said no, and that is a rule now. worker-hooks is redoing the retries on SQLite.");
  }
  if (t >= STORY.lastDone + 700) {
    gap();
    say(C.green, `${EPIC.title} is done: ${TICKETS.length} tickets, ${TICKETS.length} commits.`);
  }
  return out;
}

/** What is in the prompt box at `t`. */
function typed(t: number): string {
  if (t < OPEN) return SLASH.slice(0, Math.max(0, Math.floor((t - TYPE_SLASH) / TYPE_SLASH_MS) + 1));
  if (t >= TYPE_ASK && t < SEND_ASK) return ASK.slice(0, Math.floor((t - TYPE_ASK) / TYPE_ASK_MS) + 1);
  return "";
}

/**
 * The session's rows for a region `width` by `height`. Text wraps at `text`
 * columns whatever the region's width, so nothing re-flows while the pane
 * slides in; only the rules and a sent message's band follow the region.
 */
function sessionRows(t: number, width: number, height: number, text: number): Cell[][] {
  const fit = (row: Cell[], bg?: string) => {
    const out = [blank(), ...row].slice(0, width);
    while (out.length < width) out.push(blank());
    return bg ? out.map((x) => ({ c: x.c, s: styleKey({ ...(JSON.parse(x.s) as Style), bg }) })) : out;
  };
  const body: Cell[][] = [];
  for (const line of transcript(t)) for (const row of wrap(line.cells, text, line.indent)) body.push(fit(row, line.user ? C.userBg : undefined));
  const rule = cells("─".repeat(width), { fg: C.frame });
  const input = wrap([...cells("❯ ", { fg: C.mid }), ...cells(typed(t), { fg: C.bright }), ...cells("█", { fg: C.dim })], text, 2).map((r) => fit(r));
  const foot = fit(cells(`${MODEL_LABEL[PLANNER.model]} · ~/work/shop`, { fg: C.dim }));
  if (body.length && body[body.length - 1].some((x) => x.c !== " ")) body.push(fit([]));
  const box = [rule, ...input, rule, foot];
  // A full screen scrolls: the newest lines stay, above the prompt.
  const room = Math.max(0, height - box.length);
  return [...body.slice(Math.max(0, body.length - room)), ...box].slice(0, height);
}

// ── frames ──────────────────────────────────────────────────────────────────

/** A frame set: the whole grid, how it is split, and the pane's share of it. */
type Size = { name: string; cols: number; rows: number; split: "side" | "stack"; pane: number };
const SIZES: Size[] = [
  { name: "wide", cols: 136, rows: 36, split: "side", pane: 78 },
  { name: "mid", cols: 92, rows: 36, split: "side", pane: 52 },
  { name: "narrow", cols: 48, rows: 42, split: "stack", pane: 31 },
];
const paneBox = (size: Size) => (size.split === "side" ? { width: size.pane, height: size.rows } : { width: size.cols, height: size.pane });

/** How often the story is looked at. A frame that reads the same as the one before it is not written. */
const STEP = 125;
/** The slide is looked at more often, so the pane moves a few columns a frame. */
const SLIDE_STEP = 35;

/** What the owner presses in the pane, and when: `a` takes each suggested rule at once, and `N` refuses what the rule asked about and saves that as a rule (`n` would refuse this one landing and save nothing). Every key goes through the pane's own key handling. */
const KEYS: { t: number; key: PaneKey }[] = [
  ...Array.from({ length: RULE_COUNT }, (_, i) => ({ t: RULES_FROM + i * RULE_GAP, key: { name: "a" } })),
  { t: STORY.answerAt, key: { name: "n", sequence: "N", shift: true } },
];

/** The session and the pane on one grid. `paneLines` is null until the pane is open. */
function compose(size: Size, t: number, paneLines: string[] | null): Cell[][] {
  const grid: Cell[][] = Array.from({ length: size.rows }, () => Array.from({ length: size.cols }, blank));
  const put = (x: number, y: number, row: Cell[]) => {
    for (let i = 0; i < row.length; i++) if (y >= 0 && y < size.rows && x + i >= 0 && x + i < size.cols) grid[y][x + i] = row[i];
  };
  const f = paneLines ? Math.min(1, Math.max(0, (t - OPEN) / SLIDE_MS)) : 0;
  const eased = 1 - (1 - f) ** 3;
  const line = { fg: C.frame };
  if (size.split === "side") {
    // The pane and its dividing line come in from the right edge.
    const shown = Math.round(eased * (size.pane + 2));
    const text = size.cols - size.pane - 2 - 2;
    sessionRows(t, size.cols - shown, size.rows, text).forEach((row, y) => put(0, y, row));
    if (shown > 0) {
      const x = size.cols - shown;
      for (let y = 0; y < size.rows; y++) put(x, y, cells("│", line));
      paneLines!.forEach((l, y) => put(x + 2, y, cellsOf(l)));
    }
  } else {
    // On a narrow screen the split is top and bottom, and the pane comes up from below.
    const shown = Math.round(eased * (size.pane + 1));
    sessionRows(t, size.cols, size.rows - shown, size.cols - 2).forEach((row, y) => put(0, y, row));
    if (shown > 0) {
      const y = size.rows - shown;
      put(0, y, cells("─".repeat(size.cols), line));
      paneLines!.forEach((l, i) => put(0, y + 1 + i, cellsOf(l)));
    }
  }
  return grid;
}

function framesFor(size: Size): { t: number; rows: Cell[][] }[] {
  const out: { t: number; rows: Cell[][] }[] = [];
  const box = paneBox(size);
  const log = createFleetLog();
  const flashes = createBoardFlashes(FLEET_SETTLE_MS);
  let previous: PaneState | null = null;
  let sent = 0;
  let pressed = 0;
  let ui = initialUi();
  let notice: string | undefined;
  let picked = false;
  let topped = false;
  const times = new Set<number>();
  for (let t = 0; t <= STORY.end; t += STEP) times.add(t);
  for (let t = OPEN; t <= OPEN + SLIDE_MS + SLIDE_STEP; t += SLIDE_STEP) times.add(t);
  for (const t of [...times].sort((a, b) => a - b)) {
    const now = T0 + t;
    let lines: string[] | null = null;
    if (t < OPEN) {
      // The session alone.
    } else if (t < OPEN + SPLASH_MS) {
      lines = renderSplash({ ...box, color: "truecolor", version: VERSION, connecting: splashConnecting(API, { kind: "board", code: CODE }) });
    } else {
      const state = stateAt(t);
      log.read(state.fleet!.events, now);
      flashes.read(boardChanges(previous, state), now);
      const w = worldAt(t);
      for (; sent < w.socket.length; sent++) {
        const x = w.socket[sent];
        const fact = fleetEventOfMessage(JSON.stringify({ type: "activity", action: "contended", actor: x.actor, at: iso(x.t), actionId: `t-${x.n}`, actionType: "task", ticketId: `TDM-${x.n}` }));
        if (fact) log.live(fact, now);
      }
      previous = state;
      ui = withState(ui, state);
      // Focus: the Fleet while the workers start, "Waiting" while the question is open, then the Board to watch the tickets land.
      const focus: PaneSection = t >= KEY_BOARD ? "board" : t >= KEY_WAITING ? "waiting" : t >= KEY_TAB ? "working" : t >= KEY_CHART ? "behave" : "rules";
      for (let n = 0; t >= KEY_RULES && ui.section !== focus && n < 8; n++) {
        notice = undefined;
        ui = reduceKey(ui, { name: "tab" }, now).ui;
      }
      // The last rule is saved: up to the top of the list, where the newest one is.
      if (t >= RULES_FROM + (RULE_COUNT - 1) * RULE_GAP + RULE_SAVED && ui.section === "rules" && !topped) {
        for (let n = 0; n < RULE_COUNT; n++) ui = reduceKey(ui, { name: "k" }, now).ui;
        topped = true;
      }
      // On the Board, up to the epic being worked: it stays open, with its tickets, when the last one lands.
      if (t >= KEY_BOARD && ui.section === "board" && !picked) {
        ui = reduceKey(ui, { name: "k" }, now).ui;
        picked = true;
      }
      for (; pressed < KEYS.length && KEYS[pressed].t <= t; pressed++) {
        // As the live screen does: a key clears what the last one said.
        notice = undefined;
        let r = reduceKey(ui, KEYS[pressed].key, now);
        // `a` saves a suggested rule at once: down the list until one is selected.
        for (let n = 0; KEYS[pressed].key.name === "a" && r.intent?.type !== "suggestion" && n < 6; n++) {
          ui = reduceKey(ui, { name: "j" }, now).ui;
          r = reduceKey(ui, KEYS[pressed].key, now);
        }
        if (KEYS[pressed].key.name === "a" && r.intent?.type !== "suggestion") throw new Error("hero-frames: a reached no suggested rule to save");
        ui = r.ui;
        if (r.intent?.type === "suggestion") notice = describeSuggestion({ action: r.intent.action, suggestion: r.intent.suggestion, done: true });
        // The answer is written as a rule, and the footer says so in the pane's own words.
        if (r.intent?.type === "answer") {
          if (r.intent.answer.once) throw new Error("hero-frames: the owner's answer would refuse this landing once and save no rule");
          notice = describeOutcome({
            answer: r.intent.answer,
            refused: [],
            written: [{ questionId: QUESTION.id, ruleId: ANSWER_RULE.id, path: "/Users/you/.tandem/decisions.json", name: "ioredis", repo: "shop", ticket: ASK_TICKET.title, verdict: ANSWER_RULE.verdict, say: ANSWER_RULE.say, scope: "shop" }],
            ruleIds: [ANSWER_RULE.id],
            closed: [QUESTION.id],
            failed: [],
          });
        }
      }
      const layout: PaneLayout = {};
      lines = renderFrame(state, ui, {
        ...box,
        color: "truecolor",
        frames: true,
        feed: "live",
        now,
        env: {},
        ...(notice ? { notice } : {}),
        behave: { read: { epicId: EPIC.id, epic: { ok: true, id: EPIC.id, title: EPIC.title, state: "approved", body: EPIC.body, proposedBy: `agent:${PLANNER.name}`, createdAt: iso(PROPOSE) } } },
        fleet: { events: log.events(), arrivals: log.arrivals() },
        flashes: flashes.current(now),
        layout,
      });
    }
    out.push({ t, rows: compose(size, t, lines) });
  }
  return out;
}

// ── output ──────────────────────────────────────────────────────────────────

const SPIN = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

/** One row as runs of [style index, text], against a shared style table. Null: nothing on it. */
function runsOf(row: Cell[], styles: string[]): (number | string)[] | null {
  let end = row.length;
  while (end > 0 && row[end - 1].c === " " && !(JSON.parse(row[end - 1].s) as Style).bg) end--;
  if (!end) return null;
  const out: (number | string)[] = [];
  for (let k = 0; k < end; k++) {
    // The spinner turns on the page's own clock: every step of it is written as the first.
    const c = SPIN.test(row[k].c) ? "⠋" : row[k].c;
    let i = styles.indexOf(row[k].s);
    if (i < 0) i = styles.push(row[k].s) - 1;
    if (out.length && out[out.length - 2] === i) out[out.length - 1] += c;
    else out.push(i, c);
  }
  return out;
}

function build(size: Size) {
  const styles: string[] = [];
  const lines: (number | string)[][] = [];
  const index = new Map<string, number>();
  const frames: { t: number; l: number[] }[] = [];
  let before = "";
  for (const f of framesFor(size)) {
    const ids = f.rows.map((row) => {
      const runs = runsOf(row, styles);
      if (!runs) return -1;
      const key = JSON.stringify(runs);
      let i = index.get(key);
      if (i === undefined) {
        i = lines.push(runs) - 1;
        index.set(key, i);
      }
      return i;
    });
    const key = ids.join(",");
    if (key === before) continue;
    before = key;
    frames.push({ t: f.t, l: ids });
  }
  return { cols: size.cols, rows: size.rows, end: STORY.end, phases: PHASES, still: STILL, styles: styles.map((s) => JSON.parse(s) as Style), lines, frames };
}

const args = process.argv.slice(2);
if (args[0] === "--print") {
  const size = SIZES.find((s) => s.name === (args[1] ?? "wide"))!;
  const all = framesFor(size);
  const want = args[2] !== undefined ? [all.reduce((a, b) => (Math.abs(b.t - Number(args[2])) < Math.abs(a.t - Number(args[2])) ? b : a))] : all;
  for (const f of want) console.log(`── t=${f.t} ${"─".repeat(40)}\n${f.rows.map((r) => r.map((x) => x.c).join("").trimEnd()).join("\n")}`);
} else {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/components/hero/frames");
  fs.mkdirSync(dir, { recursive: true });
  for (const size of SIZES) {
    const data = build(size);
    const file = path.join(dir, `${size.name}.json`);
    fs.writeFileSync(file, `${JSON.stringify(data)}\n`);
    console.log(`${size.name}: ${data.cols}x${data.rows}, ${data.frames.length} frames, ${data.lines.length} lines, ${data.styles.length} styles, ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
  }
}
