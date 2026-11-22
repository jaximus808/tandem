/**
 * `tandem-mcp decisions`: list the parked questions, answer one as a rule, and
 * refuse to answer without a terminal. Real throwaway git repos, no network.
 * Every test points TANDEM_DECISIONS at a temp dir, so ~/.tandem is never read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { answerQuestion, appendRule, listText } from "../src/decisions-cli.js";
import { loadRules, RulesFileError } from "../src/decisions.js";
import { landTicket, prepareWorkspace, questionsPath, readQuestions, writeQuestions } from "../src/vcs.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

/** A repo with react in package.json, its rules dir beside it, and one ticket that adds stripe. */
async function parkedStripe() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-decisions-cli-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0" }));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };

  const ws = await prepareWorkspace({ cwd, taskId: "task-1", ticketId: "TDM-1", epicId: "epic-1", epicTitle: "Shop" });
  assert.ok(ws);
  fs.writeFileSync(path.join(ws.path, "package.json"), manifest({ react: "^18.0.0", stripe: "^14.0.0" }));
  const land = (from = cwd) =>
    landTicket({ cwd: from, taskId: "task-1", ticketId: "TDM-1", title: "Add billing", result: "Billing needs Stripe checkout.", env });
  assert.equal((await land()).status, "decision");
  return { cwd, env, ws, land };
}

test("a parked ask is listed, and a deny answer becomes a rule that refuses the same diff", async () => {
  const { cwd, env, ws, land } = await parkedStripe();

  const [q] = readQuestions(env).questions;
  const listed = listText(env);
  assert.match(listed, new RegExp(`${q.id}  \\[shop\\] TDM-1 "Add billing": new dependency stripe`));
  assert.match(listed, /Repo already has: react\./);
  assert.match(listed, /Agent said: "Billing needs Stripe checkout\."/);

  const done = answerQuestion(q.id, { verdict: "deny" }, env, { by: "owner", now: new Date("2026-11-21T12:00:00Z") });
  assert.equal(done.rule.verdict, "deny");
  assert.deepEqual(done.rule.scope, { repos: [cwd] });
  assert.deepEqual(loadRules(env).rules.map((r) => r.id), [done.rule.id], "the rule is in the owner's file");
  assert.equal(readQuestions(env).questions[0].status, "answered");
  assert.match(listText(env), /No open questions/);

  // Landed from the ticket's own worktree: a repo-scoped rule must still apply there.
  const refused = await land(ws.path);
  assert.equal(refused.status, "decision_denied");
  if (refused.status === "decision_denied") {
    assert.deepEqual(refused.hits.map((h) => `${h.ruleId}:${h.found}`), [`${done.rule.id}:stripe`]);
    assert.equal(refused.hits[0].say, "Do not add the dependency stripe in shop.");
  }
});

test("an allow answer lets the ticket land; a malformed rules file is never overwritten", async () => {
  const { env, land } = await parkedStripe();
  const [q] = readQuestions(env).questions;
  const done = answerQuestion(q.id, { verdict: "allow" }, env, { by: "owner" });
  assert.equal((await land()).status, "landed");

  const file = env.TANDEM_DECISIONS;
  const broken = `{ "rules": [ { "id": "half-written" } ] }\n`;
  fs.writeFileSync(file, broken);
  assert.throws(() => appendRule({ ...done.rule, id: "another" }, env), RulesFileError);
  assert.equal(fs.readFileSync(file, "utf8"), broken, "the bad file is left as it was");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), []);
});

test("answering refuses without a terminal; listing does not need one", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-decisions-cli-tty-")));
  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DECISIONS: path.join(root, "decisions.json") };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  writeQuestions(
    {
      questions: [
        {
          id: "q-0000beef",
          key: "k",
          status: "open",
          question: 'TDM-1 "Add billing": new dependency stripe in package.json (package.json:3). Allow it?',
          repo: root,
          branch: "tandem/shop",
          ticket: { taskId: "task-1", ticketId: "TDM-1", title: "Add billing" },
          about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
          askedAt: "2026-11-21T00:00:00Z",
        },
      ],
    },
    env
  );
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "decisions", ...args], {
      cwd: PKG_DIR,
      env: { ...env, ...extra },
      input: "y\n", // piped stdin: not a TTY
      encoding: "utf8",
    });

  const piped = cli(["answer", "q-0000beef", "allow"]);
  assert.equal(piped.status, 1, piped.stderr);
  assert.match(piped.stderr, /refusing to answer: stdin is not a terminal/);
  const inClaude = cli(["answer", "q-0000beef", "allow"], { CLAUDE_CODE_CHILD_SESSION: "1" });
  assert.notEqual(inClaude.status, 0);
  assert.match(inClaude.stderr, /inside a Claude Code session/);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS!), false, "no rule was written");
  assert.equal(readQuestions(env).questions[0].status, "open");
  assert.equal(path.dirname(questionsPath(env)), root);

  const list = cli([]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /q-0000beef  \[.+\] TDM-1 "Add billing"/);
});
