/**
 * `tandem-mcp pane`: answering from a question card. `y` and `n` answer every
 * line on the card (a number key first: one line), applyAnswer writes through
 * answerQuestion when the terminal check passes, `u` retires those rules
 * through dropRule, and nothing is written or retired when the check fails.
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read, and the
 * pane state is read with no canvas code, so no server is called. Enter and a
 * typed sentence answer too: the first words pick the verdict, and the
 * sentence is the rule's `say`, word for word.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadRules } from "../src/decisions.js";
import { applyAnswer, describeOutcome, describeUndo, undoAnswer, verdictOfWords } from "../src/pane/answer.js";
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
  assert.equal(
    describeOutcome(out),
    'Allowed in notes-23 only: "Allow the env var AWS_SECRET_ACCESS_KEY in notes-23."\n' +
      'Allowed in notes-23 only: "Allow the env var AWS_SESSION_TOKEN in notes-23." u undoes both.'
  );

  const state = await load();
  const next = withState(after, state);
  const screen = renderPane(state, { width: 100, card: next.card, color: false }).join("\n");
  assert.match(screen, /DECISION 1 of 1 +TDM-5 Pro plan checkout\n {2}│ in notes-21/);
  assert.match(screen, /STRIPE_SECRET_KEY/);
  // The card and its approval rows end where Working starts; below, Your rules now lists what y saved.
  assert.ok(!screen.slice(0, screen.indexOf("\n  Working")).includes("AWS_"), "the answered card is gone");
  assert.match(screen, /Your rules {2}2 allow\n.*"Allow the env var AWS_/, "and the rules it saved are listed");
});

test("the sentences under ALLOW on the card are the ones y saves to the rules file and the footer then shows", async () => {
  const { env, load } = paneCardsEnv();
  const state = await load();
  const lines = renderPane(state, { width: 100, color: false, rules: loadRules(env).rules });
  const from = lines.findIndex((l) => /│ y {2}ALLOW$/.test(l));
  const to = lines.findIndex((l, i) => i > from && /^ {2}│$/.test(l));
  const onCard = lines.slice(from, to).flatMap((l) => l.match(/"[^"]+"/g) ?? []);
  assert.equal(onCard.length, 2, lines.slice(from, to).join("\n"));

  const { intent } = press(withState(initialUi(), state), "y");
  assert.ok(intent?.type === "answer");
  const out = applyAnswer(intent.ids, intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => `"${r.say}"`), onCard, "the rules file holds what the card said");
  for (const said of onCard) assert.ok(describeOutcome(out).includes(said), `the footer quotes ${said}`);
});

test("n writes deny rules; a number key first answers that one line alone", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());

  const one = press(ui, "2", "n");
  assert.deepEqual(one.intent, { type: "answer", ids: ["q-cards002"], answer: { verdict: "deny" } });
  assert.ok(one.intent?.type === "answer");
  const out = applyAnswer(one.intent.ids, one.intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => [r.verdict, r.match.env]), [["deny", ["AWS_SESSION_TOKEN"]]]);
  assert.equal(describeOutcome(out), 'Denied in notes-23 only: "Do not add the env var AWS_SESSION_TOKEN in notes-23." u undoes it.');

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

/** The ui with `section` focused, reached by tab from "Waiting on you". */
const paneFocus = (ui: PaneUi, section: PaneUi["section"]) => {
  let at = ui;
  for (let i = 0; i < 5 && at.section !== section; i++) at = press(at, "tab").ui;
  assert.equal(at.section, section);
  return at;
};

test("the answer keys act only while Waiting on you has the focus: elsewhere y, n, Enter, numbers and flips do nothing", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  for (const section of ["board", "working", "recent", "rules"] as const) {
    const there = paneFocus(ui, section);
    for (const keys of [["y"], ["n"], ["return"], ["1"], ["2"], ["1", "y"], ["2", "n"], ["2", "return"], ["right"], ["l"], ["left"], ["h"], ["right", "y"]]) {
      const r = press(there, ...keys);
      assert.equal(r.intent, undefined, `${section} ${keys.join(" ")}: no intent`);
      assert.equal(r.ui.mode, "browse", `${section} ${keys.join(" ")}: no prompt`);
      assert.equal(r.ui.prompt, undefined);
      assert.equal(r.ui.picked, undefined, `${section} ${keys.join(" ")}: nothing picked`);
      assert.equal(r.ui.card, there.card, `${section} ${keys.join(" ")}: the card stays`);
    }
    // u is unchanged in every section.
    assert.deepEqual(press(there, "u").intent, { type: "undo" }, `${section}: u still undoes`);
  }
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "no rules file: nothing was answered");

  // Back on Waiting on you, the same keys behave exactly as before.
  const back = paneFocus(paneFocus(ui, "rules"), "waiting");
  assert.deepEqual(press(back, "y").intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "allow" } });
  assert.deepEqual(press(back, "n").intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "deny" } });
  assert.deepEqual(press(back, "2", "y").intent, { type: "answer", ids: ["q-cards002"], answer: { verdict: "allow" } });
  assert.equal(press(back, "return").ui.mode, "prompt");
  assert.equal(press(back, "1").ui.picked, 0);
  assert.equal(press(back, "right").ui.card, 1);
});

test("in Your rules, y confirms a retire and a second y allows nothing", async () => {
  const { env, load } = paneCardsEnv();
  applyAnswer(["q-cards003"], { verdict: "allow" }, { check: ok, env });
  const before = fs.readFileSync(env.TANDEM_DECISIONS, "utf8");
  const rules = paneFocus(withState(initialUi(), await load()), "rules");
  assert.ok(rules.cards.length > 0, "a card is still waiting, off screen");
  const asked = press(rules, "x").ui;
  assert.equal(asked.mode, "rule");
  const retire = press(asked, "y");
  assert.equal(retire.intent?.type, "rule", "y in rule mode still confirms");
  const again = press(retire.ui, "y");
  assert.equal(again.intent, undefined, "the second y answers nothing");
  assert.equal(again.ui.mode, "browse");
  assert.equal(fs.readFileSync(env.TANDEM_DECISIONS, "utf8"), before, "the rules file is untouched by the keys");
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

/** Enter on the card, the text typed key by key (a space is readline's "space" key), then Enter again. */
const paneSayType = (ui: PaneUi, text: string) =>
  press(ui, "return", ...[...text].map((ch): PaneKey => ({ name: ch === " " ? "space" : ch, sequence: ch })), "return");

test("Enter and 'no, we send mail through Resend' writes a deny rule whose say is that exact text; u undoes it", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  const picked = press(ui, "2").ui;
  const open = press(picked, "return").ui;
  assert.equal(open.mode, "prompt");
  assert.equal(open.picked, 1, "the picked line stays marked while typing");

  const typed = paneSayType(picked, "no, we send mail through Resend");
  assert.deepEqual(typed.intent, {
    type: "answer",
    ids: ["q-cards002"],
    answer: { verdict: "deny", say: "no, we send mail through Resend" },
  });
  assert.equal(typed.ui.mode, "browse");
  assert.ok(typed.intent?.type === "answer");
  const out = applyAnswer(typed.intent.ids, typed.intent.answer, { check: ok, env, by: "owner" });
  const [rule] = loadRules(env).rules;
  assert.deepEqual([rule.id, rule.verdict, rule.say, rule.match.env], ["deny-aws-session-token", "deny", "no, we send mail through Resend", ["AWS_SESSION_TOKEN"]]);
  assert.equal(describeOutcome(out), 'Denied in notes-23 only: "no, we send mail through Resend" u undoes it.');

  assert.deepEqual(press(typed.ui, "u").intent, { type: "undo" });
  undoAnswer(out, { check: ok, env });
  assert.deepEqual(loadRules(env).rules, []);
});

test("'yeah fine for the demo' allows every line on the card, each rule saying it", async () => {
  const { env, load } = paneCardsEnv();
  const { intent } = paneSayType(withState(initialUi(), await load()), "yeah fine for the demo");
  assert.ok(intent?.type === "answer");
  assert.deepEqual(intent.answer, { verdict: "allow", say: "yeah fine for the demo" });
  applyAnswer(intent.ids, intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => [r.verdict, r.say]), [
    ["allow", "yeah fine for the demo"],
    ["allow", "yeah fine for the demo"],
  ]);
});

test("'only on the billing page' writes nothing until y or n; Esc writes nothing; Enter opens nothing with nothing to answer", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  const asked = paneSayType(ui, "only on the billing page");
  assert.equal(asked.intent, undefined);
  assert.equal(asked.ui.mode, "confirm");
  assert.equal(asked.ui.prompt?.text, "only on the billing page", "the text is kept for the question");
  assert.equal(press(asked.ui, "return").intent, undefined, "only y or n answers it");

  assert.deepEqual(press(asked.ui, "y").intent, {
    type: "answer",
    ids: ["q-cards001", "q-cards002"],
    answer: { verdict: "allow", say: "only on the billing page" },
  });
  assert.deepEqual((press(asked.ui, "n").intent as { answer?: unknown })?.answer, { verdict: "deny", say: "only on the billing page" });

  for (const escaped of [press(asked.ui, "escape"), press(ui, "return", "n", "o", "escape")]) {
    assert.equal(escaped.intent, undefined);
    assert.equal(escaped.ui.mode, "browse");
    assert.equal(escaped.ui.prompt, undefined);
  }
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "no rules file: nothing was written");

  assert.equal(press(ui, "return", "return").ui.mode, "prompt", "an empty line submits nothing");
  assert.equal(press({ ...ui, answerBlocked: "stdin is not a terminal" }, "return").ui.mode, "browse", "answering off: no prompt");
  assert.equal(press(initialUi(), "return").ui.mode, "browse", "no card: no prompt");
});

test("the word list decides on whole first words only", () => {
  const cases: [string, "allow" | "deny" | undefined][] = [
    ["no, we send mail through Resend", "deny"],
    ["Nope.", "deny"],
    ["  don't  ", "deny"],
    ["Do not add it", "deny"],
    ["use the Factory SDK", "deny"],
    ["Instead: Postmark", "deny"],
    ["OK", "allow"],
    ["go ahead", "allow"],
    ["notify me first", undefined],
    ["yesterday's key, fine", undefined],
    ["go home", undefined],
    ["only on the billing page", undefined],
  ];
  for (const [text, verdict] of cases) assert.equal(verdictOfWords(text), verdict, text);
});
