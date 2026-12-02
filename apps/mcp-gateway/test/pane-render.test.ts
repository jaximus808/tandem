/**
 * The pane's rendering: a fixed PaneState in, lines out. No terminal, no files,
 * no clock (`now` is passed in).
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Rule } from "../src/decisions.js";
import { frameRows, parsePaneArgs, renderFrame } from "../src/pane/index.js";
import { renderHome } from "../src/pane/home.js";
import { initialUi, reduceKey, withState } from "../src/pane/keys.js";
import { ACTIVITY_CELL_MS, activityStrip, BAR_CELLS, barSegments, firstSentence, headerBar, questionCards, renderLine, renderPane, renderRuleView, renderTicketView } from "../src/pane/render.js";
import { builtOf, paneRulesOf, type PaneState, type PaneTicket, type PaneTicketRow, type PaneWorkingRow } from "../src/pane/state.js";
import { box, colorDepth, joinColumns, keyCaps, painter, rule, toneCode } from "../src/pane/theme.js";
import { createFleetLog, fleetEventOfMessage, fleetNeedsTick, fleetOf, FLEET_SETTLE_MS } from "../src/pane/fleet.js";
import { renderSplash, SHADED_ART, SPLASH_REVEAL_MS, splashConnecting, splashHoldMs, splashLineCount, splashRevealed, splashSize, splashWanted, titleArt } from "../src/pane/splash.js";
import type { DecisionQuestion, RuleFire } from "../src/vcs.js";

const NOW = "2026-11-29T12:00:00Z";
// Measured here, not with the module's own helper.
const visible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;

function paneRenderQuestion(id: string, ticketId: string, title: string, what: string, extra: Partial<DecisionQuestion> = {}): DecisionQuestion {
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

function paneRenderWorking(ticketId: string, holder: string, minutesHeld: number, stalled: boolean, lastProgress?: string): PaneWorkingRow {
  return { taskId: `t-${ticketId}`, ticketId, title: `Work for ${ticketId}`, holder, minutesHeld, stalled, ...(lastProgress ? { lastProgress } : {}) };
}

function paneRenderState(over: Partial<PaneState> = {}): PaneState {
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

for (const width of [100, 50]) {
  test(`at width ${width}: lines fit, one ticket's questions are one card, the stalled claim is marked`, () => {
    const state = paneRenderState();
    const plain = renderPane(state, { width, color: false, now: NOW });
    const colored = renderPane(state, { width, color: true, now: NOW });

    for (const l of plain) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    for (const l of colored) assert.ok(visible(l) <= width, `too wide in color (${visible(l)}): ${JSON.stringify(l)}`);
    assert.ok(!plain.join("\n").includes("\x1b"), "color: false has no escape bytes");
    assert.ok(colored.some((l) => l.length > width), "escapes in color output are present and not counted");

    const text = plain.join("\n");
    // A card line that wraps continues on the next "│ " line: read the card as one text.
    const flat = text.replace(/\n {2}│ +/g, " ");
    assert.match(text, /DECISION 1 of 2 +TDM-7 Add billing\n {2}│ in shop · asked 1h ago/, "n of m, the ticket, the repo's folder name, the wait");
    assert.match(text, /1 +package +stripe[\s│]+package\.json/);
    // Too narrow for a file beside its name: each file goes under its name, never cut.
    assert.match(text, width > 60 ? /2 +secret +STRIPE_SECRET_KEY +\.env\.example:4/ : /2 +secret +STRIPE_SECRET_KEY\n {2}│ {15}\.env\.example:4/);
    assert.match(flat, /THE AGENT'S REASON Wired the checkout page to Stripe Checkout\. The ticket asks for card payments/, "the whole reason");
    assert.match(flat, /ALREADY IN THIS REPO packages: none yet secrets: none yet/);
    assert.ok(!text.includes("POSTMARK_TOKEN"), "the other ticket is not on screen");
    // At a narrow width the keys go on as many lines as they need; read them as one.
    const nav = plain.slice(plain.findIndex((l) => l.includes("←/→")), plain.findIndex((l) => l.startsWith("  └ ")) + 1);
    assert.equal(nav.map((l) => l.slice(4)).join(" · "), "←/→ next decision · 1-2 pick one line · i details · u undo", "the card ends with its navigation keys, none cut");
    const stalledRow = plain.find((l) => l.includes("TDM-12"));
    assert.match(stalledRow ?? "", /stalled/);
    assert.ok(!/stalled/.test(plain.find((l) => l.includes("TDM-11")) ?? ""), "the live claim is not marked");

    const second = renderPane(state, { width, card: 1, color: false, now: NOW }).join("\n");
    assert.match(second, /DECISION 2 of 2 +TDM-9 Send receipts/);
    assert.match(second, /secret +POSTMARK_TOKEN +src\/mail\.ts:12/);
    assert.match(second.replace(/\n {2}│ +/g, " "), /secrets \(1\): SENDGRID_KEY/, "what the repo already has of that kind");
    assert.ok(!second.includes("STRIPE_SECRET_KEY") && !second.includes("Wired the checkout"));
    assert.match(second, /└ ←\/→ next decision · i details · u undo/, "one line: no number keys");
  });

  test(`at width ${width}: offline shows the banner and keeps the questions`, () => {
    const state = paneRenderState({ canvas: null, offline: true, boardError: "Nothing is listening on http://127.0.0.1:7891.", working: [] });
    const lines = renderPane(state, { width, color: false, now: NOW });
    for (const l of lines) assert.ok(visible(l) <= width, `too wide: ${JSON.stringify(l)}`);
    assert.match(lines.join("\n"), /OFFLINE {2}Nothing is listening/);
    assert.ok(lines.some((l) => l.includes("STRIPE_SECRET_KEY")), "the question card is still shown");
  });
}

test("height caps the screen", () => {
  const lines = renderPane(paneRenderState(), { width: 80, height: 12, now: NOW });
  assert.ok(lines.length <= 12, `${lines.length} lines`);
});

test("renderLine counts, and an idle state says nothing", () => {
  const busy = paneRenderState({
    working: [
      paneRenderWorking("TDM-1", "a", 1, false),
      paneRenderWorking("TDM-2", "b", 2, false),
      paneRenderWorking("TDM-3", "c", 3, false),
      paneRenderWorking("TDM-4", "d", 40, true),
    ],
  });
  assert.equal(renderLine(busy), "3 waiting on you · 3 working · 1 stalled");

  const idle = paneRenderState({ waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 }, working: [], fires: [] });
  assert.equal(renderLine(idle), "");
  assert.match(renderPane(idle, { width: 60 }).join("\n"), /Watching Shop \(SHOPCODE\)/, "the empty pane says what it watches");
});

test("the reason: its first sentence, else cut back to a whole word when the landing cut it mid-word", () => {
  assert.equal(firstSentence("Add POST /billing/checkout for the Pro plan ($5/month). - src/routes/billing.js: validates"), "Add POST /billing/checkout for the Pro plan ($5/month).");
  assert.equal(firstSentence("Uses e.g. a queue. Then more"), "Uses e.g. a queue.");
  assert.equal(firstSentence("Receipts go out through Postmark"), "Receipts go out through Postmark", "short, whole: kept");
  const cut = `${"word ".repeat(47)}uploa`; // 235 + "uploa": 240 characters, cut inside a word
  assert.equal(cut.length, 240);
  assert.equal(firstSentence(cut), `${"word ".repeat(47).trimEnd()} …`);
});

/** The lines of one block of the first card, from its label to the blank line after it, read as one text. */
function paneRenderBlock(lines: string[], label: RegExp): string {
  const from = lines.findIndex((l) => label.test(l));
  assert.ok(from >= 0, `no block ${label}`);
  const to = lines.findIndex((l, i) => i > from && /^ {2}[│└]$/.test(l));
  return lines.slice(from, to < 0 ? undefined : to).map((l) => l.replace(/^ {2}[┌│└] ?/, "").trim()).join(" ");
}

/** The card for TDM-31 "Welcome email" in notes-31: the package resend and the secret RESEND_API_KEY. */
function paneRenderResend(): PaneState {
  const about = (kind: string, name: string, file: string, line: number, text: string) => ({ source: "detector" as const, kind, name, file, line, text });
  const resend = (id: string, a: DecisionQuestion["about"]) =>
    paneRenderQuestion(id, "TDM-31", "Welcome email", a.name, {
      repo: "/Users/owner/work/notes-31",
      reason: "Sends the welcome email through Resend, the simplest hosted mail API. Needs RESEND_API_KEY set in the environment.",
      has: [],
      about: a,
    });
  return paneRenderState({
    waitingOnYou: {
      questions: [
        resend("q-resend01", about("dependency", "resend", "package.json", 11, '"resend": "^4.0.0",')),
        resend("q-resend02", about("env", "RESEND_API_KEY", ".env.example", 3, "RESEND_API_KEY=")),
      ],
      proposedEpics: 0,
      proposedTasks: 0,
    },
  });
}

for (const width of [100, 50]) {
  test(`at width ${width}: the resend card says the decision, aligns the names, and each choice names the things, the repo and its rule`, () => {
    const plain = renderPane(paneRenderResend(), { width, color: false, now: NOW });
    const colored = renderPane(paneRenderResend(), { width, color: true, now: NOW });
    for (const l of [...plain, ...colored]) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    assert.match(plain.join("\n"), /Decision 1 of 1/i);

    const resend = plain.find((l) => / resend +package\.json:11/.test(l)) ?? "";
    const key = plain.find((l) => / RESEND_API_KEY +\.env\.example:3/.test(l)) ?? "";
    assert.equal(resend.indexOf("resend"), key.indexOf("RESEND_API_KEY"), "both names in one column");
    assert.equal(resend.indexOf("package.json"), key.indexOf(".env.example"), "and the files in the next");

    const allow = paneRenderBlock(plain, /│ y {2}ALLOW$/);
    const deny = paneRenderBlock(plain, /│ n {2}DENY$/);
    for (const block of [allow, deny]) {
      for (const word of ["resend", "RESEND_API_KEY", "in notes-31 only"]) assert.ok(block.includes(word), `${word} in: ${block}`);
    }
    assert.match(allow, /"Allow the dependency resend in notes-31\." "Allow the env var RESEND_API_KEY in notes-31\."/, "the rules y would save");
    assert.match(allow, /This ticket lands on its next try\./);
    assert.match(deny, /"Do not add the dependency resend in notes-31\."/);
    assert.match(deny, /refused until the agent takes resend and RESEND_API_KEY out/);

    // Line 2 picked: the choices speak of that one thing.
    const picked = renderPane(paneRenderResend(), { width, picked: 1, color: false, now: NOW });
    const one = paneRenderBlock(picked, /│ y {2}ALLOW {2}RESEND_API_KEY only$/);
    assert.ok(!one.includes('"Allow the dependency resend'), one);
    assert.match(one, /resend still waits on you/);
  });
}

test("a snapshot (keys: false) keeps the blocks and has no key hints", () => {
  const lines = renderPane(paneRenderResend(), { width: 80, color: false, now: NOW, keys: false });
  const text = lines.join("\n");
  assert.match(text, /│ ALLOW\n/);
  assert.match(text, /│ DENY\n/);
  assert.match(text, /"Allow the dependency resend in notes-31\."/);
  assert.doesNotMatch(text, /│ (y|n|enter) {2}|u undo|←\/→|i details|1-2 pick/);
});

for (const width of [100, 50]) {
  test(`at width ${width}: a card drawn while Working or Recent has the focus shows no key letters and names tab`, () => {
    for (const section of ["working", "recent"] as const) {
      for (const color of [false, true]) {
        const lines = renderPane(paneRenderState(), { width, section, color, now: NOW });
        for (const l of lines) assert.ok(visible(l) <= width, `${section}: too wide (${visible(l)}): ${JSON.stringify(l)}`);
      }
      const lines = renderPane(paneRenderState(), { width, section, color: false, now: NOW });
      const text = lines.join("\n");
      assert.match(text, /DECISION 1 of 2 +TDM-7 Add billing/, `${section}: the card is still drawn`);
      assert.match(text, /│ ALLOW\n/, `${section}: its choices, worded without keys`);
      assert.match(text, /│ DENY\n/);
      assert.doesNotMatch(text, /│ (y|n|enter) {2}|u undo|←\/→|i details|1-2 pick/, `${section}: no key that does nothing here`);
      assert.equal(lines.find((l) => l.startsWith("  └ ")), "  └ Tab here to answer it.", `${section}: the last line names tab`);
    }
    const off = renderPane(paneRenderState(), { width, section: "working", color: false, now: NOW, answerBlocked: "stdin is not a terminal" });
    // The card's last block, from the blank line before its end, read as one text.
    const end = off.findIndex((l) => l.startsWith("  └ "));
    const from = off.slice(0, end).findLastIndex((l) => /^ {2}│$/.test(l));
    const tail = off.slice(from + 1, end + 1).map((l) => l.slice(4)).join(" ");
    assert.equal(tail, "Answering is off here: stdin is not a terminal.", "answering off: it says so, not tab");
    // Focused, the same card keeps its keys.
    assert.match(renderPane(paneRenderState(), { width, color: false, now: NOW }).join("\n"), /│ y {2}ALLOW\n/);
  });
}

test("a short screen keeps the heading, what is new and the choices, and Working, Recent and Your rules shrink to their headings", () => {
  // One line more than the tightest card needs with the three headings under it.
  const lines = renderPane(paneRenderResend(), { width: 62, height: 35, color: false, now: NOW });
  assert.ok(lines.length <= 35, `${lines.length} lines`);
  const text = lines.join("\n");
  for (const part of ["DECISION 1 of 1", "WHAT IS NEW", "y  ALLOW", "n  DENY", "enter  YOUR WORDS"]) assert.ok(text.includes(part), part);
  assert.match(text, /\n {2}Working {2}1 working · 1 stalled\n {2}Recent {2}3 landings\n {2}Your rules$/);
  assert.ok(!text.includes("worker-checkout"), "no working rows");
});

test("rules near this, an answer an existing rule outranks, an ask rule's sentence, and answering off", () => {
  const near = { id: "no-resend", say: "We send mail through Postmark.", verdict: "deny" as const, scope: { repos: ["notes-12"] }, match: { deps: ["resend"] }, example: "resend" };
  // A deny for RESEND_API_KEY scoped to that very file in notes-31: no answer can outrank it.
  const pinned = {
    id: "pin-key",
    say: "Keep RESEND_API_KEY out of .env.example.",
    verdict: "deny" as const,
    scope: { repos: ["/Users/owner/work/notes-31"], paths: [".env.example"] },
    match: { env: ["RESEND_API_KEY"] },
    example: { file: ".env.example", text: "RESEND_API_KEY=" },
  };
  const lines = renderPane(paneRenderResend(), { width: 100, color: false, now: NOW, rules: [near, pinned] });
  const text = lines.join("\n");
  assert.match(text, /YOUR RULES NEAR THIS\n {2}│ {3}deny in notes-12: "We send mail through Postmark\."/);
  const allow = paneRenderBlock(lines, /│ y {2}ALLOW$/);
  assert.match(allow, /Saves this rule: "Allow the dependency resend in notes-31\."/);
  assert.match(allow, /outranks any rule this answer can write for RESEND_API_KEY/);
  assert.ok(!allow.includes("lands on its next try"), "no promise the ticket lands");

  const asked = paneRenderState({
    waitingOnYou: {
      questions: [
        paneRenderQuestion("q-ask00001", "TDM-4", "Call the API", "host", {
          about: { source: "rule", kind: "hosts", name: "api.example.com", file: "src/api.ts", line: 3, ruleId: "ask-hosts", say: "Ask me before calling a new host." },
        }),
      ],
      proposedEpics: 0,
      proposedTasks: 0,
    },
  });
  assert.match(renderPane(asked, { width: 100, color: false, now: NOW }).join("\n"), /host +api\.example\.com +src\/api\.ts:3\n.*asked by your rule "Ask me before calling a new host\."/);

  const off = renderPane(paneRenderResend(), { width: 100, answerBlocked: "stdin is not a terminal", color: false, now: NOW }).join("\n");
  assert.match(off, /Answering is off here: stdin is not a terminal\. Answer from your own terminal\./);
  assert.ok(!off.includes("ALLOW") && !off.includes("u undo"));
});

// ── Your rules, and Recent read as sentences ──

const paneRenderRule = (id: string, verdict: Rule["verdict"], say: string, repos: string[] | undefined, match: Rule["match"], at: string): Rule => ({
  id,
  say,
  verdict,
  scope: repos ? { repos } : {},
  match,
  example: { file: "package.json", text: "x" },
  provenance: { by: "owner", at, ticket: "TDM-2" },
});

const paneRenderFire = (at: string, ruleId: string, verdict: RuleFire["verdict"], n: number, repo = "notes-23"): RuleFire => ({
  at: `2026-11-29T${at}:00Z`,
  ruleId,
  verdict,
  repo: `/Users/owner/work/${repo}`,
  taskId: `t-${n}`,
  ticketId: `TDM-${n}`,
});

/** Two deny rules and two allow rules (the allows listed first in the file), one retired rule, and landings that hit them. */
function paneRenderRules(): PaneState {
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

for (const width of [100, 50]) {
  test(`at width ${width}: Your rules lists deny before allow with each sentence, and every line fits in every section`, () => {
    const state = paneRenderRules();
    for (const section of ["waiting", "working", "recent", "rules"] as const) {
      for (const color of [false, true]) {
        for (const height of [undefined, 40, 20]) {
          for (const l of renderPane(state, { width, height, section, color, now: NOW })) assert.ok(visible(l) <= width, `${section} too wide (${visible(l)}): ${JSON.stringify(l)}`);
        }
      }
    }
    const lines = renderPane(state, { width: 100, section: "rules", color: false, now: NOW });
    const text = lines.join("\n");
    assert.match(text, /▸ Your rules {2}2 deny · 2 allow · 1 retired/);
    const row = (say: string) => lines.findIndex((l) => l.includes(`"${say}"`) && /^. (deny|allow) /.test(l));
    const says = ["Use the Factory SDK, not the Claude API.", "Do not add the env var AWS_SESSION_TOKEN in notes-23.", "Allow the env var RESEND_API_KEY in notes-31.", "Allow the dependency resend in notes-31."];
    assert.deepEqual(says.map(row).map((i) => i >= 0), [true, true, true, true], "a row for each, with its sentence");
    assert.ok(row(says[1]) < row(says[2]), "deny before allow, whatever the file order");
    assert.match(lines[row(says[0])], /^› deny +"Use the Factory SDK, not the Claude API\." +every repo +1 hit$/, "verdict, sentence, where, hits; the first row selected");
    assert.match(lines[row(says[2])], /notes-31 +1 hit$/);
    // The selected rule in full under the list, without a key.
    assert.match(text, /┌ "Use the Factory SDK, not the Claude API\."\n {2}│ DENY {2}refuses a landing/);
    // The last block says what x does to this rule, and the command that does the same.
    assert.match(text, /│ TO RETIRE\n {2}│ {3}x retires it, after a y\.\n {2}│ {3}What it matches will no longer be refused in any repo, and may be asked about instead\.\n {2}└ {3}or in a terminal: tandem-mcp rules drop factory-sdk/);
    // The other sections shrink to their headings.
    assert.match(text, /\n {2}Waiting on you\n {2}Working {2}1 working · 1 stalled\n {2}Recent {2}5 landings\n/);
  });
}

test("Recent rows read as what happened: refused, asked, allowed, with the rule's sentence; one row per landing", () => {
  const plain = renderPane(paneRenderRules(), { width: 100, section: "recent", color: false, now: NOW });
  const recent = plain.slice(plain.findIndex((l) => l.includes("Recent")), plain.findIndex((l) => l.includes("Your rules")));
  assert.equal(recent.filter((l) => /ago/.test(l)).length, 5, "6 fires, 5 landings");
  assert.match(recent.join("\n"), /40m ago +refused +TDM-29 +notes-23 +"Do not add the env var AWS_SESSION_TOKEN in notes-23\."/);
  assert.ok(!recent.join("\n").includes("deny-token"), "the sentence, not only the id");
  assert.match(recent.join("\n"), /8m ago +allowed +TDM-31 +notes-31 +by 2 of your rules/);
  assert.match(recent.join("\n"), /asked +TDM-27 +notes-27 +\(gone\) ask-new-host/, "a rule no longer in the file: its id, marked");
  assert.match(recent.join("\n"), /allowed +TDM-22 +notes-23 +\(retired\) "Allow the env var AWS_SECRET_ACCESS_KEY/, "a retired rule: its sentence, marked");
  // Narrow: the sentence goes under the rest, so it is not cut to nothing.
  const narrow = renderPane(paneRenderRules(), { width: 50, section: "recent", color: false, now: NOW }).join("\n");
  assert.match(narrow, /refused +TDM-29 +notes-23\n {4}"Do not add the env var AWS_SESSION_TOKEN in…"\n/);
  // Refusals are louder than allows: bold red against plain green.
  const colored = renderPane(paneRenderRules(), { width: 100, section: "recent", color: true, now: NOW }).join("\n");
  assert.ok(colored.includes("\x1b[1;31mrefused"), "refused in bold red");
  assert.ok(colored.includes("\x1b[32mallowed"), "allowed in plain green");
});

test("without the focus, Your rules is its heading and the first three rows; i on a rule shows it with the retire command", () => {
  const state = paneRenderRules();
  const text = renderPane(state, { width: 100, color: false, now: NOW }).join("\n");
  assert.match(text, /\n {2}Your rules {2}2 deny · 2 allow · 1 retired\n {2}deny .*\n {2}deny .*\n {2}allow .*\n {2}and 1 more · tab here to see them all$/);

  let ui = withState(initialUi(), state);
  for (const key of ["tab", "tab", "tab", "tab", "j", "i"]) ui = reduceKey(ui, { name: key }).ui;
  assert.deepEqual([ui.section, ui.selected, ui.expanded], ["rules", 1, true]);
  const frame = renderFrame(state, ui, { width: 62, height: 44, color: false }).join("\n");
  assert.match(frame, /┌ "Do not add the env var AWS_SESSION_TOKEN in notes-23\."/);
  for (const block of ["APPLIES", "MATCHES", "EXAMPLE", "WRITTEN", "FIRED", "TO RETIRE"]) assert.match(frame, new RegExp(`│ ${block}\n`), block);
  assert.match(frame, /in notes-23 only, for every agent/);
  assert.match(frame, /the env var AWS_SESSION_TOKEN in any added line/);
  assert.match(frame, /by owner on 2026-11-28 \(1d ago\), answering TDM-2/);
  assert.match(frame, /1 time, last 40m ago \(2026-11-29\)\n.*last stopped TDM-29 in notes-23/);
  assert.match(frame, /tandem-mcp rules drop deny-token/);
});

// ── questions from `tandem-mcp check`: no ticket ──

/** Two questions `tandem-mcp check --worktree` parked in shop on main: the package stripe and the secret STRIPE_SECRET_KEY. */
function paneRenderCheckQuestions(repo = "/Users/owner/work/shop", branch = "main"): DecisionQuestion[] {
  const q = (id: string, about: DecisionQuestion["about"]): DecisionQuestion => ({
    id,
    key: `${repo}|${branch}|detector:${about.kind}:${about.name}:`,
    status: "open",
    question: `shop on ${branch}, uncommitted work: ${about.name}. Allow it?`,
    repo,
    branch,
    from: { kind: "worktree", branch },
    has: [],
    about,
    askedAt: "2026-11-29T11:56:00Z",
  });
  return [
    q("q-stripe01", { source: "detector", kind: "dependency", name: "stripe", file: "package.json", line: 4, text: '"stripe": "^14.0.0",' }),
    q("q-stkey001", { source: "detector", kind: "env", name: "STRIPE_SECRET_KEY", file: ".env.example", line: 1, text: "STRIPE_SECRET_KEY=" }),
  ];
}

for (const width of [100, 50]) {
  test(`at width ${width}: a check's questions are one card headed by the repo and branch, with no reason block and consequences for a diff`, () => {
    const questions = [...paneRenderCheckQuestions(), paneRenderResend().waitingOnYou.questions[0]];
    const state = paneRenderState({ waitingOnYou: { questions, proposedEpics: 0, proposedTasks: 0 } });
    for (const card of [0, 1]) {
      for (const color of [false, true]) {
        for (const l of renderPane(state, { width, card, color, now: NOW })) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
      }
    }
    const lines = renderPane(state, { width, color: false, now: NOW });
    const text = lines.join("\n");
    assert.match(text, /DECISION 1 of 2 +shop on main\n {2}│ uncommitted work · asked 4m ago/);
    const card = text.slice(0, text.indexOf("  Working"));
    assert.doesNotMatch(card, /undefined|THE AGENT'S REASON|this ticket|ticket lands|TDM-|\bnone\b(?! yet)/i, "no empty or missing ticket text, no reason block");
    assert.match(text, /package +stripe/);
    const allow = paneRenderBlock(lines, /│ y {2}ALLOW$/);
    const deny = paneRenderBlock(lines, /│ n {2}DENY$/);
    assert.match(allow, /"Allow the dependency stripe in shop\." "Allow the env var STRIPE_SECRET_KEY in shop\."/, "the rules ruleForAnswer writes");
    assert.match(allow, /The next check passes: the commit goes through, or the agent's turn can end\.$/);
    assert.match(deny, /The check refuses it until stripe and STRIPE_SECRET_KEY are taken out, and whoever runs it is shown these sentences\.$/);

    // The ticket card behind it is unchanged.
    const second = renderPane(state, { width, card: 1, color: false, now: NOW }).join("\n");
    assert.match(second, /DECISION 2 of 2 +TDM-31 Welcome email\n {2}│ in notes-31/);
    assert.match(second.replace(/\n {2}│ +/g, " "), /This ticket lands on its next try\./);
  });
}

test("one card per repo and branch, keyed the same on every read; the same branch name in two repos is two cards", () => {
  const cards = questionCards([...paneRenderCheckQuestions(), ...paneRenderCheckQuestions("/Users/owner/work/notes"), ...paneRenderCheckQuestions("/Users/owner/work/shop", "feature")]);
  assert.deepEqual(cards.map((c) => [c.ref, c.questions.length]), [["shop on main", 2], ["notes on main", 2], ["shop on feature", 2]]);
  assert.equal(cards[0].taskId, questionCards(paneRenderCheckQuestions().reverse())[0].taskId, "the key does not depend on the order or the ids");
});

test("Recent words a refused check by what it refused, the repo and branch where a ticket would be", () => {
  const repo = "/Users/owner/work/shop";
  const fires: RuleFire[] = [
    paneRenderFire("11:20", "deny-token", "deny", 29),
    { at: "2026-11-29T11:40:00Z", ruleId: "factory-sdk", verdict: "deny", repo, branch: "main", from: "worktree" },
    { at: "2026-11-29T11:55:00Z", ruleId: "factory-sdk", verdict: "deny", repo, branch: "main", from: "staged" },
    { at: "2026-11-29T11:58:00Z", ruleId: "factory-sdk", verdict: "deny", repo, branch: "feature", from: "range", range: "main..feature" },
  ];
  const state = { ...paneRenderRules(), fires };
  const text = renderPane(state, { width: 100, section: "recent", color: false, now: NOW }).join("\n");
  assert.match(text, /2m ago +refused +range main\.\.feature +shop +"Use the Factory SDK, not the Claude API\."/);
  assert.match(text, /5m ago +refused +commit on main +shop +"Use the Factory SDK/);
  assert.match(text, /20m ago +refused +uncommitted work on main +shop +"Use the Factory SDK/);
  assert.match(text, /40m ago +refused +TDM-29 +notes-23 +"Do not add the env var AWS_SESSION_TOKEN/);
  assert.match(renderPane(state, { width: 100, section: "rules", color: false, now: NOW }).join("\n"), /\n {2}Recent {2}1 landing · 3 checks\n/);
  for (const l of renderPane(state, { width: 50, section: "recent", color: false, now: NOW })) assert.ok(visible(l) <= 50, JSON.stringify(l));
});

test("a rule written answering a check names the branch and what was checked where a ticket's names the ticket", () => {
  const rule: Rule = { ...paneRenderRule("allow-stripe", "allow", "Allow the dependency stripe in shop.", ["/Users/owner/work/shop"], { deps: ["stripe"] }, "2026-11-29"), provenance: { by: "owner", at: "2026-11-29", branch: "main", from: "staged" } };
  const fire: RuleFire = { at: "2026-11-29T11:55:00Z", ruleId: "allow-stripe", verdict: "allow", repo: "/Users/owner/work/shop", branch: "main", from: "staged" };
  const [pane] = paneRulesOf([rule], [fire]);
  const view = renderRuleView(pane, { width: 62, now: Date.parse(NOW) }).join("\n").replace(/\n {2}│ +/g, " ");
  assert.match(view, /by owner on 2026-11-29 \(12h ago\), answering a commit check on main in shop/);
  assert.match(view, /last let through a commit on main in shop/);
});

// ── the Board ──

function paneRenderTicket(n: number, state: string, title: string, epicId: string, extra: Partial<PaneTicketRow> = {}): PaneTicketRow {
  return { id: `t-${n}`, ticketId: `TDM-${n}`, title, state, epicId, hasCheck: true, ...extra };
}

/** A finished epic (folded), an approved one with tickets in four states (one executing, one stalled), and a proposed one. */
function paneRenderBoard(over: Partial<PaneState> = {}): PaneState {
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

const paneRenderRead: PaneTicket = {
  ok: true,
  id: "t-32",
  ticketId: "TDM-32",
  title: "Board view: epics, their tickets, and a ticket opened in full",
  state: "executing",
  body: "Surface: src/pane/render.ts.\n\nA Board section that tab reaches, where every epic is a heading with its state and a count per ticket state, and every ticket a row under it.\n\nDone when tests show the board renders open and folded epics.\nCheck: `pnpm exec tsx --test test/pane-render.test.ts`",
  check: "pnpm exec tsx --test test/pane-render.test.ts",
  progress: [
    { at: "2026-11-29T11:58:00Z", by: "board-view-worker", note: "writing the ticket view" },
    { at: "2026-11-29T11:50:00Z", by: "board-view-worker", note: "read the modules" },
  ],
  links: [],
};

for (const width of [100, 50]) {
  test(`at width ${width}: the Board opens the proposed and the approved epic, folds the finished one, and marks holder, age and STALLED`, () => {
    const state = paneRenderBoard();
    const plain = renderPane(state, { width, section: "board", color: false, now: NOW });
    const colored = renderPane(state, { width, section: "board", color: true, now: NOW });
    for (const l of [...plain, ...colored]) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    const text = plain.join("\n");
    assert.ok(!text.includes("\x1b"), "colour off: no escape bytes");
    assert.match(text, /▸ Board {2}3 epics · 4\/11 tickets done · 1 stalled/);
    assert.match(text, /▹ Decision gate {2}approved {2}3\/3/, "the finished epic is one line");
    assert.ok(!/TDM-1 /.test(text), "its tickets are folded away");
    assert.match(text, /▾ The board in the pane {2}approved/);
    // The count per state, in the fixed order, over one line or two.
    assert.match(text.replace(/\n {4}/g, " · "), /1 proposed · 1 approved · 2 executing · 1 done/);
    assert.match(text, /▾ Board export {2}proposed/);
    for (const n of [31, 32, 33, 34, 35, 40, 41, 42]) assert.match(text, new RegExp(`TDM-${n} `), `TDM-${n} has a row`);
    // The holder and age follow the title, on its line or the next.
    const rows = text.split("\n");
    const at32 = rows.findIndex((l) => /TDM-32 +● executing +Board view/.test(l));
    assert.ok(at32 >= 0 && rows.slice(at32, at32 + 4).some((l) => l.includes("board-view-worker · 12m")));
    assert.ok(!/board-view-worker · 12m · STALLED/.test(text), "the live claim is not marked");
    // At 50 columns the holder's name gives way to the state chip's dot; the age and STALLED stay.
    assert.match(text, /plan-wor\S* · 47m · STALLED/);
    assert.match(text, /TDM-35 +● proposed +Switch boards from the\s+pane\s*needs its own approval/);
    // Each state word has one colour: executing is bold cyan on every row.
    assert.equal(colored.join("\n").match(/\x1b\[1;36mexecuting/g)?.length, 2);
  });
}

test("the owner's own todos: their own group on the Board under the epic in motion, out of the agent counts, M on them; absent when there are none", () => {
  const todo = (n: number, state: string, title: string, extra: Partial<PaneTicketRow> = {}): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title, state, hasCheck: false, ...extra });
  const todos = [todo(60, "approved", "Call the bank about the card fees"), todo(61, "executing", "Renew the domain", { holder: "human" }), todo(62, "done", "Pay the invoice")];
  const state = paneRenderBoard({ todos });
  for (const width of [80, 140]) {
    for (const color of [false, true]) {
      for (const l of renderPane(state, { width, section: "board", color, now: NOW, frames: true })) assert.ok(visible(l) <= width, `too wide: ${JSON.stringify(l)}`);
    }
  }
  const text = renderPane(state, { width: 80, section: "board", color: false, now: NOW }).join("\n");
  assert.match(text, /▸ Board {2}3 epics · 4\/11 tickets done · 1 stalled/, "the agent counts leave the todos out");
  assert.match(text, /Your todos {2}2 open · 1 finished · yours, not the agents'\n +□ TDM-60 +● approved +Call the bank/);
  assert.match(text, /□ TDM-61 +● executing +Renew the domain/);
  assert.ok(!/TDM-62/.test(text), "a finished todo is counted, not listed");
  const places = ["The board in the pane", "Your todos", "Board export", "Decision gate"].map((t) => text.indexOf(t));
  assert.deepEqual([...places].sort((a, b) => a - b), places, "under the epic in motion, above the proposed and the finished ones");
  // Without the focus, the summary says so in one line.
  assert.match(renderPane(state, { width: 80, color: false, now: NOW }).join("\n"), /Board {2}3 epics · 4\/11 tickets done[^]*\n {4}Your todos {2}2 open · 1 finished/);
  // M on a todo lists the server's moves for its state: start, then mark done.
  let ui = withState(initialUi(), state);
  ui = reduceKey(ui, { name: "tab" }).ui;
  // The selection starts in the epic in motion; the todos are the rows under its last ticket.
  for (let i = 0; i < 30 && ui.boardKey !== "ticket:t-60"; i++) ui = reduceKey(ui, { name: "j" }).ui;
  const moving = reduceKey(ui, { name: "m", sequence: "M", shift: true }).ui;
  assert.deepEqual([moving.moving?.target.ref, moving.moving?.moves.map((m) => m.label)], ["TDM-60", ["start", "send back to proposed"]]);
  ui = reduceKey(ui, { name: "j" }).ui;
  const done = reduceKey(ui, { name: "m", sequence: "M", shift: true }).ui;
  assert.deepEqual([done.moving?.target.holder, done.moving?.moves.map((m) => m.label)], ["human", ["mark done", "mark failed", "release"]]);
  // None: no group, and the Board is as it was.
  const none = renderPane(paneRenderBoard(), { width: 80, section: "board", color: false, now: NOW }).join("\n");
  assert.ok(!none.includes("Your todos"));
  assert.ok(!renderPane(paneRenderBoard({ todos: [] }), { width: 80, color: false, now: NOW }).join("\n").includes("Your todos"));
});

test("i on a ticket opens it in full in place of the list, wrapped, with its check and newest progress; Esc returns to the same row", () => {
  const state = paneRenderBoard();
  let ui = withState(initialUi(), state);
  ui = reduceKey(ui, { name: "tab" }).ui;
  assert.deepEqual([ui.section, ui.boardKey, ui.selected], ["board", "ticket:t-32", 2], "the Board starts on the first executing ticket, two rows under its epic's heading");
  const atRow = ui.selected;
  const opened = reduceKey(ui, { name: "i" });
  assert.deepEqual(opened.intent, { type: "ticket", id: "t-32" }, "the screen is asked to read it");
  ui = opened.ui;

  const reading = renderFrame(state, ui, { width: 62, height: 60, color: false, now: Date.parse(NOW) }).join("\n");
  assert.match(reading, /▸ Board {2}TDM-32 in full/);
  assert.match(reading, /reading the ticket…/, "what the row knows, at once");
  assert.ok(!reading.includes("TDM-40"), "the list gives way");

  const lines = renderFrame(state, ui, { width: 62, height: 60, color: false, now: Date.parse(NOW), ticket: paneRenderRead });
  for (const l of lines) assert.ok(visible(l) <= 62, JSON.stringify(l));
  const view = lines.join("\n");
  assert.match(view, /┌ TDM-32 {2}EXECUTING\n {2}│ Board view: epics, their tickets, and a ticket opened in\n {2}│ full/);
  assert.match(view, /│ HELD BY\n {2}│ {3}board-view-worker for 12m/);
  // The body wraps to the width and keeps its Done when line; the Check line moves to CHECK.
  assert.match(view, /│ WHAT IT ASKS\n(.*\n)*? {2}│ {3}A Board section that tab reaches, where every epic is a\n {2}│ {3}heading with/);
  assert.match(view, /│ {3}Done when tests show the board renders open and folded/);
  assert.match(view, /│ CHECK\n {2}│ {3}pnpm exec tsx --test test\/pane-render\.test\.ts/);
  assert.equal(view.match(/pnpm exec tsx/g)?.length, 1, "the check is shown once");
  assert.match(view, /│ PROGRESS {2}2 entries, newest first\n {2}│ {3}2m ago · board-view-worker\n {2}│ {5}writing the ticket view/);
  assert.match(lines.at(-1) ?? "", /j\/k scroll · M move · esc back to the list/);

  const back = reduceKey(ui, { name: "escape" }).ui;
  assert.deepEqual([back.boardOpen, back.boardKey, back.selected], [undefined, "ticket:t-32", atRow], "back on the same row");
  assert.match(renderFrame(state, back, { width: 62, height: 60, color: false, now: Date.parse(NOW) }).join("\n"), /› {3}TDM-32 +● executing/);
});

test("an open ticket scrolls with j/k inside the height; a ticket that came back shows the reason; a failed read says why in a sentence", () => {
  const state = paneRenderBoard();
  let ui = withState(initialUi(), state);
  // The Board starts on TDM-32, the first executing ticket.
  for (const key of ["tab", "i"]) ui = reduceKey(ui, { name: key }).ui;
  const layout: { ticketScrollMax?: number } = {};
  const top = renderFrame(state, ui, { width: 50, height: 24, color: false, now: Date.parse(NOW), ticket: paneRenderRead, layout });
  assert.equal(top.length, 24);
  assert.ok((layout.ticketScrollMax ?? 0) > 0, "taller than the room it has");
  assert.match(top.join("\n"), /↓ \d+ more lines · j scrolls/);
  ui = reduceKey(ui, { name: "j" }).ui;
  assert.equal(ui.boardScroll, 1);
  assert.match(renderFrame(state, ui, { width: 50, height: 24, color: false, now: Date.parse(NOW), ticket: paneRenderRead }).join("\n"), /↑ 1 more line\n/);

  const rejected: PaneTicket = {
    ...paneRenderRead,
    state: "rejected",
    review: { outcome: "rejected", reason: "Reject must ask for the reason before anything is sent.", by: "human", at: "2026-11-29T10:00:00Z" },
  };
  const came = renderFrame(state, ui, { width: 62, height: 60, color: false, now: Date.parse(NOW), ticket: rejected }).join("\n");
  assert.match(came, /│ CAME BACK {2}REJECTED {2}by human · 2h ago\n {2}│ {3}Reject must ask for the reason before anything is sent\./);

  const failed = renderFrame(state, ui, { width: 62, height: 60, color: false, now: Date.parse(NOW), ticket: { ok: false, id: "t-32", error: "Tandem API 502: bad gateway. The server said more. And more." } }).join("\n");
  assert.match(failed, /Could not read the whole ticket: Tandem API 502: bad\n {2}│ gateway\.\n/);
  assert.match(failed, /│ HELD BY/, "what the row knows stays on screen");
});

test("without the focus the Board is a summary: a line per unfinished epic with its counts, the finished ones counted, no key hint in a snapshot", () => {
  const state = paneRenderBoard();
  for (const width of [100, 50]) {
    const lines = renderPane(state, { width, color: false, now: NOW, keys: false });
    for (const l of lines) assert.ok(visible(l) <= width, JSON.stringify(l));
    const text = lines.join("\n");
    assert.match(text, /\n {2}Board {2}3 epics · 4\/11 tickets done · 1 stalled\n/);
    assert.match(text.replace(/\n {6}/g, " · "), /\n {4}The board in the pane(  | · )1 proposed · 1 approved · 2 executing · 1 done\n/);
    assert.match(text, /\n {4}Board export {2}3 proposed\n {4}1 finished epic\n/);
    assert.ok(!text.includes("TDM-3"), "no ticket rows");
    assert.ok(!text.includes("tab here"), "no key hint in a snapshot");
  }
  assert.match(renderPane(state, { width: 100, color: false, now: NOW }).join("\n"), /1 finished epic · tab here for every ticket/);
  assert.ok(!renderPane(paneRenderState(), { width: 100, color: false, now: NOW }).join("\n").includes("Board"), "a board with no tickets adds nothing");
});

// ── the plan against the chart the result states ──

const paneRenderPlan = "Share a note.\n\nStatechart: share\n  idle -> sending : share\n  sending -> sent [final] : delivered\n  sending -> failed : bounced\n  failed -> sending : retry";
const paneRenderBuilt = "Built it.\n\nStatechart: share\n  idle -> sending : share\n  sending -> sent [final] : delivered\n  sending -> failed : bounced\n  failed -> idle : dismiss";
const paneRenderAsPlanned = paneRenderPlan.replace("Share a note.", "Built it.");

test("a done ticket in full shows its plan against the chart its result states: kept, missing, added; or one line when none is stated", () => {
  const done = (result: string): PaneTicket => ({ ok: true, id: "t-50", ticketId: "TDM-50", title: "Share a note", state: "done", body: paneRenderPlan, result, progress: [], links: [] });
  const view = renderTicketView(undefined, done(paneRenderBuilt), { width: 62, color: false }).join("\n");
  assert.match(
    view,
    /│ PLAN AGAINST BUILT {2}as the agent states it\n {2}│ {3}Plan against built: share\n {2}│ {3}3 kept, 1 missing, 1 added\n {2}│ {3}- missing {2}failed → sending : retry\n {2}│ {3}\+ added {4}failed → idle : dismiss\n {2}│ {5}kept {5}idle → sending : share/
  );
  const none = renderTicketView(undefined, done("Built it."), { width: 62, color: false }).join("\n");
  assert.match(none, /│ PLAN AGAINST BUILT {2}as the agent states it\n {2}│ {3}The result states no chart for "share"\.\n/);
  assert.ok(!/verified|checked|proven/i.test(view + none), "the built chart is the agent's word, and is never called more");
  const open = renderTicketView(undefined, { ...done("Built it."), state: "executing", result: undefined }, { width: 62, color: false }).join("\n");
  assert.ok(!open.includes("PLAN AGAINST BUILT"), "only once it is done");
});

test("a ticket in full shows what it links and its edit history after what it asks; a ticket with neither shows neither; every line fits", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const ticket: PaneTicket = {
    ok: true, id: "t-4", ticketId: "TDM-4", title: "Export", state: "approved", body: "Export every list.\nDone when it exports.", progress: [], links: [],
    linked: [
      { id: "n-1", kind: "note", body: "# Export format\nCSV with a header row.\nDates in ISO 8601.\nOne file per list." },
      { id: "r-1", kind: "roadmap", title: "Exports", body: "Every list can be exported.", status: "doing" },
    ],
    audit: [
      { at: "2026-11-29T11:50:00Z", actor: "human", change: ["state"], fromState: "executing", toState: "approved", reverted: false, summary: 'state: "executing" → "approved"' },
      { at: "2026-11-29T10:00:00Z", actor: "agent:planner", change: ["body"], fromState: "approved", toState: "proposed", reverted: true, summary: 'body: "Export rows" → "Export rows and headers"' },
    ],
  };
  for (const width of [80, 140]) {
    const lines = renderTicketView(undefined, ticket, { width, color: false, now });
    for (const l of lines) assert.ok(visible(l) <= width, `over ${width}: ${l}`);
    const text = lines.map((l) => l.replace(/^ {2}[┌│└] ?/, "")).join("\n");
    assert.match(text, /WHAT IT ASKS[\s\S]*Done when it exports\.\n\nLINKED {2}2 items\n {2}note\n {4}# Export format\n {4}CSV with a header row\.\n {4}Dates in ISO 8601\.\n {4}…\n {2}roadmap {2}Exports · doing\n {4}Every list can be exported\./);
    assert.match(text, /CHANGED {2}2 edits, newest first\n {2}human · 10m ago\n {4}state: "executing" → "approved"\n {2}agent:planner · 2h ago {2}reverted\n {4}body: "Export rows" → "Export rows and headers"/);
  }
  const bare = renderTicketView(undefined, { ...ticket, linked: undefined, audit: undefined }, { width: 80, color: false, now }).join("\n");
  assert.doesNotMatch(bare, /LINKED|CHANGED/);
});

test("a done ticket's row marks a built chart as planned, differing or not stated; no planned chart, no mark", () => {
  const row = (n: number, result: string, body = paneRenderPlan) =>
    paneRenderTicket(n, "done", `Share ${n}`, "e-share", { resultLine: "Built it.", ...(builtOf(body, result) ? { built: builtOf(body, result) } : {}) });
  const tickets = [row(51, paneRenderAsPlanned), row(52, paneRenderBuilt), row(53, "Built it."), row(54, paneRenderBuilt, "Add a file.")];
  const state = paneRenderState({
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    epics: [{ id: "e-share", title: "Sharing", state: "approved", counts: { done: 4 }, drained: false }],
    tickets: { epics: [{ id: "e-share", title: "Sharing", state: "approved", tickets }], loose: [] },
    fires: [],
  });
  const plain = renderPane(state, { width: 62, section: "board", color: false, now: NOW });
  const text = plain.join("\n");
  assert.match(text, /TDM-51 +● done +Share 51 {2}chart as planned\n/);
  assert.match(text, /TDM-52 +● done +Share 52 {2}chart differs\n/);
  assert.match(text, /TDM-53 +● done +Share 53 {2}chart not stated\n/);
  assert.match(text, /TDM-54 +● done +Share 54\n/);
  const colored = renderPane(state, { width: 62, section: "board", color: true, now: NOW }).join("\n");
  assert.match(colored, /\x1b\[33mchart differs/);
  assert.match(colored, /\x1b\[33mchart not stated/);
  assert.match(colored, /\x1b\[2mchart as planned/);
});

// ── the live screen's look: theme, frames, header bar ──

test("theme: a box, a rule and columns side by side are exactly their width at 80 and 140, the title set into the top border", () => {
  for (const width of [80, 140]) {
    const framed = box(["short", "x".repeat(width * 2)], { width, title: "Working  2 working", right: "12m" });
    assert.equal(framed.length, 4);
    for (const l of framed) assert.equal(visible(l), width, JSON.stringify(l));
    assert.match(framed[0], /^╭─ Working {2}2 working ─+ 12m ─╮$/);
    assert.match(framed[1], /^│ short +│$/);
    assert.match(framed[2], /^│ x+… │$/, "content too long is cut inside the border");
    assert.match(framed[3], /^╰─+╯$/);
    const tall = box(["a"], { width, height: 5 });
    assert.equal(tall.length, 5, "padded to the height asked");
    assert.equal(box(["a", "b", "c", "d"], { width, height: 4 }).length, 4, "cut to it");
    const line = rule("Recent  3 landings", { width });
    assert.equal(visible(line), width);
    assert.match(line, /^── Recent {2}3 landings ─+$/);
    const cols = joinColumns([{ lines: ["left", "two"], width: 30 }, { lines: ["right"], width: width - 32 }], 2);
    assert.equal(cols.length, 2);
    for (const l of cols) assert.equal(visible(l), width);
    assert.equal(cols[0].indexOf("right"), 32);
  }
  assert.ok(visible(box(["a"], { width: 20, title: "a title far too long for twenty" })[0]) === 20, "a long title is cut, the corner kept");
});

test("theme: the depth comes from COLORTERM and TERM, none for NO_COLOR or a non-terminal, and each role keeps its tone at every depth", () => {
  assert.equal(colorDepth({ COLORTERM: "truecolor", TERM: "xterm-256color" }, true), "truecolor");
  assert.equal(colorDepth({ COLORTERM: "24bit" }, true), "truecolor");
  assert.equal(colorDepth({ TERM: "xterm-256color" }, true), "256");
  assert.equal(colorDepth({ TERM: "xterm" }, true), "16");
  assert.equal(colorDepth({ TERM: "xterm-256color", NO_COLOR: "1" }, true), false);
  assert.equal(colorDepth({ COLORTERM: "truecolor" }, false), false);
  // The frame stays grey and the accent amber at every depth.
  assert.deepEqual(["16", "256", "truecolor"].map((d) => toneCode("frame", d as "16")), ["90", "38;5;238", "38;2;62;62;70"]);
  assert.deepEqual(["16", "256", "truecolor"].map((d) => toneCode("accent", d as "16")), ["33", "38;5;179", "38;2;210;165;83"]);
  // At 16 colours the names the pane always painted with print the bytes they always did.
  assert.equal(painter(true)("deny", "refused"), "\x1b[1;31mrefused\x1b[0m");
  assert.equal(painter(false)("deny", "refused"), "refused");
  // A hint with no colour is the same words; with colour, each key on a cap, within the width.
  const hint = "j/k move · tab section · q quit";
  assert.equal(keyCaps(hint, 80, false), hint);
  const caps = keyCaps(hint, 80, "truecolor");
  assert.ok(caps.includes("\x1b[38;2;231;231;234;48;2;40;40;46m j/k \x1b[0m"), caps);
  assert.equal(caps.replace(/\x1b\[[0-9;]*m/g, ""), " j/k  move   tab  section   q  quit");
  assert.ok(visible(keyCaps(hint, 20, "truecolor")) <= 20);
});

const PANE_FRAMES_ACCENT = { "16": "\x1b[33m", truecolor: "\x1b[38;2;210;165;83m" } as const;
const PANE_FRAMES_GREY = { "16": "\x1b[90m", truecolor: "\x1b[38;2;62;62;70m" } as const;

// One column: under TWO_COLUMN_MIN (the two-column screen has its own test below).
for (const [width, height] of [
  [80, 24],
  [119, 40],
] as const) {
  test(`framed at ${width}x${height}: every line fits, the focused section's border is the accent, the others grey, and the header is one bar`, () => {
    const state = paneRenderBoard({ fires: paneRenderState().fires });
    for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
      for (const depth of ["16", "truecolor"] as const) {
        const ui = { ...withState(initialUi(), state), section };
        const lines = renderFrame(state, ui, { width, height, color: depth, frames: true, feed: "live", now: Date.parse(NOW) });
        assert.equal(lines.length, height);
        for (const l of lines) assert.ok(visible(l) <= width, `${section} ${depth}: too wide (${visible(l)}): ${JSON.stringify(l)}`);
        const strip = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
        const tops = lines.filter((_, i) => strip[i].startsWith("╭─"));
        const focused = tops.filter((l) => l.replace(/\x1b\[[0-9;]*m/g, "").startsWith("╭─ ▸ "));
        assert.equal(focused.length, 1, `${section}: one focused box`);
        assert.ok(focused[0].startsWith(PANE_FRAMES_ACCENT[depth]), `${section} ${depth}: the focused border is the accent: ${JSON.stringify(focused[0])}`);
        for (const top of tops.filter((t) => t !== focused[0])) assert.ok(top.startsWith(PANE_FRAMES_GREY[depth]), `${section}: another box is grey: ${JSON.stringify(top)}`);
        // A section shrunk to its heading is one rule line, in grey.
        for (const [i, l] of strip.entries()) if (l.startsWith("── ")) assert.ok(lines[i].startsWith(PANE_FRAMES_GREY[depth]));
        assert.match(strip[0], /^ Tandem {2}Shop · SHOPCODE .*● live {2}2 waiting · 1 working · 1 stalled/, "the bar: the board, the feed's dot, the counts");
      }
    }
    // With no colour the focus is still read: the mark in the border.
    const plain = renderFrame(state, { ...withState(initialUi(), state), section: "working" }, { width, height, color: false, frames: true, feed: "polling", now: Date.parse(NOW) });
    assert.ok(!plain.join("\n").includes("\x1b"));
    // The live screen draws the Fleet where Working is: one card per agent holding a claim.
    assert.ok(plain.some((l) => l.startsWith("╭─ ▸ Fleet  2 agents · 1 working · 1 stalled ─")));
    assert.match(plain[0], /● polling/);
    // The board takes the screen: its box reaches down to the sections shrunk under it.
    const board = renderFrame(state, { ...withState(initialUi(), state), section: "board" }, { width, height, color: false, frames: true, now: Date.parse(NOW) });
    const bottom = board.findIndex((l) => l.startsWith("╰"));
    assert.deepEqual(board.slice(bottom + 1, bottom + 4).map((l) => l.slice(0, 12)), ["── Fleet  2 ", "── Recent  3", "── Your rule"]);
    assert.equal(bottom, height - 5, "the footer line is all that follows them");
  });
}

test("framed, a short screen keeps the card first: the other sections shrink to one rule line each", () => {
  const state = paneRenderState();
  const lines = renderPane(state, { width: 80, height: 40, color: false, frames: true, now: NOW });
  assert.ok(lines.length <= 40);
  assert.match(lines[1], /^╭─ ▸ Waiting on you {2}3 questions ─/);
  assert.ok(lines.some((l) => l.includes("DECISION 1 of 2")));
  const rules = lines.filter((l) => l.startsWith("── "));
  assert.deepEqual(rules.map((l) => l.replace(/ ─+$/, "")), ["── Fleet  2 agents · 1 working · 1 stalled", "── Recent  3 landings", "── Your rules"]);
  // Too short even for the tightest card: the cut closes the box, the count in its bottom border.
  const cut = renderPane(state, { width: 80, height: 16, color: false, frames: true, now: NOW });
  assert.equal(cut.length, 16);
  assert.match(cut[15], /^╰─ … \d+ more lines ─+╯$/);
});

test("an epic's bar: one run per state in board order, widths in proportion summing to the bar, each state its own block", () => {
  const tickets = [
    ...[1, 2, 3].map((n) => paneRenderTicket(n, "done", `Done ${n}`, "e-bar")),
    paneRenderTicket(4, "executing", "Doing", "e-bar", { holder: "w", minutesHeld: 3, stalled: false }),
    ...[5, 6].map((n) => paneRenderTicket(n, "proposed", `Asked ${n}`, "e-bar")),
  ];
  const segments = barSegments([...tickets].reverse());
  assert.deepEqual(
    segments.map((x) => [x.state, x.cells]),
    [
      ["done", 5],
      ["executing", 2],
      ["proposed", 3],
    ]
  );
  assert.equal(segments.reduce((n, x) => n + x.cells, 0), BAR_CELLS);
  // One ticket of a state still gets a cell beside many of another.
  assert.deepEqual(barSegments([...Array.from({ length: 40 }, () => ({ state: "done" })), { state: "failed" }]).map((x) => x.cells), [BAR_CELLS - 1, 1]);
  const state = paneRenderState({
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    epics: [{ id: "e-bar", title: "Bars", state: "approved", counts: {}, drained: false }],
    tickets: { epics: [{ id: "e-bar", title: "Bars", state: "approved", tickets }], loose: [] },
  });
  // Without colour the runs are still told apart, by their blocks; each ticket row has a chip.
  const plain = renderPane(state, { width: 80, section: "board", color: false, now: NOW }).join("\n");
  assert.match(plain, /▾ Bars {2}approved {2}█████▓▓░░░ 3\/6/);
  assert.match(plain, /TDM-4 {2}● executing {2}Doing/);
  // With colour each run is in its state's colour.
  const colored = renderPane(state, { width: 80, section: "board", color: "16", now: NOW }).join("\n");
  assert.ok(colored.includes("\x1b[32m█████\x1b[0m\x1b[1;36m▓▓\x1b[0m\x1b[33m░░░\x1b[0m"), "green, teal, amber");
});

test("two columns from 120: Waiting on you and the Board on the left, the Fleet beside them, Recent and Your rules across; one column at 80", () => {
  const state = paneRenderBoard({ fires: paneRenderState().fires });
  const frame = (width: number, height: number, section: "waiting" | "board" | "working" | "recent" | "rules", color: false | "16" | "truecolor" = false) =>
    renderFrame(state, { ...withState(initialUi(), state), section }, { width, height, color, frames: true, feed: "live", now: Date.parse(NOW) });
  for (const [width, height] of [
    [80, 24],
    [140, 40],
  ] as const) {
    for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
      for (const depth of [false, "truecolor"] as const) {
        const lines = frame(width, height, section, depth);
        assert.equal(lines.length, height);
        for (const l of lines) assert.ok(visible(l) <= width, `${width} ${section}: too wide (${visible(l)}): ${JSON.stringify(l)}`);
        assert.equal(lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n").match(/[╭─]─ ▸ /g)?.length, 1, `${width} ${section}: one focused section`);
      }
    }
  }
  /** The row and column where the section whose heading starts `title` begins: its box's top corner, or its rule. */
  const where = (lines: string[], title: string) => {
    for (const [row, l] of lines.entries()) {
      const col = l.search(new RegExp(`[╭─]─ (▸ )?${title}`));
      if (col >= 0) return { row, col };
    }
    return undefined;
  };
  const wide = frame(140, 40, "waiting");
  const [waiting, board, fleet, recent, rules] = ["Waiting on you", "Board", "Fleet", "Recent", "Your rules"].map((t) => where(wide, t)!);
  assert.deepEqual([waiting.col, board.col], [0, 0], "Waiting on you and the Board on the left");
  assert.ok(board.row > waiting.row, "the Board under Waiting on you");
  assert.equal(fleet.row, waiting.row, "the Fleet beside them, from the top");
  assert.equal(fleet.col, 70, "in the right half");
  assert.ok(wide[board.row].includes("╮ │"), "the Board beside the Fleet's column");
  assert.ok(recent.row > board.row && recent.col === 0 && rules.row > recent.row && rules.col === 0, "Recent and Your rules below, across");
  assert.match(wide[recent.row], /╮$/, "the whole width");
  // The Board without the focus has the room for its tickets, each with its chip.
  assert.ok(wide.some((l) => /^│ {5}TDM-32 {2}● executing/.test(l)));
  // Focused, the Board takes its column and the Fleet stays beside it.
  const focused = frame(140, 40, "board");
  assert.equal(where(focused, "Board")!.col, 0);
  assert.equal(where(focused, "Fleet")!.col, 70);
  assert.match(focused[where(focused, "Waiting on you")!.row], /^── Waiting on you/);
  // Your rules focused takes the whole screen, as in one column.
  const ruled = frame(140, 40, "rules");
  assert.ok(ruled.every((l) => !/│ │/.test(l)) && where(ruled, "Fleet")!.col === 0);

  const narrow = frame(80, 24, "waiting");
  for (const t of ["Waiting on you", "Board", "Fleet", "Recent"]) assert.equal(where(narrow, t)?.col, 0, `${t} in the one column`);
  // 119 columns is still one column.
  assert.equal(where(frame(119, 40, "waiting"), "Fleet")!.col, 0);
  // A decision card that does not fit its column even at its tightest: one column, where it has the whole width.
  const carded = paneRenderState();
  const ui = withState(initialUi(), carded);
  const tall = renderFrame(carded, ui, { width: 140, height: 40, color: false, frames: true, now: Date.parse(NOW) });
  const short = renderFrame(carded, ui, { width: 140, height: 18, color: false, frames: true, now: Date.parse(NOW) });
  assert.equal(where(tall, "Fleet")!.col, 70);
  assert.ok(where(short, "Fleet") === undefined || where(short, "Fleet")!.col === 0);
  assert.ok(short.some((l) => l.includes("DECISION 1 of 2")) && !short.some((l) => /│ │/.test(l)));
});

test("--once is as before: no escape codes, the same words, no frame", () => {
  const once80 = renderPane(paneRenderBoard(), { width: 80, color: false, keys: false, now: NOW });
  assert.deepEqual(once80, [
    "Tandem  Shop · SHOPCODE",
    "",
    "▸ Waiting on you  1 epic to approve · 1 task to approve",
    "› epic  Board export  3 tasks",
    "  task  1 task outside an epic",
    "  Approve on the board.",
    "",
    "  Board  3 epics · 4/11 tickets done · 1 stalled",
    "    The board in the pane  1 proposed · 1 approved · 2 executing · 1 done",
    "    Board export  3 proposed",
    "    1 finished epic",
    "",
    "  Working  1 working · 1 stalled",
    "  TDM-11  worker-checkout  12m  Work for TDM-11 · wired the webhook handler, wr…",
    "  TDM-12  worker-search    41m  stalled  Work for TDM-12 · no report",
    "",
    "  Recent",
    "  No rule has fired.",
    "",
    "  Your rules",
    "  No rules yet. Each question you answer writes one.",
  ]);
  const once140 = renderPane(paneRenderBoard(), { width: 140, color: false, keys: false, now: NOW });
  assert.deepEqual(once140, once80.map((l) => (l.startsWith("  TDM-11") ? "  TDM-11  worker-checkout  12m  Work for TDM-11 · wired the webhook handler, writing tests" : l)));
  assert.ok(!once140.join("\n").includes("\x1b"));
});

// ── the splash ──

test("splash: the large art fits 80x24 and 140x40, the one-line wordmark fits 40 columns, every line within the width", () => {
  const at = (width: number, height: number, color: false | "truecolor" = false) =>
    renderSplash({ width, height, color, version: "3.2.0", connecting: "reading SHOPCODE at 127.0.0.1:7891" });
  for (const [width, height] of [
    [80, 24],
    [140, 40],
  ]) {
    assert.equal(splashSize(width, height), "large");
    for (const color of [false, "truecolor"] as const) {
      const lines = at(width, height, color);
      assert.equal(lines.length, height);
      for (const l of lines) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    }
    const text = at(width, height).join("\n");
    assert.match(text, /████████╗ {2}█████╗ {2}███╗ {3}██╗ ██████╗ {2}███████╗ ███╗ {3}███╗/, "the six-row wordmark");
    assert.match(text, /tandem-mcp 3\.2\.0\n +reading SHOPCODE at 127\.0\.0\.1:7891/);
  }
  assert.equal(splashSize(79, 40), "small");
  assert.equal(splashSize(140, 23), "small");
  const small = at(40, 12);
  assert.equal(small.length, 12);
  for (const l of small) assert.ok(visible(l) <= 40, JSON.stringify(l));
  assert.deepEqual(small.filter(Boolean).map((l) => l.trim()), ["○╱●  Tandem  3.2.0", "reading SHOPCODE at 127.0.0.1:7891"]);
  assert.ok(!at(80, 24).join("").includes("\x1b"), "no colour: no escapes, the art all the same");
  assert.match(at(80, 24, "truecolor").join(""), /\x1b\[1;38;2;224;122;84m[▄▟█]+/, "the agent's bead in the agent colour");
});

test("title art: with no colour it is the pixel mark and the wordmark and no escapes; in colour it is flat, one colour a part, no background, every run reset", () => {
  // The art byte for byte: the mark as a 12 by 12 pixel icon (two cells a pixel over the wordmark, half blocks beside it). Colour adds colour and nothing else.
  const hero = [
    "    ▄▄▄█▀▀▀ ▄███▄   ",
    " ▄█▀▀       █████   ",
    "█▀          ▀███▀   ",
    "█          ▄█▀  ▀█▄ ",
    "▀▄       ▄█▀      ▀▄",
    " ▀█▄  ▄▄█▀         █",
    "   ▄█▀█▄          ▄█",
    "   █   █       ▄▄█▀ ",
    "   ▀█▄█▀ ▄▄▄█▀▀▀    ",
    "",
    "████████╗  █████╗  ███╗   ██╗ ██████╗  ███████╗ ███╗   ███╗",
    "╚══██╔══╝ ██╔══██╗ ████╗  ██║ ██╔══██╗ ██╔════╝ ████╗ ████║",
    "   ██║    ███████║ ██╔██╗ ██║ ██║  ██║ █████╗   ██╔████╔██║",
    "   ██║    ██╔══██║ ██║╚██╗██║ ██║  ██║ ██╔══╝   ██║╚██╔╝██║",
    "   ██║    ██║  ██║ ██║ ╚████║ ██████╔╝ ███████╗ ██║ ╚═╝ ██║",
    "   ╚═╝    ╚═╝  ╚═╝ ╚═╝  ╚═══╝ ╚═════╝  ╚══════╝ ╚═╝     ╚═╝",
  ];
  const lockup = [
    "  ▄▄▀▀▀ ▄██▄    ████████╗  █████╗  ███╗   ██╗ ██████╗  ███████╗ ███╗   ███╗",
    "▄▀      ▀██▀    ╚══██╔══╝ ██╔══██╗ ████╗  ██║ ██╔══██╗ ██╔════╝ ████╗ ████║",
    "█      ▄█▀ ▄       ██║    ███████║ ██╔██╗ ██║ ██║  ██║ █████╗   ██╔████╔██║",
    " ▀ ▄▄█▀▀    █      ██║    ██╔══██║ ██║╚██╗██║ ██║  ██║ ██╔══╝   ██║╚██╔╝██║",
    " ▄▀▀▄      ▄▀      ██║    ██║  ██║ ██║ ╚████║ ██████╔╝ ███████╗ ██║ ╚═╝ ██║",
    " ▀▄▄▀ ▄▄▄▀▀        ╚═╝    ╚═╝  ╚═╝ ╚═╝  ╚═══╝ ╚═════╝  ╚══════╝ ╚═╝     ╚═╝",
  ];
  for (const color of [undefined, false] as const) {
    assert.deepEqual(titleArt("hero", { version: "3.2.0", ...(color === false ? { color } : {}) }).map((l) => l.text), hero);
    assert.deepEqual(titleArt("lockup", { version: "3.2.0", ...(color === false ? { color } : {}) }).map((l) => l.text), lockup);
  }
  // The grids: a row of art, its ink and its two tone grids are the same length; an empty cell has no tone;
  // a background only under a cell the art covers whole, and the ink differs from the plain art only there.
  const tones = new Set("TtdOocwg");
  for (const [name, art] of Object.entries(SHADED_ART)) {
    assert.equal(art.ink.length, art.plain.length, name);
    art.plain.forEach((row, i) => {
      const [plain, ink, fg, bg] = [[...row], [...art.ink[i]], [...art.fg[i]], [...art.bg[i]]];
      assert.deepEqual([ink.length, fg.length, bg.length, plain.length], [plain.length, plain.length, plain.length, [...art.plain[0]].length], `${name} row ${i}`);
      plain.forEach((ch, j) => {
        const at = `${name} ${i},${j}`;
        assert.equal(fg[j] === ".", ch === " ", at);
        assert.ok(fg[j] === "." || tones.has(fg[j]), at);
        if (bg[j] === ".") assert.equal(ink[j], ch, at);
        else {
          assert.equal(ch, "█", `${at}: a background only under a whole cell`);
          assert.ok(tones.has(bg[j]) && bg[j] !== "w" && bg[j] !== fg[j], `${at}: a second tone, and one with a 16-colour background`);
          assert.match(ink[j], /[▀-▟]/u, at);
        }
      });
    });
  }
  // The marks are flat as data: the ink is the plain art, no background, and only the three flat letters. Half blocks and whole cells only, so every pixel is square.
  for (const name of ["mark", "mini"]) {
    const art = SHADED_ART[name];
    assert.deepEqual(art.ink, art.plain, name);
    assert.match(art.bg.join(""), /^\.+$/, `${name}: no background`);
    assert.match(art.fg.join(""), /^[tow.]+$/, `${name}: three flat colours`);
    assert.match(art.plain.join(""), /^[ ▀▄█]+$/u, `${name}: half blocks and whole cells only`);
  }
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  for (const tier of ["hero", "lockup", "wordmark"] as const) {
    const plain = titleArt(tier, { version: "3.2.0" });
    for (const color of [true, "16", "256", "truecolor"] as const) {
      titleArt(tier, { version: "3.2.0", color }).forEach((l, i) => {
        const at = `${tier} ${color} row ${i}`;
        const cells = [...strip(l.text)];
        assert.equal(cells.length, [...plain[i].text].length, at);
        cells.forEach((ch, j) => assert.ok(ch === [...plain[i].text][j] || [...plain[i].text][j] === "█", `${at}: only a whole cell changes its character`));
        // Every run is one sequence then a reset, so a background never runs past its own cells or the line.
        const codes = l.text.match(/\x1b\[[0-9;]*m/g) ?? [];
        assert.equal(codes.length % 2, 0, at);
        codes.forEach((c, k) => assert.equal(c === "\x1b[0m", k % 2 === 1, `${at}: ${JSON.stringify(c)}`));
        assert.doesNotMatch(l.text, /\x1b\[[0-9;]*m *\x1b\[0m/, `${at}: an empty cell is never styled`);
        for (const c of codes) assert.doesNotMatch(c, /(?:^|[\[;])(?:4[0-9]|10[0-7])(?:;|m)/, `${at}: no background colour`);
        if (color === true || color === "16") assert.doesNotMatch(l.text, /[34]8;[25];/, `${at}: 16 colours only`);
        if (color === "256") assert.doesNotMatch(l.text, /[34]8;2;/, `${at}: no truecolor at 256`);
      });
    }
  }
  // The art is drawn FLAT: one teal for the orbit, the letters and their outline, one orange, one white. No highlight, no shadow, no background.
  const large = titleArt("hero", { version: "3.2.0", color: "truecolor" }).map((l) => l.text).join("\n");
  const colours = new Set([...large.matchAll(/\x1b\[([0-9;]+)m/g)].map((m) => m[1]).filter((c) => c !== "0"));
  assert.deepEqual([...colours].sort(), ["1;38;2;224;122;84", "1;38;2;231;231;234", "1;38;2;38;166;154"].sort());
  assert.ok(!large.includes("▔"), "no cap on the letters");
});

test("splash: drawn whole on the first frame, and it holds the screen for nothing once the first read is in", () => {
  const lines = 21;
  // No reveal: every line shows at once, so nothing paints in slowly.
  assert.equal(SPLASH_REVEAL_MS, 0);
  for (const elapsedMs of [0, 1, 300]) assert.equal(splashRevealed(lines, elapsedMs), lines);
  const opts = { width: 80, height: 24, version: "3.2.0", connecting: "x" };
  assert.deepEqual(renderSplash({ ...opts, elapsedMs: 0 }), renderSplash(opts), "the first frame is the whole splash");
  assert.equal(splashLineCount(opts), renderSplash(opts).filter(Boolean).length + 2, "every line counted, the blank ones too: at 80x24 the large mark now fits over the wordmark");
  const tall = { ...opts, width: 140, height: 40 };
  assert.equal(splashLineCount(tall), renderSplash(tall).filter(Boolean).length + 2, "the large mark over the wordmark: two blank lines");
  // The first read ends it at once; so does a key. Until then there is no timer.
  for (const elapsedMs of [0, 200, 900]) assert.equal(splashHoldMs({ elapsedMs, firstRead: true, lines }), 0);
  assert.equal(splashHoldMs({ elapsedMs: 100, firstRead: false, skipped: true, lines }), 0);
  assert.equal(splashHoldMs({ elapsedMs: 0, firstRead: false, lines }), Infinity, "no reveal step: the read ends it");
});

test("splash: only on a terminal, never for --once or --line, off with --no-splash or TANDEM_PANE_SPLASH=0", () => {
  assert.equal(splashWanted({ env: {}, terminal: true }), true);
  assert.equal(splashWanted({ env: { NO_COLOR: "1" }, terminal: true }), true, "NO_COLOR keeps it, without colour");
  assert.equal(splashWanted({ env: {}, terminal: false }), false, "not a terminal");
  assert.equal(splashWanted({ env: {}, terminal: true, once: true }), false);
  assert.equal(splashWanted({ env: {}, terminal: true, line: true }), false);
  assert.equal(splashWanted({ env: {}, terminal: true, noSplash: parsePaneArgs(["--no-splash"]).noSplash }), false);
  assert.equal(splashWanted({ env: { TANDEM_PANE_SPLASH: "0" }, terminal: true }), false);
  assert.equal(parsePaneArgs([]).noSplash, undefined);
  assert.equal(splashConnecting("http://127.0.0.1:7891/", { kind: "board", code: "SHOPCODE" }), "reading SHOPCODE at 127.0.0.1:7891");
  assert.equal(splashConnecting("http://127.0.0.1:7891", { kind: "list" }), "listing the boards at 127.0.0.1:7891");
});

// ── home ──

test("home: the title, what Tandem is, the menu with its keys and the bottom line fit 80x24, 120x40 and 200x60; the art shrinks on a small screen and the menu stays", () => {
  const boards = [
    { code: "GARD1234", name: "Garden planner" },
    { code: "KITC3456", name: "Kitchen remodel" },
  ];
  const info = { version: "3.2.0", host: "127.0.0.1:7891", server: "live" as const, folder: "~/work/shop" };
  const at = (width: number, height: number, color: false | "256" | "truecolor" = false) => renderHome({ width, height, color, boards, selected: 0, info });
  for (const [width, height] of [
    [80, 24],
    [120, 40],
    [200, 60],
  ]) {
    for (const color of [false, "256", "truecolor"] as const) {
      const lines = at(width, height, color);
      assert.equal(lines.length, height, `${width}x${height}`);
      for (const l of lines) assert.ok(visible(l) <= width, `too wide at ${width}: ${JSON.stringify(l)}`);
    }
    const text = at(width, height).join("\n");
    assert.match(text, /████████╗ {2}█████╗ {2}███╗ {3}██╗ ██████╗ {2}███████╗ ███╗ {3}███╗/, "the six-row wordmark");
    assert.match(text, /A shared task board that humans and AI agents co-edit in real time\./);
    assert.match(text, /▸ Garden planner {2}GARD1234 +1\n+ +Kitchen remodel {2}KITC3456 +2\n\n +All boards +b\n+ +New board +n\n+ +Your rules +r\n+ +Repos +v\n+ +Quit +q/);
    assert.match(text, /tandem-mcp 3\.2\.0 {2}· {2}127\.0\.0\.1:7891 {2}● live {2}· {2}~\/work\/shop/);
    assert.ok(!text.includes("\x1b"), "no colour: no escapes");
  }
  // 80x24: the small mark beside the wordmark; at 120x40 the large mark over it.
  assert.ok(!at(80, 24).join("\n").includes("    ▄▄▄█▀▀▀ ▄███▄"));
  assert.ok(at(120, 40).join("\n").includes("    ▄▄▄█▀▀▀ ▄███▄"));
  // A smaller screen: the three-row wordmark; a short one: one line. Every row of the menu still shows.
  for (const [w, h, title] of [
    // One row more than before the Repos row joined the menu.
    [50, 17, /▀▀█▀▀ {2}▄▀▀▀▄ {2}█▄ {2}█/],
    [50, 12, /○╱● {2}Tandem {2}3\.2\.0/],
  ] as const) {
    const small = at(w, h).join("\n");
    assert.match(small, title, `${w}x${h}`);
    for (const key of ["1", "2", "b", "n", "r", "v", "q"]) assert.match(small, new RegExp(` ${key}\\n`), `${w}x${h}: ${key}`);
  }
  // Questions waiting: one line in the accent, and the key that shows them.
  assert.match(renderHome({ width: 80, height: 24, color: false, boards, selected: 0, info, questions: 2 }).join("\n"), /2 questions wait on you {2}· {2}w shows them/);
  // The board on screen says so; the selection marks its row.
  assert.match(renderHome({ width: 80, height: 24, color: false, boards, selected: 1, info, current: "KITC3456" }).join("\n"), /▸ Kitchen remodel {2}KITC3456 {2}on screen +2/);
});

test("the live screen erases the rest of a row only after a line narrower than the screen: a full-width line keeps its last column", () => {
  const full = "╭─ Board ─╮";
  const [wide, narrow] = frameRows([full, "short"], visible(full));
  assert.equal(wide, `\x1b[1;1H${full}\x1b[0m`, "no erase after a line that fills the row: it would wipe the corner");
  assert.equal(narrow, "\x1b[2;1Hshort\x1b[0m\x1b[K", "a shorter line clears what was after it");
});

// ── the Fleet ───────────────────────────────────────────────────────────────

const PANE_FLEET_NOW = Date.parse(NOW);
const paneFleetAgo = (min: number) => new Date(PANE_FLEET_NOW - min * 60_000).toISOString();
const PANE_FLEET_SPIN = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;
const paneFleetStrip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** A planner (holding the queue open unless `waiting` is false) and three executors each holding a claim; `stalled` names the ones past their lease. */
function paneFleetState(o: { stalled?: string[]; waiting?: boolean } = {}): PaneState {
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

/** The rows and columns of the card whose top border names `name`, in stripped lines. */
function paneFleetCard(lines: string[], name: string): { top: number; bottom: number; left: number; right: number } {
  const top = lines.findIndex((l) => l.includes(name) && l.includes("╭"));
  const at = lines[top].indexOf(name);
  const left = lines[top].lastIndexOf("╭", at);
  const right = lines[top].indexOf("╮", at);
  let bottom = top + 1;
  while (lines[bottom][left] !== "╰") bottom++;
  return { top, bottom, left, right };
}

// 119 columns: the widest one-column screen (from 120 the Fleet has its own column, below).
test("Fleet: a planner and three executors are one wide card beside a grid at 119 columns and stacked at 80; no line wider than the screen", () => {
  const state = paneFleetState();
  const ui = { ...withState(initialUi(), state), section: "working" as const };
  const wide = renderFrame(state, ui, { width: 119, height: 40, color: "truecolor", frames: true, now: PANE_FLEET_NOW });
  const narrow = renderFrame(state, ui, { width: 80, height: 40, color: "truecolor", frames: true, now: PANE_FLEET_NOW });
  for (const [w, lines] of [[119, wide], [80, narrow]] as const) for (const l of lines) assert.ok(visible(l) <= w, `${w}: too wide (${visible(l)}): ${JSON.stringify(l)}`);

  const w = wide.map(paneFleetStrip);
  const planner = paneFleetCard(w, "fleet-planner");
  const alpha = paneFleetCard(w, "fleet-alpha");
  const bravo = paneFleetCard(w, "fleet-bravo");
  const charlie = paneFleetCard(w, "fleet-charlie");
  assert.equal(planner.left, 2, "the planner's card is on the left, inside the Fleet's frame");
  assert.ok(planner.right - planner.left > 0.4 * 115, "and wide");
  assert.equal(alpha.top, planner.top, "the grid starts beside it");
  assert.equal(bravo.top, alpha.top, "two cards a row");
  assert.ok(alpha.left > planner.right && bravo.left > alpha.right);
  assert.equal(charlie.left, alpha.left, "the third under the first");
  assert.equal(charlie.top, alpha.bottom + 1);
  assert.equal(planner.bottom, charlie.bottom, "the planner's card as tall as the grid");
  assert.ok(!w.join("\n").includes("fleet-ghost"), "an agent silent for days gets no card");

  const n = narrow.map(paneFleetStrip);
  const cards = ["fleet-planner", "fleet-alpha", "fleet-bravo", "fleet-charlie"].map((name) => paneFleetCard(n, name));
  for (const c of cards) assert.equal(c.left, 2, "one card per row, the full width");
  assert.deepEqual(
    cards.map((c) => c.bottom - c.top - 1),
    [3, 3, 3, 3],
    "3 lines each"
  );
  assert.ok(cards.every((c, i) => i === 0 || c.top > cards[i - 1].bottom), "stacked, the planner first");
});

test("Fleet: a fact from the socket lands on its agent's card and on no other", () => {
  const state = paneFleetState();
  const log = createFleetLog();
  log.read(state.fleet!.events, PANE_FLEET_NOW - 60_000);
  const draw = () =>
    renderPane(state, { width: 140, height: 40, color: false, frames: true, now: PANE_FLEET_NOW, fleet: { events: log.events(), arrivals: log.arrivals() } });
  const before = draw();
  const fact = fleetEventOfMessage(
    JSON.stringify({ type: "activity", action: "contended", actor: "fleet-bravo", at: new Date(PANE_FLEET_NOW - 500).toISOString(), actionId: "ft-1", actionType: "task", ticketId: "TDM-1" })
  );
  assert.ok(fact && log.live(fact, PANE_FLEET_NOW - 500));
  assert.equal(log.live(fact, PANE_FLEET_NOW), false, "the same fact twice is one line");
  const after = draw();
  const card = paneFleetCard(after, "fleet-bravo");
  assert.ok(after.slice(card.top, card.bottom).some((l) => l.slice(card.left, card.right).includes("claimed: false")), "on bravo's card, newest at the bottom");
  let changed = 0;
  for (let i = 0; i < after.length; i++) {
    // The Fleet's heading counts the refusal, and the header's activity strip the fact: those rows are not a card.
    if (i === 0 || /╭─ (▸ )?Fleet /.test(after[i])) continue;
    for (let j = 0; j < Math.max(after[i].length, before[i].length); j++) {
      if (after[i][j] === before[i][j]) continue;
      changed++;
      assert.ok(i > card.top && i < card.bottom && j > card.left && j < card.right, `row ${i} col ${j} changed outside bravo's card: ${after[i]}`);
    }
  }
  assert.ok(changed > 0);
});

test("Fleet: a stalled agent's card is dimmed and says stalled; a live one has a spinner", () => {
  const card = (state: PaneState) => {
    const raw = renderPane(state, { width: 140, height: 40, color: "16", frames: true, now: PANE_FLEET_NOW });
    const c = paneFleetCard(raw.map(paneFleetStrip), "fleet-bravo");
    return { top: raw[c.top], body: raw.slice(c.top + 1, c.bottom).map(paneFleetStrip).map((l) => l.slice(c.left, c.right)).join("\n") };
  };
  const live = card(paneFleetState());
  const stalled = card(paneFleetState({ stalled: ["fleet-bravo"] }));
  assert.match(live.body, PANE_FLEET_SPIN);
  assert.doesNotMatch(stalled.body, PANE_FLEET_SPIN);
  assert.ok(paneFleetStrip(stalled.top).includes("stalled") && !paneFleetStrip(live.top).includes("stalled"));
  assert.ok(stalled.top.includes("\x1b[2m●"), "the stalled card's dot is dim");
  assert.ok(!live.top.includes("\x1b[2m●"));
});

test("Fleet: no animation timer when no agent is live and nothing is settling", () => {
  const now = PANE_FLEET_NOW;
  assert.equal(fleetNeedsTick({ spinners: 0, arrivals: [], now }), false);
  assert.equal(fleetNeedsTick({ spinners: 0, arrivals: [0, now - FLEET_SETTLE_MS], now }), false, "history and settled lines do not tick");
  assert.equal(fleetNeedsTick({ spinners: 0, arrivals: [now - 400], now }), true, "a line still settling does");
  assert.equal(fleetNeedsTick({ spinners: 1, arrivals: [], now }), true, "a spinner on screen does");
  const layoutOf = (state: PaneState) => {
    const layout = {};
    renderPane(state, { width: 140, height: 40, color: false, frames: true, now, layout });
    return layout;
  };
  assert.deepEqual(layoutOf(paneFleetState({ stalled: ["fleet-alpha", "fleet-bravo", "fleet-charlie"], waiting: false })), {}, "every claim stalled, nobody waiting: no timer");
  assert.deepEqual(layoutOf(paneFleetState()), { fleetTick: true });
});

// ── state changes landing ──

test("a marked row: its marker against the right edge in the new state's colour, then it settles back; a frame timer only while it is marked", () => {
  const state = paneRenderBoard();
  const now = Date.parse(NOW);
  const draw = (at: number, color: false | "16" = false) => {
    const layout: { fleetTick?: boolean } = {};
    const lines = renderPane(state, { width: 100, height: 60, section: "board", color, now, layout, flashes: new Map([["t-34", { marker: "approved", state: "approved", at }]]) });
    return { row: lines.find((l) => l.includes("TDM-34"))!, layout };
  };
  const marked = draw(now - 300);
  const settled = draw(now - 1600);
  assert.match(marked.row, /TDM-34 {2}● approved +Reject a ticket with a reason +approved$/);
  assert.equal(visible(marked.row), 100, "the marker at the right edge");
  assert.ok(!settled.row.trimEnd().endsWith("reason approved") && settled.row.trimEnd().endsWith("Reject a ticket with a reason"));
  assert.notEqual(marked.row, settled.row);
  assert.ok(draw(now - 300, "16").row.includes("\x1b[34mReject a ticket with a reason\x1b[0m"), "the title in the state's colour");
  assert.deepEqual([marked.layout.fleetTick, settled.layout.fleetTick], [true, undefined]);
});

test("the activity strip: the last minute in 5-second buckets, fixed to the clock; it wakes the screen only while it shows something", () => {
  const now = Date.parse(NOW) + 2_000; // 2 s into a bucket
  const s = activityStrip([now - 1_000, now - 1_500, now - 4_000, now - 9_000, now - 56_000, now - 70_000, now + 300], now);
  assert.equal(s.cells.length, 12);
  // The newest bucket holds now-1.0, now-1.5 and the one a little ahead; now-4 and now-9 are one bucket each
  // before it; now-56 is the oldest bucket and now-70 is out.
  assert.deepEqual(s.cells, [1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 3]);
  assert.equal(s.wakeInMs, ACTIVITY_CELL_MS - 2_000, "the next bucket boundary");
  assert.deepEqual(activityStrip([now - 61_000], now), { cells: new Array(12).fill(0) }, "empty: no wake");
  const state = paneRenderBoard();
  const bar = headerBar(state, { width: 140, feed: "live", activity: s.cells });
  assert.ok(bar.includes("▂▁▁▁▁▁▁▁▁▂▂▄  ● live"), bar);
  // On a narrow screen the strip goes first.
  assert.ok(!headerBar(state, { width: 80, feed: "live", activity: s.cells }).includes("▁"));
  // The live screen draws it from the Fleet's facts and asks for the next bucket; with none, no timer.
  const layoutOf = (at: number) => {
    const layout: { wakeInMs?: number } = {};
    const fact = { key: "k", verb: "claimed" as const, actor: "w", at, actionId: "t-34", kind: "task" as const };
    renderPane(state, { width: 140, height: 40, color: false, frames: true, now, layout, fleet: { events: [fact] } });
    return layout.wakeInMs;
  };
  assert.equal(layoutOf(now - 1_000), ACTIVITY_CELL_MS - 2_000);
  assert.equal(layoutOf(now - 120_000), undefined);
});

test("a folded finished epic says when it drained and what it delivered, or no summary; the Board heading names the oldest open ticket", () => {
  const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();
  const base = paneRenderBoard();
  const [gate, board, plan] = base.tickets!.epics;
  const aged = board.tickets.map((t, i) => ({ ...t, createdAt: ago(60 * 24 * 3 - i * 60) }));
  const summary = "Shipped the decision gate: the rules file, the landing check and the pane cards.\nFollow-ups are filed.";
  const state = (withSummary: boolean): PaneState => ({
    ...base,
    epics: [...base.epics, { id: "e-pane", title: "Terminal pane", state: "approved", counts: { done: 1 }, drained: true }],
    tickets: {
      epics: [
        { ...gate, drainedAt: ago(60 * 24 * 2), ...(withSummary ? { summary } : {}) },
        { id: "e-pane", title: "Terminal pane", state: "approved", tickets: [paneRenderTicket(50, "done", "Pane", "e-pane")], drainedAt: ago(300) },
        { ...board, tickets: aged },
        plan,
      ],
      loose: [],
    },
  });
  for (const width of [80, 140]) {
    const lines = renderPane(state(true), { width, section: "board", color: false, now: NOW });
    for (const l of lines) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${l}`);
    const text = lines.join("\n");
    // TDM-31 is done; TDM-32 is the oldest of the open ones, created 3d less an hour ago.
    assert.match(text, /▸ Board {2}4 epics · 5\/12 tickets done · 1 stalled · oldest open TDM-32 2d/);
    const folded = lines.find((l) => l.includes("Decision gate"))!;
    assert.match(folded, /▹ Decision gate {2}approved {2}3\/3 {2}drained 2d ago · Shipped the decision gate/, "one line: when, then the summary's first line");
    assert.doesNotMatch(text, /Follow-ups are filed/, "only the first line while folded");
    assert.match(text, /▹ Terminal pane {2}approved {2}1\/1 {2}drained 5h ago · no summary/);
  }
  // Without a summary the folded line says so.
  assert.match(renderPane(state(false), { width: 80, section: "board", color: false, now: NOW }).join("\n"), /▹ Decision gate {2}approved {2}3\/3 {2}drained 2d ago · no summary/);
  // Unfolded (the selection on it): the whole summary under its counts.
  const s = state(true);
  let ui = reduceKey(withState(initialUi(), s), { name: "tab" }).ui;
  // The finished epics are listed after the open ones: down to it.
  for (let i = 0; i < 24 && ui.boardKey !== "epic:e-gate"; i++) ui = reduceKey(ui, { name: "j" }).ui;
  const open = renderFrame(s, ui, { width: 80, height: 30, color: false, now: Date.parse(NOW) }).join("\n");
  assert.match(open, /▾ Decision gate/);
  assert.match(open, /3 done · drained 2d ago/);
  assert.match(open, /Follow-ups are filed\./, "unfolded, the summary in full");
  // No ticket open: no oldest part.
  const empty = paneRenderBoard({ tickets: { epics: [gate], loose: [] } });
  assert.doesNotMatch(renderPane(empty, { width: 80, section: "board", color: false, now: NOW }).join("\n"), /oldest open/);
});
