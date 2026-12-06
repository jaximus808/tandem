/**
 * TDM-86: a landing question raised by a line pattern names the lines it
 * caught (file, line number, the whole line, the rule's sentence), and `y`
 * lets that one landing through without saving a rule.
 *
 * Real throwaway git repos and the real landing (`landTicket`), the gate on;
 * TANDEM_DECISIONS points at a temp dir, so ~/.tandem is never read. An ask
 * rule on a line pattern catches two added lines in two files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { answerQuestion, parseAnswer } from "../src/decisions-cli.js";
import { loadRules } from "../src/decisions.js";
import { applyAnswer, describeOutcome, describeUndo, undoAnswer } from "../src/pane/answer.js";
import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type KeyResult, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { paneRulesOf, type PaneState } from "../src/pane/state.js";
import { landTicket, prepareWorkspace, readQuestions, type DecisionQuestion } from "../src/vcs.js";
import { paneRenderState } from "./pane-fixtures.js";

const pqoGit = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const PQO_NOW = Date.parse("2026-12-05T12:00:00Z");
const PQO_SAY = "Text names the thing. Ask before a line adds frobnicate.";
const PQO_A = 'export const a2 = frobnicate("a");';
const PQO_B = "// frobnicate b first";

/** The repo `shop` with src/a.ts and src/b.ts, and the owner's one rule: ask on lines matching `\bfrobnicate\b` under src/. */
function pqoRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-question-once-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  pqoGit(cwd, "init", "-q", "-b", "main");
  pqoGit(cwd, "config", "user.email", "t@example.com");
  pqoGit(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "src", "a.ts"), "export const a0 = 0;\nexport const a1 = 1;\n");
  fs.writeFileSync(path.join(cwd, "src", "b.ts"), "export const b = 1;\n");
  pqoGit(cwd, "add", "-A");
  pqoGit(cwd, "commit", "-q", "-m", "base");
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  fs.mkdirSync(path.dirname(env.TANDEM_DECISIONS), { recursive: true });
  const rule = { id: "reader-words", say: PQO_SAY, verdict: "ask", scope: { paths: ["src/**"] }, match: { lines: ["\\bfrobnicate\\b"] }, example: { file: "src/x.ts", text: "frobnicate()" } };
  fs.writeFileSync(env.TANDEM_DECISIONS, `${JSON.stringify({ rules: [rule] }, null, 2)}\n`);
  return { cwd, env };
}

type PqoTicket = { taskId: string; ticketId: string; ws: string; land: () => ReturnType<typeof landTicket> };

/** A ticket's worktree on the epic's branch, and its landing. */
async function pqoTicket(cwd: string, env: NodeJS.ProcessEnv, n: number): Promise<PqoTicket> {
  const taskId = `task-${n}`;
  const ticketId = `TDM-${n}`;
  const ws = await prepareWorkspace({ cwd, taskId, ticketId, epicId: "epic-1", epicTitle: "Shop" });
  assert.ok(ws);
  return { taskId, ticketId, ws: ws.path, land: () => landTicket({ cwd, taskId, ticketId, title: `Ticket ${n}`, result: "Done.", env }) };
}

/** The ticket's change: line 3 of src/a.ts and line 1 of src/b.ts both match the rule; `extra` adds one more line to a.ts. */
function pqoWrite(ws: string, extra = "") {
  fs.writeFileSync(path.join(ws, "src", "a.ts"), `export const a0 = 0;\nexport const a1 = 1;\n${PQO_A}\n${extra}`);
  fs.writeFileSync(path.join(ws, "src", "b.ts"), `${PQO_B}\nexport const b = 1;\n`);
}

const pqoOpen = (env: NodeJS.ProcessEnv, taskId: string) => readQuestions(env).questions.filter((q) => q.status === "open" && q.ticket?.taskId === taskId);

/** The pane over these open questions and the rules file as it is now. */
function pqoState(env: NodeJS.ProcessEnv, questions: DecisionQuestion[]): PaneState {
  const { path: file, rules } = loadRules(env);
  return paneRenderState({ readAt: "2026-12-05T12:00:00Z", waitingOnYou: { questions, proposedEpics: 0, proposedTasks: 0 }, rules: { file, active: paneRulesOf(rules, []), retired: [], rules } });
}

const pqoFrame = (s: PaneState, ui: PaneUi, height = 50) => renderFrame(s, ui, { width: 100, height, color: false, frames: true, feed: "live", now: PQO_NOW });

function pqoKey(k: string): PaneKey {
  if (/^[A-Z]$/.test(k)) return { name: k.toLowerCase(), sequence: k, shift: true };
  if (k === "enter") return { name: "return", sequence: "\r" };
  return { name: k, sequence: k };
}
const pqoPress = (ui: PaneUi, ...keys: string[]) => keys.reduce<KeyResult>((r, k) => reduceKey(r.ui, pqoKey(k)), { ui });

/** The decision card's own lines, with the frame's edges taken off. */
function pqoCard(frame: string[]): string {
  const top = frame.findIndex((l) => l.includes("┌ "));
  const end = frame.findIndex((l, i) => i > top && l.includes("└ "));
  assert.ok(top >= 0 && end > top, `the card is whole in the frame:\n${frame.join("\n")}`);
  return frame
    .slice(top, end + 1)
    .map((l) => l.replace(/^│ ?/, "").replace(/\s*│\s*$/, "").replace(/^ {2}[┌│└] ?/, "").trimEnd())
    .join("\n");
}

const pqoRules = (env: NodeJS.ProcessEnv) => loadRules(env).rules.map((r) => r.id);
const ok = () => [];

test("a line pattern's card names each caught line by file, line number and the whole line; y then y lets that landing through once and saves no rule", async () => {
  const { cwd, env } = pqoRepo();
  const one = await pqoTicket(cwd, env, 1);
  pqoWrite(one.ws);
  assert.equal((await one.land()).status, "decision");
  const asked = pqoOpen(env, one.taskId);
  assert.equal(asked.length, 2, "one question per caught line");
  assert.deepEqual(asked.map((q) => [q.about.file, q.about.line]), [["src/a.ts", 3], ["src/b.ts", 1]]);
  assert.match(asked[0].question, /src\/a\.ts:3 adds the line "export const a2 = frobnicate\(\\"a\\"\);"/);

  const state = pqoState(env, asked);
  const ui = withState(initialUi(), state);
  const card = pqoCard(pqoFrame(state, ui));
  // Both files with their line numbers, each whole line, and the rule's sentence: no regex fragment.
  assert.match(card, /CAUGHT {2}2 lines/);
  assert.match(card, /^ {2}1 {2}line {2}src\/a\.ts:3\n.*\+ export const a2 = frobnicate\("a"\);\n.*rule reader-words "Text names the thing\. Ask before a line adds frobnicate\."/m);
  assert.match(card, /2 {2}line {2}src\/b\.ts:1\n.*\+ \/\/ frobnicate b first\n.*rule reader-words/);
  // y and n answer once; no rule built from a line fragment is offered: no Y, no N, no typed sentence.
  assert.match(card, /^y {2}ALLOW ONCE\n +Lets this landing through\. No rule is saved\./m);
  assert.match(card, /^n {2}DENY\n +Refuses this landing\. No rule is saved\./m);
  assert.doesNotMatch(card, /\b[YN] {2}(ALLOW|DENY)|SAVE A RULE|OWN WORDS|outranks|Edit the rules file/);
  assert.doesNotMatch(card, /\b(you|your|yours|what|where|why)\b/i, "the card names the thing");
  assert.equal(pqoPress(ui, "Y").intent, undefined, "Y saves nothing here");
  assert.equal(pqoPress(ui, "N").intent, undefined, "N saves nothing here");
  assert.equal(pqoPress(ui, "enter").ui.mode, "browse", "no sentence to type: no rule can be saved");

  // y asks, inside the frame; a second y answers once.
  const y = pqoPress(ui, "y");
  assert.equal(y.intent, undefined, "nothing is sent on the first y");
  assert.deepEqual(pqoFrame(state, y.ui).slice(-2).map((l) => l.trimEnd()), ["Let TDM-1 land once, all 2 lines. No rule is saved.", "y allow once · any key cancels"]);
  assert.equal(pqoPress(ui, "y", "x").intent, undefined, "any other key cancels");
  const yy = pqoPress(ui, "y", "y");
  assert.deepEqual(yy.intent, { type: "answer", ids: asked.map((q) => q.id), answer: { verdict: "allow", once: true } });
  assert.ok(yy.intent?.type === "answer");
  const out = applyAnswer(yy.intent.ids, yy.intent.answer, { check: ok, env });
  assert.deepEqual([out.failed, out.ruleIds, out.closed], [[], [], asked.map((q) => q.id)]);
  assert.equal(describeOutcome(out), "Allowed once, no rule saved: TDM-1 lands on its next try with these 2 lines. u undoes it.");
  assert.deepEqual(pqoRules(env), ["reader-words"], "no rule written");
  assert.deepEqual(
    readQuestions(env).questions.map((q) => [q.status, q.answer?.verdict, q.answer?.once]),
    [["answered", "allow", true], ["answered", "allow", true]]
  );

  // A different ticket with the very same lines is still asked.
  const two = await pqoTicket(cwd, env, 2);
  pqoWrite(two.ws);
  assert.equal((await two.land()).status, "decision", "the once-answer is TDM-1's alone");
  assert.equal(pqoOpen(env, two.taskId).length, 2);

  // TDM-1 with a changed diff is asked again; changed back, the once-answer holds and it lands.
  pqoWrite(one.ws, "export const a3 = 3;\n");
  assert.equal((await one.land()).status, "decision", "a changed diff is asked again");
  assert.equal(pqoOpen(env, one.taskId).length, 2);
  pqoWrite(one.ws);
  const landed = await one.land();
  assert.equal(landed.status, "landed", JSON.stringify(landed));
  assert.deepEqual(pqoOpen(env, one.taskId), [], "nothing of TDM-1's is left waiting");
  assert.deepEqual(pqoRules(env), ["reader-words"], "the landing passed with no rule added");
});

test("n refuses that one landing and saves no rule; a changed diff is asked again; u opens the question again", async () => {
  const { cwd, env } = pqoRepo();
  const three = await pqoTicket(cwd, env, 3);
  pqoWrite(three.ws);
  assert.equal((await three.land()).status, "decision");
  const asked = pqoOpen(env, three.taskId);
  const state = pqoState(env, asked);
  const n = pqoPress(withState(initialUi(), state), "n");
  assert.deepEqual(n.intent, { type: "answer", ids: asked.map((q) => q.id), answer: { verdict: "deny", once: true } });
  assert.ok(n.intent?.type === "answer");
  const out = applyAnswer(n.intent.ids, n.intent.answer, { check: ok, env });
  assert.equal(describeOutcome(out), "Refused once, no rule saved: the next try of TDM-3 with these 2 lines is refused. u undoes it.");

  const refused = await three.land();
  assert.equal(refused.status, "decision_denied");
  if (refused.status === "decision_denied") {
    assert.deepEqual(refused.hits.map((h) => [h.ruleId, h.file, h.line]), [["reader-words", "src/a.ts", 3], ["reader-words", "src/b.ts", 1]]);
    assert.match(refused.hits[0].say, new RegExp(`^${PQO_SAY.replace(/\./g, "\\.")} The owner refused this landing \\(q-`));
  }
  assert.deepEqual(pqoRules(env), ["reader-words"], "refused with no rule added");

  // Undone: the questions are open again, and nothing else changed.
  const undone = undoAnswer(out, { check: ok, env });
  assert.equal(describeUndo(undone), "Undone: the once-answer is gone, and 2 questions wait again.");
  assert.deepEqual(pqoOpen(env, three.taskId).map((q) => q.id), asked.map((q) => q.id));

  // Answered no again, then the agent changes the diff: asked again, not refused.
  applyAnswer(asked.map((q) => q.id), { verdict: "deny", once: true }, { check: ok, env });
  pqoWrite(three.ws, "export const a3 = 3;\n");
  assert.equal((await three.land()).status, "decision");
  assert.deepEqual(pqoRules(env), ["reader-words"]);
});

test("the terminal answers once the same way: allow --once and deny --once; a line pattern's question takes nothing else", async () => {
  assert.deepEqual(parseAnswer(["allow", "--once"]), { verdict: "allow", once: true });
  assert.deepEqual(parseAnswer(["deny", "--once"]), { verdict: "deny", once: true });
  assert.throws(() => parseAnswer(["use", "x", "--once"]), /--once goes with allow or deny/);

  const { cwd, env } = pqoRepo();
  const four = await pqoTicket(cwd, env, 4);
  pqoWrite(four.ws);
  assert.equal((await four.land()).status, "decision");
  const [q] = pqoOpen(env, four.taskId);
  assert.throws(() => answerQuestion(q.id, { verdict: "allow" }, env), /a rule built from a fragment of one line is not saved\. Answer it once: tdmcli decisions answer q-\w+ allow --once/);
  assert.deepEqual(pqoRules(env), ["reader-words"]);
});
