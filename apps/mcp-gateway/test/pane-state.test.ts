/**
 * The pane's data layer: one read of the board, the open questions and the
 * rule fires. A fake fetch stands in for the API (no network, never :7891), and
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { renderLine, renderPane } from "../src/pane/render.js";
import { findCanvasCode, loadPaneState, loadTicket } from "../src/pane/state.js";
import { firesPath, writeQuestions, type DecisionQuestion } from "../src/vcs.js";

const CODE = "PANECODE";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A temp dir with TANDEM_DECISIONS inside it, one open question and one answered one. */
function decisionsEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-state-")));
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  const q = (id: string, status: DecisionQuestion["status"]): DecisionQuestion => ({
    id,
    key: `k-${id}`,
    status,
    question: `May TDM-1 add stripe? (${id})`,
    repo: "/work/shop",
    branch: "tandem/shop",
    ticket: { taskId: "task-1", ticketId: "TDM-1", title: "Add billing" },
    about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
    askedAt: "2026-11-01T00:00:00Z",
  });
  writeQuestions({ questions: [q("q-open", "open"), q("q-done", "answered")] }, env);
  const fires = Array.from({ length: 25 }, (_, i) =>
    JSON.stringify({ at: `2026-11-01T00:00:${String(i).padStart(2, "0")}Z`, ruleId: `r-${i}`, verdict: "deny", repo: "/work/shop", taskId: "t" })
  );
  fs.writeFileSync(firesPath(env), `${fires.join("\n")}\n`);
  return { root, env };
}

/** Serve the reads connect + board_status make, from a fixed board. */
function installBoard() {
  const real = globalThis.fetch;
  const now = Date.now();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") {
      return json({ token: "t", canvasId: "canvas-1", canvasName: "Shop", canvasCode: CODE });
    }
    if (url.pathname === "/api/canvas/epics") {
      return json({
        epics: [
          { id: "e-1", title: "Billing", state: "approved", tasks: { total: 3, byState: { executing: 1, approved: 1, done: 1 } }, done: [], drained: false, summaryNeeded: false },
          { id: "e-2", title: "Search", state: "proposed", tasks: { total: 2, byState: { proposed: 2 } }, done: [], drained: false, summaryNeeded: false },
        ],
      });
    }
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return json({ actions: [] });
      return json({
        actions: [
          {
            id: "t-1",
            ticketId: "TDM-1",
            state: "executing",
            claimedBy: "worker-a",
            claimedAt: new Date(now - 40 * 60_000).toISOString(),
            payload: { title: "Add billing", epicId: "e-1", progress: [{ at: new Date(now).toISOString(), note: "wired checkout" }] },
          },
          { id: "t-2", ticketId: "TDM-2", state: "proposed", payload: { title: "Index", epicId: "e-2" } },
          { id: "t-3", ticketId: "TDM-3", state: "proposed", payload: { title: "Query", epicId: "e-2" } },
        ],
      });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return () => (globalThis.fetch = real);
}

test("the board answer maps through to working and the waiting counts", async () => {
  const { root, env } = decisionsEnv();
  const restore = installBoard();
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.equal(state.offline, false);
    assert.deepEqual(state.canvas, { name: "Shop", code: CODE, url: `http://api.test/c/${CODE}` });
    assert.deepEqual(state.working, [
      { taskId: "t-1", ticketId: "TDM-1", title: "Add billing", holder: "worker-a", minutesHeld: 40, lastProgress: "wired checkout", stalled: true },
    ]);
    assert.equal(state.waitingOnYou.proposedEpics, 1);
    assert.equal(state.waitingOnYou.proposedTasks, 2);
    assert.deepEqual(state.waitingOnYou.questions.map((q) => q.id), ["q-open"], "only open questions");
    assert.deepEqual(state.epics.map((e) => [e.title, e.state, e.counts]), [
      ["Billing", "approved", { executing: 1, approved: 1, done: 1 }],
      ["Search", "proposed", { proposed: 2 }],
    ]);
    assert.equal(state.fires.length, 20, "the newest 20 fires");
    assert.equal(state.fires.at(-1)?.ruleId, "r-24");
    assert.equal(state.fires[0].ruleId, "r-5");
  } finally {
    restore();
  }
});

test("with the server unreachable the state is offline and still lists the open question", async () => {
  const { root, env } = decisionsEnv();
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as typeof globalThis.fetch;
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.equal(state.offline, true);
    assert.match(state.boardError ?? "", /Nothing is listening/);
    assert.equal(state.canvas, null);
    assert.equal(state.code, CODE);
    assert.deepEqual(state.waitingOnYou.questions.map((q) => q.id), ["q-open"]);
  } finally {
    globalThis.fetch = real;
  }
});

test("a .mcp.json two directories above cwd supplies the code", async () => {
  const { root, env } = decisionsEnv();
  const cwd = path.join(root, "proj", "a", "b");
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(root, "proj", ".mcp.json");
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { tandem: { command: "npx", env: { TANDEM_CANVAS_CODE: CODE } } } }));
  // A nearer .mcp.json with no tandem entry does not stop the walk.
  fs.writeFileSync(path.join(root, "proj", "a", ".mcp.json"), JSON.stringify({ mcpServers: { other: {} } }));

  assert.deepEqual(findCanvasCode(cwd), { code: CODE, file });

  const restore = installBoard();
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd });
    assert.deepEqual(state.codeSource, { kind: "mcp.json", file });
    assert.equal(state.canvas?.code, CODE);
  } finally {
    restore();
  }

  // No code anywhere: questions and fires only, and not offline.
  const bare = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root });
  assert.equal(bare.code, null);
  assert.equal(bare.offline, false);
  assert.equal(bare.waitingOnYou.questions.length, 1);
});

/** A rules file with two deny rules, one allow rule and one retired rule, and fires for them. */
function paneStateRulesEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-rules-")));
  const env = { TANDEM_DECISIONS: path.join(root, "decisions.json") };
  const rule = (id: string, verdict: string, say: string, scope: object | undefined, match: object, at: string) => ({
    id,
    say,
    verdict,
    ...(scope ? { scope } : {}),
    match,
    example: "x",
    provenance: { by: "owner", at, ticket: "TDM-9" },
  });
  fs.writeFileSync(
    env.TANDEM_DECISIONS,
    JSON.stringify({
      rules: [
        rule("allow-resend", "allow", "Allow the dependency resend in notes-31.", { repos: ["/work/notes-31"] }, { deps: ["resend"] }, "2026-11-29T10:00:00Z"),
        rule("factory-sdk", "deny", "Use the Factory SDK, not the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, "2026-11-20T10:00:00Z"),
        rule("deny-token", "deny", "Do not add the env var AWS_SESSION_TOKEN in notes-23.", { repos: ["/work/notes-23"], paths: [".env.example"] }, { env: ["AWS_SESSION_TOKEN"] }, "2026-11-28T10:00:00Z"),
      ],
      retired: [{ ...rule("allow-key", "allow", "Allow the env var AWS_SECRET_ACCESS_KEY in notes-23.", { repos: ["/work/notes-23"] }, { env: ["X"] }, "2026-11-27T10:00:00Z"), retiredAt: "2026-11-28" }],
    })
  );
  const fire = (s: number, ruleId: string, verdict: string, n: number) =>
    JSON.stringify({ at: `2026-11-29T00:00:${String(s).padStart(2, "0")}Z`, ruleId, verdict, repo: "/work/notes-23", taskId: `t-${n}`, ticketId: `TDM-${n}` });
  // The factory-sdk fires are the oldest: past the newest 20 the pane carries, and still counted.
  const lines = [fire(0, "factory-sdk", "deny", 3), fire(1, "factory-sdk", "deny", 4)];
  for (let i = 0; i < 22; i++) lines.push(fire(2 + i, "deny-token", "deny", 5));
  lines.push(fire(30, "allow-resend", "allow", 31));
  fs.writeFileSync(firesPath(env), `${lines.join("\n")}\n`);
  return { root, env };
}

test("the rules: each one's sentence, scope words and hits from every fire, deny first and newest first, retired kept apart", async () => {
  const { root, env } = paneStateRulesEnv();
  const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root });
  assert.equal(state.fires.length, 20, "the fires shown are still the newest 20");
  const rules = state.rules.active;
  assert.deepEqual(rules.map((r) => r.id), ["deny-token", "factory-sdk", "allow-resend"], "deny before allow; the newer deny first");
  assert.deepEqual(
    rules.map((r) => [r.say, r.scope, r.hits]),
    [
      ["Do not add the env var AWS_SESSION_TOKEN in notes-23.", ".env.example in notes-23", 22],
      ["Use the Factory SDK, not the Claude API.", undefined, 2],
      ["Allow the dependency resend in notes-31.", "notes-31", 1],
    ]
  );
  assert.deepEqual(rules[1].matches, ["adding @anthropic-ai/sdk to a manifest"]);
  assert.equal(rules[1].lastFire?.ticketId, "TDM-4", "the newest fire, though it is older than the newest 20");
  const [{ rule: retiredRule, ...retired }] = state.rules.retired;
  assert.deepEqual(state.rules.retired.length, 1);
  assert.deepEqual(retired, { id: "allow-key", verdict: "allow", say: "Allow the env var AWS_SECRET_ACCESS_KEY in notes-23.", scope: "notes-23", retiredAt: "2026-11-28" });
  assert.deepEqual([retiredRule?.id, retiredRule?.matches], ["allow-key", ["the env var X in any added line"]], "a retired rule keeps all of it, for its full view");
  assert.deepEqual(state.problems, []);
});

test("a malformed rules file is a problem naming the bad rule, is never rewritten, and the pane still draws", async () => {
  const { root, env } = paneStateRulesEnv();
  const bad = JSON.stringify({ rules: [{ id: "broken-rule", say: "Hm.", verdict: "maybe", match: { deps: ["x"] }, example: "x" }] });
  fs.writeFileSync(env.TANDEM_DECISIONS, bad);
  const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root });
  assert.equal(state.problems.length, 1);
  assert.match(state.problems[0], /rule "broken-rule": "verdict" must be deny, ask or allow.*Every landing is refused until the rules file is fixed/);
  assert.deepEqual(state.rules.active, []);
  assert.ok(state.rules.error);
  assert.equal(fs.readFileSync(env.TANDEM_DECISIONS, "utf8"), bad, "the file is left exactly as it was");
  const screen = renderPane(state, { width: 60, section: "rules" }).join("\n");
  // Wrapped lines are joined before matching: where the wrap falls depends on how long the temp dir's path is (short on Linux, long on macOS).
  assert.match(screen.slice(0, screen.indexOf("Waiting on you")).replace(/\n +/g, " "), /\n! [^]*rule "broken-rule"/, "the problem at the top, wrapped, the bad rule named");
  assert.match(screen.replace(/\n +/g, " "), /Your rules {2}cannot be read The rules file cannot be read, so every landing is refused until it is fixed/);
});

// ── every ticket on the board, and one read in full ─────────────────────────

/** A board with two epics, a loose ticket and one whose epic is gone; counts the requests. */
function installTicketBoard() {
  const real = globalThis.fetch;
  const now = Date.now();
  const requests: string[] = [];
  const task = (n: number, state: string, epicId: string | undefined, extra: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
    id: `t-${n}`,
    ticketId: `TDM-${n}`,
    ticket: n,
    state,
    payload: { title: `Ticket ${n}`, assignee: "agent", ...(epicId ? { epicId } : {}), ...payload },
    ...extra,
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "canvas-1", canvasName: "Shop", canvasCode: CODE });
    if (url.pathname === "/api/canvas/epics") {
      return json({
        epics: [
          { id: "e-1", title: "Billing", state: "approved", tasks: { total: 3, byState: { done: 1, executing: 1, failed: 1 } }, done: [], drained: false, summaryNeeded: false },
          { id: "e-2", title: "Search", state: "proposed", tasks: { total: 2, byState: { proposed: 2 } }, done: [], drained: false, summaryNeeded: false },
        ],
      });
    }
    if (url.pathname === "/api/canvas/actions" && url.searchParams.get("type") === "epic") return json({ actions: [] });
    if (url.pathname === "/api/canvas/actions") {
      // Listed out of ticket order, as a server may.
      return json({
        actions: [
          task(12, "proposed", "e-2", {}, { requiresApproval: true }),
          task(3, "failed", "e-1"),
          task(2, "executing", "e-1", { claimedBy: "worker-a", claimedAt: new Date(now - 7 * 60_000).toISOString() }, {
            body: "Surface: x. Show 'Done when' or 'no done condition'.\n\nDone when the checkout page charges a card.\nCheck: `pnpm test`",
            progress: [{ at: new Date(now).toISOString(), agent: "worker-a", note: "wired checkout" }],
          }),
          task(1, "done", "e-1", { result: "\n  Billing landed in a1b2c3.\nFiles: billing.ts" }),
          task(11, "proposed", "e-2"),
          task(7, "approved", undefined),
          task(5, "blocked", "e-gone"),
        ],
      });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return { requests, restore: () => (globalThis.fetch = real) };
}

test("every ticket maps through under its epic by ticket number, loose ones apart, in three requests", async () => {
  const { root, env } = decisionsEnv();
  const { requests, restore } = installTicketBoard();
  try {
    const gateway = new Gateway({ apiUrl: "http://api.test" });
    const state = await loadPaneState({ gateway, env, cwd: root, code: CODE });
    const shape = (rows: { ticketId?: string; state: string }[]) => rows.map((t) => `${t.ticketId} ${t.state}`);
    assert.deepEqual(state.tickets.epics.map((e) => [e.id, e.title, e.state, shape(e.tickets)]), [
      ["e-1", "Billing", "approved", ["TDM-1 done", "TDM-2 executing", "TDM-3 failed"]],
      ["e-2", "Search", "proposed", ["TDM-11 proposed", "TDM-12 proposed"]],
    ]);
    assert.deepEqual(shape(state.tickets.loose), ["TDM-5 blocked", "TDM-7 approved"], "an unknown state is kept; a missing epic's ticket is loose");
    const [done, executing, failed] = state.tickets.epics[0].tickets;
    assert.deepEqual(executing, {
      id: "t-2",
      ticketId: "TDM-2",
      title: "Ticket 2",
      state: "executing",
      epicId: "e-1",
      holder: "worker-a",
      minutesHeld: 7,
      stalled: false,
      hasCheck: true,
      check: "pnpm test",
      doneWhen: "Done when the checkout page charges a card.",
    });
    assert.equal(done.resultLine, "Billing landed in a1b2c3.");
    assert.equal(failed.hasCheck, false);
    assert.equal(failed.holder, undefined, "only an executing ticket has a holder");
    assert.equal(state.tickets.epics[1].tickets[1].requiresApproval, true);
    assert.equal(state.tickets.loose[0].epicId, "e-gone");
    // The waiting list is what it was: the proposed tickets outside a proposed epic (none here).
    assert.deepEqual(state.waitingOnYou.proposedTickets, []);
    assert.equal(state.waitingOnYou.proposedTasks, 2);

    // One board read, already connected: the task list once, the two epic reads, nothing per ticket.
    requests.length = 0;
    await loadPaneState({ gateway, env, cwd: root, code: CODE });
    // Every task in one read (the owner's todos are split from it), not the agent-only list board_status asks for.
    assert.deepEqual([...requests].sort(), [
      "/api/canvas/actions?type=epic",
      "/api/canvas/actions?type=task",
      "/api/canvas/epics",
    ]);
  } finally {
    restore();
  }
});

test("the owner's own todos come from the same read, by ticket number, and stay out of every agent count", async () => {
  const { root, env } = decisionsEnv();
  const real = globalThis.fetch;
  const requests: string[] = [];
  const task = (n: number, state: string, assignee: string | undefined, extra: Record<string, unknown> = {}) => ({
    id: `t-${n}`,
    ticketId: `TDM-${n}`,
    ticket: n,
    state,
    payload: { title: `Ticket ${n}`, ...(assignee ? { assignee } : {}) },
    ...extra,
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "canvas-1", canvasName: "Shop", canvasCode: CODE });
    if (url.pathname === "/api/canvas/epics") return json({ epics: [] });
    if (url.pathname === "/api/canvas/actions" && url.searchParams.get("type") === "epic") return json({ actions: [] });
    if (url.pathname === "/api/canvas/actions" && url.searchParams.get("type") === "task" && !url.searchParams.has("assignee")) {
      return json({
        actions: [
          task(9, "approved", "human"),
          task(3, "proposed", "agent"),
          task(4, "approved", undefined),
          task(8, "executing", "human", { claimedBy: "human", claimedAt: new Date().toISOString() }),
          task(5, "done", "human"),
          task(6, "proposed", "human"),
        ],
      });
    }
    throw new Error(`unexpected request: ${url.pathname}${url.search}`);
  }) as typeof globalThis.fetch;
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.deepEqual(state.todos?.map((t) => `${t.ticketId} ${t.state}${t.holder ? ` ${t.holder}` : ""}`), ["TDM-5 done", "TDM-6 proposed", "TDM-8 executing human", "TDM-9 approved"]);
    // An agent task is one that says agent, or nothing (from before the field).
    assert.deepEqual(state.tickets.loose.map((t) => t.ticketId), ["TDM-3", "TDM-4"]);
    assert.equal(state.waitingOnYou.proposedTasks, 1, "board_status counts the agent proposal only");
    // A proposed ticket assigned to the owner is one an agent proposed for him: it waits for his approval with the agents'.
    assert.deepEqual(state.waitingOnYou.proposedTickets?.map((t) => `${t.ticketId}${t.yours ? " yours" : ""}`), ["TDM-3", "TDM-6 yours"]);
    assert.deepEqual(state.working, [], "a todo the owner started is not an agent at work");
    assert.equal(renderLine(state), `${state.waitingOnYou.questions.length + 2} waiting on you`, "--line: the questions, the agent proposal and the todo proposed for the owner");
    assert.equal(requests.filter((r) => r.startsWith("/api/canvas/actions?type=task")).length, 1, "one task read for both");
  } finally {
    globalThis.fetch = real;
  }
});

test("offline: the ticket lists are empty and the local questions are still there", async () => {
  const { root, env } = decisionsEnv();
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  }) as typeof globalThis.fetch;
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    assert.equal(state.offline, true);
    assert.deepEqual(state.tickets, { epics: [], loose: [] });
    assert.deepEqual(state.waitingOnYou.questions.map((q) => q.id), ["q-open"]);
  } finally {
    globalThis.fetch = real;
  }
});

/** A fake gateway that answers one ticket read, or fails it. */
const ticketGateway = (answer: unknown) =>
  ({
    get: async (p: string) => {
      if (answer instanceof Error) throw answer;
      assert.equal(p, "/api/canvas/actions/TDM-4");
      return answer;
    },
  }) as unknown as Gateway;

test("loadTicket reads one ticket in full, progress newest first; a failed read is an error, not a throw", async () => {
  const got = await loadTicket(
    ticketGateway({
      action: {
        id: "t-4",
        ticketId: "TDM-4",
        state: "approved",
        proposedBy: "2f84",
        authoredBy: "agent:planner",
        approvedBy: "human",
        result: "",
        payload: {
          title: "Export",
          epicId: "e-1",
          body: "Surface: export.ts.\nDone when it exports.\nCheck: `pnpm exec tsx --test test/export.test.ts`",
          progress: [
            { at: "2026-11-29T10:00:00Z", agent: "worker-a", note: "first" },
            { at: "2026-11-29T11:00:00Z", agent: "worker-a", note: "second" },
          ],
          links: ["https://github.com/o/r/commit/abc"],
        },
      },
      epic: { id: "e-1", title: "Billing", state: "approved" },
      review: { outcome: "rework", reason: "The export drops the header.", by: "agent:reviewer", at: "2026-11-29T12:00:00Z", state: "approved" },
    }),
    "TDM-4"
  );
  assert.ok(got.ok);
  assert.equal(got.body, "Surface: export.ts.\nDone when it exports.\nCheck: `pnpm exec tsx --test test/export.test.ts`");
  assert.equal(got.check, "pnpm exec tsx --test test/export.test.ts");
  assert.deepEqual(got.progress.map((p) => p.note), ["second", "first"]);
  assert.deepEqual(got.progress[0], { at: "2026-11-29T11:00:00Z", by: "worker-a", note: "second" });
  assert.deepEqual(got.review, { outcome: "rework", reason: "The export drops the header.", by: "agent:reviewer", at: "2026-11-29T12:00:00Z" });
  assert.deepEqual(got.links, ["https://github.com/o/r/commit/abc"]);
  assert.deepEqual(got.epic, { id: "e-1", title: "Billing" });
  assert.deepEqual([got.proposedBy, got.approvedBy, got.result], ["agent:planner", "human", undefined]);

  const failed = await loadTicket(ticketGateway(new Error("404 task_not_found")), "TDM-4");
  // A 404 is a refusal: reading again answers the same, so the pane does not (reread.ts).
  assert.deepEqual(failed, { ok: false, id: "TDM-4", error: "404 task_not_found", refused: true });
});

test("loadTicket keeps the notes and items it links and its edit history, newest first; a ticket with neither has neither", async () => {
  const got = await loadTicket(
    ticketGateway({
      action: {
        id: "t-4",
        ticketId: "TDM-4",
        state: "approved",
        payload: {
          title: "Export",
          body: "Done when it exports.",
          linkedIds: ["n-1", "r-1"],
          audit: [
            { at: "2026-11-29T10:00:00Z", actor: "agent:planner", change: ["body"], fromState: "approved", toState: "proposed", reverted: true, summary: 'body: "Export rows" → "Export rows and headers"' },
            { at: "2026-11-29T11:00:00Z", actor: "human", change: ["state"], fromState: "executing", toState: "approved", reverted: false, summary: 'state: "executing" → "approved"' },
          ],
        },
      },
      linked: [
        { id: "n-1", kind: "note", body: "# Export format\nCSV with a header row." },
        { id: "r-1", kind: "roadmap", title: "Exports", body: "Every list can be exported.", status: "doing" },
      ],
    }),
    "TDM-4"
  );
  assert.ok(got.ok);
  assert.deepEqual(got.linked, [
    { id: "n-1", kind: "note", body: "# Export format\nCSV with a header row." },
    { id: "r-1", kind: "roadmap", title: "Exports", body: "Every list can be exported.", status: "doing" },
  ]);
  assert.deepEqual(got.audit, [
    { at: "2026-11-29T11:00:00Z", actor: "human", change: ["state"], fromState: "executing", toState: "approved", reverted: false, summary: 'state: "executing" → "approved"' },
    { at: "2026-11-29T10:00:00Z", actor: "agent:planner", change: ["body"], fromState: "approved", toState: "proposed", reverted: true, summary: 'body: "Export rows" → "Export rows and headers"' },
  ]);
  assert.equal(got.linksContext, true);

  const bare = await loadTicket(ticketGateway({ action: { id: "t-4", state: "approved", payload: { title: "Export", body: "x" } }, linked: [] }), "TDM-4");
  assert.ok(bare.ok);
  assert.equal("linked" in bare || "audit" in bare, false);
});

test("a finished epic keeps its summary and when it drained, from the epic list the board read already makes", async () => {
  const { root, env } = decisionsEnv();
  const real = globalThis.fetch;
  const requests: string[] = [];
  const task = (n: number, state: string, epicId: string, updatedAt: string) => ({
    id: `t-${n}`,
    ticketId: `TDM-${n}`,
    ticket: n,
    state,
    createdAt: "2026-11-20T09:00:00Z",
    updatedAt,
    payload: { title: `Ticket ${n}`, assignee: "agent", epicId },
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "canvas-1", canvasName: "Shop", canvasCode: CODE });
    if (url.pathname === "/api/canvas/epics") {
      return json({
        epics: [
          { id: "e-1", title: "Gate", state: "approved", tasks: { total: 2, byState: { done: 1, failed: 1 } }, done: [], drained: true, summaryNeeded: false, summary: "Shipped the gate." },
          { id: "e-2", title: "Pane", state: "approved", tasks: { total: 1, byState: { executing: 1 } }, done: [], drained: false, summaryNeeded: false },
          { id: "e-3", title: "Old idea", state: "rejected", tasks: { total: 0, byState: {} }, done: [], drained: false, summaryNeeded: false },
        ],
      });
    }
    if (url.pathname === "/api/canvas/actions" && url.searchParams.get("type") === "epic") {
      return json({
        actions: [
          { id: "e-1", type: "epic", state: "approved", updatedAt: "2026-11-21T00:00:00Z", payload: { title: "Gate", body: "The gate.", summary: "  Shipped the gate: rules, landing check, cards.\nFollow-ups in TDM-9.  " } },
          { id: "e-2", type: "epic", state: "approved", payload: { title: "Pane", body: "The pane." } },
          { id: "e-3", type: "epic", state: "rejected", updatedAt: "2026-11-25T08:00:00Z", payload: { title: "Old idea" } },
        ],
      });
    }
    if (url.pathname === "/api/canvas/actions") {
      return json({ actions: [task(1, "done", "e-1", "2026-11-27T10:00:00Z"), task(2, "failed", "e-1", "2026-11-28T15:30:00Z"), task(3, "executing", "e-2", "2026-11-29T11:00:00Z")] });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  try {
    const state = await loadPaneState({ gateway: new Gateway({ apiUrl: "http://api.test" }), env, cwd: root, code: CODE });
    const [gate, pane, old] = state.tickets.epics;
    assert.equal(gate.summary, "Shipped the gate: rules, landing check, cards.\nFollow-ups in TDM-9.", "the whole summary, trimmed");
    assert.equal(gate.drainedAt, "2026-11-28T15:30:00.000Z", "the newest update among its tickets, as the web's timeline counts it");
    assert.equal(pane.summary, undefined);
    assert.equal(pane.drainedAt, undefined, "open work: not drained");
    assert.equal(old.drainedAt, "2026-11-25T08:00:00Z", "a rejected epic: its own update");
    assert.equal(pane.tickets[0].createdAt, "2026-11-20T09:00:00Z", "each row keeps when it was created, for the oldest open");
    assert.deepEqual(requests.filter((r) => r !== "/api/mcp/auth").sort(), ["/api/canvas/actions?type=epic", "/api/canvas/actions?type=task", "/api/canvas/epics"], "no request of its own");
  } finally {
    globalThis.fetch = real;
  }
});
