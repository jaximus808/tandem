/**
 * `tdmcli gc`: the ticket worktrees whose ticket is done or gone, and the disk
 * they hold, removed after `y` (TDM-103).
 *
 *   tdmcli gc               list them, ask, remove them and their branches
 *   tdmcli gc --dry-run     list them, remove nothing
 *   tdmcli gc --code CODE   that board (default: this folder's)
 *   tdmcli gc -C <dir>      the repos of that folder (default: the launch folder)
 *
 * A worktree is Tandem's when it is on a `tandem-wip/` branch (vcs.ts
 * `tandemWorktrees`); every other worktree is never listed. Its ticket is read
 * from the board by its key (`tdm-5` is TDM-5): `done` is done, a ticket the
 * board does not have is gone. Every other state keeps the worktree, and so
 * does a key that names no ticket. The board cannot be read: nothing is
 * listed and nothing is removed.
 *
 * Removal is `git worktree remove` without `--force`, so a worktree with
 * uncommitted changes is kept and named; never `git worktree prune`
 * (vcs.ts `removeTandemWorktree`). Only the owner at a terminal removes.
 *
 * Exit codes: 0 done (also when nothing was found), 1 a removal failed,
 * 3 the board could not be read, 64 usage.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import readline from "node:readline/promises";
import { promisify } from "node:util";

import { answerRefusals } from "./decisions-cli.js";
import { paneGateway } from "./pane/index.js";
import { resolvePaneCodeSync } from "./pane/state.js";
import { removeTandemWorktree, tandemWorktrees, type TandemWorktree } from "./vcs.js";
import { launchDir, workspaceRepos } from "./workspace.js";

type Env = Record<string, string | undefined>;

export const GC_EXIT = { ok: 0, failed: 1, error: 3, usage: 64 } as const;

export function gcHelp(): string {
  return (
    `Usage: tdmcli gc [--dry-run] [--code CODE] [-C <dir>]\n` +
    `\n` +
    `Lists the ticket worktrees Tandem made whose ticket is done, or is no\n` +
    `longer on the board, with the disk each holds. After y, removes each with\n` +
    `git worktree remove, deletes its tandem-wip/ branch, and prints the disk\n` +
    `reclaimed. A worktree with uncommitted changes is kept. Other worktrees\n` +
    `are never listed.\n` +
    `\n` +
    `  --dry-run    List only; remove nothing.\n` +
    `  --code CODE  The board. Default: this folder's board.\n` +
    `  -C <dir>     The repos of this folder. Default: the launch folder.\n` +
    `  --help, -h   Show this help.\n`
  );
}

/** A ticket's state on the board, or null when the board does not have it. Throws when the board cannot be read. */
export type TicketState = (ref: string) => Promise<{ state?: string } | null>;

export type GcRow = TandemWorktree & {
  /** The ticket ref the key names: TDM-5. */
  ticket: string;
  /** `done`, or `gone`: not on the board. */
  why: "done" | "gone";
  /** Bytes on disk, when known. */
  bytes?: number;
};

/** A key that names a ticket: `tdm-5` is TDM-5. Any other key names none, and its worktree is kept. */
export function ticketOfKey(key: string): string | undefined {
  const m = /^tdm-(\d{1,9})$/i.exec(key.trim());
  return m ? `TDM-${Number(m[1])}` : undefined;
}

/**
 * The Tandem worktrees in `repos` whose ticket is done or gone, oldest key
 * order. `here` (the folder the command runs in) is never listed, nor
 * anything it is inside.
 */
export async function gcCandidates(input: { repos: string[]; lookup: TicketState; here?: string; size?: (p: string) => Promise<number | undefined> }): Promise<{ rows: GcRow[]; kept: number }> {
  const rows: GcRow[] = [];
  let kept = 0;
  const seen = new Map<string, Promise<{ state?: string } | null>>();
  const here = input.here ? path.resolve(input.here) : undefined;
  for (const repo of input.repos) {
    for (const w of await tandemWorktrees(repo)) {
      const ticket = ticketOfKey(w.key);
      const inside = here && (here === path.resolve(w.path) || here.startsWith(path.resolve(w.path) + path.sep));
      if (!ticket || inside) {
        kept++;
        continue;
      }
      if (!seen.has(ticket)) seen.set(ticket, input.lookup(ticket));
      const task = await seen.get(ticket)!;
      const why = task === null ? "gone" : task.state === "done" ? "done" : undefined;
      if (!why) {
        kept++;
        continue;
      }
      const bytes = w.missing ? 0 : await input.size?.(w.path);
      rows.push({ ...w, ticket, why, ...(bytes !== undefined ? { bytes } : {}) });
    }
  }
  return { rows, kept };
}

const run = promisify(execFile);

/** `du -sk`: a folder's size in bytes, or undefined. macOS and Linux both have it. */
async function duBytes(p: string): Promise<number | undefined> {
  try {
    const { stdout } = await run("du", ["-sk", p], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    const kb = Number(stdout.trim().split(/\s+/)[0]);
    return Number.isFinite(kb) ? kb * 1024 : undefined;
  } catch {
    return undefined;
  }
}

export function bytesText(n: number | undefined): string {
  if (n === undefined) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return u === 0 ? `${v} B` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** The listing: one line per worktree, at most 80 columns before the path. */
export function gcLines(rows: GcRow[], kept: number): string[] {
  if (!rows.length) {
    return [`No ticket worktrees to remove.${kept ? ` ${kept} kept: ticket still open, or not a ticket.` : ""}`];
  }
  const total = rows.reduce((s, r) => s + (r.bytes ?? 0), 0);
  const tw = Math.max(...rows.map((r) => r.ticket.length));
  const sw = Math.max(...rows.map((r) => bytesText(r.bytes).length));
  return [
    `${rows.length} ticket worktree${rows.length === 1 ? "" : "s"} done or gone, ${bytesText(total)}:`,
    ...rows.map((r) => `  ${r.ticket.padEnd(tw)}  ${r.why.padEnd(4)}  ${bytesText(r.bytes).padStart(sw)}  ${r.path}${r.missing ? " (folder missing)" : ""}`),
    ...(kept ? [`${kept} other ticket worktree${kept === 1 ? "" : "s"} kept: ticket still open, or not a ticket.`] : []),
  ];
}

export type GcCliDeps = {
  env?: Env;
  cwd?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The board read. Default: this folder's board through the gateway. */
  lookup?: TicketState;
  /** The y/N question. Default: readline on the terminal. */
  confirm?: (question: string) => Promise<boolean>;
  /** Why this process may not remove. Default: decisions-cli `answerRefusals`. */
  refusals?: () => string[];
  size?: (p: string) => Promise<number | undefined>;
};

async function askTerminal(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** `tdmcli gc ...`. Returns the exit code. */
export async function runGcCli(argv: string[], deps: GcCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((s: string) => process.stdout.write(s));
  const err = deps.err ?? ((s: string) => process.stderr.write(s));

  let dryRun = false;
  let code: string | undefined;
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out(gcHelp());
      return GC_EXIT.ok;
    }
    if (a === "--dry-run" || a === "-n") dryRun = true;
    else if (a === "--code" && argv[i + 1] && !argv[i + 1].startsWith("-")) code = argv[++i];
    else if (a.startsWith("--code=")) code = a.slice("--code=".length);
    else if (a === "-C" && argv[i + 1]) dir = path.resolve(cwd, argv[++i]);
    else {
      err(`tdmcli gc: unknown argument "${a}"\n${gcHelp()}`);
      return GC_EXIT.usage;
    }
  }

  const folder = dir ?? (deps.cwd ?? launchDir(env));
  const repos = workspaceRepos(folder, dir ? { ...env, TANDEM_VCS_REPO: undefined } : env).map((r) => r.mainRoot);
  if (!repos.length) {
    out(`No git repos with a commit in ${folder}.\n`);
    return GC_EXIT.ok;
  }

  let lookup = deps.lookup;
  if (!lookup) {
    const boardCode = (code ?? resolvePaneCodeSync({ cwd: folder, env }).code ?? "").trim().toUpperCase();
    if (!boardCode) {
      err("tdmcli gc: no board. Pass --code CODE, or run it in a folder set up with `tdmcli init`.\n");
      return GC_EXIT.usage;
    }
    const g = paneGateway(env, folder, code);
    try {
      await g.connectWithCode(boardCode);
    } catch (e) {
      err(`tdmcli gc: the board ${boardCode} could not be read: ${e instanceof Error ? e.message : String(e)}\n`);
      return GC_EXIT.error;
    }
    lookup = async (ref) => (await g.getIfAvailable<{ action?: { state?: string } }>(`/api/canvas/actions/${encodeURIComponent(ref)}`))?.action ?? null;
  }

  let found: { rows: GcRow[]; kept: number };
  try {
    found = await gcCandidates({ repos, lookup, here: cwd, size: deps.size ?? duBytes });
  } catch (e) {
    err(`tdmcli gc: the board could not be read, so nothing is removed: ${e instanceof Error ? e.message : String(e)}\n`);
    return GC_EXIT.error;
  }
  out(`${gcLines(found.rows, found.kept).join("\n")}\n`);
  if (!found.rows.length) return GC_EXIT.ok;
  if (dryRun) {
    out("Dry run: nothing removed.\n");
    return GC_EXIT.ok;
  }

  const refusals = (deps.refusals ?? answerRefusals)();
  if (refusals.length) {
    err(`tdmcli gc: not removing: ${refusals.join(", and ")}. Only the owner removes worktrees, from a terminal.\n`);
    return GC_EXIT.ok;
  }
  const yes = await (deps.confirm ?? askTerminal)(`Remove ${found.rows.length === 1 ? "it and its branch" : `these ${found.rows.length} and their branches`}? [y/N] `);
  if (!yes) {
    out("Nothing removed.\n");
    return GC_EXIT.ok;
  }

  let reclaimed = 0;
  let removed = 0;
  let failed = 0;
  for (const r of found.rows) {
    const done = await removeTandemWorktree(r);
    if (done.removed) {
      removed++;
      reclaimed += r.bytes ?? 0;
    } else {
      failed++;
      err(`${r.ticket}: kept ${r.path}: ${done.error}\n`);
    }
  }
  out(`Removed ${removed} worktree${removed === 1 ? "" : "s"}, ${bytesText(reclaimed)} reclaimed.${failed ? ` ${failed} kept.` : ""}\n`);
  return failed ? GC_EXIT.failed : GC_EXIT.ok;
}
