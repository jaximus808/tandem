/**
 * TDM-121: a new epic's branch starts from the epic branch its tickets wait on.
 * A real throwaway git repo and a board held in memory: claims and completions
 * go through vcsAfterClaim and vcsComplete as the facade calls them.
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

function stackedRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-stacked-")));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  sh(cwd, "init", "-q", "-b", "main");
  sh(cwd, "config", "user.email", "t@example.com");
  sh(cwd, "config", "user.name", "T");
  fs.writeFileSync(path.join(cwd, "base.txt"), "base\n");
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", "base");
  return cwd;
}

type Row = {
  id: string;
  ticketId: string;
  state: string;
  claimedBy?: string;
  result?: string;
  payload: { title: string; body: string; epicId: string };
};

const EPICS: Record<string, string> = { "epic-aaaa": "A", "epic-bbbb": "B", "epic-cccc": "C" };

/** A board in memory: the task read, the task list, and what completions write back. */
function stackedBoard() {
  const rows = new Map<string, Row>();
  let listReads = 0;
  const gw = {
    get: async (url: string) => {
      if (url.startsWith("/api/canvas/actions?")) {
        listReads++;
        return { actions: [...rows.values()] };
      }
      const id = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
      const row = rows.get(id);
      if (!row) throw new Error(`no task ${id}`);
      return { action: row, epic: { id: row.payload.epicId, title: EPICS[row.payload.epicId] } };
    },
    claimant: () => "me",
  } as unknown as Gateway;
  const add = (n: number, epicId: string, body = "") =>
    rows.set(`task-${n}`, { id: `task-${n}`, ticketId: `TDM-${n}`, state: "approved", payload: { title: `Ticket ${n}`, body, epicId } });
  return { gw, rows, add, listReads: () => listReads };
}

const envFor = (cwd: string) => ({
  ...process.env,
  TANDEM_VCS_REPO: cwd,
  TANDEM_DATA_DIR: path.join(path.dirname(cwd), "tandem"),
  TANDEM_DECISIONS: path.join(path.dirname(cwd), "tandem", "decisions.json"),
});

type Claimed = { workspace?: { path: string; integrationBranch: string; stackedOn?: string; note?: string }; _workspace?: string };

async function claimTicket(board: ReturnType<typeof stackedBoard>, cwd: string, n: number): Promise<Claimed> {
  const row = board.rows.get(`task-${n}`)!;
  row.state = "executing";
  row.claimedBy = "me";
  const out = (await vcsAfterClaim(board.gw, `task-${n}`, "new", envFor(cwd))) as Claimed;
  assert.ok(out.workspace?.path, `TDM-${n} got a worktree: ${out._workspace}`);
  return out;
}

/** Commit a file in the ticket's worktree and complete it; the board keeps the result, as the server does. */
async function landFile(board: ReturnType<typeof stackedBoard>, cwd: string, n: number, wt: string, file: string) {
  fs.writeFileSync(path.join(wt, file), `${file}\n`);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-q", "-m", `wip ${n}`);
  const saved = { ...process.env };
  Object.assign(process.env, envFor(cwd));
  for (const k of ["TANDEM_VCS_WORKTREES", "TANDEM_VCS_CHECK", "TANDEM_VCS_KEEP", "TANDEM_KEEP_WORKTREES"]) delete process.env[k];
  try {
    const out = (await vcsComplete(board.gw, { id: `task-${n}`, result: `Added ${file}.` }, async (a) => {
      const row = board.rows.get(`task-${n}`)!;
      row.state = "done";
      row.result = String(a.result);
      return { completed: true, action: { id: `task-${n}` } };
    })) as { completed?: boolean; landing?: { status: string } };
    assert.equal(out.landing?.status, "landed", `TDM-${n} landed`);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("epic B's first ticket, After: a done ticket of epic A, starts on A's branch and lands on top of it", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-bbbb", "Build on A's file.\n\nAfter: TDM-1");

  const a = await claimTicket(board, cwd, 1);
  assert.equal(a.workspace?.integrationBranch, "tandem/a");
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  assert.equal(sh(cwd, "show", "tandem/a:a.txt"), "a.txt");
  const aTip = sh(cwd, "rev-parse", "tandem/a");

  const b = await claimTicket(board, cwd, 2);
  assert.equal(b.workspace?.integrationBranch, "tandem/b");
  assert.equal(b.workspace?.stackedOn, "tandem/a");
  assert.equal(fs.readFileSync(path.join(b.workspace!.path, "a.txt"), "utf8"), "a.txt\n", "A's file is in B's worktree");
  assert.match(String(b._workspace), /tandem\/b starts from tandem\/a, where the tickets this one waits on landed\./);

  await landFile(board, cwd, 2, b.workspace!.path, "b.txt");
  assert.equal(sh(cwd, "rev-parse", "tandem/b^"), aTip, "B's commit sits on top of A's");
  assert.equal(sh(cwd, "log", "--format=%s", "main..tandem/b"), "Ticket 2\nTicket 1");
  assert.equal(sh(cwd, "rev-parse", "tandem/a"), aTip, "A's branch did not move");
});

test("an existing epic branch is never moved, and the board is not read for it", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-bbbb");
  board.add(3, "epic-bbbb", "After: TDM-1");

  const a = await claimTicket(board, cwd, 1);
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  await claimTicket(board, cwd, 2);
  const bTip = sh(cwd, "rev-parse", "tandem/b");
  assert.equal(bTip, sh(cwd, "rev-parse", "main"), "B's first ticket names nothing, so B starts at the base");

  const reads = board.listReads();
  const three = await claimTicket(board, cwd, 3);
  assert.equal(three.workspace?.stackedOn, undefined);
  assert.equal(sh(cwd, "rev-parse", "tandem/b"), bTip, "tandem/b stays where it was");
  assert.equal(fs.existsSync(path.join(three.workspace!.path, "a.txt")), false);
  assert.equal(board.listReads(), reads, "no board read when the epic's branch already exists");
});

test("dependencies on two diverging branches start at the base, with one line naming them", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-cccc");
  board.add(3, "epic-bbbb", "After: TDM-1, TDM-2");

  const a = await claimTicket(board, cwd, 1);
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  const c = await claimTicket(board, cwd, 2);
  await landFile(board, cwd, 2, c.workspace!.path, "c.txt");

  const b = await claimTicket(board, cwd, 3);
  assert.equal(b.workspace?.integrationBranch, "tandem/b");
  assert.equal(b.workspace?.stackedOn, undefined);
  assert.equal(sh(cwd, "rev-parse", "tandem/b"), sh(cwd, "rev-parse", "main"), "B starts at the base");
  assert.equal(fs.existsSync(path.join(b.workspace!.path, "a.txt")), false);
  assert.equal(fs.existsSync(path.join(b.workspace!.path, "c.txt")), false);
  assert.equal(
    b.workspace?.note,
    "This ticket waits on work landed on tandem/a (TDM-1) and tandem/c (TDM-2). Those branches have diverged, " +
      "so its epic's branch starts at the base and none of that work is in this worktree."
  );
  assert.ok(String(b._workspace).endsWith(` ${b.workspace?.note}`), "the claim answer carries the line");
});

test("two dependencies where one branch holds the other start on the one that holds both", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-cccc", "After: TDM-1");
  board.add(3, "epic-bbbb", "After: TDM-1, TDM-2");

  const a = await claimTicket(board, cwd, 1);
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  const c = await claimTicket(board, cwd, 2);
  assert.equal(c.workspace?.stackedOn, "tandem/a");
  await landFile(board, cwd, 2, c.workspace!.path, "c.txt");

  const b = await claimTicket(board, cwd, 3);
  assert.equal(b.workspace?.stackedOn, "tandem/c");
  assert.equal(b.workspace?.note, undefined);
  assert.ok(fs.existsSync(path.join(b.workspace!.path, "a.txt")) && fs.existsSync(path.join(b.workspace!.path, "c.txt")));
});

test("a ticket with no After: line starts its epic at the base and reads no board", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-bbbb");

  const a = await claimTicket(board, cwd, 1);
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  const b = await claimTicket(board, cwd, 2);
  assert.equal(b.workspace?.integrationBranch, "tandem/b");
  assert.equal(b.workspace?.stackedOn, undefined);
  assert.equal(b.workspace?.note, undefined);
  assert.equal(sh(cwd, "rev-parse", "tandem/b"), sh(cwd, "rev-parse", "main"));
  assert.equal(fs.existsSync(path.join(b.workspace!.path, "a.txt")), false);
  assert.equal(board.listReads(), 0);
});

test("a dependency whose result names no landing is found by its epic's branch in the git config", async () => {
  const cwd = stackedRepo();
  const board = stackedBoard();
  board.add(1, "epic-aaaa");
  board.add(2, "epic-bbbb", "After: TDM-1");

  const a = await claimTicket(board, cwd, 1);
  await landFile(board, cwd, 1, a.workspace!.path, "a.txt");
  board.rows.get("task-1")!.result = "Added a.txt.";

  const b = await claimTicket(board, cwd, 2);
  assert.equal(b.workspace?.stackedOn, "tandem/a");
  assert.ok(fs.existsSync(path.join(b.workspace!.path, "a.txt")));
});
