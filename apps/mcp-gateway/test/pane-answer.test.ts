/**
 * `tandem-mcp pane`: answering from a question card. `y` and `n` answer every
 * line on the card (a number key first: one line), applyAnswer writes through
 * answerQuestion when the terminal check passes, `u` retires those rules
 * through dropRule, and nothing is written or retired when the check fails.
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read, and the
 * pane state is read with no canvas code, so no server is called.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadRules } from "../src/decisions.js";
import { applyAnswer, describeOutcome, describeUndo, undoAnswer } from "../src/pane/answer.js";
import { paneGateway } from "../src/pane/index.js";
import { initialUi, openPrompt, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane } from "../src/pane/render.js";
import { loadPaneState } from "../src/pane/state.js";
import { readQuestions, writeQuestions, type DecisionQuestion } from "../src/vcs.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

const ok = () => [];
const refuse = () => ["stdin is not a terminal"];

/**
 * A temp TANDEM_DECISIONS with three open questions about new secrets: two from
 * "File attachments" in notes-23 (one card), one from "Pro plan checkout" in
 * notes-21 (a second card).
 */
function paneCardsEnv() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-cards-")));
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  const secret = (id: string, repo: string, ticketId: string, title: string, name: string, file: string, line: number): DecisionQuestion => ({
    id,
    key: `k-${id}`,
    status: "open",
    question: `${ticketId} "${title}": new secret-shaped env var ${name} in ${file} (${file}:${line}). Allow it?`,
    reason: "Wired it up. More detail here",
    repo: path.join(root, repo),
    branch: `tandem/${repo}`,
    ticket: { taskId: `task-${ticketId}`, ticketId, title },
    about: { source: "detector", kind: "env", name, file, line, text: `${name}=` },
    askedAt: "2026-11-29T11:00:00Z",
  });
  writeQuestions(
    {
      questions: [
        secret("q-cards001", "notes-23", "TDM-8", "File attachments", "AWS_SECRET_ACCESS_KEY", ".env.example", 11),
        secret("q-cards002", "notes-23", "TDM-8", "File attachments", "AWS_SESSION_TOKEN", "src/storage.js", 107),
        secret("q-cards003", "notes-21", "TDM-5", "Pro plan checkout", "STRIPE_SECRET_KEY", ".env.example", 4),
      ],
    },
    env
  );
  const load = () => loadPaneState({ gateway: paneGateway({}, root, "UNUSED"), env, cwd: root });
  return { env, load };
}

test("y on a two-line card writes two allow rules through answerQuestion, and the reloaded pane shows the next card", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  assert.equal(ui.cards.length, 2);

  const { ui: after, intent } = press(ui, "y");
  assert.deepEqual(intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "allow" } });
  assert.ok(intent?.type === "answer");

  const out = applyAnswer(intent.ids, intent.answer, { check: ok, env, by: "owner" });
  assert.deepEqual(out.failed, []);
  const { rules } = loadRules(env);
  assert.deepEqual(rules.map((r) => r.id), out.ruleIds);
  assert.deepEqual(rules.map((r) => r.verdict), ["allow", "allow"]);
  assert.equal(describeOutcome(out), "Allowed AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN in notes-23. u undoes it.");

  const state = await load();
  const next = withState(after, state);
  const screen = renderPane(state, { width: 100, card: next.card, color: false }).join("\n");
  assert.match(screen, /1 of 1 +TDM-5 +notes-21/);
  assert.match(screen, /STRIPE_SECRET_KEY/);
  assert.ok(!screen.includes("AWS_"), "the answered card is gone");
});

test("n writes deny rules; a number key first answers that one line alone", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());

  const one = press(ui, "2", "n");
  assert.deepEqual(one.intent, { type: "answer", ids: ["q-cards002"], answer: { verdict: "deny" } });
  assert.ok(one.intent?.type === "answer");
  const out = applyAnswer(one.intent.ids, one.intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => [r.verdict, r.match.env]), [["deny", ["AWS_SESSION_TOKEN"]]]);
  assert.equal(describeOutcome(out), "Denied AWS_SESSION_TOKEN in notes-23. u undoes it.");

  const left = withState(one.ui, await load());
  assert.deepEqual(left.cards[left.card].ids, ["q-cards001"], "the card stays, with the other line");

  const rest = press(left, "n");
  assert.ok(rest.intent?.type === "answer");
  applyAnswer(rest.intent.ids, rest.intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => r.verdict), ["deny", "deny"]);
});

test("u after y retires the rules that answer wrote, and says the ticket will ask again", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  const { ui: after, intent } = press(ui, "y");
  assert.ok(intent?.type === "answer");
  const answered = applyAnswer(intent.ids, intent.answer, { check: ok, env });

  assert.deepEqual(press(after, "u").intent, { type: "undo" });
  const undone = undoAnswer(answered, { check: ok, env });
  assert.deepEqual(undone.retired, answered.ruleIds);
  assert.deepEqual(loadRules(env).rules, [], "the gate reads none of them now");
  assert.equal(
    describeUndo(undone),
    `Undone: retired rules ${answered.ruleIds.join(" and ")}. "File attachments" will ask again the next time it tries to land.`
  );
  // The questions file is not edited to reopen anything: the next landing asks afresh.
  assert.deepEqual(readQuestions(env).questions.map((q) => q.status), ["answered", "answered", "open"]);
});

test("with the terminal check failing, no answer key writes anything and u retires nothing", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  for (const keys of [["y"], ["n"], ["1", "y"]]) {
    const { intent } = press(ui, ...keys);
    assert.ok(intent?.type === "answer");
    const out = applyAnswer(intent.ids, intent.answer, { check: refuse, env });
    assert.deepEqual(out.refused, ["stdin is not a terminal"]);
    assert.deepEqual(out.ruleIds, []);
    assert.equal(describeOutcome(out), "Not answered: stdin is not a terminal.");
  }
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "no rules file");
  assert.equal((await load()).waitingOnYou.questions.length, 3);

  const answered = applyAnswer(["q-cards003"], { verdict: "allow" }, { check: ok, env });
  const undone = undoAnswer(answered, { check: refuse, env });
  assert.deepEqual(undone.retired, []);
  assert.equal(describeUndo(undone), "Not undone: stdin is not a terminal.");
  assert.equal(loadRules(env).rules.length, 1, "the rule is still there");

  // And a pane that knows answering is off hands the screen no write at all.
  const blocked = { ...ui, answerBlocked: "it is running inside a Claude Code session" };
  for (const k of ["y", "n", "u"]) assert.equal(press(blocked, k).intent, undefined, `${k} does nothing when answering is off`);
});

test("the one-line prompt still types, deletes, cancels and submits a `use` answer", () => {
  const ui = { ...initialUi(), cards: [{ taskId: "task-5", ids: ["q-cards003"] }] };
  const open = openPrompt(ui, "Use instead", { kind: "use", ids: ["q-cards003"] });
  const typing = press(open, ..."Factory SDKx", "backspace");
  assert.equal(typing.ui.mode, "prompt");
  assert.equal(typing.ui.prompt?.text, "Factory SDK", "y, n and digits are typed, not bound, while the prompt is open");
  assert.equal(press(open, "y").intent, undefined);
  assert.equal(press(open, "return").ui.mode, "prompt", "an empty reply submits nothing");
  assert.equal(press(typing.ui, "escape").ui.mode, "browse");

  const sent = press(typing.ui, "return");
  assert.deepEqual(sent.intent, { type: "answer", ids: ["q-cards003"], answer: { verdict: "deny", use: "Factory SDK" } });
  assert.equal(sent.ui.mode, "browse");
});
