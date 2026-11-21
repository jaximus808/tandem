/**
 * The owner's rules: loading, validation and matching. No network, no server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadRules, matchRules, parseRules, RulesFileError, type Change } from "../src/decisions.js";

const factoryRule = {
  id: "factory-sdk",
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  match: {
    deps: ["@anthropic-ai/sdk"],
    imports: ["@anthropic-ai/sdk"],
    hosts: ["api.anthropic.com"],
    env: ["ANTHROPIC_API_KEY"],
  },
  example: 'import Anthropic from "@anthropic-ai/sdk";',
  provenance: { by: "jaxon", at: "2026-11-21" },
};

const claudeApiChange: Change = {
  repo: "/work/hackathon",
  files: ["package.json", "src/agent.ts", "src/raw.ts", ".env.example", "scripts/compare.ts"],
  added: [
    { file: "package.json", line: 12, text: '    "@anthropic-ai/sdk": "^0.30.0",' },
    { file: "src/agent.ts", line: 1, text: 'import Anthropic from "@anthropic-ai/sdk";' },
    { file: "src/raw.ts", line: 4, text: 'const r = await fetch("https://api.anthropic.com/v1/messages", opts);' },
    { file: ".env.example", line: 2, text: "ANTHROPIC_API_KEY=" },
    { file: "scripts/compare.ts", line: 1, text: 'import Anthropic from "@anthropic-ai/sdk";' },
    { file: "src/agent.ts", line: 2, text: 'import { Factory } from "@factory/sdk";' },
  ],
};

const where = (hits: { file: string; line?: number }[]) => hits.map((h) => `${h.file}:${h.line}`);

test("one Factory SDK rule catches the dependency, the import, the host and the env var", () => {
  const rules = parseRules(JSON.stringify({ rules: [factoryRule] }));
  const hits = matchRules(rules, claudeApiChange);
  assert.deepEqual(where(hits), [
    "package.json:12",
    "src/agent.ts:1",
    "src/raw.ts:4",
    ".env.example:2",
    "scripts/compare.ts:1",
  ]);
  assert.deepEqual(
    hits.map((h) => h.kind),
    ["deps", "imports", "hosts", "env", "imports"]
  );
  for (const h of hits) {
    assert.equal(h.ruleId, "factory-sdk");
    assert.equal(h.verdict, "deny");
    assert.equal(h.say, "Use the Factory SDK, not the Claude API.");
  }
});

test("an allow rule scoped to one path suppresses the hit there only", () => {
  const allowCompare = {
    id: "compare-script",
    say: "The comparison script may call Claude directly.",
    verdict: "allow",
    scope: { paths: ["scripts/compare.ts"] },
    match: { imports: ["@anthropic-ai/sdk"] },
    example: { file: "scripts/compare.ts", text: 'import Anthropic from "@anthropic-ai/sdk";' },
  };
  const rules = parseRules(JSON.stringify({ rules: [factoryRule, allowCompare] }));
  const hits = matchRules(rules, claudeApiChange);
  const denied = hits.filter((h) => h.verdict === "deny");
  assert.deepEqual(where(denied), ["package.json:12", "src/agent.ts:1", "src/raw.ts:4", ".env.example:2"]);
  assert.deepEqual(
    hits.filter((h) => h.verdict === "allow").map((h) => [h.ruleId, h.file]),
    [["compare-script", "scripts/compare.ts"]]
  );
});

test("a missing file is no rules; a malformed one names the bad rule", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-decisions-"));
  const file = path.join(dir, "decisions.json");
  assert.deepEqual(loadRules({ TANDEM_DECISIONS: file }).rules, []);

  const typo = { ...factoryRule, match: { import: ["@anthropic-ai/sdk"] } };
  fs.writeFileSync(file, JSON.stringify({ rules: [typo] }));
  assert.throws(
    () => loadRules({ TANDEM_DECISIONS: file }),
    (err: unknown) =>
      err instanceof RulesFileError && err.ruleId === "factory-sdk" && /rule "factory-sdk".*"import"/.test(err.message)
  );

  fs.writeFileSync(file, JSON.stringify({ rules: [{ ...factoryRule, verdict: "block" }] }));
  assert.throws(() => loadRules({ TANDEM_DECISIONS: file }), /rule "factory-sdk": "verdict"/);

  fs.writeFileSync(file, "{ not json");
  assert.throws(() => loadRules({ TANDEM_DECISIONS: file }), /not valid JSON/);
});
