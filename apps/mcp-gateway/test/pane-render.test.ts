/**
 * The pane's rendering: a fixed PaneState in, lines out. No terminal, no files,
 * no clock (`now` is passed in).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderLine, renderPane } from "../src/pane/render.js";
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
    ticket: { taskId: `task-${id}`, ticketId, title },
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
        paneRenderQuestion("q-1a2b3c4d", "TDM-7", "Add billing", "new dependency stripe (package.json)", {
          reason: "Wired the checkout page to Stripe Checkout because the ticket asks for card payments and the repo has no payment library yet",
          has: [],
        }),
        paneRenderQuestion("q-5e6f7a8b", "TDM-9", "Send receipts", "new env var POSTMARK_TOKEN (src/mail.ts:12)", {
          reason: "Receipts go out through Postmark",
          has: ["SENDGRID_KEY"],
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
  test(`at width ${width}: lines fit, the selected question opens, the stalled claim is marked`, () => {
    const state = paneRenderState();
    const plain = renderPane(state, { width, color: false, now: NOW });
    const colored = renderPane(state, { width, color: true, now: NOW });

    for (const l of plain) assert.ok(visible(l) <= width, `too wide (${visible(l)}): ${JSON.stringify(l)}`);
    for (const l of colored) assert.ok(visible(l) <= width, `too wide in color (${visible(l)}): ${JSON.stringify(l)}`);
    assert.ok(!plain.join("\n").includes("\x1b"), "color: false has no escape bytes");
    assert.ok(colored.some((l) => l.length > width), "escapes in color output are present and not counted");

    const text = plain.join("\n");
    assert.match(text, /Agent +Wired the checkout/, "the selected (first) question shows its reason");
    assert.ok(!text.includes("Postmark"), "the other question stays one row");
    assert.ok(!text.includes("Repo has"), "an empty `has` is not printed");
    const stalledRow = plain.find((l) => l.includes("TDM-12"));
    assert.match(stalledRow ?? "", /stalled/);
    assert.ok(!/stalled/.test(plain.find((l) => l.includes("TDM-11")) ?? ""), "the live claim is not marked");

    const second = renderPane(state, { width, selected: 1, color: false, now: NOW }).join("\n");
    assert.match(second, /Postmark/);
    assert.match(second, /Repo has +SENDGRID_KEY/);
    assert.ok(!second.includes("Wired the checkout"));
  });

  test(`at width ${width}: offline shows the banner and keeps the questions`, () => {
    const state = paneRenderState({ canvas: null, offline: true, boardError: "Nothing is listening on http://127.0.0.1:7891.", working: [] });
    const lines = renderPane(state, { width, color: false, now: NOW });
    for (const l of lines) assert.ok(visible(l) <= width, `too wide: ${JSON.stringify(l)}`);
    assert.match(lines.join("\n"), /OFFLINE {2}Nothing is listening/);
    assert.ok(lines.some((l) => l.includes("q-1a2b3c4d")) && lines.some((l) => l.includes("q-5e6f7a8b")));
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
  assert.equal(renderLine(busy), "2 waiting on you · 3 working · 1 stalled");

  const idle = paneRenderState({ waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 }, working: [], fires: [] });
  assert.equal(renderLine(idle), "");
  assert.match(renderPane(idle, { width: 60 }).join("\n"), /Watching Shop \(SHOPCODE\)/, "the empty pane says what it watches");
});
