/**
 * Which folder a launched process starts in: the board's own repo (TDM-126).
 *
 * The gateway runs in whatever folder its agent session started in, and a
 * launch used to start there too. A session started in repo X that launches a
 * ticket of a board belonging to repo Y then made Y's worktrees beside X, and
 * nothing said so.
 *
 * A folder is wired to a board when its `.mcp.json` names the board's code as
 * `mcpServers.tandem.env.TANDEM_CANVAS_CODE`, the entry `tdmcli init` writes.
 * The choice, for the board `code`:
 *   1. The launch folder is wired to the board: the nearest `.mcp.json` with a
 *      canvas code at or above the folder the gateway runs in (or above its
 *      repo's main checkout) names `code`. Nothing changes: the process starts
 *      in the launch folder, and no line is added.
 *   2. Exactly one other folder is: one of the roots folders.json records for
 *      this board, whose own `.mcp.json` names `code`. The process starts
 *      there, and the answer says so (`folder`).
 *   3. None, or several: the process starts in the launch folder as before,
 *      and the answer carries a `warning` that the board is not wired to it.
 *
 * agent_launch's `task` and `epic` forms and its `keep` form all ask this
 * (launch/tool.ts), and `tdmcli keep` asks it through each `agentLaunch` it
 * makes. Reads two kinds of local file and at most one git call per folder;
 * calls no server and never throws.
 */
import fs from "node:fs";
import path from "node:path";

import { folderRoot, readFolders } from "../folders.js";
import { mcpConfigPath, parseMcpConfig, readExistingCode } from "../init.js";

type Env = Record<string, string | undefined>;

export type BoardFolder = {
  /** The folder the process starts in. */
  cwd: string;
  /** Only when `cwd` is not the launch folder: the board's own folder, the one other folder wired to it. */
  folder?: string;
  /** Only when the launch folder is kept because no other folder, or more than one, is wired to the board. */
  warning?: string;
};

/** Resolve symlinks (macOS /var is /private/var); the plain absolute path when that fails. */
function real(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const sameCode = (a: string | undefined, b: string) => a !== undefined && a.toUpperCase() === b.toUpperCase();

/** The canvas code `dir`'s own `.mcp.json` names, or undefined: no file, no tandem entry, or not valid JSON. Never throws. */
export function wiredCode(dir: string): string | undefined {
  const file = mcpConfigPath(dir);
  try {
    return readExistingCode(parseMcpConfig(fs.readFileSync(file, "utf8"), file));
  } catch {
    return undefined;
  }
}

/** The code of the nearest `.mcp.json` at or above `dir` that names one, as the pane finds its folder's board. */
function nearestCode(dir: string): string | undefined {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const code = wiredCode(d);
    if (code) return code;
    if (path.dirname(d) === d) return undefined;
  }
}

/** The folders listed in a warning at most; the rest are counted. */
const LISTED = 4;

/**
 * The folder a launch for board `code` starts in. `launchFolder` is the root
 * of the folder the gateway runs in (folders.ts `folderRoot`), `here` the
 * folder itself, when it is another one. Never throws.
 */
export async function boardFolder(code: string, launchFolder: string, env: Env = process.env, here?: string): Promise<BoardFolder> {
  const cwd = launchFolder;
  if ([here, launchFolder].some((d) => d && sameCode(nearestCode(d), code))) return { cwd };

  const self = real(launchFolder);
  const seen = new Set<string>([self]);
  const wired: string[] = [];
  for (const b of readFolders(env)) {
    if (!sameCode(b.code, code)) continue;
    const root = real(b.root);
    if (seen.has(root)) continue;
    seen.add(root);
    if (isDir(root) && sameCode(wiredCode(root), code)) wired.push(root);
  }

  if (wired.length === 1) {
    // The main checkout's root, as for a launch from that folder. A root folders.json holds is one already.
    const folder = await folderRoot(wired[0]).catch(() => wired[0]);
    return { cwd: folder, folder };
  }
  const board = code.toUpperCase();
  if (wired.length === 0) {
    return {
      cwd,
      warning:
        `Board ${board} is not wired to this folder: no .mcp.json in ${launchFolder}, or in a folder the board is used from, names it as TANDEM_CANVAS_CODE. ` +
        `The process starts in ${launchFolder}, as before. If the board's repo is another folder, \`tdmcli init --code ${board}\` there wires it.`,
    };
  }
  const listed = wired.slice(0, LISTED).join(", ") + (wired.length > LISTED ? `, and ${wired.length - LISTED} more` : "");
  return {
    cwd,
    warning:
      `Board ${board} is not wired to this folder, and ${wired.length} other folders are: ${listed}. ` +
      `The process starts in ${launchFolder}, as before. A session started in the board's repo launches there.`,
  };
}

/** The `_next` line for a process (`what`) that starts in the board's own folder and not in the launch folder. */
export function movedLine(what: string, code: string, folder: string, launchFolder: string): string {
  return `${what} starts in ${folder}, the board's repo (its .mcp.json names ${code.toUpperCase()}), not in ${launchFolder}, where this session runs.`;
}
