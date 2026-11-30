/**
 * The pane's rendering: a fixed PaneState in, lines out. No terminal, no files,
 * no clock (`now` is passed in).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { firstSentence, renderLine, renderPane } from "../src/pane/render.js";
import type { PaneState, PaneWorkingRow } from "../src/pane/state.js";
import type { DecisionQuestion } from "../src/vcs.js";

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

test("a short screen keeps the heading, what is new and the choices, and Working and Recent shrink to their headings", () => {
  const lines = renderPane(paneRenderResend(), { width: 62, height: 34, color: false, now: NOW });
  assert.ok(lines.length <= 34, `${lines.length} lines`);
  const text = lines.join("\n");
  for (const part of ["DECISION 1 of 1", "WHAT IS NEW", "y  ALLOW", "n  DENY", "enter  YOUR WORDS"]) assert.ok(text.includes(part), part);
  assert.match(text, /\n {2}Working {2}1 working · 1 stalled\n {2}Recent {2}3 rule fires$/);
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
