/**
 * `tdmcli check`: the decision gate over a diff with no ticket. Real
 * throwaway git repos, no network, no server. Every test points
 * TANDEM_DECISIONS at a temp dir, so ~/.tandem is never read or written.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CheckUsageError, parseCheckArgs, runCheckCli } from "../src/check-cli.js";
import { answerQuestion, formatQuestion, listText } from "../src/decisions-cli.js";
import { loadRules } from "../src/decisions.js";
import { applyAnswer, describeOutcome, describeUndo, undoAnswer } from "../src/pane/answer.js";
import { questionCards, recentRows, renderPane } from "../src/pane/render.js";
import type { PaneState } from "../src/pane/state.js";
import { firesPath, questionsPath, readFires, readQuestions, writeQuestions, type DecisionQuestion } from "../src/vcs.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

/** A repo `shop` with react, its rules file beside it (not created). */
function makeShop(opts: { commit?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-check-cli-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  if (opts.commit !== false) {
    fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0" }));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "base");
  }
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  const writeRules = (rules: unknown[]) => {
    fs.mkdirSync(path.dirname(env.TANDEM_DECISIONS), { recursive: true });
    fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify({ rules }));
  };
  return { root, cwd, env, writeRules };
}

async function check(env: NodeJS.ProcessEnv, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCheckCli(args, env, { out: (s) => (stdout += s), err: (s) => (stderr += s) });
  return { code, stdout, stderr };
}

const FACTORY = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  scope: { repos: ["shop"] },
  match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] },
  example: 'import Anthropic from "@anthropic-ai/sdk";',
};

test("a staged @anthropic-ai/sdk under a repo-scoped deny rule exits 1 with the sentence, also from a linked worktree and a range", async () => {
  const { cwd, env, writeRules } = makeShop();
  writeRules([FACTORY]);
  const wt = path.join(path.dirname(cwd), "shop-feature");
  git(cwd, "worktree", "add", "-q", "-b", "feature", wt);
  fs.writeFileSync(path.join(wt, "package.json"), manifest({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }));
  git(wt, "add", "package.json");

  // The worktree's folder is "shop-feature": the rule names "shop", so it applies only if the main checkout is the repo.
  const r = await check(env, "--staged", "-C", wt);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stdout, /Refused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API\."/);
  assert.match(r.stdout, /^  package\.json:5  deps @anthropic-ai\/sdk$/m);
  assert.match(r.stdout, /do not edit them or work around them/);
  assert.equal(fs.existsSync(questionsPath(env)), false, "a deny asks nothing");
  const [fire] = readFires(env);
  assert.deepEqual([fire.ruleId, fire.verdict, fire.repo, fire.branch, fire.from, fire.taskId], ["factory-sdk", "deny", cwd, "feature", "staged", undefined]);

  git(wt, "commit", "-q", "-m", "add the sdk");
  const ranged = await check(env, "main..feature", "-C", cwd);
  assert.equal(ranged.code, 1);
  assert.match(ranged.stdout, /factory-sdk/);
});

test("an unknown staged dependency asks once, resolves when it goes, and an allow answer makes it clean", async () => {
  const { cwd, env } = makeShop();
  // A ticket's open question in the same repo and branch: a check must never touch it.
  const ticketQ = {
    id: "q-ticket01",
    key: "task-9|detector:dependency:stripe:",
    status: "open",
    question: 'TDM-9 "Billing": new dependency stripe. Allow it?',
    repo: cwd,
    branch: "main",
    ticket: { taskId: "task-9", ticketId: "TDM-9", title: "Billing" },
    about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
    askedAt: "2026-11-01T00:00:00.000Z",
  } satisfies DecisionQuestion;
  writeQuestions({ questions: [ticketQ] }, env);

  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0", "left-pad": "^1.3.0" }));
  git(cwd, "add", "package.json");
  const first = await check(env, "-C", cwd); // no mode: --staged
  const second = await check(env, "--staged", "-C", cwd);
  assert.equal(first.code, 2);
  assert.equal(second.code, 2);
  assert.match(first.stdout, /\] shop on main, a commit being made: new dependency left-pad in package\.json/);
  assert.match(first.stdout, /The owner has been asked .*tdmcli pane.*tdmcli decisions.*Run the check again/s);
  const open = readQuestions(env).questions.filter((q) => q.status === "open" && !q.ticket);
  assert.equal(open.length, 1, "asked once, however often it runs");
  assert.deepEqual(open[0].from, { kind: "staged", branch: "main" });
  assert.equal(open[0].branch, "main");

  const json = JSON.parse((await check(env, "--json", "-C", cwd)).stdout);
  assert.equal(json.status, "asked");
  assert.deepEqual(json.questions.map((q: DecisionQuestion) => q.id), [open[0].id]);

  // Readers of a ticketless question: no crash, no "undefined".
  assert.equal(questionCards([open[0]])[0].ref, "shop on main");
  assert.doesNotMatch(formatQuestion(open[0]), /undefined/);

  // The dependency leaves the staged diff: its question is resolved, the ticket's is not.
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0" }));
  fs.writeFileSync(path.join(cwd, "a.txt"), "x\n");
  git(cwd, "add", "-A");
  assert.equal((await check(env, "-C", cwd)).code, 0);
  const after = readQuestions(env).questions;
  assert.equal(after.find((q) => q.id === open[0].id)?.status, "resolved");
  assert.equal(after.find((q) => q.id === "q-ticket01")?.status, "open");

  // Back again: asked again (a new question), then the owner allows it.
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0", "left-pad": "^1.3.0" }));
  git(cwd, "add", "-A");
  assert.equal((await check(env, "-C", cwd)).code, 2);
  const again = readQuestions(env).questions.find((q) => q.status === "open" && !q.ticket)!;
  answerQuestion(again.id, { verdict: "allow" }, env, { by: "owner" });
  const allowed = await check(env, "-C", cwd);
  assert.deepEqual([allowed.code, allowed.stdout, allowed.stderr], [0, "", ""]);
  // Recent reads a ticketless fire by its branch.
  const fires = readFires(env).filter((f) => !f.taskId);
  assert.ok(fires.length);
  assert.equal(recentRows(fires)[0].branch, "main");
});

test("a clean diff exits 0, prints nothing and creates no file", async () => {
  const { cwd, env, root } = makeShop();
  fs.writeFileSync(path.join(cwd, "a.txt"), "hello\n");
  git(cwd, "add", "a.txt");
  const r = await check(env, "--staged", "-C", cwd);
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  assert.equal(fs.existsSync(path.join(root, "tandem")), false);
  // Nothing staged at all: clean too.
  git(cwd, "commit", "-q", "-m", "a");
  assert.equal((await check(env, "--staged", "-C", cwd)).code, 0);
});

test("--worktree sees an untracked .env.example secret and leaves the repo exactly as it was", async () => {
  const { cwd, env } = makeShop();
  fs.writeFileSync(path.join(cwd, "a.txt"), "staged\n");
  git(cwd, "add", "a.txt");
  fs.writeFileSync(path.join(cwd, ".env.example"), "STRIPE_SECRET_KEY=\n");
  const indexFile = path.join(cwd, ".git", "index");
  const quiet = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const status = () => execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", env: quiet });
  const indexHash = () => crypto.createHash("sha256").update(fs.readFileSync(indexFile)).digest("hex");
  const listing = () => fs.readdirSync(cwd).sort().join(",");
  const before = { index: indexHash(), status: status(), files: listing(), head: git(cwd, "rev-parse", "HEAD") };

  const staged = await check(env, "--staged", "-C", cwd);
  assert.equal(staged.code, 0, "the untracked file is not staged");
  const r = await check(env, "--worktree", "-C", cwd);
  assert.equal(r.code, 2);
  assert.match(r.stdout, /shop on main, uncommitted work: new secret-shaped env var STRIPE_SECRET_KEY in \.env\.example/);

  assert.deepEqual(
    { index: indexHash(), status: status(), files: listing(), head: git(cwd, "rev-parse", "HEAD") },
    before
  );
});

test("a repo with no commits yet compares against the empty tree", async () => {
  const { cwd, env } = makeShop({ commit: false });
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ "left-pad": "^1.3.0" }));
  git(cwd, "add", "package.json");
  const r = await check(env, "--staged", "-C", cwd);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stdout, /new dependency left-pad/);
});

test("exit codes from the command: malformed rules 3, not a repo 3, unknown flag 64", () => {
  const { cwd, env, root } = makeShop();
  fs.mkdirSync(path.join(root, "tandem"));
  fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify({ rules: [{ id: "broken", say: "x", verdict: "deny", match: {} }] }));
  fs.writeFileSync(path.join(cwd, "a.txt"), "x\n");
  git(cwd, "add", "a.txt");
  const run = (...args: string[]) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "check", ...args], { cwd: PKG_DIR, env, encoding: "utf8" });

  const bad = run("-C", cwd);
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /rule "broken"/);
  assert.equal(bad.stdout, "");

  const outside = run("-C", root);
  assert.equal(outside.status, 3);
  assert.match(outside.stderr, /is not in a git repository/);

  const usage = run("--bogus");
  assert.equal(usage.status, 64);
  assert.match(usage.stderr, /unknown flag --bogus/);
  assert.equal(run("--staged", "--worktree").status, 64);
  assert.equal(fs.existsSync(firesPath(env)), false);
});

test("a check's questions: one card headed by repo and branch, listed by `decisions`, and an allow from the pane makes the next check exit 0", async () => {
  const { cwd, env } = makeShop();
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0", stripe: "^14.0.0" }));
  fs.writeFileSync(path.join(cwd, ".env.example"), "STRIPE_SECRET_KEY=\n");
  assert.equal((await check(env, "--worktree", "-C", cwd)).code, 2);
  const open = readQuestions(env).questions.filter((q) => q.status === "open");
  assert.equal(open.length, 2);
  assert.match(open[0].question, /^shop on main, uncommitted work: new dependency stripe in package\.json \(package\.json:5\)\. Allow it\?$/);

  const [card, ...rest] = questionCards(open);
  assert.equal(rest.length, 0, "one card for the repo and branch");
  const state = {
    canvas: null, code: null, codeSource: { kind: "none" }, offline: false, working: [], epics: [], fires: [], problems: [], readAt: new Date().toISOString(),
    waitingOnYou: { questions: open, proposedEpics: 0, proposedTasks: 0 },
  } as unknown as PaneState;
  for (const width of [100, 50]) {
    const text = renderPane(state, { width, color: false }).join("\n");
    assert.match(text, /DECISION 1 of 1 +shop on main\n {2}│ uncommitted work/);
    assert.doesNotMatch(text, /undefined|THE AGENT'S REASON/);
  }

  const listed = listText(env);
  assert.match(listed, new RegExp(`^${open[0].id}  shop on main, uncommitted work: new dependency stripe`, "m"));
  assert.match(listed, /Answer one from your terminal: tdmcli decisions answer <id> allow \| deny \| use <what to use instead>\nOnce, saving no rule: tdmcli decisions answer <id> allow --once \| deny --once\n$/);

  const out = applyAnswer(card.questions.map((q) => q.id), { verdict: "allow" }, { check: () => [], env, by: "owner" });
  assert.deepEqual(out.failed, []);
  assert.match(describeOutcome(out), /^Allowed in shop only: "Allow the dependency stripe in shop\."\nAllowed in shop only: "Allow the env var STRIPE_SECRET_KEY in shop\." u undoes both\.$/);
  const rules = loadRules(env).rules;
  assert.deepEqual(rules.map((r) => [r.scope.repos, r.provenance?.branch, r.provenance?.from, r.provenance?.ticket]), [
    [[cwd], "main", "worktree", undefined],
    [[cwd], "main", "worktree", undefined],
  ]);
  assert.equal((await check(env, "--worktree", "-C", cwd)).code, 0, "the next check passes");
  assert.match(describeUndo(undoAnswer(out, { check: () => [], env })), /The next check in shop on main asks again\.$/);
});

// ── --hook claude | codex: the turn-end hook ────────────────────────────────

/** The turn-end check as the agent's hook runs it: the Stop input on stdin, `cwd` naming the repo. */
async function turnEnd(env: NodeJS.ProcessEnv, cwd: string, stopHookActive: boolean, caller = "claude") {
  let stdout = "";
  let stderr = "";
  const input = JSON.stringify({ session_id: "s", hook_event_name: "Stop", cwd, stop_hook_active: stopHookActive });
  const code = await runCheckCli(["--worktree", "--hook", caller], env, {
    out: (s) => (stdout += s),
    err: (s) => (stderr += s),
    stdin: async () => input,
  });
  return { code, stdout, stderr, json: stdout ? JSON.parse(stdout) : undefined };
}

test("--hook: bare means git (the installed pre-commit hooks run it), claude and codex check the worktree, and nothing else mixes", () => {
  assert.equal(parseCheckArgs(["--staged", "--hook"]).hook, "git");
  assert.deepEqual([parseCheckArgs(["--hook", "claude"]).kind, parseCheckArgs(["--hook=codex"]).hook], ["worktree", "codex"]);
  for (const bad of [["--hook", "claude", "--staged"], ["--hook", "codex", "--json"], ["--hook", "--worktree"], ["--hook=cursor"], ["--hook", "claude", "a..b"]]) {
    assert.throws(() => parseCheckArgs(bad), CheckUsageError, bad.join(" "));
  }
});

test("--worktree --hook claude: a denied dependency blocks the first stop with the rule's sentence, and lets the second through, saying it is still refused", async () => {
  const { cwd, env, writeRules } = makeShop();
  writeRules([FACTORY]);
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }));

  const first = await turnEnd(env, cwd, false);
  assert.deepEqual([first.code, first.stderr, Object.keys(first.json)], [0, "", ["decision", "reason"]]);
  assert.equal(first.json.decision, "block");
  assert.match(first.json.reason, /Refused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API\."\n  package\.json:5  deps @anthropic-ai\/sdk\n/);
  assert.match(first.json.reason, /your turn did not end/);

  const again = await turnEnd(env, cwd, true);
  assert.equal(again.code, 0);
  assert.deepEqual(Object.keys(again.json), ["systemMessage"], "no decision: the turn ends");
  assert.match(again.json.systemMessage, /still refused by the owner's rule factory-sdk \("Use the Factory SDK, not the Claude API\."\) at package\.json:5\. It has not been accepted\.$/);
  assert.equal(fs.existsSync(questionsPath(env)), false, "a deny asks nothing");
});

test("--worktree --hook claude and codex: an unknown dependency never blocks, and names the question it wrote", async () => {
  const { cwd, env } = makeShop();
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0", "left-pad": "^1.3.0" }));
  for (const caller of ["claude", "codex"]) {
    for (const active of [false, true]) {
      const r = await turnEnd(env, cwd, active, caller);
      const [q] = readQuestions(env).questions.filter((x) => x.status === "open");
      assert.equal(r.code, 0);
      assert.deepEqual(Object.keys(r.json), ["systemMessage"], `${caller}: no decision, the turn ends`);
      assert.ok(r.json.systemMessage.includes(`[${q.id}] shop on main, uncommitted work: new dependency left-pad in package.json`));
      assert.match(r.json.systemMessage, /tdmcli pane/);
    }
  }
  assert.equal(readQuestions(env).questions.length, 1, "asked once");
});

test("--worktree --hook claude: a clean tree prints nothing and writes nothing; a failure warns and never blocks", async () => {
  const { cwd, env, root, writeRules } = makeShop();
  assert.deepEqual(await turnEnd(env, cwd, false), { code: 0, stdout: "", stderr: "", json: undefined }, "nothing changed at all");
  fs.writeFileSync(path.join(cwd, "a.txt"), "hello\n");
  assert.deepEqual(await turnEnd(env, cwd, false), { code: 0, stdout: "", stderr: "", json: undefined }, "a change the gate has nothing to say about");
  assert.equal(fs.existsSync(path.join(root, "tandem")), false, "no question, no fire, no file");

  writeRules([{ id: "broken", say: "x", verdict: "deny", match: {} }]);
  const broken = await turnEnd(env, cwd, false);
  assert.deepEqual([broken.code, Object.keys(broken.json)], [0, ["systemMessage"]]);
  assert.match(broken.json.systemMessage, /rule "broken".* This turn was not checked, and every commit and landing is refused until the file is fixed\.$/);

  const outside = await turnEnd(env, root, false);
  assert.deepEqual([outside.code, Object.keys(outside.json)], [0, ["systemMessage"]]);
  assert.match(outside.json.systemMessage, /^tandem gate: the check could not run \(.*is not in a git repository\); this turn was not checked\.$/);
});

// ── TDM-85: --range reads every commit a branch brings ─────────────────────

/**
 * A repo `shop` with the rules in a temp TANDEM_DATA_DIR (never ~/.tandem). On
 * `feature`: two commits that came through a landing (a `Tandem-Ticket`
 * trailer, committed on 2026-06-01), the second adding the denied import.
 */
function tdm85Shop(rules: unknown[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm85-range-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DATA_DIR: path.join(root, "data") };
  delete env.TANDEM_DECISIONS;
  fs.mkdirSync(env.TANDEM_DATA_DIR!, { recursive: true });
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR!, "decisions.json"), JSON.stringify({ rules }));
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0" }));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  git(cwd, "checkout", "-q", "-b", "feature");
  const commitAt = (date: string, ...args: string[]) =>
    execFileSync("git", ["commit", "-q", ...args], { cwd, env: { ...env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  fs.writeFileSync(path.join(cwd, "notes.ts"), "export const a = 1;\n");
  git(cwd, "add", "-A");
  commitAt("2026-06-01T10:00:00Z", "-m", "Notes module", "-m", "Tandem-Ticket: TDM-1");
  fs.writeFileSync(path.join(cwd, "client.ts"), 'import Anthropic from "@anthropic-ai/sdk";\n');
  git(cwd, "add", "-A");
  commitAt("2026-06-01T11:00:00Z", "-m", "Client", "-m", "Tandem-Ticket: TDM-2");
  const sha = (rev: string) => git(cwd, "rev-parse", rev).slice(0, 10);
  return { root, cwd, env, sha };
}

const tdm85Factory = (at?: string) => ({
  ...FACTORY,
  scope: {},
  ...(at ? { provenance: { by: "owner", at } } : {}),
});

test("TDM-85: --range with one hand commit adding a denied import exits 2 and names that commit; the landed ones say so", async () => {
  const s = tdm85Shop([tdm85Factory("2026-01-01")]);
  fs.writeFileSync(path.join(s.cwd, "agent.ts"), 'import Anthropic from "@anthropic-ai/sdk";\nexport const c = new Anthropic();\n');
  git(s.cwd, "add", "-A");
  git(s.cwd, "commit", "-q", "-m", "Agent made by hand");

  const r = await check(s.env, "--range", "main..feature", "-C", s.cwd);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  const lines = r.stdout.split("\n");
  assert.equal(lines[0], "3 commits in main..feature:");
  assert.equal(lines[1], `  ${s.sha("feature~2")}  landed   Notes module  (TDM-1, read at landing)`);
  assert.equal(lines[2], `  ${s.sha("feature~1")}  landed   Client  (TDM-2, read at landing)`);
  assert.equal(lines[3], `  ${s.sha("feature")}  refused  Agent made by hand  (rule factory-sdk)`);
  assert.match(r.stdout, new RegExp(`\\n${s.sha("feature")} Agent made by hand\\nRefused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API\\."\\n  agent\\.ts:1  imports @anthropic-ai/sdk\\n`));
  assert.doesNotMatch(r.stdout, /client\.ts/, "the landed commit is not read again");
  assert.match(r.stdout, /tandem gate: a commit in this range is refused\. .*do not use --no-verify\.\n$/);
  assert.equal(fs.existsSync(questionsPath(s.env)), false, "a deny asks nothing");
  assert.deepEqual(readFires(s.env).map((f) => [f.ruleId, f.verdict, f.from]), [["factory-sdk", "deny", "range"]]);

  const json = JSON.parse((await check(s.env, "--range", "main..feature", "--json", "-C", s.cwd)).stdout);
  assert.equal(json.status, "denied");
  assert.deepEqual(json.commits.map((c: { verdict: string }) => c.verdict), ["landed", "landed", "denied"]);
});

test("TDM-85: --range over landed commits only exits 0; a rule saved after their landing (or with no date) reads them again", async () => {
  const s = tdm85Shop([tdm85Factory("2026-05-31")]);
  const ok = await check(s.env, "--range", "main..feature", "-C", s.cwd);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(ok.stdout, `2 commits in main..feature:\n  ${s.sha("feature~1")}  landed   Notes module  (TDM-1, read at landing)\n  ${s.sha("feature")}  landed   Client  (TDM-2, read at landing)\n`);

  for (const rule of [tdm85Factory("2026-06-01"), tdm85Factory("2026-07-01T00:00:00Z"), tdm85Factory()]) {
    fs.writeFileSync(path.join(s.env.TANDEM_DATA_DIR!, "decisions.json"), JSON.stringify({ rules: [rule] }));
    const again = await check(s.env, "--range", "main..feature", "-C", s.cwd);
    assert.equal(again.code, 2, JSON.stringify(rule));
    assert.match(again.stdout, new RegExp(`  ${s.sha("feature")}  refused  Client  \\(rule factory-sdk; TDM-2, read at landing, then by the rules saved since: factory-sdk\\)`));
    assert.match(again.stdout, /client\.ts:1  imports @anthropic-ai\/sdk/);
  }
});

test("TDM-85: --range asks once about a hand commit's new dependency, not about one a later commit took out; usage errors", async () => {
  const s = tdm85Shop([]);
  fs.writeFileSync(path.join(s.cwd, "package.json"), manifest({ react: "^18.0.0", "left-pad": "^1.3.0", "is-odd": "^3.0.0" }));
  git(s.cwd, "commit", "-q", "-am", "add two deps by hand");
  fs.writeFileSync(path.join(s.cwd, "package.json"), manifest({ react: "^18.0.0", "left-pad": "^1.3.0" }));
  git(s.cwd, "commit", "-q", "-am", "drop is-odd");
  const r = await check(s.env, "--range", "main..feature", "-C", s.cwd);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /  asks     add two deps by hand  \(new: (left-pad, is-odd|is-odd, left-pad)\)/);
  const open = readQuestions(s.env).questions.filter((q) => q.status === "open");
  assert.deepEqual(open.map((q) => q.about?.name), ["left-pad"]);
  assert.match(r.stdout, new RegExp(`\\[${open[0].id}\\] shop on feature, the commits in main\\.\\.feature: new dependency left-pad`));

  for (const bad of [["--range", "main"], ["--range", "a..b", "--staged"], ["--range", "a..b", "c..d"], ["--range", "a..b", "--hook"]]) {
    assert.throws(() => parseCheckArgs(bad), CheckUsageError, bad.join(" "));
  }
  assert.equal((await check(s.env, "--range", "nope..feature", "-C", s.cwd)).code, 3);
  assert.deepEqual(parseCheckArgs(["--range", "main..HEAD"]), { kind: "range", range: "main..HEAD", json: false, perCommit: true, help: false });
});
