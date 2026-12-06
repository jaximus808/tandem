/**
 * One ticket, several repos: a worktree in each repo the ticket names, and a
 * landing in every one or in none. Throwaway repos under one temp folder laid
 * out like the owner's (test/multi-repo.ts); TANDEM_DATA_DIR and the rules
 * file on temp paths. The board is a fake read.
 */
import "./vcs-default.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readQuestions, vcsAfterClaim, vcsComplete, vcsProposalCheck, type MultiLanding, type RepoWorkspace } from "../src/vcs.js";
import { writeRepoSettings } from "../src/reposettings.js";
import { forgetWorkspaceCache } from "../src/workspace.js";
import type { Gateway } from "../src/gateway.js";
import { makeWorkspace, sh, tandemConfig } from "./multi-repo.js";

const EPIC = { id: "epic-1234", title: "Teleop" };

/** A board that answers one task read: this ticket, executing, claimed by "me". */
const board = (body: string, n = 1, title = `Ticket ${n}`) =>
  ({
    get: async () => ({
      action: { id: `task-${n}`, ticketId: `TDM-${n}`, state: "executing", claimedBy: "me", payload: { title, body, epicId: EPIC.id } },
      epic: EPIC,
    }),
    claimant: () => "me",
  }) as unknown as Gateway;

/** Run with the workspace folder as the launch folder and its data dir, as the gateway would. */
async function inWorkspace<T>(w: ReturnType<typeof makeWorkspace>, run: () => Promise<T>): Promise<T> {
  const cwd = process.cwd();
  const saved = { ...process.env };
  Object.assign(process.env, { TANDEM_DATA_DIR: w.env.TANDEM_DATA_DIR, TANDEM_DECISIONS: w.env.TANDEM_DECISIONS });
  delete process.env.TANDEM_VCS_REPO;
  delete process.env.TANDEM_VCS_WORKTREES;
  delete process.env.TANDEM_VCS_CHECK;
  process.chdir(w.ws);
  forgetWorkspaceCache();
  try {
    return await run();
  } finally {
    process.chdir(cwd);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const claim = (gw: Gateway) => vcsAfterClaim(gw, "task-1", undefined, process.env) as Promise<Record<string, unknown>>;

/** Complete through the seam; returns the answer and what reached the board. */
async function complete(gw: Gateway, result = "Did it.") {
  const sent: Array<Record<string, unknown>> = [];
  const out = (await vcsComplete(gw, { id: "task-1", result }, async (a) => {
    sent.push(a);
    return { completed: true, action: { id: "task-1" } };
  })) as Record<string, unknown> & { landing?: MultiLanding; _landing?: string };
  return { out, sent };
}

const tip = (repo: string, branch: string) => {
  try {
    return sh(repo, "rev-parse", `refs/heads/${branch}`);
  } catch {
    return undefined;
  }
};

/** The owner's own things in the workspace, to check nothing of his was touched. */
function ownerState(w: ReturnType<typeof makeWorkspace>) {
  return {
    mine: fs.readFileSync(path.join(w.worktrees, "fix-latency", "mine.txt"), "utf8"),
    vrBranches: sh(w.vr, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/fix-latency", "refs/heads/main"),
    larpBranches: sh(w.larp, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/grip", "refs/heads/v1.2", "refs/heads/release-0.3.x"),
    vrHead: sh(w.vr, "symbolic-ref", "--short", "HEAD"),
    larpHead: sh(w.larp, "symbolic-ref", "--short", "HEAD"),
    worktrees: fs.readdirSync(w.worktrees).sort(),
  };
}

test("a ticket naming both repos gets a worktree in each, and completing lands one commit in each with a line per repo", async () => {
  const w = makeWorkspace();
  const before = ownerState(w);
  await inWorkspace(w, async () => {
    const gw = board("Repo: VRTeleop, LARP\nTouch both.");
    const answer = await claim(gw);
    const list = answer.workspaces as RepoWorkspace[];
    assert.equal(answer.workspace, undefined, "several repos: no single `workspace`");
    assert.deepEqual(
      list.map((e) => [e.repo, e.path, e.branch, e.integrationBranch, e.base, e.managed]),
      [
        ["VRTeleop", path.join(w.ws, "VRTeleop-tandem", "TDM-1"), "tandem-wip/tdm-1", "tandem/teleop", "main", true],
        ["LARP", path.join(w.ws, "LARP-tandem", "TDM-1"), "tandem-wip/tdm-1", "tandem/teleop", "v1.2", true],
      ]
    );
    assert.match(String(answer._workspace), /This ticket touches 2 repos\. Do each repo's part in that repo's worktree and nowhere else/);
    assert.match(String(answer._workspace), /lands one commit in every repo or in none/);

    fs.writeFileSync(path.join(list[0].path!, "teleop.txt"), "vr\n");
    fs.writeFileSync(path.join(list[1].path!, "policy.txt"), "larp\n");
    const { out, sent } = await complete(gw);
    assert.equal(out.completed, true);
    assert.equal(out.landing?.status, "landed");
    const result = String(sent[0].result);
    assert.match(
      result,
      /^Did it\.\n\nVRTeleop: Landed [0-9a-f]{10} on tandem\/teleop \(1 file\(s\), \+1 -0\)\.\nVRTeleop: Worked in \S+ on branch tandem-wip\/tdm-1\.\nVRTeleop: Rules read: none in scope\.\nLARP: Landed [0-9a-f]{10} on tandem\/teleop \(1 file\(s\), \+1 -0\)\.\nLARP: Worked in \S+ on branch tandem-wip\/tdm-1\.\nLARP: Rules read: none in scope\.$/
    );
    assert.equal(sh(w.vr, "log", "--format=%s", "main..tandem/teleop"), "Ticket 1");
    assert.equal(sh(w.larp, "log", "--format=%s", "v1.2..tandem/teleop"), "Ticket 1");
    assert.equal(sh(w.larp, "show", "tandem/teleop:policy.txt"), "larp");
    // Tandem's worktrees and records are gone; the owner's things are exactly as they were.
    assert.equal(fs.existsSync(list[0].path!), false);
    assert.equal(fs.existsSync(list[1].path!), false);
    assert.deepEqual(tandemConfig(w.vr), ["tandem.epic-1234.branch tandem/teleop"]);
    assert.deepEqual(ownerState(w), before);
  });
});

test("a failing check in the second repo leaves the first repo's branch unmoved, and names the repo", async () => {
  const w = makeWorkspace();
  await inWorkspace(w, async () => {
    const gw = board("Repo: VRTeleop, LARP\nCheck LARP: `false`\nCheck: `test -f teleop.txt`");
    const list = (await claim(gw)).workspaces as RepoWorkspace[];
    fs.writeFileSync(path.join(list[0].path!, "teleop.txt"), "vr\n");
    fs.writeFileSync(path.join(list[1].path!, "policy.txt"), "larp\n");
    const vrTip = tip(w.vr, "tandem/teleop");
    const larpTip = tip(w.larp, "tandem/teleop");
    const { out, sent } = await complete(gw);
    assert.equal(out.completed, false);
    assert.equal(sent.length, 0, "the board was not told");
    assert.equal(out.landing?.status, "check_failed");
    assert.equal((out.landing as { repo: string }).repo, "LARP");
    assert.match(String(out._landing), /^Nothing landed in any repo: LARP stopped it\.[\s\S]*In LARP: The check `false` failed/);
    assert.equal(tip(w.vr, "tandem/teleop"), vrTip, "VRTeleop did not move");
    assert.equal(tip(w.larp, "tandem/teleop"), larpTip, "LARP did not move");
    assert.ok(fs.existsSync(list[0].path!) && fs.existsSync(list[1].path!), "both worktrees are kept for the retry");
  });
});

test("a deny rule scoped to one repo refuses the whole landing and names that repo", async () => {
  const w = makeWorkspace();
  fs.mkdirSync(w.data, { recursive: true });
  fs.writeFileSync(
    w.env.TANDEM_DECISIONS!,
    JSON.stringify({
      rules: [{ id: "no-claude-api", say: "Use the Factory SDK.", verdict: "deny", match: { imports: ["@anthropic-ai/sdk"] }, scope: { repos: ["LARP"] }, example: 'import Anthropic from "@anthropic-ai/sdk";' }],
    })
  );
  await inWorkspace(w, async () => {
    const gw = board("Repo: VRTeleop, LARP");
    const answer = await claim(gw);
    assert.match(String(answer._decisions), /^The owner's rules for these repos\.[\s\S]*- deny \(no-claude-api\): "Use the Factory SDK\."/, "the claim lists the rule for the repo it covers");
    const list = answer.workspaces as RepoWorkspace[];
    const code = 'import Anthropic from "@anthropic-ai/sdk";\n';
    fs.writeFileSync(path.join(list[0].path!, "client.ts"), code);
    fs.writeFileSync(path.join(list[1].path!, "client.ts"), code);
    const vrTip = tip(w.vr, "tandem/teleop");
    const { out } = await complete(gw);
    assert.equal(out.completed, false);
    assert.equal(out.landing?.status, "decision_denied");
    assert.equal((out.landing as { repo: string }).repo, "LARP");
    assert.match(String(out._landing), /In LARP: The owner's rules refuse this landing:\n- Rule no-claude-api/);
    assert.doesNotMatch(String(out._landing), /In VRTeleop/);
    assert.equal(tip(w.vr, "tandem/teleop"), vrTip, "VRTeleop did not move");
  });
});

test("at proposal in a workspace, each ticket is checked in the repos it names: a rule scoped to one repo warns and holds only there", async () => {
  const w = makeWorkspace();
  fs.mkdirSync(w.data, { recursive: true });
  fs.writeFileSync(
    w.env.TANDEM_DECISIONS!,
    JSON.stringify({
      rules: [{ id: "no-paho", say: "Use our own MQTT client.", verdict: "deny", match: { deps: ["paho-mqtt"] }, scope: { repos: ["LARP"] }, example: { file: "requirements.txt", text: "paho-mqtt==1.6.1" } }],
    })
  );
  await inWorkspace(w, async () => {
    const body = (repo: string) => `Repo: ${repo}\nAdd \`paho-mqtt\` to requirements.txt.`;
    const check = await vcsProposalCheck({ tickets: [{ title: "One", body: body("LARP") }, { title: "Two", body: body("VRTeleop") }, { title: "Three", body: "Add `paho-mqtt` to requirements.txt." }] });
    const rule = (i: number) => check?.warnings.filter((x) => x.index === i && x.source === "rule").map((x) => x.ruleId);
    assert.deepEqual(rule(0), ["no-paho"], "the ticket naming LARP gets LARP's rule");
    assert.deepEqual(rule(1), [], "a ticket naming VRTeleop does not");
    assert.deepEqual(rule(2), [], "a ticket naming no repo is checked against unscoped rules only");
    assert.ok(check?.held.has(0));
    assert.ok(check?.warnings.some((x) => x.index === 1 && x.source === "detector" && x.found === "paho-mqtt"), "the detectors read VRTeleop: a new dependency there");
  });
});

test("a new dependency in each repo parks the whole ticket with one question per repo, each recording its repo", async () => {
  const w = makeWorkspace();
  for (const [repo, branch] of [[w.vr, "main"], [w.larp, "v1.2"]] as const) {
    sh(repo, "checkout", "-q", branch);
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "x", dependencies: { react: "^18.0.0" } }, null, 2) + "\n");
    sh(repo, "add", "package.json");
    sh(repo, "commit", "-q", "-m", "package.json");
  }
  await inWorkspace(w, async () => {
    const gw = board("Repo: VRTeleop, LARP");
    const list = (await claim(gw)).workspaces as RepoWorkspace[];
    for (const e of list) {
      fs.writeFileSync(path.join(e.path!, "package.json"), JSON.stringify({ name: "x", dependencies: { react: "^18.0.0", "left-pad": "^1.3.0" } }, null, 2) + "\n");
    }
    const vrTip = tip(w.vr, "tandem/teleop");
    const { out, sent } = await complete(gw);
    assert.equal(out.completed, false);
    assert.equal(sent.length, 0);
    assert.equal(out.landing?.status, "decision");
    const open = readQuestions(process.env).questions.filter((q) => q.status === "open");
    assert.deepEqual(open.map((q) => q.repo).sort(), [w.larp, w.vr].sort());
    assert.ok(open.every((q) => /TDM-1 "Ticket 1" in (VRTeleop|LARP)/.test(q.question)), "each question says which repo");
    assert.equal(tip(w.vr, "tandem/teleop"), vrTip);

    // Asking again re-raises the same two questions, and does not resolve one repo's with the other's.
    await complete(gw);
    assert.equal(readQuestions(process.env).questions.filter((q) => q.status === "open").length, 2);
  });
});

test("when the second repo's branch moves underneath, the first is put back and the answer names the repo", async () => {
  const w = makeWorkspace();
  await inWorkspace(w, async () => {
    // The check in VRTeleop runs after both commits are built and before any branch moves: it moves LARP's branch.
    const gw = board(`Repo: VRTeleop, LARP\nCheck VRTeleop: \`git -C ${w.larp} branch -f tandem/teleop release-0.3.x\``);
    const list = (await claim(gw)).workspaces as RepoWorkspace[];
    fs.writeFileSync(path.join(list[0].path!, "teleop.txt"), "vr\n");
    fs.writeFileSync(path.join(list[1].path!, "policy.txt"), "larp\n");
    const vrTip = tip(w.vr, "tandem/teleop");
    const { out } = await complete(gw);
    assert.equal(out.completed, false);
    assert.equal(out.landing?.status, "blocked");
    assert.equal((out.landing as { repo: string }).repo, "LARP");
    const vr = out.landing!.repos.find((l) => l.repo === "VRTeleop");
    assert.equal(vr?.rolledBack, true);
    assert.equal(tip(w.vr, "tandem/teleop"), vrTip, "VRTeleop was put back");
    assert.match(String(out._landing), /tandem\/teleop in LARP moved while this ticket was landing/);
    assert.match(String(out._landing), /tandem\/teleop in VRTeleop was moved and then put back, because LARP could not land/);
  });
});

test("a ticket naming one repo touches only that one; mixed settings land each repo its own way; land: off is not managed", async () => {
  const w = makeWorkspace();
  writeRepoSettings(w.larp, { base: "release-0.3.x", land: "ticket", worktrees: w.worktrees, name: "title" }, w.env);
  await inWorkspace(w, async () => {
    // One repo, by a path.
    const one = board("Fix `VRTeleop/teleop.txt`.", 1, "Fix latency");
    const a = await claim(one);
    assert.equal((a.workspaces as RepoWorkspace[]).length, 1);
    assert.equal((a.workspace as { path: string }).path, path.join(w.ws, "VRTeleop-tandem", "TDM-1"), "one repo: the single `workspace` as today");
    assert.deepEqual(tandemConfig(w.larp), [], "LARP untouched");
    fs.writeFileSync(path.join((a.workspace as { path: string }).path, "teleop.txt"), "vr\n");
    const done = await complete(one);
    assert.equal(done.out.completed, true);
    assert.match(String(done.sent[0].result), /^Did it\.\n\nVRTeleop: Landed [0-9a-f]{10} on tandem\/teleop/);
    assert.deepEqual(tandemConfig(w.larp), []);

    // Both repos: VRTeleop on the epic branch, LARP on its own branch off its release line.
    const both = board("Repo: VRTeleop, LARP", 2, "Gripper calibration");
    const b = await claim(both);
    const list = b.workspaces as RepoWorkspace[];
    assert.deepEqual(
      list.map((e) => [e.repo, e.path, e.integrationBranch, e.base, e.notes]),
      [
        ["VRTeleop", path.join(w.ws, "VRTeleop-tandem", "TDM-2"), "tandem/teleop", "main", []],
        ["LARP", path.join(w.worktrees, "gripper-calibration"), "tandem/gripper-calibration", "release-0.3.x", ["land: ticket"]],
      ]
    );
    fs.writeFileSync(path.join(list[0].path!, "grip.txt"), "vr\n");
    fs.writeFileSync(path.join(list[1].path!, "grip.txt"), "larp\n");
    const two = await complete(both);
    assert.equal(two.out.completed, true);
    assert.equal(sh(w.larp, "rev-parse", "tandem/gripper-calibration^"), sh(w.larp, "rev-parse", "release-0.3.x"));
    assert.match(String(two.sent[0].result), /LARP: Landed [0-9a-f]{10} on tandem\/gripper-calibration .*It is this ticket's own branch/);
    assert.equal(sh(w.vr, "log", "--format=%s", "main..tandem/teleop"), "Gripper calibration\nFix latency");

    // land: off: no worktree there, named as not managed.
    writeRepoSettings(w.larp, { land: "off" }, w.env);
    const off = await claim(board("Repo: VRTeleop, LARP", 3));
    const entries = off.workspaces as RepoWorkspace[];
    assert.deepEqual(entries.map((e) => [e.repo, e.managed, e.notes]), [["VRTeleop", true, []], ["LARP", false, ["not managed (land: off)"]]]);
    assert.match(String(off._workspace), /LARP is not managed by Tandem \(land: off\)/);
  });
});

test("a ticket whose repos cannot be determined gets no worktree, and completes on the board with that said", async () => {
  const w = makeWorkspace();
  await inWorkspace(w, async () => {
    const gw = board("Make the robot faster.");
    const answer = await claim(gw);
    assert.deepEqual(answer.workspaces, []);
    assert.match(String(answer._workspace), /No worktree was made: .*tell the human or the planner it needs a `Repo:` line/);
    assert.deepEqual([tandemConfig(w.vr), tandemConfig(w.larp)], [[], []]);
    const { out, sent } = await complete(gw);
    assert.equal(out.completed, true);
    assert.match(String(sent[0].result), /^Did it\.\n\nNothing landed: The ticket does not say which repo it touches/);
  });
});

test("inside one repo nothing changes: a Repo: line naming another repo is ignored and the answer has no `workspaces`", async () => {
  const w = makeWorkspace();
  await inWorkspace(w, async () => {
    process.chdir(w.vr);
    const answer = await claim(board("Repo: LARP"));
    assert.equal((answer.workspace as { path: string }).path, path.join(w.ws, "VRTeleop-tandem", "TDM-1"));
    assert.equal("workspaces" in answer, false);
    assert.deepEqual(tandemConfig(w.larp), []);
  });
});

test("a list of worktrees, one per repo: each is adopted in its repo, uncommitted work blocks the whole landing, and both stay after it", async () => {
  const w = makeWorkspace();
  const vrOwn = path.join(w.worktrees, "grip-vr");
  sh(w.vr, "worktree", "add", "-q", "-b", "grip-vr", vrOwn);
  await inWorkspace(w, async () => {
    const gw = board("Repo: VRTeleop, LARP");
    const stray = path.join(w.ws, "nowhere");
    const answer = (await vcsAfterClaim(gw, "task-1", [vrOwn, stray], process.env)) as Record<string, unknown>;
    const list = answer.workspaces as RepoWorkspace[];
    assert.deepEqual(
      list.map((e) => [e.repo, e.path, e.adopted ?? false, e.notes]),
      [
        ["VRTeleop", vrOwn, true, ["adopted"]],
        ["LARP", path.join(w.ws, "LARP-tandem", "TDM-1"), false, []],
      ]
    );
    assert.match(String(answer._workspace), /nowhere is not a worktree of a repo this ticket touches, so it was not adopted\./);

    fs.writeFileSync(path.join(vrOwn, "grip.txt"), "vr\n");
    fs.writeFileSync(path.join(list[1].path!, "grip.txt"), "larp\n");
    const blocked = await complete(gw);
    assert.equal(blocked.out.landing?.status, "blocked");
    assert.equal((blocked.out.landing as { repo: string }).repo, "VRTeleop");
    assert.match(String(blocked.out._landing), /In VRTeleop: .*grip-vr has uncommitted changes\. It is your own worktree/);
    assert.equal(tip(w.larp, "tandem/teleop"), sh(w.larp, "rev-parse", "v1.2"), "LARP did not move");

    sh(vrOwn, "add", "-A");
    sh(vrOwn, "commit", "-q", "-m", "grip");
    const head = sh(vrOwn, "rev-parse", "HEAD");
    const { out } = await complete(gw);
    assert.equal(out.completed, true);
    assert.equal(sh(w.vr, "show", "tandem/teleop:grip.txt"), "vr");
    assert.equal(sh(w.larp, "show", "tandem/teleop:grip.txt"), "larp");
    assert.equal(sh(vrOwn, "rev-parse", "grip-vr"), head, "the adopted branch did not move");
    assert.equal(sh(vrOwn, "status", "--porcelain"), "", "the adopted worktree is clean and still there");
    assert.equal(fs.existsSync(list[1].path!), false, "Tandem's own LARP worktree was removed");
  });
});
