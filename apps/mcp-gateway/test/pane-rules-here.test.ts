/**
 * The Rules section lists the pane's own repo's rules and proposals
 * (`withRulesHere`). The rules file and the proposals file are one per
 * machine; a rule or proposal for another repo is counted, not listed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Rule } from "../src/decisions.js";
import { paneRuleOf, paneRulesOf, withRulesHere, type PaneState } from "../src/pane/state.js";

const HERE = "/work/agentcanvas";
const rule = (id: string, repos?: string[]): Rule =>
  ({ id, say: `${id} says`, verdict: "ask", scope: repos ? { repos } : {}, match: { deps: ["x"] }, example: { file: "package.json", text: '"x": "1"' } }) as Rule;
const RULES = [rule("unscoped"), rule("here-by-path", [HERE]), rule("here-by-name", ["agentcanvas"]), rule("gate-test", ["/work/gate-test"])];
const proposal = (id: string, repos: string[] | undefined, replayRepo?: string) => {
  const r = rule(id, repos);
  return { rule: r, proposedBy: "planner", proposedAt: "2026-12-06", reason: "r", ...(replayRepo ? { replay: { repo: replayRepo, scanned: 1, total: 1, caught: 0, newest: [] } } : {}), pane: paneRuleOf(r, -1, []) };
};

function stateWith(): PaneState {
  return {
    rules: {
      file: "/x/decisions.json",
      active: paneRulesOf(RULES, []),
      retired: [{ id: "old-here", rule: paneRuleOf(rule("old-here", [HERE]), 0, []) }, { id: "old-there", rule: paneRuleOf(rule("old-there", ["/school/parallel-theory"]), 1, []) }, { id: "bare" }],
      rules: RULES,
      proposed: [proposal("p-here", [HERE], HERE), proposal("p-onecopy", ["/school/parallel-theory"], "/school/parallel-theory"), proposal("p-unscoped-there", undefined, "/school/parallel-theory"), proposal("p-unscoped-here", undefined, HERE)],
    },
  } as unknown as PaneState;
}

test("a pane lists the rules and proposals of its own repo and counts the rest", () => {
  const out = withRulesHere(stateWith(), HERE);
  assert.deepEqual(out.rules.active.map((r) => r.id).sort(), ["here-by-name", "here-by-path", "unscoped"]);
  assert.deepEqual(out.rules.retired.map((r) => r.id), ["old-here", "bare"]);
  assert.deepEqual(out.rules.proposed?.map((p) => p.rule.id), ["p-here", "p-unscoped-here"]);
  // gate-test, old-there, p-onecopy and p-unscoped-there (replayed in another repo).
  assert.equal(out.rules.elsewhere, 4);
  assert.equal(out.rules.here, HERE);
  // Question cards preview against every rule in force.
  assert.equal(out.rules.rules.length, RULES.length);
});

test("applying it twice changes nothing", () => {
  const once = withRulesHere(stateWith(), HERE);
  assert.equal(withRulesHere(once, HERE), once);
});

test("outside a repo, and in a repo with none elsewhere, nothing is left out", () => {
  const s = stateWith();
  assert.equal(withRulesHere(s, undefined), s);
  const only = { rules: { ...s.rules, active: paneRulesOf(RULES.slice(0, 2), []), rules: RULES.slice(0, 2), retired: [], proposed: undefined } } as unknown as PaneState;
  const out = withRulesHere(only, HERE);
  assert.equal(out.rules.elsewhere, 0);
  assert.equal(out.rules.active.length, 2);
  assert.equal(out.rules.proposed, undefined);
});
