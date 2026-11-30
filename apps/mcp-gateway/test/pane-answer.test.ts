/**
 * `tandem-mcp pane`: answering a decision question. The reducer turns a, d and
 * u into a pending answer that only `y` sends; applyAnswer writes it through
 * answerQuestion when the terminal check passes, and writes nothing when it
 * fails. TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read, and
 * the pane state is read with no canvas code, so no server is called.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadRules } from "../src/decisions.js";
import { applyAnswer, previewAnswer } from "../src/pane/answer.js";
import { paneGateway } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { loadPaneState } from "../src/pane/state.js";
import { readQuestions, writeQuestions } from "../src/vcs.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

/** A temp TANDEM_DECISIONS with one open question about a new stripe dependency. */
function paneAnswerEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-answer-")));
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  writeQuestions(
    {
      questions: [
        {
          id: "q-paneans1",
          key: "k-1",
          status: "open",
          question: `TDM-3 "Add billing": new dependency stripe (package.json). Allow it?`,
          repo: path.join(root, "shop"),
          branch: "tandem/shop",
          ticket: { taskId: "task-3", ticketId: "TDM-3", title: "Add billing" },
          about: { source: "detector", kind: "dependency", name: "stripe", file: "package.json" },
          askedAt: "2026-11-29T11:00:00Z",
        },
      ],
    },
    env
  );
  const load = () => loadPaneState({ gateway: paneGateway({}, root, "UNUSED"), env, cwd: root });
  return { root, env, load };
}

const oneQuestion = () => ({ ...initialUi(), rows: { waiting: 1, working: 0, recent: 0 }, questionIds: ["q-paneans1"] });

test("a then y is an allow intent for the selected question; a then any other key is nothing", () => {
  const ui = oneQuestion();
  const asked = press(ui, "a");
  assert.equal(asked.ui.mode, "confirm");
  assert.equal(asked.intent, undefined, "nothing is written before y");

  const yes = press(ui, "a", "y");
  assert.deepEqual(yes.intent, { type: "answer", ids: ["q-paneans1"], answer: { verdict: "allow" } });
  assert.equal(yes.ui.mode, "browse");

  const no = press(ui, "a", "n");
  assert.equal(no.intent, undefined);
  assert.equal(no.ui.mode, "browse");
  assert.equal(no.ui.pending, undefined);
  assert.equal(press(ui, "a", "escape", "y").intent, undefined, "y after a cancel saves nothing");

  assert.deepEqual(press(ui, "d", "y").intent, { type: "answer", ids: ["q-paneans1"], answer: { verdict: "deny" } });
  assert.equal(press({ ...ui, section: "working" }, "a").ui.mode, "browse", "only on a question");
});

test("u opens a prompt: typed text, backspace, enter, then y answers `use <text>`; esc cancels; a blocked pane ignores the keys", () => {
  const ui = oneQuestion();
  const typing = press(ui, "u", ..."Factory SDKx", "backspace");
  assert.equal(typing.ui.mode, "prompt");
  assert.equal(typing.ui.prompt?.text, "Factory SDK", "r and y are typed, not bound, while the prompt is open");
  assert.equal(press(ui, "u", "return").ui.mode, "prompt", "an empty reply submits nothing");

  const sent = press(typing.ui, "return", "y");
  assert.deepEqual(sent.intent, { type: "answer", ids: ["q-paneans1"], answer: { verdict: "deny", use: "Factory SDK" } });
  assert.equal(press(typing.ui, "escape").ui.mode, "browse");

  const blocked = { ...ui, answerBlocked: "it is running inside a Claude Code session" };
  for (const k of ["a", "d", "u"]) assert.equal(press(blocked, k).ui, blocked, `${k} does nothing when answering is off`);
});

test("applying the intent writes one rule and the question leaves the reloaded pane", async () => {
  const { env, load } = paneAnswerEnv();
  const ui = withState(initialUi(), await load());
  const { intent } = press(ui, "a", "y");
  assert.ok(intent?.type === "answer");

  const [preview] = previewAnswer(intent.ids, intent.answer, env);
  const out = applyAnswer(intent.ids, intent.answer, { check: () => [], env, by: "owner" });
  assert.deepEqual(out.refused, []);
  assert.deepEqual(out.failed, []);
  assert.deepEqual(out.closed, ["q-paneans1"]);

  const { rules } = loadRules(env);
  assert.deepEqual(rules.map((r) => r.id), out.ruleIds);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].verdict, "allow");
  assert.equal(preview.rule?.id, rules[0].id, "the rule shown before y is the rule written");
  assert.deepEqual((await load()).waitingOnYou.questions, []);
});

test("with the terminal check failing, no rule is written and the question stays open", async () => {
  const { env, load } = paneAnswerEnv();
  const ui = withState(initialUi(), await load());
  const { intent } = press(ui, "d", "y");
  assert.ok(intent?.type === "answer");

  const out = applyAnswer(intent.ids, intent.answer, { check: () => ["stdin is not a terminal"], env });
  assert.deepEqual(out.refused, ["stdin is not a terminal"]);
  assert.deepEqual(out.ruleIds, []);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "no rules file");
  assert.equal(readQuestions(env).questions[0].status, "open");
  assert.equal((await load()).waitingOnYou.questions.length, 1);
});
