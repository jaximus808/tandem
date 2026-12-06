/**
 * Claim and landing follow the repo's settings (repos.json). Real throwaway
 * git repos under the system temp dir, TANDEM_DATA_DIR and the rules file on
 * temp paths; no network. These call the git layer directly, plus the claim
 * seam with a fake board read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { landTicket, prepareWorkspace, removeWorkspace, SettingsClaimError, vcsAfterClaim, type Landing } from "../src/vcs.js";
import { writeRepoSettings, type RepoSettings } from "../src/reposettings.js";
import type { Gateway } from "../src/gateway.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const tryGit = (cwd: string, ...args: string[]) => {
  try {
    return sh(cwd, ...args);
  } catch {
    return undefined;
  }
};

/** A repo checked out on v1.2, with release-0.3.x one commit ahead and not checked out. */
function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-vcs-settings-")));
  const cwd = path.join(root, "larp");
  fs.mkdirSync(cwd);
  sh(cwd, "init", "-q", "-b", "v1.2");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "base");
  sh(cwd, "branch", "release-0.3.x");
  sh(cwd, "checkout", "-q", "release-0.3.x");
  fs.writeFileSync(path.join(cwd, "release.txt"), "0.3\n");
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "release line");
  sh(cwd, "checkout", "-q", "v1.2");
  const env = {
    ...process.env,
    TANDEM_DATA_DIR: path.join(root, "data"),
    TANDEM_DECISIONS: path.join(root, "data", "decisions.json"),
    TANDEM_VCS_WORKTREES: "",
  };
  return { root, cwd, env };
}

const EPIC = { epicId: "epic-1234", epicTitle: "Teleop" };

const claim = (cwd: string, n: number, settings: RepoSettings | null | undefined, env: NodeJS.ProcessEnv, title = `Ticket ${n}`) =>
  prepareWorkspace({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title, ...EPIC, ...(settings !== undefined ? { settings } : {}), env });

const land = (cwd: string, n: number, env: NodeJS.ProcessEnv, title = `Ticket ${n}`, checkCommand?: string) =>
  landTicket({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title, result: "why", checkCommand, env });

const landed = (l: Landing) => {
  assert.equal(l.status, "landed", JSON.stringify(l));
  return l as Extract<Landing, { status: "landed" }>;
};

const tandemConfig = (cwd: string) => (tryGit(cwd, "config", "--local", "--get-regexp", "^tandem\\.") ?? "").split("\n").filter(Boolean);

test("base: the epic branch starts at the base branch's tip, nothing is checked out or moved, and the landing says how far the base moved on", async () => {
  const { cwd, env } = makeRepo();
  const s: RepoSettings = { base: "release-0.3.x" };
  const releaseTip = sh(cwd, "rev-parse", "release-0.3.x");

  const ws = await claim(cwd, 1, s, env);
  assert.ok(ws);
  assert.equal(ws.settings?.base, "release-0.3.x");
  assert.ok(fs.existsSync(path.join(ws.path, "release.txt")), "the worktree is on the release line");
  fs.writeFileSync(path.join(ws.path, "b.txt"), "b\n");
  const one = landed(await land(cwd, 1, env));
  assert.equal(sh(cwd, "rev-parse", `${one.sha}^`), releaseTip, "the landed commit's parent is the base tip");
  assert.equal(sh(cwd, "symbolic-ref", "--short", "HEAD"), "v1.2", "the main checkout stays where it was");
  assert.equal(sh(cwd, "rev-parse", "release-0.3.x"), releaseTip, "the base branch did not move");
  assert.equal(one.notes, undefined);

  // The base line moves on; the next landing is not rebased and says so.
  sh(cwd, "branch", "-f", "release-0.3.x", sh(cwd, "commit-tree", `${releaseTip}^{tree}`, "-p", releaseTip, "-m", "hotfix"));
  const ws2 = await claim(cwd, 2, s, env);
  fs.writeFileSync(path.join(ws2!.path, "c.txt"), "c\n");
  const two = landed(await land(cwd, 2, env));
  assert.equal(sh(cwd, "rev-parse", `${two.sha}^`), one.sha);
  assert.deepEqual(two.notes, [{ kind: "settings", text: "tandem/teleop is 1 commit(s) behind release-0.3.x; nothing was rebased" }]);
});

test("base: a branch that does not exist at claim makes no worktree and creates nothing", async () => {
  const { cwd, root, env } = makeRepo();
  await assert.rejects(claim(cwd, 1, { base: "release-0.4.x" }, env), (e: unknown) => e instanceof SettingsClaimError && /base branch release-0\.4\.x/.test(e.message));
  assert.deepEqual(tandemConfig(cwd), []);
  assert.equal(sh(cwd, "branch", "--list", "tandem*"), "");
  assert.equal(fs.existsSync(path.join(root, "larp-tandem")), false);
});

test("worktrees + name: title: <folder>/<slug>, the ticket key on a clash, and only Tandem's own worktrees and branches are removed", async () => {
  const { cwd, root, env } = makeRepo();
  const folder = path.join(root, "worktrees");
  fs.mkdirSync(folder);
  // The owner's own: two worktrees of this repo (one named as a ticket's title
  // slugs) and a plain folder.
  sh(cwd, "worktree", "add", "-q", "-b", "fix-teleop-latency", path.join(folder, "fix-teleop-latency"));
  sh(cwd, "worktree", "add", "-q", "-b", "owner-grip", path.join(folder, "grip-tuning"));
  fs.writeFileSync(path.join(folder, "fix-teleop-latency", "mine.txt"), "uncommitted\n");
  fs.mkdirSync(path.join(folder, "notes"));
  fs.writeFileSync(path.join(folder, "notes", "todo.md"), "x\n");
  const ownerHeads = ["fix-teleop-latency", "owner-grip"].map((b) => sh(cwd, "rev-parse", b));
  const s: RepoSettings = { worktrees: folder, name: "title" };

  const one = await claim(cwd, 1, s, env, "Add gripper calibration");
  const two = await claim(cwd, 2, s, env, "Add gripper calibration");
  const three = await claim(cwd, 3, s, env, "Fix teleop latency");
  assert.equal(one?.path, path.join(folder, "add-gripper-calibration"));
  assert.equal(one?.branch, "tandem-wip/add-gripper-calibration");
  assert.equal(two?.path, path.join(folder, "add-gripper-calibration-tdm-2"));
  assert.equal(three?.path, path.join(folder, "fix-teleop-latency-tdm-3"), "the owner's worktree of that name is not reused");
  assert.equal(three?.branch, "tandem-wip/fix-teleop-latency-tdm-3");

  // Both names taken: no worktree, nothing touched.
  fs.mkdirSync(path.join(folder, "notes-tdm-4"));
  await assert.rejects(claim(cwd, 4, s, env, "Notes"), SettingsClaimError);

  for (const [n, ws, title] of [[1, one, "Add gripper calibration"], [2, two, "Add gripper calibration"], [3, three, "Fix teleop latency"]] as const) {
    fs.writeFileSync(path.join(ws!.path, `t${n}.txt`), `${n}\n`);
    landed(await land(cwd, n, env, title));
    await removeWorkspace(cwd, { taskId: `task-${n}`, ticketId: `TDM-${n}` }, env);
  }

  assert.deepEqual(fs.readdirSync(folder).sort(), ["fix-teleop-latency", "grip-tuning", "notes", "notes-tdm-4"], "only Tandem's worktrees went");
  assert.equal(fs.readFileSync(path.join(folder, "fix-teleop-latency", "mine.txt"), "utf8"), "uncommitted\n");
  assert.equal(fs.readFileSync(path.join(folder, "notes", "todo.md"), "utf8"), "x\n");
  assert.deepEqual(["fix-teleop-latency", "owner-grip"].map((b) => sh(cwd, "rev-parse", b)), ownerHeads, "the owner's branches did not move");
  const listed = sh(cwd, "worktree", "list", "--porcelain");
  assert.match(listed, /branch refs\/heads\/fix-teleop-latency/);
  assert.match(listed, /branch refs\/heads\/owner-grip/);
  assert.equal(sh(cwd, "branch", "--list", "tandem-wip/*"), "", "Tandem's private branches went");
  assert.equal(sh(cwd, "log", "--format=%s", "v1.2..tandem/teleop"), "Fix teleop latency\nAdd gripper calibration\nAdd gripper calibration");
  assert.deepEqual(tandemConfig(cwd).filter((l) => !l.startsWith("tandem.epic-1234.")), [], "no record left behind");
});

test("land: ticket: one commit on tandem/<name> off the base, no epic branch, branch kept and named with its push command; a reopen adds a commit on top", async () => {
  const { cwd, root, env } = makeRepo();
  const s: RepoSettings = { base: "release-0.3.x", worktrees: path.join(root, "worktrees"), name: "title", land: "ticket" };
  const title = "Calibrate the gripper";
  const ws = await claim(cwd, 1, s, env, title);
  assert.equal(ws?.integrationBranch, "tandem/calibrate-the-gripper");
  fs.writeFileSync(path.join(ws!.path, "g.txt"), "g\n");
  const first = landed(await land(cwd, 1, env, title));
  assert.equal(first.branch, "tandem/calibrate-the-gripper");
  assert.equal(first.land, "ticket");
  assert.equal(first.push, `git -C ${cwd} push -u origin tandem/calibrate-the-gripper`);
  assert.equal(sh(cwd, "rev-list", "--count", "release-0.3.x..tandem/calibrate-the-gripper"), "1");
  assert.equal(tryGit(cwd, "rev-parse", "--verify", "--quiet", "refs/heads/tandem/teleop"), undefined, "no epic branch");
  await removeWorkspace(cwd, { taskId: "task-1", ticketId: "TDM-1" }, env);
  assert.equal(fs.existsSync(ws!.path), false, "the worktree is removed");
  assert.equal(sh(cwd, "rev-parse", "tandem/calibrate-the-gripper"), first.sha, "the branch is kept");

  // Reopened and claimed again: same branch, a second commit on top.
  const again = await claim(cwd, 1, s, env, title);
  assert.equal(again?.integrationBranch, "tandem/calibrate-the-gripper");
  assert.equal(again?.path, ws!.path);
  fs.writeFileSync(path.join(again!.path, "g.txt"), "g2\n");
  const second = landed(await land(cwd, 1, env, title));
  assert.equal(sh(cwd, "rev-parse", `${second.sha}^`), first.sha);
  await removeWorkspace(cwd, { taskId: "task-1", ticketId: "TDM-1" }, env);
  assert.equal(sh(cwd, "rev-list", "--count", "release-0.3.x..tandem/calibrate-the-gripper"), "2");

  // A ticket whose branch name is already the owner's gets the key appended.
  sh(cwd, "branch", "tandem/tune-it", "v1.2");
  assert.equal((await claim(cwd, 2, s, env, "Tune it"))?.integrationBranch, "tandem/tune-it-tdm-2");
  assert.equal(sh(cwd, "rev-parse", "tandem/tune-it"), sh(cwd, "rev-parse", "v1.2"));
});

test("land: off creates nothing, at claim or through the claim seam", async () => {
  const { cwd, root, env } = makeRepo();
  assert.equal(await claim(cwd, 1, { land: "off" }, env), null);
  writeRepoSettings(cwd, { land: "off" }, env);
  const gw = { get: async () => ({ action: { id: "task-2", ticketId: "TDM-2", payload: { title: "T" } } }) } as unknown as Gateway;
  assert.deepEqual(await vcsAfterClaim(gw, "task-2", undefined, { ...env, TANDEM_VCS_REPO: cwd }), {});
  assert.deepEqual(tandemConfig(cwd), []);
  assert.equal(sh(cwd, "branch", "--list", "tandem*"), "");
  assert.deepEqual(fs.readdirSync(root).sort(), ["data", "larp"]);
});

test("check: none lands a ticket whose Check fails; a command replaces it; gate: off lands what a deny rule refuses and says so; a ticket lands under the settings it was claimed with", async () => {
  const { cwd, env } = makeRepo();
  fs.mkdirSync(path.dirname(env.TANDEM_DECISIONS), { recursive: true });
  fs.writeFileSync(
    env.TANDEM_DECISIONS,
    JSON.stringify({ rules: [{ id: "no-secret", say: "No secret file.", verdict: "deny", match: { paths: ["secret.txt"] }, example: "secret.txt" }] })
  );
  writeRepoSettings(cwd, { check: "none" }, env);
  const one = await claim(cwd, 1, undefined, env);
  writeRepoSettings(cwd, { check: "test -f nope.txt" }, env);
  const two = await claim(cwd, 2, undefined, env);
  writeRepoSettings(cwd, { gate: "off" }, env);
  const three = await claim(cwd, 3, undefined, env);
  writeRepoSettings(cwd, {}, env); // changed again before anything lands: the claims keep theirs

  fs.writeFileSync(path.join(one!.path, "b.txt"), "b\n");
  const l1 = landed(await land(cwd, 1, env, "Ticket 1", "false"));
  assert.equal(l1.check, undefined);
  assert.deepEqual(l1.notes, [{ kind: "settings", text: "check: none for this repo (repos.json), so `false` did not run" }]);

  fs.writeFileSync(path.join(two!.path, "c.txt"), "c\n");
  const l2 = await land(cwd, 2, env, "Ticket 2", "true");
  assert.equal(l2.status, "check_failed");
  if (l2.status === "check_failed") assert.equal(l2.check.command, "test -f nope.txt");

  fs.writeFileSync(path.join(three!.path, "secret.txt"), "s\n");
  const l3 = landed(await land(cwd, 3, env));
  assert.deepEqual(l3.notes, [{ kind: "settings", text: "the decision gate is off for this repo (repos.json): no rule or detector was run" }]);

  // The same change claimed with no settings is refused by the rule.
  const four = await claim(cwd, 4, undefined, env);
  fs.writeFileSync(path.join(four!.path, "secret.txt"), "s4\n");
  assert.equal((await land(cwd, 4, env)).status, "decision_denied");
});

test("the claim seam: the answer names the line and the settings; a malformed settings file keeps the claim and makes nothing", async () => {
  const { cwd, root, env } = makeRepo();
  const seamEnv = { ...env, TANDEM_VCS_REPO: cwd };
  const gw = { get: async () => ({ action: { id: "task-1", ticketId: "TDM-1", payload: { title: "T" } }, epic: { id: "epic-1234", title: "Teleop" } }) } as unknown as Gateway;
  writeRepoSettings(cwd, { base: "release-0.3.x", land: "ticket" }, env);
  const out = await vcsAfterClaim(gw, "task-1", undefined, seamEnv);
  assert.match(String(out._workspace), /one commit on tandem\/tdm-1\. It builds on release-0\.3\.x\. tandem\/tdm-1 is this ticket's own branch/);
  assert.deepEqual((out.workspace as { settings?: RepoSettings }).settings, { base: "release-0.3.x", land: "ticket" });

  const other = makeRepo();
  fs.mkdirSync(path.dirname(other.env.TANDEM_DECISIONS), { recursive: true });
  fs.writeFileSync(path.join(other.env.TANDEM_DATA_DIR!, "repos.json"), "{ nope");
  const bad = await vcsAfterClaim(gw, "task-1", undefined, { ...other.env, TANDEM_VCS_REPO: other.cwd });
  assert.match(String(bad._workspace), /repo settings file cannot be used: .*not valid JSON.*No worktree was made/);
  assert.deepEqual(tandemConfig(other.cwd), []);
  assert.deepEqual(fs.readdirSync(other.root).sort(), ["data", "larp"]);
  void root;
});

test("no settings: a repo with no entry, or no file, gives today's results exactly", async () => {
  const runs = [];
  for (const mode of ["legacy", "other-entry", "no-file"] as const) {
    const { cwd, root, env } = makeRepo();
    if (mode === "other-entry") writeRepoSettings(path.join(root, "elsewhere"), { land: "off" }, env);
    const ws = await claim(cwd, 1, mode === "legacy" ? null : undefined, env);
    fs.writeFileSync(path.join(ws!.path, "b.txt"), "b\n");
    const l = landed(await land(cwd, 1, env, "Ticket 1", "test -f b.txt"));
    const config = tandemConfig(cwd);
    await removeWorkspace(cwd, { taskId: "task-1", ticketId: "TDM-1" }, env);
    const rel = (p: string) => path.relative(root, p);
    runs.push({
      ws: { ...ws, path: rel(ws!.path) },
      landing: {
        ...l,
        sha: "",
        previousTip: "",
        patchId: "",
        // The check's time and the worktree's folder differ run to run (TDM-88).
        ...(l.check ? { check: { ...l.check, durationMs: 0 } } : {}),
        ...(l.worktree ? { worktree: { ...l.worktree, path: rel(l.worktree.path) } } : {}),
      },
      config,
      after: { config: tandemConfig(cwd), branches: sh(cwd, "branch", "--format=%(refname:short)"), dirs: fs.readdirSync(root).filter((d) => d !== "data").sort() },
      message: sh(cwd, "log", "-1", "--format=%B", "tandem/teleop"),
    });
  }
  assert.deepEqual(runs[1], runs[0]);
  assert.deepEqual(runs[2], runs[0]);
  assert.deepEqual(runs[0].ws, { path: "larp-tandem/TDM-1", branch: "tandem-wip/tdm-1", integrationBranch: "tandem/teleop", reused: false });
});
