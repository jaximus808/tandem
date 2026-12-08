/**
 * The owner's rules: loading, validation and matching. No network, no server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileSync } from "node:child_process";

import {
  clearProposalCache,
  loadRules,
  matchRules,
  matchText,
  parseRules,
  pathsNamedIn,
  proposalReasons,
  RulesFileError,
  type Change,
} from "../src/decisions.js";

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

// ── a rule limited to a folder, read at proposal (TDM-79) ───────────────────

const TDM79_FOLDER = "apps/mcp-gateway/src/pane";
const tdm79Words = (scope?: { paths?: string[]; except?: string[] }) => ({
  id: scope ? "pane-words" : "words",
  say: "Pane text names the thing. Ask before a line adds your.",
  verdict: "ask",
  ...(scope ? { scope } : {}),
  match: { lines: ["\\byour\\b"] },
  example: { file: `${TDM79_FOLDER}/render.ts`, text: 'const empty = "your rules";' },
});

/**
 * The same kind of rule over a named thing, an env var. Plan text is read for named
 * things only (TDM-165), so the proposal-time scope tests use this one.
 */
const tdm79Env = (scope?: { paths?: string[]; except?: string[] }) => ({
  id: scope ? "pane-env" : "env",
  say: "Pane code reads no token. Ask before a line adds PANE_TOKEN.",
  verdict: "ask",
  ...(scope ? { scope } : {}),
  match: { env: ["PANE_TOKEN"] },
  example: { file: `${TDM79_FOLDER}/render.ts`, text: "const token = process.env.PANE_TOKEN;" },
});

/** Three tickets that quote the word and name the env var: one names a file in the folder, one names files outside it, one names no file. */
const TDM79_TICKETS = {
  inside: {
    title: "Rules section: the empty line",
    body: `Surface: ${TDM79_FOLDER}/render.ts (the Rules section).\nThe empty line reads "your rules" and prints PANE_TOKEN. Done when it reads "Rules".`,
  },
  outside: {
    title: "Status answer names the ticket",
    body: 'Surface: apps/api/internal/api/task_status_handler.go, apps/api/internal/api/routes.go.\nThe 409 body says "your ticket" and prints PANE_TOKEN. Done when it names the ticket ref.',
  },
  none: {
    title: "Decide the wording of the claim refusal",
    body: 'The refusal says "your claim was lost" and prints PANE_TOKEN. Done when the owner has picked a sentence.',
  },
};
const tdm79Text = (t: { title: string; body: string }) => `${t.title}\n${t.body}`;
const tdm79Held = (rule: unknown, t: { title: string; body: string }) =>
  proposalReasons(tdm79Text(t), undefined, parseRules(JSON.stringify({ rules: [rule] }))).map((r) => r.ruleId);

test("at proposal, a rule limited to a folder holds only the ticket that names a file in it; an unscoped one holds all three", () => {
  const scoped = tdm79Env({ paths: [`${TDM79_FOLDER}/**`] });
  assert.deepEqual(tdm79Held(scoped, TDM79_TICKETS.inside), ["pane-env"]);
  assert.deepEqual(tdm79Held(scoped, TDM79_TICKETS.outside), []);
  assert.deepEqual(tdm79Held(scoped, TDM79_TICKETS.none), []);

  const unscoped = tdm79Env();
  for (const t of Object.values(TDM79_TICKETS)) assert.deepEqual(tdm79Held(unscoped, t), ["env"]);

  // The `lines` rule over the same quoted word holds none of the three, scoped or not (TDM-165).
  for (const rule of [tdm79Words({ paths: [`${TDM79_FOLDER}/**`] }), tdm79Words()]) {
    for (const t of Object.values(TDM79_TICKETS)) assert.deepEqual(tdm79Held(rule, t), [], t.title);
  }
});

test("at landing, the rule limited to a folder still catches a line added in it, whatever the ticket said", () => {
  const rules = parseRules(JSON.stringify({ rules: [tdm79Words({ paths: [`${TDM79_FOLDER}/**`] })] }));
  // The landing check reads the diff, never the ticket: the same change lands under each of the three tickets.
  for (const t of Object.values(TDM79_TICKETS)) {
    const change: Change = {
      repo: "/work/tandem",
      files: [`${TDM79_FOLDER}/render.ts`, "apps/api/internal/api/routes.go"],
      added: [
        { file: `${TDM79_FOLDER}/render.ts`, line: 40, text: '  return "your rules";' },
        { file: "apps/api/internal/api/routes.go", line: 7, text: '// your ticket' },
      ],
    };
    const hits = matchRules(rules, change);
    assert.deepEqual(
      hits.map((h) => [h.ruleId, h.verdict, h.file, h.line]),
      [["pane-words", "ask", `${TDM79_FOLDER}/render.ts`, 40]],
      t.title
    );
  }
});

test("what counts as a path a ticket names", () => {
  assert.deepEqual(
    pathsNamedIn(
      [
        "Surface: apps/mcp-gateway/src/decisions.ts (near `matchText`), its tests, and docs/DECISIONS.md.",
        "The handler in `apps/api/internal/api/task_status_handler.go:41` and the folder apps/web/src/.",
        "Also schema.sql and ./scripts/build.sh. Check: `cd apps/mcp-gateway && pnpm exec tsx --test test/pane*.test.ts`",
      ].join("\n")
    ),
    [
      "apps/mcp-gateway/src/decisions.ts",
      "docs/DECISIONS.md",
      "apps/api/internal/api/task_status_handler.go",
      "apps/web/src/",
      "schema.sql",
      "scripts/build.sh",
      "apps/mcp-gateway",
      "test/",
    ]
  );
  // Not paths: a URL, a route, a file outside the repo, a scoped package, a fraction, a version, a plain word.
  assert.deepEqual(
    pathsNamedIn("See https://github.com/x/y and GET /api/config, ~/.tandem/decisions.json, `@scope/pkg`, 1 run in 8 (1/8), v0.3.0, your."),
    []
  );
  // In a folder that holds repos, a path written from that folder is also read from the repo root.
  assert.deepEqual(pathsNamedIn("Surface: LARP/src/pane/x.ts", "/work/LARP"), ["LARP/src/pane/x.ts", "src/pane/x.ts"]);
  assert.deepEqual(pathsNamedIn("Surface: /work/LARP/src/pane/x.ts", "/work/LARP"), ["src/pane/x.ts"]);
});

test("at proposal, a folder named without a file counts, and `except` takes a path out", () => {
  const parse = (rule: unknown) => parseRules(JSON.stringify({ rules: [rule] }));
  const ids = (rule: unknown, text: string) => matchText(parse(rule), { text }).map((h) => h.ruleId);

  const scoped = tdm79Env({ paths: [`${TDM79_FOLDER}/**`], except: [`${TDM79_FOLDER}/fixtures/**`] });
  assert.deepEqual(ids(scoped, `The side column in ${TDM79_FOLDER} prints PANE_TOKEN.`), ["pane-env"]);
  assert.deepEqual(ids(scoped, `Only ${TDM79_FOLDER}/fixtures/board.ts prints PANE_TOKEN.`), []);
  assert.deepEqual(ids(scoped, `${TDM79_FOLDER}/fixtures/board.ts and ${TDM79_FOLDER}/keys.ts print PANE_TOKEN.`), ["pane-env"]);

  // `except` with no `paths`: in force everywhere but there, and in a ticket that names no path.
  const allBut = tdm79Env({ except: ["docs/**"] });
  assert.deepEqual(ids(allBut, "docs/PANE.md prints PANE_TOKEN."), []);
  assert.deepEqual(ids(allBut, "docs/PANE.md and apps/web/src/App.tsx print PANE_TOKEN."), ["pane-env"]);
  assert.deepEqual(ids(allBut, "The line prints PANE_TOKEN."), ["pane-env"]);
});

// ── plan text is read for named things only (TDM-165) ────────────────────────

/** A ticket that names a file in the pane folder, quotes a sentence the `lines` regex matches, and adds a dependency. */
const TDM165_TEXT = [
  "Rules section: the empty line",
  `Surface: ${TDM79_FOLDER}/render.ts (the Rules section).`,
  'The empty line reads "your rules". Add `chalk` to colour it. Done when it reads "Rules".',
].join("\n");
const tdm165Deps = {
  id: "pane-deps",
  say: "The pane draws with plain ANSI. Ask before adding a colour library.",
  verdict: "ask",
  scope: { paths: [`${TDM79_FOLDER}/**`] },
  match: { deps: ["chalk"] },
  example: { file: "apps/mcp-gateway/package.json", text: '    "chalk": "^5.3.0",' },
};
const tdm165Ids = (rules: unknown[], text: string) =>
  matchText(parseRules(JSON.stringify({ rules })), { text }).map((h) => [h.ruleId, h.kind, h.found]);

test("TDM-165: a `lines` rule limited to a folder gives no hit on ticket text that names a file there and quotes a matching line", () => {
  assert.deepEqual(tdm165Ids([tdm79Words({ paths: [`${TDM79_FOLDER}/**`] })], TDM165_TEXT), []);
});

test("TDM-165: the same ticket text still hits a rule with a `deps` pattern, beside the silent `lines` rule", () => {
  assert.deepEqual(tdm165Ids([tdm165Deps], TDM165_TEXT), [["pane-deps", "deps", "chalk"]]);
  assert.deepEqual(tdm165Ids([tdm79Words({ paths: [`${TDM79_FOLDER}/**`] }), tdm165Deps], TDM165_TEXT), [["pane-deps", "deps", "chalk"]]);
});

test("TDM-165: the diff matcher still catches the `lines` rule on an added line in the folder", () => {
  const rules = parseRules(JSON.stringify({ rules: [tdm79Words({ paths: [`${TDM79_FOLDER}/**`] })] }));
  const change: Change = {
    repo: "/work/tandem",
    files: [`${TDM79_FOLDER}/render.ts`],
    added: [{ file: `${TDM79_FOLDER}/render.ts`, line: 12, text: '  const empty = "your rules";' }],
  };
  assert.deepEqual(
    matchRules(rules, change).map((h) => [h.ruleId, h.verdict, h.kind, h.file, h.line]),
    [["pane-words", "ask", "lines", `${TDM79_FOLDER}/render.ts`, 12]]
  );
});

test("at proposal, an allow limited to a folder silences a broader rule only when every named path is in the folder", () => {
  const deny = { ...factoryRule, match: { hosts: ["api.anthropic.com"] }, example: 'fetch("https://api.anthropic.com/v1/messages")' };
  const allow = {
    id: "compare-script",
    say: "The comparison scripts may call Claude directly.",
    verdict: "allow",
    scope: { paths: ["scripts/**"] },
    match: { hosts: ["api.anthropic.com"] },
    example: { file: "scripts/compare.ts", text: 'fetch("https://api.anthropic.com/v1/messages")' },
  };
  const rules = parseRules(JSON.stringify({ rules: [deny, allow] }));
  const ids = (text: string) => matchText(rules, { text }).map((h) => h.ruleId);

  assert.deepEqual(ids("Surface: scripts/compare.ts. Call api.anthropic.com for the baseline."), []);
  assert.deepEqual(ids("Surface: scripts/compare.ts, src/agent.ts. Call api.anthropic.com in both."), ["factory-sdk"]);
  assert.deepEqual(ids("Call api.anthropic.com for the baseline."), ["factory-sdk"]);
});

test("at proposal, an allow limited to a folder lets a new dependency in only for a ticket that stays in the folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm79-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "tdm79", dependencies: { zod: "^3.0.0" } }));
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  clearProposalCache();

  const allow = {
    id: "scripts-stripe",
    say: "Scripts may use stripe.",
    verdict: "allow",
    scope: { paths: ["scripts/**"] },
    match: { deps: ["stripe"] },
    example: { file: "package.json", text: '"stripe": "^17.0.0",' },
  };
  const rules = parseRules(JSON.stringify({ rules: [allow] }));
  const names = (text: string) => proposalReasons(text, root, rules).map((r) => `${r.source}:${r.name}`);

  assert.deepEqual(names("Surface: scripts/refund.ts. Run `pnpm add stripe` and call it there."), []);
  assert.deepEqual(names("Surface: scripts/refund.ts, src/pay.ts. Run `pnpm add stripe` and call it in both."), ["detector:stripe"]);
  assert.deepEqual(names("Run `pnpm add stripe`."), ["detector:stripe"]);
  fs.rmSync(root, { recursive: true, force: true });
});
