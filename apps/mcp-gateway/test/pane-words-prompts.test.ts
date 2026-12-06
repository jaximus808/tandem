/**
 * The pane's prompts and notices hold none of the words you, your, yours,
 * what, where or why (TDM-80): the answer prompt, the reject reason prompt,
 * the board prompts and the delete question, the move note prompts and the
 * footer after a move, the rule form from a correction at every step, the
 * footers after a rejection, a batch and a rule saved, and the stop notices.
 * Drawn with no colour at 50, 80 and 120 columns and read as plain text, as
 * pane-words.test.ts reads the screens.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Rule } from "../src/decisions.js";
import { describeBatch, type BatchTicket } from "../src/pane/approve.js";
import { contentsInWords, deleteBoardQuestion, executingRefusal } from "../src/pane/boards.js";
import { CORRECTION_OFFER, describeCorrection, replayLines, type CorrectionSource } from "../src/pane/correction.js";
import { renderFrame, stopLaunchFromPane } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { describeMove, EPIC_MOVES, movePickLine, noMoveSentence, notePromptLine, TICKET_MOVES, type MoveTarget } from "../src/pane/move.js";
import { describeRejection, reasonPromptLine, type RejectTarget } from "../src/pane/reject.js";
import { NOW, paneRenderState } from "./pane-fixtures.js";

const PROMPTS_WIDTHS = [50, 80, 120] as const;
const PROMPTS_BANNED = /\b(?:you|your|yours|what|where|why)\b/i;

/** Fails with every line of `text` holding one of the words, under `name`. */
function promptsCheck(name: string, text: string | string[]): void {
  const lines = (Array.isArray(text) ? text : [text]).flatMap((l) => l.split("\n"));
  assert.ok(lines.join("").trim().length > 0, `${name}: says something`);
  assert.ok(!lines.join("\n").includes("\x1b"), `${name}: plain text`);
  const bad = lines.filter((l) => PROMPTS_BANNED.test(l)).map((l) => l.trim());
  assert.deepEqual(bad, [], `${name}: ${bad.length} line(s) with you, your, yours, what, where or why`);
}

const promptsKey = (k: string): PaneKey => (/^[A-Z]$/.test(k) ? { name: k.toLowerCase(), sequence: k, shift: true } : { name: k, sequence: k });
const promptsType = (ui: PaneUi, text: string) => [...text].reduce((u, ch) => reduceKey(u, { name: ch, sequence: ch }).ui, ui);
const promptsState = () => paneRenderState({ waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 }, working: [] });
const promptsFrame = (ui: PaneUi, width: number, state = promptsState()) => renderFrame(state, ui, { width, height: 40, color: false, now: Date.parse(NOW) });

test("the answer prompt is labelled Answer, for one question and for a whole card, with none of the words on screen", () => {
  const state = paneRenderState();
  const opened = reduceKey(withState(initialUi(), state), { name: "return" }).ui;
  assert.equal(opened.mode, "prompt");
  assert.match(opened.prompt?.label ?? "", /^Answer(, for all \d+)?$/);
  for (const width of PROMPTS_WIDTHS) promptsCheck(`answer prompt at ${width}`, renderFrame(state, opened, { width, height: 40, color: false, now: Date.parse(NOW) }));
});

test("the reject reason prompt and the footers after a rejection and a batch reject say Reason, not the reader's", () => {
  const ticket: RejectTarget = { kind: "ticket", id: "t-9", ref: "TDM-9", title: "Send receipts" };
  const epic = { kind: "epic", id: "e-1", title: "Billing", proposed: 2 } as RejectTarget;
  assert.equal(reasonPromptLine(ticket), 'Rejecting TDM-9 "Send receipts". Type the reason: the agent that proposed it reads it, word for word.');
  promptsCheck("reason prompt, epic", reasonPromptLine(epic));
  assert.equal(describeRejection({ target: ticket, reason: "Not now.", rejected: true }), 'Rejected TDM-9 "Send receipts". Reason: "Not now."');
  promptsCheck("rejected epic", describeRejection({ target: epic, reason: "Not now.", rejected: true }));
  promptsCheck("not rejected", describeRejection({ target: ticket, reason: "Not now.", rejected: false, refused: "the server did not answer" }));
  const t = (n: number): BatchTicket => ({ id: `t-${n}`, ref: `TDM-${n}`, title: `Ticket ${n}` });
  promptsCheck("batch reject", describeBatch({ verb: "reject", tickets: [t(1), t(2)], reason: "Not this quarter.", sent: true, done: [t(1)], refused: [{ ticket: t(2), why: "it is executing" }] }));
  promptsCheck("batch approve", describeBatch({ verb: "approve", tickets: [t(1)], sent: true, done: [t(1)], refused: [] }));
  promptsCheck("batch not sent", describeBatch({ verb: "reject", tickets: [t(1)], sent: false, done: [], refused: [], refusedAll: "stdin is not a terminal" }));
});

test("the board prompts and the delete question name the thing: new board name, the code typed out, git left alone", () => {
  const contents = { tickets: 12, epics: 3, documents: 4, executing: [] };
  const question = deleteBoardQuestion("SHOPCODE", "Shop", contents);
  promptsCheck("delete question", question);
  assert.match(question, /Git commits and files are not touched\.$/);
  promptsCheck("contents", contentsInWords(contents));
  promptsCheck("executing refusal", executingRefusal({ ...contents, executing: [{ ref: "TDM-12", title: "x", holder: "agent-a" }] }) ?? "");
});

test("every move's note prompt, the line over it, its pick line and the footer after it hold none of the words", () => {
  const targets: MoveTarget[] = [];
  for (const state of Object.keys(TICKET_MOVES)) targets.push({ kind: "ticket", id: `t-${state}`, ref: "TDM-7", title: "Refunds", state, ...(state === "executing" ? { holder: "worker-a", minutesHeld: 40, lease: "live" as const } : {}) });
  for (const state of Object.keys(EPIC_MOVES)) targets.push({ kind: "epic", id: `e-${state}`, title: "Billing", state });
  targets.push({ kind: "ticket", id: "t-p", ref: "TDM-8", title: "Export", state: "proposed" }, { kind: "epic", id: "e-p", title: "Billing", state: "proposed" });
  let moves = 0;
  for (const target of targets) {
    promptsCheck(`pick line, ${target.kind} ${target.state}`, movePickLine(target));
    promptsCheck(`no move, ${target.kind} ${target.state}`, noMoveSentence(target));
    for (const move of target.kind === "epic" ? (EPIC_MOVES[target.state] ?? []) : (TICKET_MOVES[target.state] ?? [])) {
      moves++;
      const name = `${target.kind} ${target.state} ${move.label}`;
      promptsCheck(`${name}: note prompt`, move.notePrompt);
      promptsCheck(`${name}: line over it`, notePromptLine(target, move));
      for (const note of ["", "lease dead"]) {
        promptsCheck(`${name}: moved, note "${note}"`, describeMove({ target, move, note, moved: true, state: move.to, ...(target.kind === "epic" ? { unapproved: ["TDM-17"] } : {}) }));
        promptsCheck(`${name}: refused`, describeMove({ target, move, note, moved: false, refused: "it changed on the server" }));
      }
    }
  }
  assert.ok(moves > 10, `${moves} moves read`);
});

test("the rule form from a correction, at every step, and its footers hold none of the words", () => {
  const source: CorrectionSource = { from: "reject", kind: "ticket", items: [{ id: "t-9", ref: "TDM-9", title: "Send receipts" }], reason: "No lodash here." };
  const state = promptsState();
  const start = { ...withState(initialUi(), state), ruleOffer: { source, repoName: "shop" } };
  const seen: [string, PaneUi][] = [];
  // The sentence, then the candidates being read, read, and none.
  let ui = reduceKey(start, promptsKey("R")).ui;
  seen.push(["sentence", ui]);
  ui = reduceKey(ui, { name: "return" }).ui;
  seen.push(["candidates being read", ui]);
  const read = { candidates: [{ kind: "deps" as const, name: "lodash", from: "text" as const }, { kind: "paths" as const, name: "apps/api/src/receipts.ts", from: "landing" as const }], notes: ["Its result names no landing, so only the things its text names are offered."] };
  seen.push(["no candidates", { ...ui, ruleForm: { ...ui.ruleForm!, read: { candidates: [], notes: [] } } }]);
  ui = { ...ui, ruleForm: { ...ui.ruleForm!, read } };
  seen.push(["candidates", ui]);
  // A typed line pattern: the pattern, its paths, its example.
  let typed = reduceKey(ui, promptsKey("l")).ui;
  seen.push(["pattern", typed]);
  typed = reduceKey(promptsType(typed, "useEffect\\("), { name: "return" }).ui;
  seen.push(["paths", typed]);
  typed = reduceKey(promptsType(typed, "src/**/*.tsx"), { name: "return" }).ui;
  seen.push(["example", typed]);
  // A candidate, then deny or ask, then the scope.
  ui = reduceKey(ui, promptsKey("1")).ui;
  seen.push(["verdict", ui]);
  ui = reduceKey(ui, promptsKey("d")).ui;
  seen.push(["scope", ui]);
  ui = reduceKey(ui, promptsKey("h")).ui;
  // The review: checking, cannot be saved, caught with a replay, not caught, replay off.
  const rule: Rule = { id: "no-lodash", say: "No lodash here.", verdict: "deny", scope: { repos: ["/work/shop"] }, match: { deps: ["lodash"] }, example: { file: "package.json", text: '"lodash": "^4"' }, provenance: { by: "owner", at: "2026-12-01", ticket: "TDM-9" } };
  const matched = ["a1", "b2", "c3", "d4", "e5"].map((sha) => ({ sha, subject: `Commit ${sha}` }));
  const lines = replayLines(rule, { repo: "/work/shop", scanned: 300, total: 900, matched } as Parameters<typeof replayLines>[1]);
  const review = (r: NonNullable<NonNullable<PaneUi["ruleForm"]>["review"]>) => ({ ...ui, ruleForm: { ...ui.ruleForm!, review: r } });
  seen.push(["review, checking", ui]);
  seen.push(["review, cannot be saved", review({ error: "it matches nothing" })]);
  seen.push(["review, caught, replay", review({ rule, caught: true, replay: { lines } })]);
  seen.push(["review, replaying", review({ rule, caught: true, replay: { reading: true } })]);
  seen.push(["review, not caught, no replay", review({ rule, caught: false, replay: { why: "the pane is not in a git repo" } })]);
  for (const width of PROMPTS_WIDTHS) for (const [name, u] of seen) promptsCheck(`rule form, ${name}, at ${width}`, promptsFrame(u, width, state));
  const all = seen.map(([, u]) => promptsFrame(u, 120, state).join("\n")).join("\n");
  for (const part of ["A rule from the rejection of TDM-9.", "Match on:", "l a typed line pattern", "a ask: stop and ask the owner", "another key cancels"]) assert.ok(all.includes(part), `drawn: ${part}`);
  promptsCheck("replay lines", lines);
  assert.match(lines.at(-1) ?? "", /^That is more than a few\. To catch fewer, Esc and narrow the pattern or its paths\.$/);
  promptsCheck("the offer", CORRECTION_OFFER);
  promptsCheck("saved", describeCorrection({ saved: rule }));
  promptsCheck("not saved", describeCorrection({ refused: "writing a rule is off here: stdin is not a terminal" }));
});

test("the stop notices: refused by the terminal check, no board, stopped, and not stopped", () => {
  const stop = (stopped: boolean) => ({ stop: (_code: string, name: string) => ({ stopped, outcome: stopped ? ("signalled_group" as const) : ("not_found" as const), name, detail: stopped ? `Stopped ${name}.` : `no process named ${name}` }) });
  const refused = stopLaunchFromPane(stop(true), "SHOPCODE", "worker-a", () => ["stdin is not a terminal"]);
  assert.equal(refused, "Not stopped: stdin is not a terminal. Stop it from a terminal.");
  for (const [name, said] of [
    ["refused", refused],
    ["no board", stopLaunchFromPane(stop(true), undefined, "worker-a", () => [])],
    ["stopped", stopLaunchFromPane(stop(true), "SHOPCODE", "worker-a", () => [])],
    ["not stopped", stopLaunchFromPane(stop(false), "SHOPCODE", "worker-a", () => [])],
  ] as const)
    promptsCheck(`stop, ${name}`, said);
});
