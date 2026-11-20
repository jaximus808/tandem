/**
 * Ticket worktrees and landing, against a real throwaway git repo.
 * No network: these call the git layer directly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { landTicket, prepareWorkspace, vcsEnabled } from "../src/vcs.js";

const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-vcs-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  sh(cwd, "init", "-q", "-b", "main");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

const EPIC = { epicId: "epic-1234", epicTitle: "Clean history" };

async function claim(cwd: string, n: number) {
  const ws = await prepareWorkspace({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, ...EPIC });
  assert.ok(ws);
  return ws;
}

const land = (cwd: string, n: number, title: string, checkCommand?: string) =>
  landTicket({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, title, result: "why", checkCommand });

test("off unless TANDEM_VCS is set", () => {
  assert.equal(vcsEnabled({}), false);
  assert.equal(vcsEnabled({ TANDEM_VCS: "1" }), true);
});

test("many messy commits land as one commit per ticket, with no merge commits", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  const two = await claim(cwd, 2);
  assert.equal(one.integrationBranch, "tandem/clean-history");
  assert.notEqual(one.path, two.path);

  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  sh(one.path, "add", "-A");
  sh(one.path, "commit", "-q", "-m", "wip 1");
  fs.writeFileSync(path.join(one.path, "b.txt"), "b2\n");
  sh(one.path, "commit", "-qam", "wip 2");
  fs.writeFileSync(path.join(one.path, "b.test.ts"), "t\n"); // left uncommitted on purpose
  fs.writeFileSync(path.join(two.path, "c.txt"), "c\n");

  const first = await land(cwd, 1, "Add b");
  const second = await land(cwd, 2, "Add c");
  assert.equal(first.status, "landed");
  assert.equal(second.status, "landed");
  if (first.status === "landed") {
    assert.equal(first.stat.newTestFiles, 1);
    assert.match(first.patchId, /^[0-9a-f]{40}$/);
  }

  assert.equal(sh(cwd, "log", "--format=%s", "main..tandem/clean-history"), "Add c\nAdd b");
  assert.equal(sh(cwd, "log", "--merges", "--format=%s", "tandem/clean-history"), "");
  assert.equal(sh(cwd, "show", "tandem/clean-history:c.txt"), "c");
  assert.equal(sh(cwd, "status", "--porcelain"), "", "the main checkout is untouched");
});

test("a conflict is reported, and lands after the agent merges", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  const two = await claim(cwd, 2);
  fs.writeFileSync(path.join(one.path, "a.txt"), "from one\n");
  fs.writeFileSync(path.join(two.path, "a.txt"), "from two\n");
  assert.equal((await land(cwd, 1, "One")).status, "landed");

  const clash = await land(cwd, 2, "Two");
  assert.equal(clash.status, "conflict");
  if (clash.status === "conflict") assert.deepEqual(clash.files, ["a.txt"]);
  assert.equal(sh(cwd, "show", "tandem/clean-history:a.txt"), "from one");

  try {
    sh(two.path, "merge", "tandem/clean-history");
  } catch {
    /* conflict markers are expected */
  }
  fs.writeFileSync(path.join(two.path, "a.txt"), "from both\n");
  sh(two.path, "add", "-A");
  sh(two.path, "commit", "-q", "-m", "merge");
  assert.equal((await land(cwd, 2, "Two")).status, "landed");
  assert.equal(sh(cwd, "log", "--merges", "--format=%s", "tandem/clean-history"), "");
  assert.equal(sh(cwd, "show", "tandem/clean-history:a.txt"), "from both");
});

test("a failing check keeps the ticket off the branch", async () => {
  const cwd = makeRepo();
  const one = await claim(cwd, 1);
  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  const before = sh(cwd, "rev-parse", "tandem/clean-history");

  const failed = await land(cwd, 1, "Add b", "test -f missing.txt");
  assert.equal(failed.status, "check_failed");
  assert.equal(sh(cwd, "rev-parse", "tandem/clean-history"), before);

  fs.writeFileSync(path.join(one.path, "missing.txt"), "now here\n");
  assert.equal((await land(cwd, 1, "Add b", "test -f missing.txt")).status, "landed");
  assert.equal(sh(cwd, "rev-list", "--count", "main..tandem/clean-history"), "1");
});
