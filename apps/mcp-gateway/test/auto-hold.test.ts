/**
 * On an 'auto' board the only hold is a rule or a detector (TDM-96).
 *
 * - A reason on the EPIC's own text holds the epic and every ticket under it.
 * - A reason on one ticket holds that ticket and the epic; the rest start.
 * - An agent's own `requiresApproval` holds nothing on 'auto', and the answer
 *   says it was ignored. Under 'epic' it holds as it always did.
 *
 * No network: fetch is a recorder that plays the server's birth rules for the
 * policy it reports. The rules file and the repo are temp fixtures, never ~/.tandem.
 */
process.env.TANDEM_VCS = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

type Policy = "auto" | "epic";
type Recorded = { method: string; path: string; body: any };

/** The server's birth rule, as the recorder plays it. */
const bornAs = (policy: Policy, payload: any) => (policy === "auto" && !payload?.requiresApproval ? "approved" : "proposed");

async function recorded<T>(policy: Policy, run: (calls: Recorded[]) => Promise<T>): Promise<T> {
  const calls: Recorded[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/api/canvas/state") {
      return json({ canvas: { approvalPolicy: policy }, agents: [] });
    }
    if (url.pathname === "/api/canvas/actions/batch") {
      return json(
        {
          actions: (body.actions as any[]).map((a, i) => ({
            id: `task-${i + 1}`,
            ticketId: `TDM-${i + 1}`,
            type: "task",
            state: bornAs(policy, a.payload),
            payload: a.payload,
          })),
        },
        201
      );
    }
    const isTask = body?.type === "task";
    return json(
      {
        id: isTask ? "task-1" : "epic-1",
        ...(isTask ? { ticketId: "TDM-1" } : {}),
        type: body?.type,
        state: bornAs(policy, body?.payload),
        payload: body?.payload,
      },
      201
    );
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

/** The rules file fixture: one ask rule. */
const NO_REDIS = {
  id: "no-redis",
  say: "Ask before adding a cache server.",
  verdict: "ask",
  match: { deps: ["redis"] },
  example: { file: "package.json", text: '"redis": "^4.0.0",' },
};

/** A repo that stores in SQLite and nothing else, plus the rules file, for the length of `run`. */
async function withFixture<T>(run: () => Promise<T>): Promise<T> {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "auto-hold-repo-"));
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "shop", dependencies: { "better-sqlite3": "^11.0.0" } }, null, 2));
  fs.writeFileSync(path.join(repo, "src/db.ts"), "export const db = 1;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");

  const data = fs.mkdtempSync(path.join(os.tmpdir(), "auto-hold-data-"));
  const rules = path.join(data, "decisions.json");
  fs.writeFileSync(rules, JSON.stringify({ rules: [NO_REDIS] }));

  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.TANDEM_VCS = "1";
  process.env.TANDEM_DECISIONS = rules;
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = repo;
  try {
    return await run();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
}

const CLEAN = [
  { title: "Price page", body: "Show the Pro price in src/db.ts. Done when it renders." },
  { title: "Price badge", body: "Show the Pro badge in src/db.ts. Done when the badge renders." },
  { title: "Price footer", body: "Show the Pro price in the footer in src/db.ts. Done when it renders." },
];

const propose = (policy: Policy, args: Record<string, unknown>) =>
  recorded(policy, async (calls) => {
    const res = (await handleFacadeTool(gateway(), "epic_propose", args)) as Record<string, any>;
    const epic = calls.find((c) => c.method === "POST" && c.body?.type === "epic")!.body.payload;
    const sent = (calls.find((c) => c.path === "/api/canvas/actions/batch")?.body.actions ?? []).map((a: any) => a.payload);
    return { res, epic, sent };
  });

test("(1) epic text naming a datastore the repo lacks holds the whole plan", async () => {
  await withFixture(async () => {
    const { res, epic, sent } = await propose("auto", {
      title: "Scores",
      body: "Move the scores to Supabase.",
      tasks: CLEAN,
    });
    assert.equal(epic.requiresApproval, true, "the epic is held by its own text");
    assert.deepEqual(sent.map((p: any) => p.requiresApproval), [true, true, true], "every ticket under it is held");
    assert.equal(res.state, "proposed");
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["proposed", "proposed", "proposed"]);

    const [w] = res.decisionWarnings;
    assert.equal(w.epic, true);
    assert.deepEqual([w.source, w.kind, w.name], ["detector", "datastore", "supabase"]);
    assert.match(res._decisionWarnings, /epic's own text tripped one, so the epic and EVERY ticket under it wait/);
    assert.match(res.tellHuman, /is waiting for YOUR approval/);
    assert.match(res.tellHuman, /Tripped: The epic waits on the datastore detector \(ask\): New datastore or service supabase: .* Line: "Move the scores to Supabase\."/);
    // TDM-97: the epic's trip leads `held`; the tickets it holds tripped nothing themselves, so they stay plain refs.
    assert.deepEqual(res.held[0], {
      epic: true,
      detector: "datastore",
      verdict: "ask",
      say: res.held[0].say,
      name: "supabase",
      line: "Move the scores to Supabase.",
    });
    assert.match(res.held[0].say, /^New datastore or service supabase: /);
    assert.deepEqual(res.held.slice(1), ["TDM-1", "TDM-2", "TDM-3"]);
    assert.equal("requiresApprovalIgnored" in res, false);
  });
});

test("(2) a ticket matching an ask rule holds that ticket and the epic; the others are approved", async () => {
  await withFixture(async () => {
    const { res, epic, sent } = await propose("auto", {
      title: "Scores",
      body: "Make the scores page quicker.",
      tasks: [CLEAN[0], { title: "Cache scores", body: "Use Redis for the score cache in src/db.ts. Done when a hit skips the query." }, CLEAN[1]],
    });
    assert.equal(epic.requiresApproval, true, "one held ticket holds the epic");
    assert.deepEqual(sent.map((p: any) => p.requiresApproval === true), [false, true, false]);
    assert.equal(res.state, "proposed");
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "proposed", "approved"]);
    assert.deepEqual(res.decisionWarnings.map((w: any) => [w.ticketId, w.ruleId, w.verdict]), [["TDM-2", "no-redis", "ask"]]);
    assert.match(res.tellHuman, /2 tasks started without you, and 1 is held back for YOUR approval \(TDM-2\)/);
    // TDM-97: `held` and tellHuman name the ticket, the rule, its sentence and the line it matched.
    assert.deepEqual(res.held, [
      {
        ticketId: "TDM-2",
        ruleId: "no-redis",
        verdict: "ask",
        say: "Ask before adding a cache server.",
        name: res.held[0].name,
        line: res.held[0].line,
      },
    ]);
    assert.match(res.held[0].name, /redis/i);
    assert.match(res.held[0].line, /Use Redis for the score cache/);
    assert.match(res.tellHuman, /Tripped: TDM-2 waits on rule no-redis \(ask\): "Ask before adding a cache server\." Line: "Use Redis for the score cache/);
    assert.match(res._decisionWarnings, /`held` names each trip/);
  });
});

test("(3) a clean plan with requiresApproval on auto is born approved and the answer names the ignored flag", async () => {
  await withFixture(async () => {
    const { res, epic, sent } = await propose("auto", {
      title: "Pricing",
      body: "Show the Pro price everywhere.",
      requiresApproval: true,
      tasks: [CLEAN[0], { ...CLEAN[1], requiresApproval: true }, CLEAN[2]],
    });
    assert.equal("requiresApproval" in epic, false, "the agent's flag is not sent for the epic");
    assert.ok(sent.every((p: any) => !("requiresApproval" in p)), "nor for any ticket");
    assert.equal(res.state, "approved");
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["approved", "approved", "approved"]);
    assert.equal("decisionWarnings" in res, false);

    assert.deepEqual(res.requiresApprovalIgnored, { policy: "auto", on: ["the call", "TDM-2"] });
    assert.match(res._requiresApprovalIgnored, /^`requiresApproval` \(on the call, TDM-2\) was IGNORED: this board is on the 'auto' policy/);
    assert.match(res._requiresApprovalIgnored, /only the owner's rules and the built-in detectors hold work back/);
    assert.match(res.tellHuman, /Nothing waits on you/);
  });
});

test("(3b) task_propose on auto: the agent's flag is dropped and named", async () => {
  await withFixture(async () => {
    const res = (await recorded("auto", async (calls) => {
      const out = (await handleFacadeTool(gateway(), "task_propose", { ...CLEAN[0], requiresApproval: true })) as Record<string, any>;
      const post = calls.find((c) => c.method === "POST")!;
      assert.equal("requiresApproval" in post.body.payload, false);
      return out;
    })) as Record<string, any>;
    assert.equal(res.state, "approved");
    assert.deepEqual(res.requiresApprovalIgnored, { policy: "auto", on: ["the call"] });
  });
});

test("(4) the same plan on 'epic' stays proposed: the flag holds as it always did", async () => {
  await withFixture(async () => {
    const { res, epic, sent } = await propose("epic", {
      title: "Pricing",
      body: "Show the Pro price everywhere.",
      requiresApproval: true,
      tasks: [CLEAN[0], { ...CLEAN[1], requiresApproval: true }, CLEAN[2]],
    });
    assert.equal(epic.requiresApproval, true);
    assert.deepEqual(sent.map((p: any) => p.requiresApproval), [true, true, true]);
    assert.equal(res.state, "proposed");
    assert.deepEqual(res.tasks.map((t: any) => t.state), ["proposed", "proposed", "proposed"]);
    assert.equal("requiresApprovalIgnored" in res, false);
    assert.match(res.tellHuman, /is waiting for YOUR approval/);
  });
});
