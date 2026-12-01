/**
 * Rules suggested from what a repo already has (src/suggest.ts), over
 * throwaway git repos in temp folders. The rules file and the dismissed list
 * live in a temp TANDEM_DATA_DIR; nothing touches ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { catchExample } from "../src/decisions-cli.js";
import { loadRules } from "../src/decisions.js";
import { acceptSuggestion, dismissSuggestion, suggestRules } from "../src/suggest.js";

/** A git repo with these files committed, and a data dir beside it. */
function repo(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "suggest-repo-"));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "suggest-data-"));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const env = { TANDEM_DATA_DIR: data, TANDEM_DECISIONS: path.join(data, "decisions.json") };
  return { root, env, done: () => [root, data].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}
const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}) => JSON.stringify({ name: "app", dependencies: deps, devDependencies: dev });
const ok = () => [];

test("one datastore: an ask rule on the others (pg, supabase-js), not on the one it has, scoped to this repo, catching its example", () => {
  const r = repo({ "package.json": pkg({ "better-sqlite3": "^11.0.0", react: "^19.0.0" }) });
  try {
    const store = suggestRules(r.root, { env: r.env }).find((s) => s.kind === "datastore");
    assert.ok(store);
    assert.equal(store.rule.say, "This repo uses better-sqlite3 for storage. Ask before adding another datastore.");
    assert.equal(store.rule.verdict, "ask");
    assert.deepEqual(store.rule.scope, { repos: [r.root] });
    const deps = store.rule.match.deps ?? [];
    assert.ok(deps.includes("pg") && deps.includes("@supabase/supabase-js"));
    assert.ok(!deps.includes("better-sqlite3"));
    assert.ok(catchExample(store.rule), "its example is caught");
  } finally {
    r.done();
  }
});

test("two test runners: no test-runner suggestion; no manifest: none at all; per package in a monorepo", () => {
  const two = repo({ "package.json": pkg({}, { vitest: "^2.0.0", jest: "^29.0.0" }) });
  const none = repo({ "README.md": "# hi\n" });
  const mono = repo({ "apps/web/package.json": pkg({ react: "^19.0.0" }), "apps/admin/package.json": pkg({ vue: "^3.0.0" }) });
  try {
    assert.equal(suggestRules(two.root, { env: two.env }).filter((s) => s.kind === "test-runner").length, 0);
    assert.deepEqual(suggestRules(none.root, { env: none.env }), []);
    // A UI framework is one per package: each package gets its own, kept to its folder.
    const ui = suggestRules(mono.root, { env: mono.env }).filter((s) => s.kind === "ui-framework");
    assert.deepEqual(ui.map((s) => [s.rule.say, s.rule.scope.paths]).sort(), [
      ["apps/admin uses vue for its UI. Ask before adding another UI framework.", ["apps/admin/**"]],
      ["apps/web uses react for its UI. Ask before adding another UI framework.", ["apps/web/**"]],
    ]);
  } finally {
    [two, none, mono].forEach((x) => x.done());
  }
});

test("accepting saves it through saveRule and it is not suggested again; a dismissed one stays dismissed across runs", () => {
  const r = repo({ "package.json": pkg({ "better-sqlite3": "^11.0.0", axios: "^1.7.0" }) });
  try {
    const first = suggestRules(r.root, { env: r.env });
    const store = first.find((s) => s.kind === "datastore")!;
    const http = first.find((s) => s.kind === "http-client")!;
    assert.ok(store && http);

    assert.equal(acceptSuggestion(store, { env: r.env, check: () => ["stdin is not a terminal"] }).done, false, "the terminal check refuses");
    assert.equal(fs.existsSync(r.env.TANDEM_DECISIONS), false);
    assert.equal(acceptSuggestion(store, { env: r.env, check: ok }).done, true);
    assert.deepEqual(loadRules(r.env).rules.map((x) => x.id), [store.rule.id]);
    assert.ok(!suggestRules(r.root, { env: r.env }).some((s) => s.kind === "datastore"), "a rule now names the kind");

    assert.equal(dismissSuggestion(http, r.root, { env: r.env, check: ok }).done, true);
    // Another run: the dismissed list is read again from the data dir.
    for (let run = 0; run < 2; run++) assert.ok(!suggestRules(r.root, { env: r.env }).some((s) => s.key === http.key), `run ${run}`);
    assert.match(fs.readFileSync(path.join(r.env.TANDEM_DATA_DIR, "suggestions.json"), "utf8"), /http-client:\.:axios/);
  } finally {
    r.done();
  }
});

test("in Your rules a suggested row takes a (then y) or x (then y); any other key writes nothing; Home counts them", async () => {
  const { initialUi, reduceKey, withState } = await import("../src/pane/keys.js");
  const { renderHome } = await import("../src/pane/home.js");
  const r = repo({ "package.json": pkg({ "better-sqlite3": "^11.0.0" }) });
  try {
    const suggestions = suggestRules(r.root, { env: r.env });
    const state = {
      canvas: null, code: null, codeSource: { kind: "none" }, offline: false,
      waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 }, working: [], epics: [], fires: [],
      rules: { file: "", active: [], retired: [], rules: [] }, problems: [], readAt: "2026-12-01T00:00:00Z", suggestions,
    } as never;
    let ui = withState(initialUi(), state);
    for (let i = 0; i < 4; i++) ui = reduceKey(ui, { name: "tab" }).ui;
    assert.equal(ui.section, "rules");
    const take = reduceKey(ui, { name: "a", sequence: "a" }).ui;
    assert.equal(take.mode, "suggest");
    assert.deepEqual(reduceKey(take, { name: "y", sequence: "y" }).intent, { type: "suggestion", action: "accept", suggestion: suggestions[0] });
    assert.equal(reduceKey(take, { name: "n", sequence: "n" }).intent, undefined);
    const leave = reduceKey(ui, { name: "x", sequence: "x" }).ui;
    assert.deepEqual(reduceKey(leave, { name: "y", sequence: "y" }).intent, { type: "suggestion", action: "dismiss", suggestion: suggestions[0] });
    const home = renderHome({ width: 80, height: 24, boards: [], selected: 0, info: { version: "3.2.0", host: "h", server: "up", folder: "~" } as never, suggested: 3 }).join("\n");
    assert.match(home, /3 suggested rules for this repo {2}· {2}r/);
  } finally {
    r.done();
  }
});
