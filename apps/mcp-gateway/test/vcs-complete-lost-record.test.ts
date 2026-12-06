/**
 * TDM-89: task_complete never marks a ticket done past its worktree commit.
 *
 * Seen on TDM-77: three claims in the same second, and the gateway's write of
 * `tandem.tdm-77.integration` lost git's config lock. The record of a claim is
 * that git config entry (there is no other copy, in memory or elsewhere), so
 * "the record cleared" here is that entry unset. The claim and the completion
 * go through the same seams the facade calls.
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

const EPIC_89 = { id: "epic-89", title: "Rules from agents" };
const EPIC_BRANCH_89 = "tandem/rules-from-agents";

function makeRepo89() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm89-")));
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

/** A gateway that answers the task read the seams make, for TDM-`n` claimed by "me". */
const gateway89 = (n: number) =>
  ({
    get: async () => ({
      action: { id: `task-${n}`, ticketId: `TDM-${n}`, state: "executing", claimedBy: "me", payload: { title: `Ticket ${n}`, body: "", epicId: EPIC_89.id } },
      epic: EPIC_89,
    }),
    claimant: () => "me",
  }) as unknown as Gateway;

/** Run `fn` with the gateway's environment pointed at `cwd`, and put it back after. */
async function inRepo89<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, {
    TANDEM_VCS: "1",
    TANDEM_VCS_REPO: cwd,
    TANDEM_DATA_DIR: path.join(path.dirname(cwd), "tandem"),
    TANDEM_DECISIONS: path.join(path.dirname(cwd), "tandem", "decisions.json"),
  });
  for (const k of ["TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP"]) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/** task_claim's VCS half with `workspace: "new"`, as TDM-77's worker claimed. Returns the worktree path. */
async function claim89(cwd: string, n: number): Promise<string> {
  const out = await inRepo89(cwd, () => vcsAfterClaim(gateway89(n), `task-${n}`, "new"));
  const ws = out.workspace as { path?: string; error?: string } | undefined;
  assert.ok(ws?.path, `the claim made a worktree: ${JSON.stringify(out)}`);
  return ws.path;
}

/** task_complete through the seam; `sent` is what reached the board (empty: the task is not done). */
async function complete89(cwd: string, n: number) {
  const sent: Array<Record<string, unknown>> = [];
  const out = (await inRepo89(cwd, () =>
    vcsComplete(gateway89(n), { id: `task-${n}`, result: "Did it." }, async (a) => {
      sent.push(a);
      return { completed: true, action: { id: `task-${n}` } };
    })
  )) as Record<string, unknown> & { landing?: { status: string; unlanded?: string; missing?: string }; _landing?: string };
  return { out, sent };
}

function commitIn89(wt: string, file: string) {
  fs.writeFileSync(path.join(wt, file), `${file}\n`);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-q", "-m", `TDM: ${file}`);
}

const clearRecord89 = (cwd: string, n: number) => sh(cwd, "config", "--local", "--unset", `tandem.tdm-${n}.integration`);

test("TDM-89: a claim, a commit, the record cleared: task_complete lands the commit on the epic branch", async () => {
  const cwd = makeRepo89();
  const wt = await claim89(cwd, 77);
  assert.equal(sh(cwd, "config", "--local", "--get", "tandem.epic-89.branch"), EPIC_BRANCH_89);
  commitIn89(wt, "rules.txt");
  clearRecord89(cwd, 77);

  const { out, sent } = await complete89(cwd, 77);
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "landed");
  assert.equal(sh(cwd, "show", `${EPIC_BRANCH_89}:rules.txt`), "rules.txt");
  assert.equal(sent.length, 1, "the board was told once, after the landing");
  assert.match(String(sent[0].result), /^Did it\.\n\nLanded [0-9a-f]{10} on tandem\/rules-from-agents /);
  assert.equal(fs.existsSync(wt), false, "the worktree is removed, as after any landing");
  assert.equal(sh(cwd, "branch", "--list", "tandem-wip/*"), "");
});

test("TDM-89: with the record cleared and the worktree moved, task_complete finds it in git's worktree list and lands from it", async () => {
  const cwd = makeRepo89();
  const wt = await claim89(cwd, 5);
  commitIn89(wt, "moved.txt");
  clearRecord89(cwd, 5);
  const elsewhere = path.join(path.dirname(cwd), "elsewhere", "tdm-5");
  fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
  sh(cwd, "worktree", "move", wt, elsewhere);

  const { out, sent } = await complete89(cwd, 5);
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "landed");
  assert.equal(sh(cwd, "show", `${EPIC_BRANCH_89}:moved.txt`), "moved.txt");
  assert.match(String(sent[0].result), new RegExp(`- record: this ticket's worktree was not at ${wt}; it landed from ${elsewhere}, which has tandem-wip/tdm-5 checked out`));
  assert.equal(fs.existsSync(elsewhere), false, "the worktree it landed from is removed");
  assert.equal(sh(cwd, "branch", "--list", "tandem-wip/*"), "");
});

test("TDM-89: a commit on the ticket's branch and no worktree to be found: completed false, the task is not done", async () => {
  const cwd = makeRepo89();
  const wt = await claim89(cwd, 6);
  commitIn89(wt, "kept.txt");
  const work = sh(wt, "rev-parse", "HEAD");
  const tip = sh(cwd, "rev-parse", EPIC_BRANCH_89);
  sh(cwd, "worktree", "remove", "--force", wt);

  const { out, sent } = await complete89(cwd, 6);
  assert.equal(out.completed, false);
  assert.equal(out.landing?.status, "no_workspace");
  assert.equal(out.landing?.unlanded, "tandem-wip/tdm-6");
  assert.match(String(out._landing), /^Nothing landed and the ticket is still executing: tandem-wip\/tdm-6 holds commits of this ticket that are not on its landing branch/);
  assert.deepEqual(sent, [], "nothing reached the board: the task is not done");
  assert.equal(sh(cwd, "rev-parse", EPIC_BRANCH_89), tip, "the epic branch did not move");
  assert.equal(sh(cwd, "rev-parse", "tandem-wip/tdm-6"), work, "the work is left where it is");
});

test("TDM-89: the record cleared as well: still completed false while the branch holds the work", async () => {
  const cwd = makeRepo89();
  const wt = await claim89(cwd, 7);
  commitIn89(wt, "kept.txt");
  clearRecord89(cwd, 7);
  sh(cwd, "worktree", "remove", "--force", wt);

  const { out, sent } = await complete89(cwd, 7);
  assert.equal(out.completed, false);
  assert.equal(out.landing?.unlanded, "tandem-wip/tdm-7");
  assert.deepEqual(sent, []);
});

test("TDM-89: no worktree and the ticket's branch already on the epic branch: completes as before", async () => {
  const cwd = makeRepo89();
  const wt = await claim89(cwd, 8);
  clearRecord89(cwd, 8);
  sh(cwd, "worktree", "remove", "--force", wt);

  const { out, sent } = await complete89(cwd, 8);
  assert.deepEqual(out, { completed: true, action: { id: "task-8" } });
  assert.deepEqual(sent, [{ id: "task-8", result: "Did it." }]);
});
