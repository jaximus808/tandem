/**
 * TDM-104: the owner's rules read what a ticket's workers used. A usage rule
 * (`match.usage`: memoryMb, wallMinutes, cpuMinutes) is checked against the
 * ticket's usage.jsonl totals across its starts, by script: `ask` parks the
 * landing with the reading, `deny` refuses it, a ticket with no record is not
 * held.
 *
 * Every file is in a temp TANDEM_DATA_DIR with its own TANDEM_DECISIONS: the
 * owner's real ~/.tandem is never read or written. No network: the board is a fake.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { answerOnce, answerQuestion, catchExample, parseRuleArgs, saveRule } from "../src/decisions-cli.js";
import { loadRules, matchUsage, parseRules, parseUsageLimit, readUsageRuns, ticketUsage, type Rule } from "../src/decisions.js";
import type { Gateway } from "../src/gateway.js";
import { renderPane } from "../src/pane/render.js";
import { loadPaneRules, type PaneState } from "../src/pane/state.js";
import { proposeRule, readProposals } from "../src/proposals.js";
import { prepareWorkspace, readQuestions, ticketUsageReading, vcsComplete } from "../src/vcs.js";

type Env104 = Record<string, string | undefined>;

const sh104 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A temp data dir with its own rules file, and a temp repo with one commit. */
function setup104() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-usage-rules-")));
  const data = path.join(root, "tandem");
  fs.mkdirSync(data);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  sh104(repo, "init", "-q", "-b", "main");
  sh104(repo, "config", "user.email", "t@example.com");
  sh104(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  sh104(repo, "add", "-A");
  sh104(repo, "commit", "-q", "-m", "base");
  const env: Env104 = { TANDEM_DATA_DIR: data, TANDEM_DECISIONS: path.join(data, "decisions.json"), TANDEM_VCS_REPO: repo };
  return { root, data, repo, env };
}

/** One line of usage.jsonl, as launch/usage.ts writes it. */
function usageLine104(ticketId: string, taskId: string, wallMin: number, extra: Partial<{ cpuSec: number; peakRssMb: number }> = {}) {
  return {
    kind: "task",
    ticketId,
    taskId,
    board: "MRH2JLK8",
    launch: `${ticketId.toLowerCase()}-claude-1a2b`,
    harness: "claude",
    rssMb: 0,
    peakRssMb: extra.peakRssMb ?? 900,
    cpuSec: extra.cpuSec ?? 60,
    wallSec: wallMin * 60,
    processes: 3,
    samples: 10,
    pid: 4242,
    startedAt: "2026-12-06T10:00:00.000Z",
    endedAt: "2026-12-06T11:00:00.000Z",
    exit: "exit 0",
    exitCode: 0,
  };
}

function writeUsage104(data: string, lines: object[]) {
  fs.writeFileSync(path.join(data, "usage.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** `tdmcli rule "..." --ask --usage wall>30m --example "wall 47m"`, through the command's own parser, saved. */
async function slowTicketRule104(env: Env104, cwd: string, verdict: "--ask" | "--deny" = "--ask"): Promise<Rule> {
  const draft = await parseRuleArgs(
    ["A ticket that runs past 30 minutes waits for me.", verdict, "--usage", "wall>30m", "--id", "slow-ticket", "--example", "wall 47m"],
    { cwd, by: "owner" }
  );
  assert.deepEqual(draft.rule.match, { usage: { wallMinutes: 30 } });
  const caught = catchExample(draft.rule);
  assert.ok(caught, "the example reading is caught");
  assert.equal(caught.hit.kind, "usage");
  assert.equal(caught.hit.pattern, "wall>30m");
  return saveRule(draft.rule, env).rule;
}

async function withEnv104<T>(vars: Env104, run: () => Promise<T>): Promise<T> {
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

test("usage limits read as the owner types them, and the rules file holds them as numbers", () => {
  assert.deepEqual(parseUsageLimit("wall>30m"), { measure: "wallMinutes", limit: 30 });
  assert.deepEqual(parseUsageLimit("cpu>90s"), { measure: "cpuMinutes", limit: 1.5 });
  assert.deepEqual(parseUsageLimit("memory>4g"), { measure: "memoryMb", limit: 4096 });
  assert.deepEqual(parseUsageLimit("memoryMb>2048"), { measure: "memoryMb", limit: 2048 });
  assert.deepEqual(parseUsageLimit("wall > 2h"), { measure: "wallMinutes", limit: 120 });
  assert.equal(parseUsageLimit("wall<30m"), undefined);
  assert.equal(parseUsageLimit("disk>3g"), undefined);
  assert.equal(parseUsageLimit("memory>3h"), undefined);

  const bad = (match: unknown, scope?: unknown) =>
    assert.throws(() => parseRules(JSON.stringify({ rules: [{ id: "u", say: "S.", verdict: "ask", match, ...(scope ? { scope } : {}), example: "wall 47m" }] })));
  bad({ usage: { diskMb: 3 } });
  bad({ usage: { wallMinutes: "30" } });
  bad({ usage: {} });
  bad({ usage: { wallMinutes: 30 }, deps: ["x"] });
  bad({ usage: { wallMinutes: 30 } }, { paths: ["src/**"] });
});

test("a wall>30m rule asks on a ticket with 47 min recorded across its starts and names the reading; a 12-min ticket passes", async () => {
  const { data, repo, env } = setup104();
  const rule = await slowTicketRule104(env, repo);
  writeUsage104(data, [
    usageLine104("TDM-41", "task-41", 20),
    usageLine104("TDM-50", "task-50", 12),
    usageLine104("TDM-41", "task-41", 27), // the same ticket, started again
    { ...usageLine104("TDM-41", "task-41", 600), kind: "keeper" }, // not the ticket's worker
  ]);
  const runs = readUsageRuns(env);
  const rules = loadRules(env).rules;

  const slow = ticketUsage(runs, { taskId: "task-41", ticketId: "TDM-41" });
  assert.equal(slow?.starts, 2);
  assert.equal(slow?.wallMinutes, 47);
  const c = matchUsage(rules, slow, repo);
  assert.equal(c?.verdict, "ask");
  assert.equal(c?.rule.id, rule.id);
  assert.equal(c?.text, "TDM-41 ran 47 min, rule slow-ticket asks past 30 min");

  const quick = ticketUsage(runs, { taskId: "task-50", ticketId: "TDM-50" });
  assert.equal(quick?.wallMinutes, 12);
  assert.equal(matchUsage(rules, quick, repo), undefined, "12 min is under the limit");

  assert.equal(ticketUsage(runs, { taskId: "task-99", ticketId: "TDM-99" }), undefined, "no record");
  assert.equal(matchUsage(rules, undefined, repo), undefined, "a ticket with no usage record is not held");
});

test("memory is the highest peak of any start, and a deny scoped to the repo outranks an unscoped ask", () => {
  const [ask, deny] = parseRules(
    JSON.stringify({
      rules: [
        { id: "big-ask", say: "Ask past 4 GB.", verdict: "ask", match: { usage: { memoryMb: 4096 } }, example: "memory 5g" },
        { id: "big-deny", say: "No 4 GB workers here.", verdict: "deny", scope: { repos: ["shop"] }, match: { usage: { memoryMb: 4096 } }, example: "memory 5g" },
      ],
    })
  );
  const reading = ticketUsage(
    [
      { kind: "task", ticketId: "TDM-7", wallSec: 60, cpuSec: 1, peakRssMb: 5120 },
      { kind: "task", ticketId: "tdm-7", wallSec: 60, cpuSec: 1, peakRssMb: 800 },
    ],
    { ticketId: "TDM-7" }
  );
  assert.equal(reading?.memoryMb, 5120);
  assert.equal(matchUsage([ask, deny], reading, "/work/shop")?.rule.id, "big-deny");
  assert.equal(matchUsage([ask, deny], reading, "/work/shop")?.text, "TDM-7 peaked at 5120 MB, rule big-deny refuses past 4096 MB");
  assert.equal(matchUsage([ask, deny], reading, "/work/notes")?.rule.id, "big-ask");
});

test("the start still running at landing counts: its live numbers are added to the ticket's usage.jsonl lines", () => {
  const { data, env } = setup104();
  writeUsage104(data, [usageLine104("TDM-41", "task-41", 20)]);
  const dir = path.join(data, "launches", "MRH2JLK8");
  fs.mkdirSync(dir, { recursive: true });
  const row = (name: string, pid: number, status: string) => ({
    name, for: { kind: "task", taskId: "task-41", ticketId: "TDM-41" }, harness: "claude", pid, parentAgentId: null, depth: 1,
    cwd: "/tmp", launcherPid: 1, startedAt: "2026-12-06T11:00:00.000Z", status, exitCode: null,
  });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ launches: [row("tdm-41-claude-aaaa", 5151, "running"), row("tdm-41-claude-bbbb", 6161, "exited")] }));
  const live = (pid: number, wallMin: number) => JSON.stringify({ pid, rssMb: 700, peakRssMb: 800, cpuSec: 30, wallSec: wallMin * 60, processes: 2, samples: 5, startedAt: "x", sampledAt: "y" });
  fs.writeFileSync(path.join(dir, "tdm-41-claude-aaaa.usage.json"), live(5151, 27));
  fs.writeFileSync(path.join(dir, "tdm-41-claude-bbbb.usage.json"), live(6161, 500)); // exited: its line is in usage.jsonl or lost, never counted twice
  const reading = ticketUsageReading(env, { taskId: "task-41", ticketId: "TDM-41" });
  assert.equal(reading?.starts, 2);
  assert.equal(reading?.wallMinutes, 47);
});

// ── the landing ──────────────────────────────────────────────────────────────

function board104(epic: { id: string; title: string }, taskId: string, ticketId: string) {
  return {
    get: async (p: string) =>
      p === "/api/canvas/agents"
        ? { agents: [] }
        : { action: { id: taskId, ticketId, state: "executing", claimedBy: "worker-104", payload: { title: "Slow work", body: "", epicId: epic.id } }, epic },
    claimant: () => "worker-104",
    getSession: () => ({}),
  } as unknown as Gateway;
}

test("landing: an ask usage rule parks a 47-min ticket with the reading; the owner's once-allow lets it land", async () => {
  const { data, repo, env } = setup104();
  const epic = { id: "epic-104", title: "Resource rules" };
  const ws = await prepareWorkspace({ cwd: repo, taskId: "task-41", ticketId: "TDM-41", epicId: epic.id, epicTitle: epic.title, env });
  assert.ok(ws);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  sh104(ws.path, "add", "-A");
  sh104(ws.path, "commit", "-q", "-m", "work");
  await slowTicketRule104(env, repo);
  writeUsage104(data, [usageLine104("TDM-41", "task-41", 20), usageLine104("TDM-41", "task-41", 27)]);
  assert.equal(ticketUsageReading(env, { taskId: "task-41", ticketId: "TDM-41" })?.wallMinutes, 47);

  const board = board104(epic, "task-41", "TDM-41");
  let completed = 0;
  const complete = () =>
    withEnv104(env, () =>
      vcsComplete(board, { id: "task-41", result: "Did it." }, async () => {
        completed++;
        return { completed: true };
      })
    ) as Promise<{ completed?: boolean; landing?: { status: string; questions?: { id: string; question: string }[] }; _landing?: string }>;

  const tip = sh104(repo, "rev-parse", ws.integrationBranch);
  const parked = await complete();
  assert.equal(parked.completed, false, JSON.stringify(parked));
  assert.equal(parked.landing?.status, "decision");
  const [q] = parked.landing?.questions ?? [];
  assert.match(q.question, /TDM-41 ran 47 min, rule slow-ticket asks past 30 min/);
  assert.equal(completed, 0);
  assert.equal(sh104(repo, "rev-parse", ws.integrationBranch), tip, "nothing landed");

  // Asked once per ticket and rule, however often the worker retries.
  const again = await complete();
  assert.equal(again.landing?.questions?.[0].id, q.id);
  assert.equal(readQuestions(env).questions.filter((x) => x.status === "open").length, 1);

  // A reading is one ticket's: no rule is saved from it, only a once-answer.
  assert.throws(() => answerQuestion(q.id, { verdict: "allow" }, env), /usage rule/);
  answerOnce(q.id, "allow", env);
  const landed = await complete();
  assert.equal(landed.landing?.status, "landed", JSON.stringify(landed));
  assert.equal(completed, 1);
});

test("landing: a deny usage rule refuses; a 12-min ticket and a ticket with no record land", async () => {
  const { data, repo, env } = setup104();
  const epic = { id: "epic-104b", title: "Resource rules" };
  await slowTicketRule104(env, repo, "--deny");
  writeUsage104(data, [usageLine104("TDM-41", "task-41", 47), usageLine104("TDM-50", "task-50", 12)]);

  const land = async (taskId: string, ticketId: string) => {
    const ws = await prepareWorkspace({ cwd: repo, taskId, ticketId, epicId: epic.id, epicTitle: epic.title, env });
    assert.ok(ws);
    fs.writeFileSync(path.join(ws.path, `${taskId}.txt`), "x\n");
    sh104(ws.path, "add", "-A");
    sh104(ws.path, "commit", "-q", "-m", taskId);
    return (await withEnv104(env, () => vcsComplete(board104(epic, taskId, ticketId), { id: taskId, result: "Did it." }, async () => ({ completed: true })))) as {
      completed?: boolean;
      landing?: { status: string; reading?: string; ruleId?: string };
      _landing?: string;
    };
  };

  const refused = await land("task-41", "TDM-41");
  assert.equal(refused.completed, false);
  assert.equal(refused.landing?.status, "usage_denied");
  assert.equal(refused.landing?.reading, "TDM-41 ran 47 min, rule slow-ticket refuses past 30 min");
  assert.ok(refused._landing?.includes("A ticket that runs past 30 minutes waits for me."), refused._landing);

  assert.equal((await land("task-50", "TDM-50")).landing?.status, "landed");
  assert.equal((await land("task-60", "TDM-60")).landing?.status, "landed", "no usage record: not held");
});

// ── the pane and rule_propose ────────────────────────────────────────────────

test("the pane's Rules list shows a usage rule, and its view says what it reads", async () => {
  const { repo, env } = setup104();
  await slowTicketRule104(env, repo);
  const rules = loadPaneRules(env, []);
  assert.equal(rules.error, undefined);
  assert.deepEqual(rules.active[0].matches, ["a ticket's workers running more than 30 min in all"]);
  const state: PaneState = {
    canvas: null,
    code: null,
    codeSource: { kind: "none" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [],
    fires: [],
    rules,
    problems: [],
    readAt: "2026-12-06T12:00:00Z",
  };
  const list = renderPane(state, { width: 90, color: false, now: "2026-12-06T12:00:00Z" }).join("\n");
  assert.match(list, /ask +"A ticket that runs past 30 minutes waits for me\."/);
  const view = renderPane(state, { width: 90, section: "rules", selected: 0, color: false, now: "2026-12-06T12:00:00Z" }).join("\n");
  assert.match(view.replace(/\s+/g, " "), /a ticket's workers running more than 30 min in all/);
});

test("rule_propose with `usage` round-trips: kept as match.usage, read back, replayed over usage.jsonl", async () => {
  const { data, root, env } = setup104();
  writeUsage104(data, [usageLine104("TDM-41", "task-41", 47), usageLine104("TDM-50", "task-50", 12)]);
  const dir = fs.mkdtempSync(path.join(root, "project-"));
  const answer = await proposeRule(
    { say: "A ticket that runs past 30 minutes waits for me.", verdict: "ask", usage: "wall>30m", example: "wall 47m", id: "slow-ticket", reason: "He said so." },
    { dir, by: "worker-104", env }
  );
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  if (!answer.proposed) return;
  assert.deepEqual(answer.rule.match, { usage: { wallMinutes: 30 } });
  assert.match(answer.tellHuman, /1 would have been parked with a question/);
  const [kept] = readProposals(env).proposals;
  assert.equal(kept.rule.id, "slow-ticket");
  assert.deepEqual(kept.rule.match, { usage: { wallMinutes: 30 } });
  assert.equal(loadRules(env).rules.length, 0, "a proposal is not in force");

  // The object form the rules file holds is taken too, and replaces the waiting proposal.
  const again = await proposeRule(
    { say: "A ticket that runs past 30 minutes waits for me.", verdict: "ask", usage: { wallMinutes: 45, memoryMb: 4096 }, example: "wall 47m", id: "slow-ticket", reason: "He said so." },
    { dir, by: "worker-104", env }
  );
  assert.equal(again.proposed, true, JSON.stringify(again));
  assert.deepEqual(readProposals(env).proposals[0].rule.match, { usage: { wallMinutes: 45, memoryMb: 4096 } });

  // An example under the limit is not caught, and nothing is kept for it.
  const missed = await proposeRule(
    { say: "Ask past an hour.", verdict: "ask", usage: "wall>60m", example: "wall 47m", reason: "He said so." },
    { dir, by: "worker-104", env }
  );
  assert.equal(missed.proposed, false);
  if (!missed.proposed) assert.equal(missed.refusal, "example_not_caught");
});
