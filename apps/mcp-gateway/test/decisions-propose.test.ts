/**
 * The owner's rules over ticket text at proposal (TANDEM_VCS only).
 *
 * A ticket whose text names something a deny rule covers is flagged on the
 * propose answer and sent with requiresApproval true; the rest of the batch is
 * untouched; with the flag off nothing changes. No network: fetch is a recorder.
 * The rules file is always a temp file, never ~/.tandem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
async function recorded<T>(run: (calls: Recorded[]) => Promise<T>): Promise<T> {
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
          state: "proposed",
          payload: a.payload,
        })),
      });
    }
    const isTask = body?.type === "task";
    return json({
      id: isTask ? "task-1" : "epic-1",
      ...(isTask ? { ticketId: "TDM-1" } : {}),
      type: body?.type,
      state: "proposed",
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

/** Run with TANDEM_VCS set or not, and a temp rules file holding `rules` (raw text if a string). */
async function withRules<T>(vcs: boolean, rules: unknown, run: () => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decisions-propose-"));
  const file = path.join(dir, "decisions.json");
  fs.writeFileSync(file, typeof rules === "string" ? rules : JSON.stringify({ rules }));
  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  if (vcs) process.env.TANDEM_VCS = "1";
  else delete process.env.TANDEM_VCS;
  process.env.TANDEM_DECISIONS = file;
  process.env.TANDEM_DATA_DIR = dir;
  process.env.TANDEM_VCS_REPO = dir;
  try {
    return await run();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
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
    assert.match(res.tellHuman, /TDM-1 names Supabase, which your rule "one-database" denies/);

    assert.equal(sent[0].requiresApproval, true, "a deny hit cannot be born approved");
    assert.equal("requiresApproval" in sent[1], false, "the unrelated ticket is untouched");
  });
});

test("the hackathon case: Claude API in ticket text is flagged on task_propose", async () => {
  await withRules(true, [FACTORY_SDK], async () => {
    const res = (await recorded(() =>
      handleFacadeTool(gateway(), "task_propose", {
        title: "Generate the summary",
        body: "Add `@anthropic-ai/sdk@^0.30` to apps/web/package.json and call api.anthropic.com from summary.ts.",
      })
    )) as Record<string, any>;
    assert.deepEqual(
      res.decisionWarnings.map((w: any) => [w.ruleId, w.kind, w.found]),
      [["factory-sdk", "deps", "@anthropic-ai/sdk"]]
    );
    assert.equal(res.payload.requiresApproval, true);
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
