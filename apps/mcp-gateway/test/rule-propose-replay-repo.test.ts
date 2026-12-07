/**
 * TDM-131: `rule_propose` replays a rule over the repo it names, not over the
 * gateway's folder. Two throwaway git repos, the gateway in the first (alpha);
 * only the second (beta) has a commit the rule catches. No network; the data
 * dir is a temp dir, so ~/.tandem is never read or written.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-replay-repo-")));
process.env.TANDEM_DATA_DIR = path.join(ROOT, "tandem");
delete process.env.TANDEM_DECISIONS;

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { proposalsPath, readProposals } from "../src/proposals.js";

const DATA = process.env.TANDEM_DATA_DIR!;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const manifest = (deps: Record<string, string>) => JSON.stringify({ name: "app", dependencies: deps }, null, 2) + "\n";

/** A git repo named `name` with one commit per entry; returns its folder and each commit's short sha. */
function replayRepo(name: string, commits: [string, Record<string, string>][]): { cwd: string; shas: string[] } {
  const cwd = path.join(fs.mkdtempSync(path.join(ROOT, "repo-")), name);
  fs.mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  const shas = commits.map(([msg, files]) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), text);
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
    return git(cwd, "rev-parse", "--short", "HEAD");
  });
  return { cwd, shas };
}

// alpha (the gateway's folder): 2 commits, none the rule catches. beta: 3, the second adds the SDK.
const alpha = replayRepo("alpha", [
  ["base", { "package.json": manifest({ react: "^18.0.0" }) }],
  ["Add a readme", { "README.md": "Alpha.\n" }],
]);
const beta = replayRepo("beta", [
  ["base", { "package.json": manifest({ react: "^18.0.0" }) }],
  ["Add the agent", { "package.json": manifest({ react: "^18.0.0", "@anthropic-ai/sdk": "^0.30.0" }), "src/agent.ts": 'import Anthropic from "@anthropic-ai/sdk";\n' }],
  ["Add a readme", { "README.md": "Beta.\n" }],
]);
const betaOnly = beta.shas[1];
/** A folder that is not a git checkout. */
const plain = fs.mkdtempSync(path.join(ROOT, "plain-"));

const gw = new Gateway({ apiUrl: "http://api.test", projectDir: alpha.cwd });
gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "worker-1", agentId: "agent-1" }));
const propose = (args: Record<string, unknown>) => handleFacadeTool(gw, "rule_propose", args) as Promise<any>;

const SDK = {
  say: "Use the Factory SDK, not the Claude API.",
  verdict: "deny",
  import: "@anthropic-ai/sdk",
  example: 'import Anthropic from "@anthropic-ai/sdk";',
  reason: 'The owner said: "we use the Factory SDK here, never the Claude API".',
};
const stored = (id: string) => readProposals().proposals.find((p) => p.rule.id === id)!;

test("the test's files are in its own data dir", () => {
  assert.equal(path.dirname(proposalsPath()), DATA);
});

test("a rule naming the second repo replays the second's commits, and tellHuman names the second", async () => {
  const answer = await propose({ ...SDK, id: "sdk-beta", repo: beta.cwd });
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.deepEqual(answer.rule.scope, { repos: [beta.cwd] });

  assert.equal(answer.replay.repo, beta.cwd);
  assert.equal(answer.replay.scanned, 3, "beta's 3 commits, not alpha's 2");
  assert.equal(answer.replay.caught, 1);
  assert.deepEqual(answer.replay.newest.map((h: any) => `${h.sha}:${h.subject}`), [`${betaOnly}:Add the agent`], "a commit only beta has is counted");
  assert.equal(answer.noReplay, undefined);
  assert.match(answer.tellHuman, /\(sdk-beta\)\. 1 of all 3 commits of beta would have been refused\. It is not in force/);
  assert.doesNotMatch(answer.tellHuman, /alpha/);

  assert.deepEqual(stored("sdk-beta").replay, answer.replay, "the proposal keeps the same replay");
});

test("no `repo`: the rule is replayed over the gateway's folder, as before", async () => {
  const answer = await propose({ ...SDK, id: "sdk-everywhere" });
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.equal(answer.rule.scope, undefined);
  assert.equal(answer.replay.repo, alpha.cwd);
  assert.equal(answer.replay.scanned, 2);
  assert.equal(answer.replay.caught, 0);
  assert.match(answer.tellHuman, /\(sdk-everywhere\)\. None of all 2 commits of alpha would have been refused\. /);
});

test("a named folder that is not a git checkout: no replay, and noReplay says that folder is not a git repo", async () => {
  const answer = await propose({ ...SDK, id: "sdk-plain", repo: plain });
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.equal(answer.replay, undefined, "not replayed over the gateway's folder instead");
  assert.equal(answer.replays, undefined);
  assert.equal(answer.noReplay, `${plain} is not in a git repo, so there is no history to replay`);
  assert.match(answer.tellHuman, new RegExp(`\\(sdk-plain\\)\\. No replay: ${plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not in a git repo, so there is no history to replay\\. It is not in force`));
  assert.doesNotMatch(answer.tellHuman, /alpha/);
  assert.equal(stored("sdk-plain").replay, undefined);
  assert.equal(stored("sdk-plain").noReplay, answer.noReplay);
});

test("several repos: each checkout is replayed, the sentence gives the count per repo, and a folder that is not one is named", async () => {
  const answer = await propose({ ...SDK, id: "sdk-both", repo: [alpha.cwd, beta.cwd, plain] });
  assert.equal(answer.proposed, true, JSON.stringify(answer));
  assert.equal(answer.replay, undefined);
  assert.deepEqual(
    answer.replays.map((r: any) => `${r.repo}:${r.scanned}:${r.caught}`),
    [`${alpha.cwd}:2:0`, `${beta.cwd}:3:1`]
  );
  assert.equal(answer.replays[1].newest[0].sha, betaOnly);
  assert.equal(answer.noReplay, `${plain} is not in a git repo, so there is no history to replay`);
  assert.match(answer.tellHuman, /\(sdk-both\)\. None of all 2 commits of alpha and 1 of all 3 commits of beta would have been refused\. No replay: .+ is not in a git repo/);
  assert.deepEqual(stored("sdk-both").replays, answer.replays);
});

test("a repo given by name is replayed only when it names the gateway's own repo: a name is not a folder", async () => {
  const own = await propose({ ...SDK, id: "sdk-alpha-name", repo: "alpha" });
  assert.equal(own.proposed, true, JSON.stringify(own));
  assert.equal(own.replay.repo, alpha.cwd);

  const other = await propose({ ...SDK, id: "sdk-beta-name", repo: "beta" });
  assert.equal(other.proposed, true, JSON.stringify(other));
  assert.equal(other.replay, undefined);
  assert.equal(other.noReplay, "beta is a repo name, not a folder, so there is no history to replay; `repo` takes its path");
});
