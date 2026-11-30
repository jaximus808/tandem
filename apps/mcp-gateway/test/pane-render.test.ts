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
    assert.match(text, /1 of 2 +TDM-7 +shop/, "n of m, the ticket, the repo's folder name");
    // A card line that wraps continues on the next "│ " line.
    assert.match(text.replace(/\n {2}│ +/g, " "), /Add billing wants a new dependency and a new secret\./);
    assert.match(text, /1 +dependency +stripe +package\.json/);
    assert.match(text, /2 +secret +STRIPE_SECRET_KEY +\.env\.example:4/);
    assert.ok(text.includes("Agent said  Wired the checkout"), "the agent's reason");
    assert.ok(!text.includes("card payments"), "only its first sentence");
    assert.ok(!text.includes("POSTMARK_TOKEN"), "the other ticket is not on screen");
    assert.ok(!/Repo (already )?has/.test(text), "what the repo has is not on the card");
    const keys = plain.slice(plain.findIndex((l) => l.includes("y allow both")), plain.findIndex((l) => l.startsWith("  └ ")) + 1);
    assert.match(keys.join(" ").replace(/ +[│└] +/g, " · "), /y allow both · n deny both · enter answer in words · 1-2 pick one · ←\/→ flip$/, "the card ends with its keys, none cut");
    const stalledRow = plain.find((l) => l.includes("TDM-12"));
    assert.match(stalledRow ?? "", /stalled/);
    assert.ok(!/stalled/.test(plain.find((l) => l.includes("TDM-11")) ?? ""), "the live claim is not marked");

    const second = renderPane(state, { width, card: 1, color: false, now: NOW }).join("\n");
    assert.match(second, /2 of 2 +TDM-9/);
    assert.match(second, /Send receipts wants a new secret\./);
    assert.match(second, /POSTMARK_TOKEN +src\/mail\.ts:12/);
    assert.ok(!second.includes("STRIPE_SECRET_KEY") && !second.includes("Wired the checkout"));
    // At a narrow width the keys go on as many lines as they need; read them as one.
    assert.match(second.replace(/\n {2}[│└] /g, " · "), /y allow · n deny · enter answer in words · ←\/→ flip/, "one line: no number keys");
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

test("a picked line, and a pane where answering is off, say so on the key line", () => {
  const picked = renderPane(paneRenderState(), { width: 100, picked: 1, color: false, now: NOW });
  assert.match(picked.find((l) => l.includes("STRIPE_SECRET_KEY")) ?? "", /› 2/);
  assert.ok(picked.some((l) => l.includes("y allow STRIPE_SECRET_KEY · n deny it · enter answer in words · esc back to both")));
  const off = renderPane(paneRenderState(), { width: 100, answerBlocked: "stdin is not a terminal", color: false, now: NOW }).join("\n");
  assert.match(off, /answering off: stdin is not a terminal · ←\/→ flip/);
  assert.ok(!off.includes("y allow"));
});
