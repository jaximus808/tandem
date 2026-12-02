/**
 * The repos a workspace holds.
 *
 * A workspace is the folder agents are launched from. It is one repo (the
 * launch folder is inside a git repo: today's behaviour), or a plain folder
 * whose direct children are repos, such as ~/northstar holding VRTeleop and
 * LARP.
 *
 * Everything here is synchronous and reads no server. A plain folder is
 * scanned with the file system only: one `readdir`, then the `.git` entry,
 * `HEAD` and the branch's ref file of each child. A git call is made only for
 * a launch folder inside a repo (one), for a repo whose HEAD the files do not
 * settle (reftable, an odd HEAD: one each), and to find the main checkout of a
 * linked worktree whose common dir is not `<root>/.git` (one). Results are
 * cached per folder for a few seconds, so a claim does not rescan.
 *
 * `TANDEM_VCS_REPO`, when set, is the whole workspace: that one repo, as
 * today. `workspaceOf` (the nearest workspace above a folder, for boards) does
 * not read it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Env = Record<string, string | undefined>;

export type WorkspaceRepo = {
  /** The folder name: the child's name, or the main checkout's name for the launch folder's own repo. */
  name: string;
  /** The top folder of the checkout the work happens in. For the launch folder's own repo it can be a linked worktree. */
  root: string;
  /** The repo's main checkout root, symlinks resolved. The key a repo's settings are kept under. */
  mainRoot: string;
  /** The branch checked out at `root`, or `HEAD` when detached. */
  branch: string;
};

/** How long a folder's scan is reused. */
export const WORKSPACE_TTL_MS = 5_000;

/** Folders never looked into for repos. */
const SKIPPED = new Set(["node_modules"]);

/** How many folders `workspaceOf` climbs at most. */
const MAX_CLIMB = 32;

/** The launch folder: `TANDEM_VCS_REPO` when set, else the working directory. vcs.ts and folders.ts use the same one. */
export const launchDir = (env: Env = process.env): string => env.TANDEM_VCS_REPO?.trim() || process.cwd();

/** Resolve symlinks (macOS /var is /private/var); fall back to the plain absolute path. */
export function realDir(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function gitSync(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return undefined;
  }
}

const statOf = (p: string): fs.Stats | undefined => {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
};

const readText = (p: string): string | undefined => {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * The branch checked out in a main checkout's `.git` directory, read from its
 * files: the branch name, `HEAD` when detached, null when HEAD names a branch
 * with no commit yet, undefined when the files do not settle it.
 */
function headFromFiles(gitDir: string): string | null | undefined {
  if (statOf(path.join(gitDir, "reftable"))) return undefined;
  const head = readText(path.join(gitDir, "HEAD"))?.trim();
  if (!head) return undefined;
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return "HEAD";
  const m = /^ref: refs\/heads\/(.+)$/.exec(head);
  if (!m) return undefined;
  const branch = m[1];
  if (statOf(path.join(gitDir, "refs", "heads", branch))?.isFile()) return branch;
  const packed = readText(path.join(gitDir, "packed-refs")) ?? "";
  if (packed.split("\n").some((l) => l.endsWith(` refs/heads/${branch}`))) return branch;
  return null;
}

/** A direct child that is a main checkout with a commit, read from its files. */
function childRepo(dir: string, name: string): WorkspaceRepo | undefined {
  if (name.startsWith(".") || SKIPPED.has(name)) return undefined;
  const root = path.join(dir, name);
  if (!statOf(root)?.isDirectory()) return undefined;
  const gitDir = path.join(root, ".git");
  // A `.git` FILE is a linked worktree (or a submodule): not a repo of its own here.
  if (!statOf(gitDir)?.isDirectory()) return undefined;
  if (/^\s*bare\s*=\s*true\s*$/im.test(readText(path.join(gitDir, "config")) ?? "")) return undefined;
  let branch = headFromFiles(gitDir);
  if (branch === undefined) branch = gitSync(root, ["rev-parse", "--abbrev-ref", "HEAD"]) || null;
  if (!branch) return undefined; // no commits
  const real = realDir(root);
  return { name, root: real, mainRoot: real, branch };
}

/** The nearest folder at or above `dir` holding a `.git` entry, by the file system alone. */
function gitTop(dir: string): string | undefined {
  for (let d = dir, i = 0; i < 256; i++) {
    if (statOf(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

/** The repo `dir` is inside, when it has a commit and a work tree. One git call (two for an unusual layout). */
function ownRepo(dir: string): WorkspaceRepo | undefined {
  const out = gitSync(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"]);
  if (!out) return undefined; // bare, no commits, or not a repo after all
  const [top, common, branch] = out.split("\n").map((l) => l.trim());
  if (!top || !common || !branch) return undefined;
  let main: string | undefined = path.basename(common) === ".git" ? path.dirname(common) : undefined;
  if (!main) {
    const listed = gitSync(dir, ["worktree", "list", "--porcelain"]);
    main = listed
      ?.split("\n")
      .find((l) => l.startsWith("worktree "))
      ?.slice("worktree ".length)
      .trim();
  }
  if (!main) return undefined;
  const mainRoot = realDir(main);
  return { name: path.basename(mainRoot), root: realDir(top), mainRoot, branch };
}

const cache = new Map<string, { at: number; repos: WorkspaceRepo[] }>();

/** Drop every cached scan. For tests, and after something made or removed a repo. */
export function forgetWorkspaceCache(): void {
  cache.clear();
}

/** The repos of the folder `dir` itself, ignoring `TANDEM_VCS_REPO`: its own repo, else its direct children that are repos. */
function reposIn(dir: string, now = Date.now()): WorkspaceRepo[] {
  const here = realDir(dir);
  const hit = cache.get(here);
  if (hit && now - hit.at < WORKSPACE_TTL_MS) return hit.repos;
  let repos: WorkspaceRepo[];
  if (gitTop(here)) {
    const own = ownRepo(here);
    repos = own ? [own] : [];
  } else {
    let names: string[] = [];
    try {
      names = fs.readdirSync(here).sort((a, b) => a.localeCompare(b));
    } catch {
      names = [];
    }
    repos = names.map((n) => childRepo(here, n)).filter((r): r is WorkspaceRepo => !!r);
  }
  cache.set(here, { at: now, repos });
  return repos;
}

/** The repo `dir` is inside, when it has a commit and a work tree; never its children. Cached like a scan. */
export function repoAt(dir: string): WorkspaceRepo | undefined {
  return gitTop(realDir(dir)) ? reposIn(dir)[0] : undefined;
}

/**
 * The launch folder's repos. The folder itself when it is inside a repo with a
 * commit (one entry, today's behaviour); else every direct child that is a
 * git main checkout with a commit, by name. Linked worktrees (a `.git` file),
 * bare repos, repos with no commits, dot-folders and node_modules are
 * skipped, and only one level down is looked at. `TANDEM_VCS_REPO`, when set,
 * is the whole workspace: the repo it names, or nothing.
 */
export function workspaceRepos(dir: string = launchDir(), env: Env = process.env): WorkspaceRepo[] {
  const forced = env.TANDEM_VCS_REPO?.trim();
  if (forced) {
    const here = realDir(forced);
    if (!gitTop(here)) return [];
    return reposIn(here);
  }
  return reposIn(dir);
}

/**
 * One of the workspace's repos: by name, ignoring case, or by path (absolute,
 * `~/...`, or relative to `dir`), matching a repo's root or main checkout or
 * any folder inside them. Undefined when none is.
 */
export function repoFor(dir: string, nameOrPath: string, env: Env = process.env): WorkspaceRepo | undefined {
  const want = nameOrPath.trim();
  if (!want) return undefined;
  const repos = workspaceRepos(dir, env);
  const byName = repos.filter((r) => r.name.toLowerCase() === want.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) return byName.find((r) => r.name === want) ?? byName[0];
  const looksLikePath = want === "." || want === "~" || want.includes("/") || want.includes(path.sep);
  if (!looksLikePath) return undefined;
  const expanded = want === "~" || want.startsWith("~/") ? path.join(os.homedir(), want.slice(1)) : want;
  const target = realDir(path.resolve(realDir(dir), expanded));
  const within = (root: string) => target === root || target.startsWith(root + path.sep);
  return repos.find((r) => within(r.root) || within(r.mainRoot));
}

export type WorkspaceAt = {
  /** The workspace folder, symlinks resolved. */
  root: string;
  /** Its repos, as `workspaceRepos` lists them for that folder. */
  repos: WorkspaceRepo[];
  /** `folder`: a plain folder holding repos. `repo`: no such folder above, so the repo `dir` is in. */
  kind: "folder" | "repo";
};

/**
 * The nearest workspace at or above `dir`: the first folder, climbing from
 * `dir` (from the folder above its repo when `dir` is inside one), that is not
 * inside a repo and holds at least one repo as a direct child. So
 * ~/northstar/VRTeleop/src and ~/northstar/worktrees/fix-x both answer
 * ~/northstar. The home folder and the file system root are never one. With
 * no such folder, the repo `dir` is inside (`kind: "repo"`), else undefined.
 * Synchronous, no network; climbs at most 32 folders, each a cached scan.
 * Does not read `TANDEM_VCS_REPO`.
 */
export function workspaceOf(dir: string): WorkspaceAt | undefined {
  const here = realDir(dir);
  const home = realDir(os.homedir());
  const top = gitTop(here);
  let d = top ? path.dirname(top) : here;
  for (let i = 0; i < MAX_CLIMB; i++) {
    if (d === home || path.dirname(d) === d) break;
    // Inside an outer repo (a repo nested in a repo): climb past that repo too.
    const outer = gitTop(d);
    if (outer) {
      d = path.dirname(outer);
      continue;
    }
    const repos = reposIn(d);
    if (repos.length) return { root: d, repos, kind: "folder" };
    d = path.dirname(d);
  }
  if (!top) return undefined;
  const own = reposIn(here);
  return own.length ? { root: own[0].mainRoot, repos: own, kind: "repo" } : undefined;
}

/** `tandem-mcp repos`: one line per repo, name, path, checked-out branch, in columns. */
export function reposText(dir: string = launchDir(), env: Env = process.env): string {
  const repos = workspaceRepos(dir, env);
  const where = realDir(env.TANDEM_VCS_REPO?.trim() || dir);
  if (!repos.length) return `No git repos with a commit in ${where}.\n`;
  const nameW = Math.max(...repos.map((r) => r.name.length));
  const pathW = Math.max(...repos.map((r) => r.root.length));
  return repos
    .map((r) => `${r.name.padEnd(nameW)}  ${r.root.padEnd(pathW)}  ${r.branch === "HEAD" ? "(detached HEAD)" : r.branch}`)
    .join("\n")
    .concat("\n");
}
