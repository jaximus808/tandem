/**
 * What a launched agent needs from the machine to work its ticket where the
 * claim puts it (TDM-115).
 *
 * A launched process starts in the repo's main checkout (launch/tool.ts), and
 * its `task_claim` makes the ticket's worktree in another folder, by default
 * `<repo>-tandem/` beside the repo (vcs.ts `ticketWorktreeFolder`). An agent
 * CLI lets an agent use only the folder it starts in and the folders it is
 * given, and nobody is there to approve anything else. So that folder is
 * named to the harness as {worktrees} (`--add-dir`).
 *
 * The repo's Python environments are untracked, so a worktree has none. They
 * are found here in the main checkout, named to the harness as {tools} (allow
 * rules by full path) and to the worker in its prompt (harness.ts
 * `pythonParagraph`). Nothing here starts a process or calls the network.
 */
import fs from "node:fs";
import path from "node:path";

import { findRepo, ticketWorktreeFolder } from "../vcs.js";

type Env = Record<string, string | undefined>;

/** One Python environment of the repo. */
export type PythonEnv = {
  /** Its `bin` folder, absolute. */
  bin: string;
  /** The folder it belongs to, relative to the repo: "" for the repo itself, else one folder name. */
  folder: string;
};

export type Workdirs = {
  /** The folder the repo's ticket worktrees are made in, when it is outside the launch folder. Made here if it was missing. */
  worktrees?: string;
  /** The repo's Python environments, the repo's own first. */
  pythons: PythonEnv[];
};

/** Folder names an environment goes by. */
const ENV_NAMES = [".venv", "venv"];

/** At most this many environments are named: a repo with more has its own way to pick one. */
export const PYTHONS_MAX = 4;

/** Folders never looked into for an environment. */
const SKIPPED = new Set(["node_modules", ".git", "dist", "build", "target"]);

/**
 * Characters a path may hold to be put in an allow rule. Claude matches a
 * `Bash(<prefix>:*)` rule against the command as typed, so a path that needs
 * quoting on a command line would never match it.
 */
const SAFE_PATH = /^[A-Za-z0-9._/@+-]+$/;

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const inside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** `dir` is a Python virtual environment: `pyvenv.cfg` and `bin/python`. */
function envBin(dir: string): string | undefined {
  if (!isFile(path.join(dir, "pyvenv.cfg"))) return undefined;
  const bin = path.join(dir, "bin");
  return isFile(path.join(bin, "python")) || isFile(path.join(bin, "python3")) ? bin : undefined;
}

/**
 * The Python environments of the folder `root`: a `.venv` or `venv` in it, and
 * in each folder directly in it (not a dot folder, nor node_modules and the
 * like). Only paths an allow rule can name. Never throws.
 */
export function findPythons(root: string): PythonEnv[] {
  const found: PythonEnv[] = [];
  const look = (folder: string) => {
    for (const name of ENV_NAMES) {
      const bin = envBin(path.join(root, folder, name));
      if (bin && SAFE_PATH.test(bin)) found.push({ bin, folder });
    }
  };
  look("");
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found.slice(0, PYTHONS_MAX);
  }
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name) && !ENV_NAMES.includes(e.name))
    .map((e) => e.name)
    .sort();
  for (const folder of folders) {
    if (found.length >= PYTHONS_MAX) break;
    look(folder);
  }
  return found.slice(0, PYTHONS_MAX);
}

/** The allow rules for these environments: their python, python3 and pytest, by full path. */
export function pythonTools(pythons: PythonEnv[]): string[] {
  return pythons.flatMap(({ bin }) => ["python", "python3", "pytest"].map((exe) => `Bash(${bin}/${exe}:*)`));
}

/**
 * What a process launched in `cwd` (the folder the board is used from) is
 * given: the ticket worktrees' folder when it lies outside `cwd`, made if it
 * does not exist yet (an agent CLI may refuse a folder that is not there), and
 * the Python environments of the repo. Outside a repo, only the environments
 * of `cwd`. Never throws: what cannot be found is left out.
 */
export async function launchWorkdirs(cwd: string, env: Env = process.env): Promise<Workdirs> {
  const repo = await findRepo(cwd).catch(() => null);
  const root = repo?.mainRoot ?? cwd;
  const out: Workdirs = { pythons: findPythons(root) };
  let folder: string | undefined;
  try {
    folder = repo ? ticketWorktreeFolder(repo, env) : undefined;
  } catch {
    // A repos.json that cannot be read: the claim says so itself. No folder is named.
  }
  if (folder && !inside(path.resolve(folder), path.resolve(cwd))) {
    try {
      fs.mkdirSync(folder, { recursive: true });
      out.worktrees = path.resolve(folder);
    } catch {
      // Not made: the harness is given no folder, and the agent asks as before.
    }
  }
  return out;
}
