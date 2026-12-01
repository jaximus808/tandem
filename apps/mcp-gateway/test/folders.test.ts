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
import { boardsForFolder, folderRootSync, foldersPath, readFolders, recordBoardUse, settleBoardNotes, unlinkBoard } from "../src/folders.js";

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

test("unlinking drops this folder's entry for that board and nothing else; a subfolder links to its repo root", async () => {
  const f = foldersFixtureTdm40();
  try {
    const other = path.join(f.base, "other");
    fs.mkdirSync(other);
    fs.mkdirSync(path.join(f.repo, "apps", "web"), { recursive: true });
    const sub = path.join(f.repo, "apps", "web");
    assert.equal(folderRootSync(sub), fs.realpathSync(f.repo), "a link from a subfolder names the repo root");
    await recordBoardUse({ code: "SHOP1111", name: "Shop", dir: sub }, f.env);
    await recordBoardUse({ code: "DOCS2222", name: "Docs", dir: f.repo }, f.env);
    await recordBoardUse({ code: "SHOP1111", name: "Shop", dir: other }, f.env);
    assert.equal(unlinkBoard("shop1111", sub, f.env), 1);
    assert.deepEqual(boardsForFolder(f.repo, f.env).map((b) => b.code), ["DOCS2222"]);
    assert.deepEqual(boardsForFolder(other, f.env).map((b) => b.code), ["SHOP1111"], "still linked to the other folder");
    assert.equal(unlinkBoard("SHOP1111", sub, f.env), 0, "nothing left to unlink here");
  } finally {
    f.cleanup();
  }
});
