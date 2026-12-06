/**
 * `rule_propose`: an agent's rule is checked and kept in a proposals file, and
 * only the owner saves it (`tdmcli rules take <id>`) or dismisses it.
 *
 * Real throwaway git repos, no network. The data dir is a temp dir, set here
 * before any test runs (src/ reads it at each call, not at import), and the
 * first test holds the two files to it, so ~/.tandem is never read or written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-rule-propose-")));
process.env.TANDEM_DATA_DIR = path.join(ROOT, "tandem");
delete process.env.TANDEM_DECISIONS;

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { decisionsPath, loadRules } from "../src/decisions.js";
import { passProposal, proposalsPath, proposedText, readProposals, runProposedCli, takeProposal } from "../src/proposals.js";

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = process.env.TANDEM_DATA_DIR!;
const RULES = path.join(DATA, "decisions.json");
const PROPOSALS = path.join(DATA, "proposed-rules.json");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

/** A repo of three commits; the second adds `@anthropic-ai/sdk`. Returns its folder and that commit. */
function repo(): { cwd: string; banned: string } {
  const cwd = path.join(fs.mkdtempSync(path.join(ROOT, "repo-")), "hackathon");
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  const commit = (msg: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      fs.writeFileSync(path.join(cwd, name), text);
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
    return git(cwd, "rev-parse", "--short", "HEAD");
  };
  commit("base", { "package.json": manifest({ react: "^18.0.0" }) });
  const banned = commit("Add the agent", {
    "package.json": manifest({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }),
    "src/agent.ts": 'import Anthropic from "@anthropic-ai/sdk";\n',
    "docs/notes.ts": 'import Anthropic from "@anthropic-ai/sdk";\n',
  });
  commit("Add a readme", { "README.md": "Agent demo.\n" });
  return { cwd, banned };
}

function gateway(projectDir: string | undefined): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test", ...(projectDir ? { projectDir } : {}) });
  gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "worker-1", agentId: "agent-1" }));
  return gw;
}

const propose = (gw: Gateway, args: Record<string, unknown>) => handleFacadeTool(gw, "rule_propose", args) as Promise<any>;

const FACTORY = {
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  dep: "@anthropic-ai/sdk",
  import: ["@anthropic-ai/sdk"],
  example: 'import Anthropic from "@anthropic-ai/sdk";',
  id: "factory-sdk",
  reason: 'The owner said: "we use the Factory SDK here, never the Claude API".',
};

const stored = () => JSON.parse(fs.readFileSync(PROPOSALS, "utf8")) as { proposals: any[] };
const clear = () => {
  fs.rmSync(DATA, { recursive: true, force: true });
};

test("the test's files are in its own data dir", () => {
  assert.equal(proposalsPath(), PROPOSALS);
  assert.equal(decisionsPath(), RULES);
});

test("a proposal whose example is caught is in the proposals file with its replay, and not in the rules file", async () => {
  clear();
  const { cwd, banned } = repo();
  const answer = await propose(gateway(cwd), FACTORY);

  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.equal(answer.replaced, false);
  assert.equal(answer.id, "factory-sdk");
  assert.equal(answer.caught, "imports @anthropic-ai/sdk");
  assert.equal(answer.file, PROPOSALS);
  assert.match(answer.tellHuman, /^A proposed rule waits in the pane's Rules: deny "Use the Factory SDK, not the Claude API\." \(factory-sdk\)\. 1 of all 3 commits of hackathon would have been refused\. It is not in force until the owner saves it: /);
  assert.match(answer.tellHuman, /`tdmcli rules take factory-sdk` in a terminal\.$/);

  const { proposals } = stored();
  assert.equal(proposals.length, 1);
  const [p] = proposals;
  // The rule as decisions.json would hold it. No provenance: the owner's save writes that.
  assert.deepEqual(p.rule, {
    id: "factory-sdk",
    say: "Use the Factory SDK, not the Claude API.",
    verdict: "deny",
    match: { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] },
    example: 'import Anthropic from "@anthropic-ai/sdk";',
  });
  assert.equal(p.proposedBy, "worker-1");
  assert.equal(p.agentId, "agent-1");
  assert.equal(p.board, "TESTCODE");
  assert.match(p.proposedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(p.reason, FACTORY.reason);
  assert.equal(p.replay.repo, cwd);
  assert.equal(p.replay.scanned, 3);
  assert.equal(p.replay.caught, 1);
  assert.deepEqual(p.replay.newest.map((h: any) => `${h.sha}:${h.subject}:${h.kind}:${h.found}`), [`${banned}:Add the agent:imports:@anthropic-ai/sdk`]);
  assert.equal(p.replay.newest[0].file, "docs/notes.ts", "the commit's first line the rule catches");
  assert.deepEqual(answer.replay, p.replay);

  assert.equal(fs.existsSync(RULES), false, "the rules file was not written");
  assert.deepEqual(loadRules().rules, [], "no rule is in force");
  assert.match(proposedText(), /^1 proposed rule in .+proposed-rules\.json, not in force:\n\nfactory-sdk  deny  "Use the Factory SDK, not the Claude API\."/);
  assert.match(proposedText(), /\n    proposed by worker-1 on \d{4}-\d\d-\d\d: The owner said: /);
  assert.match(proposedText(), new RegExp(`\\n    replay: 1 of all 3 commits of hackathon would have been refused; newest ${banned} `));
});

test("a proposal whose example is not caught, or whose pattern is not valid, writes nothing and says why", async () => {
  clear();
  const { cwd } = repo();
  const gw = gateway(cwd);

  const miss = await propose(gw, { ...FACTORY, example: 'import OpenAI from "openai";' });
  assert.equal(miss.proposed, false);
  assert.equal(miss.refusal, "example_not_caught");
  assert.match(miss.reason, /^The example "import OpenAI from \\"openai\\";" is not caught by the rule's own patterns \(deps @anthropic-ai\/sdk; imports @anthropic-ai\/sdk\)\./);
  assert.match(miss.reason, /`exampleFile` says which file the line is in\.$/);
  assert.match(miss._next, /^Nothing was written\./);

  const badRegex = await propose(gw, { say: "No raw SQL.", verdict: "ask", line: "SELECT (", example: "SELECT (", reason: "A query was written by hand." });
  assert.equal(badRegex.proposed, false);
  assert.equal(badRegex.refusal, "invalid_pattern");
  assert.match(badRegex.reason, /match\.lines has a bad regex "SELECT \("/);

  for (const [args, said] of [
    [{ ...FACTORY, verdict: "block" }, /`verdict` must be deny, ask or allow/],
    [{ ...FACTORY, dep: undefined, import: undefined }, /Name what the rule matches/],
    [{ ...FACTORY, reason: undefined }, /`reason` is required/],
    [{ ...FACTORY, example: "" }, /`example` must be a string that is not empty/],
    [{ ...FACTORY, verdict: "allow", dep: "@anthropic-ai/*" }, /an allow rule names one thing, so deps cannot be a wildcard/],
    [{ ...FACTORY, in: "/etc/**", exampleFile: "/etc/x.ts" }, /`in` takes a glob inside the repo/],
  ] as const) {
    const refused = await propose(gw, args);
    assert.equal(refused.proposed, false, JSON.stringify(refused));
    assert.equal(refused.refusal, "invalid_input");
    assert.match(refused.reason, said);
  }

  // A gateway with no project folder (the HTTP one) has no repo to check against and keeps no proposals.
  const nowhere = await propose(gateway(undefined), FACTORY);
  assert.equal(nowhere.proposed, false);
  assert.equal(nowhere.refusal, "no_project");

  assert.equal(fs.existsSync(PROPOSALS), false, "no proposal was written");
  assert.equal(fs.existsSync(RULES), false, "no rule was written");
  assert.equal(fs.existsSync(DATA), false, "nothing at all was written");
});

test("a proposal with the id of one already waiting replaces it; another id is added beside it", async () => {
  clear();
  const { cwd } = repo();
  const gw = gateway(cwd);

  assert.equal((await propose(gw, FACTORY)).replaced, false);
  const other = await propose(gw, { say: "Ask before a new env var for a key.", verdict: "ask", env: "*_API_KEY", example: "const k = process.env.OPENAI_API_KEY;", reason: "A key was read with no entry in .env.example." });
  assert.equal(other.proposed, true, JSON.stringify(other));
  assert.equal(other.id, "ask-before-a-new-env-var-for-a-key", "no id given: made from the sentence");
  assert.match(other.tellHuman, /None of all 3 commits of hackathon would have been parked with a question\./);

  const again = await propose(gw, { ...FACTORY, say: "Use the Factory SDK.", verdict: "ask", reason: "The owner asked for a question, not a refusal." });
  assert.equal(again.proposed, true);
  assert.equal(again.replaced, true);

  const { proposals } = stored();
  assert.deepEqual(proposals.map((p) => p.rule.id), ["factory-sdk", "ask-before-a-new-env-var-for-a-key"], "replaced in its place");
  assert.equal(proposals[0].rule.say, "Use the Factory SDK.");
  assert.equal(proposals[0].rule.verdict, "ask");
  assert.equal(proposals[0].reason, "The owner asked for a question, not a refusal.");
  assert.equal(fs.existsSync(RULES), false);
  assert.deepEqual(fs.readdirSync(DATA).filter((f) => f.endsWith(".tmp")), [], "no temp file is left");
});

test("`in` and `notIn` are the rule's folder scope: the example's file must be inside it, and the replay counts only what is", async () => {
  clear();
  const { cwd, banned } = repo();
  const gw = gateway(cwd);
  const scoped = { ...FACTORY, dep: undefined, id: "factory-sdk-src", in: "src/**", notIn: ["src/gen/**"] };

  const noFile = await propose(gw, scoped);
  assert.equal(noFile.proposed, false);
  assert.equal(noFile.refusal, "example_outside_scope");
  assert.equal(noFile.reason, "The rule is limited to src/**, so `exampleFile` must name a file inside it.");

  for (const exampleFile of ["docs/notes.ts", "src/gen/client.ts"]) {
    const outside = await propose(gw, { ...scoped, exampleFile });
    assert.equal(outside.proposed, false);
    assert.equal(outside.refusal, "example_outside_scope");
    assert.equal(outside.reason, `The example's file ${exampleFile} is outside the rule's scope (in src/**, not in src/gen/**).`);
  }
  assert.equal(fs.existsSync(PROPOSALS), false);

  const inside = await propose(gw, { ...scoped, exampleFile: "src/agent.ts" });
  assert.equal(inside.proposed, true, JSON.stringify(inside));
  const [p] = stored().proposals;
  assert.deepEqual(p.rule.scope, { paths: ["src/**"], except: ["src/gen/**"] });
  assert.deepEqual(p.rule.example, { file: "src/agent.ts", text: FACTORY.example });
  // docs/notes.ts has the same import in the same commit: outside the scope, so the hit is the one in src/.
  assert.deepEqual(p.replay.newest.map((h: any) => `${h.sha}:${h.file}`), [`${banned}:src/agent.ts`]);
});

test("`rules take` and `rules pass` are refused from a non-terminal; `rules proposed` is not", async () => {
  clear();
  const { cwd } = repo();
  await propose(gateway(cwd), FACTORY);
  const before = fs.readFileSync(PROPOSALS, "utf8");

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(path.join(PKG_DIR, "node_modules", ".bin", "tsx"), ["src/index.ts", "rules", ...args], {
      cwd: PKG_DIR,
      env: { ...env, ...extra },
      input: "y\n", // piped stdin: not a TTY
      encoding: "utf8",
    });

  for (const sub of ["take", "pass"]) {
    const piped = cli([sub, "factory-sdk"]);
    assert.equal(piped.status, 1, piped.stderr);
    assert.match(piped.stderr, new RegExp(`tandem rules ${sub}: refusing to write: stdin is not a terminal`));
  }
  const inClaude = cli(["take", "factory-sdk"], { CLAUDECODE: "1" });
  assert.equal(inClaude.status, 1);
  assert.match(inClaude.stderr, /inside a Claude Code session/);
  assert.equal(fs.readFileSync(PROPOSALS, "utf8"), before, "the proposal is still waiting");
  assert.equal(fs.existsSync(RULES), false, "no rule was written");

  const list = cli(["proposed"]);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout, proposedText());
  assert.match(list.stdout, /tdmcli rules take <id> saves one as a rule, tdmcli rules pass <id> dismisses one\./);
  const usage = cli(["proposed", "extra"]);
  assert.equal(usage.status, 2, "a usage error, with the help");
  assert.match(usage.stderr, /tandem rules: proposed takes no arguments\nUsage:/);
  assert.match(usage.stderr, /tdmcli rules take <id> {8}Save a proposed rule\./);

  // The functions under the command check the terminal themselves too.
  const notATerminal = () => ["stdin is not a terminal"];
  const taken = takeProposal("factory-sdk", { check: notATerminal });
  assert.equal(taken.done, false);
  assert.equal(taken.refused, "writing a rule is off here: stdin is not a terminal");
  assert.equal(passProposal("factory-sdk", { check: notATerminal }).done, false);
  assert.equal(fs.readFileSync(PROPOSALS, "utf8"), before);
  assert.equal(fs.existsSync(RULES), false);
});

test("from the terminal stub, `rules take` saves the rule and removes the proposal, after y; `rules pass` removes one and saves nothing", async () => {
  clear();
  const { cwd } = repo();
  const gw = gateway(cwd);
  await propose(gw, FACTORY);
  await propose(gw, { say: "Ask before a new env var for a key.", verdict: "ask", env: "*_API_KEY", example: "const k = process.env.OPENAI_API_KEY;", id: "env-keys", reason: "A key was read with no entry in .env.example." });
  const before = fs.readFileSync(PROPOSALS, "utf8");

  const said: string[] = [];
  const asked: string[] = [];
  const terminal = (answer: boolean) => ({
    refusals: () => [],
    confirm: async (q: string) => {
      asked.push(q);
      return answer;
    },
    out: (s: string) => void said.push(s),
  });

  // n at the question: nothing changes.
  assert.equal(await runProposedCli("take", ["factory-sdk"], process.env, terminal(false)), 1);
  assert.equal(fs.readFileSync(PROPOSALS, "utf8"), before);
  assert.equal(fs.existsSync(RULES), false);
  assert.deepEqual(asked, [`Save this rule to ${RULES}? [y/N] `]);

  // y: the rule is in the rules file, the proposal is gone, the other proposal stays.
  assert.equal(await runProposedCli("take", ["factory-sdk"], process.env, terminal(true)), 0);
  const { rules } = loadRules();
  assert.deepEqual(rules.map((r) => r.id), ["factory-sdk"]);
  assert.equal(rules[0].verdict, "deny");
  assert.deepEqual(rules[0].match, { deps: ["@anthropic-ai/sdk"], imports: ["@anthropic-ai/sdk"] });
  assert.match(rules[0].provenance?.at ?? "", /^\d{4}-\d\d-\d\d$/);
  assert.notEqual(rules[0].provenance?.by, "worker-1", "the owner saved it, not the agent");
  assert.deepEqual(readProposals().proposals.map((p) => p.rule.id), ["env-keys"]);
  assert.match(said.join(""), /Proposed rule: factory-sdk  deny  "Use the Factory SDK, not the Claude API\."/);
  assert.ok(said.join("").endsWith(`Saved rule factory-sdk to ${RULES}.\nA landing that matches it is refused with: "Use the Factory SDK, not the Claude API."\n`), said.join(""));

  // A proposal that takes the id of a rule in force is refused at propose, and nothing waits under that id.
  const sameId = await propose(gw, FACTORY);
  assert.equal(sameId.proposed, false);
  assert.equal(sameId.refusal, "invalid_input");
  assert.match(sameId.reason, /a rule with id "factory-sdk" already exists/);

  // pass: after y the proposal is gone and the rules file is as it was.
  const rulesText = fs.readFileSync(RULES, "utf8");
  assert.equal(await runProposedCli("pass", ["env-keys"], process.env, terminal(true)), 0);
  assert.deepEqual(readProposals().proposals, []);
  assert.equal(fs.readFileSync(RULES, "utf8"), rulesText);
  assert.match(said.join(""), /Dismissed proposed rule env-keys\. No rule was saved\.\n$/);
  assert.equal(proposedText(), `No proposed rules. (${PROPOSALS})\n`);

  // An id that names no proposal is an error, with nothing written.
  await assert.rejects(runProposedCli("take", ["nothing"], process.env, terminal(true)), /no proposed rule "nothing"/);
  assert.equal(fs.readFileSync(RULES, "utf8"), rulesText);
});

test("a proposals file that does not parse is left as it is", async () => {
  clear();
  const { cwd } = repo();
  fs.mkdirSync(DATA, { recursive: true });
  const broken = `{ "proposals": [ `;
  fs.writeFileSync(PROPOSALS, broken);
  const refused = await propose(gateway(cwd), FACTORY);
  assert.equal(refused.proposed, false);
  assert.equal(refused.refusal, "proposals_file_invalid");
  assert.equal(fs.readFileSync(PROPOSALS, "utf8"), broken);
  assert.deepEqual(fs.readdirSync(DATA), ["proposed-rules.json"]);
});
