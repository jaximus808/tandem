/**
 * TDM-77, TDM-158, TDM-159: proposed rules in the pane. A proposal waits on
 * the owner, so it is a row under Waiting (`rule proposed`, its verdict, its
 * sentence, the agent), counted in Waiting's heading and the header's `N
 * waiting`; the Rules section only counts them. `i` on the row shows it in
 * full, `a` saves it at once through takeProposal, `x` dismisses it at once,
 * with no y and no confirm line, and `u` puts either back: both files hold
 * their bytes from before the act. With no proposals file the pane draws as
 * before. Every file is in a temp dir (TANDEM_DECISIONS beside
 * proposed-rules.json), never ~/.tandem, and the terminal check is passed in
 * as a function.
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
import { applyProposal, applyProposalSwitch, undoProposal, type ProposalIntent } from "../src/pane/proposed.js";
import { loadPaneRules, type PaneState } from "../src/pane/state.js";
import { painter } from "../src/pane/theme.js";

const NOW = "2026-12-05T12:00:00Z";
const PASS = () => [];
const SAY = "Use the Factory SDK, not the Claude API.";
const SAY_PAD = "Do not add left-pad.";

const FACTORY = {
  rule: {
    id: "factory-sdk",
    say: SAY,
    verdict: "ask",
    match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] },
    example: { file: "package.json", text: '"@anthropic-ai/sdk": "^0.30.0",' },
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
};

const LEFT_PAD = {
  rule: {
    id: "no-left-pad",
    say: SAY_PAD,
    verdict: "deny",
    match: { deps: ["left-pad"] },
    example: { file: "package.json", text: '"left-pad": "^1.0.0",' },
  },
  proposedBy: "worker-9",
  proposedAt: "2026-12-05T11:00:00.000Z",
  reason: "The owner said: no left-pad.",
};

/**
 * A rules file with one deny rule, and (unless `none`) a proposals file with
 * the Factory SDK ask rule an agent proposed; `two` adds a deny rule another
 * agent proposed after it.
 */
function proposedEnv158(opts: { none?: boolean; two?: boolean; example?: string } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm158-")));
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
    const factory = opts.example ? { ...FACTORY, rule: { ...FACTORY.rule, example: { file: "package.json", text: opts.example } } } : FACTORY;
    fs.writeFileSync(proposals, JSON.stringify({ proposals: opts.two ? [factory, LEFT_PAD] : [factory] }));
  }
  return { env, rules: env.TANDEM_DECISIONS, proposals };
}

function stateOf158(env: Record<string, string>): PaneState {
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
/** The ui as the pane starts: Waiting focused, its first row selected. */
const waitingUi = (state: PaneState) => withState(initialUi(), state);
/** The ui with Rules focused (four tabs from Waiting). */
const rulesUi = (state: PaneState) => press(waitingUi(state), "tab", "tab", "tab", "tab").ui;
const waitingIds = (ui: PaneUi) => ui.approvals.map((r) => (r.kind === "count" ? "count" : `${r.kind} ${r.id}`));
const ruleIds = (ui: PaneUi) => shownRuleRows(ui).map((r) => `${r.kind} ${r.id}`);
const screen = (state: PaneState, width: number, extra: Record<string, unknown> = {}) =>
  renderPane(state, { width, section: "waiting", selected: 0, color: false, now: NOW, ...extra });
/** A full view's lines joined, its border and indent dropped. */
const flat = (lines: string[]) => lines.join("\n").replace(/\n {2}[│└] {1,}/g, " ");
/** The words no pane line may hold (the owner's copy rule; how and who held by hand). */
const BANNED = /\b(you|your|yours|what|where|why|how|who)\b/i;

test("two proposals and no question: two rule proposed rows under Waiting, 2 waiting on the top line, no proposal rows in Rules", () => {
  const { env } = proposedEnv158({ two: true });
  const state = stateOf158(env);
  assert.equal(state.rules.proposed?.length, 2);
  const ui = waitingUi(state);
  assert.equal(ui.section, "waiting");
  assert.deepEqual(waitingIds(ui), ["rule factory-sdk", "rule no-left-pad"], "the proposals are Waiting's rows, in the file's order");

  // The live screen, framed: the top line counts them, Waiting holds both rows.
  const frame = renderFrame(state, ui, { width: 100, height: 40, color: false, frames: true });
  assert.match(frame[0], /2 waiting/);
  const rows = frame.filter((l) => /rule proposed {2}(ask|deny)/.test(l));
  assert.equal(rows.length, 2, frame.join("\n"));
  assert.match(rows[0], /› rule proposed {2}ask {4}"Use the Factory SDK, not the Claude API\." +by worker-7/);
  assert.match(rows[1], /rule proposed {2}deny {3}"Do not add left-pad\." +by worker-9/);
  assert.match(frame.join("\n"), /Waiting {2}2 rules proposed/);
  // The footer names the keys on a proposal.
  assert.match(frame[frame.length - 1], /a save · x dismiss · u put back · i in full/);

  // Unframed: the heading, the rows, and the keys line under them.
  const flatScreen = screen(state, 100);
  const text = flatScreen.join("\n");
  assert.match(text, /  Waiting {2}2 rules proposed\n› rule proposed {2}ask {4}"Use the Factory SDK/);
  assert.match(text, /\n {2}a saves it · x dismisses it · u puts either back · i shows it in full/);
  assert.doesNotMatch(text, /after a y/);
  for (const l of flatScreen.filter((l) => /rule proposed|saves it|proposed rules/.test(l))) assert.ok(!BANNED.test(l), `banned word in: ${l}`);

  // Rules focused: the count and one line, and no proposal is a row there.
  const rules = rulesUi(state);
  assert.deepEqual(ruleIds(rules), ["active deny-token"]);
  const rulesText = renderPane(state, { width: 100, section: "rules", selected: 0, color: false, now: NOW }).join("\n");
  assert.match(rulesText, /  Rules {2}2 proposed · 1 deny\n {2}2 proposed rules, not in force: under Waiting\n› deny /);
  assert.doesNotMatch(rulesText, /rule proposed {2}/);
  // Without the focus, the same line under the heading, and still no row.
  const resting = screen(state, 100).join("\n");
  assert.match(resting, /  Rules {2}2 proposed · 1 deny\n {2}2 proposed rules, not in force: under Waiting/);
  assert.equal(resting.match(/rule proposed {2}/g)?.length, 2, "the two rows are Waiting's only");
});

test("one proposal: Waiting counts it, i shows it in full in Waiting's place at 80 and 120 columns", () => {
  const { env } = proposedEnv158();
  const state = stateOf158(env);
  assert.match(headerBar(state, { width: 80, color: false }), /1 waiting/);
  assert.match(screen(state, 80).join("\n"), /  Waiting {2}1 rule proposed\n› rule proposed {2}ask {4}"Use the Factory SDK/);

  for (const width of [80, 120]) {
    const lines = screen(state, width, { ruleFull: true });
    assert.ok(lines.every((l) => [...l].length <= width), `every line fits ${width}`);
    const full = flat(lines);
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
      /owner answers a saves it as an ask rule f makes it a deny rule x dismisses it u puts the last act back\n {2}│ APPLIES/,
      / In a terminal: tdmcli rules take factory-sdk\n/,
    ]) {
      assert.match(full, want, `${want} at ${width}`);
    }
    // The other sections are their heading lines under it.
    assert.match(lines.join("\n"), /\n {2}Rules {2}1 proposed · 1 deny$/);
  }
  // A snapshot names the commands instead of the keys.
  assert.match(flat(screen(state, 100, { ruleFull: true, keys: false })), /tdmcli rules take factory-sdk saves it, tdmcli rules pass factory-sdk dismisses it/);
});

/** Both files' bytes, as they are now: undefined for a file that is not there. */
function bytes159(files: { rules: string; proposals: string }) {
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
  return { rules: read(files.rules), proposals: read(files.proposals) };
}

test("i then a on a selected Waiting row saves it at once, with no confirm line; its row leaves Waiting, and u puts both files back byte for byte", () => {
  const files = proposedEnv158({ two: true });
  const { env, rules, proposals } = files;
  const before = bytes159(files);
  let state = stateOf158(env);
  const ui = waitingUi(state);

  const opened = press(ui, "i");
  assert.equal(opened.ui.expanded, true);
  assert.equal(opened.intent, undefined);
  const view = renderFrame(state, opened.ui, { width: 100, height: 60, color: false }).join("\n");
  assert.match(view, /PROPOSED ASK {2}not in force/, "i opens the full view");
  assert.doesNotMatch(view, /PROPOSED DENY/, "of the selected one only");

  // One key: the intent at once, still browsing, the view closed with the row.
  const saved = press(opened.ui, "a");
  assert.deepEqual(saved.intent, { type: "proposal", action: "take", id: "factory-sdk", say: SAY } satisfies ProposalIntent);
  assert.equal(saved.ui.mode, "browse");
  assert.equal(saved.ui.expanded, false);
  const frame = renderFrame(state, saved.ui, { width: 100, height: 30, color: false });
  assert.doesNotMatch(frame.join("\n"), /any key cancels|y save|Save "/, "no confirm line is drawn");

  const { outcome, notice } = applyProposal(saved.intent as ProposalIntent, { check: PASS, env, now: new Date(NOW) });
  assert.equal(outcome.done, true, outcome.refused);
  assert.equal(notice, "Saved as an ask rule in every repo. u puts it back.");
  assert.ok(!BANNED.test(notice));
  const written = JSON.parse(fs.readFileSync(rules, "utf8")).rules.find((r: { id: string }) => r.id === "factory-sdk");
  assert.equal(written.verdict, "ask");
  assert.equal(written.provenance.at, "2026-12-05", "the owner and the day it was saved");
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals.map((p: { rule: { id: string } }) => p.rule.id), ["no-left-pad"]);
  // The footer after the act: the act, and u.
  const said = renderFrame(state, saved.ui, { width: 100, height: 30, color: false, notice }).join("\n");
  assert.match(said, /Saved as an ask rule in every repo\. u puts it back\./);

  state = stateOf158(env);
  const after = withState(saved.ui, state);
  assert.deepEqual(waitingIds(after), ["rule no-left-pad"], "its row left Waiting");
  assert.deepEqual(ruleIds(press(after, "tab", "tab", "tab", "tab").ui), ["active deny-token", "active factory-sdk"], "Rules lists it (deny first)");
  assert.match(headerBar(state, { width: 80, color: false }), /1 waiting/);

  // u: the undo intent, then the put-back. Both files are their bytes from before the save.
  const undo = press(after, "u");
  assert.deepEqual(undo.intent, { type: "undo" });
  const put = undoProposal(outcome.undo!, { check: PASS, env });
  assert.equal(put.outcome.done, true, put.outcome.refused);
  assert.equal(put.notice, "Put back: the rule left the rules file, and its proposal waits under Waiting again.");
  assert.ok(!BANNED.test(put.notice));
  assert.deepEqual(bytes159(files), before, "the rules file and the proposals file are byte-identical to before the save");
  assert.doesNotMatch(fs.readFileSync(rules, "utf8"), /retired/, "no entry under Retired");
  state = stateOf158(env);
  assert.deepEqual(waitingIds(withState(undo.ui, state)), ["rule factory-sdk", "rule no-left-pad"], "back under Waiting, in its place");
  assert.match(headerBar(state, { width: 80, color: false }), /2 waiting/);
});

test("x dismisses it at once and saves nothing; u puts the proposals file back byte for byte; off in this process, a and x do nothing", () => {
  const files = proposedEnv158({ two: true });
  const { env, rules, proposals } = files;
  const before = bytes159(files);
  let state = stateOf158(env);
  const ui = waitingUi(state);

  const dismissed = press(ui, "x");
  assert.deepEqual(dismissed.intent, { type: "proposal", action: "pass", id: "factory-sdk", say: SAY });
  assert.equal(dismissed.ui.mode, "browse");
  assert.doesNotMatch(renderFrame(state, dismissed.ui, { width: 100, height: 30, color: false }).join("\n"), /any key cancels|y dismiss|Dismiss proposed/, "no confirm line is drawn");

  const { outcome, notice } = applyProposal(dismissed.intent as ProposalIntent, { check: PASS, env });
  assert.equal(outcome.done, true);
  assert.equal(notice, "Dismissed the proposed ask rule. No rule was saved. u puts it back.");
  assert.ok(!BANNED.test(notice));
  assert.equal(fs.readFileSync(rules, "utf8"), before.rules, "the rules file is byte-identical");
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals.map((p: { rule: { id: string } }) => p.rule.id), ["no-left-pad"]);
  state = stateOf158(env);
  assert.deepEqual(waitingIds(withState(dismissed.ui, state)), ["rule no-left-pad"]);

  // The terminal check failing at u: nothing is written.
  const blockedPut = undoProposal(outcome.undo!, { check: () => ["stdin is not a terminal"], env });
  assert.equal(blockedPut.outcome.done, false);
  assert.equal(blockedPut.notice, "Not put back: writing is off here: stdin is not a terminal.");
  assert.notDeepEqual(bytes159(files), before);

  const put = undoProposal(outcome.undo!, { check: PASS, env });
  assert.equal(put.outcome.done, true, put.outcome.refused);
  assert.equal(put.notice, "Put back: the proposal waits under Waiting again.");
  assert.deepEqual(bytes159(files), before, "both files are byte-identical to before the dismiss");
  assert.deepEqual(waitingIds(withState(dismissed.ui, stateOf158(env))), ["rule factory-sdk", "rule no-left-pad"]);
  // A second put-back of the same act finds it waiting already, and writes nothing.
  const twice = undoProposal(outcome.undo!, { check: PASS, env });
  assert.equal(twice.notice, 'Not put back: a proposed rule "factory-sdk" waits again already.');
  assert.deepEqual(bytes159(files), before);

  // The terminal check failing: nothing is written, and the footer says why.
  const again = proposedEnv158();
  const refused = applyProposal({ type: "proposal", action: "take", id: "factory-sdk", say: SAY }, { check: () => ["stdin is not a terminal"], env: again.env });
  assert.equal(refused.outcome.done, false);
  assert.equal(refused.outcome.undo, undefined, "nothing to put back");
  assert.equal(refused.notice, "Not saved: writing a rule is off here: stdin is not a terminal.");
  // Off in this process: a and x send nothing, and the row says why.
  const blockedState = stateOf158(again.env);
  const blocked = withState(initialUi({ answerBlocked: "stdin is not a terminal" }), blockedState);
  for (const k of ["a", "x", "u"]) assert.equal(press(blocked, k).intent, undefined, k);
  assert.match(screen(blockedState, 100, { answerBlocked: "stdin is not a terminal" }).join("\n"), /Saving a rule here is off: stdin is not a terminal\./);
});

test("u after a save with no rules file before removes the file; a rule written since stays, and the saved one leaves with nothing under Retired", () => {
  // No rules file before the save: u leaves none.
  const bare = proposedEnv158();
  fs.rmSync(bare.rules);
  const before = bytes159(bare);
  const saved = applyProposal({ type: "proposal", action: "take", id: "factory-sdk", say: SAY }, { check: PASS, env: bare.env, now: new Date(NOW) });
  assert.equal(saved.outcome.done, true, saved.outcome.refused);
  assert.ok(fs.existsSync(bare.rules));
  assert.equal(undoProposal(saved.outcome.undo!, { check: PASS, env: bare.env }).outcome.done, true);
  assert.deepEqual(bytes159(bare), before, "no rules file, the proposals file as it was");

  // A rule saved after it (the other proposal): u takes out only the one it saved.
  const two = proposedEnv158({ two: true });
  const first = applyProposal({ type: "proposal", action: "take", id: "factory-sdk", say: SAY }, { check: PASS, env: two.env, now: new Date(NOW) });
  const second = applyProposal({ type: "proposal", action: "take", id: "no-left-pad", say: SAY_PAD }, { check: PASS, env: two.env, now: new Date(NOW) });
  assert.equal(second.notice, "Saved as a deny rule in every repo. u puts it back.");
  const put = undoProposal(first.outcome.undo!, { check: PASS, env: two.env });
  assert.equal(put.outcome.done, true, put.outcome.refused);
  const doc = JSON.parse(fs.readFileSync(two.rules, "utf8"));
  assert.deepEqual(doc.rules.map((r: { id: string }) => r.id), ["deny-token", "no-left-pad"]);
  assert.equal(doc.retired, undefined, "nothing under Retired");
  assert.deepEqual(readIds159(two.proposals), ["factory-sdk"]);

  // A saved rule retired since cannot be put back: nothing is written.
  const three = proposedEnv158();
  const kept = applyProposal({ type: "proposal", action: "take", id: "factory-sdk", say: SAY }, { check: PASS, env: three.env, now: new Date(NOW) });
  const doc3 = JSON.parse(fs.readFileSync(three.rules, "utf8"));
  doc3.retired = [doc3.rules.pop()];
  fs.writeFileSync(three.rules, JSON.stringify(doc3));
  const now3 = bytes159(three);
  const refused = undoProposal(kept.outcome.undo!, { check: PASS, env: three.env });
  assert.equal(refused.notice, 'Not put back: the rule "factory-sdk" is no longer in force.');
  assert.deepEqual(bytes159(three), now3);
});

function readIds159(file: string): string[] {
  return JSON.parse(fs.readFileSync(file, "utf8")).proposals.map((p: { rule: { id: string } }) => p.rule.id);
}

test("a proposal the check no longer passes says so on its row and a does nothing; x still dismisses it at once", () => {
  const { env } = proposedEnv158({ example: '"left-pad": "^1.0.0",' });
  const state = stateOf158(env);
  assert.equal(state.rules.proposed?.[0].stale, "its patterns no longer catch its example");
  const text = screen(state, 100).join("\n");
  assert.match(text, /› rule proposed {2}ask .*by worker-7 {2}cannot be saved/);
  assert.match(text, /\n {2}x dismisses it · u puts either back · i shows it in full/);
  assert.match(flat(screen(state, 100, { ruleFull: true })), /not in force: .* Cannot be saved: its patterns no longer catch its example\. x dismisses it\n {2}│ APPLIES/);
  const ui = waitingUi(state);
  assert.equal(press(ui, "a").intent, undefined);
  assert.equal(press(ui, "a").ui.mode, "browse");
  assert.deepEqual(press(ui, "x").intent, { type: "proposal", action: "pass", id: "factory-sdk", say: SAY });
});

/** The live screen's footer, unframed. */
const frameFooter161 = (state: PaneState, ui: PaneUi) => renderFrame(state, ui, { width: 100, height: 40, color: false }).at(-1) ?? "";

test("TDM-161: f switches a proposed ask rule to deny and back in the proposals file, the row and the view with it; a after the switch saves a deny rule", () => {
  const files = proposedEnv158({ two: true });
  const { env, rules, proposals } = files;
  let state = stateOf158(env);
  const ui = waitingUi(state);

  // The keys line, the footer and the full view name the key and the verdict it makes.
  assert.match(screen(state, 100).join("\n"), /\n {2}a saves it · x dismisses it · u puts either back · i shows it in full · f makes it deny/);
  const frame = renderFrame(state, ui, { width: 100, height: 40, color: false, frames: true });
  assert.match(frame[frame.length - 1], /a save · x dismiss · u put back · i in full · f deny/);
  assert.match(flat(screen(state, 100, { ruleFull: true })), /a saves it as an ask rule f makes it a deny rule x dismisses it/);

  // In the full view, one key: the intent at once, still browsing, the view still open.
  const opened = press(ui, "i");
  const switched = press(opened.ui, "f");
  assert.deepEqual(switched.intent, { type: "verdict", of: "proposal", id: "factory-sdk" });
  assert.equal(switched.ui.mode, "browse");
  assert.equal(switched.ui.expanded, true, "the full view stays open");

  const done = applyProposalSwitch("factory-sdk", { check: PASS, env });
  assert.equal(done.outcome.done, true, done.outcome.refused);
  assert.equal(done.notice, "Now a proposed deny rule, not in force: a saves it as a deny rule. f switches it back.");
  assert.ok(!BANNED.test(done.notice));
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals, [{ ...FACTORY, rule: { ...FACTORY.rule, verdict: "deny" } }, LEFT_PAD], "only its verdict changed, in its place");
  assert.equal(JSON.parse(fs.readFileSync(rules, "utf8")).rules.length, 1, "no rule is saved by the switch");

  // Read back as after a restart: the row and the view say deny, the replay worded for it.
  state = stateOf158(env);
  const after = withState(switched.ui, state);
  assert.deepEqual(waitingIds(after), ["rule factory-sdk", "rule no-left-pad"], "its row stays, in its place");
  assert.match(screen(state, 100).join("\n"), /› rule proposed {2}deny {3}"Use the Factory SDK/);
  const view = flat(screen(state, 100, { ruleFull: true }));
  assert.match(view, /PROPOSED DENY {2}not in force: it would refuse a landing it matches/);
  assert.match(view, /REPLAY 17 of the last 300 commits of hackathon would have been refused\./);
  assert.match(view, /a saves it as a deny rule f makes it an ask rule x dismisses it/);
  assert.match(frameFooter161(state, after), /i in full · f ask/);

  // f again: back to ask, the entry as the agent proposed it.
  assert.deepEqual(press(after, "f").intent, { type: "verdict", of: "proposal", id: "factory-sdk" });
  const back = applyProposalSwitch("factory-sdk", { check: PASS, env });
  assert.equal(back.notice, "Now a proposed ask rule, not in force: a saves it as an ask rule. f switches it back.");
  assert.deepEqual(JSON.parse(fs.readFileSync(proposals, "utf8")).proposals, [FACTORY, LEFT_PAD]);
  assert.match(flat(screen(stateOf158(env), 100, { ruleFull: true })), /REPLAY 17 of the last 300 commits of hackathon would have been parked with a question\./);

  // Deny once more, then a: the rule saved is a deny rule.
  assert.equal(applyProposalSwitch("factory-sdk", { check: PASS, env }).outcome.to, "deny");
  const saved = press(withState(after, stateOf158(env)), "a");
  assert.deepEqual(saved.intent, { type: "proposal", action: "take", id: "factory-sdk", say: SAY } satisfies ProposalIntent);
  const { outcome, notice } = applyProposal(saved.intent as ProposalIntent, { check: PASS, env, now: new Date(NOW) });
  assert.equal(outcome.done, true, outcome.refused);
  assert.equal(notice, "Saved as a deny rule in every repo. u puts it back.");
  assert.equal(JSON.parse(fs.readFileSync(rules, "utf8")).rules.find((r: { id: string }) => r.id === "factory-sdk").verdict, "deny");

  // The terminal check failing: nothing is written; off in this process, f sends nothing.
  const again = proposedEnv158();
  const was = bytes159(again);
  const refused = applyProposalSwitch("factory-sdk", { check: () => ["stdin is not a terminal"], env: again.env });
  assert.equal(refused.outcome.done, false);
  assert.equal(refused.notice, "Not switched: writing is off here: stdin is not a terminal.");
  assert.deepEqual(bytes159(again), was);
  assert.equal(press(withState(initialUi({ answerBlocked: "stdin is not a terminal" }), stateOf158(again.env)), "f").intent, undefined);
});

/** A proposal's full view in a screen, its border and indent dropped: "" for a blank line. */
const viewLines162 = (lines: string[]) => lines.filter((l) => /^ {2}[┌│└]/.test(l)).map((l) => l.slice(4));
/** The view's lines from the one after the verdict line (and its wrap) on. */
function underVerdict162(view: string[]): string[] {
  const at = view.findIndex((l) => /^PROPOSED (ASK|DENY) {2}not in force/.test(l));
  assert.ok(at >= 1, view.join("\n"));
  let next = at + 1;
  while (/^ {14,}\S/.test(view[next] ?? "")) next++;
  return view.slice(next);
}

test("TDM-162: a proposal's full view names its keys under the verdict line and above APPLIES, has no TO SAVE block, and ends on the terminal command, dim", () => {
  const { env } = proposedEnv158({ two: true });
  const state = stateOf158(env);
  for (const width of [80, 120]) {
    const view = viewLines162(screen(state, width, { ruleFull: true }));
    assert.equal(view[0], '"Use the Factory SDK, not the Claude API."');
    assert.match(view[1], /^PROPOSED ASK {2}not in force: it would park a landing/);
    assert.deepEqual(
      underVerdict162(view).slice(0, 6),
      ["  a saves it as an ask rule", "  f makes it a deny rule", "  x dismisses it", "  u puts the last act back", "", "APPLIES"],
      `the keys, directly under the verdict line and above APPLIES, at ${width}`
    );
    assert.ok(!view.some((l) => /TO SAVE/.test(l)), "no TO SAVE block");
    assert.deepEqual(view.slice(-2), ["", "In a terminal: tdmcli rules take factory-sdk"], "the command is one line, last");
    assert.equal(view.filter((l) => /tdmcli/.test(l)).length, 1);
    for (const l of view) assert.ok(!BANNED.test(l), `banned word in: ${l}`);
  }
  // In colour, the keys are bold and the command is dim.
  const coloured = screen(state, 100, { ruleFull: true, color: true });
  const paint = painter(true);
  assert.ok(coloured.some((l) => l.includes(`${paint("bold", "f")} makes it a deny rule`)));
  assert.ok(coloured.some((l) => l.includes(paint("dim", "In a terminal: tdmcli rules take factory-sdk"))));

  // A proposed deny rule: f names ask, and a saves it as the deny rule shown.
  const deny = viewLines162(screen(state, 100, { ruleFull: true, selected: 1 }));
  assert.match(deny[1], /^PROPOSED DENY/);
  assert.deepEqual(underVerdict162(deny).slice(0, 4), ["  a saves it as a deny rule", "  f makes it an ask rule", "  x dismisses it", "  u puts the last act back"]);
  assert.equal(deny.at(-1), "In a terminal: tdmcli rules take no-left-pad");

  // The hint line lists the same keys.
  assert.match(frameFooter161(state, waitingUi(state)), /a save · x dismiss · u put back · i in full · f deny/);

  // Off in this process: the reason in the keys' place, naming every key it stops.
  const blocked = viewLines162(screen(state, 100, { ruleFull: true, answerBlocked: "stdin is not a terminal" }));
  assert.deepEqual(underVerdict162(blocked).slice(0, 3), ["  a, f, x and u are off here: stdin is not a terminal.", "", "APPLIES"]);

  // A snapshot has no keys: the verdict line, then APPLIES; the command names both acts.
  const snap = viewLines162(screen(state, 100, { ruleFull: true, keys: false }));
  assert.deepEqual(underVerdict162(snap).slice(0, 2), ["", "APPLIES"]);
  assert.match(snap.slice(-2).join(" "), /^In a terminal: tdmcli rules take factory-sdk saves it, tdmcli rules pass factory-sdk dismisses it\.$/);
});

test("TDM-162: a stale proposal's view names only x and the reason a cannot save it; its hint lists x alone", () => {
  const { env } = proposedEnv158({ example: '"left-pad": "^1.0.0",' });
  const state = stateOf158(env);
  for (const width of [80, 120]) {
    const view = viewLines162(screen(state, width, { ruleFull: true }));
    assert.deepEqual(underVerdict162(view).slice(0, 4), ["  Cannot be saved: its patterns no longer catch its example.", "  x dismisses it", "", "APPLIES"], `at ${width}`);
    assert.ok(!view.some((l) => /^ {2}[afu] /.test(l) || /TO SAVE/.test(l)), view.join("\n"));
    assert.equal(view.at(-1), "In a terminal: tdmcli rules pass factory-sdk");
  }
  assert.equal(frameFooter161(state, waitingUi(state)), "↑↓ move · x dismiss · i in full · tab section · q quit");
  const blocked = viewLines162(screen(state, 100, { ruleFull: true, answerBlocked: "stdin is not a terminal" }));
  assert.deepEqual(underVerdict162(blocked).slice(0, 3), ["  Cannot be saved: its patterns no longer catch its example.", "  x is off here: stdin is not a terminal.", ""]);
});

test("with no proposals file Waiting and Rules draw as before", () => {
  const { env } = proposedEnv158({ none: true });
  const state = stateOf158(env);
  assert.deepEqual(Object.keys(state.rules).sort(), ["active", "file", "retired", "rules"]);
  assert.deepEqual(waitingIds(waitingUi(state)), []);
  const ui = rulesUi(state);
  assert.deepEqual(ruleIds(ui), ["active deny-token"]);
  const focused = renderPane(state, { width: 80, section: "rules", selected: 0, color: false, now: NOW }).join("\n");
  assert.match(focused, /  Rules {2}1 deny\n› deny {3}"Do not add the env var AWS_SESSION_TOKEN\."/);
  assert.doesNotMatch(focused, /proposed/);
  assert.doesNotMatch(renderPane(state, { width: 80, color: false, now: NOW }).join("\n"), /proposed/);
  assert.doesNotMatch(headerBar(state, { width: 80, color: false }), /waiting/);

  // A proposals file that is not JSON is a problem the pane names, with no rows.
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR, "proposed-rules.json"), "{ not json");
  const bad = loadPaneRules(env, []);
  assert.match(bad.proposedError ?? "", /proposed-rules\.json: not valid JSON/);
  assert.equal(bad.proposed, undefined);
});
