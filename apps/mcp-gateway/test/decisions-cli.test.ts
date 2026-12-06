/**
 * `tdmcli decisions`: list the parked questions, answer one as a rule, and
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

import {
  answerQuestion,
  appendRule,
  dropRule,
  listText,
  parseAnswer,
  parseRuleArgs,
  replayRule,
  restoreRule,
  RuleNotCaughtError,
  rulesText,
  saveRule,
} from "../src/decisions-cli.js";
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
  assert.match(rulesText(env), new RegExp(`${done.rule.id}  deny  1 hit, last fired \\d{4}-\\d\\d-\\d\\d`));
});

test("an answer with `say` makes the owner's words what the refused agent reads; the command line never sets it", async () => {
  const { env, ws, land } = await parkedStripe();
  const [q] = readQuestions(env).questions;
  const said = "no, we bill through Paddle";
  const done = answerQuestion(q.id, { verdict: "deny", say: said }, env, { by: "owner" });
  assert.deepEqual([done.rule.id, done.rule.say], ["deny-stripe", said], "the id is generated as before; only the sentence changes");
  const refused = await land(ws.path);
  assert.equal(refused.status, "decision_denied");
  if (refused.status === "decision_denied") assert.equal(refused.hits[0].say, said);

  for (const words of [["allow"], ["deny"], ["use", "the", "Factory", "SDK"]]) assert.equal(parseAnswer(words).say, undefined, words.join(" "));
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

const FACTORY = ["Use the Factory SDK, not the Claude API.", "--deny", "--dep", "@anthropic-ai/sdk", "--import", "@anthropic-ai/sdk"];

test("rule: a rule its own patterns do not catch is refused and nothing is written", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-rule-write-")));
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "decisions.json") };

  const miss = await parseRuleArgs([...FACTORY, "--example", 'import OpenAI from "openai";'], { cwd: root });
  assert.throws(() => saveRule(miss.rule, env), RuleNotCaughtError);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "nothing was written");

  // A manifest line with no file named is caught as a package.json line, and saved with that file.
  const hit = await parseRuleArgs([...FACTORY, "--example", '"@anthropic-ai/sdk": "^0.30.0"'], { cwd: root });
  const saved = saveRule(hit.rule, env);
  assert.deepEqual(saved.rule.example, { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0"' });
  assert.match(rulesText(env), /use-the-factory-sdk-not-the-claude-api  deny  0 hits, never fired/);

  dropRule(saved.rule.id, env);
  assert.deepEqual(loadRules(env).rules, [], "a retired rule is no longer read");
  assert.equal(JSON.parse(fs.readFileSync(env.TANDEM_DECISIONS, "utf8")).retired[0].id, saved.rule.id);
});

test("rule: the replay reports the one commit that added the banned package; only --dry-run runs without a terminal", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-rule-replay-")));
  const cwd = path.join(root, "hackathon");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  const commit = (msg: string, deps: Record<string, string>, extra?: [string, string]) => {
    fs.writeFileSync(path.join(cwd, "package.json"), manifest(deps));
    if (extra) fs.writeFileSync(path.join(cwd, extra[0]), extra[1]);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
    return git(cwd, "rev-parse", "--short", "HEAD");
  };
  commit("base", { react: "^18.0.0" });
  const banned = commit("Add the agent", { react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" });
  commit("Add a readme", { react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }, ["README.md", "Agent demo.\n"]);

  const { rule } = await parseRuleArgs([...FACTORY, "--example", 'import Anthropic from "@anthropic-ai/sdk";'], { cwd });
  const replay = await replayRule(rule, cwd);
  assert.equal(replay.scanned, 3);
  assert.deepEqual(replay.matched.map((m) => `${m.sha}:${m.hit.kind}:${m.hit.found}`), [`${banned}:deps:@anthropic-ai/sdk`]);

  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  const cli = (args: string[]) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "rule", ...args], {
      cwd: PKG_DIR,
      env,
      input: "y\n", // piped stdin: not a TTY
      encoding: "utf8",
    });
  const args = [...FACTORY, "--example", 'import Anthropic from "@anthropic-ai/sdk";', "-C", cwd];
  const dry = cli([...args, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, new RegExp(`all 3 commits of hackathon: 1 would have been refused:\\n  ${banned} `));
  const write = cli(args);
  assert.equal(write.status, 1, write.stderr);
  assert.match(write.stderr, /refusing to write: stdin is not a terminal/);
  assert.match(write.stderr, /calls the MCP tool `rule_propose`/, "the refusal an agent reads names rule_propose");
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS!), false, "no rule was written");
});

test("rule --in: the line is caught under the folder and not outside it; --not-in leaves a file out; the example must be inside; the saved rule carries the scope", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-rule-in-")));
  const cwd = path.join(root, "app");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  const LINE = '  return "Your rules";';
  const commit = (msg: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
    return git(cwd, "rev-parse", "--short", "HEAD");
  };
  commit("base", "package.json", manifest({ react: "^18.0.0" }));
  const pane = commit("Pane heading", "src/pane/render.ts", `export function heading() {\n${LINE}\n}\n`);
  const readme = commit("Readme names the section", "README.md", `The pane says:\n${LINE}\n`);
  const generated = commit("Generated strings", "src/pane/gen/strings.ts", `export function g() {\n${LINE}\n}\n`);

  const RULE = ["Pane text names the thing.", "--ask", "--line", '"[^"]*\\b[Yy]our\\b', "--example", LINE];
  const IN = ["--in", "src/pane/**", "--example-file", "src/pane/render.ts"];
  const shas = async (args: string[]) => (await replayRule((await parseRuleArgs(args, { cwd })).rule, cwd)).matched.map((m) => m.sha);

  // No scope: every commit that adds the line, the README one included.
  assert.deepEqual(await shas(RULE), [generated, readme, pane]);
  // --path is one more match, not a limit: it catches no less.
  assert.deepEqual(await shas([...RULE, "--path", "src/pane/**"]), [generated, readme, pane]);
  // --in: only under src/pane.
  assert.deepEqual(await shas([...RULE, ...IN]), [generated, pane]);
  // --not-in leaves out a file inside --in.
  assert.deepEqual(await shas([...RULE, ...IN, "--not-in", "src/pane/gen/**"]), [pane]);

  const scoped = await parseRuleArgs([...RULE, ...IN, "--in", "src/board/", "--not-in=src/pane/gen/**"], { cwd });
  assert.deepEqual(scoped.rule.scope, { paths: ["src/pane/**", "src/board/"], except: ["src/pane/gen/**"] });
  assert.deepEqual(scoped.rule.match, { lines: ['"[^"]*\\b[Yy]our\\b'] }, "--in is scope, not a match");

  // The example's file must be where the rule looks.
  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  const outside = await parseRuleArgs([...RULE, "--in", "src/pane/**", "--example-file", "README.md"], { cwd });
  assert.throws(() => saveRule(outside.rule, env), (e: unknown) => e instanceof RuleNotCaughtError && /the example's file README\.md is outside the rule's scope \(--in src\/pane\/\*\*\)/.test(e.message));
  const excepted = await parseRuleArgs([...RULE, ...IN, "--not-in", "src/pane/render.ts"], { cwd });
  assert.throws(() => saveRule(excepted.rule, env), /src\/pane\/render\.ts is left out of the rule by --not-in src\/pane\/render\.ts/);
  const noFile = await parseRuleArgs([...RULE, "--in", "src/pane/**"], { cwd });
  assert.throws(() => saveRule(noFile.rule, env), /looks only in src\/pane\/\*\*, so the example line must be in a file there: name one with --example-file/);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS!), false, "nothing was written");
  // Scope with nothing to match is not a rule; an absolute path is not a glob from the repo's root.
  await assert.rejects(parseRuleArgs(["Pane only.", "--ask", "--in", "src/pane/**", "--example", LINE], { cwd }), /--in and --not-in only limit where those look/);
  await assert.rejects(parseRuleArgs([...RULE, "--in", path.join(cwd, "src/pane")], { cwd }), /give a path glob from the repo's root/);

  // The dry run names the scope, counts only what the scoped rule catches, and writes nothing.
  const cli = (args: string[]) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "rule", ...args, "-C", cwd, "--dry-run"], {
      cwd: PKG_DIR,
      env,
      input: "y\n", // piped stdin: not a TTY
      encoding: "utf8",
    });
  const dry = cli([...RULE, ...IN, "--not-in", "src/pane/gen/**"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^Rule: pane-text-names-the-thing  ask  "Pane text names the thing\."  in every repo, only in src\/pane\/\*\*, not in src\/pane\/gen\/\*\*  match: lines /m);
  assert.match(dry.stdout, /^Example caught in src\/pane\/render\.ts: lines "Your\.$/m);
  assert.match(dry.stdout, new RegExp(`all 4 commits of app, only in src/pane/\\*\\*, not in src/pane/gen/\\*\\*: 1 would have been parked with a question:\\n  ${pane} `));
  assert.match(dry.stdout, /^Note: --in and --not-in hold where a diff is read .* a ticket that names no path is not held by a rule limited with --in\.$/m);
  const refused = cli([...RULE, "--in", "src/pane/**", "--example-file", "README.md"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /^tandem rule: not saved: the example's file README\.md is outside the rule's scope \(--in src\/pane\/\*\*\)/m);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS!), false, "a dry run wrote nothing");

  // Saved: the file carries scope.paths and scope.except, and the gate reads them back.
  const kept = await parseRuleArgs([...RULE, ...IN, "--not-in", "src/pane/gen/**"], { cwd });
  const saved = saveRule(kept.rule, env);
  assert.deepEqual(JSON.parse(fs.readFileSync(env.TANDEM_DECISIONS!, "utf8")).rules[0].scope, { paths: ["src/pane/**"], except: ["src/pane/gen/**"] });
  assert.deepEqual(loadRules(env).rules[0].scope, saved.rule.scope);
  assert.deepEqual((await replayRule(loadRules(env).rules[0], cwd)).matched.map((m) => m.sha), [pane]);

  // An allow rule takes --in too: the diff matcher reads its scope, as an exception at those paths only.
  const allow = await parseRuleArgs(["Scripts may call the Claude API.", "--allow", "--host", "api.anthropic.com", "--in", "scripts/**", "--example", 'fetch("https://api.anthropic.com/v1")', "--example-file", "scripts/eval.ts"], { cwd });
  assert.deepEqual(allow.rule.scope, { repos: [cwd], paths: ["scripts/**"] });
  assert.deepEqual(saveRule(allow.rule, env).rule.scope, { repos: [cwd], paths: ["scripts/**"] });
});

test("rules lists the retired ones after the active ones; drop then restore gives back the same file; rules drop and restore refuse without a terminal", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-rules-restore-")));
  const file = path.join(root, "decisions.json");
  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DECISIONS: file };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  const rules = [
    { id: "factory-sdk", say: "Use the Factory SDK, not the Claude API.", verdict: "deny", match: { deps: ["@anthropic-ai/sdk"] }, example: { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0",' } },
    { id: "allow-resend", say: "Allow the dependency resend in notes-31.", verdict: "allow", scope: { repos: ["notes-31"] }, match: { deps: ["resend"] }, example: { file: "package.json", text: '"resend": "^4.0.0",' }, provenance: { by: "owner", at: "2026-11-29T10:40:00Z", ticket: "TDM-31" } },
  ];
  const original = `${JSON.stringify({ rules }, null, 2)}\n`;
  fs.writeFileSync(file, original);
  // No retired rules: exactly the listing as it always was.
  assert.equal(
    rulesText(env),
    `2 rules in ${file}:\n\nfactory-sdk  deny  0 hits, never fired  "Use the Factory SDK, not the Claude API."\nallow-resend  allow  0 hits, never fired  "Allow the dependency resend in notes-31."\n`
  );

  dropRule("allow-resend", env, new Date("2026-11-29T12:00:00Z"));
  const listed = rulesText(env);
  assert.equal(
    listed,
    `1 rule in ${file}:\n\nfactory-sdk  deny  0 hits, never fired  "Use the Factory SDK, not the Claude API."\n` +
      `\nRetired, not read by the gate (tdmcli rules restore <id> brings one back):\n\nallow-resend  allow  retired 2026-11-29  "Allow the dependency resend in notes-31."\n`
  );

  const cli = (...args: string[]) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "rules", ...args], { cwd: PKG_DIR, env, input: "y\n", encoding: "utf8" });
  const list = cli();
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout, listed);
  const retiredFile = fs.readFileSync(file, "utf8");
  for (const [sub, id] of [["restore", "allow-resend"], ["drop", "factory-sdk"]]) {
    const piped = cli(sub, id);
    assert.equal(piped.status, 1, piped.stderr);
    assert.match(piped.stderr, new RegExp(`tandem rules ${sub}: refusing to write: stdin is not a terminal`));
    assert.equal(fs.readFileSync(file, "utf8"), retiredFile, `rules ${sub} changed nothing`);
  }

  // The retired entry kept the whole rule: bringing it back gives the file it started as.
  const back = restoreRule("allow-resend", env);
  assert.deepEqual(back.rule.provenance, { by: "owner", at: "2026-11-29T10:40:00Z", ticket: "TDM-31" });
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.throws(() => restoreRule("allow-resend", env), /no retired rule "allow-resend"/);
});

test("a check's question: listed with its repo and branch; answering it closes the same thing asked on another branch; provenance names the branch", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-decisions-cli-check-")));
  const repo = path.join(root, "shop");
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  const about = { source: "detector" as const, kind: "dependency", name: "stripe", file: "package.json", line: 4, text: '"stripe": "^14.0.0",' };
  const asked = (id: string, branch: string, kind: "staged" | "worktree") => ({
    id,
    key: `${repo}|${branch}|detector:dependency:stripe:`,
    status: "open" as const,
    question: `shop on ${branch}, ${kind === "staged" ? "a commit being made" : "uncommitted work"}: new dependency stripe in package.json (package.json:4). Allow it?`,
    repo,
    branch,
    from: { kind, branch },
    about,
    askedAt: "2026-11-29T11:00:00Z",
  });
  const ticket = { ...asked("q-ticket01", "main", "staged"), key: "task-9|x", question: 'TDM-9 "Billing": new dependency stripe. Allow it?', from: undefined, ticket: { taskId: "task-9", ticketId: "TDM-9", title: "Billing" } };
  writeQuestions({ questions: [asked("q-main0001", "main", "staged"), asked("q-feat0001", "feature", "worktree"), ticket] }, env);

  const listed = listText(env);
  assert.match(listed, /^q-main0001  shop on main, a commit being made: new dependency stripe in package\.json \(package\.json:4\)\. Allow it\?$/m);
  assert.match(listed, /^q-ticket01  \[shop\] TDM-9 "Billing"/m, "a ticket question still names its repo in brackets");

  const done = answerQuestion("q-main0001", { verdict: "allow" }, env, { by: "owner", now: new Date("2026-11-29T12:00:00Z") });
  assert.deepEqual(done.rule.provenance, { by: "owner", at: "2026-11-29", branch: "main", from: "staged" });
  assert.deepEqual(done.alsoClosed.sort(), ["q-feat0001", "q-ticket01"], "the rule is scoped to the repo, so every branch's question about stripe there is settled");
  assert.deepEqual(readQuestions(env).questions.map((q) => q.status), ["answered", "answered", "answered"]);
  // Read back through the strict validator: the new fields survive, a bad one is refused.
  assert.deepEqual(loadRules(env).rules[0].provenance, done.rule.provenance);
  const bad = JSON.parse(fs.readFileSync(env.TANDEM_DECISIONS, "utf8"));
  bad.rules[0].provenance.from = "elsewhere";
  fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify(bad));
  assert.throws(() => loadRules(env), /"provenance\.from" must be staged, worktree or range/);
});
