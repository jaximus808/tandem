/**
 * A throwaway workspace laid out like the owner's: a plain folder holding two
 * repos and a `worktrees/` folder of unrelated worktrees. Under the system temp
 * dir, with TANDEM_DATA_DIR and the rules file on temp paths too.
 *
 *   <ws>/VRTeleop   on main
 *   <ws>/LARP       checked out on v1.2; development is on release-0.3.x, one
 *                   commit ahead and not checked out
 *   <ws>/worktrees/ the owner's own worktrees of both repos, one with
 *                   uncommitted work
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { forgetWorkspaceCache } from "../src/workspace.js";

export const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export function gitRepo(dir: string, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, "init", "-q", "-b", branch);
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "T");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "base");
  return dir;
}

export function makeWorkspace(prefix = "tandem-multi-") {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const vr = gitRepo(path.join(ws, "VRTeleop"));
  const larp = gitRepo(path.join(ws, "LARP"), "v1.2");
  sh(larp, "checkout", "-q", "-b", "release-0.3.x");
  fs.writeFileSync(path.join(larp, "release.txt"), "0.3\n");
  sh(larp, "add", "-A");
  sh(larp, "commit", "-q", "-m", "release line");
  sh(larp, "checkout", "-q", "v1.2");
  const worktrees = path.join(ws, "worktrees");
  sh(vr, "worktree", "add", "-q", "-b", "fix-latency", path.join(worktrees, "fix-latency"));
  sh(larp, "worktree", "add", "-q", "-b", "grip", path.join(worktrees, "grip"));
  fs.writeFileSync(path.join(worktrees, "fix-latency", "mine.txt"), "uncommitted\n");
  const data = path.join(path.dirname(ws), `${path.basename(ws)}-data`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TANDEM_DATA_DIR: data,
    TANDEM_DECISIONS: path.join(data, "decisions.json"),
    TANDEM_VCS_REPO: "",
    TANDEM_VCS_WORKTREES: "",
  };
  forgetWorkspaceCache();
  return { ws, vr, larp, worktrees, data, env };
}

/** Every `tandem.*` entry of a repo's local git config. */
export const tandemConfig = (cwd: string) => {
  try {
    return sh(cwd, "config", "--local", "--get-regexp", "^tandem\\.").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
