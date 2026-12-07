/**
 * TDM-120: a `blocks` rule reads each run of added lines in one file as one
 * text, so it catches a pattern across lines (an `await` inside a loop). Real
 * throwaway git repos; TANDEM_DECISIONS points at a temp dir, so ~/.tandem is
 * never read or written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { catchExample, formatRule, parseRuleArgs, replayRule, saveRule } from "../src/decisions-cli.js";
import { addedBlocks, loadRules, matchRules, parseRules, RulesFileError, type Change } from "../src/decisions.js";
import { landTicket, prepareWorkspace } from "../src/vcs.js";
import { proposeRule } from "../src/proposals.js";

const LOOP_AWAIT = "for\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\bawait\\b";
const LOOP = ["for (const i of cart) {", "  await charge(i)", "}"];
const tdm120Rule = {
  id: "no-await-in-loops",
  say: "Do not await inside a loop; collect the promises and await them together.",
  verdict: "deny",
  match: { blocks: [LOOP_AWAIT] },
  example: LOOP.join("\n"),
};
const tdm120Lines = (file: string, from: number, lines: string[]): Change["added"] => lines.map((text, i) => ({ file, line: from + i, text }));
const tdm120Git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("a block rule catches an await inside a three-line loop, at the line the loop starts", () => {
  const rules = parseRules(JSON.stringify({ rules: [tdm120Rule] }));
  const hits = matchRules(rules, { files: ["src/cart.ts"], added: tdm120Lines("src/cart.ts", 10, ["// pay", ...LOOP]) });
  assert.equal(hits.length, 1);
  assert.deepEqual(
    { kind: hits[0].kind, file: hits[0].file, line: hits[0].line, found: hits[0].found, text: hits[0].text, verdict: hits[0].verdict },
    { kind: "blocks", file: "src/cart.ts", line: 11, found: "for (const i of cart) {…", text: "for (const i of cart) {", verdict: "deny" }
  );
  // A match on one line is shown whole, with no "…".
  const one = matchRules(rules, { files: ["a.ts"], added: tdm120Lines("a.ts", 1, ["for (;;) { await x() }"]) });
  assert.equal(one[0].found, "for (;;) { await");
});

test("an await outside any loop passes, and a dot never crosses a line end", () => {
  const rules = parseRules(JSON.stringify({ rules: [tdm120Rule] }));
  const outside = ["const total = await price(cart)", "for (const i of cart) {", "  charge(i)", "}"];
  assert.deepEqual(matchRules(rules, { files: ["src/cart.ts"], added: tdm120Lines("src/cart.ts", 1, outside) }), []);
  const dotRule = parseRules(JSON.stringify({ rules: [{ ...tdm120Rule, match: { blocks: ["for.*await"] } }] }));
  assert.deepEqual(matchRules(dotRule, { files: ["src/cart.ts"], added: tdm120Lines("src/cart.ts", 1, LOOP) }), []);
});

test("a block pattern never matches across two hunks, nor across two files", () => {
  const rules = parseRules(JSON.stringify({ rules: [tdm120Rule] }));
  // Lines 1 and 3 added, line 2 kept: two hunks.
  const split: Change = { files: ["src/cart.ts"], added: [...tdm120Lines("src/cart.ts", 1, [LOOP[0]]), ...tdm120Lines("src/cart.ts", 3, LOOP.slice(1))] };
  assert.deepEqual(matchRules(rules, split), []);
  assert.deepEqual(addedBlocks(split.added).map((b) => b.lines.map((l) => l.line)), [[1], [3, 4]]);
  const twoFiles: Change = { files: ["a.ts", "b.ts"], added: [...tdm120Lines("a.ts", 1, [LOOP[0]]), ...tdm120Lines("b.ts", 2, LOOP.slice(1))] };
  assert.deepEqual(matchRules(rules, twoFiles), []);
  // Lines listed out of order still make one block.
  const shuffled: Change = { files: ["a.ts"], added: [{ file: "a.ts", line: 6, text: LOOP[1] }, { file: "a.ts", line: 5, text: LOOP[0] }] };
  assert.deepEqual(matchRules(rules, shuffled).map((h) => h.line), [5]);
});

test("`in` and `not-in` scope a block rule by file; a lines rule still reads one line at a time", () => {
  const scoped = parseRules(JSON.stringify({ rules: [{ ...tdm120Rule, scope: { paths: ["src/**"], except: ["src/gen/**"] } }] }));
  const at = (file: string) => matchRules(scoped, { files: [file], added: tdm120Lines(file, 1, LOOP) }).length;
  assert.equal(at("src/cart.ts"), 1);
  assert.equal(at("scripts/cart.ts"), 0);
  assert.equal(at("src/gen/cart.ts"), 0);

  const lines = parseRules(JSON.stringify({ rules: [{ ...tdm120Rule, match: { lines: [LOOP_AWAIT] }, example: "for (;;) { await x() }" }] }));
  assert.deepEqual(matchRules(lines, { files: ["a.ts"], added: tdm120Lines("a.ts", 1, LOOP) }), []);
  assert.equal(matchRules(lines, { files: ["a.ts"], added: tdm120Lines("a.ts", 1, ["for (;;) { await x() }"]) })[0].kind, "lines");

  assert.throws(() => parseRules(JSON.stringify({ rules: [{ ...tdm120Rule, match: { blocks: ["for ("] } }] })), (e: unknown) => e instanceof RulesFileError && /match\.blocks has a bad regex/.test(e.message));
});

test("--block: the example's \\n is a line break, the rule catches it, saves it, and the gate refuses the loop and lands the await outside it", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm120-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  tdm120Git(cwd, "init", "-q", "-b", "main");
  tdm120Git(cwd, "config", "user.email", "t@example.com");
  tdm120Git(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "src", "cart.ts"), "export const cart: number[] = [];\n");
  tdm120Git(cwd, "add", "-A");
  tdm120Git(cwd, "commit", "-q", "-m", "base");
  const env = { ...process.env, TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };

  const { rule } = await parseRuleArgs(["Do not await inside a loop.", "--deny", "--block", LOOP_AWAIT, "--example", LOOP.join("\\n")], { cwd });
  assert.deepEqual(rule.match, { blocks: [LOOP_AWAIT] });
  assert.equal(rule.example.text, LOOP.join("\n"));
  assert.equal(catchExample(rule)?.hit.found, "for (const i of cart) {…");
  assert.match(formatRule(rule), /example: "for \(const i of cart\) \{\\n  await charge\(i\)\\n\}"$/);
  saveRule(rule, env);
  assert.deepEqual(loadRules(env).rules[0].match, { blocks: [LOOP_AWAIT] });

  const land = async (n: number, body: string) => {
    const ws = await prepareWorkspace({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, epicId: "epic-1", epicTitle: "Shop" });
    assert.ok(ws);
    fs.writeFileSync(path.join(ws.path, "src", "pay.ts"), body);
    return landTicket({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title: `Pay ${n}`, result: "Pay for the cart.", env });
  };
  const refused = await land(1, `export async function pay(cart: number[]) {\n${LOOP.map((l) => `  ${l}`).join("\n")}\n}\n`);
  assert.equal(refused.status, "decision_denied");
  if (refused.status === "decision_denied") assert.deepEqual(refused.hits.map((h) => `${h.file}:${h.line} ${h.kind}`), ["src/pay.ts:2 blocks"]);

  const landed = await land(2, `export async function pay(cart: number[]) {\n  const total = await price(cart)\n  for (const i of cart) {\n    charge(i)\n  }\n}\n`);
  assert.equal(landed.status, "landed", JSON.stringify(landed));

  // The replay reads each commit's hunks: a loop head and an await added in two hunks of one file is not a hit.
  fs.writeFileSync(path.join(cwd, "src", "two.ts"), "a\nb\nc\nd\n");
  tdm120Git(cwd, "add", "-A");
  tdm120Git(cwd, "commit", "-q", "-m", "two base");
  fs.writeFileSync(path.join(cwd, "src", "two.ts"), "for (const i of cart) {\na\nb\n  await charge(i)\nc\nd\n");
  tdm120Git(cwd, "commit", "-q", "-am", "two hunks");
  fs.writeFileSync(path.join(cwd, "src", "one.ts"), `${LOOP.join("\n")}\n`);
  tdm120Git(cwd, "add", "-A");
  tdm120Git(cwd, "commit", "-q", "-m", "one loop");
  const replay = await replayRule(rule, cwd);
  assert.deepEqual(replay.matched.map((m) => `${m.subject} ${m.hit.file}:${m.hit.line}`), ["one loop src/one.ts:1"]);
  fs.rmSync(root, { recursive: true, force: true });
});

test("rule_propose takes `block` (and `blocks`), and its example with line breaks", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm120-propose-")));
  const cwd = path.join(root, "shop");
  fs.mkdirSync(cwd);
  tdm120Git(cwd, "init", "-q", "-b", "main");
  tdm120Git(cwd, "config", "user.email", "t@example.com");
  tdm120Git(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.ts"), "export {};\n");
  tdm120Git(cwd, "add", "-A");
  tdm120Git(cwd, "commit", "-q", "-m", "base");
  const env = { ...process.env, TANDEM_DATA_DIR: path.join(root, "data"), TANDEM_DECISIONS: path.join(root, "data", "decisions.json") };
  const ctx = { dir: cwd, by: "agent", env, now: new Date("2026-12-06T12:00:00Z") };

  const a = await proposeRule({ say: "Do not await inside a loop.", verdict: "deny", block: LOOP_AWAIT, example: LOOP.join("\n"), reason: "the launch trailer" }, ctx);
  assert.equal(a.proposed, true, JSON.stringify(a));
  if (a.proposed) assert.deepEqual(a.rule.match, { blocks: [LOOP_AWAIT] });
  const b = await proposeRule({ say: "No awaits in loops.", verdict: "ask", blocks: [LOOP_AWAIT], example: LOOP.join("\n"), reason: "same" }, ctx);
  assert.equal(b.proposed, true, JSON.stringify(b));
  const miss = await proposeRule({ say: "Nope.", verdict: "deny", block: LOOP_AWAIT, example: "await charge(i)", reason: "x" }, ctx);
  assert.equal(miss.proposed, false);
  assert.equal(fs.existsSync(env.TANDEM_DECISIONS), false, "no rule was written");
  fs.rmSync(root, { recursive: true, force: true });
});
