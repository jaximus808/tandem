/**
 * Ticket worktrees and landing, against a real throwaway git repo.
 * No network: these call the git layer directly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  chartNotes,
  landTicket,
  prepareWorkspace,
  questionsPath,
  readQuestions,
  removeWorkspace,
  vcsAfterClaim,
  vcsComplete,
  vcsEnabled,
} from "../src/vcs.js";
import type { Gateway } from "../src/gateway.js";
import { writeRepoSettings } from "../src/reposettings.js";

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-vcs-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  sh(cwd, "init", "-q", "-b", "main");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

const EPIC = { epicId: "epic-1234", epicTitle: "Clean history" };

async function claim(cwd: string, n: number) {
  const ws = await prepareWorkspace({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, ...EPIC });
  assert.ok(ws);
  return ws;
}

/** Each test repo gets its own rules file beside it, so no test reads ~/.tandem. */
const gateEnv = (cwd: string) => ({
  ...process.env,
  TANDEM_DECISIONS: path.join(path.dirname(cwd), "tandem", "decisions.json"),
});

function writeRules(cwd: string, text: string) {
  const file = gateEnv(cwd).TANDEM_DECISIONS;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const land = (cwd: string, n: number, title: string, checkCommand?: string) =>
  landTicket({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title, result: "why", checkCommand, env: gateEnv(cwd) });

const pkg = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

/** A repo whose base already has a package.json, for the decision gate. */
function makeNodeRepo() {
  const cwd = makeRepo();
  fs.writeFileSync(path.join(cwd, "package.json"), pkg({ react: "^18.0.0" }));
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "package.json");
  return cwd;
}

const factoryRule = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] },
  example: 'import Anthropic from "@anthropic-ai/sdk";',
};

test("on unless TANDEM_VCS is 0, false, off or no", () => {
  assert.equal(vcsEnabled({}), true, "unset is on");
  assert.equal(vcsEnabled({ TANDEM_VCS: "" }), true, "empty is on");
  assert.equal(vcsEnabled({ TANDEM_VCS: "1" }), true);
  for (const off of ["0", "false", "off", "no", " OFF ", "No"]) {
    assert.equal(vcsEnabled({ TANDEM_VCS: off }), false, `${JSON.stringify(off)} is off`);
  }
});

/** A folder that is not a git repo, a repo with no commits, and a bare repo. */
function noWorktreePlaces(): Array<{ name: string; dir: string }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-vcs-none-")));
  const plain = path.join(root, "plain");
  fs.mkdirSync(plain);
  const empty = path.join(root, "empty");
  fs.mkdirSync(empty);
  sh(empty, "init", "-q", "-b", "main");
  const bare = path.join(root, "bare.git");
  fs.mkdirSync(bare);
  sh(bare, "init", "-q", "--bare", "-b", "main");
  return [
    { name: "not a git repo", dir: plain },
    { name: "a repo with no commits", dir: empty },
    { name: "a bare repo", dir: bare },
  ];
}

test("with the gate on, claim and complete outside a repo with a commit answer as with the flag off", async () => {
  assert.equal(vcsEnabled({}), true);
  for (const { name, dir } of noWorktreePlaces()) {
    // A rules file is present, so the claim would show rules if it got that far.
    const env = { ...gateEnv(dir), TANDEM_VCS_REPO: dir };
    writeRules(dir, JSON.stringify({ rules: [{ ...factoryRule, id: "ask-db", verdict: "ask", say: "Ask first." }] }));
    let reads = 0;
    const gw = {
      get: async () => {
        reads++;
        return { action: { id: "task-1", ticketId: "TDM-1", state: "executing", payload: { title: "T", body: SHARE_PLAN } } };
      },
      claimant: () => "me",
    } as unknown as Gateway;

    assert.equal(await prepareWorkspace({ cwd: dir, taskId: "task-1", ticketId: "TDM-1", ...EPIC }), null, `${name}: no workspace`);
    assert.deepEqual(await vcsAfterClaim(gw, "task-1", undefined, env), {}, `${name}: the claim answer gains nothing`);

    const before = process.env.TANDEM_VCS_REPO;
    process.env.TANDEM_VCS_REPO = dir;
    try {
      const sent: unknown[] = [];
      const args = { id: "task-1", result: "Did it." };
      const out = await vcsComplete(gw, args, async (a) => {
        sent.push(a);
        return { completed: true, action: { id: "task-1" } };
      });
      assert.deepEqual(out, { completed: true, action: { id: "task-1" } }, `${name}: the board's answer, unchanged`);
      assert.deepEqual(sent, [args], `${name}: completed once, with the caller's own arguments`);
    } finally {
      if (before === undefined) delete process.env.TANDEM_VCS_REPO;
      else process.env.TANDEM_VCS_REPO = before;
    }
    assert.equal(reads, 0, `${name}: no extra board read`);
    assert.equal(fs.existsSync(`${dir}-tandem`), false, `${name}: no worktree folder made`);
    if (name !== "not a git repo") {
      assert.throws(() => sh(dir, "config", "--local", "--get-regexp", "^tandem\\."), undefined, `${name}: no tandem.* git config written`);
      assert.equal(sh(dir, "branch", "--list", "tandem/*"), "", `${name}: no tandem branch made`);
    }
  }
});

test("many messy commits land as one commit per ticket, with no merge commits", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  const two = await claim(cwd, 2);
  assert.equal(one.integrationBranch, "tandem/clean-history");
  assert.notEqual(one.path, two.path);

  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  sh(one.path, "add", "-A");
  sh(one.path, "commit", "-q", "-m", "wip 1");
  fs.writeFileSync(path.join(one.path, "b.txt"), "b2\n");
  sh(one.path, "commit", "-qam", "wip 2");
  fs.writeFileSync(path.join(one.path, "b.test.ts"), "t\n"); // left uncommitted on purpose
  fs.writeFileSync(path.join(two.path, "c.txt"), "c\n");

  const first = await land(cwd, 1, "Add b");
  const second = await land(cwd, 2, "Add c");
  assert.equal(first.status, "landed");
  assert.equal(second.status, "landed");
  if (first.status === "landed") {
    assert.equal(first.stat.newTestFiles, 1);
    assert.match(first.patchId, /^[0-9a-f]{40}$/);
  }

  assert.equal(sh(cwd, "log", "--format=%s", "main..tandem/clean-history"), "Add c\nAdd b");
  assert.equal(sh(cwd, "log", "--merges", "--format=%s", "tandem/clean-history"), "");
  assert.equal(sh(cwd, "show", "tandem/clean-history:c.txt"), "c");
  assert.equal(sh(cwd, "status", "--porcelain"), "", "the main checkout is untouched");
});

test("a conflict is reported, and lands after the agent merges", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  const two = await claim(cwd, 2);
  fs.writeFileSync(path.join(one.path, "a.txt"), "from one\n");
  fs.writeFileSync(path.join(two.path, "a.txt"), "from two\n");
  assert.equal((await land(cwd, 1, "One")).status, "landed");

  const clash = await land(cwd, 2, "Two");
  assert.equal(clash.status, "conflict");
  if (clash.status === "conflict") assert.deepEqual(clash.files, ["a.txt"]);
  assert.equal(sh(cwd, "show", "tandem/clean-history:a.txt"), "from one");

  try {
    sh(two.path, "merge", "tandem/clean-history");
  } catch {
    /* conflict markers are expected */
  }
  fs.writeFileSync(path.join(two.path, "a.txt"), "from both\n");
  sh(two.path, "add", "-A");
  sh(two.path, "commit", "-q", "-m", "merge");
  assert.equal((await land(cwd, 2, "Two")).status, "landed");
  assert.equal(sh(cwd, "log", "--merges", "--format=%s", "tandem/clean-history"), "");
  assert.equal(sh(cwd, "show", "tandem/clean-history:a.txt"), "from both");
});

test("a failing check keeps the ticket off the branch", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  const before = sh(cwd, "rev-parse", "tandem/clean-history");

  const failed = await land(cwd, 1, "Add b", "test -f missing.txt");
  assert.equal(failed.status, "check_failed");
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), before);

  fs.writeFileSync(path.join(one.path, "missing.txt"), "now here\n");
  assert.equal((await land(cwd, 1, "Add b", "test -f missing.txt")).status, "landed");
  assert.equal(sh(cwd, "rev-list", "--count", "main..tandem/clean-history"), "1");
});

test("a worktree the worker is already in is adopted, landed from, and kept with its branch", async () => {
  const cwd = makeRepo();
  await assert.rejects(
    prepareWorkspace({ cwd, taskId: "task-1", ticketId: "TDM-1", ...EPIC, workspace: cwd }),
    /main checkout/
  );
  const own = path.join(path.dirname(cwd), "own");
  sh(cwd, "worktree", "add", "-q", "-b", "agent-own", own);
  fs.writeFileSync(path.join(own, "b.txt"), "b\n");
  sh(own, "add", "-A");
  sh(own, "commit", "-q", "-m", "wip");
  const ownHead = sh(own, "rev-parse", "HEAD");

  const ws = await prepareWorkspace({ cwd, taskId: "task-1", ticketId: "TDM-1", ...EPIC, workspace: own });
  assert.equal(ws?.path, own);
  assert.equal(ws?.adopted, true);
  assert.equal(fs.existsSync(path.join(path.dirname(cwd), "repo-tandem", "TDM-1")), false, "no Tandem worktree made");

  // Another ticket lands first, so the check must run on the merged tree.
  const two = await claim(cwd, 2);
  fs.writeFileSync(path.join(two.path, "c.txt"), "c\n");
  assert.equal((await land(cwd, 2, "Add c")).status, "landed");

  assert.equal((await land(cwd, 1, "Add b", "test -f b.txt && test -f c.txt")).status, "landed");
  assert.equal(sh(cwd, "log", "--format=%s", "main..tandem/clean-history"), "Add b\nAdd c");
  assert.equal(sh(cwd, "show", "tandem/clean-history:b.txt"), "b");

  await removeWorkspace(cwd, { taskId: "task-1", ticketId: "TDM-1" });
  assert.ok(fs.existsSync(path.join(own, "b.txt")), "the adopted worktree is kept");
  assert.equal(sh(own, "symbolic-ref", "--short", "HEAD"), "agent-own", "still on its own branch");
  assert.equal(sh(own, "rev-parse", "agent-own"), ownHead, "its branch did not move");
  assert.equal(sh(own, "status", "--porcelain"), "");
});

test("a deny rule refuses the Claude API dependency, and the ticket lands once it is removed", async () => {
  const cwd = makeNodeRepo();
  writeRules(cwd, JSON.stringify({ rules: [factoryRule] }));
  const one = await claim(cwd, 1);
  fs.writeFileSync(path.join(one.path, "package.json"), pkg({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }));
  fs.writeFileSync(path.join(one.path, "agent.ts"), "// TODO: retry on 429\nexport const run = () => 1;\n");
  const before = sh(cwd, "rev-parse", "tandem/clean-history");

  const denied = await land(cwd, 1, "Add the agent", "true");
  assert.equal(denied.status, "decision_denied");
  if (denied.status === "decision_denied") {
    assert.deepEqual(
      denied.hits.map((h) => `${h.ruleId}:${h.kind}:${h.found}`),
      ["factory-sdk:deps:@anthropic-ai/sdk"]
    );
    assert.equal(denied.hits[0].say, "Use the Factory SDK, not the Claude API.");
  }
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), before, "the integration branch did not move");

  fs.writeFileSync(path.join(one.path, "package.json"), pkg({ react: "^18.0.0" }));
  sh(one.path, "commit", "-qam", "drop the Claude API");
  const landed = await land(cwd, 1, "Add the agent", "true");
  assert.equal(landed.status, "landed");
  if (landed.status === "landed") {
    assert.deepEqual(landed.notes?.map((n) => `${n.kind}:${n.file}:${n.line}`), ["shortcut:agent.ts:1"]);
  }
  assert.equal(sh(cwd, "show", "tandem/clean-history:package.json"), pkg({ react: "^18.0.0" }).trim());
});

test("a new dependency no rule covers parks once, then lands after an allow rule", async () => {
  const cwd = makeNodeRepo();
  const one = await claim(cwd, 1);
  fs.writeFileSync(path.join(one.path, "package.json"), pkg({ react: "^18.0.0", stripe: "^14.0.0" }));
  const before = sh(cwd, "rev-parse", "tandem/clean-history");

  const parked = await land(cwd, 1, "Add billing");
  assert.equal(parked.status, "decision");
  const again = await land(cwd, 1, "Add billing");
  assert.equal(again.status, "decision");
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), before, "a parked ticket does not land");

  const env = gateEnv(cwd);
  assert.equal(path.dirname(questionsPath(env)), path.dirname(env.TANDEM_DECISIONS));
  const open = readQuestions(env).questions;
  assert.equal(open.length, 1, "asked once, not once per task_complete");
  assert.equal(open[0].status, "open");
  assert.equal(open[0].about.name, "stripe");
  assert.match(open[0].question, /TDM-1 "Add billing": new dependency stripe/);

  writeRules(cwd, JSON.stringify({
    rules: [{ id: "stripe-ok", say: "Stripe is fine.", verdict: "allow", match: { deps: ["stripe"] }, example: '"stripe": "^14.0.0"' }],
  }));
  assert.equal((await land(cwd, 1, "Add billing")).status, "landed");
  assert.equal(readQuestions(env).questions[0].status, "resolved");
});

test("a malformed rules file refuses the landing and names the bad rule", async () => {
  const cwd = makeRepo();
  writeRules(cwd, JSON.stringify({ rules: [{ ...factoryRule, verdict: "nope" }] }));
  const one = await claim(cwd, 1);
  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  const before = sh(cwd, "rev-parse", "tandem/clean-history");

  const refused = await land(cwd, 1, "Add b");
  assert.equal(refused.status, "decision_error");
  if (refused.status === "decision_error") {
    assert.equal(refused.ruleId, "factory-sdk");
    assert.match(refused.error, /rule "factory-sdk": "verdict" must be deny, ask or allow/);
  }
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), before);
});

test("the claim answer lists this repo's deny and ask rules, and says when the file is malformed", async () => {
  const cwd = makeRepo();
  const env = { ...gateEnv(cwd), TANDEM_VCS_REPO: cwd };
  const gw = { get: async () => ({ action: { id: "task-1", ticketId: "TDM-1" } }) } as unknown as Gateway;
  const rule = (id: string, say: string, verdict: string, scope?: object) => ({
    ...factoryRule, id, verdict, say, ...(scope ? { scope } : {}),
  });

  assert.equal("_decisions" in (await vcsAfterClaim(gw, "task-1", undefined, env)), false, "no rules file adds nothing");

  writeRules(cwd, JSON.stringify({
    rules: [
      rule("ask-db", "Ask before any new database.", "ask"),
      rule("factory-sdk", factoryRule.say, "deny", { repos: ["repo"], paths: ["src/**"] }),
      rule("other-repo", "Not here.", "deny", { repos: ["elsewhere"] }),
      rule("sdk-ok", "Fine in scripts.", "allow", { repos: ["repo"] }),
    ],
  }));
  const shown = await vcsAfterClaim(gw, "task-1", undefined, env);
  assert.ok((shown.workspace as { path?: string }).path, "the worktree is still made");
  const lines = String(shown._decisions).split("\n").slice(1);
  assert.deepEqual(lines, [
    `- deny (factory-sdk): "${factoryRule.say}" Only in src/**.`,
    `- ask (ask-db): "Ask before any new database."`,
  ]);

  writeRules(cwd, "{ not json");
  const bad = await vcsAfterClaim(gw, "task-1", undefined, env);
  assert.match(String(bad._decisions), /cannot be used.*not valid JSON/);
  assert.ok((bad.workspace as { path?: string }).path, "a malformed file never fails the claim");
});

// ── the planned statechart against the one the result states ──

const SHARE_PLAN = [
  "Share a note.",
  "",
  "Statechart: share",
  "  idle -> sending : share",
  "  sending -> sent [final] : delivered",
  "  sending -> failed : bounced",
  "  failed -> sending : retry",
].join("\n");

const landCharted = (cwd: string, n: number, body: string, result: string) =>
  landTicket({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title: `Share ${n}`, body, result, env: gateEnv(cwd) });

test("a landing notes each planned transition the built chart lacks and each it adds, says when none is stated, and adds nothing without a plan", async () => {
  const cwd = makeRepo();
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join((await claim(cwd, n)).path, `f${n}.txt`), `${n}\n`);
  const built = [
    "Built it.",
    "",
    "Statechart: Share",
    "  idle -> sending : share",
    "  sending -> sent [final] : delivered",
    "  sending -> failed : bounced",
    "  failed -> idle : dismiss",
  ].join("\n");

  const differs = await landCharted(cwd, 1, SHARE_PLAN, built);
  assert.equal(differs.status, "landed", "a difference never stops a landing");
  assert.deepEqual(differs.status === "landed" ? differs.notes : undefined, [
    { kind: "chart", text: '"share" planned, not in the built chart: failed → sending : retry' },
    { kind: "chart", text: '"share" built, not planned: failed → idle : dismiss' },
  ]);

  const none = await landCharted(cwd, 2, SHARE_PLAN, "Built it.");
  assert.equal(none.status, "landed");
  assert.deepEqual(none.status === "landed" ? none.notes?.map((n) => n.text) : undefined, [
    'the ticket plans chart "share" and the result states none; a Statechart: block in the result, in the same format, states what was built',
  ]);

  const unplanned = await landCharted(cwd, 3, "Add a file.", built);
  assert.equal(unplanned.status, "landed");
  assert.equal("notes" in unplanned, false, "no planned chart: the landing is what it was");
});

test("the claim answer asks for the built chart only when the ticket plans one", async () => {
  const cwd = makeRepo();
  const env = { ...gateEnv(cwd), TANDEM_VCS_REPO: cwd };
  const gw = (body: string) => ({ get: async () => ({ action: { id: "task-1", ticketId: "TDM-1", payload: { body } } }) }) as unknown as Gateway;
  const asked = await vcsAfterClaim(gw(SHARE_PLAN), "task-1", undefined, env);
  assert.match(String(asked._statechart), /plans a statechart, "share"\. End your task_complete result with a Statechart: block/);
  assert.equal("_statechart" in (await vcsAfterClaim(gw("Add a file."), "task-1", undefined, env)), false);
});

test("chart notes name the built chart's own problems by line of the result, and stop at five", () => {
  const broken = "Built it.\nStatechart: share\n  idle -> sending : share\n  sending then sent";
  assert.ok(
    chartNotes(SHARE_PLAN, broken).some((n) => n.text.startsWith('"share" in the result, line 4 (error): cannot read "sending then sent"')),
    "a problem in the built chart is told by its line in the result"
  );
  const many = chartNotes(SHARE_PLAN, "Statechart: share\n  x -> y [final] : go\n  x -> z [final] : stop");
  assert.equal(many.length, 6);
  assert.match(many[5].text, /^\+\d+ more$/);
  assert.deepEqual(chartNotes(undefined, broken), [], "no plan, nothing");
});

// ── a worker already in a worktree ──────────────────────────────────────────

/** A board read for ticket TDM-1 of the test epic. */
const oneTicket = {
  get: async () => ({
    action: { id: "task-1", ticketId: "TDM-1", state: "executing", claimedBy: "me", payload: { title: "Add b", body: "" } },
    epic: { id: EPIC.epicId, title: EPIC.epicTitle },
  }),
  claimant: () => "me",
} as unknown as Gateway;

/** A repo and a worktree of it on its own branch, made the way an orchestrator makes one for a worker. */
function repoWithOwnWorktree() {
  const cwd = makeRepo();
  const own = path.join(path.dirname(cwd), "worktrees", "add-b");
  sh(cwd, "worktree", "add", "-q", "-b", "add-b", own);
  return { cwd, own, tandemDir: path.join(path.dirname(cwd), "repo-tandem") };
}

test("a gateway started inside a linked worktree adopts it, makes no worktree, and leaves it and its branch after landing", async () => {
  const { cwd, own, tandemDir } = repoWithOwnWorktree();
  const env = { ...gateEnv(cwd), TANDEM_VCS_REPO: own };
  const answer = await vcsAfterClaim(oneTicket, "task-1", undefined, env);
  const ws = answer.workspace as { path: string; branch: string; adopted?: boolean; auto?: boolean };
  assert.deepEqual([ws.path, ws.branch, ws.adopted, ws.auto], [own, "add-b", true, true]);
  assert.match(String(answer._workspace), /^Your session started in .*add-b, a worktree of this repo on branch add-b, so Tandem adopted it/);
  assert.match(String(answer._workspace), /task_claim with workspace "new" makes a fresh worktree instead\./);
  assert.equal(fs.existsSync(tandemDir), false, "no Tandem worktree made");

  fs.writeFileSync(path.join(own, "b.txt"), "b\n");
  const dirty = await landTicket({ cwd: own, taskId: "task-1", ticketId: "TDM-1", title: "Add b", env });
  assert.equal(dirty.status, "blocked");
  assert.match((dirty as { reason: string }).reason, /uncommitted changes\. It is your own worktree, so Tandem does not commit there/);
  sh(own, "add", "-A");
  sh(own, "commit", "-q", "-m", "b");
  const head = sh(own, "rev-parse", "HEAD");
  assert.equal((await landTicket({ cwd: own, taskId: "task-1", ticketId: "TDM-1", title: "Add b", env })).status, "landed");
  await removeWorkspace(own, { taskId: "task-1", ticketId: "TDM-1" }, env);
  assert.equal(sh(cwd, "show", "tandem/clean-history:b.txt"), "b");
  assert.equal(sh(own, "rev-parse", "add-b"), head, "its branch did not move");
  assert.equal(sh(own, "symbolic-ref", "--short", "HEAD"), "add-b");
  assert.equal(sh(own, "status", "--porcelain"), "", "nothing swept, reset or left behind");
});

test('workspace "new" makes a fresh worktree; a main checkout, a detached worktree or a Tandem branch adopts nothing', async () => {
  const { cwd, own, tandemDir } = repoWithOwnWorktree();
  const fresh = await vcsAfterClaim(oneTicket, "task-1", "new", { ...gateEnv(cwd), TANDEM_VCS_REPO: own });
  assert.equal((fresh.workspace as { path: string }).path, path.join(tandemDir, "TDM-1"));
  assert.equal((fresh.workspace as { adopted?: boolean }).adopted, undefined);

  const main = await vcsAfterClaim(oneTicket, "task-1", undefined, { ...gateEnv(cwd), TANDEM_VCS_REPO: cwd });
  assert.equal((main.workspace as { path: string }).path, path.join(tandemDir, "TDM-1"), "the main checkout is never adopted");

  for (const [name, args] of [
    ["detached", ["--detach"]],
    ["on-epic", ["-b", "tandem/other-epic"]],
  ] as const) {
    const dir = path.join(path.dirname(cwd), "worktrees", name);
    sh(cwd, "worktree", "add", "-q", ...args, dir);
    const got = await vcsAfterClaim(oneTicket, "task-1", undefined, { ...gateEnv(cwd), TANDEM_VCS_REPO: dir });
    assert.equal((got.workspace as { path: string }).path, path.join(tandemDir, "TDM-1"), `${name}: not adopted`);
  }
});

test("adopt: never makes a fresh worktree even when passed a path, and says why", async () => {
  const { cwd, own } = repoWithOwnWorktree();
  const data = path.join(path.dirname(cwd), "data");
  const env = { ...gateEnv(cwd), TANDEM_DATA_DIR: data, TANDEM_VCS_REPO: cwd };
  writeRepoSettings(cwd, { adopt: "never" }, env);
  const passed = await vcsAfterClaim(oneTicket, "task-1", own, env);
  const ws = passed.workspace as { path: string; adopted?: boolean; notAdopted?: string };
  assert.equal(ws.path, path.join(path.dirname(cwd), "repo-tandem", "TDM-1"));
  assert.equal(ws.adopted, undefined);
  assert.match(String(passed._workspace), /add-b was not adopted: adopt is never for repo \(repos\.json\), so Tandem made a fresh worktree\. Bring over anything/);

  const started = await vcsAfterClaim(oneTicket, "task-1", undefined, { ...env, TANDEM_VCS_REPO: own });
  assert.match(String(started._workspace), /add-b was not adopted: adopt is never for repo/);
  assert.equal(sh(own, "symbolic-ref", "--short", "HEAD"), "add-b", "the worker's worktree is untouched");
});

// ── a record that is not lost ───────────────────────────────────────────────

const recordOf = (cwd: string, key: string) => {
  try {
    return sh(cwd, "config", "--local", "--get", `tandem.${key}.integration`);
  } catch {
    return "";
  }
};

test("claims made at the same moment each keep their record, so each one lands", async () => {
  const cwd = makeRepo();
  // The epic's branch exists already, as it does for every claim after an epic's first.
  await claim(cwd, 1);
  const tickets = Array.from({ length: 12 }, (_, i) => i + 2);
  await Promise.all(tickets.map((n) => claim(cwd, n)));
  const lost = tickets.filter((n) => recordOf(cwd, `tdm-${n}`) !== "tandem/clean-history");
  assert.deepEqual(lost, [], "every ticket's landing branch is recorded");
});

test("an epic's first claims, made at the same moment, all land on one branch", async () => {
  const cwd = makeRepo();
  const tickets = Array.from({ length: 12 }, (_, i) => i + 1);
  const made = await Promise.all(tickets.map((n) => claim(cwd, n)));
  assert.deepEqual([...new Set(made.map((ws) => ws.integrationBranch))], ["tandem/clean-history"]);
  assert.deepEqual([...new Set(tickets.map((n) => recordOf(cwd, `tdm-${n}`)))], ["tandem/clean-history"]);
  assert.equal(sh(cwd, "config", "--local", "--get", "tandem.epic-1234.branch"), "tandem/clean-history");
  assert.equal(sh(cwd, "branch", "--list", "tandem/*").split("\n").length, 1, "one epic branch, no second one beside it");
});

/** Complete TDM-`n` through the seam from `cwd`, as the gateway would; returns the answer and what reached the board. */
async function completeFrom(cwd: string, n: number, epic: { id: string; title: string } | undefined = { id: EPIC.epicId, title: EPIC.epicTitle }) {
  const gw = {
    get: async () => ({
      action: { id: `task-${n}`, ticketId: `TDM-${n}`, state: "executing", claimedBy: "me", payload: { title: `Ticket ${n}`, body: "" } },
      ...(epic ? { epic } : {}),
    }),
    claimant: () => "me",
  } as unknown as Gateway;
  const saved = { ...process.env };
  Object.assign(process.env, { ...gateEnv(cwd), TANDEM_VCS_REPO: cwd, TANDEM_DATA_DIR: path.join(path.dirname(cwd), "tandem") });
  delete process.env.TANDEM_VCS_WORKTREES;
  delete process.env.TANDEM_VCS_CHECK;
  delete process.env.TANDEM_VCS_KEEP;
  const sent: Array<Record<string, unknown>> = [];
  try {
    const out = (await vcsComplete(gw, { id: `task-${n}`, result: "Did it." }, async (a) => {
      sent.push(a);
      return { completed: true, action: { id: `task-${n}` } };
    })) as Record<string, unknown> & { landing?: { status: string }; _landing?: string };
    return { out, sent };
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("a ticket whose record is gone still lands on its epic's branch, and the board is told", async () => {
  const cwd = makeRepo();
  const ws = await claim(cwd, 1);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  // What a claim that lost the config lock left behind: the worktree, and no record of its branch.
  sh(cwd, "config", "--local", "--unset", "tandem.tdm-1.integration");

  const { out, sent } = await completeFrom(cwd, 1);
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "landed");
  assert.equal(sh(cwd, "show", "tandem/clean-history:b.txt"), "b");
  assert.match(String(sent[0].result), /^Did it\.\n\nLanded [0-9a-f]{10} on tandem\/clean-history /);
  assert.match(String(sent[0].result), /- record: this ticket's record of its landing branch was missing; it landed on its epic's branch tandem\/clean-history/);
  assert.equal(fs.existsSync(ws.path), false, "the worktree is removed, as after any landing");
  assert.equal(sh(cwd, "branch", "--list", "tandem-wip/*"), "");
});

test("with the record gone and no branch known for its epic, the ticket is not completed and its work is left alone", async () => {
  const cwd = makeRepo();
  const ws = await claim(cwd, 1);
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  sh(cwd, "config", "--local", "--unset", "tandem.tdm-1.integration");
  sh(cwd, "config", "--local", "--unset", "tandem.epic-1234.branch");
  const tip = sh(cwd, "rev-parse", "tandem/clean-history");

  const { out, sent } = await completeFrom(cwd, 1);
  assert.equal(out.completed, false);
  assert.equal(out.landing?.status, "blocked");
  assert.match(String(out._landing), /has no record of the branch it lands on, so nothing landed and the ticket is still executing\. Do not move the work yourself: tell the human it is on tandem-wip\/tdm-1\./);
  assert.deepEqual(sent, [], "nothing reached the board");
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), tip);
  assert.equal(fs.readFileSync(path.join(ws.path, "b.txt"), "utf8"), "b\n", "the worktree is as the worker left it");
  assert.equal(sh(ws.path, "status", "--porcelain"), "?? b.txt", "nothing was committed for it");
});

test("a folder at the ticket's path that is not its Tandem worktree, with no record, completes as without git", async () => {
  const cwd = makeRepo();
  const other = path.join(path.dirname(cwd), "repo-tandem", "TDM-1");
  sh(cwd, "worktree", "add", "-q", "-b", "mine", other);
  const { out, sent } = await completeFrom(cwd, 1);
  assert.deepEqual(out, { completed: true, action: { id: "task-1" } });
  assert.deepEqual(sent, [{ id: "task-1", result: "Did it." }]);
  assert.equal(sh(other, "symbolic-ref", "--short", "HEAD"), "mine");
});

test("a recorded worktree that is not there completes with that said in the result", async () => {
  const cwd = makeRepo();
  const ws = await claim(cwd, 1);
  sh(cwd, "worktree", "remove", "--force", ws.path);
  const { out, sent } = await completeFrom(cwd, 1);
  assert.equal(out.completed, true);
  assert.equal(sent[0].result, `Did it.\n\nNothing landed: Tandem has no worktree for this ticket (${ws.path} is not there). Its work is wherever the worker left it.`);
});

test("a ticket's worktree folder deleted by hand is made again at the next claim, and other worktrees are left alone", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  const two = await claim(cwd, 2);
  fs.rmSync(one.path, { recursive: true, force: true });
  const again = await claim(cwd, 1);
  assert.deepEqual([again.path, again.branch, again.reused], [one.path, "tandem-wip/tdm-1", false]);
  assert.equal(sh(again.path, "symbolic-ref", "--short", "HEAD"), "tandem-wip/tdm-1");
  assert.equal(sh(two.path, "symbolic-ref", "--short", "HEAD"), "tandem-wip/tdm-2");
});
