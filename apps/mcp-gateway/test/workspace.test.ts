/**
 * A workspace finds the repos inside it. Real throwaway git repos under the
 * system temp dir; no network, no server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { forgetWorkspaceCache, repoFor, reposText, workspaceOf, workspaceRepos } from "../src/workspace.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repo(dir: string, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", branch);
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "T");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "base");
  return dir;
}

/**
 * A plain folder holding two repos (one on a second branch), a linked worktree
 * of the first, a bare repo, an empty repo, a dot-folder repo and a
 * node_modules repo.
 */
function northstar() {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-workspace-")));
  const vr = repo(path.join(ws, "VRTeleop"));
  const larp = repo(path.join(ws, "larp"));
  sh(larp, "checkout", "-q", "-b", "release-0.3.x");
  sh(vr, "worktree", "add", "-q", "-b", "fix-x", path.join(ws, "worktrees", "fix-x"));
  sh(vr, "worktree", "add", "-q", "-b", "fix-y", path.join(ws, "fix-y"));
  fs.mkdirSync(path.join(ws, "shared.git"));
  sh(path.join(ws, "shared.git"), "init", "-q", "--bare");
  fs.mkdirSync(path.join(ws, "empty"));
  sh(path.join(ws, "empty"), "init", "-q");
  repo(path.join(ws, ".hidden"));
  repo(path.join(ws, "node_modules"));
  fs.mkdirSync(path.join(ws, "notes"));
  forgetWorkspaceCache();
  return { ws, vr, larp };
}

const noForce = { ...process.env, TANDEM_VCS_REPO: "" };

test("a folder that is a repo yields that one repo, from anywhere inside it and from its worktree", () => {
  const { vr, ws } = northstar();
  fs.mkdirSync(path.join(vr, "src"));
  for (const dir of [vr, path.join(vr, "src")]) {
    assert.deepEqual(workspaceRepos(dir, noForce), [{ name: "VRTeleop", root: vr, mainRoot: vr, branch: "main" }]);
  }
  const wt = path.join(ws, "worktrees", "fix-x");
  assert.deepEqual(workspaceRepos(wt, noForce), [{ name: "VRTeleop", root: wt, mainRoot: vr, branch: "fix-x" }]);
});

test("a plain folder yields exactly its repos: no worktree, bare, empty, dot or node_modules repo", () => {
  const { ws, vr, larp } = northstar();
  assert.deepEqual(workspaceRepos(ws, noForce), [
    { name: "larp", root: larp, mainRoot: larp, branch: "release-0.3.x" },
    { name: "VRTeleop", root: vr, mainRoot: vr, branch: "main" },
  ]);
});

test("a repo is found by name ignoring case, and by path", () => {
  const { ws, vr, larp } = northstar();
  assert.equal(repoFor(ws, "vrteleop", noForce)?.root, vr);
  assert.equal(repoFor(ws, "LARP", noForce)?.root, larp);
  assert.equal(repoFor(ws, "./larp", noForce)?.root, larp);
  assert.equal(repoFor(ws, path.join(vr, "a.txt"), noForce)?.root, vr);
  assert.equal(repoFor(ws, "empty", noForce), undefined);
  assert.equal(repoFor(ws, "shared.git", noForce), undefined);
});

test("TANDEM_VCS_REPO wins: it is the whole workspace", () => {
  const { ws, larp } = northstar();
  const env = { ...process.env, TANDEM_VCS_REPO: larp };
  assert.deepEqual(workspaceRepos(ws, env).map((r) => r.name), ["larp"]);
  assert.equal(repoFor(ws, "VRTeleop", env), undefined);
  assert.deepEqual(workspaceRepos(ws, { ...process.env, TANDEM_VCS_REPO: ws }), [], "a plain folder named there is no repo, as today");
});

test("repos prints both, one line each: name, path, branch", () => {
  const { ws, vr, larp } = northstar();
  assert.equal(
    reposText(ws, noForce),
    `larp      ${larp}      release-0.3.x\nVRTeleop  ${vr}  main\n`
  );
  assert.match(reposText(path.join(ws, "notes"), noForce), /^No git repos with a commit in /);
});

test("the nearest workspace of a repo, a folder inside it and a worktree is the folder holding the repos", () => {
  const { ws, vr } = northstar();
  fs.mkdirSync(path.join(vr, "src"));
  for (const dir of [ws, vr, path.join(vr, "src"), path.join(ws, "worktrees", "fix-x"), path.join(ws, "notes")]) {
    const at = workspaceOf(dir);
    assert.equal(at?.root, ws, dir);
    assert.equal(at?.kind, "folder");
    assert.deepEqual(at?.repos.map((r) => r.name), ["larp", "VRTeleop"]);
  }
});

test("a scan is cached: a repo made right after is not seen until the cache is dropped", () => {
  const { ws } = northstar();
  assert.equal(workspaceRepos(ws, noForce).length, 2);
  repo(path.join(ws, "third"));
  assert.equal(workspaceRepos(ws, noForce).length, 2);
  forgetWorkspaceCache();
  assert.equal(workspaceRepos(ws, noForce).length, 3);
});
