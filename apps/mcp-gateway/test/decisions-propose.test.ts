/**
 * The owner's rules over ticket text at proposal (TANDEM_VCS only).
 *
 * A ticket whose text names something a deny rule covers is flagged on the
 * propose answer and sent with requiresApproval true; the rest of the batch is
 * untouched; with the flag off nothing changes. No network: fetch is a recorder.
 * The rules file is always a temp file, never ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileSync } from "node:child_process";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

const ONE_DATABASE = {
  id: "one-database",
  say: "We already have SQLite. Do not add another database.",
  verdict: "deny",
  match: { deps: ["@supabase/*", "supabase"], hosts: ["*.supabase.co"], env: ["SUPABASE_*"] },
  example: { file: "package.json", text: '"@supabase/supabase-js": "^2.0.0",' },
};

const FACTORY_SDK = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  match: { deps: ["@anthropic-ai/sdk"], hosts: ["api.anthropic.com"] },
  example: { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0",' },
};

const SUPABASE_TICKET = {
  title: "Store scores",
  body: "Add Supabase for the scores table in apps/api/src/scores.ts. Done when a score survives a restart.",
};
const OTHER_TICKET = {
  title: "Score badge",
  body: "Show the best score in apps/web/src/Badge.tsx. Done when the badge renders it.",
};
const UNRELATED_TICKET = {
  title: "Dark header",
  body: "Point the header in apps/web/src/Header.tsx at the ink token. Done when it renders in dark mode.",
};

type Recorded = { method: string; path: string; body: any };

/** Fetch recorder answering the epic POST, the task POSTs and any GET. */
async function recorded<T>(run: (calls: Recorded[]) => Promise<T>, policy: "epic" | "auto" = "epic"): Promise<T> {
  const calls: Recorded[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), { status: 201, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/actions/batch") {
      return json({
        actions: (body.actions as any[]).map((a, i) => ({
          id: `task-${i + 1}`,
          ticketId: `TDM-${i + 1}`,
          // 'auto' births a task approved unless it asks for the human gate.
          state: policy === "auto" && !a.payload?.requiresApproval ? "approved" : "proposed",
          payload: a.payload,
        })),
      });
    }
    const isTask = body?.type === "task";
    return json({
      id: isTask ? "task-1" : "epic-1",
      ...(isTask ? { ticketId: "TDM-1" } : {}),
      type: body?.type,
      // 'auto' births the epic approved too, unless its plan holds something back (and a lone task, as the batch).
      state: policy === "auto" && !body?.payload?.requiresApproval ? "approved" : "proposed",
      payload: body?.payload,
    });
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

function gateway(): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  gw.adoptSession(
    serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" })
  );
  return gw;
}

/** A throwaway git repo with `files` committed at HEAD. */
function repoWith(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-propose-repo-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

const pkg = (deps: Record<string, string>) => JSON.stringify({ name: "shop", dependencies: deps }, null, 2);

/** Run with TANDEM_VCS set or not, and a temp rules file holding `rules` (raw text if a string; null: no file). */
async function withRules<T>(vcs: boolean, rules: unknown, run: () => Promise<T>, repo?: string): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-propose-"));
  const file = path.join(dir, "decisions.json");
  if (rules !== null) fs.writeFileSync(file, typeof rules === "string" ? rules : JSON.stringify({ rules }));
  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  if (vcs) process.env.TANDEM_VCS = "1";
  else process.env.TANDEM_VCS = "0";
  process.env.TANDEM_DECISIONS = file;
  process.env.TANDEM_DATA_DIR = dir;
  process.env.TANDEM_VCS_REPO = repo ?? dir;
  try {
    return await run();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
  }
}

const proposeEpic = (tickets: object[]) =>
  recorded(async (calls) => {
    const res = (await handleFacadeTool(gateway(), "epic_propose", {
      title: "Scores",
      body: "Keep scores.",
      tasks: tickets,
    })) as Record<string, any>;
    const batch = calls.find((c) => c.path === "/api/canvas/actions/batch");
    return { res, sent: (batch?.body.actions ?? []).map((a: any) => a.payload) };
  });

test("a ticket that adds Supabase is flagged under the one-database rule; its neighbour is not", async () => {
  await withRules(true, [ONE_DATABASE], async () => {
    const { res, sent } = await proposeEpic([SUPABASE_TICKET, UNRELATED_TICKET]);

    assert.equal(res.created, true, "a hit never refuses the proposal");
    assert.equal(res.decisionWarnings.length, 1);
    const [w] = res.decisionWarnings;
    assert.equal(w.ticketId, "TDM-1");
    assert.equal(w.taskId, "task-1");
    assert.equal(w.ruleId, "one-database");
    assert.equal(w.say, ONE_DATABASE.say);
    assert.equal(w.found, "Supabase");
    assert.match(w.text, /Add Supabase/);
    assert.match(res.tellHuman, /Tripped: TDM-1 waits on rule one-database \(deny\): "We already have SQLite\. Do not add another database\." Line: "Add Supabase/);

    assert.equal(sent[0].requiresApproval, true, "a deny hit cannot be born approved");
    assert.equal("requiresApproval" in sent[1], false, "the unrelated ticket is untouched");
  });
});

test("the hackathon case: Claude API in ticket text is flagged on task_propose", async () => {
  await withRules(true, [FACTORY_SDK], async () => {
    const { res, sent } = await recorded(async (calls) => {
      const res = (await handleFacadeTool(gateway(), "task_propose", {
        title: "Generate the summary",
        body: "Add `@anthropic-ai/sdk@^0.30` to apps/web/package.json and call api.anthropic.com from summary.ts.",
      })) as Record<string, any>;
      const post = calls.find((c) => c.method === "POST" && c.path === "/api/canvas/actions");
      return { res, sent: post?.body.payload ?? {} };
    });
    assert.deepEqual(
      res.decisionWarnings.map((w: any) => [w.ruleId, w.kind, w.found]),
      [["factory-sdk", "deps", "@anthropic-ai/sdk"]]
    );
    assert.equal(sent.requiresApproval, true);
  });
});

test("flag off, or no hit: the answer is exactly as before and the rules file is not read", async () => {
  // A malformed file proves the flag-off path never reads it.
  const off = await withRules(false, "{ not json", () => proposeEpic([SUPABASE_TICKET, UNRELATED_TICKET]));
  const onNoHit = await withRules(true, [ONE_DATABASE], () => proposeEpic([UNRELATED_TICKET, OTHER_TICKET]));
  const offNoHit = await withRules(false, [ONE_DATABASE], () => proposeEpic([UNRELATED_TICKET, OTHER_TICKET]));

  assert.equal("decisionWarnings" in off.res, false);
  assert.equal("decisionsError" in off.res, false);
  assert.equal("requiresApproval" in off.sent[0], false);
  assert.equal(JSON.stringify(onNoHit), JSON.stringify(offNoHit));
});

test("a malformed rules file names the bad rule and does not stop the proposal", async () => {
  const bad = [{ ...ONE_DATABASE, verdict: "maybe" }];
  await withRules(true, bad, async () => {
    const { res } = await proposeEpic([SUPABASE_TICKET, OTHER_TICKET]);
    assert.equal(res.created, true);
    assert.equal(res.decisionsError.ruleId, "one-database");
    assert.match(res.decisionsError.error, /verdict/);
  });
});

// ── what is held back (TDM-65) ──

const proposeOne = (title: string, body: string) =>
  recorded(async (calls) => {
    const res = (await handleFacadeTool(gateway(), "task_propose", { title, body })) as Record<string, any>;
    const post = calls.find((c) => c.method === "POST");
    return { res, sent: post?.body.payload ?? {} };
  });

const SQLITE_REPO = { "package.json": pkg({ "better-sqlite3": "^11.0.0" }), "src/db.ts": "export const db = 1;\n" };

test("an ask rule hit holds the ticket back", async () => {
  const noRedis = {
    id: "no-redis",
    say: "Ask before adding a cache server.",
    verdict: "ask",
    match: { deps: ["redis"] },
    example: { file: "package.json", text: '"redis": "^4.0.0",' },
  };
  await withRules(true, [noRedis], async () => {
    const { res, sent } = await proposeOne("Cache scores", "Use Redis for the score cache in src/db.ts.");
    assert.equal(sent.requiresApproval, true);
    assert.deepEqual(res.decisionWarnings.map((w: any) => [w.source, w.ruleId, w.verdict]), [["rule", "no-redis", "ask"]]);
  }, repoWith(SQLITE_REPO));
});

test("a rule on a plain word does not fire on the English word", async () => {
  const requests = {
    id: "no-requests",
    say: "Use httpx.",
    verdict: "ask",
    match: { deps: ["requests"] },
    example: { file: "requirements.txt", text: "requests==2.0" },
  };
  await withRules(true, [requests], async () => {
    const quiet = await proposeOne("Retry", "Retry failed requests in src/db.ts. Done when a 503 is retried once.");
    assert.equal("decisionWarnings" in quiet.res, false);
    const loud = await proposeOne("Fetch", "Install `requests` and fetch the feed in src/db.ts.");
    assert.equal(loud.sent.requiresApproval, true);
  });
});

test("Supabase in a repo with only sqlite is held back as a new datastore", async () => {
  await withRules(true, null, async () => {
    const { res, sent } = await proposeOne("Store scores", "Add Supabase for the scores table.");
    assert.equal(sent.requiresApproval, true);
    const [w] = res.decisionWarnings;
    assert.deepEqual([w.source, w.kind, w.name, w.verdict], ["detector", "datastore", "supabase", "ask"]);
    assert.match(w.reason, /^New datastore or service supabase: .* has no file or dependency for it\.$/);
    assert.ok(w.has.includes("sqlite"), "the reason shows what the repo already has");
  }, repoWith(SQLITE_REPO));
});

test("a new dependency is held back; the same ticket where the repo has it is not", async () => {
  const ticket = ["Charge cards", "Add `stripe` to package.json and charge in src/db.ts."] as const;
  await withRules(true, null, async () => {
    const { res, sent } = await proposeOne(...ticket);
    assert.equal(sent.requiresApproval, true);
    assert.deepEqual(res.decisionWarnings.map((w: any) => [w.kind, w.name]), [["dependency", "stripe"]]);
  }, repoWith(SQLITE_REPO));
  await withRules(true, null, async () => {
    const { res, sent } = await proposeOne(...ticket);
    assert.equal("requiresApproval" in sent, false);
    assert.equal("decisionWarnings" in res, false);
  }, repoWith({ ...SQLITE_REPO, "package.json": pkg({ "better-sqlite3": "^11.0.0", stripe: "^14.0.0" }) }));
});

test("a ticket that only edits existing files, or removes a thing, is not held back", async () => {
  await withRules(true, null, async () => {
    for (const body of [
      "Point the header in src/db.ts at `requiresApproval` and use the ink token. Done when it renders.",
      "Remove `lodash` from package.json; it is unused.",
      "Keep SQLite. Do not add Postgres.",
      "Check: `pnpm add stripe && pnpm test`",
      "Done when test/db.test.ts shows a diff adding `stripe` to package.json refused.",
    ]) {
      const { res, sent } = await proposeOne("Tidy", body);
      assert.equal("requiresApproval" in sent, false, body);
      assert.equal("decisionWarnings" in res, false, body);
    }
  }, repoWith(SQLITE_REPO));
});

test("an owner allow rule naming the dependency silences it", async () => {
  const allowStripe = {
    id: "allow-stripe",
    say: "Stripe is fine here.",
    verdict: "allow",
    match: { deps: ["stripe"] },
    example: { file: "package.json", text: '"stripe": "^14.0.0",' },
  };
  await withRules(true, [allowStripe], async () => {
    const { res, sent } = await proposeOne("Charge cards", "Add `stripe` to package.json and charge in src/db.ts.");
    assert.equal("requiresApproval" in sent, false);
    assert.equal("decisionWarnings" in res, false);
  }, repoWith(SQLITE_REPO));
});

test("under auto, tellHuman asks only about the held ticket, and says nothing when none is held", async () => {
  const propose = (tickets: object[]) =>
    recorded(
      async () =>
        (await handleFacadeTool(gateway(), "epic_propose", { title: "Billing", body: "Charge for Pro.", tasks: tickets })) as Record<string, any>,
      "auto"
    );
  const plain = { title: "Price page", body: "Show the Pro price in src/db.ts. Done when it renders." };
  await withRules(true, null, async () => {
    const res = await propose([plain, { title: "Charge cards", body: "Add `stripe` to package.json and charge in src/db.ts." }]);
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "proposed"]);
    assert.equal(res.state, "proposed", "one held ticket holds the epic: it is the one thing to approve");
    assert.match(res.tellHuman, /^Epic "Billing": 1 task started, and 1 waits for approval \(TDM-2\)\. One approval of the epic releases it\. .* Approve the epic on the board: \S+ Tripped: /);
    assert.match(res.tellHuman, /Tripped: TDM-2 waits on the dependency detector \(ask\): New dependency stripe: no manifest in .* lists it\. Line: "Add `stripe` to package\.json and charge in src\/db\.ts\."$/);
    // TDM-97: `held` carries the trip; the ticket that tripped nothing is not in it.
    assert.deepEqual(res.held, [
      { ticketId: "TDM-2", detector: "dependency", verdict: "ask", say: res.held[0].say, name: "stripe", line: "Add `stripe` to package.json and charge in src/db.ts." },
    ]);
    assert.match(res.held[0].say, /^New dependency stripe: no manifest in .* lists it\.$/);
    assert.match(res._next, /ONE human approval of the epic releases all of them/);

    const quiet = await propose([plain, { ...plain, title: "Price badge" }]);
    assert.equal(quiet.state, "approved", "nothing held: the epic is born approved");
    assert.match(quiet.tellHuman, /^Epic "Billing" started under this board's policy: 2 tasks \(TDM-1\.\.TDM-2\) are in the ready queue\. Nothing waits on you\. Watch it on the board: /);
    assert.doesNotMatch(quiet.tellHuman, /waits for approval/);
    assert.match(quiet._next, /born APPROVED/);
    assert.match(quiet._next, /work them now, in this turn/);
    assert.doesNotMatch(quiet._next, /wait/i);
  }, repoWith(SQLITE_REPO));
});
