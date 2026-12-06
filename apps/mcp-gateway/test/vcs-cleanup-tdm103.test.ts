/**
 * TDM-103: a landed ticket's worktree and private branch are removed, an
 * unlanded sibling's are kept, TANDEM_KEEP_WORKTREES=1 keeps them, and
 * `tdmcli gc` lists and removes only worktrees whose ticket is done or gone.
 * Every repo is a throwaway temp repo; no board, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { prepareWorkspace, vcsComplete, keepWorktrees, tandemWorktrees } from "../src/vcs.js";
import { gcCandidates, runGcCli, ticketOfKey, type TicketState } from "../src/gc-cli.js";
import type { Gateway } from "../src/gateway.js";

const shTdm103 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repoTdm103() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-tdm103-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  shTdm103(cwd, "init", "-q", "-b", "main");
  shTdm103(cwd, "config", "user.email", "t@example.com");
  shTdm103(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\n");
  shTdm103(cwd, "add", "-A");
  shTdm103(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

const EPIC_TDM103 = { epicId: "epic-103", epicTitle: "Runtime" };

async function claimTdm103(cwd: string, n: number) {
  const ws = await prepareWorkspace({ cwd, taskId: `task-${n}`, ticketId: `TDM-${n}`, ...EPIC_TDM103, settings: null });
  assert.ok(ws);
  return ws;
}

/** Complete TDM-`n` through the gateway's seam from `cwd`, with `extra` in the environment. */
async function completeTdm103(cwd: string, n: number, extra: Record<string, string> = {}) {
  const gw = {
    get: async () => ({
      action: { id: `task-${n}`, ticketId: `TDM-${n}`, state: "executing", claimedBy: "me", payload: { title: `Ticket ${n}`, body: "" } },
      epic: { id: EPIC_TDM103.epicId, title: EPIC_TDM103.epicTitle },
    }),
    claimant: () => "me",
  } as unknown as Gateway;
  const saved = { ...process.env };
  const data = path.join(path.dirname(cwd), "tandem");
  Object.assign(process.env, { TANDEM_DECISIONS: path.join(data, "decisions.json"), TANDEM_VCS_REPO: cwd, TANDEM_DATA_DIR: data, ...extra });
  for (const k of ["TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP", "TANDEM_KEEP_WORKTREES", "TANDEM_LAUNCH_ID", "TANDEM_LAUNCH_HARNESS"]) {
    if (!(k in extra)) delete process.env[k];
  }
  try {
    return (await vcsComplete(gw, { id: `task-${n}`, result: "Did it." }, async () => ({ completed: true, action: { id: `task-${n}` } }))) as {
      completed?: boolean;
      landing?: { status: string };
    };
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("a landed ticket's worktree folder and wip branch are removed; an unlanded sibling's stay", async () => {
  const cwd = repoTdm103();
  const one = await claimTdm103(cwd, 1);
  const two = await claimTdm103(cwd, 2);
  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  fs.writeFileSync(path.join(two.path, "c.txt"), "c\n");
  shTdm103(two.path, "add", "-A");
  shTdm103(two.path, "commit", "-q", "-m", "wip on two");

  const out = await completeTdm103(cwd, 1);
  assert.equal(out.completed, true);
  assert.equal(out.landing?.status, "landed");
  assert.equal(shTdm103(cwd, "show", "tandem/runtime:b.txt"), "b");

  assert.equal(fs.existsSync(one.path), false, "the landed ticket's folder is gone");
  assert.equal(shTdm103(cwd, "branch", "--list", "tandem-wip/tdm-1"), "", "its wip branch is gone");
  assert.ok(!shTdm103(cwd, "worktree", "list").includes(one.path), "git lists it no more");

  assert.ok(fs.existsSync(path.join(two.path, "c.txt")), "the unlanded sibling's folder stays");
  assert.equal(shTdm103(two.path, "symbolic-ref", "--short", "HEAD"), "tandem-wip/tdm-2");
  assert.equal(shTdm103(cwd, "log", "-1", "--format=%s", "tandem-wip/tdm-2"), "wip on two", "its branch and commit stay");
});

test("TANDEM_KEEP_WORKTREES=1 keeps a landed ticket's worktree and branch", async () => {
  assert.equal(keepWorktrees({}), false);
  assert.equal(keepWorktrees({ TANDEM_KEEP_WORKTREES: "1" }), true);
  assert.equal(keepWorktrees({ TANDEM_VCS_KEEP: "1" }), true, "the older name still works");

  const cwd = repoTdm103();
  const one = await claimTdm103(cwd, 1);
  fs.writeFileSync(path.join(one.path, "b.txt"), "b\n");
  const out = await completeTdm103(cwd, 1, { TANDEM_KEEP_WORKTREES: "1" });
  assert.equal(out.landing?.status, "landed");
  assert.ok(fs.existsSync(one.path));
  assert.match(shTdm103(cwd, "branch", "--list", "tandem-wip/tdm-1"), /tandem-wip\/tdm-1$/);
});

/** A repo with four Tandem worktrees (done, gone, open, dirty-and-done) and one of the owner's own. */
async function gcFixtureTdm103() {
  const cwd = repoTdm103();
  const done = await claimTdm103(cwd, 5);
  const gone = await claimTdm103(cwd, 6);
  const open = await claimTdm103(cwd, 7);
  const dirty = await claimTdm103(cwd, 8);
  fs.writeFileSync(path.join(dirty.path, "half.txt"), "not committed\n");
  const own = path.join(path.dirname(cwd), "own");
  shTdm103(cwd, "worktree", "add", "-q", "-b", "owner-branch", own);
  const states: Record<string, string> = { "TDM-5": "done", "TDM-7": "executing", "TDM-8": "done" };
  const asked: string[] = [];
  const lookup: TicketState = async (ref) => {
    asked.push(ref);
    return states[ref] ? { state: states[ref] } : null;
  };
  return { cwd, done, gone, open, dirty, own, lookup, asked };
}

test("tandemWorktrees lists only worktrees on a tandem-wip branch, with their ticket keys", async () => {
  const f = await gcFixtureTdm103();
  const listed = await tandemWorktrees(f.cwd);
  assert.deepEqual(listed.map((w) => [w.key, w.branch, w.missing]).sort(), [
    ["tdm-5", "tandem-wip/tdm-5", false],
    ["tdm-6", "tandem-wip/tdm-6", false],
    ["tdm-7", "tandem-wip/tdm-7", false],
    ["tdm-8", "tandem-wip/tdm-8", false],
  ]);
  assert.equal(ticketOfKey("tdm-12"), "TDM-12");
  assert.equal(ticketOfKey("add-login"), undefined);
  assert.equal(ticketOfKey("task1234"), undefined);
});

test("gc --dry-run lists the done and gone tickets' folders and removes nothing", async () => {
  const f = await gcFixtureTdm103();
  const found = await gcCandidates({ repos: [f.cwd], lookup: f.lookup, size: async () => 2048 });
  assert.deepEqual(found.rows.map((r) => [r.ticket, r.why, r.path]).sort(), [
    ["TDM-5", "done", f.done.path],
    ["TDM-6", "gone", f.gone.path],
    ["TDM-8", "done", f.dirty.path],
  ]);
  assert.equal(found.kept, 1, "the open ticket's worktree is kept");

  let said = "";
  const code = await runGcCli(["--dry-run", "-C", f.cwd], { env: {}, out: (s) => (said += s), err: (s) => (said += s), lookup: f.lookup, size: async () => 1024 * 1024 });
  assert.equal(code, 0);
  assert.match(said, /^3 ticket worktrees done or gone, 3\.0 MB:\n/);
  for (const p of [f.done.path, f.gone.path, f.dirty.path]) assert.ok(said.includes(p), `${p} is listed`);
  assert.ok(!said.includes(f.open.path), "the open ticket's folder is not listed");
  assert.ok(!said.includes(f.own), "the owner's worktree is not listed");
  assert.match(said, /1 other ticket worktree kept/);
  assert.match(said, /Dry run: nothing removed\.\n$/);
  for (const p of [f.done.path, f.gone.path, f.open.path, f.dirty.path, f.own]) assert.ok(fs.existsSync(p), `${p} is still there`);
});

test("gc after y removes the done and gone worktrees and their branches, keeps the dirty one, and prints the disk reclaimed", async () => {
  const f = await gcFixtureTdm103();
  let said = "";
  let asked = "";
  const code = await runGcCli(["-C", f.cwd], {
    env: {},
    out: (s) => (said += s),
    err: (s) => (said += s),
    lookup: f.lookup,
    size: async () => 1024,
    refusals: () => [],
    confirm: async (q) => ((asked = q), true),
  });
  assert.match(asked, /\[y\/N\] $/);
  assert.equal(code, 1, "one removal was refused");
  assert.match(said, /Removed 2 worktrees, 2\.0 KB reclaimed\. 1 kept\.\n$/);
  assert.match(said, /TDM-8: kept /);

  assert.equal(fs.existsSync(f.done.path), false);
  assert.equal(fs.existsSync(f.gone.path), false);
  assert.equal(shTdm103(f.cwd, "branch", "--list", "tandem-wip/tdm-5", "tandem-wip/tdm-6"), "");
  assert.throws(() => shTdm103(f.cwd, "config", "--local", "--get-regexp", "^tandem\\.tdm-5\\."), "the ticket's record is gone");
  assert.match(shTdm103(f.cwd, "config", "--local", "--get", "tandem.tdm-7.integration"), /^tandem\/runtime$/, "an open ticket's record stays");
  assert.ok(fs.existsSync(path.join(f.dirty.path, "half.txt")), "uncommitted work is never removed");
  assert.ok(fs.existsSync(f.open.path));
  assert.ok(fs.existsSync(f.own));
  assert.equal(shTdm103(f.cwd, "rev-parse", "--abbrev-ref", "owner-branch"), "owner-branch");
});

test("gc with N removes nothing, and a process that is not the owner at a terminal is refused", async () => {
  const f = await gcFixtureTdm103();
  let said = "";
  const base = { env: {}, out: (s: string) => (said += s), err: (s: string) => (said += s), lookup: f.lookup, size: async () => 1 };
  assert.equal(await runGcCli(["-C", f.cwd], { ...base, refusals: () => [], confirm: async () => false }), 0);
  assert.match(said, /Nothing removed\.\n$/);
  said = "";
  assert.equal(await runGcCli(["-C", f.cwd], { ...base, refusals: () => ["stdin is not a terminal"], confirm: async () => assert.fail("never asked") }), 0);
  assert.match(said, /not removing: stdin is not a terminal/);
  for (const p of [f.done.path, f.gone.path]) assert.ok(fs.existsSync(p));
});

test("gc removes nothing when the board cannot be read", async () => {
  const f = await gcFixtureTdm103();
  let said = "";
  const code = await runGcCli(["-C", f.cwd], {
    env: {},
    out: (s) => (said += s),
    err: (s) => (said += s),
    lookup: async () => {
      throw new Error("connection refused");
    },
    refusals: () => [],
    confirm: async () => assert.fail("never asked"),
  });
  assert.equal(code, 3);
  assert.match(said, /could not be read, so nothing is removed: connection refused/);
  assert.ok(fs.existsSync(f.done.path));
});
