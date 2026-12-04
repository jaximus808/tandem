/**
 * Rejecting from the pane: pane/reject.ts against a throwaway HTTP server this
 * test starts on a random free port on 127.0.0.1 (never the live one on 7891),
 * and the `X`, reason, Enter, `y` keys that lead to it. Nothing here reads or
 * writes ~/.tandem, and nothing is rejected anywhere real.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { catchExample } from "../src/decisions-cli.js";
import { loadRules, matchRules } from "../src/decisions.js";
import { correctionCandidates, correctionRule, offerOfMove, offerOfRejection, saveCorrection, type CorrectionSource } from "../src/pane/correction.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type PaneKey, type PaneRuleForm, type PaneUi } from "../src/pane/keys.js";
import { describeRejection, rejectFromPane, type RejectTarget } from "../src/pane/reject.js";
import type { RuleRow } from "../src/pane/rules.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

const CODE = "REJCODE1";
const COOKIE = "sess-reject-0123456789";
const TICKET: RejectTarget = { kind: "ticket", id: "t-9", ref: "TDM-9", title: "Send receipts" };

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const jsonReply = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** A fake Tandem on a random port: answers each "METHOD /path" from `routes`, records every request with its body. */
async function rejectServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const reply = routes[`${req.method} ${req.url}`] ?? jsonReply({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    seen,
    paths: () => seen.map((s) => `${s.method} ${s.path}`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const ROUTES: Record<string, Reply> = {
  "GET /api/config": jsonReply({ auth: "none", local: true, version: "0.0.0" }),
  "GET /api/canvas/actions/t-9": jsonReply({ action: { id: "t-9", state: "proposed" } }),
  [`GET /c/${CODE}`]: {
    status: 200,
    body: "<!doctype html><title>Tandem</title>",
    headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; Max-Age=60; HttpOnly; SameSite=Lax` },
  },
  "POST /api/canvas/actions/t-9/reject": jsonReply({ action: { id: "t-9", state: "rejected", error: "x" } }),
};

const passes = () => [];
const opts = (apiUrl: string, check: () => string[] = passes) => ({ check, apiUrl, code: CODE, canvasToken: async () => "jwt-reject" });

// ── the keys ──

function rejectState(): PaneState {
  const row = (n: number, state: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state, epicId: "e-1", hasCheck: false });
  const rows = [row(41, "proposed"), row(42, "approved")];
  return {
    canvas: { name: "Shop", code: CODE, url: "" },
    code: CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 2, proposedTickets: [{ id: "t-9", ticketId: "TDM-9", title: "Send receipts" }] },
    working: [],
    epics: [{ id: "e-1", title: "Search", state: "proposed", counts: { proposed: 1, approved: 1 }, drained: false }],
    tickets: { epics: [{ id: "e-1", title: "Search", state: "proposed", tickets: rows }], loose: [] },
    fires: [],
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

const X: PaneKey = { name: "x", sequence: "X", shift: true };
const k = (c: string | PaneKey): PaneKey => (typeof c !== "string" ? c : c.length === 1 ? { name: c === " " ? "space" : c.toLowerCase(), sequence: c } : { name: c });
const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, key) => reduceKey(r.ui, k(key)), { ui });
const type = (s: string) => [...s];

test("the reason typed after X goes to the server as {reason}, with the owner cookie and the canvas token and no agent header; the outcome holds no cookie", async () => {
  const ui = withState(initialUi(), rejectState());
  // Waiting on you: the epic row, then the ticket row.
  // One ticket: Enter on the typed reason rejects it. (An epic is asked about first: the next test.)
  const entered = press(ui, "j", X, ...type("  Belongs in billing, not here.  "), "return");
  assert.equal(entered.ui.mode, "browse", "no question after the reason");
  const sent = entered.intent as { type: string; target: RejectTarget; reason: string };
  assert.deepEqual(sent, { type: "reject", target: TICKET, reason: "Belongs in billing, not here." });
  // An empty reason still sends nothing, on a ticket too.
  assert.deepEqual([press(ui, "j", X, " ", "return").ui.mode, press(ui, "j", X, " ", "return").intent], ["prompt", undefined]);

  const srv = await rejectServer(ROUTES);
  try {
    const out = await rejectFromPane(sent.target, sent.reason, opts(srv.apiUrl));
    assert.deepEqual(out, { target: TICKET, reason: "Belongs in billing, not here.", rejected: true });
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /api/canvas/actions/t-9", `GET /c/${CODE}`, "POST /api/canvas/actions/t-9/reject"]);
    const post = srv.seen[3];
    assert.deepEqual(JSON.parse(post.body), { reason: "Belongs in billing, not here." }, "the body field RejectAction decodes");
    assert.equal(post.headers["content-type"], "application/json");
    assert.equal(post.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(post.headers.authorization, "Bearer jwt-reject");
    assert.equal(post.headers["x-tandem-agent"], undefined, "an agent header would make the server refuse");
    assert.equal(srv.seen[1].headers.cookie, undefined, "the state read carries no cookie");
    assert.ok(!JSON.stringify(out).includes(COOKIE), "the cookie is not kept in the outcome");
    assert.equal(describeRejection(out), 'Rejected TDM-9 "Send receipts". Your reason: "Belongs in billing, not here."');
  } finally {
    await srv.close();
  }
});

test("an empty reason sends nothing: Enter keeps the prompt open, and rejectFromPane makes no request", async () => {
  const ui = withState(initialUi(), rejectState());
  const empty = press(ui, X, " ", " ", "return");
  assert.deepEqual([empty.ui.mode, empty.ui.prompt?.purpose.kind, empty.intent], ["prompt", "reason", undefined]);
  // Esc in the prompt, or any key but y once asked (the first row is an epic, which is asked about): nothing.
  assert.deepEqual([press(empty.ui, "escape").ui.mode, press(empty.ui, "escape").intent], ["browse", undefined]);
  const asked = press(ui, X, "n", "o", "return").ui;
  assert.equal(asked.mode, "reject", "an epic's rejection waits for a y");
  for (const other of ["n", "escape", "return", "q", X]) assert.deepEqual([press(asked, other).ui.mode, press(asked, other).intent], ["browse", undefined]);

  const srv = await rejectServer(ROUTES);
  try {
    for (const reason of ["", "   ", "\x1b\x07\n"]) {
      const out = await rejectFromPane(TICKET, reason, opts(srv.apiUrl));
      assert.equal(describeRejection(out), "Not rejected: a reason is required.");
    }
    assert.deepEqual(srv.paths(), []);
  } finally {
    await srv.close();
  }
});

test("a config without a clear local: true makes no reject call; with the terminal check failing no request is made", async () => {
  for (const config of [jsonReply({ auth: "google", local: false }), jsonReply({ local: "true" }), jsonReply({ error: "boom" }, 500)]) {
    const srv = await rejectServer({ ...ROUTES, "GET /api/config": config });
    try {
      const out = await rejectFromPane(TICKET, "No.", opts(srv.apiUrl));
      assert.match(describeRejection(out), /^Not rejected: .*reject it on the web page\.$/);
      assert.deepEqual(srv.paths(), ["GET /api/config"], config.body);
    } finally {
      await srv.close();
    }
  }
  const srv = await rejectServer(ROUTES);
  try {
    const out = await rejectFromPane(TICKET, "No.", opts(srv.apiUrl, () => ["it is running inside a Claude Code session"]));
    assert.equal(describeRejection(out), "Not rejected: it is running inside a Claude Code session.");
    assert.deepEqual(srv.paths(), []);
  } finally {
    await srv.close();
  }
});

test("work no longer proposed is not rejected, and the server's refusal is the footer in its own words", async () => {
  const moved = await rejectServer({ ...ROUTES, "GET /api/canvas/actions/t-9": jsonReply({ action: { id: "t-9", state: "approved" } }) });
  try {
    const out = await rejectFromPane(TICKET, "No.", opts(moved.apiUrl));
    assert.equal(describeRejection(out), 'Not rejected: it is "approved" now: the pane rejects only proposed work.');
    assert.deepEqual(moved.paths(), ["GET /api/config", "GET /api/canvas/actions/t-9"], "no cookie fetched, no reject sent");
  } finally {
    await moved.close();
  }
  const refused = await rejectServer({
    ...ROUTES,
    "POST /api/canvas/actions/t-9/reject": jsonReply({ error: "only a signed-in human can reject an action" }, 403),
  });
  try {
    const out = await rejectFromPane(TICKET, "No.", opts(refused.apiUrl));
    assert.equal(describeRejection(out), "Not rejected: the server said: only a signed-in human can reject an action.");
  } finally {
    await refused.close();
  }
});

test("X works only on proposed work, only where it is shown; in Your rules it is x; blocked, it does nothing and no hint offers it", () => {
  const ui = withState(initialUi(), rejectState());
  // Waiting on you: the epic row, with its proposed tickets counted.
  assert.deepEqual(press(ui, X).ui.prompt?.purpose, { kind: "reason", target: { kind: "epic", id: "e-1", title: "Search", proposed: 1 } });
  // The Board: the epic heading, a proposed ticket, and an approved one (nothing).
  const board = press(ui, "tab").ui;
  assert.equal((press(board, "j", X).ui.prompt?.purpose as { target: RejectTarget }).target.id, "t-41");
  assert.equal(press(board, "j", "j", X).ui.mode, "browse", "an approved ticket cannot be rejected from the pane");
  // A plan: its epic; the plan's ticket open in full: that ticket.
  const plan = press(board, "i").ui;
  assert.equal((press(plan, X).ui.prompt?.purpose as { target: RejectTarget }).target.kind, "epic");
  assert.equal((press(plan, "i", X).ui.prompt?.purpose as { target: RejectTarget }).target.id, "t-41");
  // Working and Recent: nothing to reject.
  assert.equal(press(ui, "tab", "tab", X).ui.mode, "browse");
  // Your rules: X asks to retire the selected rule, as x does.
  const rules: RuleRow[] = [{ kind: "active", id: "r-1", rule: { id: "r-1", verdict: "deny", say: "No Supabase." } } as RuleRow];
  const inRules = { ...ui, section: "rules" as const, ruleRows: rules };
  assert.deepEqual([press(inRules, X).ui.mode, press(inRules, X).ui.ruleChange?.id], ["rule", "r-1"]);

  const blocked = withState(initialUi({ answerBlocked: "stdin is not a terminal" }), rejectState());
  assert.equal(press(blocked, X).ui.mode, "browse");
  assert.equal(press(blocked, "tab", "j", X).ui.mode, "browse");
  const frame = (u: PaneUi, s = rejectState()) => renderFrame(s, u, { width: 62, height: 40, color: false }).join("\n");
  assert.doesNotMatch(frame(blocked), /X rejects|X reject/);
  assert.doesNotMatch(frame(press(blocked, "tab", "j").ui), /X reject/);
  assert.match(frame(ui), /X rejects the selected one, with your reason, after a y/);
  assert.match(frame(press(board, "j").ui), /X reject/);
  assert.doesNotMatch(frame(press(board, "j", "j").ui), /X reject/, "not on an approved ticket");
  // The confirm states the reason and what rejecting an epic does; every line fits.
  const askedEpic = renderFrame(rejectState(), press(ui, X, ...type("Too big."), "return").ui, { width: 62, height: 40, color: false });
  for (const l of askedEpic) assert.ok([...l].length <= 62, l);
  const text = askedEpic.join("\n");
  assert.match(text, /Reject epic "Search"\?\nReason: "Too big\."\nOnly the epic is rejected: none of its tickets is touched/);
  assert.match(text, /M on it later can re-propose it\./);
  assert.match(text, /y rejects {2}· any other key cancels$/);
});

// ── a rule from the correction ──


const SOURCE: CorrectionSource = { from: "reject", kind: "ticket", items: [{ id: "t-9", ref: "TDM-9", title: "Send receipts" }], reason: "No lodash here." };
const keyOf = (k: string): PaneKey => (/^[A-Z]$/.test(k) ? { name: k.toLowerCase(), sequence: k, shift: true } : { name: k, sequence: k });
const typeIn = (ui: PaneUi, text: string) => [...text].reduce((u, ch) => reduceKey(u, { name: ch, sequence: ch }).ui, ui);
const tempRules = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-correction-"));
  return { dir, env: { TANDEM_DECISIONS: path.join(dir, "decisions.json"), TANDEM_DATA_DIR: dir } };
};
/** The form's answers as the screen builds the rule at its review. */
const ruleOf = (f: PaneRuleForm, repo = "/work/shop") =>
  correctionRule({ say: f.say, match: f.match!, verdict: f.verdict!, everyRepo: !!f.everyRepo }, { repo, existing: [], at: "2026-12-01", ticket: "TDM-9" });

test("a rejection that went through offers R; R opens the form with the reason to edit; Esc writes nothing; no offer, R does nothing", () => {
  assert.deepEqual(offerOfRejection({ target: TICKET, reason: "No lodash here.", rejected: true }), SOURCE);
  assert.equal(offerOfRejection({ target: TICKET, reason: "No lodash here.", rejected: false, refused: "x" }), undefined);
  // A send-back with a note offers it; a start, or a send-back with no note, does not.
  const target = { kind: "ticket" as const, id: "t-9", ref: "TDM-9", title: "Send receipts", state: "done" };
  const reopen = { to: "proposed", label: "reopen to proposed", notePrompt: "", door: "gate" as const };
  assert.equal(offerOfMove({ target, move: reopen, note: "Not like this.", moved: true }, "Landed 1a2b3c4d5e on main (2 file(s))")?.resultLine, "Landed 1a2b3c4d5e on main (2 file(s))");
  assert.equal(offerOfMove({ target, move: reopen, note: "", moved: true }), undefined);
  assert.equal(offerOfMove({ target, move: { ...reopen, label: "start", to: "executing" }, note: "x", moved: true }), undefined);

  const { dir, env } = tempRules();
  try {
    const base = withState(initialUi(), rejectState());
    assert.equal(reduceKey(base, keyOf("R")).intent, undefined, "no offer: R does nothing");
    const opened = reduceKey({ ...base, ruleOffer: { source: SOURCE, repoName: "shop" } }, keyOf("R"));
    assert.deepEqual(opened.intent, { type: "ruleCandidates", source: SOURCE });
    assert.equal(opened.ui.mode, "prompt");
    assert.equal(opened.ui.prompt?.text, "No lodash here.");
    const shown = renderFrame(rejectState(), opened.ui, { width: 80, height: 24, color: false }).join("\n");
    assert.match(shown, /A rule from your rejection of TDM-9\./);
    const declined = reduceKey(opened.ui, { name: "escape" });
    assert.equal(declined.ui.mode, "browse");
    assert.equal(declined.ui.ruleForm, undefined);
    assert.equal(declined.intent, undefined);
    assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "declining wrote nothing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a dependency candidate makes a deny rule with the edited sentence, which catches its example and is saved", async () => {
  const read = await correctionCandidates(["Send receipts\nAdd `lodash` to package.json for the date helpers; read MAILER_API_KEY and post to api.mailer.dev from apps/api/src/receipts.ts."]);
  assert.deepEqual(read.candidates.map((c) => `${c.kind}:${c.name}`), ["deps:lodash", "env:MAILER_API_KEY", "hosts:api.mailer.dev", "paths:apps/api/src/receipts.ts"]);
  // Finished work sent back, with no repo to read its landing from: said, and the text's candidates only.
  const noRepo = await correctionCandidates(["x"], { resultLine: "Landed 1a2b3c4d5e on main (1 file(s))", sentBackDone: true });
  assert.match(noRepo.notes.join(" "), /not running inside a git repo/);

  let ui = reduceKey({ ...withState(initialUi(), rejectState()), ruleOffer: { source: SOURCE, repoName: "shop" } }, keyOf("R")).ui;
  ui = typeIn(ui, " Use the stdlib.");
  ui = reduceKey(ui, { name: "return" }).ui;
  ui = { ...ui, ruleForm: { ...ui.ruleForm!, read } };
  assert.match(renderFrame(rejectState(), ui, { width: 80, height: 30, color: false }).join("\n"), /1 the dependency lodash\n {2}2 the env var MAILER_API_KEY/);
  for (const k of ["1", "d"]) ui = reduceKey(ui, keyOf(k)).ui;
  const review = reduceKey(ui, keyOf("h"));
  assert.equal(review.intent?.type, "ruleReview");
  const { rule } = ruleOf(review.ui.ruleForm!);
  assert.ok(rule);
  assert.equal(rule.say, "No lodash here. Use the stdlib.");
  assert.equal(rule.verdict, "deny");
  assert.deepEqual(rule.scope, { repos: ["/work/shop"] });
  assert.ok(catchExample(rule), "its example is caught");
  const { dir, env } = tempRules();
  try {
    assert.match(saveCorrection(rule, { env, check: () => ["stdin is not a terminal"] }).refused ?? "", /off here: stdin is not a terminal/);
    assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "the terminal check refused: nothing written");
    assert.equal(saveCorrection(rule, { env, check: () => [] }).saved?.say, "No lodash here. Use the stdlib.");
    assert.deepEqual(loadRules(env).rules.map((r) => [r.verdict, r.say, r.match.deps]), [["deny", "No lodash here. Use the stdlib.", ["lodash"]]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a typed line pattern kept to a path matches an added line there and not outside it; one that misses its example is refused with the reason", () => {
  let ui = reduceKey({ ...withState(initialUi(), rejectState()), ruleOffer: { source: { ...SOURCE, reason: "No more useEffect for data." }, repoName: "shop" } }, keyOf("R")).ui;
  ui = reduceKey(ui, { name: "return" }).ui;
  ui = reduceKey(ui, keyOf("l")).ui;
  ui = reduceKey(typeIn(ui, "useEffect\\("), { name: "return" }).ui;
  ui = reduceKey(typeIn(ui, "src/**/*.tsx"), { name: "return" }).ui;
  assert.equal(ui.prompt?.text, "useEffect(", "the example starts as the pattern's literal text");
  ui = reduceKey(ui, { name: "return" }).ui;
  for (const k of ["d", "e"]) ui = reduceKey(ui, keyOf(k)).ui;
  const { rule } = ruleOf(ui.ruleForm!);
  assert.ok(rule);
  assert.deepEqual([rule.match.lines, rule.scope.paths, rule.scope.repos], [["useEffect\\("], ["src/**/*.tsx"], undefined]);
  const added = (file: string) => matchRules([rule], { files: [file], added: [{ file, line: 3, text: "  useEffect(() => load(), []);" }] }).length;
  assert.equal(added("src/ui/Sidebar.tsx"), 1, "in the path");
  assert.equal(added("lib/Sidebar.tsx"), 0, "outside it");

  const { dir, env } = tempRules();
  try {
    const miss = ruleOf({ ...ui.ruleForm!, match: { kind: "lines", pattern: "useEffect\\(", paths: "src/**/*.tsx", example: "componentDidMount() {" } }).rule!;
    assert.match(saveCorrection(miss, { env, check: () => [] }).refused ?? "", /does not catch its own example "componentDidMount\(\) \{"/);
    assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false);
    // A pattern that is not a regular expression is no rule at all.
    assert.match(ruleOf({ ...ui.ruleForm!, match: { kind: "lines", pattern: "useEffect(", example: "useEffect(" } }).error ?? "", /bad regex "useEffect\(": Invalid regular expression/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
