/**
 * `tdmcli init --gate`: the pre-commit hook, run by real `git commit` in
 * throwaway repos. The hook starts this package through tsx, so no build is
 * needed. TANDEM_DECISIONS points at a temp dir on every commit (the hook
 * inherits git's environment), so ~/.tandem is never read or written. No
 * hook is ever written outside a temp directory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { answerQuestion } from "../src/decisions-cli.js";
import { GATE_BEGIN, LOCAL_HOOK, runGate } from "../src/gate-hook.js";
import { readQuestions } from "../src/vcs.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The program the hook runs: this package's source through tsx. */
const SELF = [path.join(PKG_DIR, "node_modules", ".bin", "tsx"), path.join(PKG_DIR, "src", "index.ts")];

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

const FACTORY = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  scope: { repos: ["shop"] },
  match: { deps: ["@anthropic-ai/sdk"] },
  example: '"@anthropic-ai/sdk": "^0.30.0"',
};
const WITH_SDK = manifest({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" });

/** A repo `shop` with one commit, its rules file in the same temp dir. */
function makeShop(rules: unknown[] = [FACTORY]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-gate-hook-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "package.json"), manifest({ react: "^18.0.0" }));
  fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  fs.mkdirSync(path.dirname(env.TANDEM_DECISIONS));
  fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify({ rules }));
  const hook = path.join(cwd, ".git", "hooks", "pre-commit");
  const out: string[] = [];
  const gate = (opts: { remove?: boolean; self?: string[]; dir?: string } = {}) =>
    runGate({ dir: opts.dir ?? cwd, remove: opts.remove ?? false, self: opts.self ?? SELF, out: (l) => out.push(l) });
  /** A real `git commit`: what the agent that ran it reads, and whether it went through. */
  const commit = (dir: string, ...args: string[]) => {
    const head = git(dir, "rev-parse", "HEAD");
    const r = spawnSync("git", ["commit", "-q", ...args], { cwd: dir, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr, committed: git(dir, "rev-parse", "HEAD") !== head };
  };
  return { root, cwd, env, hook, out, gate, commit, write: (f: string, s: string) => fs.writeFileSync(path.join(cwd, f), s) };
}

test("a denied dependency is refused with the rule's sentence, an unknown one asks, an allow lets it through; a second init changes nothing", () => {
  const s = makeShop();
  s.gate();
  assert.match(
    s.out.join("\n"),
    /Wrote \.git\/hooks\/pre-commit: .* before every commit in this repo\.\n  Wrote \.git\/hooks\/pre-merge-commit: .* over every commit a merge brings, before the merge commit\.\n.*--remove.*--no-verify/
  );
  assert.equal(fs.statSync(s.hook).mode & 0o111, 0o111, "executable");
  const once = fs.readFileSync(s.hook);

  s.write("package.json", WITH_SDK);
  git(s.cwd, "add", "package.json");
  const denied = s.commit(s.cwd, "-m", "add the sdk");
  assert.equal(denied.committed, false);
  assert.match(denied.out, /Refused by the owner's rule factory-sdk: "Use the Factory SDK, not the Claude API\."/);
  assert.match(denied.out, /tandem gate: commit refused\. Change the code .* do not use --no-verify\.\n$/);

  s.write("package.json", manifest({ react: "^18.0.0", "left-pad": "^1.3.0" }));
  git(s.cwd, "add", "package.json");
  const asked = s.commit(s.cwd, "-m", "add left-pad");
  assert.equal(asked.committed, false);
  const [q] = readQuestions(s.env).questions.filter((x) => x.status === "open");
  assert.match(asked.out, new RegExp(`\\[${q.id}\\] shop on main, a commit being made: new dependency left-pad`));
  assert.match(asked.out, /The owner has been asked: tell the human it is waiting on him, then commit again after he answers\. Do not use --no-verify\.\n$/);

  answerQuestion(q.id, { verdict: "allow" }, s.env, { by: "owner" });
  const allowed = s.commit(s.cwd, "-m", "add left-pad");
  assert.deepEqual([allowed.committed, allowed.out], [true, ""]);

  s.out.length = 0;
  s.gate();
  assert.deepEqual(fs.readFileSync(s.hook), once, "byte-identical");
  assert.match(s.out[0], /already runs the decision gate.*Nothing changed/);
});

test("the check sees exactly what is being committed: git commit -a, git commit <path>, and a commit from a linked worktree", () => {
  const s = makeShop();
  s.gate();
  // The denied thing is in the working tree only: a commit of another path leaves it out.
  s.write("package.json", WITH_SDK);
  s.write("a.txt", "a\nb\n");
  const onlyA = s.commit(s.cwd, "-m", "only a.txt", "a.txt");
  assert.deepEqual([onlyA.committed, onlyA.out], [true, ""], onlyA.out);
  // Staged but not in this commit: left out too.
  git(s.cwd, "add", "package.json");
  s.write("a.txt", "a\nb\nc\n");
  assert.equal(s.commit(s.cwd, "-m", "only a.txt again", "a.txt").committed, true);
  git(s.cwd, "reset", "-q", "package.json");
  // The path commit and -a take it from the working tree: refused.
  for (const args of [["package.json"], ["-a"]]) {
    const r = s.commit(s.cwd, "-m", "with the sdk", ...args);
    assert.equal(r.committed, false, args.join(" "));
    assert.match(r.out, /factory-sdk/);
  }

  // A linked worktree runs the main checkout's hook, and the rule still names the repo "shop".
  git(s.cwd, "checkout", "-q", "package.json");
  const wt = path.join(s.root, "shop-feature");
  git(s.cwd, "worktree", "add", "-q", "-b", "feature", wt);
  fs.writeFileSync(path.join(wt, "package.json"), WITH_SDK);
  git(wt, "add", "package.json");
  const fromWt = s.commit(wt, "-m", "sdk on feature");
  assert.equal(fromWt.committed, false);
  assert.match(fromWt.out, /factory-sdk/);
  fs.writeFileSync(path.join(wt, "package.json"), manifest({ react: "^18.0.0" }));
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  git(wt, "add", "-A");
  assert.equal(s.commit(wt, "-m", "b on feature").committed, true);
});

test("an existing shell hook still runs and still decides, after the gate; --remove gives it back byte for byte", () => {
  const s = makeShop();
  const theirs = '#!/usr/bin/env bash\necho "their hook ran" >&2\n[ -e block-me ] && { echo "their hook says no" >&2; exit 1; }\nexit 0\n';
  fs.writeFileSync(s.hook, theirs, { mode: 0o750 });
  s.gate();
  assert.match(s.out[0], /Added the decision gate .* then the hook that was there/);
  const text = fs.readFileSync(s.hook, "utf8");
  assert.ok(text.startsWith(`#!/usr/bin/env bash\n${GATE_BEGIN}`), "the gate goes in after the first line");
  assert.ok(text.endsWith(theirs.slice(theirs.indexOf("\n") + 1)), "their lines are kept, after it");

  s.write("b.txt", "b\n");
  git(s.cwd, "add", "b.txt");
  const clean = s.commit(s.cwd, "-m", "b");
  assert.deepEqual([clean.committed, clean.out], [true, "their hook ran\n"]);

  s.write("block-me", "x\n");
  const theirNo = s.commit(s.cwd, "-m", "x");
  assert.equal(theirNo.committed, false);
  assert.match(theirNo.out, /their hook says no/);

  fs.rmSync(path.join(s.cwd, "block-me"));
  s.write("package.json", WITH_SDK);
  git(s.cwd, "add", "package.json");
  const ours = s.commit(s.cwd, "-m", "sdk");
  assert.equal(ours.committed, false);
  assert.match(ours.out, /factory-sdk/);
  assert.doesNotMatch(ours.out, /their hook ran/, "a refusal stops before their hook");

  s.out.length = 0;
  s.gate({ remove: true });
  assert.equal(fs.readFileSync(s.hook, "utf8"), theirs);
  assert.equal(fs.statSync(s.hook).mode & 0o777, 0o750);
  assert.match(s.out[0], /Took the decision gate out of \.git\/hooks\/pre-commit; the rest of the hook is as it was\./);
});

test("a hook that is not a shell script moves to pre-commit.local, runs after the gate, and comes back on --remove", () => {
  const s = makeShop();
  const theirs = `#!${process.execPath}\nprocess.stderr.write("node hook ran\\n");\n`;
  fs.writeFileSync(s.hook, theirs, { mode: 0o755 });
  s.gate();
  assert.match(s.out[0], /not a shell script.*pre-commit\.local/);
  assert.equal(fs.readFileSync(path.join(path.dirname(s.hook), LOCAL_HOOK), "utf8"), theirs);

  s.write("b.txt", "b\n");
  git(s.cwd, "add", "b.txt");
  assert.deepEqual(s.commit(s.cwd, "-m", "b").out, "node hook ran\n");

  s.gate({ remove: true });
  assert.equal(fs.readFileSync(s.hook, "utf8"), theirs);
  assert.equal(fs.existsSync(path.join(path.dirname(s.hook), LOCAL_HOOK)), false);

  // Our own file from nothing: --remove deletes it.
  fs.rmSync(s.hook);
  s.gate();
  s.gate({ remove: true });
  assert.equal(fs.existsSync(s.hook), false);
});

test("a missing or crashing program lets the commit through with one warning; a malformed rules file stops it, naming the rule", () => {
  const s = makeShop();
  s.write("package.json", WITH_SDK);
  git(s.cwd, "add", "package.json");

  s.gate({ self: ["/nonexistent-tdm29/node", "/nonexistent-tdm29/index.js"] });
  const missing = s.commit(s.cwd, "-m", "program gone");
  assert.equal(missing.committed, true);
  assert.match(missing.out, /^tandem gate: \/nonexistent-tdm29\/node \/nonexistent-tdm29\/index\.js is not there any more, so this commit was not checked; run init --gate in this repo again\.\n$/);

  const crash = path.join(s.root, "crash.js");
  fs.writeFileSync(crash, 'throw new Error("boom");\n');
  s.gate({ self: [process.execPath, crash] });
  git(s.cwd, "reset", "-q", "--soft", "HEAD~1");
  const crashed = s.commit(s.cwd, "-m", "program crashes");
  assert.equal(crashed.committed, true);
  assert.match(crashed.out, /^tandem gate: the check failed \(exit 1\), so this commit was not checked\.\n$/);

  s.gate();
  git(s.cwd, "reset", "-q", "--soft", "HEAD~1");
  fs.writeFileSync(s.env.TANDEM_DECISIONS, JSON.stringify({ rules: [{ id: "broken", say: "x", verdict: "deny", match: {} }] }));
  const broken = s.commit(s.cwd, "-m", "rules broken");
  assert.equal(broken.committed, false);
  assert.match(broken.out, /rule "broken"/);
  assert.match(broken.out, /tandem gate: commit stopped until the owner fixes the file above\./);
});

test("core.hooksPath: a folder in the repo is written to and named; one outside the repo is refused and left alone", () => {
  const s = makeShop();
  git(s.cwd, "config", "--local", "core.hooksPath", ".githooks");
  s.gate();
  assert.match(s.out[0], /core\.hooksPath is \.githooks, a folder in this repo/);
  assert.match(s.out[1], /Wrote \.githooks\/pre-commit/);
  assert.equal(fs.existsSync(s.hook), false);
  s.write("package.json", WITH_SDK);
  git(s.cwd, "add", "package.json");
  assert.equal(s.commit(s.cwd, "-m", "sdk").committed, false);

  const shared = path.join(s.root, "shared-hooks");
  fs.mkdirSync(shared);
  git(s.cwd, "config", "--local", "core.hooksPath", shared);
  assert.throws(() => s.gate(), /core\.hooksPath is .*shared-hooks, outside this repo, so init --gate does not write there: add .*check --staged --hook/);
  assert.throws(() => s.gate({ remove: true }), /outside this repo/);
  assert.deepEqual(fs.readdirSync(shared), []);
});

// ── TDM-85: the pre-merge-commit hook ───────────────────────────────────────

/** `shop` as above, with the rules in a temp TANDEM_DATA_DIR (never ~/.tandem), and a real `git merge`. */
function tdm85MergeShop() {
  const s = makeShop([
    { ...FACTORY, match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] }, provenance: { by: "owner", at: "2026-01-01" } },
  ]);
  const env: NodeJS.ProcessEnv = { ...s.env, TANDEM_DATA_DIR: path.dirname(s.env.TANDEM_DECISIONS!) };
  delete env.TANDEM_DECISIONS;
  const mergeHook = path.join(path.dirname(s.hook), "pre-merge-commit");
  const merge = (branch: string) => {
    const head = git(s.cwd, "rev-parse", "HEAD");
    const r = spawnSync("git", ["merge", "--no-ff", "--no-edit", branch], { cwd: s.cwd, env, encoding: "utf8" });
    const merged = git(s.cwd, "rev-parse", "HEAD") !== head;
    if (!merged) spawnSync("git", ["merge", "--abort"], { cwd: s.cwd });
    return { code: r.status, out: r.stdout + r.stderr, merged };
  };
  /** A commit on `branch`, past every hook, as a hand commit or a landing would make it. */
  const commitOn = (branch: string, file: string, text: string, ...msg: string[]) => {
    git(s.cwd, "checkout", "-q", branch);
    s.write(file, text);
    git(s.cwd, "add", "-A");
    git(s.cwd, "commit", "-q", "--no-verify", ...msg.flatMap((m) => ["-m", m]));
    const sha = git(s.cwd, "rev-parse", "HEAD");
    git(s.cwd, "checkout", "-q", "main");
    return sha;
  };
  return { ...s, env, mergeHook, merge, commitOn };
}

test("TDM-85: merging a branch reads every commit it brings: a hand commit with a denied import stops the merge and is named; landed commits merge", () => {
  const s = tdm85MergeShop();
  s.gate();
  assert.equal(fs.statSync(s.mergeHook).mode & 0o111, 0o111, "executable");
  git(s.cwd, "branch", "epic");
  const landed = s.commitOn("epic", "client.ts", 'import Anthropic from "@anthropic-ai/sdk";\n', "Client", "Tandem-Ticket: TDM-2");
  git(s.cwd, "branch", "landed-only", "epic");
  const hand = s.commitOn("epic", "agent.ts", 'import Anthropic from "@anthropic-ai/sdk";\n', "Agent made by hand");

  const stopped = s.merge("epic");
  assert.equal(stopped.merged, false, stopped.out);
  assert.match(stopped.out, new RegExp(`  ${landed.slice(0, 10)}  landed   Client  \\(TDM-2, read at landing\\)`));
  assert.match(stopped.out, new RegExp(`  ${hand.slice(0, 10)}  refused  Agent made by hand  \\(rule factory-sdk\\)`));
  assert.match(stopped.out, /agent\.ts:1  imports @anthropic-ai\/sdk/);
  assert.match(stopped.out, /tandem gate: a commit in this range is refused\./);

  const ok = s.merge("landed-only");
  assert.equal(ok.merged, true, ok.out);
  assert.match(ok.out, /landed   Client/);
});

test("TDM-85: init --gate --remove gives a shell or other pre-merge-commit back byte for byte, and deletes one it wrote", () => {
  const s = tdm85MergeShop();
  const theirs = '#!/bin/bash\necho "their merge hook ran" >&2\nexit 0\n';
  fs.writeFileSync(s.mergeHook, theirs, { mode: 0o750 });
  s.gate();
  const text = fs.readFileSync(s.mergeHook, "utf8");
  assert.ok(text.startsWith(`#!/bin/bash\n${GATE_BEGIN}`), "the gate goes in after the first line");
  assert.match(text, /check --range "HEAD\.\.\$head"/);
  assert.ok(text.endsWith(theirs.slice(theirs.indexOf("\n") + 1)));
  const once = fs.readFileSync(s.mergeHook);
  s.out.length = 0;
  s.gate();
  assert.deepEqual(fs.readFileSync(s.mergeHook), once, "a second run changes nothing");
  assert.match(s.out[1], /pre-merge-commit already runs the decision gate .*Nothing changed/);

  s.commitOn("main", "b.txt", "b\n", "b");
  git(s.cwd, "checkout", "-q", "-b", "side", "HEAD~1");
  s.commitOn("side", "c.txt", "c\n", "c");
  const merged = s.merge("side");
  assert.equal(merged.merged, true, merged.out);
  assert.match(merged.out, /their merge hook ran/);

  s.out.length = 0;
  s.gate({ remove: true });
  assert.equal(fs.readFileSync(s.mergeHook, "utf8"), theirs);
  assert.equal(fs.statSync(s.mergeHook).mode & 0o777, 0o750);
  assert.match(s.out[1], /Took the decision gate out of \.git\/hooks\/pre-merge-commit; the rest of the hook is as it was\./);

  const node = `#!${process.execPath}\nprocess.stderr.write("node merge hook ran\\n");\n`;
  fs.writeFileSync(s.mergeHook, node, { mode: 0o755 });
  s.gate();
  assert.equal(fs.readFileSync(path.join(path.dirname(s.mergeHook), "pre-merge-commit.local"), "utf8"), node);
  s.gate({ remove: true });
  assert.equal(fs.readFileSync(s.mergeHook, "utf8"), node);
  assert.equal(fs.existsSync(path.join(path.dirname(s.mergeHook), "pre-merge-commit.local")), false);

  fs.rmSync(s.mergeHook);
  s.gate();
  s.gate({ remove: true });
  assert.equal(fs.existsSync(s.mergeHook), false);
  assert.equal(fs.existsSync(s.hook), false);
});
