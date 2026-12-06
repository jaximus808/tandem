/**
 * TDM-106: a ticket with a Check line is never done on no_changes.
 *
 * Seen in TDM-94's real run: a worker's edit was refused by its harness, it
 * reported the work done, and task_complete marked the ticket done with landing
 * `no_changes` although its check would fail. With nothing to land, the check
 * now runs on the landing branch's tree as it is.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { vcsAfterClaim, vcsComplete } from "../src/vcs.js";
import type { Gateway } from "../src/gateway.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeRepo(text: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm106-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  sh(cwd, "init", "-q", "-b", "main");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "notes.txt"), text);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

const CHECK = "grep -q 'the thing is done' notes.txt";
const WITH_CHECK = `Write the line.\nCheck: \`${CHECK}\``;

const gateway = (body: string) =>
  ({
    get: async () => ({
      action: { id: "task-106", ticketId: "TDM-106", state: "executing", claimedBy: "me", payload: { title: "Write the line", body } },
    }),
    claimant: () => "me",
  }) as unknown as Gateway;

async function inRepo<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, {
    TANDEM_VCS: "1",
    TANDEM_VCS_REPO: cwd,
    TANDEM_DATA_DIR: path.join(path.dirname(cwd), "tandem"),
    TANDEM_DECISIONS: path.join(path.dirname(cwd), "tandem", "decisions.json"),
  });
  for (const k of ["TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP", "TANDEM_VCS_CHECK_TIMEOUT_MS"]) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/** Claim with a fresh worktree, change nothing, complete. `sent` is what reached the board. */
async function claimAndComplete(cwd: string, body: string) {
  const claimed = await inRepo(cwd, () => vcsAfterClaim(gateway(body), "task-106", "new"));
  const wt = (claimed.workspace as { path?: string } | undefined)?.path;
  assert.ok(wt, `the claim made a worktree: ${JSON.stringify(claimed)}`);
  const sent: Array<Record<string, unknown>> = [];
  const out = (await inRepo(cwd, () =>
    vcsComplete(gateway(body), { id: "task-106", result: "Did it." }, async (a) => {
      sent.push(a);
      return { completed: true, action: { id: "task-106" } };
    })
  )) as Record<string, unknown> & {
    landing?: { status: string; unchanged?: boolean; check?: { command: string; exitCode: number; output: string } };
    _landing?: string;
  };
  return { out, sent, wt };
}

test("TDM-106: no change and a check that fails on the branch: completed false, check_failed, not done", async () => {
  const cwd = makeRepo("nothing yet\n");
  const { out, sent, wt } = await claimAndComplete(cwd, WITH_CHECK);
  assert.equal(out.completed, false);
  assert.equal(out.landing?.status, "check_failed");
  assert.equal(out.landing?.unchanged, true);
  assert.equal(out.landing?.check?.command, CHECK);
  assert.notEqual(out.landing?.check?.exitCode, 0);
  assert.equal(typeof out.landing?.check?.output, "string");
  assert.match(String(out._landing), /^Not done: .* has no change over tandem\/loose, and the ticket's check `grep -q 'the thing is done' notes\.txt` fails there/);
  assert.match(String(out._landing), /the work this ticket asks for was not done/);
  assert.deepEqual(sent, [], "nothing reached the board: the task is not done");
  assert.ok(fs.existsSync(wt), "the worktree is left for the work");
});

test("TDM-106: no change and a check that passes on the branch: done, no_changes, the check recorded", async () => {
  const cwd = makeRepo("the thing is done\n");
  const { out, sent, wt } = await claimAndComplete(cwd, WITH_CHECK);
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "no_changes");
  assert.equal(out.landing?.check?.command, CHECK);
  assert.equal(out.landing?.check?.exitCode, 0);
  assert.equal(sent.length, 1);
  assert.match(
    String(sent[0].result),
    /^Did it\.\n\nNo code change landed: the ticket's worktree \(.*\) matches tandem\/loose\. The check `grep -q 'the thing is done' notes\.txt` passed on tandem\/loose with no change\.$/
  );
  assert.equal(fs.existsSync(wt), false, "the worktree is removed, as after any completion");
});

test("TDM-106: no change and no check: done, no_changes, as before", async () => {
  const cwd = makeRepo("nothing yet\n");
  const { out, sent } = await claimAndComplete(cwd, "Write the line.");
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "no_changes");
  assert.equal(out.landing?.check, undefined);
  assert.equal(sent.length, 1);
  assert.match(String(sent[0].result), /^Did it\.\n\nNo code change landed: the ticket's worktree \(.*\) matches tandem\/loose\.$/);
});
