/**
 * Per-repo settings in repos.json: strict, owner-written, outside the repos.
 * Throwaway git repos and a temp TANDEM_DATA_DIR; no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  applySettingWords,
  effectiveSettings,
  loadRepoSettings,
  repoSettingsPath,
  RepoSettingsError,
  SETTING_KEYS,
  settingsFor,
  settingsProblems,
  settingsText,
  writeRepoSettings,
} from "../src/reposettings.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-reposettings-")));
  const repo = path.join(root, "larp");
  fs.mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "v1.2");
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "base");
  sh(repo, "branch", "release-0.3.x");
  const env: NodeJS.ProcessEnv = { ...process.env, TANDEM_DATA_DIR: path.join(root, "data") };
  return { root, repo, env, file: repoSettingsPath(env) };
}

test("no file is no settings: every setting at its default", () => {
  const { repo, env, file } = setup();
  assert.equal(fs.existsSync(file), false);
  assert.equal(settingsFor(repo, env), undefined);
  const eff = effectiveSettings(settingsFor(repo, env));
  assert.deepEqual(eff, {
    base: null,
    worktrees: null,
    name: "ticket",
    land: "epic",
    check: "ticket",
    checkTimeout: null,
    gate: "on",
    adopt: "ask",
    agent: null,
    defaults: [...SETTING_KEYS],
  });
  assert.match(settingsText({ name: "larp", mainRoot: repo, branch: "v1.2" }, undefined, env), /base\s+the checked-out branch \(v1\.2\)\s+\(default\)/);
});

test("each setting round-trips; ~ is stored expanded; key= goes back to the default", () => {
  const { repo, env, file } = setup();
  const set = applySettingWords(repo, undefined, [
    "base=release-0.3.x",
    "worktrees=~/northstar-worktrees",
    "name=title",
    "land=ticket",
    "check=pnpm test:fast",
    "checkTimeout=900",
    "gate=off",
    "adopt=never",
    "agent=Codex gpt-5",
  ]);
  writeRepoSettings(repo, set, env);
  const back = settingsFor(repo, env);
  assert.deepEqual(back, {
    base: "release-0.3.x",
    worktrees: path.join(os.homedir(), "northstar-worktrees"),
    name: "title",
    land: "ticket",
    check: "pnpm test:fast",
    checkTimeout: 900,
    gate: "off",
    adopt: "never",
    agent: "codex gpt-5",
  });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).repos), [repo], "keyed by the main checkout root");
  assert.deepEqual(effectiveSettings(back).defaults, []);

  writeRepoSettings(repo, applySettingWords(repo, back, ["gate=", "check=none"]), env);
  assert.equal(settingsFor(repo, env)?.gate, undefined);
  assert.equal(settingsFor(repo, env)?.check, "none");
  assert.deepEqual(effectiveSettings(settingsFor(repo, env)).defaults, ["gate"]);
});

test("an unknown key and a bad land value are errors naming the repo and the key", () => {
  const { repo, env, file } = setup();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ repos: { [repo]: { land: "squash" } } }));
  assert.throws(() => settingsFor(repo, env), (e: unknown) =>
    e instanceof RepoSettingsError && e.repo === repo && e.key === "land" && /"land" must be epic, ticket or off \(got "squash"\)/.test(e.message)
  );
  fs.writeFileSync(file, JSON.stringify({ repos: { [repo]: { branch: "main" } } }));
  assert.throws(() => loadRepoSettings(env), (e: unknown) =>
    e instanceof RepoSettingsError && e.message.includes(`repo ${repo}`) && /unknown setting "branch"/.test(e.message)
  );
  assert.throws(() => applySettingWords(repo, undefined, ["land=squash"]), /repo .*larp: "land" must be epic, ticket or off/);
  assert.throws(() => applySettingWords(repo, undefined, ["colour=red"]), /"colour" is not a setting/);
  assert.throws(() => applySettingWords(repo, undefined, ["checkTimeout=soon"]), /"checkTimeout" must be a whole number of seconds/);
});

test("a malformed file is left untouched by a write", () => {
  const { repo, env, file } = setup();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const broken = `{ "repos": { "${repo}": { "land": "ticket", } }`;
  fs.writeFileSync(file, broken);
  assert.throws(() => writeRepoSettings(repo, { land: "off" }, env), /not valid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), []);
});

test("set base= to a missing branch is refused with the branches there are; a worktrees folder inside the repo is refused", () => {
  const { repo } = setup();
  assert.deepEqual(settingsProblems(repo, { base: "release-0.4.x" }), [
    `base: no branch "release-0.4.x" in ${repo}. Its branches: release-0.3.x, v1.2`,
  ]);
  assert.deepEqual(settingsProblems(repo, { base: "release-0.3.x", worktrees: path.dirname(repo) }), []);
  assert.match(settingsProblems(repo, { worktrees: path.join(repo, "wt") })[0], /is inside the repo/);
});

test("set from a pipe, or inside Claude Code, is refused and writes nothing", () => {
  const { repo, env, file } = setup();
  const clean = { ...env };
  delete clean.CLAUDECODE;
  delete clean.CLAUDE_CODE_CHILD_SESSION;
  const cli = (extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "repos", "set", repo, "land=off"], {
      cwd: PKG_DIR,
      env: { ...clean, ...extra },
      input: "y\n", // piped stdin: not a TTY
      encoding: "utf8",
    });
  const piped = cli();
  assert.equal(piped.status, 1, piped.stderr);
  assert.match(piped.stderr, /tandem repos set: refusing to write: stdin is not a terminal/);
  const inClaude = cli({ CLAUDECODE: "1" });
  assert.equal(inClaude.status, 1, inClaude.stderr);
  assert.match(inClaude.stderr, /inside a Claude Code session/);
  assert.equal(fs.existsSync(file), false, "nothing was written");
});
