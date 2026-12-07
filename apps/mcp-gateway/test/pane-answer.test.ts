/**
 * `tdmcli pane`: answering from a question card. `Y` and `N` answer every
 * line on the card with a rule (a number key first: one line), applyAnswer
 * writes through answerQuestion when the terminal check passes, `u` retires
 * those rules through dropRule, and nothing is written or retired when the
 * check fails. `y` then `y`, and `n`, answer once and save no rule (TDM-86).
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read, and the
 * pane state is read with no canvas code, so no server is called. Enter and a
 * typed sentence answer too: the first words pick the verdict, and the
 * sentence is the rule's `say`, word for word.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { loadRules } from "../src/decisions.js";
import { answerHeld, applyAnswer, describeHeld, describeOutcome, describeUndo, undoAnswer, verdictOfWords } from "../src/pane/answer.js";
import { paneGateway } from "../src/pane/index.js";
import { initialUi, openPrompt, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { heldTickets, renderPane } from "../src/pane/render.js";
import { loadPaneState, withHeldReasons, type PaneState } from "../src/pane/state.js";
import { readQuestions, writeQuestions, type DecisionQuestion } from "../src/vcs.js";

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k, sequence: k } : k), { ui });

/** Capital Y and N, as readline gives them: the lowercase name, shifted. */
const Y: PaneKey = { name: "y", sequence: "Y", shift: true };
const N: PaneKey = { name: "n", sequence: "N", shift: true };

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

test("Y on a two-line card writes two allow rules through answerQuestion, and the reloaded pane shows the next card", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  assert.equal(ui.cards.length, 2);

  const { ui: after, intent } = press(ui, Y);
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
  // The card and its approval rows end where Working starts; below, Rules now lists what Y saved.
  assert.ok(!screen.slice(0, screen.indexOf("\n  Working")).includes("AWS_"), "the answered card is gone");
  assert.match(screen, /Rules {2}2 allow\n.*"Allow the env var AWS_/, "and the rules it saved are listed");
});

test("the sentences under ALLOW, SAVE A RULE on the card are the ones Y saves to the rules file and the footer then shows", async () => {
  const { env, load } = paneCardsEnv();
  const state = await load();
  const lines = renderPane(state, { width: 100, color: false, rules: loadRules(env).rules });
  const from = lines.findIndex((l) => /│ Y {2}ALLOW, SAVE A RULE$/.test(l));
  const to = lines.findIndex((l, i) => i > from && /^ {2}│$/.test(l));
  const onCard = lines.slice(from, to).flatMap((l) => l.match(/"[^"]+"/g) ?? []);
  assert.equal(onCard.length, 2, lines.slice(from, to).join("\n"));

  const { intent } = press(withState(initialUi(), state), Y);
  assert.ok(intent?.type === "answer");
  const out = applyAnswer(intent.ids, intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => `"${r.say}"`), onCard, "the rules file holds what the card said");
  for (const said of onCard) assert.ok(describeOutcome(out).includes(said), `the footer quotes ${said}`);
});

test("N writes deny rules; a number key first answers that one line alone", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());

  const one = press(ui, "2", N);
  assert.deepEqual(one.intent, { type: "answer", ids: ["q-cards002"], answer: { verdict: "deny" } });
  assert.ok(one.intent?.type === "answer");
  const out = applyAnswer(one.intent.ids, one.intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => [r.verdict, r.match.env]), [["deny", ["AWS_SESSION_TOKEN"]]]);
  assert.equal(describeOutcome(out), 'Denied in notes-23 only: "Do not add the env var AWS_SESSION_TOKEN in notes-23." u undoes it.');

  const left = withState(one.ui, await load());
  assert.deepEqual(left.cards[left.card].ids, ["q-cards001"], "the card stays, with the other line");

  const rest = press(left, N);
  assert.ok(rest.intent?.type === "answer");
  applyAnswer(rest.intent.ids, rest.intent.answer, { check: ok, env });
  assert.deepEqual(loadRules(env).rules.map((r) => r.verdict), ["deny", "deny"]);
});

test("u after Y retires the rules that answer wrote, and says the ticket will ask again", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  const { ui: after, intent } = press(ui, Y);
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
  for (const keys of [[Y], [N], ["1", Y], ["y", "y"], ["n"]]) {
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
  for (const k of ["y", "n", "u", Y, N]) assert.equal(press(blocked, k).intent, undefined, `${typeof k === "string" ? k : k.sequence} does nothing when answering is off`);
});

/** The ui with `section` focused, reached by tab from "Waiting". */
const paneFocus = (ui: PaneUi, section: PaneUi["section"]) => {
  let at = ui;
  for (let i = 0; i < 5 && at.section !== section; i++) at = press(at, "tab").ui;
  assert.equal(at.section, section);
  return at;
};

test("the answer keys act only while Waiting has the focus: elsewhere y, n, Enter and flips do nothing, and a number jumps to its section, picking nothing", async () => {
  const { env, load } = paneCardsEnv();
  const ui = withState(initialUi(), await load());
  for (const section of ["board", "working", "recent", "rules"] as const) {
    const there = paneFocus(ui, section);
    // A number is a section's key there (TDM-63): 1 is Waiting, with no line of the card picked and nothing answered.
    const one = press(there, "1");
    assert.deepEqual([one.intent, one.ui.section, one.ui.picked, one.ui.card], [undefined, "waiting", undefined, there.card], `${section} 1: Waiting, nothing picked`);
    assert.deepEqual([press(there, "2").intent, press(there, "2").ui.section, press(there, "2").ui.picked], [undefined, "board", undefined], `${section} 2: the Board`);
    for (const keys of [["y"], ["n"], ["return"], ["right"], ["l"], ["left"], ["h"], ["right", "y"]]) {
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

  // Back on Waiting, the same keys behave exactly as before: y asks, a second y answers once; n answers once; Y and N save rules.
  const back = paneFocus(paneFocus(ui, "rules"), "waiting");
  assert.equal(press(back, "y").intent, undefined);
  assert.deepEqual(press(back, "y", "y").intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "allow", once: true } });
  assert.deepEqual(press(back, "n").intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "deny", once: true } });
  assert.deepEqual(press(back, "2", "y", "y").intent, { type: "answer", ids: ["q-cards002"], answer: { verdict: "allow", once: true } });
  assert.deepEqual(press(back, Y).intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "allow" } });
  assert.deepEqual(press(back, N).intent, { type: "answer", ids: ["q-cards001", "q-cards002"], answer: { verdict: "deny" } });
  assert.equal(press(back, "return").ui.mode, "prompt");
  assert.equal(press(back, "1").ui.picked, 0);
  assert.equal(press(back, "right").ui.card, 1);
});

test("in Rules, y confirms a retire and a second y allows nothing", async () => {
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

// ── a held-back ticket's card ──

/** A git repo whose package.json lists express only, a temp rules file, and a board state holding one held-back ticket. */
function heldEnv(body = "Take card payments.\nInstall it with `pnpm add stripe` in apps/shop.\nDone when a test card pays.") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-held-")));
  const repo = path.join(root, "shop");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "shop", dependencies: { express: "^4.0.0" } }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: repo });
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json"), TANDEM_DATA_DIR: path.join(root, "tandem") };
  const state = (): PaneState => ({
    canvas: { name: "Shop", code: HELD_CODE, url: "" },
    code: HELD_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 1, proposedTickets: [{ id: "t-40", ticketId: "TDM-40", title: "Card payments", body, held: true }] },
    working: [],
    epics: [],
    tickets: { epics: [], loose: [] },
    fires: [],
    rules: { rules: loadRules(env).rules, active: [], retired: [] } as unknown as PaneState["rules"],
    problems: [],
    readAt: "2026-11-30T12:00:00Z",
  });
  return { root, repo, env, state };
}

const HELD_CODE = "HELD0001";
const HELD_TICKET = { kind: "ticket" as const, id: "t-40", ref: "TDM-40", title: "Card payments" };
const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body) });

/** A fake local Tandem for the owner path: config, the board page's cookie, the ticket (proposed), approve and reject. */
async function heldServer() {
  const seen: { method: string; path: string; body: string }[] = [];
  const routes: Record<string, { status: number; body: string; headers?: Record<string, string> }> = {
    "GET /api/config": json({ auth: "none", local: true, version: "0.0.0" }),
    [`GET /c/${HELD_CODE}`]: { status: 200, body: "<!doctype html>", headers: { "set-cookie": "tandem_session=held-cookie; Path=/; HttpOnly" } },
    "GET /api/canvas/actions/t-40": json({ action: { id: "t-40", state: "proposed" } }),
    "POST /api/canvas/actions/t-40/approve": json({ action: { id: "t-40", state: "approved" } }),
    "POST /api/canvas/actions/t-40/reject": json({ action: { id: "t-40", state: "rejected" } }),
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", body });
      const r = routes[`${req.method} ${req.url}`] ?? json({ error: "not found" }, 404);
      res.writeHead(r.status, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  const opts = { check: ok, apiUrl: `http://127.0.0.1:${port}`, code: HELD_CODE, canvasToken: async () => "jwt-held" };
  return { seen, opts, writes: () => seen.filter((s) => s.method !== "GET").map((s) => `${s.method} ${s.path}`), close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("a held-back ticket is a PLAN card naming what tripped and the line it was found in; y asks, and a second y approves it alone", async () => {
  const { repo, state } = heldEnv();
  const s = withHeldReasons(state(), repo);
  const text = renderPane(s, { width: 80, now: Date.parse(s.readAt) }).join("\n");
  assert.match(text, /TICKET DECISION 1 of 1 +TDM-40 Card payments/);
  assert.match(text, /ask +names a new dependency: stripe/);
  assert.match(text, /in "Install it with `pnpm add stripe` in apps\/shop\."/);
  assert.match(text, /packages \(1\): express/, "what the repo already has");
  assert.match(text, /Y {2}APPROVE, ALWAYS ALLOW[\s\S]*"Allow the dependency stripe in shop\."/);

  const ui = withState(initialUi(), s);
  // y asks first, as Y does (the next test): the confirm is what shows the key was taken. A second y sends it.
  const asked = press(ui, "y");
  assert.deepEqual([asked.ui.mode, asked.intent], ["approve", undefined]);
  const answered = press(asked.ui, "y");
  assert.deepEqual([answered.ui.mode, answered.intent], ["browse", { type: "approve", target: HELD_TICKET }]);

  const srv = await heldServer();
  try {
    const out = await answerHeld(heldTickets(s)[0], "allow", srv.opts);
    assert.equal(out.approve?.approved, true);
    assert.deepEqual(srv.writes(), ["POST /api/canvas/actions/t-40/approve"]);
    assert.deepEqual(out.saved, [], "no rule without always");
  } finally {
    await srv.close();
  }
});

test("Y approves and saves an allow rule scoped to the repo, which then silences the same ticket text", async () => {
  const { repo, env, state } = heldEnv();
  const s = withHeldReasons(state(), repo);
  const ui = withState(initialUi(), s);
  const asked = press(ui, { name: "y", sequence: "Y", shift: true });
  assert.equal(asked.ui.mode, "approve");
  assert.deepEqual(press(asked.ui, "y").intent, { type: "approve", target: HELD_TICKET, always: true });

  const srv = await heldServer();
  try {
    const out = await answerHeld(heldTickets(s)[0], "allow", { ...srv.opts, always: true, env });
    assert.deepEqual(srv.writes(), ["POST /api/canvas/actions/t-40/approve"]);
    const { rules } = loadRules(env);
    assert.deepEqual(rules.map((r) => [r.verdict, r.say, r.scope.repos]), [["allow", "Allow the dependency stripe in shop.", [repo]]]);
    assert.deepEqual(out.saved.map((r) => r.id), rules.map((r) => r.id));
    assert.match(describeHeld(out), /^Approved TDM-40 "Card payments"\.\nAllowed in shop only: "Allow the dependency stripe in shop\."$/);
    // The same text, read again with the new rule: nothing holds it back now.
    assert.deepEqual(withHeldReasons(state(), repo).heldReasons?.["t-40"], []);
  } finally {
    await srv.close();
  }
});

test("N rejects with the reason and saves it as a deny rule's sentence", async () => {
  const { repo, env, state } = heldEnv();
  const s = withHeldReasons(state(), repo);
  const ui = withState(initialUi(), s);
  let r = press(ui, { name: "n", sequence: "N", shift: true });
  assert.equal(r.ui.mode, "prompt");
  for (const ch of "Use the billing service") r = press(r.ui, ch);
  r = press(r.ui, "return");
  assert.equal(r.ui.mode, "reject");
  assert.deepEqual(press(r.ui, "y").intent, { type: "reject", target: HELD_TICKET, reason: "Use the billing service", always: true });
  // n alone saves nothing: no always on its intent, and Enter on the reason rejects with no y after it.
  let plain = press(ui, "n");
  for (const ch of "later") plain = press(plain.ui, ch);
  const rejected = press(plain.ui, "return");
  assert.deepEqual([rejected.ui.mode, rejected.intent], ["browse", { type: "reject", target: HELD_TICKET, reason: "later" }]);

  const srv = await heldServer();
  try {
    const out = await answerHeld(heldTickets(s)[0], "deny", { ...srv.opts, always: true, env, reason: "Use the billing service" });
    assert.deepEqual(srv.writes(), ["POST /api/canvas/actions/t-40/reject"]);
    assert.deepEqual(JSON.parse(srv.seen.find((x) => x.method === "POST")!.body), { reason: "Use the billing service" });
    const { rules } = loadRules(env);
    assert.deepEqual(rules.map((x) => [x.verdict, x.say, x.scope.repos]), [["deny", "Use the billing service", [repo]]]);
    assert.equal(out.saved.length, 1);
  } finally {
    await srv.close();
  }
});

test("a held-back ticket whose reason cannot be worked out again still shows, with its body, and can be approved", async () => {
  const { state } = heldEnv("Sort the invoice list by date.\nDone when the list is sorted.");
  const s = withHeldReasons(state(), undefined);
  const text = renderPane(s, { width: 80 }).join("\n");
  assert.match(text, /TICKET DECISION 1 of 1 +TDM-40 Card payments/);
  assert.match(text.replace(/\n +│ +/g, " "), /It asked for approval, and nothing in the rules or this repo gives the reason now/);
  assert.match(text, /Sort the invoice list by date\./);
  assert.doesNotMatch(text, /ALWAYS ALLOW/, "nothing named: no always");
  const ui = withState(initialUi(), s);
  assert.deepEqual(press(press(ui, "y").ui, "y").intent, { type: "approve", target: HELD_TICKET });
  // Its keys are the card's only while Waiting has the focus.
  assert.equal(press(press(ui, "tab").ui, "y").ui.mode, "browse");
});

test("landing questions come first, then the held-back tickets, in one sequence flipped with left and right", async () => {
  const { load } = paneCardsEnv();
  const loaded = await load();
  const { repo, state } = heldEnv();
  const held = withHeldReasons({ ...state(), waitingOnYou: { ...state().waitingOnYou, questions: loaded.waitingOnYou.questions } }, repo);
  const ui = withState(initialUi(), held);
  assert.equal(ui.cards.length, 3);
  const at = (u: PaneUi) => renderPane(held, { width: 80, card: u.card }).join("\n");
  assert.match(at(ui), /CODE DECISION 1 of 3/);
  const third = press(ui, "right", "right").ui;
  assert.match(at(third), /TICKET DECISION 3 of 3 +TDM-40/);
  assert.match(at(press(third, "right").ui), /CODE DECISION 1 of 3/, "wraps");
});
