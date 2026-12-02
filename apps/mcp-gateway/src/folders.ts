/**
 * Which folder each board is used from.
 *
 * The server stores no folder for a canvas, so the gateway keeps a local note:
 * after every successful canvas_connect or canvas_create it records the folder
 * it runs in against the board's code, in `folders.json` in the Tandem data
 * dir. The pane reads it at startup to open this folder's board by itself, and
 * writes it when the owner opens a board in it (the same entry), forgets one
 * for a folder (`F` in its board list), makes a board, or deletes one.
 *
 * The rule: a board is a folder's when it was used from that folder. A folder
 * also has the boards of the folders above it, up to and including its
 * workspace (workspace.ts `workspaceOf`: the nearest folder holding git repos),
 * nearest first. So a pane in ~/northstar/VRTeleop, or in a linked worktree
 * under ~/northstar/worktrees, has the boards agents used from ~/northstar,
 * and never those used from ~ or from an unrelated project.
 *
 * The folder is the main checkout root of the git repo the gateway runs in (the
 * first entry of `git worktree list`, so every worktree of one repo shares it),
 * or the working directory itself outside a repo. The working directory is
 * `TANDEM_VCS_REPO` when set, else `process.cwd()`, the same one vcs.ts uses.
 *
 * File shape:
 *   { "boards": [ { "root": "/abs/path", "code": "ABCD1234", "name": "...", "lastUsed": "<ISO time>" } ] }
 * One entry per root and code; a repeat updates name and lastUsed.
 *
 * Recording is a note, never part of the connect: it runs after the answer is
 * built, is not awaited, makes no network call and one git call, and swallows
 * every error. A malformed file is left untouched (nothing is recorded).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { defaultDataDir } from "./up.js";
import { findRepo } from "./vcs.js";
import { workspaceOf } from "./workspace.js";

type Env = Record<string, string | undefined>;

export type FolderBoard = { root: string; code: string; name: string; lastUsed: string };
export type FoldersFile = { boards: FolderBoard[] };

/** Oldest entries past this many are dropped on write. */
const MAX_ENTRIES = 500;

export function foldersPath(env: Env = process.env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "folders.json");
}

const workDir = (env: Env) => env.TANDEM_VCS_REPO?.trim() || process.cwd();

/** Resolve symlinks (macOS /var is /private/var); fall back to the plain absolute path. */
function real(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

const isBoard = (b: unknown): b is FolderBoard =>
  typeof b === "object" &&
  b !== null &&
  typeof (b as FolderBoard).root === "string" &&
  typeof (b as FolderBoard).code === "string" &&
  typeof (b as FolderBoard).name === "string" &&
  typeof (b as FolderBoard).lastUsed === "string";

/** The file's text, or undefined when it does not exist. Other read errors throw. */
function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Parse the file text; null when it is not the expected shape. */
function parse(text: string | undefined): FoldersFile | null {
  if (text === undefined) return { boards: [] };
  try {
    const doc = JSON.parse(text) as unknown;
    if (typeof doc !== "object" || doc === null || !Array.isArray((doc as FoldersFile).boards)) return null;
    return { boards: (doc as FoldersFile).boards.filter(isBoard) };
  } catch {
    return null;
  }
}

/** Every recorded board. A missing, unreadable or malformed file is empty. */
export function readFolders(env: Env = process.env): FolderBoard[] {
  try {
    return parse(readText(foldersPath(env)))?.boards ?? [];
  } catch {
    return [];
  }
}

const inside = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The main checkout root of the repo at `dir`, synchronously; undefined outside a repo. */
function mainRootSync(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const first = out.split("\n").find((l) => l.startsWith("worktree "));
    return first ? first.slice("worktree ".length).trim() : undefined;
  } catch {
    return undefined;
  }
}

const newestFirst = (a: FolderBoard, b: FolderBoard) => (a.lastUsed < b.lastUsed ? 1 : a.lastUsed > b.lastUsed ? -1 : 0);

/**
 * The folders whose boards are `dir`'s, nearest first, symlinks resolved: the
 * folder a use from `dir` is recorded for (`folderRootSync`: its repo's main
 * checkout, else `dir`), then each folder from `dir` up to and including its
 * workspace (workspace.ts `workspaceOf`), then, for a linked worktree outside
 * its main checkout, each folder from that checkout up to the same workspace.
 * With no workspace, only the first. Never climbs past the workspace, so never
 * reaches the home folder from below. One git call, plus the workspace's cached
 * scans; reads no server and never throws.
 */
export function folderChain(dir: string): string[] {
  const here = real(dir);
  const own = folderRootSync(here);
  const out = [own];
  let ws: string | undefined;
  try {
    ws = workspaceOf(here)?.root;
  } catch {
    ws = undefined;
  }
  if (!ws) return out;
  const top = ws;
  const climb = (from: string) => {
    if (!inside(from, top)) return;
    for (let d = from; ; d = path.dirname(d)) {
      if (!out.includes(d)) out.push(d);
      if (d === top || path.dirname(d) === d) return;
    }
  };
  climb(here);
  climb(own);
  return out;
}

/**
 * The boards that are `dir`'s: those used from it (or, inside a repo, from its
 * main checkout), then those used from each folder above it up to its
 * workspace, nearest folder first (`folderChain`), each folder's most recently
 * used first. A board used from two of them is listed once, at the nearer.
 * Reads no server and never throws.
 */
export function boardsForFolder(dir: string, env: Env = process.env): FolderBoard[] {
  const boards = readFolders(env);
  if (boards.length === 0) return [];
  const chain = folderChain(dir);
  const rank = (b: FolderBoard) => {
    const at = chain.indexOf(b.root);
    return at >= 0 ? at : chain.indexOf(real(b.root));
  };
  const seen = new Set<string>();
  return boards
    .map((b) => ({ b, at: rank(b) }))
    .filter((x) => x.at >= 0)
    .sort((x, y) => x.at - y.at || newestFirst(x.b, y.b))
    .map((x) => x.b)
    .filter((b) => {
      const code = b.code.toUpperCase();
      if (seen.has(code)) return false;
      seen.add(code);
      return true;
    });
}

/**
 * The folder a use from `dir` is recorded for, synchronously: the main
 * checkout root of its repo (one git call), else `dir` itself. The pane's This
 * folder, and the root `recordBoardUse` writes from the same folder.
 */
export function folderRootSync(dir: string): string {
  const here = real(dir);
  const main = mainRootSync(here);
  return main ? real(main) : here;
}

/** The folder a board is recorded against when the gateway runs in `dir`. */
export async function folderRoot(dir: string): Promise<string> {
  const repo = await findRepo(dir);
  return real(repo?.mainRoot || dir);
}

/** Merge one use into the list: one entry per root and code, newest kept. */
function merged(boards: FolderBoard[], use: FolderBoard): FolderBoard[] {
  const rest = boards.filter((b) => !(b.root === use.root && b.code === use.code));
  return [use, ...rest].sort(newestFirst).slice(0, MAX_ENTRIES);
}

/**
 * Write one use of a board. Re-reads the file just before the rename and
 * re-merges if another gateway wrote in between, so a concurrent entry is kept
 * in the common case. A malformed file is left untouched. Throws on I/O errors;
 * `noteBoardUse` is the caller that swallows them.
 */
export async function recordBoardUse(
  use: { code: string; name?: string; dir?: string; now?: Date },
  env: Env = process.env
): Promise<FolderBoard | null> {
  const code = use.code.trim();
  if (!code) return null;
  const entry: FolderBoard = {
    root: await folderRoot(use.dir ?? workDir(env)),
    code,
    name: use.name ?? "",
    lastUsed: (use.now ?? new Date()).toISOString(),
  };
  const file = foldersPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = readText(file);
    const doc = parse(before);
    if (!doc) return null; // malformed: never clobber it
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ boards: merged(doc.boards, entry) }, null, 2)}\n`, { flag: "wx" });
    try {
      if (readText(file) !== before) continue; // another gateway wrote: merge again
      fs.renameSync(tmp, file);
      return entry;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return null;
}

/**
 * Drop every entry for `code`, in every folder: the board was deleted (the
 * pane's `D` in the board list), so no start should open it again. The same
 * re-read and rename as `recordBoardUse`. A malformed or missing file is left
 * as it is. Returns how many entries went. Throws on I/O errors.
 */
export function forgetBoardUse(code: string, env: Env = process.env): number {
  const gone = code.trim().toUpperCase();
  if (!gone) return 0;
  return dropEntries((b) => b.code.toUpperCase() === gone, env);
}

/**
 * Forget a board for one folder: drop the entry for `code` recorded against
 * `root` (a folder as folders.json holds it, compared with symlinks resolved),
 * and nothing else. The same board used from another folder stays that
 * folder's. The pane's `F` in the board list. Returns how many entries went.
 * Throws on I/O errors.
 */
export function forgetBoardInFolder(code: string, root: string, env: Env = process.env): number {
  const gone = code.trim().toUpperCase();
  if (!gone) return 0;
  const at = real(root);
  return dropEntries((b) => b.code.toUpperCase() === gone && (b.root === root || real(b.root) === at), env);
}

/** Drop every entry `drop` names, with the same re-read and rename as `recordBoardUse`. A missing or malformed file is left as it is. */
function dropEntries(drop: (b: FolderBoard) => boolean, env: Env): number {
  const file = foldersPath(env);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = readText(file);
    if (before === undefined) return 0;
    const doc = parse(before);
    if (!doc) return 0; // malformed: never clobber it
    const kept = doc.boards.filter((b) => !drop(b));
    if (kept.length === doc.boards.length) return 0;
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ boards: kept }, null, 2)}\n`, { flag: "wx" });
    try {
      if (readText(file) !== before) continue; // another gateway wrote: filter again
      fs.renameSync(tmp, file);
      return doc.boards.length - kept.length;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return 0;
}

const inFlight = new Set<Promise<unknown>>();

/**
 * Fire-and-forget form for the connect and create paths: never throws, never
 * awaited by the caller. Under the node test runner it records only when
 * TANDEM_DATA_DIR is set, so a test that connects never writes the real
 * ~/.tandem.
 */
export function noteBoardUse(use: { code: string; name?: string }, env: Env = process.env): void {
  if (env.NODE_TEST_CONTEXT && !env.TANDEM_DATA_DIR?.trim()) return;
  try {
    const p = recordBoardUse(use, env).catch(() => null);
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  } catch {
    // a note, never a failure
  }
}

/** Resolves once every note started so far has finished. For tests. */
export async function settleBoardNotes(): Promise<void> {
  await Promise.all([...inFlight]);
}
