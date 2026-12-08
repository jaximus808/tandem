/**
 * Going through the rules in the pane: select one, retire it, bring it back,
 * filter the list. The keys are the pure reducer; the writes go to a rules file
 * in a temp dir (TANDEM_DECISIONS), never ~/.tandem, with the terminal check
 * passed in as a function.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileSync } from "node:child_process";

import { restoreRule } from "../src/decisions-cli.js";
import { loadRules, matchRules, RulesFileError } from "../src/decisions.js";
import { acceptSuggestion, describeSuggestion, dismissSuggestion, restoreSuggestion, suggestRules } from "../src/suggest.js";
import { initialUi, reduceKey, shownRuleRows, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { frameFooter } from "../src/pane/index.js";
import { renderPane, renderRuleRowView } from "../src/pane/render.js";
import { changeRule, describeRuleChange, describeRuleSwitch, switchRule, type RuleTarget } from "../src/pane/rules.js";
import { loadPaneRules, withRulesHere, type PaneState } from "../src/pane/state.js";

const NOW = "2026-11-29T12:00:00Z";
const visible = (s: string) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
const PASS = () => [];

const rule = (id: string, verdict: string, say: string, repo: string | undefined, match: Record<string, string[]>, example: unknown, at: string) => ({
  id,
  say,
  verdict,
  ...(repo ? { scope: { repos: [repo] } } : {}),
  match,
  example,
  provenance: { by: "owner", at, ticket: "TDM-31" },
});

/** Two deny rules, two allow rules (one of them about resend), one retired rule about resend. */
function paneRulesEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-rules-")));
  const env = { TANDEM_DECISIONS: path.join(root, "decisions.json"), TANDEM_DATA_DIR: root };
  fs.writeFileSync(
    env.TANDEM_DECISIONS,
    JSON.stringify(
      {
        rules: [
          rule("allow-resend", "allow", "Allow the dependency resend in notes-31.", "/work/notes-31", { deps: ["resend"] }, { file: "package.json", text: '"resend": "^4.0.0",' }, "2026-11-29T10:40:00Z"),
          rule("allow-zod", "allow", "Allow the dependency zod in shop.", "/work/shop", { deps: ["zod"] }, { file: "package.json", text: '"zod": "^3.0.0",' }, "2026-11-28T10:00:00Z"),
          rule("factory-sdk", "deny", "Use the Factory SDK, not the Claude API.", undefined, { deps: ["@anthropic-ai/sdk"] }, { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0",' }, "2026-11-29T07:00:00Z"),
          rule("deny-token", "deny", "Do not add the env var AWS_SESSION_TOKEN.", undefined, { env: ["AWS_SESSION_TOKEN"] }, "AWS_SESSION_TOKEN=", "2026-11-28T09:00:00Z"),
        ],
        retired: [{ ...rule("allow-resend-key", "allow", "Allow the env var RESEND_API_KEY in notes-31.", "/work/notes-31", { env: ["RESEND_API_KEY"] }, "RESEND_API_KEY=", "2026-11-27T10:00:00Z"), retiredAt: "2026-11-28" }],
      },
      null,
      2
    )
  );
  return { root, env, file: env.TANDEM_DECISIONS };
}

function paneRulesState(env: Record<string, string>): PaneState {
  return {
    canvas: null,
    code: null,
    codeSource: { kind: "none" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [],
    fires: [],
    rules: loadPaneRules(env, []),
    problems: [],
    readAt: NOW,
  };
}

const key = (k: string): PaneKey => (k.length === 1 && !/[a-z]/i.test(k) ? { sequence: k } : { name: k, sequence: k });
function press(ui: PaneUi, ...keys: string[]) {
  let out: ReturnType<typeof reduceKey> = { ui };
  for (const k of keys) out = reduceKey(out.ui, key(k));
  return out;
}
/** The ui with "Rules" focused and the rule `id` selected. */
function selectRule(state: PaneState, id: string): PaneUi {
  let ui = press(withState(initialUi(), state), "tab", "tab", "tab", "tab").ui;
  while (shownRuleRows(ui)[ui.selected]?.id !== id) {
    const next = press(ui, "j").ui;
    assert.notEqual(next.selected, ui.selected, `no row for ${id}`);
    ui = next;
  }
  return ui;
}
const selectedId = (ui: PaneUi) => {
  const row = shownRuleRows(ui)[ui.selected];
  return row ? `${row.kind} ${row.id}` : "none";
};

test("x retires an active rule at once, it shows under Retired with the selection on it, and x there brings it back at once", () => {
  const { env, file } = paneRulesEnv();
  let state = paneRulesState(env);
  let ui = selectRule(state, "allow-resend");

  // One key: no y, no confirm mode.
  const yes = press(ui, "x");
  assert.equal(yes.ui.mode, "browse", "x opens no confirm");
  assert.equal(yes.intent?.type, "rule");
  const target = (yes.intent as { target: RuleTarget }).target;
  assert.deepEqual([target.action, target.id], ["retire", "allow-resend"]);

  const out = changeRule(target, { check: PASS, env });
  assert.equal(out.done, true, out.error);
  assert.equal(describeRuleChange(out), 'Retired: "Allow the dependency resend in notes-31." It will ask again. x on it under Retired brings it back.');
  state = paneRulesState(env);
  ui = withState(yes.ui, state);
  assert.equal(selectedId(ui), "retired allow-resend", "the selection followed the rule into Retired");
  assert.ok(!state.rules.rules.some((r) => r.id === "allow-resend"), "the gate no longer reads it");
  const screen = renderPane(state, { width: 62, section: "rules", selected: ui.selected, color: false, now: NOW }).join("\n");
  assert.match(screen, /Retired {2}2 · not enforced\n› allow +"Allow the dependency resend/);
  assert.match(screen, /RETIRED on \d{4}-\d\d-\d\d\. Not enforced/);

  // Back again, on one key: the rule is read by the gate, and a diff it matches is caught.
  const back = press(ui, "x");
  assert.equal(back.ui.mode, "browse");
  const restore = (back.intent as { target: RuleTarget }).target;
  assert.deepEqual([restore.action, restore.id], ["restore", "allow-resend"]);
  const done = changeRule(restore, { check: PASS, env });
  assert.equal(done.done, true, done.error);
  assert.match(describeRuleChange(done), /^Restored: "Allow the dependency resend in notes-31\." It is enforced again from the next landing\./);
  state = paneRulesState(env);
  assert.equal(selectedId(withState(back.ui, state)), "active allow-resend");
  const diff = { repo: "/work/notes-31", files: ["package.json"], added: [{ file: "package.json", line: 3, text: '"resend": "^4.0.0",' }] };
  assert.deepEqual(matchRules(state.rules.rules, diff).map((h) => h.ruleId), ["allow-resend"]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).retired.length, 1, "only the other retired rule is left there");
});

/** TDM-161: an allow rule, an ask rule and a deny rule in force, in that order in the file. */
function verdictSwitchEnv161() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm161-")));
  const env = { TANDEM_DECISIONS: path.join(root, "decisions.json"), TANDEM_DATA_DIR: root };
  const ask = rule("ask-redis", "ask", "Ask before adding redis.", "/work/shop", { deps: ["redis"] }, { file: "package.json", text: '"redis": "^4.0.0",' }, "2026-11-29T08:00:00Z");
  const doc = {
    rules: [
      rule("allow-zod", "allow", "Allow the dependency zod in shop.", "/work/shop", { deps: ["zod"] }, { file: "package.json", text: '"zod": "^3.0.0",' }, "2026-11-28T10:00:00Z"),
      ask,
      rule("deny-token", "deny", "Do not add the env var AWS_SESSION_TOKEN.", undefined, { env: ["AWS_SESSION_TOKEN"] }, "AWS_SESSION_TOKEN=", "2026-11-28T09:00:00Z"),
    ],
  };
  fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify(doc, null, 2));
  return { env, file: env.TANDEM_DECISIONS, doc, ask };
}

test("f on an ask rule in force rewrites it as deny with every other field unchanged, f again switches it back, and f does nothing on an allow rule", () => {
  const { env, file, doc, ask } = verdictSwitchEnv161();
  const before = fs.readFileSync(file, "utf8");
  let state = paneRulesState(env);
  let ui = selectRule(state, "ask-redis");
  assert.match(frameFooter(state, ui, { width: 100, height: 40, color: false }).join("\n"), /f deny · x retire/, "the footer names the key");

  // One key: the intent at once, no y, no confirm mode.
  const switched = press(ui, "f");
  assert.equal(switched.ui.mode, "browse");
  assert.deepEqual(switched.intent, { type: "verdict", of: "rule", id: "ask-redis" });

  // The terminal check guards the write: failing, nothing is written and the footer says why.
  const blocked = switchRule("ask-redis", { check: () => ["stdin is not a terminal"], env });
  assert.equal(blocked.done, false);
  assert.equal(describeRuleSwitch(blocked), "Not switched: writing is off here: stdin is not a terminal.");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(press({ ...ui, answerBlocked: "stdin is not a terminal" }, "f").intent, undefined, "off in this process, f sends nothing");

  const out = switchRule("ask-redis", { check: PASS, env });
  assert.equal(out.done, true, out.refused);
  assert.deepEqual([out.from, out.to], ["ask", "deny"]);
  assert.equal(describeRuleSwitch(out), "Now a deny rule: a landing it matches is refused, from the next landing. f switches it back.");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(written.rules.map((r: { id: string }) => r.id), ["allow-zod", "ask-redis", "deny-token"], "in its place");
  assert.deepEqual(written.rules[1], { ...ask, verdict: "deny" }, "only the verdict changed");
  assert.deepEqual(Object.keys(written.rules[1]), Object.keys(ask), "its fields in their order");
  assert.deepEqual([written.rules[0], written.rules[2]], [doc.rules[0], doc.rules[2]], "the other rules as they were");
  assert.equal(written.retired, undefined, "nothing under Retired");
  assert.deepEqual(loadRules(env).rules.find((r) => r.id === "ask-redis")?.verdict, "deny", "the gate reads it as deny");

  // The reload: the selection stays on it, now a deny rule, and the footer offers ask.
  state = paneRulesState(env);
  ui = withState(switched.ui, state);
  assert.equal(selectedId(ui), "active ask-redis");
  const row = shownRuleRows(ui)[ui.selected];
  assert.equal(row.kind === "active" ? row.rule.verdict : undefined, "deny");
  assert.match(frameFooter(state, ui, { width: 100, height: 40, color: false }).join("\n"), /f ask · x retire/);

  // f again: back to ask, the file holding what it held before.
  assert.deepEqual(press(ui, "f").intent, { type: "verdict", of: "rule", id: "ask-redis" });
  const back = switchRule("ask-redis", { check: PASS, env });
  assert.equal(back.done, true, back.refused);
  assert.equal(describeRuleSwitch(back), "Now an ask rule: a landing it matches parks with a question for the owner, from the next landing. f switches it back.");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), doc);

  // An allow rule: the key does nothing, the footer offers no switch, and the write refuses it.
  state = paneRulesState(env);
  const allow = selectRule(state, "allow-zod");
  const none = press(allow, "f");
  assert.equal(none.intent, undefined);
  assert.deepEqual(none.ui, allow);
  assert.doesNotMatch(frameFooter(state, allow, { width: 100, height: 40, color: false }).join("\n"), /\bf (ask|deny)\b/);
  const now = fs.readFileSync(file, "utf8");
  const refused = switchRule("allow-zod", { check: PASS, env });
  assert.equal(refused.done, false);
  assert.equal(describeRuleSwitch(refused), 'Not switched: "allow-zod" is an allow rule, and only ask and deny switch.');
  assert.equal(fs.readFileSync(file, "utf8"), now);
});

test("no confirm line is drawn for x; with the terminal check failing neither retire nor restore writes; a bad file has no x", () => {
  const { env, file } = paneRulesEnv();
  const before = fs.readFileSync(file, "utf8");
  const state = paneRulesState(env);
  for (const id of ["factory-sdk", "allow-resend-key"]) {
    const out = press(selectRule(state, id), "x");
    assert.equal(out.intent?.type, "rule", id);
    const footer = frameFooter(state, out.ui, { width: 100, height: 40, color: false }).join("\n");
    assert.doesNotMatch(footer, /\by (retire|bring back|save|dismiss)\b|any key cancels/, `${id}: no confirm line`);
  }

  const refused = ["stdin is not a terminal"];
  const retire = changeRule({ action: "retire", id: "factory-sdk" }, { check: () => refused, env });
  const restore = changeRule({ action: "restore", id: "allow-resend-key" }, { check: () => refused, env });
  assert.deepEqual([retire.done, restore.done], [false, false]);
  assert.equal(describeRuleChange(retire), "Not retired: stdin is not a terminal.");
  assert.equal(fs.readFileSync(file, "utf8"), before, "the file is byte-identical");
  // Answering off in this process: x sends nothing.
  assert.equal(press(withState(initialUi({ answerBlocked: "stdin is not a terminal" }), state), "tab", "tab", "tab", "tab", "x").intent, undefined);

  fs.writeFileSync(file, '{ "rules": [ { "id": "half" } ] }\n');
  const bad = paneRulesState(env);
  assert.ok(bad.rules.error);
  assert.equal(press(withState(initialUi(), bad), "tab", "tab", "tab", "tab", "x").intent, undefined, "no row, so no x");
});

/** A git repo whose package.json has one datastore and one HTTP client, so both are suggested; the rules file and the dismissed list in a temp data dir. */
function suggestingRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-suggest-")));
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-suggest-data-")));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "app", dependencies: { "better-sqlite3": "^11.0.0", axios: "^1.7.0" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { root, env: { TANDEM_DATA_DIR: data, TANDEM_DECISIONS: path.join(data, "decisions.json") } };
}

test("a takes a suggested rule and x dismisses one, each on one key with no confirm line; u puts the dismissed one back", () => {
  const { root, env } = suggestingRepo();
  const suggestions = suggestRules(root, { env });
  const store = suggestions.find((s) => s.kind === "datastore")!;
  const http = suggestions.find((s) => s.kind === "http-client")!;
  assert.ok(store && http, "both suggested");
  const state: PaneState = { ...paneRulesState(env), suggestions };
  const noConfirm = (ui: PaneUi, name: string) => {
    const footer = frameFooter(state, ui, { width: 100, height: 40, color: false }).join("\n");
    assert.doesNotMatch(footer, /\by (retire|bring back|save|dismiss)\b|any key cancels/, `${name}: no confirm line`);
  };

  // a: the save, at once.
  const take = press(selectRule(state, store.key), "a");
  assert.equal(take.ui.mode, "browse", "a opens no confirm");
  assert.deepEqual(take.intent, { type: "suggestion", action: "accept", suggestion: store });
  noConfirm(take.ui, "a");
  const saved = acceptSuggestion(store, { env, check: PASS });
  assert.equal(saved.done, true, saved.refused);
  assert.deepEqual(loadRules(env).rules.map((r) => r.id), [store.rule.id], "in force");

  // x: the dismissal, at once; the footer names u.
  const leave = press(selectRule(state, http.key), "x");
  assert.equal(leave.ui.mode, "browse", "x opens no confirm");
  assert.deepEqual(leave.intent, { type: "suggestion", action: "dismiss", suggestion: http });
  noConfirm(leave.ui, "x");
  const gone = dismissSuggestion(http, root, { env, check: PASS });
  assert.equal(gone.done, true, gone.refused);
  assert.match(describeSuggestion(gone), /^Dismissed in this repo: ".+" It is not suggested again\. u puts it back\.$/);
  assert.ok(!suggestRules(root, { env }).some((s) => s.key === http.key), "not suggested once dismissed");

  // u: the undo intent, which the screen carries out through restoreSuggestion.
  assert.deepEqual(press(leave.ui, "u").intent, { type: "undo" });
  const dismissed = path.join(env.TANDEM_DATA_DIR, "suggestions.json");
  const before = fs.readFileSync(dismissed, "utf8");
  const refused = restoreSuggestion(http, root, { env, check: () => ["stdin is not a terminal"] });
  assert.deepEqual([refused.done, describeSuggestion(refused)], [false, "Not put back: writing is off here: stdin is not a terminal."]);
  assert.equal(fs.readFileSync(dismissed, "utf8"), before, "the terminal check still guards it");
  const back = restoreSuggestion(http, root, { env, check: PASS });
  assert.equal(back.done, true, back.refused);
  assert.match(describeSuggestion(back), /^Put back: ".+" is suggested again under Rules\.$/);
  assert.ok(suggestRules(root, { env }).some((s) => s.key === http.key), "suggested again");

  // Answering off in this process: neither key sends anything.
  const blocked = { ...selectRule(state, http.key), answerBlocked: "stdin is not a terminal" };
  assert.deepEqual([press(blocked, "a").intent, press(blocked, "x").intent, press(blocked, "u").intent], [undefined, undefined, undefined]);
});

test("restoreRule refuses an id an active rule already has, and leaves the file byte-identical", () => {
  const { env, file } = paneRulesEnv();
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.retired.push({ ...doc.rules[2], say: "An older factory rule.", retiredAt: "2026-11-20" });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => restoreRule("factory-sdk", env), (e: unknown) => e instanceof RulesFileError && /already has the id "factory-sdk"/.test(e.message));
  assert.throws(() => restoreRule("never-was", env), /no retired rule "never-was"/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // The pane says why instead of offering x.
  const state = paneRulesState(env);
  const ui = press(withState(initialUi(), state), "tab", "tab", "tab", "tab").ui;
  const at = shownRuleRows(ui).findIndex((r) => r.kind === "retired" && r.id === "factory-sdk");
  const view = renderPane(state, { width: 62, section: "rules", selected: at, color: false, now: NOW }).join("\n").replace(/\n {2}[│└] {3}/g, " ").replace(/ +/g, " ");
  assert.match(view, /An active rule has the id factory-sdk, so this one cannot come back until that one is retired/);
  assert.equal(press({ ...ui, selected: at }, "x").intent, undefined);
});

test("typing /resend leaves only the rules that mention resend, active and retired, as it is typed; Esc brings the rest back", () => {
  const { env } = paneRulesEnv();
  const state = paneRulesState(env);
  const ui = press(withState(initialUi(), state), "tab", "tab", "tab", "tab").ui;
  assert.equal(shownRuleRows(ui).length, 5);

  const typing = press(ui, "/", "R", "e", "s", "e", "n", "d").ui;
  assert.equal(typing.mode, "prompt");
  assert.deepEqual(shownRuleRows(typing).map((r) => `${r.kind} ${r.id}`), ["active allow-resend", "retired allow-resend-key"], "filtered before Enter, ignoring case");
  const kept = press(typing, "return").ui;
  assert.equal(kept.mode, "browse");
  assert.equal(shownRuleRows(kept).length, 2);
  const screen = renderPane(state, { width: 62, section: "rules", selected: kept.selected, ruleFilter: kept.ruleFilter, color: false, now: NOW });
  assert.match(screen.join("\n"), /  Rules {2}filter: Resend · 2 of 5/);
  assert.ok(!screen.some((l) => /factory|zod|AWS_SESSION/.test(l)), "the other rules are not listed");
  assert.equal(press(kept, "j", "j").ui.selected, 1, "j stops at the last row the filter leaves");

  // Matched by repo and by what it matches, too.
  assert.deepEqual(shownRuleRows(press(ui, "/", "s", "h", "o", "p").ui).map((r) => r.id), ["allow-zod"]);
  assert.deepEqual(shownRuleRows(press(ui, "/", "s", "e", "s", "s", "i", "o", "n").ui).map((r) => r.id), ["deny-token"]);

  const all = press(press(kept, "j").ui, "escape").ui;
  assert.equal(all.ruleFilter, undefined);
  assert.equal(shownRuleRows(all).length, 5);
  assert.equal(selectedId(all), "retired allow-resend-key", "the selection stays on the same rule");
});

for (const width of [100, 50]) {
  test(`at width ${width}: the full view of an active and of a retired rule has its sentence, scope and matches, and says what x does`, () => {
    const { env } = paneRulesEnv();
    const state = paneRulesState(env);
    const rows = shownRuleRows(withState(initialUi(), state));
    for (const [id, does] of [
      ["allow-resend", /x retires it\. The next ticket that adds something it matches in notes-31 will ask again\./],
      ["factory-sdk", /f makes it an ask rule: a landing it matches parks with a question for the owner x retires it\. Anything it matches will no longer be refused in any repo, and may be asked about instead\./],
      ["allow-resend-key", /RETIRED on 2026-11-28\. Not enforced[^]*x brings it back\. It is enforced again from the next landing\./],
    ] as const) {
      const row = rows.find((r) => r.id === id)!;
      for (const color of [false, true]) {
        const lines = renderRuleRowView(row, { width, color, now: Date.parse(NOW) });
        for (const l of lines) assert.ok(visible(l) <= width, `${id} too wide (${visible(l)}): ${JSON.stringify(l)}`);
        if (color) continue;
        const text = lines.join("\n").replace(/\n {2}[│└] {3}/g, " ").replace(/\n {2}[│└] /g, " ").replace(/ +/g, " ");
        const r = row.kind === "active" ? row.rule : row.retired.rule!;
        assert.ok(text.includes(r.say), `${id}: its sentence`);
        assert.match(text, new RegExp(`in ${r.repos[0] ?? "every repo"}`), `${id}: where it applies`);
        for (const m of r.matches) assert.ok(text.includes(m), `${id}: matches ${m}`);
        assert.match(text, does, `${id}: what x does`);
      }
    }
  });
}

/** TDM-164: an ask, a deny and an allow rule in force, and a retired rule. */
function ruleKeysEnv164() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm164-")));
  const env = { TANDEM_DECISIONS: path.join(root, "decisions.json"), TANDEM_DATA_DIR: root };
  const doc = {
    rules: [
      rule("ask-redis", "ask", "Ask before adding redis.", "/work/shop", { deps: ["redis"] }, { file: "package.json", text: '"redis": "^4.0.0",' }, "2026-11-29T08:00:00Z"),
      rule("deny-token", "deny", "Do not add the env var AWS_SESSION_TOKEN.", undefined, { env: ["AWS_SESSION_TOKEN"] }, "AWS_SESSION_TOKEN=", "2026-11-28T09:00:00Z"),
      rule("allow-zod", "allow", "Allow the dependency zod in shop.", "/work/shop", { deps: ["zod"] }, { file: "package.json", text: '"zod": "^3.0.0",' }, "2026-11-28T10:00:00Z"),
    ],
    retired: [{ ...rule("allow-resend-key", "allow", "Allow the env var RESEND_API_KEY in notes-31.", "/work/notes-31", { env: ["RESEND_API_KEY"] }, "RESEND_API_KEY=", "2026-11-27T10:00:00Z"), retiredAt: "2026-11-28" }],
  };
  fs.writeFileSync(env.TANDEM_DECISIONS, JSON.stringify(doc, null, 2));
  return { env };
}

/** A rule view's lines without the frame: the text after "│ ", up to the first blank line (the verdict block), and the whole. */
function ruleViewBlocks164(lines: string[]) {
  const bare = lines.map((l) => l.replace(/^ {2}[┌│└] ?/, ""));
  const blank = bare.indexOf("");
  return { head: bare.slice(0, blank), all: bare };
}

for (const width of [80, 120]) {
  test(`at width ${width}: a rule's full view names its keys under the verdict line and above APPLIES; no TO RETIRE, no y; the hint lists the same keys`, () => {
    const { env } = ruleKeysEnv164();
    const state = paneRulesState(env);
    const rows = shownRuleRows(withState(initialUi(), state));
    const view = (id: string, more: { blocked?: string; keys?: boolean } = {}) => ruleViewBlocks164(renderRuleRowView(rows.find((r) => r.id === id)!, { width, now: Date.parse(NOW), ...more }));
    // The key lines, each joined back to one line: a key's line, then its lines indented past the key.
    const keyLines = (head: string[]) => head.slice(head.findIndex((l) => /^ {2}\S/.test(l))).reduce<string[]>((out, l) => (/^ {4}\S/.test(l) ? [...out.slice(0, -1), `${out.at(-1)} ${l.trim()}`] : [...out, l.trim()]), []);
    const hint = (id: string) => frameFooter(state, selectRule(state, id), { width: 200, height: 40, color: false }).at(-1)!;

    const cases: [string, RegExp, string[], string][] = [
      [
        "ask-redis",
        /^ASK {2}parks a landing/,
        ["f makes it a deny rule: a landing it matches is refused", "x retires it. Anything it matches will no longer stop to ask in shop."],
        "↑↓ move · / filter · f deny · x retire · tab/1-6 section · q quit",
      ],
      [
        "deny-token",
        /^DENY {2}refuses a landing/,
        ["f makes it an ask rule: a landing it matches parks with a question for the owner", "x retires it. Anything it matches will no longer be refused in any repo, and may be asked about instead."],
        "↑↓ move · / filter · f ask · x retire · tab/1-6 section · q quit",
      ],
      ["allow-zod", /^ALLOW {2}lets a landing/, ["x retires it. The next ticket that adds something it matches in shop will ask again."], "↑↓ move · / filter · x retire · tab/1-6 section · q quit"],
      ["allow-resend-key", /^was allow {2}lets a landing/, ["x brings it back. It is enforced again from the next landing."], "↑↓ move · / filter · x bring back · tab/1-6 section · q quit"],
    ];
    for (const [id, verdict, keys, hinted] of cases) {
      const { head, all } = view(id);
      const at = head.findIndex((l) => verdict.test(l));
      assert.ok(at >= 0, `${id}: the verdict line`);
      assert.deepEqual(keyLines(head.slice(at + 1)), keys, `${id}: the keys, directly under the verdict line`);
      assert.equal(all[head.length + 1], "APPLIES", `${id}: then APPLIES`);
      const text = all.join("\n");
      assert.doesNotMatch(text, /TO RETIRE|TO BRING BACK|after a y|\by (retire|bring back)\b/, `${id}: no block at the bottom, no y`);
      assert.equal(all.at(-1), `In a terminal: tdmcli rules ${id === "allow-resend-key" ? "restore" : "drop"} ${id}`, `${id}: the command, one line at the end`);
      assert.equal(hint(id), hinted, `${id}: the hint lists the same keys`);
    }

    // Off in this process: one yellow line in the keys' place, naming the keys it stops; the hint names none.
    assert.deepEqual(view("deny-token", { blocked: "stdin is not a terminal" }).head.slice(-1), ["  f and x are off here: stdin is not a terminal."]);
    assert.deepEqual(view("allow-zod", { blocked: "stdin is not a terminal" }).head.slice(-1), ["  x is off here: stdin is not a terminal."]);
    const blocked = { ...selectRule(state, "deny-token"), answerBlocked: "stdin is not a terminal" };
    assert.equal(frameFooter(state, blocked, { width: 200, height: 40, color: false }).at(-1), "↑↓ move · / filter · tab/1-6 section · q quit");
    // A snapshot: no keys under the verdict, and the command says what it does.
    const snap = view("ask-redis", { keys: false });
    assert.match(snap.head.at(-1)!, /^ASK {2}parks a landing/);
    assert.equal(snap.all.at(-1), "In the owner's terminal: tdmcli rules drop ask-redis retires it.");
    // In colour: the key in bold, the command dim.
    const colored = renderRuleRowView(rows.find((r) => r.id === "ask-redis")!, { width, color: true, now: Date.parse(NOW) });
    assert.ok(colored.some((l) => l.includes("\x1b[1mf\x1b[") && l.includes("makes it a deny rule")), "f in bold");
    assert.ok(colored.some((l) => l.includes("\x1b[1mx\x1b[") && l.includes("retires it")), "x in bold");
    assert.match(colored.at(-1)!, /\x1b\[2mIn a terminal: tdmcli rules drop ask-redis/);
  });
}

test("in a repo, Rules lists that repo's rules and says how many belong to other repos", () => {
  const { env } = paneRulesEnv();
  const whole = paneRulesState(env);
  // In /work/shop: allow-resend and the retired allow-resend-key are notes-31's.
  const state = withRulesHere(whole, "/work/shop");
  const screen = renderPane(state, { width: 80, section: "rules", color: false, now: NOW }).join("\n");
  assert.match(screen, /Rules {2}2 deny · 1 allow · 2 in other repos/);
  assert.match(screen, /2 more rules in other repos/);
  assert.doesNotMatch(screen, /notes-31/);
  // Rules shrunk to its heading line (another section focused) still carries the count.
  assert.match(renderPane(state, { width: 80, section: "board", color: false, now: NOW }).join("\n"), /Rules {2}2 deny · 1 allow · 2 in other repos/);
  const before = renderPane(whole, { width: 80, section: "rules", color: false, now: NOW }).join("\n");
  assert.doesNotMatch(before, /other repos/);
  assert.match(before, /notes-31/);
});
