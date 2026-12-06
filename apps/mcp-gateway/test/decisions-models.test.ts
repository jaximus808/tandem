/**
 * TDM-83: a rule can catch a model. The owner's example rule,
 *
 *   tdmcli rule "Code is written by Opus 5.5." --deny --model 'claude-fable-*' --example claude-fable-5-2
 *
 * is built by the command's own parser and saved to a temp TANDEM_DECISIONS,
 * then read at the three points: agent_launch (a worker's `model`), task_claim
 * (the model the claiming agent stated on canvas_connect, from the roster) and
 * landing (the claim holder's stated model, the one the trailers name). No
 * network: the board is a fake. No real agent: the harness is a node one-liner.
 * The real ~/.tandem is never read or written.
 */
import "./vcs-default.js";
import "./launch-on.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { answerQuestion, catchExample, parseRuleArgs, saveRule } from "../src/decisions-cli.js";
import { loadRules, matchModel, matchRules, parseRules, type Rule } from "../src/decisions.js";
import { handleFacadeTool } from "../src/facade.js";
import type { Gateway } from "../src/gateway.js";
import { harnessesPath, type WorkerHandoff } from "../src/launch/harness.js";
import { agentLaunch, type LaunchDeps, type LaunchTicket } from "../src/launch/tool.js";
import { claimModelRefusal, prepareWorkspace, readQuestions, vcsComplete } from "../src/vcs.js";

type Env83 = Record<string, string | undefined>;

const sh83 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A temp repo with one commit, and a temp data dir with its own rules file and harnesses.json. */
function setup83() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-models-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  sh83(repo, "init", "-q", "-b", "main");
  sh83(repo, "config", "user.email", "t@example.com");
  sh83(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  sh83(repo, "add", "-A");
  sh83(repo, "commit", "-q", "-m", "base");
  const data = path.join(root, "tandem");
  fs.mkdirSync(data);
  const env: Env83 = { TANDEM_DATA_DIR: data, TANDEM_DECISIONS: path.join(data, "decisions.json"), TANDEM_VCS_REPO: repo };
  fs.writeFileSync(
    harnessesPath(env),
    JSON.stringify({ harnesses: { quick83: { command: process.execPath, args: ["-e", "", "--", "{prompt}", ["--model", "{model}"]] } } })
  );
  return { root, repo, data, env };
}

/** The owner's example rule, through `tdmcli rule`'s parser, saved only because its example is caught. */
async function saveExample83(env: Env83, cwd: string, verdict: "--deny" | "--ask" = "--deny"): Promise<Rule> {
  const draft = await parseRuleArgs(["Code is written by Opus 5.5.", verdict, "--model", "claude-fable-*", "--example", "claude-fable-5-2"], {
    cwd,
    by: "owner",
  });
  assert.equal(draft.rule.id, "code-is-written-by-opus-5-5");
  assert.deepEqual(draft.rule.match, { models: ["claude-fable-*"] });
  const caught = catchExample(draft.rule);
  assert.ok(caught, "the example model is caught");
  assert.equal(caught.hit.kind, "models");
  assert.equal(caught.hit.found, "claude-fable-5-2");
  return saveRule(draft.rule, env).rule;
}

/** Run with these set in process.env (the facade and vcsComplete read it), put back after. */
async function withEnv83<T>(vars: Env83, run: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const k of ["TANDEM_LAUNCH_ID", "TANDEM_LAUNCH_HARNESS", "TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP"]) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await run();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

// ── the rule ─────────────────────────────────────────────────────────────────

test("a model rule globs the stated model: deny holds, allow answers an ask, no model is unknown", () => {
  const [deny, ask, allow] = parseRules(
    JSON.stringify({
      rules: [
        { id: "no-fable", say: "Code is written by Opus 5.5.", verdict: "deny", match: { models: ["claude-fable-*"] }, example: "claude-fable-5-2" },
        { id: "ask-sonnet", say: "Ask before Sonnet writes code.", verdict: "ask", match: { models: ["claude-sonnet-*"] }, example: "claude-sonnet-5" },
        { id: "ok-sonnet-5", say: "Sonnet 5 is fine here.", verdict: "allow", scope: { repos: ["shop"] }, match: { models: ["claude-sonnet-5"] }, example: "claude-sonnet-5" },
      ],
    })
  );
  assert.equal(matchModel([deny], "claude-fable-5-2")?.refusal, "model_denied");
  assert.equal(matchModel([deny], "CLAUDE-FABLE-5-2")?.verdict, "deny", "case is ignored");
  assert.equal(matchModel([deny], "claude-opus-5-5"), undefined);
  assert.equal(matchModel([deny], undefined)?.refusal, "model_unknown");
  assert.equal(matchModel([deny], "unknown")?.refusal, "model_unknown", "the trailers' `unknown` is no model");
  assert.equal(matchModel([ask], undefined), undefined, "only a deny rule holds an agent that stated no model");
  assert.equal(matchModel([deny, ask, allow], "claude-sonnet-5", "/x/shop")?.verdict, "allow");
  assert.equal(matchModel([deny, ask, allow], "claude-sonnet-5", "/x/other")?.verdict, "ask", "the allow is scoped to shop");
  // A model rule never matches a diff.
  assert.deepEqual(matchRules([deny], { files: ["claude-fable-5-2"], added: [{ file: "a.ts", line: 1, text: "claude-fable-5-2" }] }), []);
  assert.throws(
    () => parseRules(JSON.stringify({ rules: [{ id: "x", say: "s", verdict: "deny", match: { models: ["a*"], deps: ["b"] }, example: "a1" }] })),
    /names models only/
  );
  assert.throws(
    () => parseRules(JSON.stringify({ rules: [{ id: "x", say: "s", verdict: "deny", scope: { paths: ["src/**"] }, match: { models: ["a*"] }, example: "a1" }] })),
    /has no paths/
  );
});

// ── agent_launch ─────────────────────────────────────────────────────────────

const TICKET83: LaunchTicket = {
  id: "00000083-aaaa-4bbb-8ccc-dddddddddddd",
  ticketId: "TDM-83",
  state: "approved",
  payload: { title: "Catch a model", assignee: "agent", body: "Surface: a.ts" },
} as LaunchTicket;

/** A connected, registered planner's gateway that serves one ready ticket. */
function launchGateway83(): Gateway {
  return {
    isConnected: () => true,
    getSession: () => ({ agentId: "planner-83", agentName: "fable-orchestrator", canvasCode: "MODL83AB" }),
    getIfAvailable: async (p: string) => (p.endsWith("/TDM-83") ? { action: TICKET83 } : null),
  } as unknown as Gateway;
}

const DEPS83: LaunchDeps = {
  ticketRef: (t) => (/^tdm-\d+$/i.test(t.trim()) ? t.trim().toUpperCase() : undefined),
  verifyParent: async () => ({ parentAgentId: "planner-83" }),
  heldBack: async () => undefined,
  claimLease: () => ({ leaseMinutes: 15, stale: false }),
  handoff: (ticket, parentAgentId): WorkerHandoff => ({
    canvasCode: "MODL83AB",
    taskId: ticket.id,
    ticketId: ticket.ticketId,
    title: "Catch a model",
    parentAgentId,
    steps: ["claim it", "do it"],
  }),
  findEpic: async () => ({ several: [], all: [] }),
  epicQueue: async () => ({ ready: [] }),
  epicTickets: async () => [],
};

const launch83 = (env: Env83, model?: string) =>
  agentLaunch(launchGateway83(), { task: "TDM-83", harness: "quick83", ...(model ? { model } : {}) }, DEPS83, env) as Promise<
    Record<string, unknown> & { launched: boolean; refusal?: string; reason?: string; _next?: string }
  >;

test("agent_launch: the example rule refuses model claude-fable-5-2 and lets claude-opus-5-5 through", async () => {
  const { repo, env } = setup83();
  const rule = await saveExample83(env, repo);

  const fable = await launch83(env, "claude-fable-5-2");
  assert.equal(fable.launched, false, JSON.stringify(fable));
  assert.equal(fable.refusal, "model_denied");
  assert.ok(fable.reason?.includes(rule.say), "the answer carries the owner's sentence");
  assert.ok(fable.reason?.includes("claude-fable-5-2"));
  assert.ok(fable._next);

  const none = await launch83(env);
  assert.equal(none.refusal, "model_unknown", "a launch on the harness's default model cannot be shown to pass");

  const opus = await launch83(env, "claude-opus-5-5");
  assert.equal(opus.launched, true, JSON.stringify(opus));
  assert.equal(opus.model, "claude-opus-5-5");
});

test("agent_launch: an ask model rule parks a question; the owner's allow lets the next launch through", async () => {
  const { repo, env } = setup83();
  await saveExample83(env, repo, "--ask");

  const first = await launch83(env, "claude-fable-5-2");
  assert.equal(first.refusal, "model_parked", JSON.stringify(first));
  const [q] = readQuestions(env).questions;
  assert.equal(q.status, "open");
  assert.equal(q.about.kind, "models");
  assert.equal(q.about.name, "claude-fable-5-2");
  assert.equal(q.ticket?.ticketId, "TDM-83");
  assert.ok(first.reason?.includes(q.id));

  // Asked once: the same launch again finds the open question.
  assert.equal((await launch83(env, "claude-fable-5-2")).refusal, "model_parked");
  assert.equal(readQuestions(env).questions.length, 1);

  const answered = answerQuestion(q.id, { verdict: "allow" }, env, { by: "owner" });
  assert.deepEqual(answered.rule.match, { models: ["claude-fable-5-2"] });
  assert.equal(answered.rule.verdict, "allow");
  const again = await launch83(env, "claude-fable-5-2");
  assert.equal(again.launched, true, JSON.stringify(again));
});

// ── task_claim ───────────────────────────────────────────────────────────────

type Row83 = { id: string; name: string; model?: string; registered?: boolean };

/** A worker's gateway: registered as `me`, a roster, and no claim write allowed. */
function claimGateway83(me: Row83, roster: Row83[]) {
  const writes: string[] = [];
  const gw = {
    runInCallScope: <T>(fn: () => Promise<T>) => fn(),
    getSession: () => ({ agentId: me.id, agentName: me.name, canvasCode: "MODL83AB" }),
    claimant: () => me.name,
    get: async (p: string) => {
      if (p === "/api/canvas/agents") return { agents: roster };
      throw new Error(`unexpected read ${p}`);
    },
    patchWithConflict: async (p: string) => {
      writes.push(p);
      throw new Error("a refused claim must not reach the board");
    },
  } as unknown as Gateway;
  return { gw, writes };
}

test("task_claim: refused for an agent connected with model claude-fable-5-2 and for one with no model", async () => {
  const { repo, env } = setup83();
  const rule = await saveExample83(env, repo);
  const fable: Row83 = { id: "agent-fable", name: "fable-worker", model: "claude-fable-5-2", registered: true };
  const loose: Row83 = { id: "agent-loose", name: "loose-worker", registered: true };
  const opus: Row83 = { id: "agent-opus", name: "opus-worker", model: "claude-opus-5-5", registered: true };
  const roster = [fable, loose, opus];

  await withEnv83(env, async () => {
    const a = claimGateway83(fable, roster);
    const refused = (await handleFacadeTool(a.gw, "task_claim", { id: "TDM-83" })) as Record<string, unknown>;
    assert.equal(refused.claimed, false);
    assert.equal(refused.refusal, "model_denied");
    assert.equal(refused.model, "claude-fable-5-2");
    assert.equal(refused.rule, rule.id);
    assert.ok(String(refused.reason).includes(rule.say));
    assert.deepEqual(a.writes, [], "nothing was claimed, so no worktree either");

    const b = claimGateway83(loose, roster);
    const unknown = (await handleFacadeTool(b.gw, "task_claim", { id: "TDM-83" })) as Record<string, unknown>;
    assert.equal(unknown.claimed, false);
    assert.equal(unknown.refusal, "model_unknown");
    assert.match(String(unknown._next), /canvas_connect again with `model`/);
    assert.deepEqual(b.writes, []);

    assert.equal(await claimModelRefusal(claimGateway83(opus, roster).gw, { id: "TDM-83" }), undefined, "opus claims as before");
  });
});

// ── landing ──────────────────────────────────────────────────────────────────

test("landing: a claim that recorded claude-fable-5-2 cannot land, though the rule was saved after the claim", async () => {
  const { repo, env } = setup83();
  const epic = { id: "epic-83", title: "Who wrote it" };
  // The claim, before any rule exists.
  const ws = await prepareWorkspace({ cwd: repo, taskId: "task-83", ticketId: "TDM-83", epicId: epic.id, epicTitle: epic.title, env });
  assert.ok(ws);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  // Then the owner saves the rule.
  const rule = await saveExample83(env, repo);
  assert.equal(loadRules(env).rules.length, 1);

  const fable: Row83 = { id: "agent-fable", name: "fable-worker", model: "claude-fable-5-2", registered: true };
  const board = {
    get: async (p: string) =>
      p === "/api/canvas/agents"
        ? { agents: [fable] }
        : { action: { id: "task-83", ticketId: "TDM-83", state: "executing", claimedBy: fable.name, payload: { title: "Catch a model", body: "", epicId: epic.id } }, epic },
    claimant: () => fable.name,
    getSession: () => ({ agentId: fable.id }),
  } as unknown as Gateway;

  const tip = sh83(repo, "rev-parse", ws.integrationBranch);
  let completed = 0;
  const out = (await withEnv83(env, () =>
    vcsComplete(board, { id: "task-83", result: "Did it." }, async () => {
      completed++;
      return { completed: true };
    })
  )) as { completed?: boolean; landing?: { status: string; refusal?: string; model?: string; ruleId?: string }; _landing?: string };
  assert.equal(out.completed, false, JSON.stringify(out));
  assert.equal(out.landing?.status, "model_denied");
  assert.equal(out.landing?.refusal, "model_denied");
  assert.equal(out.landing?.model, "claude-fable-5-2");
  assert.equal(out.landing?.ruleId, rule.id);
  assert.ok(out._landing?.includes(rule.say));
  assert.equal(completed, 0, "the board was not told it is done");
  assert.equal(sh83(repo, "rev-parse", ws.integrationBranch), tip, "nothing landed");
});

// ── rule_propose ─────────────────────────────────────────────────────────────
// `rule_propose` with `model` is not on this branch (src/proposals.ts lives on another epic's
// branch). Its test is added where the two branches meet: the rule is stored and nothing is
// replayed, because a model rule has no history to replay (decisions-cli.ts `MODEL_NO_REPLAY`).
