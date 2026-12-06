/**
 * TDM-77: proposed rules in the pane's Rules section. A proposals file with
 * one entry draws its row, the heading count and the full view; `a` then `y`
 * saves it through takeProposal, `x` then `y` dismisses it; with no
 * proposals file the section draws as before. Every file is in a temp dir
 * (TANDEM_DECISIONS beside proposed-rules.json), never ~/.tandem, and the
 * terminal check is passed in as a function.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { initialUi, reduceKey, shownRuleRows, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderFrame } from "../src/pane/index.js";
import { headerBar, renderPane } from "../src/pane/render.js";
import { applyProposal, type ProposalIntent } from "../src/pane/proposed.js";
import { loadPaneRules, type PaneState } from "../src/pane/state.js";

const NOW = "2026-12-05T12:00:00Z";
const PASS = () => [];
const SAY = "Use the Factory SDK, not the Claude API.";

/** A rules file with one deny rule, and (unless `none`) a proposals file with one ask rule an agent proposed. */
function proposedEnv77(opts: { none?: boolean; example?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm77-")));
  const env = { TANDEM_DECISIONS: path.join(root, "decisions.json"), TANDEM_DATA_DIR: root };
  fs.writeFileSync(
    env.TANDEM_DECISIONS,
    JSON.stringify({
      rules: [
        {
          id: "deny-token",
          say: "Do not add the env var AWS_SESSION_TOKEN.",
          verdict: "deny",
          match: { env: ["AWS_SESSION_TOKEN"] },
          example: "AWS_SESSION_TOKEN=",
          provenance: { by: "owner", at: "2026-11-28" },
        },
      ],
    })
  );
  const proposals = path.join(root, "proposed-rules.json");
  if (!opts.none) {
    fs.writeFileSync(
      proposals,
      JSON.stringify({
        proposals: [
          {
            rule: {
              id: "factory-sdk",
              say: SAY,
              verdict: "ask",
              match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] },
              example: { file: "package.json", text: opts.example ?? '"@anthropic-ai/sdk": "^0.30.0",' },
            },
            proposedBy: "worker-7",
            proposedAt: "2026-12-05T10:00:00.000Z",
            reason: "The owner said: we use the Factory SDK here, never the Claude API directly.",
            replay: {
              repo: "/work/hackathon",
              scanned: 300,
              total: 412,
              caught: 17,
              newest: [
                { sha: "abc1234def", date: "2026-12-04", subject: "Add the agent", kind: "dep", found: "@anthropic-ai/sdk", file: "package.json" },
                { sha: "0011223344", date: "2026-12-01", subject: "Call the model from the worker", kind: "import", found: "@anthropic-ai/sdk", file: "src/agent.ts" },
              ],
            },
          },
        ],
      })
    );
  }
  return { env, rules: env.TANDEM_DECISIONS, proposals };
}

function stateOf77(env: Record<string, string>): PaneState {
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

const key = (k: string): PaneKey => ({ name: k, sequence: k });
function press(ui: PaneUi, ...keys: string[]) {
  let out: ReturnType<typeof reduceKey> = { ui };
  for (const k of keys) out = reduceKey(out.ui, key(k));
  return out;
}
/** The ui with Rules focused (four tabs from Waiting on you). */
const rulesUi = (state: PaneState) => press(withState(initialUi(), state), "tab", "tab", "tab", "tab").ui;
const rowIds = (ui: PaneUi) => shownRuleRows(ui).map((r) => `${r.kind} ${r.id}`);
const screen = (state: PaneState, width: number, extra: Record<string, unknown> = {}) =>
  renderPane(state, { width, section: "rules", selected: 0, color: false, now: NOW, ...extra });
/** The words no pane line may hold (the owner's copy rule). */
const BANNED = /\b(you|your|yours|what|where|why)\b/i;

test("one proposal: its row tops Rules, the heading and the header count it, and i shows it in full at 80 and 120 columns", () => {
  const { env } = proposedEnv77();
  const state = stateOf77(env);
  assert.equal(state.rules.proposed?.length, 1);
  const ui = rulesUi(state);
  assert.deepEqual(rowIds(ui), ["proposed factory-sdk", "active deny-token"], "the proposal is the first row");

  for (const width of [80, 120]) {
    const lines = screen(state, width);
    const text = lines.join("\n");
    assert.ok(lines.every((l) => [...l].length <= width), `every line fits ${width}`);
    assert.match(text, /Your rules {2}1 proposed · 1 deny/);
    assert.match(text, new RegExp(`› proposed {2}ask {4}"${SAY.replace(/[.()]/g, "\\$&")}" {2}by worker-7`));
    // The full view, `i` (ruleFull): sentence, verdict, scope, matches, example, reason, replay with the newest, the keys.
    const full = screen(state, width, { ruleFull: true }).join("\n").replace(/\n {2}[│└] {1,}/g, " ");
    for (const want of [
      /PROPOSED ASK {2}not in force: it would park a landing it matches until the owner answers/,
      /APPLIES in every repo/,
      /MATCHES adding @anthropic-ai\/sdk to a manifest or importing it/,
      /EXAMPLE package\.json \+ "@anthropic-ai\/sdk": "\^0\.30\.0",/,
      /PROPOSED by worker-7 on 2026-12-05 "The owner said: we use the Factory SDK here, never the Claude API directly\."/,
      /REPLAY 17 of the last 300 commits of hackathon would have been parked with a question\./,
      /abc1234 {2}2026-12-04 {2}Add the agent/,
      /0011223 {2}2026-12-01 {2}Call the model from the worker/,
      /and 15 older/,
      /TO SAVE a saves it, after a y\. x dismisses it, after a y\./,
    ]) {
      assert.match(full, want, `${want} at ${width}`);
    }
    // The proposal's own lines (the rest of the screen is other sections' text).
    const own = lines.slice(lines.findIndex((l) => l.startsWith("› proposed"))).filter((l) => !/^ {2}deny /.test(l)).join("\n");
    assert.ok(!BANNED.test(own), `no banned word at ${width}: ${own.match(BANNED)?.[0]}`);
  }

  // Without the focus: the row above the rules, and the line under it.
  const resting = renderPane(state, { width: 80, color: false, now: NOW }).join("\n");
  assert.match(resting, /proposed {2}ask {4}"Use the Factory SDK/);
  assert.match(resting, /1 proposed rule, not in force · tab here, then a saves one/);
  // The header counts it with what waits.
  assert.match(headerBar(state, { width: 80, color: false }), /1 waiting/);
  // A snapshot names the commands instead of the keys.
  const once = screen(state, 100, { ruleFull: true, keys: false }).join("\n").replace(/\n {2}[│└] {1,}/g, " ");
  assert.match(once, /tdmcli rules take factory-sdk saves it, tdmcli rules pass factory-sdk dismisses it/);
});

test("a then y yields the save intent; once saved the row is gone and the rule is listed", () => {
  const { env, rules, proposals } = proposedEnv77();
  let state = stateOf77(env);
  const ui = rulesUi(state);

  const asked = press(ui, "a");
  assert.equal(asked.ui.mode, "proposal");
  assert.equal(asked.intent, undefined, "a alone writes nothing");
  const footer = renderFrame(state, asked.ui, { width: 100, height: 30, color: false });
  assert.deepEqual(footer.slice(-2).map((l) => l.trimEnd()), [`Save "${SAY}" as an ask rule, in every repo.`, "y save · any key cancels"]);

  const yes = press(asked.ui, "y");
  assert.deepEqual(yes.intent, { type: "proposal", action: "take", id: "factory-sdk", say: SAY } satisfies ProposalIntent);
  assert.equal(yes.ui.mode, "browse");

  const { outcome, notice } = applyProposal(yes.intent as ProposalIntent, { check: PASS, env, now: new Date(NOW) });
  assert.equal(outcome.done, true, outcome.refused);
  assert.equal(notice, `Saved ask rule "${SAY}" to ${rules}. In force from the next landing; x on it retires it.`);
  assert.ok(!BANNED.test(notice));
  const saved = JSON.parse(fs.readFileSync(rules, "utf8")).rules.find((r: { id: string }) => r.id === "factory-sdk");
  assert.equal(saved.verdict, "ask");
  assert.equal(saved.provenance.at, "2026-12-05", "the owner and the day it was saved");
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals, []);

  state = stateOf77(env);
  const after = withState(yes.ui, state);
  assert.deepEqual(rowIds(after), ["active deny-token", "active factory-sdk"], "the row is gone, the rule is listed (deny first)");
  assert.equal(shownRuleRows(after)[after.selected]?.id, "factory-sdk", "the selection followed it");
  const text = screen(state, 80, { selected: after.selected }).join("\n");
  assert.doesNotMatch(text, /proposed/);
  assert.match(text, /› ask {4}"Use the Factory SDK, not the Claude API\."/);
});

test("x then y dismisses it and saves nothing; any other key after a or x writes nothing", () => {
  const { env, rules, proposals } = proposedEnv77();
  const before = fs.readFileSync(rules, "utf8");
  let state = stateOf77(env);
  const ui = rulesUi(state);

  for (const first of ["a", "x"]) {
    for (const other of ["n", "escape", "q"]) {
      const out = press(ui, first, other);
      assert.equal(out.intent, undefined, `${first} ${other}`);
      assert.equal(out.ui.mode, "browse", `${first} ${other}`);
    }
  }

  const asked = press(ui, "x");
  assert.equal(asked.ui.mode, "proposal");
  const footer = renderFrame(state, asked.ui, { width: 100, height: 30, color: false });
  assert.deepEqual(footer.slice(-2).map((l) => l.trimEnd()), [`Dismiss proposed rule "${SAY}". No rule is saved.`, "y dismiss · any key cancels"]);
  const yes = press(asked.ui, "y");
  assert.deepEqual(yes.intent, { type: "proposal", action: "pass", id: "factory-sdk", say: SAY });

  const { outcome, notice } = applyProposal(yes.intent as ProposalIntent, { check: PASS, env });
  assert.equal(outcome.done, true);
  assert.equal(notice, `Dismissed "${SAY}". No rule was saved; the agent may propose it again.`);
  assert.equal(fs.readFileSync(rules, "utf8"), before, "the rules file is byte-identical");
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals, []);
  state = stateOf77(env);
  assert.deepEqual(rowIds(withState(yes.ui, state)), ["active deny-token"]);

  // The terminal check failing: nothing is written, and the footer says why.
  const again = proposedEnv77();
  const refused = applyProposal({ type: "proposal", action: "take", id: "factory-sdk", say: SAY }, { check: () => ["stdin is not a terminal"], env: again.env });
  assert.equal(refused.outcome.done, false);
  assert.equal(refused.notice, "Not saved: writing a rule is off here: stdin is not a terminal.");
  // Off in this process: a and x do not even ask.
  const blocked = press(withState(initialUi({ answerBlocked: "stdin is not a terminal" }), stateOf77(again.env)), "tab", "tab", "tab", "tab").ui;
  assert.equal(press(blocked, "a").ui.mode, "browse");
  assert.equal(press(blocked, "x").ui.mode, "browse");
});

test("a proposal the check no longer passes says so on its row and a does nothing; x still dismisses it", () => {
  const { env } = proposedEnv77({ example: '"left-pad": "^1.0.0",' });
  const state = stateOf77(env);
  assert.equal(state.rules.proposed?.[0].stale, "its patterns no longer catch its example");
  const text = screen(state, 100).join("\n");
  assert.match(text, /› proposed {2}ask .*by worker-7 {2}cannot be saved/);
  assert.match(text.replace(/\n {2}[│└] {1,}/g, " "), /Cannot be saved: its patterns no longer catch its example\. x dismisses it, after a y\./);
  const ui = rulesUi(state);
  assert.equal(press(ui, "a").ui.mode, "browse");
  assert.equal(press(ui, "x").ui.mode, "proposal");
});

test("with no proposals file the section draws as before", () => {
  const { env } = proposedEnv77({ none: true });
  const state = stateOf77(env);
  assert.deepEqual(Object.keys(state.rules).sort(), ["active", "file", "retired", "rules"]);
  const ui = rulesUi(state);
  assert.deepEqual(rowIds(ui), ["active deny-token"]);
  const focused = screen(state, 80).join("\n");
  assert.match(focused, /▸ Your rules {2}1 deny\n› deny {3}"Do not add the env var AWS_SESSION_TOKEN\."/);
  assert.doesNotMatch(focused, /proposed/);
  assert.doesNotMatch(renderPane(state, { width: 80, color: false, now: NOW }).join("\n"), /proposed/);
  assert.doesNotMatch(headerBar(state, { width: 80, color: false }), /waiting/);

  // A proposals file that is not JSON is a problem the pane names, with no rows.
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR, "proposed-rules.json"), "{ not json");
  const bad = loadPaneRules(env, []);
  assert.match(bad.proposedError ?? "", /proposed-rules\.json: not valid JSON/);
  assert.equal(bad.proposed, undefined);
});
