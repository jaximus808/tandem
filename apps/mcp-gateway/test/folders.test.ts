/**
 * folders.json: the gateway's local note of which folder each board is used
 * from, read by the pane at startup. Every test points TANDEM_DATA_DIR at a temp
 * dir, so the real ~/.tandem is never read or written. No network: the one
 * connect test answers the auth handshake from a stub fetch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway } from "../src/gateway.js";
import { handleTool } from "../src/tools.js";
import { boardsForFolder, folderChain, folderRootSync, foldersPath, forgetBoardInFolder, readFolders, recordBoardUse, settleBoardNotes } from "../src/folders.js";

/** A temp data dir plus a git repo with one commit; os.tmpdir() is a symlink on macOS. */
function foldersFixtureTdm40() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-folders-"));
  const env = { TANDEM_DATA_DIR: path.join(base, "data") };
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  return { base, env, repo, git, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test("a connect from a repo records the repo root, code and name", async () => {
  const f = foldersFixtureTdm40();
  const saved = { data: process.env.TANDEM_DATA_DIR, repo: process.env.TANDEM_VCS_REPO };
  const realFetch = globalThis.fetch;
  process.env.TANDEM_DATA_DIR = f.env.TANDEM_DATA_DIR;
  process.env.TANDEM_VCS_REPO = f.repo;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ token: "jwt", canvasId: "canvas-1", canvasName: "Test Canvas", canvasCode: "TESTCODE" }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as typeof globalThis.fetch;
  try {
    await handleTool(new Gateway({ apiUrl: "http://api.test" }), "canvas_connect", { code: "TESTCODE" });
    await settleBoardNotes();
    const boards = readFolders(f.env);
    assert.equal(boards.length, 1);
    assert.equal(boards[0].root, fs.realpathSync(f.repo));
    assert.equal(boards[0].code, "TESTCODE");
    assert.equal(boards[0].name, "Test Canvas");
    assert.ok(!Number.isNaN(Date.parse(boards[0].lastUsed)));
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of [["TANDEM_DATA_DIR", saved.data], ["TANDEM_VCS_REPO", saved.repo]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    f.cleanup();
  }
});

test("a second board from the same repo gives two entries, newest first; a repeat updates in place", async () => {
  const f = foldersFixtureTdm40();
  try {
    await recordBoardUse({ code: "AAAA1111", name: "first", dir: f.repo, now: new Date("2026-11-01T00:00:00Z") }, f.env);
    await recordBoardUse({ code: "BBBB2222", name: "second", dir: f.repo, now: new Date("2026-11-02T00:00:00Z") }, f.env);
    assert.deepEqual(boardsForFolder(f.repo, f.env).map((b) => b.code), ["BBBB2222", "AAAA1111"]);

    await recordBoardUse({ code: "AAAA1111", name: "renamed", dir: f.repo, now: new Date("2026-11-03T00:00:00Z") }, f.env);
    const boards = boardsForFolder(f.repo, f.env);
    assert.deepEqual(boards.map((b) => [b.code, b.name]), [["AAAA1111", "renamed"], ["BBBB2222", "second"]]);
    assert.equal(readFolders(f.env).length, 2);
  } finally {
    f.cleanup();
  }
});

test("a connect from a worktree lands under the main checkout, and the worktree finds it", async () => {
  const f = foldersFixtureTdm40();
  try {
    const wt = path.join(f.base, "elsewhere-wt");
    f.git(f.repo, "worktree", "add", "-q", wt);
    await recordBoardUse({ code: "WTWT3333", name: "wt", dir: wt }, f.env);
    assert.deepEqual(readFolders(f.env).map((b) => b.root), [fs.realpathSync(f.repo)]);
    assert.deepEqual(boardsForFolder(wt, f.env).map((b) => b.code), ["WTWT3333"]);
  } finally {
    f.cleanup();
  }
});

test("a subfolder finds its root's boards; an unrelated folder finds none", async () => {
  const f = foldersFixtureTdm40();
  try {
    const plain = path.join(f.base, "plain"); // not a repo: the folder itself is the root
    fs.mkdirSync(path.join(plain, "a", "b"), { recursive: true });
    fs.mkdirSync(path.join(f.repo, "src", "deep"), { recursive: true });
    await recordBoardUse({ code: "PLAN4444", dir: plain }, f.env);
    await recordBoardUse({ code: "REPO5555", dir: f.repo }, f.env);
    assert.deepEqual(boardsForFolder(path.join(plain, "a", "b"), f.env).map((b) => b.code), ["PLAN4444"]);
    assert.deepEqual(boardsForFolder(path.join(f.repo, "src", "deep"), f.env).map((b) => b.code), ["REPO5555"]);
    fs.mkdirSync(path.join(f.base, "plainer"));
    assert.deepEqual(boardsForFolder(path.join(f.base, "plainer"), f.env), []);
  } finally {
    f.cleanup();
  }
});

test("a malformed folders.json is left untouched and treated as empty", async () => {
  const f = foldersFixtureTdm40();
  try {
    const file = foldersPath(f.env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    assert.equal(await recordBoardUse({ code: "MALF6666", dir: f.repo }, f.env), null);
    assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
    assert.deepEqual(boardsForFolder(f.repo, f.env), []);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["folders.json"], "no temp file left behind");
  } finally {
    f.cleanup();
  }
});

test("forgetting drops this folder's entry for that board and nothing else; a subfolder records against its repo root", async () => {
  const f = foldersFixtureTdm40();
  try {
    const other = path.join(f.base, "other");
    fs.mkdirSync(other);
    fs.mkdirSync(path.join(f.repo, "apps", "web"), { recursive: true });
    const sub = path.join(f.repo, "apps", "web");
    assert.equal(folderRootSync(sub), fs.realpathSync(f.repo), "a use from a subfolder names the repo root");
    await recordBoardUse({ code: "SHOP1111", name: "Shop", dir: sub }, f.env);
    await recordBoardUse({ code: "DOCS2222", name: "Docs", dir: f.repo }, f.env);
    await recordBoardUse({ code: "SHOP1111", name: "Shop", dir: other }, f.env);
    assert.equal(forgetBoardInFolder("shop1111", folderRootSync(sub), f.env), 1);
    assert.deepEqual(boardsForFolder(f.repo, f.env).map((b) => b.code), ["DOCS2222"]);
    assert.deepEqual(boardsForFolder(other, f.env).map((b) => b.code), ["SHOP1111"], "still the other folder's");
    assert.equal(forgetBoardInFolder("SHOP1111", f.repo, f.env), 0, "nothing left to forget here");
  } finally {
    f.cleanup();
  }
});

/**
 * The owner's layout: a plain workspace folder holding two repos and a
 * `worktrees/` folder with a linked worktree of the first, inside a plain
 * folder that stands for the home folder.
 */
function workspaceFixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-folders-ws-")));
  const env = { TANDEM_DATA_DIR: path.join(base, "data") };
  const ws = path.join(base, "northstar");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
  const repoA = path.join(ws, "repoA");
  const repoB = path.join(ws, "repoB");
  for (const r of [repoA, repoB]) {
    fs.mkdirSync(path.join(r, "src"), { recursive: true });
    git(r, "init", "-q");
    git(r, "commit", "-q", "--allow-empty", "-m", "init");
  }
  fs.mkdirSync(path.join(ws, "worktrees"));
  const wt = path.join(ws, "worktrees", "a-feature");
  git(repoA, "worktree", "add", "-q", "-b", "a-feature", wt);
  return { base, env, ws, repoA, repoB, wt, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test("a folder has its own boards, then those of the folders above it up to its workspace, and none past it; a linked worktree has its repo's and the workspace's", async () => {
  const f = workspaceFixture();
  try {
    const use = (code: string, dir: string, hour: number) => recordBoardUse({ code, name: code, dir, now: new Date(Date.UTC(2026, 11, 1, hour)) }, f.env);
    await use("WSWS0001", f.ws, 1);
    await use("WSWS0002", f.ws, 2);
    await use("AAAA0001", f.repoA, 3);
    await use("BBBB0001", f.repoB, 4);
    await use("HOME0001", f.base, 5); // above the workspace: the home folder's, say
    // The repo's own board first (though older than the workspace's newest), then the workspace's, newest first.
    assert.deepEqual(boardsForFolder(path.join(f.repoA, "src"), f.env).map((b) => b.code), ["AAAA0001", "WSWS0002", "WSWS0001"]);
    assert.deepEqual(boardsForFolder(f.repoB, f.env).map((b) => b.code), ["BBBB0001", "WSWS0002", "WSWS0001"]);
    // A linked worktree under worktrees/: its repo's boards, then the workspace's.
    assert.deepEqual(boardsForFolder(f.wt, f.env).map((b) => b.code), ["AAAA0001", "WSWS0002", "WSWS0001"]);
    assert.deepEqual(folderChain(f.wt), [f.repoA, f.wt, path.join(f.ws, "worktrees"), f.ws]);
    // The workspace folder itself: its own boards only, not its repos'.
    assert.deepEqual(boardsForFolder(f.ws, f.env).map((b) => b.code), ["WSWS0002", "WSWS0001"]);
    // A board used from both the repo and the workspace: once, under the repo.
    await use("WSWS0001", f.repoA, 6);
    assert.deepEqual(boardsForFolder(f.repoA, f.env).map((b) => b.code), ["WSWS0001", "AAAA0001", "WSWS0002"]);
    // The file keeps its shape: one entry per folder and board.
    assert.deepEqual(Object.keys(readFolders(f.env)[0]).sort(), ["code", "lastUsed", "name", "root"]);
  } finally {
    f.cleanup();
  }
});
