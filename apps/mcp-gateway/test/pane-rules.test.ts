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

import { restoreRule } from "../src/decisions-cli.js";
import { matchRules, RulesFileError } from "../src/decisions.js";
import { initialUi, reduceKey, shownRuleRows, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane, renderRuleRowView } from "../src/pane/render.js";
import { changeRule, describeRuleChange, type RuleTarget } from "../src/pane/rules.js";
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

test("x then y retires an active rule, it shows under Retired with the selection on it, and x then y there brings it back", () => {
  const { env, file } = paneRulesEnv();
  let state = paneRulesState(env);
  let ui = selectRule(state, "allow-resend");

  const asked = press(ui, "x");
  assert.equal(asked.ui.mode, "rule");
  assert.equal(asked.intent, undefined, "x alone writes nothing");
  const yes = press(asked.ui, "y");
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

  // Back again: the rule is read by the gate, and a diff it matches is caught.
  const back = press(ui, "x", "y");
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

test("x then any other key writes nothing; with the terminal check failing neither retire nor restore writes; a bad file has no x", () => {
  const { env, file } = paneRulesEnv();
  const before = fs.readFileSync(file, "utf8");
  const state = paneRulesState(env);
  const ui = selectRule(state, "factory-sdk");
  for (const other of ["n", "escape", "x", "q"]) {
    const out = press(ui, "x", other);
    assert.equal(out.intent, undefined, other);
    assert.equal(out.ui.mode, "browse", other);
  }

  const refused = ["stdin is not a terminal"];
  const retire = changeRule({ action: "retire", id: "factory-sdk" }, { check: () => refused, env });
  const restore = changeRule({ action: "restore", id: "allow-resend-key" }, { check: () => refused, env });
  assert.deepEqual([retire.done, restore.done], [false, false]);
  assert.equal(describeRuleChange(retire), "Not retired: stdin is not a terminal.");
  assert.equal(fs.readFileSync(file, "utf8"), before, "the file is byte-identical");
  // Answering off in this process: x does not even ask.
  assert.equal(press(withState(initialUi({ answerBlocked: "stdin is not a terminal" }), state), "tab", "tab", "tab", "tab", "x").ui.mode, "browse");

  fs.writeFileSync(file, '{ "rules": [ { "id": "half" } ] }\n');
  const bad = paneRulesState(env);
  assert.ok(bad.rules.error);
  assert.equal(press(withState(initialUi(), bad), "tab", "tab", "tab", "tab", "x").ui.mode, "browse", "no row, so no x");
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
  const view = renderPane(state, { width: 62, section: "rules", selected: at, color: false, now: NOW }).join("\n").replace(/\n {2}[│└] {3}/g, " ");
  assert.match(view, /An active rule has the id factory-sdk, so this one cannot come back until that one is retired/);
  assert.equal(press({ ...ui, selected: at }, "x").ui.mode, "browse");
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
      ["allow-resend", /x retires it, after a y\. The next ticket that adds something it matches in notes-31 will ask again\./],
      ["factory-sdk", /x retires it, after a y\. Anything it matches will no longer be refused in any repo, and may be asked about instead\./],
      ["allow-resend-key", /RETIRED on 2026-11-28\. Not enforced[^]*x brings it back, after a y\. It is enforced again from the next landing\./],
    ] as const) {
      const row = rows.find((r) => r.id === id)!;
      for (const color of [false, true]) {
        const lines = renderRuleRowView(row, { width, color, now: Date.parse(NOW) });
        for (const l of lines) assert.ok(visible(l) <= width, `${id} too wide (${visible(l)}): ${JSON.stringify(l)}`);
        if (color) continue;
        const text = lines.join("\n").replace(/\n {2}[│└] {3}/g, " ").replace(/\n {2}[│└] /g, " ");
        const r = row.kind === "active" ? row.rule : row.retired.rule!;
        assert.ok(text.includes(r.say), `${id}: its sentence`);
        assert.match(text, new RegExp(`in ${r.repos[0] ?? "every repo"}`), `${id}: where it applies`);
        for (const m of r.matches) assert.ok(text.includes(m), `${id}: matches ${m}`);
        assert.match(text, does, `${id}: what x does`);
      }
    }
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
