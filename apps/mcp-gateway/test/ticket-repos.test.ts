/**
 * Which repos a ticket touches (ticket-repos.ts): the `Repo:` line, paths,
 * per-repo checks, and the proposal warning in a workspace of several repos.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { handleTool } from "../src/tools.js";
import { repoHandoffStep, ticketCheck, ticketRepos } from "../src/ticket-repos.js";
import { makeWorkspace } from "./multi-repo.js";

const TWO = [
  { name: "LARP", root: "/w/LARP", mainRoot: "/w/LARP" },
  { name: "VRTeleop", root: "/w/VRTeleop", mainRoot: "/w/VRTeleop" },
];
const ONE = [TWO[1]];
const names = (r: ReturnType<typeof ticketRepos>) => r.repos.map((x) => x.name);

test("a Repo: line with two names resolves both, in its order, ignoring case and markdown", () => {
  for (const line of ["Repo: VRTeleop, LARP", "**Repo:** `vrteleop` and `larp`", "- repos: VRTeleop; LARP/ (the policy)"]) {
    const r = ticketRepos(`Do the thing.\n${line}\nCheck: \`make\``, TWO);
    assert.deepEqual(names(r), ["VRTeleop", "LARP"], line);
    assert.deepEqual(r.problems, [], line);
    assert.equal(r.repos[0].how, "stated");
    assert.equal(r.repos[0].lineNo, 2);
    assert.equal(r.repos[0].line, line);
  }
});

test("without a Repo: line, a path starting with a repo's folder names it, and the line is reported", () => {
  const body = "The gripper drifts.\nFix `LARP/larp/policy.py` and update the docs.\nCheck: `pytest`";
  const r = ticketRepos(body, TWO);
  assert.deepEqual(names(r), ["LARP"]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(
    { how: r.repos[0].how, lineNo: r.repos[0].lineNo, line: r.repos[0].line, path: r.repos[0].path },
    { how: "inferred", lineNo: 2, line: "Fix `LARP/larp/policy.py` and update the docs.", path: "LARP/larp/policy.py" }
  );
  // A bare folder in prose, and an absolute path under the repo's root, count too.
  assert.deepEqual(names(ticketRepos("Touches VRTeleop/ and /w/LARP/x.py.", TWO)), ["VRTeleop", "LARP"]);
});

test("words and paths that are not a repo's own path infer nothing", () => {
  for (const body of [
    "LARP needs a faster loop.",
    "See src/LARP/notes.md.",
    "https://github.com/someone/LARP/issues/4",
    "Rename my-LARP/x and ~/LARP/y.",
    "Repo:",
  ]) {
    const r = ticketRepos(body, TWO);
    assert.deepEqual(names(r), [], body);
    assert.equal(r.problems.length, 1, body);
  }
});

test("a name that is no repo is a problem naming the real ones", () => {
  const r = ticketRepos("Repo: VRTeleop, Larpp", TWO);
  assert.deepEqual(names(r), ["VRTeleop"]);
  assert.deepEqual(r.problems, ['`Repo: VRTeleop, Larpp` (line 1) names "Larpp", which is not a repo in this workspace. Its repos: LARP, VRTeleop.']);
});

test("a ticket naming nothing is a problem with two repos, and the one repo with one", () => {
  const two = ticketRepos("Make it faster.", TWO);
  assert.deepEqual(names(two), []);
  assert.match(two.problems[0], /no `Repo:` line and no path starting with a repo's folder name\. This workspace's repos: LARP, VRTeleop\./);
  assert.match(repoHandoffStep("Make it faster.", TWO) ?? "", /tell the human or the planner it needs a `Repo:` line/);
  assert.equal(repoHandoffStep("Repo: LARP", TWO), undefined);

  for (const body of ["Make it faster.", "Repo: LARP", "Repo: VRTeleop"]) {
    const one = ticketRepos(body, ONE);
    assert.deepEqual(names(one), ["VRTeleop"], body);
    assert.equal(one.repos[0].how, "only");
    assert.deepEqual(one.problems, [], body);
  }
  assert.deepEqual(ticketRepos("Repo: LARP", []), { repos: [], problems: [] });
});

test("Check LARP: is LARP's check and the plain Check: is every other repo's", () => {
  const body = "Repo: VRTeleop, LARP\n**Check larp:** `pytest -q tests/test_policy.py`\nCheck: `make test`";
  const r = ticketRepos(body, TWO);
  const by = Object.fromEntries(r.repos.map((x) => [x.name, [x.check, x.checkFrom]]));
  assert.deepEqual(by, { VRTeleop: ["make test", "ticket"], LARP: ["pytest -q tests/test_policy.py", "repo"] });
  assert.equal(ticketCheck("Check LARP: `pytest`", "VRTeleop"), undefined, "no plain line: no check for the other repo");
});

test("proposing in a workspace of several repos warns on a ticket that names none, and refuses nothing", async () => {
  const { ws, env } = makeWorkspace();
  process.env.TANDEM_DATA_DIR = env.TANDEM_DATA_DIR;
  process.env.TANDEM_DECISIONS = env.TANDEM_DECISIONS;
  delete process.env.TANDEM_VCS_REPO;
  const cwd = process.cwd();
  process.chdir(ws);
  const real = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") return json({ token: "t", canvasId: "c", canvasName: "C", canvasCode: "TESTCODE" });
    if (url.pathname === "/api/canvas/actions/batch" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      return json({ actions: body.actions.map((a: { payload: unknown }, i: number) => ({ id: `t-${i}`, ticketId: `TDM-${i + 1}`, state: "proposed", payload: a.payload })) });
    }
    return json({ error: "not here" }, 404);
  }) as typeof globalThis.fetch;
  try {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    await handleTool(gw, "canvas_connect", { code: "TESTCODE", role: "planner", name: "p" });
    const out = (await handleFacadeTool(gw, "task_propose", {
      tasks: [
        { title: "Faster loop", body: "Make it faster." },
        { title: "Gripper", body: "Repo: LARP, VRTeleop" },
        { title: "Typo", body: "Repo: Larpp" },
      ],
    })) as { actions: unknown[]; repoWarnings?: Array<{ ticketId: string; problems: string[] }>; _repoWarnings?: string };
    assert.equal(out.actions.length, 3, "every ticket was proposed");
    assert.deepEqual(out.repoWarnings?.map((w) => w.ticketId), ["TDM-1", "TDM-3"]);
    assert.match(out.repoWarnings?.[1].problems[0] ?? "", /"Larpp", which is not a repo in this workspace\. Its repos: LARP, VRTeleop\./);
    assert.match(out._repoWarnings ?? "", /holds 2 repos \(LARP, VRTeleop\)/);
  } finally {
    globalThis.fetch = real;
    process.chdir(cwd);
  }
});
