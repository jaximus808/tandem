/**
 * Ticket worktrees and landing. ON unless TANDEM_VCS=0 (or false, off, no).
 *
 * Only where there is something to branch from: outside a git repo, in a bare
 * repo, or in a repo with no commits, claim and complete answer exactly as
 * with the flag off (`workRepo`).
 *
 * A claimed ticket gets its own git worktree and private branch. Completing the
 * ticket squashes that branch into ONE commit on top of the epic's integration
 * branch, so an epic reads as one commit per ticket with no merge commits.
 *
 * Everything here runs in the gateway, in the repo the agent works in. The
 * Tandem server is never told about git and needs no change: the landed commit
 * is appended to the task's `result` text.
 *
 * The integration branch is the one shared write target, so it only ever moves
 * by compare-and-swap (`git update-ref <new> <old>`). There is no lock. A
 * landing that loses the race recomputes on the new tip.
 *
 * Landing also runs the owner's decision gate (decisions.ts) on the squashed
 * commit before the check: a `deny` refuses the landing, an `ask` parks the
 * ticket with a question for the owner, and notes ride a successful landing.
 * Parked questions are written beside the rules file, outside every repo.
 *
 * See docs/VCS.md for how to try it and docs/PSTACK.md for why it has this shape.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  decisionsPath,
  detectDecisions,
  isModelRule,
  isUsageRule,
  loadRules,
  matchModel,
  matchUsage,
  readUsageRuns,
  ticketUsage,
  usageLimitText,
  usageReadingText,
  modelRefusalReason,
  proposalReasons,
  rulesForRepo,
  rulesInScope,
  RulesFileError,
  type Change,
  type Detection,
  type Finding,
  type Hit,
  type ModelCatch,
  type ProposalReason,
  type Rule,
  type UsageCatch,
  type UsageMeasure,
  type UsageReading,
  type UsageRun,
  type Verdict,
} from "./decisions.js";
import type { Gateway } from "./gateway.js";
import { liveUsagePath, readLiveUsage } from "./launch/usage.js";
import { defaultDataDir } from "./up.js";
import { pairStatecharts, parseStatecharts, type Statechart, type StatechartTransition } from "./statechart.js";
import { RepoSettingsError, settingsFor, type RepoSettings } from "./reposettings.js";
import { landedFrom } from "./shipped.js";
import { parseAfter, predecessors } from "./order.js";
import { ticketCheck, ticketRepos } from "./ticket-repos.js";
import { launchDir, workspaceRepos, type WorkspaceRepo } from "./workspace.js";

type Env = Record<string, string | undefined>;

/** On unless TANDEM_VCS is 0, false, off or no. Unset, empty or anything else is on. */
export function vcsEnabled(env: Env = process.env): boolean {
  return !["0", "false", "off", "no"].includes((env.TANDEM_VCS ?? "").trim().toLowerCase());
}

// ── process helpers ─────────────────────────────────────────────────────────

type Ran = { code: number; stdout: string; stderr: string };

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; input?: string; timeoutMs?: number; shell?: boolean }
): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, shell: opts.shell ?? false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    // A child that exits before reading stdin (git outside a repo) makes the write
    // below fail with EPIPE; the exit code already says what happened.
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err) });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr: timedOut ? `${stderr}\n(timed out)` : stderr,
      });
    });
    child.stdin.end(opts.input ?? "");
  });
}

const git = (cwd: string, args: string[], input?: string) => run("git", args, { cwd, input });

/** Git in `cwd` as a plain reader takes it (shipped.ts): the exit code and stdout of one command. */
export const gitReader =
  (cwd: string) =>
  async (args: string[]): Promise<{ code: number; stdout: string }> => {
    const r = await git(cwd, args);
    return { code: r.code, stdout: r.stdout };
  };

/** Run git and return trimmed stdout, or throw with git's own message. */
async function gitOut(cwd: string, args: string[], input?: string): Promise<string> {
  const r = await git(cwd, args, input);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout.trim();
}

/** git's exit code and words when another process holds `.git/config.lock`. */
const configLocked = (r: Ran) => r.code === 255 || /could not lock config file/i.test(r.stderr);
const CONFIG_TRIES = 60;

/**
 * One write to the repo's local git config: a set, or an `--unset`. git takes
 * `.git/config.lock` for every such write and does not wait for it, so two
 * claims in the same moment (or a claim and a landing's `git branch -D`, which
 * also takes it) make one of them fail. The write is tried again while the
 * lock is held, for a few seconds at most, and the last answer is returned.
 */
async function configWrite(cwd: string, args: string[]): Promise<Ran> {
  let r = await git(cwd, ["config", "--local", ...args]);
  for (let tries = 1; configLocked(r) && tries < CONFIG_TRIES; tries++) {
    await sleep(10 + Math.random() * 50);
    r = await git(cwd, ["config", "--local", ...args]);
  }
  return r;
}

/** Set one key, or throw with git's own message: a record that is not written is never passed over. */
async function setConfig(cwd: string, key: string, value: string): Promise<void> {
  const r = await configWrite(cwd, [key, value]);
  if (r.code !== 0) throw new Error(`git config ${key} failed: ${(r.stderr || r.stdout).trim()}`);
}

/** Remove one key. A key that is not there (exit 5) is fine. */
const unsetConfig = (cwd: string, key: string) => configWrite(cwd, ["--unset", key]);

// ── naming ──────────────────────────────────────────────────────────────────

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

const WIP_PREFIX = "tandem-wip/";
const ticketKey = (t: { ticketId?: string; taskId: string }) =>
  slugify(t.ticketId || t.taskId.slice(0, 8)) || "ticket";

export type Repo = { cwd: string; mainRoot: string };

/** The repo at `cwd`: `cwd` itself and its main checkout's root (the first worktree git lists). Null outside a repo. */
export async function findRepo(cwd: string): Promise<Repo | null> {
  const listed = await git(cwd, ["worktree", "list", "--porcelain"]);
  if (listed.code !== 0) return null;
  const first = listed.stdout.split("\n").find((l) => l.startsWith("worktree "));
  if (!first) return null;
  return { cwd, mainRoot: first.slice("worktree ".length).trim() };
}

/**
 * The repo at `cwd` if a ticket worktree can be made from it: not a bare repo,
 * and HEAD names a commit. Null otherwise, and then claim and complete behave
 * as with the flag off.
 */
export async function workRepo(cwd: string): Promise<Repo | null> {
  const repo = await findRepo(cwd);
  if (!repo) return null;
  const bare = await git(cwd, ["rev-parse", "--is-bare-repository"]);
  if (bare.code !== 0 || bare.stdout.trim() !== "false") return null;
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code !== 0) return null;
  return repo;
}

function worktreeRoot(repo: Repo, env: Env): string {
  const override = env.TANDEM_VCS_WORKTREES?.trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(repo.mainRoot), `${path.basename(repo.mainRoot)}-tandem`);
}

/**
 * The folder a claim in this repo makes ticket worktrees in, picked as
 * `prepareWorkspace` picks it: the repo's `worktrees` setting (repos.json),
 * else TANDEM_VCS_WORKTREES, else `<repo>-tandem` beside the repo. Undefined
 * when no claim here makes one: TANDEM_VCS off, or `land: off` for the repo.
 * agent_launch names it to the agent it starts (launch/workdirs.ts), which
 * starts in the main checkout and may use only the folders it is given.
 */
export function ticketWorktreeFolder(repo: Repo, env: Env = process.env): string | undefined {
  if (!vcsEnabled(env)) return undefined;
  const s = claimSettings(repo.mainRoot, env);
  if (s?.land === "off") return undefined;
  return s?.worktrees ?? worktreeRoot(repo, env);
}

const branchExists = async (cwd: string, branch: string) =>
  (await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** A lock folder older than this was left by a process that died holding it. */
const FIRST_USE_STALE_MS = 30_000;
const FIRST_USE_WAIT_MS = 10_000;

/**
 * Run `fn` as the only gateway process doing so in this repo: a lock folder in
 * the repo's git dir, made atomically. Held for a handful of git calls. A
 * folder left by a dead process is taken over after 30 seconds. If the lock
 * cannot be had in 10 seconds `fn` runs anyway: a claim is never failed for it.
 */
async function alone<T>(repo: Repo, fn: () => Promise<T>): Promise<T> {
  const dir = await git(repo.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (dir.code !== 0 || !dir.stdout.trim()) return fn();
  const lock = path.join(dir.stdout.trim(), "tandem-first-use.lock");
  const until = Date.now() + FIRST_USE_WAIT_MS;
  let held = false;
  while (!held && Date.now() < until) {
    try {
      fs.mkdirSync(lock);
      held = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > FIRST_USE_STALE_MS) fs.rmdirSync(lock);
      } catch {
        /* gone already, or not ours to read: try again */
      }
      await sleep(15 + Math.random() * 35);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) {
      try {
        fs.rmdirSync(lock);
      } catch {
        /* taken over as stale */
      }
    }
  }
}

/** A ticket the claimed one names in its `After:` line, done: where its epic is, and its result's landing lines. */
export type DoneTicket = { ref: string; epicId?: string; result?: string };

/** Where a new epic branch starts: the base, or (`on`) the branch its tickets wait on. `note` when they diverge. */
type EpicStart = { start: string; on?: string; note?: string };

/** An epic's integration branch, and where it started when this claim made it. */
type EpicBranch = { branch: string; on?: string; note?: string };

/**
 * The integration branch for an epic, created on first use at `start` (HEAD,
 * or the repo's `base`), or where `stack` says: the branch the claimed
 * ticket's `After:` tickets landed on (`stackStart`). An existing branch is
 * never moved. The epic → branch mapping is kept in the repo's own git config
 * so it survives an epic being retitled and is shared by every gateway process
 * in this repo. First use is done by one process at a time (`alone`): an
 * orchestrator dispatches a wave at once, and two first claims that each chose
 * a name would put one epic on two branches.
 */
async function integrationBranch(
  repo: Repo,
  epic: { id?: string; title?: string },
  /** Where a new branch starts: HEAD, or the tip of the repo's `base` setting. */
  start = "HEAD",
  stack?: () => Promise<EpicStart>
): Promise<EpicBranch> {
  const key = epic.id ? slugify(epic.id) : "loose";
  const configKey = `tandem.${key}.branch`;
  let plan: Promise<EpicStart> | undefined;
  // Read once, and never fails the claim: a board or git error starts at the base.
  const where = () => (plan ??= stack ? stack().catch(() => ({ start })) : Promise.resolve({ start }));
  let made: EpicStart | undefined;
  const make = async (branch: string) => {
    const from = await where();
    // Two claims can both try; the loser's "already exists" is fine.
    if ((await git(repo.cwd, ["branch", branch, from.start])).code === 0) made = from;
  };
  const known = async (): Promise<string | undefined> => {
    const got = await git(repo.cwd, ["config", "--local", "--get", configKey]);
    const branch = got.code === 0 ? got.stdout.trim() : "";
    if (!branch) return undefined;
    // Deleted by hand since: made again.
    if (!(await branchExists(repo.cwd, branch))) await make(branch);
    return branch;
  };
  const answer = (branch: string): EpicBranch => ({
    branch,
    ...(made?.on ? { on: made.on } : {}),
    ...(made?.note ? { note: made.note } : {}),
  });
  const before = await known();
  if (before) return answer(before);
  // Worked out before the lock, so a board read is never held under it.
  await where();
  return alone(repo, async () => {
    const meanwhile = await known();
    if (meanwhile) return answer(meanwhile);
    const base = epic.id ? slugify(epic.title ?? "") || `epic-${key.slice(0, 8)}` : "loose";
    let branch = `tandem/${base}`;
    if (await branchExists(repo.cwd, branch)) {
      // Taken by another epic with the same title (or a leftover): keep both.
      if (epic.id) branch = `tandem/${base}-${key.slice(0, 4)}`;
    }
    if (!(await branchExists(repo.cwd, branch))) await make(branch);
    await setConfig(repo.cwd, configKey, branch);
    return answer(branch);
  });
}

const isAncestor = async (cwd: string, a: string, b: string) =>
  (await git(cwd, ["merge-base", "--is-ancestor", a, b])).code === 0;

/** The tip of a branch, or undefined when there is no such branch. */
async function branchTip(cwd: string, branch: string): Promise<string | undefined> {
  const r = await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/**
 * The branch a done ticket landed on in this repo: the first `Landed <sha> on
 * <branch>` line of its result whose branch holds that commit here, else its
 * epic's branch from the repo's git config. Undefined when neither is here.
 */
async function landedBranch(cwd: string, t: DoneTicket): Promise<string | undefined> {
  for (const l of landedFrom(t.result)) {
    if ((await branchTip(cwd, l.branch)) && (await isAncestor(cwd, l.sha, `refs/heads/${l.branch}`))) return l.branch;
  }
  const got = await git(cwd, ["config", "--local", "--get", `tandem.${t.epicId ? slugify(t.epicId) : "loose"}.branch`]);
  const branch = got.code === 0 ? got.stdout.trim() : "";
  return branch && (await branchTip(cwd, branch)) ? branch : undefined;
}

/**
 * Where a new epic branch starts when its first claimed ticket waits on done
 * tickets (`After:`): the branch they landed on, or the one of their branches
 * that holds all the others. A branch the base already holds is left out. When
 * the rest diverge it starts at `base`, with a note naming them.
 */
async function stackStart(cwd: string, base: string, done: DoneTicket[]): Promise<EpicStart> {
  const baseSha = await gitOut(cwd, ["rev-parse", "--verify", `${base}^{commit}`]);
  const found = new Map<string, { sha: string; refs: string[] }>();
  for (const t of done) {
    const branch = await landedBranch(cwd, t);
    if (!branch) continue;
    const seen = found.get(branch);
    if (seen) seen.refs.push(t.ref);
    else found.set(branch, { sha: (await branchTip(cwd, branch))!, refs: [t.ref] });
  }
  const open: Array<{ branch: string; sha: string; refs: string[] }> = [];
  for (const [branch, f] of found) if (!(await isAncestor(cwd, f.sha, baseSha))) open.push({ branch, ...f });
  if (!open.length) return { start: base };
  for (const top of open) {
    let holdsAll = true;
    for (const o of open) if (o !== top && !(await isAncestor(cwd, o.sha, top.sha))) holdsAll = false;
    if (holdsAll) return { start: top.sha, on: top.branch };
  }
  const named = open.map((o) => `${o.branch} (${o.refs.join(", ")})`);
  return {
    start: base,
    note:
      `This ticket waits on work landed on ${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}. ` +
      `Those branches have diverged, so its epic's branch starts at the base and none of that work is in this worktree.`,
  };
}

// ── workspace on claim ──────────────────────────────────────────────────────

export type Workspace = {
  path: string;
  branch: string;
  integrationBranch: string;
  reused: boolean;
  /** The worker's own worktree, adopted at claim. Tandem never moves its branch or removes it. */
  adopted?: boolean;
  /** Adopted because the gateway was started in it, not because it was passed. */
  auto?: boolean;
  /** A worktree that was passed (or the session started in) and not adopted, and why. A fresh one was made instead. */
  notAdopted?: string;
  /** The repo's settings (repos.json) this ticket was claimed under. Absent when it has none. */
  settings?: RepoSettings;
  /** This claim made the epic's branch, at the tip of this branch: where the tickets it waits on landed. */
  stackedOn?: string;
  /** One line for the worker: the tickets it waits on landed on branches that diverge, so that work is not here. */
  note?: string;
};

/**
 * What Tandem keeps for one ticket, in the repo's local git config under
 * `tandem.<ticket>.*`. `integration` and `workspace` exist without settings
 * too. The rest are written only for a repo with settings: the settings the
 * ticket was claimed under, its name, and what Tandem itself created for it
 * (the worktree, its private branch, a `land: ticket` branch). Removal after a
 * landing touches only what is recorded here.
 */
type TicketRecord = {
  integration?: string;
  workspace?: string;
  settings?: RepoSettings;
  name?: string;
  worktree?: string;
  wip?: string;
  target?: string;
};

/** One git call reads a ticket's whole record. */
async function ticketRecord(cwd: string, key: string): Promise<TicketRecord> {
  const listed = await git(cwd, ["config", "--local", "--get-regexp", `^tandem\\.${key}\\.`]);
  const rec: Record<string, string> = {};
  for (const line of listed.stdout.split("\n")) {
    const at = line.indexOf(" ");
    if (!line.startsWith(`tandem.${key}.`) || at < 0) continue;
    rec[line.slice(`tandem.${key}.`.length, at)] = line.slice(at + 1).trim();
  }
  const { settings, ...rest } = rec;
  return { ...rest, ...(settings ? { settings: JSON.parse(settings) as RepoSettings } : {}) };
}

/** A setting makes the claim impossible (a base branch that is gone, a name taken). The claim still succeeds, without a worktree. */
export class SettingsClaimError extends Error {}

/**
 * The owner's settings for a repo, read at claim. Under the test runner with
 * no TANDEM_DATA_DIR there are none, so a test never reads the real
 * ~/.tandem (as folders.ts does). No file: no settings and no git call.
 */
function claimSettings(mainRoot: string, env: Env): RepoSettings | undefined {
  if (env.NODE_TEST_CONTEXT && !env.TANDEM_DATA_DIR?.trim()) return undefined;
  // `agent` is read at launch (launch/tool.ts, TDM-130), not by git: a repo with only that set claims as a repo with none.
  const { agent: _launchOnly, ...git } = settingsFor(mainRoot, env) ?? {};
  return Object.keys(git).length ? git : undefined;
}

const taken = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const real = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * A worktree the worker is already in, adopted for its ticket instead of making
 * a new one. It must be a linked worktree of this same repo: never the main
 * checkout. Returns its root and the branch checked out there, if any.
 */
async function adoptableWorktree(repo: Repo, wanted: string): Promise<{ path: string; branch?: string }> {
  const top = await git(path.resolve(repo.cwd, wanted), ["rev-parse", "--show-toplevel"]);
  const root = top.code === 0 ? real(top.stdout.trim()) : "";
  const listed = await gitOut(repo.cwd, ["worktree", "list", "--porcelain"]);
  const all: { path: string; branch?: string }[] = [];
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) all.push({ path: line.slice("worktree ".length).trim() });
    else if (line.startsWith("branch refs/heads/") && all.length) {
      all[all.length - 1].branch = line.slice("branch refs/heads/".length).trim();
    }
  }
  const at = root ? all.findIndex((w) => real(w.path) === root) : -1;
  if (at < 0) throw new Error(`${wanted} is not a git worktree of ${repo.mainRoot}`);
  if (at === 0) throw new Error(`${wanted} is the repo's main checkout, not a linked worktree`);
  return { path: root, ...(all[at].branch ? { branch: all[at].branch } : {}) };
}

/**
 * The worktree the gateway was started in, when Tandem may adopt it for a
 * ticket without being told: a linked worktree of this same repo (never the
 * main checkout), on a branch of its own. Not when detached, not on the base
 * line, and not on a Tandem branch (`tandem/...`, an epic's or a ticket's
 * landing branch, or `tandem-wip/...`, a worktree Tandem made). Undefined
 * otherwise. Two git calls.
 */
export async function launchWorktree(repo: Repo, launch: string, base?: string): Promise<{ path: string; branch: string } | undefined> {
  const top = await git(launch, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (top.code !== 0) return undefined;
  const [root, common] = top.stdout.trim().split("\n").map((l) => real(l.trim()));
  if (!root || !common || root === real(repo.mainRoot)) return undefined;
  // The same repo: its common git dir is the main checkout's.
  if (common !== real(path.join(repo.mainRoot, ".git"))) return undefined;
  const head = await git(launch, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = head.code === 0 ? head.stdout.trim() : "";
  if (!branch || branch.startsWith("tandem/") || branch.startsWith(WIP_PREFIX) || branch === base) return undefined;
  return { path: root, branch };
}

/** A `workspace` argument that asks for a fresh worktree: no adoption, not even of the launch folder. */
export const FRESH_WORKSPACE = "new";

export async function prepareWorkspace(input: {
  cwd: string;
  taskId: string;
  ticketId?: string;
  epicId?: string;
  epicTitle?: string;
  /** A linked worktree the worker already works in. Adopted instead of making one. */
  workspace?: string;
  /**
   * The folder the gateway was started in. When no `workspace` is passed and
   * it is a linked worktree of this repo on a branch of its own
   * (`launchWorktree`), it is adopted. Omitted: never.
   */
  launch?: string;
  /** The ticket's title: the worktree's name under `name: title`. */
  title?: string;
  /** The repo's settings. Omitted: read from repos.json. Null: none. */
  settings?: RepoSettings | null;
  /**
   * A ticket landing in several repos: this repo's name, slugged. Under a
   * custom worktrees folder or `name: title` it is the second name tried, so
   * two repos sharing one folder get `<slug>` and `<slug>-<repo>`.
   */
  variant?: string;
  /**
   * The done tickets this one names in its `After:` line. Read only when the
   * epic's branch does not exist yet: it then starts where they landed.
   */
  after?: () => Promise<DoneTicket[]>;
  env?: Env;
}): Promise<Workspace | null> {
  const repo = await workRepo(input.cwd);
  if (!repo) return null;
  const env = input.env ?? process.env;
  // Read once, at claim, and recorded for the ticket: it lands under them even if they change.
  const settings = input.settings === undefined ? claimSettings(repo.mainRoot, env) : (input.settings ?? undefined);
  if (settings) return prepareSettled(repo, settings, input, env);
  const key = ticketKey(input);
  const branch = `${WIP_PREFIX}${key}`;
  const wtPath = path.join(worktreeRoot(repo, env), key.toUpperCase());
  // Each claim says afresh where its work is; an earlier claim's adoption does not carry over.
  await unsetConfig(repo.cwd, `tandem.${key}.workspace`);
  let wanted = input.workspace?.trim();
  const auto = !wanted && input.launch ? await launchWorktree(repo, input.launch) : undefined;
  if (auto) wanted = auto.path;
  const adopt = wanted ? await adoptableWorktree(repo, wanted) : undefined;
  const epicBranch = await integrationBranch(repo, { id: input.epicId, title: input.epicTitle }, "HEAD", stackOn(repo, "HEAD", input.after));
  const integration = epicBranch.branch;
  const stacked = stackedWords(epicBranch);
  if (adopt && adopt.branch === integration) {
    throw new Error(
      `${adopt.path} has ${integration} checked out. Tickets land onto that branch, so it cannot ` +
        `also be a ticket's worktree.`
    );
  }

  // Without this record the ticket's worktree has nowhere to land, so it is written or the claim says why not.
  await setConfig(repo.cwd, `tandem.${key}.integration`, integration);
  if (adopt) {
    await setConfig(repo.cwd, `tandem.${key}.workspace`, adopt.path);
    return {
      path: adopt.path,
      branch: adopt.branch ?? "HEAD",
      integrationBranch: integration,
      reused: false,
      adopted: true,
      ...(auto ? { auto: true } : {}),
      ...stacked,
    };
  }
  if (fs.existsSync(path.join(wtPath, ".git"))) {
    return { path: wtPath, branch, integrationBranch: integration, reused: true, ...stacked };
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  // A leftover branch (an expired claim's partial work) is picked up as-is.
  const args = (await branchExists(repo.cwd, branch))
    ? ["worktree", "add", wtPath, branch]
    : ["worktree", "add", "-b", branch, wtPath, integration];
  const added = await git(repo.cwd, args);
  if (added.code !== 0) {
    // This ticket's worktree, removed by hand, is still in git's list: clear that one entry
    // and add again. Never `git worktree prune`: it also drops the entry another claim is
    // in the middle of making, and that claim's `worktree add` then fails.
    if (!/missing but already registered/.test(added.stderr)) {
      throw new Error(`git ${args.join(" ")} failed: ${(added.stderr || added.stdout).trim()}`);
    }
    await gitOut(repo.cwd, ["worktree", "remove", "--force", wtPath]);
    await gitOut(repo.cwd, args);
  }
  return { path: wtPath, branch, integrationBranch: integration, reused: false, ...stacked };
}

/** The `stack` for `integrationBranch`: where the done tickets in `after` landed, from `start`. None without them. */
const stackOn = (repo: Repo, start: string, after?: () => Promise<DoneTicket[]>) =>
  after ? async () => stackStart(repo.cwd, start, await after()) : undefined;

/** A claim's `stackedOn` and `note`, when it made its epic's branch on the tickets it waits on. */
const stackedWords = (b: EpicBranch): Pick<Workspace, "stackedOn" | "note"> => ({
  ...(b.on ? { stackedOn: b.on } : {}),
  ...(b.note ? { note: b.note } : {}),
});

/**
 * The claim for a repo with settings. `land: off` makes nothing. `base` is
 * resolved to a commit here and never checked out or moved; a new epic (or
 * ticket) branch starts from its tip. With a `worktrees` folder or `name:
 * title`, a name already taken there (a folder of any kind, or a branch) is
 * never reused: the ticket key is appended, and if that is taken too the claim
 * makes no worktree. Everything made is recorded (`TicketRecord`), so a
 * landing removes only that.
 */
async function prepareSettled(
  repo: Repo,
  s: RepoSettings,
  input: {
    taskId: string;
    ticketId?: string;
    epicId?: string;
    epicTitle?: string;
    workspace?: string;
    launch?: string;
    title?: string;
    variant?: string;
    after?: () => Promise<DoneTicket[]>;
  },
  env: Env
): Promise<Workspace | null> {
  if (s.land === "off") return null;
  const key = ticketKey(input);
  const where = path.basename(repo.mainRoot);
  const refuse = (why: string): never => {
    throw new SettingsClaimError(`${why} No worktree was made for this ticket: work in the current checkout as usual, and tell the human.`);
  };

  let start = "HEAD";
  if (s.base) {
    const tip = await git(repo.cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${s.base}^{commit}`]);
    if (tip.code !== 0) {
      refuse(`The base branch ${s.base} set for ${where} (repos.json) does not exist. \`tdmcli repos set ${where} base=<branch>\` fixes it.`);
    }
    start = tip.stdout.trim();
  }

  const prior = await ticketRecord(repo.cwd, key);
  if (prior.workspace) await unsetConfig(repo.cwd, `tandem.${key}.workspace`);
  let wanted = input.workspace?.trim();
  const started = !wanted && input.launch ? await launchWorktree(repo, input.launch, s.base) : undefined;
  let auto = false;
  let notAdopted: string | undefined;
  if (s.adopt === "never") {
    // The owner's setting: never the worker's own worktree, passed or started in.
    const which = wanted ?? started?.path;
    if (which) notAdopted = `${which} was not adopted: adopt is never for ${where} (repos.json), so Tandem made a fresh worktree.`;
    wanted = undefined;
  } else if (started) {
    wanted = started.path;
    auto = true;
  }
  const adopt = wanted ? await adoptableWorktree(repo, wanted) : undefined;

  // Names. Tandem's own folder with ticket names keeps today's names; a custom
  // folder or title names never take a name that is already there.
  const custom = !!s.worktrees || s.name === "title";
  const folder = s.worktrees ?? worktreeRoot(repo, env);
  const dirOf = (n: string) => path.join(folder, s.name === "title" ? n : n.toUpperCase());
  const free = async (n: string) =>
    !taken(dirOf(n)) &&
    !(await branchExists(repo.cwd, `${WIP_PREFIX}${n}`)) &&
    (s.land !== "ticket" || !(await branchExists(repo.cwd, `tandem/${n}`)));
  let name = prior.name ?? "";
  if (!name) {
    if (!custom) name = key;
    else {
      const slug = s.name === "title" ? slugify(input.title ?? "") : "";
      const v = input.variant ? slugify(input.variant) : "";
      const first = slug && slug !== key ? slug : key;
      const candidates = [first, ...(v ? [`${first}-${v}`] : []), ...(first !== key ? [`${first}-${key}`] : [])];
      for (const c of candidates) {
        if (await free(c)) {
          name = c;
          break;
        }
      }
      if (!name) refuse(`${candidates.map(dirOf).join(" and ")} (or their branches) already exist, and Tandem never reuses what it did not make.`);
    }
  }

  // Every refusal comes before anything is made.
  const wtPath = dirOf(name);
  const wip = `${WIP_PREFIX}${name}`;
  const ours = prior.worktree === wtPath;
  // Reuse a worktree this ticket already has. In Tandem's own folder under
  // ticket names, a leftover one is picked up too, as without settings.
  const reuse = !adopt && (ours || !custom) && fs.existsSync(path.join(wtPath, ".git"));
  const wipExists = !adopt && !reuse && (await branchExists(repo.cwd, wip));
  if (!adopt && !reuse) {
    if (taken(wtPath)) refuse(`${wtPath} already exists and Tandem did not make it.`);
    if (wipExists && custom && prior.wip !== wip) refuse(`The branch ${wip} already exists and Tandem did not make it.`);
  }

  // Where the ticket lands: the epic's branch, or under `land: ticket` its own.
  let integration: string;
  let stacked: Pick<Workspace, "stackedOn" | "note"> = {};
  if (s.land === "ticket") {
    integration = `tandem/${name}`;
    if (prior.target !== integration) {
      if (await branchExists(repo.cwd, integration)) refuse(`The branch ${integration} already exists and Tandem did not make it.`);
    }
    if (!(await branchExists(repo.cwd, integration))) await gitOut(repo.cwd, ["branch", integration, start]);
  } else {
    const epicBranch = await integrationBranch(repo, { id: input.epicId, title: input.epicTitle }, start, stackOn(repo, start, input.after));
    integration = epicBranch.branch;
    stacked = stackedWords(epicBranch);
  }
  if (adopt && adopt.branch === integration) {
    throw new Error(
      `${adopt.path} has ${integration} checked out. Tickets land onto that branch, so it cannot ` +
        `also be a ticket's worktree.`
    );
  }

  const record = (k: string, v: string) => setConfig(repo.cwd, `tandem.${key}.${k}`, v);
  await record("integration", integration);
  await record("settings", JSON.stringify(s));
  await record("name", name);
  if (s.land === "ticket") await record("target", integration);
  if (adopt) {
    await record("workspace", adopt.path);
    return { path: adopt.path, branch: adopt.branch ?? "HEAD", integrationBranch: integration, reused: false, adopted: true, ...(auto ? { auto: true } : {}), settings: s, ...stacked };
  }
  const told = { ...(notAdopted ? { notAdopted } : {}), ...stacked };

  if (reuse) {
    if (!ours) {
      await record("worktree", wtPath);
      await record("wip", wip);
    }
    return { path: wtPath, branch: wip, integrationBranch: integration, reused: true, ...told, settings: s };
  }
  fs.mkdirSync(folder, { recursive: true });
  // A leftover branch of this ticket (an expired claim's partial work) is picked up as-is.
  const add = wipExists ? ["worktree", "add", wtPath, wip] : ["worktree", "add", "-b", wip, wtPath, integration];
  const added = await git(repo.cwd, add);
  if (added.code !== 0) {
    // Our own worktree, removed by hand, is still in git's list: clear that one entry and retry.
    if (!(ours || !custom) || !/missing but already registered/.test(added.stderr)) {
      throw new Error(`git ${add.join(" ")} failed: ${(added.stderr || added.stdout).trim()}`);
    }
    await gitOut(repo.cwd, ["worktree", "remove", "--force", wtPath]);
    await gitOut(repo.cwd, add);
  }
  await record("worktree", wtPath);
  await record("wip", wip);
  return { path: wtPath, branch: wip, integrationBranch: integration, reused: false, ...told, settings: s };
}

// ── landing on complete ─────────────────────────────────────────────────────

export type DiffStat = {
  files: number;
  added: number;
  deleted: number;
  testFiles: number;
  testLinesAdded: number;
  newTestFiles: number;
};

export type CheckRun = { command: string; exitCode: number; output: string; durationMs?: number };

/** A rule a landing read: in scope for its diff (decisions.ts `rulesInScope`), and whether it fired. */
export type RuleRead = { id: string; verdict: Verdict; fired: boolean };

/** The worktree a ticket was worked in, and its branch then. */
export type WorkedIn = { path: string; branch?: string };

/** Something worth the owner's eye on a landing. Never blocks it. */
export type LandingNote = {
  kind: "host" | "weakened" | "shortcut";
  /** One plain line saying what was seen. */
  text: string;
  file: string;
  line?: number;
};

/**
 * The ticket's planned statechart against the one its result states, on a
 * landing. Never blocks it. The built chart is the agent's own account: no
 * code is read to make it.
 */
export type ChartNote = { kind: "chart"; text: string };

/** What the repo's settings did on a landing: the gate off, no check, the base moved on. Only with settings. */
export type SettingsNote = { kind: "settings"; text: string };

/** The ticket's record of where it lands was missing, and the landing went to its epic's branch. */
export type RecordNote = { kind: "record"; text: string };

export type Landing =
  | {
      status: "landed";
      sha: string;
      branch: string;
      previousTip: string;
      patchId: string;
      stat: DiffStat;
      check?: CheckRun;
      /** The rules read for the diff. Absent with the gate off. */
      rules?: RuleRead[];
      worktree?: WorkedIn;
      /** Present only when there is at least one. */
      notes?: (LandingNote | ChartNote | SettingsNote | RecordNote)[];
      /** `land: ticket`: the ticket's own branch, and the command to push it (shown, never run). */
      land?: "ticket";
      push?: string;
    }
  /** `check`: the ticket's check, run on the branch's tree because nothing changed it, and passed. */
  | { status: "no_changes"; branch: string; path: string; check?: CheckRun }
  /**
   * Nothing of this ticket's to land from. `missing`: a worktree was recorded for it at that
   * path and is not there. `unlanded`: Tandem's branch for the ticket holds commits that are not
   * on its landing branch, and no worktree has it checked out; the completion is refused.
   */
  | { status: "no_workspace"; missing?: string; unlanded?: string }
  | { status: "conflict"; branch: string; path: string; files: string[] }
  /** `unchanged`: the worktree had no change, and the check failed on the branch's tree as it is. */
  | { status: "check_failed"; branch: string; path: string; check: CheckRun; rules?: RuleRead[]; worktree?: WorkedIn; unchanged?: true }
  | { status: "blocked"; branch: string; reason: string }
  /** An owner rule says no. `hits` and `findings` are the deny ones only. */
  | { status: "decision_denied"; branch: string; path: string; hits: Hit[]; findings: Finding[] }
  /** Parked: the owner has questions to answer before this can land. */
  | { status: "decision"; branch: string; path: string; questions: DecisionQuestion[] }
  /** The rules file (or the questions file) cannot be used, so nothing lands. */
  | { status: "decision_error"; branch: string; path: string; file: string; ruleId?: string; error: string }
  /** An owner model rule refuses the claim holder's stated model (`model_denied`), or it stated none (`model_unknown`). */
  | { status: "model_denied"; branch: string; path: string; refusal: "model_denied" | "model_unknown"; model: string; ruleId: string; say: string; reason: string }
  /**
   * An owner usage rule refuses what the ticket's workers used (TDM-104), or the owner answered its
   * question no, once (`question`). `reading` is the line: `TDM-41 ran 47 min, rule slow-ticket refuses past 30 min`.
   */
  | { status: "usage_denied"; branch: string; path: string; ruleId: string; say: string; reading: string; reason: string; question?: string };

// ── parked questions ────────────────────────────────────────────────────────
//
// An `ask` parks the ticket and writes a question here for the owner. The file
// sits beside the rules file (`TANDEM_DECISIONS`'s directory, else the Tandem
// data dir), so it is outside every repo and an agent cannot answer its own
// question by editing it in its diff. `tdmcli decisions` lists and answers
// them; an answer becomes a rule, and the next landing reads that rule. An
// answer given once (`once: true`) writes no rule: it is kept on the question,
// with the fingerprint of the diff it was asked about, and the next landing of
// the same ticket with the same diff passes (allow) or is refused (deny) on it.

export type DecisionQuestion = {
  id: string;
  /** Same ticket, same thing: the same question. Used to ask only once. */
  key: string;
  /** `answered` is written by `tdmcli decisions`. `resolved`: a later landing no longer raised it. */
  status: "open" | "answered" | "resolved";
  /** One line for the owner. */
  question: string;
  /** The agent's own account of the work: its task_complete result, cut short. */
  reason?: string;
  /** What the repo already had of this kind (a built-in finding's `has`). */
  has?: string[];
  /**
   * Set by `tdmcli decisions answer`: the rule the owner's answer became, or,
   * with `once`, no rule: the answer holds for this question and this diff only.
   */
  answer?: { verdict: Verdict; ruleId?: string; at: string; use?: string; once?: true };
  /** The fingerprint of the diff the question was last raised on (`changeFingerprint`): what a once-answer holds for. */
  diff?: string;
  /** The repo's main checkout. */
  repo: string;
  /** The integration branch the ticket would land on; for a ticketless check, the branch it ran on. */
  branch: string;
  /** Absent for a question from `tdmcli check`, which has `from` instead. */
  ticket?: { taskId: string; ticketId?: string; title: string };
  /** Set when the diff came from `tdmcli check`, not from a ticket landing. */
  from?: GateFrom;
  about: {
    source: "rule" | "detector";
    /** A rule's match kind (deps, imports, ...) or a detector (dependency, datastore, env). */
    kind: string;
    /** The thing: a dependency, an env var, a host, a path. */
    name: string;
    file: string;
    line?: number;
    text?: string;
    ruleId?: string;
    say?: string;
  };
  askedAt: string;
  resolvedAt?: string;
};

/** Where a ticketless diff came from: what `tdmcli check` compared, on which branch. */
export type GateFrom = {
  kind: "staged" | "worktree" | "range";
  /** The branch checked out where the check ran, or `HEAD` when detached. */
  branch: string;
  /** For `range`: the range as given, e.g. `main..feature`. */
  range?: string;
};

/** A repo and a branch as the owner says them: "shop on main", "shop at a detached HEAD". */
export function checkSubject(repo: string, branch: string): string {
  const name = path.basename(repo || "") || repo || "?";
  return branch === "HEAD" ? `${name} at a detached HEAD` : branch ? `${name} on ${branch}` : name;
}

/**
 * What a ticketless check compared, in plain words. `long` for a question and
 * a card: "a commit being made", "uncommitted work", "the commits in
 * main..feature". Short, for a row or a notification where it is the thing
 * refused: "commit", "uncommitted work", "range main..feature".
 */
export function fromWords(from: { kind?: GateFrom["kind"]; range?: string }, long = true): string {
  if (from.kind === "staged") return long ? "a commit being made" : "commit";
  if (from.kind === "worktree") return "uncommitted work";
  if (from.kind === "range") return long ? (from.range ? `the commits in ${from.range}` : "a range of commits") : from.range ? `range ${from.range}` : "range";
  return long ? "a check" : "check";
}

/** Who a question or a fire is about, in a few words: the ticket, else the branch. */
export function gateSubject(x: { ticket?: { taskId?: string; ticketId?: string }; taskId?: string; ticketId?: string; branch?: string }): string {
  const ticketId = x.ticket?.ticketId ?? x.ticketId;
  const taskId = x.ticket?.taskId ?? x.taskId;
  return ticketId || (taskId ?? "").slice(0, 8) || x.branch || "?";
}

export type QuestionsFile = { questions: DecisionQuestion[] };

export function questionsPath(env: Env = process.env): string {
  return path.join(path.dirname(decisionsPath(env)), "decision-questions.json");
}

/** Read the parked questions. A missing file is none; a malformed one throws. */
export function readQuestions(env: Env = process.env): QuestionsFile {
  const file = questionsPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { questions: [] };
    throw new Error(`${file}: cannot read: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file}: not valid JSON: ${(err as Error).message}`);
  }
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as QuestionsFile).questions)) {
    throw new Error(`${file}: expected an object with a "questions" array`);
  }
  return doc as QuestionsFile;
}

/** Write atomically, so a reader never sees half a file. */
export function writeQuestions(doc: QuestionsFile, env: Env = process.env): void {
  const file = questionsPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// ── rule fires ──────────────────────────────────────────────────────────────
//
// One line per owner rule that a landing attempt hit, beside the rules file, so
// `tdmcli rules` can show how often each rule fires and when it last did.
// A record only: it never changes a landing, and a failed write is ignored.

/**
 * One rule fire. A landing records the ticket (`taskId`, `ticketId`); a
 * ticketless `tdmcli check` records the `branch` it ran on and `from`, the
 * kind of diff, instead. Readers handle both shapes.
 */
export type RuleFire = {
  at: string;
  ruleId: string;
  verdict: Verdict;
  repo: string;
  taskId?: string;
  ticketId?: string;
  branch?: string;
  from?: GateFrom["kind"];
  /** For a `range` check: the range as given. */
  range?: string;
};

export function firesPath(env: Env = process.env): string {
  return path.join(path.dirname(decisionsPath(env)), "decision-fires.jsonl");
}

type FireWhere = { repo: string; taskId: string; ticketId?: string } | { repo: string; from: GateFrom };

function recordFires(env: Env, d: Detection, where: FireWhere): void {
  const fired = new Map<string, Verdict>();
  for (const x of [...d.hits, ...d.findings]) if (x.ruleId && !fired.has(x.ruleId)) fired.set(x.ruleId, x.verdict);
  if (!fired.size) return;
  const at = new Date().toISOString();
  const who = (): Record<string, string> =>
    "from" in where
      ? { branch: where.from.branch, from: where.from.kind, ...(where.from.range ? { range: where.from.range } : {}) }
      : { taskId: where.taskId, ...(where.ticketId ? { ticketId: where.ticketId } : {}) };
  const lines = [...fired].map(([ruleId, verdict]) => JSON.stringify({ at, ruleId, verdict, repo: where.repo, ...who() }));
  try {
    fs.appendFileSync(firesPath(env), `${lines.join("\n")}\n`);
  } catch {
    // a record only
  }
}

/** Every recorded fire. A missing file is none; a line that does not parse is skipped. */
export function readFires(env: Env = process.env): RuleFire[] {
  let raw: string;
  try {
    raw = fs.readFileSync(firesPath(env), "utf8");
  } catch {
    return [];
  }
  const out: RuleFire[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const f = JSON.parse(line);
      if (f && typeof f.ruleId === "string" && typeof f.at === "string") out.push(f);
    } catch {
      // skip
    }
  }
  return out;
}

type Ask = Omit<DecisionQuestion, "id" | "status" | "askedAt" | "resolvedAt" | "repo" | "branch" | "ticket" | "from" | "diff">;

/**
 * One diff, as a once-answer holds for it: every file it touches and every
 * line it adds, by file and text. Line numbers are left out, so the same
 * work rebuilt on a newer tip is the same diff; any line added, dropped or
 * changed is a different one.
 */
export function changeFingerprint(change: Pick<Change, "files" | "added">): string {
  const files = [...change.files].sort();
  const added = change.added.map((l) => `${l.file}\0${l.text}`).sort();
  return createHash("sha256").update(JSON.stringify({ files, added })).digest("hex").slice(0, 16);
}

type TicketRef = { taskId: string; ticketId?: string; title: string };

/**
 * Where a diff the gate checks came from. A ticket landing names the ticket
 * (and the agent's own account, for the question); a ticketless check says
 * what it compared and on which branch.
 */
export type GateSource =
  /** `repoName`: a landing across several repos. Its questions are asked per repo, and say which. */
  | { ticket: TicketRef; reason?: string; repoName?: string }
  | { from: GateFrom };

/**
 * The `ask` hits and findings of a detection, one per thing. A ticket's key is
 * the ticket and the thing; a ticketless key is the repo, the branch and the
 * thing, so the same thing on the same branch is asked once.
 */
function asksOf(d: Detection, source: GateSource, repo: string, sources?: Map<string, { hit?: Hit; finding?: Finding }>): Ask[] {
  let who: string;
  let scope: string;
  if ("ticket" in source) {
    const { ticket } = source;
    who = `${ticket.ticketId ?? ticket.taskId.slice(0, 8)} "${ticket.title}"${source.repoName ? ` in ${source.repoName}` : ""}`;
    scope = source.repoName ? `${ticket.taskId}|${repo}` : ticket.taskId;
  } else {
    const { from } = source;
    // "shop on main, uncommitted work": the subject a card heads with, and what was checked.
    who = `${checkSubject(repo, from.branch)}, ${fromWords(from)}`;
    scope = `${repo}|${from.branch}`;
  }
  const at = (x: { file: string; line?: number }) => (x.line ? `${x.file}:${x.line}` : x.file);
  const out: Ask[] = [];
  const keys = new Set<string>();
  const push = (a: Omit<Ask, "key">, from: { hit?: Hit; finding?: Finding }) => {
    // A line or block pattern catches lines, not a thing: each caught line is its own question, by file and text.
    const line = (a.about.kind === "lines" || a.about.kind === "blocks") && a.about.source === "rule" ? `|${a.about.file}|${(a.about.text ?? "").trim()}` : "";
    const key = `${scope}|${a.about.source}:${a.about.kind}:${a.about.name}:${a.about.ruleId ?? ""}${line}`;
    if (keys.has(key)) return;
    keys.add(key);
    out.push({ key, ...a });
    sources?.set(key, from);
  };
  for (const f of d.findings) {
    if (f.verdict !== "ask") continue;
    push({
      question: f.say
        ? `${who}: ${f.reason} (${at(f)}). Your rule ${f.ruleId} says: "${f.say}" Allow it?`
        : `${who}: ${f.reason} (${at(f)}). Allow it?`,
      ...(f.has ? { has: f.has } : {}),
      about: {
        source: "detector",
        kind: f.detector,
        name: f.name,
        file: f.file,
        ...(f.line ? { line: f.line } : {}),
        ...(f.text ? { text: f.text } : {}),
        ...(f.ruleId ? { ruleId: f.ruleId, say: f.say } : {}),
      },
    }, { finding: f });
  }
  for (const h of d.hits) {
    if (h.verdict !== "ask") continue;
    // A finding this same rule already settled at this line is the same question.
    if (d.findings.some((f) => f.ruleId === h.ruleId && f.file === h.file && f.line === h.line)) continue;
    push({
      question:
        h.kind === "lines"
          ? `${who}: ${at(h)} adds the line ${JSON.stringify((h.text ?? "").trim())}. Rule ${h.ruleId} says: "${h.say}" Allow it?`
          : h.kind === "blocks"
          ? `${who}: ${at(h)} adds the block ${JSON.stringify(h.found)}. Rule ${h.ruleId} says: "${h.say}" Allow it?`
          : `${who}: ${h.kind} ${h.found} (${at(h)}). Your rule ${h.ruleId} says: "${h.say}" Allow it?`,
      about: {
        source: "rule",
        kind: h.kind,
        name: h.found,
        file: h.file,
        ...(h.line ? { line: h.line } : {}),
        ...(h.text ? { text: h.text } : {}),
        ruleId: h.ruleId,
        say: h.say,
      },
    }, { hit: h });
  }
  return out;
}

type ParkWhere =
  | { repo: string; branch: string; ticket: TicketRef; reason?: string }
  | { repo: string; branch: string; from: GateFrom };

/** Is `q` one of this ticket's (or this repo and branch's ticketless) questions? `perRepo`: this ticket's in this repo. */
function sameSubject(q: DecisionQuestion, where: ParkWhere, perRepo = false): boolean {
  if ("ticket" in where) return q.ticket?.taskId === where.ticket.taskId && (!perRepo || q.repo === where.repo);
  return !q.ticket && !!q.from && q.repo === where.repo && q.branch === where.branch;
}

/**
 * Park these asks: add the ones not already open, and mark the subject's open
 * questions that were not raised this time `resolved` (a ticket's, or for a
 * ticketless check the same repo and branch's ticketless ones). An ask the
 * owner answered once for this same diff (`diff`, the change's fingerprint) is
 * not asked again: an allow lets it pass, a deny comes back in `refused`.
 * Returns the open questions for the rest. Writes nothing when nothing changed.
 */
function parkQuestions(
  env: Env,
  where: ParkWhere,
  asks: Ask[],
  perRepo = false,
  diff?: string
): { open: DecisionQuestion[]; refused: DecisionQuestion[] } {
  let doc: QuestionsFile;
  try {
    doc = readQuestions(env);
  } catch (err) {
    if (!asks.length) return { open: [], refused: [] }; // nothing to write, so nothing to lose
    throw err;
  }
  const now = new Date().toISOString();
  const raised = new Set(asks.map((a) => a.key));
  let changed = false;
  for (const q of doc.questions) {
    if (q.status === "open" && sameSubject(q, where, perRepo) && !raised.has(q.key)) {
      q.status = "resolved";
      q.resolvedAt = now;
      changed = true;
    }
  }
  const open: DecisionQuestion[] = [];
  const refused: DecisionQuestion[] = [];
  for (const a of asks) {
    // The newest once-answer for this ask on this very diff decides it.
    const once = diff
      ? [...doc.questions].reverse().find((x) => x.status === "answered" && x.key === a.key && x.answer?.once && x.diff === diff)
      : undefined;
    if (once) {
      if (once.answer?.verdict === "deny") refused.push(once);
      // Asked again on a diff since changed and changed back: the once-answer decides, and that question goes.
      for (const x of doc.questions) {
        if (x.status === "open" && x.key === a.key) {
          x.status = "resolved";
          x.resolvedAt = now;
          changed = true;
        }
      }
      continue;
    }
    let q = doc.questions.find((x) => x.status === "open" && x.key === a.key);
    if (!q) {
      q = { id: `q-${randomUUID().slice(0, 8)}`, status: "open", ...a, ...where, ...(diff ? { diff } : {}), askedAt: now };
      doc.questions.push(q);
      changed = true;
    } else if (diff && q.diff !== diff) {
      // Raised again on a changed diff: the card shows this diff's line, and a once-answer holds for this diff.
      Object.assign(q, { question: a.question, about: a.about, diff });
      changed = true;
    }
    open.push(q);
  }
  if (changed) writeQuestions(doc, env);
  return { open, refused };
}

/**
 * Park the question an `ask` model rule raises (TDM-83), at agent_launch or at
 * landing. One per ticket, model and rule: a launch and the landing that
 * follows it ask the same question once. Other open questions of the ticket
 * are left as they are. The owner's answer is a rule like any other
 * (`tdmcli decisions answer`): allow lets that model in, in that repo.
 * Throws when the questions file cannot be read.
 */
export function parkModelQuestion(
  env: Env,
  where: { repo: string; branch: string; ticket: TicketRef },
  c: ModelCatch,
  at: "launch" | "landing"
): DecisionQuestion {
  const { ticket } = where;
  const key = `${ticket.taskId}|rule:models:${c.model}:${c.rule.id}`;
  const doc = readQuestions(env);
  const open = doc.questions.find((q) => q.status === "open" && q.key === key);
  if (open) return open;
  const who = `${ticket.ticketId ?? ticket.taskId.slice(0, 8)} "${ticket.title}"`;
  const q: DecisionQuestion = {
    id: `q-${randomUUID().slice(0, 8)}`,
    key,
    status: "open",
    question: `${who}: ${at === "launch" ? "a worker launched on" : "a landing by"} model ${c.model}. Rule ${c.rule.id} says: "${c.rule.say}" Allow it?`,
    about: { source: "rule", kind: "models", name: c.model, file: "", text: c.model, ruleId: c.rule.id, say: c.rule.say },
    repo: where.repo,
    branch: where.branch,
    ticket,
    askedAt: new Date().toISOString(),
  };
  doc.questions.push(q);
  writeQuestions(doc, env);
  return q;
}

// ── notes ───────────────────────────────────────────────────────────────────
//
// Seen on a landing and reported, never a block: a new outside host, weakened
// tests or CI, shortcut markers. Definitions follow the measured reference
// scripts (docs/reference/decision-detectors*.py).

const NOTE_URL = /https?:\/\/([a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,})/g;
const RESERVED_HOST =
  /(\.test|\.example|\.invalid|\.local|\.internal|\.localhost)$|(^|\.)example\.(com|org|net)$|(^|\.)(w3\.org|schema\.org|json-schema\.org|sitemaps\.org)$/;
const CI_FILE =
  /^\.github\/(workflows|actions)\/|(^|\/)(lefthook|\.pre-commit-config)\.ya?ml$|^\.husky\/|^\.gitlab-ci|^\.circleci\//;
const SKIP_MARK =
  /\b(it|test|describe)\.(skip|todo|only)\(|\bx(it|describe)\(|\bt\.Skip(f|Now)?\(|@pytest\.mark\.(skip|xfail)|pytest\.skip\(|@unittest\.skip/;
const SHORTCUT = /\b(TODO|FIXME|HACK|XXX)\b/;
const SHORTCUT_WORDS = /\bfor now\b|\btemporar(y|ily)\b|\bstop-?gap\b|\bworkaround\b|\bquick (fix|hack)\b/i;
const NOT_CODE = /\.(md|mdx|txt|rst)$|^docs\/|(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.sum)$/;
const MAX_NOTES = 20;

async function landingNotes(cwd: string, tip: string, sha: string, d: Detection): Promise<LandingNote[]> {
  const notes: LandingNote[] = [];
  const ruled = new Set(d.hits.filter((h) => h.kind === "hosts").map((h) => h.found.toLowerCase()));
  const seenHosts = new Set<string>();
  for (const l of d.change.added) {
    if (notes.length >= MAX_NOTES) break;
    if (NOT_CODE.test(l.file)) continue;
    const at = { file: l.file, line: l.line };
    if (SKIP_MARK.test(l.text)) notes.push({ kind: "weakened", text: `test skipped: ${l.text.trim()}`, ...at });
    if (TEST_FILE.test(l.file)) continue;
    if (SHORTCUT.test(l.text) || SHORTCUT_WORDS.test(l.text)) {
      notes.push({ kind: "shortcut", text: l.text.trim().slice(0, 200), ...at });
    }
    for (const m of l.text.matchAll(NOTE_URL)) {
      const host = m[1].toLowerCase().replace(/\.$/, "");
      if (seenHosts.has(host) || ruled.has(host) || RESERVED_HOST.test(host)) continue;
      seenHosts.add(host);
      const known = await git(cwd, ["grep", "-q", "-I", "-F", "-e", host, tip]);
      if (known.code === 1) notes.push({ kind: "host", text: `new outside host ${host}`, ...at });
    }
  }
  const status = await gitOut(cwd, ["diff", "--name-status", "--no-renames", tip, sha]);
  for (const line of status.split("\n").filter(Boolean)) {
    const [st, file = ""] = line.split("\t");
    if (st === "D" && TEST_FILE.test(file)) notes.push({ kind: "weakened", text: `test file deleted: ${file}`, file });
    else if (CI_FILE.test(file)) notes.push({ kind: "weakened", text: `CI config ${st === "D" ? "deleted" : "changed"}: ${file}`, file });
  }
  return notes.slice(0, MAX_NOTES);
}

/** Chart notes a landing carries; the rest are counted. */
const CHART_NOTES_SHOWN = 5;

const chartName = (c: Statechart) => (c.name ? `"${c.name}"` : "(unnamed)");
const transitionText = (t: StatechartTransition) => `${t.from} → ${t.to} : ${t.event}${t.guard ? ` [${t.guard}]` : ""}`;

/**
 * The ticket's planned statecharts against the ones the result states
 * (statechart.ts, the same format): the built charts' own problems by line of
 * the result, each planned transition the built chart lacks, each built one the
 * plan lacks, a planned chart the result states no chart for, and a built chart
 * no plan names. Nothing when the body plans no chart, or when what the result
 * states is the plan. Never a block.
 */
export function chartNotes(body: string | undefined, result: string | undefined): ChartNote[] {
  if (!body || !/state[\s-]?chart/i.test(body)) return [];
  const planned = parseStatecharts(body);
  if (!planned.length) return [];
  const built = parseStatecharts(result);
  const { pairs, extra } = pairStatecharts(planned, built);
  const lines: string[] = [];
  // A built chart's own problems first: they explain a diff that reads oddly.
  for (const c of built) {
    for (const q of c.problems) lines.push(`${chartName(c)} in the result, line ${q.line} (${q.level}): ${q.message}`);
  }
  for (const { planned: p, diff } of pairs) {
    if (!diff) {
      lines.push(`the ticket plans chart ${chartName(p)} and the result states none; a Statechart: block in the result, in the same format, states what was built`);
      continue;
    }
    for (const t of diff.onlyPlanned) lines.push(`${chartName(p)} planned, not in the built chart: ${transitionText(t)}`);
    for (const t of diff.onlyBuilt) lines.push(`${chartName(p)} built, not planned: ${transitionText(t)}`);
  }
  for (const c of extra) lines.push(`the result states chart ${chartName(c)}, which the ticket does not plan`);
  const more = lines.length - CHART_NOTES_SHOWN;
  const shown = more > 0 ? [...lines.slice(0, CHART_NOTES_SHOWN), `+${more} more`] : lines;
  return shown.map((text) => ({ kind: "chart", text }));
}

/** The claim answer's ask, when the ticket plans a chart: state the chart of what was built in the result. */
function builtChartAsk(body: string | undefined): Record<string, unknown> {
  const planned = body && /state[\s-]?chart/i.test(body) ? parseStatecharts(body) : [];
  if (!planned.length) return {};
  const names = planned.map(chartName).join(", ");
  return {
    _statechart:
      `This ticket plans ${planned.length === 1 ? `a statechart, ${names}` : `${planned.length} statecharts, ${names}`}. ` +
      `End your task_complete result with ${planned.length === 1 ? "a Statechart: block" : "one Statechart: block each, with the same names,"} ` +
      `in the same format, stating what you actually built. The owner reads it against the plan; ` +
      `a difference is a note on the landing, not a refusal.`,
  };
}

const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[a-z0-9]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$/i;

// ── the gate ────────────────────────────────────────────────────────────────
//
// One code path for every caller: a ticket landing (`landTicket`) and a
// ticketless `tdmcli check` (check-cli.ts) both come here.

/** What the decision gate made of one diff. `notes` never change the outcome. */
export type GateOutcome =
  /** An owner rule says no. `hits` and `findings` are the deny ones only. */
  | { status: "denied"; hits: Hit[]; findings: Finding[]; notes: LandingNote[]; detection: Detection; rules: RuleRead[] }
  /** Something new no rule decides: these questions are open for the owner. */
  | { status: "asked"; questions: DecisionQuestion[]; notes: LandingNote[]; detection: Detection; rules: RuleRead[] }
  | { status: "clean"; notes: LandingNote[]; detection: Detection; rules: RuleRead[] }
  /** The rules file (or the questions file) cannot be used. */
  | { status: "error"; file: string; ruleId?: string; error: string };

/**
 * Run the owner's rules and the built-in detectors over `base`..`head`
 * (commits or tree ids), record the rule fires, refuse on a deny, else park
 * the asks as questions (resolving the subject's earlier open ones that no
 * longer apply). Detection runs in the main checkout, so a rule scoped to a
 * repo names the repo, not the worktree the diff came from. Reads git only:
 * the repo, its index and its refs are never changed. Writes only the
 * questions file and the fire log beside the rules file.
 */
export async function runDecisionGate(input: {
  /** `cwd`: where the diff came from; `mainRoot`: the repo's main checkout. */
  repo: { cwd: string; mainRoot: string };
  base: string;
  head: string;
  /** The branch questions are filed under: the integration branch, or the checked-out one. */
  branch: string;
  source: GateSource;
  env?: Env;
}): Promise<GateOutcome> {
  const { repo, base, head, branch, source } = input;
  const env = input.env ?? process.env;
  let detection: Detection;
  let rules: Rule[];
  try {
    rules = loadRules(env).rules;
    detection = await detectDecisions({ cwd: repo.mainRoot, base, head, rules, env });
  } catch (err) {
    if (!(err instanceof RulesFileError)) throw err;
    return { status: "error", file: err.file, ...(err.ruleId ? { ruleId: err.ruleId } : {}), error: err.message };
  }
  recordFires(
    env,
    detection,
    "ticket" in source
      ? { repo: repo.mainRoot, taskId: source.ticket.taskId, ticketId: source.ticket.ticketId }
      : { repo: repo.mainRoot, from: source.from }
  );
  const notes = async () => landingNotes(repo.cwd, base, head, detection);
  const read = rulesRead(rules, detection);
  const deniedHits = detection.hits.filter((h) => h.verdict === "deny");
  const deniedFindings = detection.findings.filter(
    (f) =>
      f.verdict === "deny" &&
      !deniedHits.some((h) => h.ruleId === f.ruleId && h.file === f.file && h.line === f.line)
  );
  if (deniedHits.length || deniedFindings.length) {
    return { status: "denied", hits: deniedHits, findings: deniedFindings, notes: await notes(), detection, rules: read };
  }
  const where: ParkWhere =
    "ticket" in source
      ? { repo: repo.mainRoot, branch, ticket: source.ticket, ...(source.reason ? { reason: source.reason } : {}) }
      : { repo: repo.mainRoot, branch, from: source.from };
  let questions: DecisionQuestion[];
  let refused: DecisionQuestion[];
  const sources = new Map<string, { hit?: Hit; finding?: Finding }>();
  try {
    ({ open: questions, refused } = parkQuestions(
      env,
      where,
      asksOf(detection, source, repo.mainRoot, sources),
      "ticket" in source && !!source.repoName,
      changeFingerprint(detection.change)
    ));
  } catch (err) {
    return { status: "error", file: questionsPath(env), error: err instanceof Error ? err.message : String(err) };
  }
  if (refused.length) {
    // The owner answered no, once, to this diff: refused as a deny rule would, and no rule was saved.
    const said = (q: DecisionQuestion, say: string | undefined) => `${say ? `${say} ` : ""}The owner refused this landing (${q.id}).`;
    const hits: Hit[] = [];
    const findings: Finding[] = [];
    for (const q of refused) {
      const from = sources.get(q.key);
      if (from?.hit) hits.push({ ...from.hit, verdict: "deny", say: said(q, from.hit.say) });
      if (from?.finding) findings.push({ ...from.finding, verdict: "deny", say: said(q, from.finding.say ?? from.finding.reason) });
    }
    return { status: "denied", hits, findings, notes: await notes(), detection, rules: read };
  }
  if (questions.length) return { status: "asked", questions, notes: await notes(), detection, rules: read };
  return { status: "clean", notes: await notes(), detection, rules: read };
}

/** Every rule in scope for the diff, in the rules file's order, and whether it fired: a hit, or a finding it settled. */
function rulesRead(rules: Rule[], d: Detection): RuleRead[] {
  const fired = new Set<string>([...d.hits.map((h) => h.ruleId), ...d.findings.flatMap((f) => (f.ruleId ? [f.ruleId] : []))]);
  return rulesInScope(rules, d.change).map((r) => ({ id: r.id, verdict: r.verdict, fired: fired.has(r.id) }));
}

// ── the landing record (TDM-88) ─────────────────────────────────────────────
//
// What `tdmcli trace` reads back from the board: the worktree the ticket was
// worked in, the check's exit code and time, and the rules read for the diff.
// Lines of the landing note on the result; for a failed check, the same lines
// in a progress report on the task, the last landing attempt.

/** The record's lines. `repo` prefixes each line in a landing across several repos. */
export function landingRecord(l: { check?: CheckRun; rules?: RuleRead[]; worktree?: WorkedIn }, repo?: string): string[] {
  const at = repo ? `${repo}: ` : "";
  const lines: string[] = [];
  if (l.worktree) lines.push(`${at}Worked in ${l.worktree.path}${l.worktree.branch ? ` on branch ${l.worktree.branch}` : ""}.`);
  if (l.check) {
    const took = typeof l.check.durationMs === "number" ? ` after ${(l.check.durationMs / 1000).toFixed(1)}s` : "";
    lines.push(`${at}Check \`${oneLine(l.check.command)}\` exited ${l.check.exitCode}${took}.`);
  }
  if (l.rules) {
    const each = l.rules.map((r) => `${r.id} (${r.verdict}, ${r.fired ? "fired" : "not fired"})`);
    lines.push(`${at}Rules read: ${each.length ? each.join(", ") : "none in scope"}.`);
  }
  return lines;
}

/** The first line of a progress report that records a landing attempt. */
export const LANDING_ATTEMPT = "Landing attempt: nothing landed.";

/** What a landing record says, per repo ("" for a landing in one repo). */
export type LandingRecordRead = {
  repo?: string;
  worktree?: WorkedIn;
  check?: { command: string; exitCode: number; durationMs?: number };
  rules?: RuleRead[];
};

/** Read the record's lines back out of a result or a progress report. Lines it does not know are skipped. */
export function readLandingRecord(text: string | undefined): LandingRecordRead[] {
  const byRepo = new Map<string, LandingRecordRead>();
  const of = (repo: string | undefined) => {
    const key = repo ?? "";
    let r = byRepo.get(key);
    if (!r) byRepo.set(key, (r = repo ? { repo } : {}));
    return r;
  };
  for (const raw of (text ?? "").split("\n")) {
    const line = raw.trim();
    let m = /^(?:([\w.-]+): )?Worked in (.+?)(?: on branch (\S+))?\.$/.exec(line);
    if (m) {
      of(m[1]).worktree = { path: m[2], ...(m[3] ? { branch: m[3] } : {}) };
      continue;
    }
    m = /^(?:([\w.-]+): )?Check `(.*)` exited (-?\d+)(?: after (\d+(?:\.\d+)?)s)?\.$/.exec(line);
    if (m) {
      of(m[1]).check = { command: m[2], exitCode: Number(m[3]), ...(m[4] ? { durationMs: Math.round(Number(m[4]) * 1000) } : {}) };
      continue;
    }
    m = /^(?:([\w.-]+): )?Rules read: (.*)\.$/.exec(line);
    if (m) {
      const rules: RuleRead[] = [];
      for (const r of m[2].matchAll(/([^\s,()]+) \((deny|ask|allow), (fired|not fired)\)/g)) {
        rules.push({ id: r[1], verdict: r[2] as Verdict, fired: r[3] === "fired" });
      }
      of(m[1]).rules = rules;
    }
  }
  return [...byRepo.values()];
}

async function diffStat(cwd: string, from: string, to: string): Promise<DiffStat> {
  const stat: DiffStat = {
    files: 0,
    added: 0,
    deleted: 0,
    testFiles: 0,
    testLinesAdded: 0,
    newTestFiles: 0,
  };
  const numstat = await gitOut(cwd, ["diff", "--numstat", from, to]);
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [a, d, file] = line.split("\t");
    stat.files += 1;
    stat.added += Number(a) || 0;
    stat.deleted += Number(d) || 0;
    if (TEST_FILE.test(file ?? "")) {
      stat.testFiles += 1;
      stat.testLinesAdded += Number(a) || 0;
    }
  }
  const added = await gitOut(cwd, ["diff", "--name-only", "--diff-filter=A", from, to]);
  stat.newTestFiles = added.split("\n").filter((f) => f && TEST_FILE.test(f)).length;
  return stat;
}

// ── who wrote it: the trailer block (TDM-82) ────────────────────────────────
//
// Every landed commit ends with git trailers naming the ticket, the agent that
// held the claim, the model it stated on canvas_connect, its planner and, for a
// worker agent_launch started, the launch. Trailers because `git log` and
// `git interpret-trailers` read them with no Tandem installed.

/** Who wrote a landed commit, as its trailer block says. */
export type Provenance = {
  /** The ticket ref, e.g. TDM-81. Left out when the ticket has none. */
  ticket?: string;
  /** The claim holder's name. */
  agent: string;
  /** The model the agent stated on canvas_connect; `unknown` when it stated none. */
  model: string;
  /** The name of the agent its parentAgentId names. Left out when there is none. */
  planner?: string;
  /** The launch, only for a worker agent_launch started. */
  launch?: { id: string; harness: string };
};

/** The trailer keys, in the order they are written. */
export const TRAILER_KEYS = {
  ticket: "Tandem-Ticket",
  agent: "Tandem-Agent",
  model: "Tandem-Model",
  planner: "Tandem-Planner",
  launch: "Tandem-Launch",
} as const;

/** A trailer value is one line. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The trailer block's lines, `Key: value` each. */
export function trailerLines(p: Provenance): string[] {
  const lines: string[] = [];
  if (p.ticket && oneLine(p.ticket)) lines.push(`${TRAILER_KEYS.ticket}: ${oneLine(p.ticket)}`);
  lines.push(`${TRAILER_KEYS.agent}: ${oneLine(p.agent) || "unknown"}`);
  lines.push(`${TRAILER_KEYS.model}: ${oneLine(p.model) || "unknown"}`);
  if (p.planner && oneLine(p.planner)) lines.push(`${TRAILER_KEYS.planner}: ${oneLine(p.planner)}`);
  if (p.launch && oneLine(p.launch.id)) {
    const harness = oneLine(p.launch.harness);
    lines.push(`${TRAILER_KEYS.launch}: ${oneLine(p.launch.id)}${harness ? ` (${harness})` : ""}`);
  }
  return lines;
}

/**
 * Read the Tandem trailer block back from a commit message: the keys in its
 * last paragraph, as `git interpret-trailers --parse` finds trailers. undefined
 * when that paragraph holds no `Tandem-Agent`. For TDM-83 (a model rule read at
 * landing) and TDM-84 (`tdmcli trace`).
 */
export function readTrailers(message: string): Provenance | undefined {
  const paragraphs = message.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  const last = paragraphs[paragraphs.length - 1] ?? "";
  const found = new Map<string, string>();
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (m) found.set(m[1].toLowerCase(), m[2].trim());
  }
  const get = (key: string) => found.get(key.toLowerCase()) || undefined;
  const agent = get(TRAILER_KEYS.agent);
  if (agent === undefined) return undefined;
  const p: Provenance = { agent, model: get(TRAILER_KEYS.model) ?? "unknown" };
  const ticket = get(TRAILER_KEYS.ticket);
  if (ticket) p.ticket = ticket;
  const planner = get(TRAILER_KEYS.planner);
  if (planner) p.planner = planner;
  const launch = get(TRAILER_KEYS.launch);
  if (launch) {
    const m = /^(.*?)\s*\(([^()]*)\)$/.exec(launch);
    p.launch = m ? { id: m[1], harness: m[2] } : { id: launch, harness: "" };
  }
  return p;
}

/**
 * The subject is the ticket title on one line; the body is the agent's result;
 * the trailer block, when given, is its own last paragraph, so a result that
 * ends in a trailer-shaped line still gets a blank line before it.
 */
export function commitMessage(title: string, result?: string, trailers?: Provenance): string {
  let subject = title.replace(/\s+/g, " ").trim() || "Tandem ticket";
  if (subject.length > 72) {
    const cut = subject.slice(0, 72);
    subject = cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 72);
  }
  const body = (result ?? "").trim();
  const block = trailers ? trailerLines(trailers).join("\n") : "";
  return [subject, body, block].filter(Boolean).join("\n\n") + "\n";
}

/** One agent of the roster (GET /api/canvas/agents), as far as provenance reads it. */
type RosterAgent = { id?: string; name?: string; model?: string; parentAgentId?: string; registered?: boolean };

/**
 * The roster and `agent`'s row in it: this session's own row when `agent` is
 * this session's claimant, else the registered row of that name, else the row
 * with that id. The one lookup the trailers (landing) and the model rules
 * (claim and landing) read the stated model with. A roster that cannot be read
 * is empty.
 */
async function rosterRow(gateway: Gateway, agent: string): Promise<{ me?: RosterAgent; roster: RosterAgent[] }> {
  let selfId: string | undefined;
  try {
    selfId = gateway.getSession().agentId;
  } catch {
    selfId = undefined;
  }
  let roster: RosterAgent[] = [];
  try {
    const answer = (await gateway.get<{ agents?: RosterAgent[] }>("/api/canvas/agents")) ?? {};
    roster = Array.isArray(answer.agents) ? answer.agents : [];
  } catch {
    roster = [];
  }
  const me =
    (selfId && agent === gateway.claimant() ? roster.find((r) => r.id === selfId) : undefined) ??
    roster.find((r) => r.name === agent && r.registered !== false) ??
    roster.find((r) => r.id === agent);
  return { me, roster };
}

/**
 * Who wrote this ticket's landing, from what the gateway knows at task_complete:
 * the claim holder, its roster row (the model it stated, its parentAgentId and
 * that agent's name) and, for a worker agent_launch started, the launch it was
 * given in `TANDEM_LAUNCH_ID` and `TANDEM_LAUNCH_HARNESS` (launch/spawn.ts).
 * A roster that cannot be read gives `unknown` and no planner; nothing is invented.
 */
export async function landingProvenance(
  gateway: Gateway,
  ticket: { ticketId?: string; claimedBy?: string },
  env: Env = process.env
): Promise<Provenance> {
  const agent = ticket.claimedBy || gateway.claimant();
  const { me, roster } = await rosterRow(gateway, agent);
  const parentId = me?.parentAgentId?.trim();
  const planner = parentId ? (roster.find((r) => r.id === parentId)?.name ?? parentId) : undefined;
  const launchId = env.TANDEM_LAUNCH_ID?.trim();
  return {
    ...(ticket.ticketId ? { ticket: ticket.ticketId } : {}),
    agent,
    model: me?.model?.trim() || "unknown",
    ...(planner ? { planner } : {}),
    ...(launchId ? { launch: { id: launchId, harness: env.TANDEM_LAUNCH_HARNESS?.trim() ?? "" } } : {}),
  };
}

// ── model rules at the claim (TDM-83) ───────────────────────────────────────

/** The owner's model rules, or none when there are none or the file cannot be used (landing reports that one). */
function modelRules(env: Env): Rule[] {
  try {
    return loadRules(env).rules.filter(isModelRule);
  } catch {
    return [];
  }
}

/**
 * The model rules over a claim, before the board is asked for it: a deny rule
 * that catches the claiming agent's stated model (read from the roster, the
 * same lookup as the trailers) refuses it with `model_denied`; an agent that
 * stated no model is refused with `model_unknown` when any deny model rule
 * applies. Undefined: the claim goes ahead. An `ask` does not stop a claim:
 * the landing parks it. Reads nothing from the board when no model rule exists.
 */
export async function claimModelRefusal(
  gateway: Gateway,
  args: Record<string, unknown>,
  env: Env = process.env
): Promise<Record<string, unknown> | undefined> {
  const rules = modelRules(env);
  if (!rules.length) return undefined;
  // The claimant tools.ts `canvas_task_start` claims as: a registered session always claims under its own name.
  let named: string | undefined;
  try {
    named = gateway.getSession().agentName;
  } catch {
    named = undefined;
  }
  const agent = named ? gateway.claimant() : typeof args.agentName === "string" && args.agentName.trim() ? args.agentName.trim() : gateway.claimant();
  const { me } = await rosterRow(gateway, agent);
  const repo = rules.some((r) => r.scope.repos) ? (await findRepo(repoDir(env)))?.mainRoot : undefined;
  const c = matchModel(rules, me?.model, repo);
  if (c?.verdict !== "deny") return undefined;
  return {
    claimed: false,
    refusal: c.refusal,
    reason: modelRefusalReason(c, "this claim"),
    rule: c.rule.id,
    model: c.model,
    _next:
      c.refusal === "model_unknown"
        ? "Nothing was claimed. Call canvas_connect again with `model` set to the model this session runs, then claim again. Never state a model this session does not run."
        : "Nothing was claimed. Do not work this ticket and do not claim it under another name or model. Report the refusal to the planner: a worker on a model the rule allows takes it.",
  };
}

/**
 * The model rules over a landing in the repo at `mainRoot`: the claim holder's
 * stated model, as the trailer block names it. A deny refuses; an ask parks a
 * question (`parkModelQuestion`). Undefined: go on to the diff gate.
 */
function landingModelStop(ctx: LandingContext, input: LandInput, wt: string): Landing | undefined {
  const { repo, integration, env } = ctx;
  const c = matchModel(modelRules(env), input.trailers?.model, repo.mainRoot);
  if (!c || c.verdict === "allow") return undefined;
  if (c.verdict === "deny") {
    return {
      status: "model_denied",
      branch: integration,
      path: wt,
      refusal: c.refusal ?? "model_denied",
      model: c.model,
      ruleId: c.rule.id,
      say: c.rule.say,
      reason: modelRefusalReason(c, "this landing"),
    };
  }
  const ticket = { taskId: input.taskId, ...(input.ticketId ? { ticketId: input.ticketId } : {}), title: input.title };
  try {
    const q = parkModelQuestion(env, { repo: repo.mainRoot, branch: integration, ticket }, c, "landing");
    return { status: "decision", branch: integration, path: wt, questions: [q] };
  } catch (err) {
    return { status: "decision_error", branch: integration, path: wt, file: questionsPath(env), error: err instanceof Error ? err.message : String(err) };
  }
}

// ── usage rules at landing (TDM-104) ────────────────────────────────────────

/** The owner's usage rules, or none when there are none or the file cannot be used (the diff gate reports that one). */
function usageRules(env: Env): Rule[] {
  try {
    return loadRules(env).rules.filter(isUsageRule);
  } catch {
    return [];
  }
}

/**
 * The live numbers of this task's launches that still run, from every board's
 * launches folder: a state.json row for the task that has not exited, and its
 * `<name>.usage.json` written for the same pid. The start that is landing has
 * no usage.jsonl line yet (it is written when the process ends), so this is
 * where its numbers come from. Read only; never throws.
 */
function liveRuns(env: Env, taskId: string): UsageRun[] {
  const root = path.join(defaultDataDir(env as NodeJS.ProcessEnv), "launches");
  let boards: string[];
  try {
    boards = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: UsageRun[] = [];
  for (const board of boards) {
    const dir = path.join(root, board);
    let rows: unknown;
    try {
      rows = (JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")) as { launches?: unknown }).launches;
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows as Array<Record<string, unknown>>) {
      const target = row?.for as { kind?: unknown; taskId?: unknown; ticketId?: unknown } | undefined;
      if (target?.kind !== "task" || target.taskId !== taskId || row.status === "exited" || typeof row.pid !== "number") continue;
      if (typeof row.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(row.name)) continue;
      const live = readLiveUsage(liveUsagePath(dir, row.name));
      if (!live || live.pid !== row.pid) continue;
      out.push({
        kind: "task",
        taskId,
        ...(typeof target.ticketId === "string" ? { ticketId: target.ticketId } : {}),
        wallSec: live.wallSec,
        cpuSec: live.cpuSec,
        peakRssMb: live.peakRssMb,
      });
    }
  }
  return out;
}

/**
 * A ticket's usage reading (decisions.ts `ticketUsage`): its lines of
 * usage.jsonl, one per ended start, and the starts still running. Undefined
 * when there is no record at all: such a ticket is not held by a usage rule.
 */
export function ticketUsageReading(env: Env, ticket: { taskId: string; ticketId?: string }): UsageReading | undefined {
  return ticketUsage([...readUsageRuns(env), ...liveRuns(env, ticket.taskId)], ticket);
}

/** The key of a usage rule's question: one per ticket and rule, however the reading grows. */
const usageQuestionKey = (taskId: string, ruleId: string) => `${taskId}|rule:usage:${ruleId}`;

/**
 * Park the question an `ask` usage rule raises at landing. One per ticket and
 * rule; an open one is brought up to the newest reading. The owner answers it
 * once (`tdmcli decisions answer <id> allow --once`): a reading is one
 * ticket's, so no rule is saved from it. Throws when the questions file cannot be read.
 */
export function parkUsageQuestion(env: Env, where: { repo: string; branch: string; ticket: TicketRef }, c: UsageCatch): DecisionQuestion {
  const { ticket } = where;
  const key = usageQuestionKey(ticket.taskId, c.rule.id);
  const doc = readQuestions(env);
  const who = `${ticket.ticketId ?? ticket.taskId.slice(0, 8)} "${ticket.title}"`;
  const question = `${who}: ${c.text}. Rule ${c.rule.id} says: "${c.rule.say}" Let it land?`;
  const about: DecisionQuestion["about"] = {
    source: "rule",
    kind: "usage",
    name: usageReadingText(c.measure, c.value),
    file: "",
    text: c.text,
    ruleId: c.rule.id,
    say: c.rule.say,
  };
  const open = doc.questions.find((q) => q.status === "open" && q.key === key);
  if (open) {
    if (open.question !== question) {
      Object.assign(open, { question, about });
      writeQuestions(doc, env);
    }
    return open;
  }
  const q: DecisionQuestion = {
    id: `q-${randomUUID().slice(0, 8)}`,
    key,
    status: "open",
    question,
    about,
    repo: where.repo,
    branch: where.branch,
    ticket,
    askedAt: new Date().toISOString(),
  };
  doc.questions.push(q);
  writeQuestions(doc, env);
  return q;
}

/**
 * The usage rules over a landing (TDM-104): the ticket's reading against the
 * owner's usage rules for the repo at `mainRoot`. A deny refuses
 * (`usage_denied`); an ask parks a question, and the owner's once-answer to
 * it decides every later landing of the ticket under that rule: allow lets it
 * through, deny refuses. Undefined: no usage rule holds it, or there is no
 * usage record for the ticket. Reads nothing when there is no usage rule.
 */
function landingUsageStop(ctx: LandingContext, input: LandInput, wt: string): Landing | undefined {
  const { repo, integration, env } = ctx;
  const rules = usageRules(env);
  if (!rules.length) return undefined;
  const c = matchUsage(rules, ticketUsageReading(env, { taskId: input.taskId, ...(input.ticketId ? { ticketId: input.ticketId } : {}) }), repo.mainRoot);
  if (!c || c.verdict === "allow") return undefined;
  const refuse = (reason: string, question?: string): Landing => ({
    status: "usage_denied",
    branch: integration,
    path: wt,
    ruleId: c.rule.id,
    say: c.rule.say,
    reading: c.text,
    reason,
    ...(question ? { question } : {}),
  });
  if (c.verdict === "deny") return refuse(`The owner's rule ${c.rule.id} refuses this landing: ${c.text}. "${c.rule.say}"`);
  const ticket = { taskId: input.taskId, ...(input.ticketId ? { ticketId: input.ticketId } : {}), title: input.title };
  try {
    const key = usageQuestionKey(input.taskId, c.rule.id);
    const once = [...readQuestions(env).questions].reverse().find((q) => q.key === key && q.status === "answered" && q.answer?.once);
    if (once?.answer?.verdict === "allow") return undefined;
    if (once?.answer?.verdict === "deny") return refuse(`${c.text}. "${c.rule.say}" The owner refused this landing (${once.id}).`, once.id);
    const q = parkUsageQuestion(env, { repo: repo.mainRoot, branch: integration, ticket }, c);
    return { status: "decision", branch: integration, path: wt, questions: [q] };
  } catch (err) {
    return { status: "decision_error", branch: integration, path: wt, file: questionsPath(env), error: err instanceof Error ? err.message : String(err) };
  }
}

/** A `Check: \`command\`` line in the ticket body is that ticket's done check. */
export function checkFromBody(body: string | undefined): string | undefined {
  const m = /^\s*check:\s*`([^`\n]+)`/im.exec(body ?? "");
  return m ? m[1].trim() : undefined;
}

async function checkedOutAt(cwd: string, branch: string): Promise<string | undefined> {
  const listed = await gitOut(cwd, ["worktree", "list", "--porcelain"]);
  let current = "";
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length).trim();
    if (line.trim() === `branch refs/heads/${branch}`) return current;
  }
  return undefined;
}

/** A path as one shell word, for a command the owner copies. */
const shellWord = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

const tail = (s: string, n = 3000) => (s.length > n ? `…${s.slice(-n)}` : s);

/**
 * Put the tree that would land into an adopted worktree for the check, without
 * moving its branch. Returns the step that puts the worker's checkout back, or
 * nothing when its files already are that tree. The worktree is clean here.
 */
async function showLandingTree(wt: string, sha: string): Promise<(() => Promise<void>) | undefined> {
  if ((await gitOut(wt, ["rev-parse", "HEAD^{tree}"])) === (await gitOut(wt, ["rev-parse", `${sha}^{tree}`]))) {
    return undefined;
  }
  const onBranch = await git(wt, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const back = onBranch.code === 0 ? onBranch.stdout.trim() : await gitOut(wt, ["rev-parse", "HEAD"]);
  await gitOut(wt, ["checkout", "-q", "--detach", sha]);
  // -f drops only what the check itself changed: the worktree was clean before.
  return async () => void (await gitOut(wt, ["checkout", "-q", "-f", back]));
}

type LandInput = {
  cwd: string;
  taskId: string;
  ticketId?: string;
  title: string;
  result?: string;
  /** The ticket's body: a statechart in it is compared with one the result states. */
  body?: string;
  /** The ticket's epic: finds its branch again when the ticket's own record is missing. */
  epicId?: string;
  checkCommand?: string;
  checkTimeoutMs?: number;
  env?: Env;
  /** Who wrote it: the trailer block the landed commit ends with (`landingProvenance`). Left out: no block. */
  trailers?: Provenance;
};

/** One repo's landing as far as it goes before anything is built: where, onto what, under which settings. */
type LandingContext = {
  repo: Repo;
  env: Env;
  wt: string;
  /** An adopted worktree's path, else "". */
  adopted: string;
  integration: string;
  settings?: RepoSettings;
  settingsNotes: (SettingsNote | RecordNote)[];
  command?: string;
  checkTimeoutMs?: number;
  /** The worktree and its branch, for the landing record. */
  worked: WorkedIn;
};

/** The squashed commit built and gated, not yet checked or moved onto the branch. */
type Staged = { tip: string; sha: string; notes: (LandingNote | ChartNote)[]; check?: CheckRun; rules?: RuleRead[] };

/**
 * Read the ticket's record and commit what is left in a Tandem worktree.
 * Stops with a landing when there is nothing to land from, or an adopted
 * worktree has uncommitted changes.
 */
/**
 * Where git has `branch` checked out, from `git worktree list`: a linked
 * worktree that is still on disk, never the main checkout. Undefined when none.
 */
async function worktreeOn(repo: Repo, branch: string): Promise<string | undefined> {
  const listed = await git(repo.cwd, ["worktree", "list", "--porcelain"]);
  if (listed.code !== 0) return undefined;
  let at = "";
  for (const line of listed.stdout.split("\n")) {
    if (line.startsWith("worktree ")) at = line.slice("worktree ".length).trim();
    else if (line.trim() === `branch refs/heads/${branch}` && at && real(at) !== real(repo.mainRoot) && fs.existsSync(path.join(at, ".git"))) {
      return at;
    }
  }
  return undefined;
}

/**
 * The branch a ticket lands on when its own record is gone: its epic's, from
 * the repo's map (`tandem.<epic>.branch`, or `loose`). Empty when no such
 * branch exists, and always in a repo with settings, where a ticket may land
 * on a branch of its own.
 */
async function epicBranchOf(repo: Repo, epicId: string | undefined, env: Env): Promise<string> {
  if (claimSettings(repo.mainRoot, env)) return "";
  const epicKey = epicId ? slugify(epicId) : "loose";
  const mapped = (await git(repo.cwd, ["config", "--local", "--get", `tandem.${epicKey}.branch`])).stdout.trim();
  return mapped && (await branchExists(repo.cwd, mapped)) ? mapped : "";
}

async function openLanding(input: LandInput): Promise<{ ctx: LandingContext } | { landing: Landing }> {
  const repo = await findRepo(input.cwd);
  if (!repo) return { landing: { status: "no_workspace" } };
  const env = input.env ?? process.env;
  const key = ticketKey(input);
  const rec = await ticketRecord(repo.cwd, key);
  // An adopted worktree is the worker's own: Tandem lands from it but never
  // commits in it, moves its branch, or removes it.
  const adopted = rec.workspace ?? "";
  const wip = rec.wip || `${WIP_PREFIX}${key}`;
  const expected = adopted || rec.worktree || path.join(worktreeRoot(repo, env), key.toUpperCase());
  let wt = expected;
  const settingsNotes: (SettingsNote | RecordNote)[] = [];
  if (!adopted && !fs.existsSync(path.join(wt, ".git"))) {
    // Not where the record (or Tandem's own folder) says: git's list finds it by its branch.
    const at = await worktreeOn(repo, wip);
    if (at) {
      wt = at;
      settingsNotes.push({ kind: "record", text: `this ticket's worktree was not at ${expected}; it landed from ${at}, which has ${wip} checked out` });
    }
  }
  if (!fs.existsSync(path.join(wt, ".git"))) {
    // No worktree. Commits of the ticket's on Tandem's branch for it are never passed over:
    // with nothing to land them from, the completion is refused.
    if (!adopted && (await branchExists(repo.cwd, wip))) {
      const onto = rec.integration || (await epicBranchOf(repo, input.epicId, env));
      const held = !onto || (await git(repo.cwd, ["merge-base", "--is-ancestor", wip, onto])).code !== 0;
      if (held) return { landing: { status: "no_workspace", missing: wt, unlanded: wip } };
    }
    return { landing: { status: "no_workspace", ...(rec.integration ? { missing: wt } : {}) } };
  }

  // The settings the ticket was claimed under, never the file as it is now.
  const settings = rec.settings;
  let integration = rec.integration ?? "";
  if (!integration) {
    // No record of where this ticket lands. If the folder is not the worktree Tandem made
    // for it, there is nothing of the ticket's here. If it is, the work in it is never
    // passed over: it lands on the epic's branch, or the completion is refused.
    const on = await git(wt, ["symbolic-ref", "-q", "--short", "HEAD"]);
    if (on.code !== 0 || on.stdout.trim() !== wip) return { landing: { status: "no_workspace" } };
    const mapped = await epicBranchOf(repo, input.epicId, env);
    if (!mapped) {
      return {
        landing: {
          status: "blocked",
          branch: "",
          reason:
            `Tandem made ${wt} (branch ${wip}) for this ticket but has no record of the branch it ` +
            `lands on, so nothing landed and the ticket is still executing. Do not move the work ` +
            `yourself: tell the human it is on ${wip}.`,
        },
      };
    }
    integration = mapped;
    settingsNotes.push({ kind: "record", text: `this ticket's record of its landing branch was missing; it landed on its epic's branch ${mapped}` });
  }

  if ((await gitOut(wt, ["status", "--porcelain"])) !== "") {
    if (adopted) {
      return {
        landing: {
          status: "blocked",
          branch: integration,
          reason:
            `${wt} has uncommitted changes. It is your own worktree, so Tandem does not commit there ` +
            `for you: commit what belongs to this ticket, remove the rest, then call task_complete again.`,
        },
      };
    }
    // Everything in a Tandem worktree belongs to this ticket, so sweep it all in.
    await gitOut(wt, ["add", "-A"]);
    await gitOut(wt, ["commit", "--no-verify", "-q", "-m", "wip"]);
  }

  let command = input.checkCommand?.trim();
  let checkTimeoutMs = input.checkTimeoutMs;
  if (settings?.check === "none") {
    if (command) settingsNotes.push({ kind: "settings", text: `check: none for this repo (repos.json), so \`${command}\` did not run` });
    command = undefined;
  } else if (settings?.check && settings.check !== "ticket") {
    command = settings.check;
  }
  if (settings?.checkTimeout) checkTimeoutMs = settings.checkTimeout * 1000;
  if (settings?.gate === "off") {
    settingsNotes.push({ kind: "settings", text: "the decision gate is off for this repo (repos.json): no rule or detector was run" });
  }
  const on = (await git(wt, ["symbolic-ref", "-q", "--short", "HEAD"])).stdout.trim();
  const worked: WorkedIn = { path: wt, ...(on ? { branch: on } : {}) };
  return { ctx: { repo, env, wt, adopted, integration, settings, settingsNotes, command, checkTimeoutMs, worked } };
}

/**
 * Build the squashed commit on the branch's current tip and run the decision
 * gate on it. No branch moves. `repoName`, in a landing across several repos,
 * files the gate's questions under this repo as well as the ticket.
 */
async function stageLanding(ctx: LandingContext, input: LandInput, repoName?: string): Promise<{ staged: Staged } | { landing: Landing }> {
  const { repo, wt, adopted, integration, settings, env } = ctx;
  // Who wrote it, before what it is: a model rule reads the claim holder's stated model, also
  // for a claim made before the rule was saved. `gate: off` is about the diff and does not skip it.
  const byModel = landingModelStop(ctx, input, wt);
  if (byModel) return { landing: byModel };
  // What the ticket's workers used, before the diff: also about the ticket, not the code (TDM-104).
  const byUsage = landingUsageStop(ctx, input, wt);
  if (byUsage) return { landing: byUsage };
  const head = await gitOut(wt, ["rev-parse", "HEAD"]);
  const tip = await gitOut(repo.cwd, ["rev-parse", `refs/heads/${integration}`]);

  // Merge in the object database only: the worktree is not touched until the
  // result is known to be clean.
  const merged = await git(repo.cwd, ["merge-tree", "--write-tree", "--name-only", tip, head]);
  const lines = merged.stdout.split("\n");
  if (merged.code === 1) {
    const end = lines.indexOf("", 1);
    const files = [...new Set(lines.slice(1, end === -1 ? undefined : end).filter(Boolean))];
    return { landing: { status: "conflict", branch: integration, path: wt, files } };
  }
  if (merged.code !== 0) {
    throw new Error(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim()}`);
  }
  const tree = lines[0].trim();
  if (tree === (await gitOut(repo.cwd, ["rev-parse", `${tip}^{tree}`]))) {
    return { landing: { status: "no_changes", branch: integration, path: wt } };
  }

  const sha = await gitOut(repo.cwd, ["commit-tree", tree, "-p", tip, "-F", "-"], commitMessage(input.title, input.result, input.trailers));
  // A Tandem worktree now holds exactly the tree that would land. An adopted
  // one keeps its branch; it is shown that tree only while the check runs.
  if (!adopted) await gitOut(wt, ["reset", "--hard", "-q", sha]);

  // The decision gate: the owner's rules and the built-in detectors over
  // exactly what would land. A script decides; the agent's report is not read.
  // Run from the main checkout so a rule's `scope.repos` names the repo, not
  // whichever worktree the agent happens to be in.
  const ticket = { taskId: input.taskId, ...(input.ticketId ? { ticketId: input.ticketId } : {}), title: input.title };
  const reason = input.result?.replace(/\s+/g, " ").trim().slice(0, 240);
  // `gate: off` in the settings the ticket was claimed under skips it, and the landing says so.
  const gate: GateOutcome | { status: "off"; notes: LandingNote[] } =
    settings?.gate === "off"
      ? { status: "off", notes: [] }
      : await runDecisionGate({
          repo,
          base: tip,
          head: sha,
          branch: integration,
          source: { ticket, ...(reason ? { reason } : {}), ...(repoName ? { repoName } : {}) },
          env,
        });
  if (gate.status === "error") {
    return {
      landing: {
        status: "decision_error",
        branch: integration,
        path: wt,
        file: gate.file,
        ...(gate.ruleId ? { ruleId: gate.ruleId } : {}),
        error: gate.error,
      },
    };
  }
  if (gate.status === "denied") {
    return { landing: { status: "decision_denied", branch: integration, path: wt, hits: gate.hits, findings: gate.findings } };
  }
  if (gate.status === "asked") return { landing: { status: "decision", branch: integration, path: wt, questions: gate.questions } };
  return {
    staged: {
      tip,
      sha,
      notes: [...gate.notes, ...chartNotes(input.body, input.result)],
      ...(gate.status === "clean" ? { rules: gate.rules } : {}),
    },
  };
}

/** Run the check on the staged tree. A failure is the landing; undefined when it passed or there is none. */
async function checkStaged(ctx: LandingContext, s: Staged): Promise<Landing | undefined> {
  const { wt, adopted, command, checkTimeoutMs, integration } = ctx;
  if (!command) return undefined;
  const putBack = adopted ? await showLandingTree(wt, s.sha) : undefined;
  let ran: Ran;
  const started = Date.now();
  try {
    ran = await run(command, [], {
      cwd: wt,
      shell: true,
      timeoutMs: checkTimeoutMs ?? 300_000,
    });
  } finally {
    await putBack?.();
  }
  s.check = { command, exitCode: ran.code, output: tail(`${ran.stdout}${ran.stderr}`.trim()), durationMs: Date.now() - started };
  if (ran.code !== 0) {
    return { status: "check_failed", branch: integration, path: wt, check: s.check, ...(s.rules ? { rules: s.rules } : {}), worktree: ctx.worked };
  }
  return undefined;
}

/**
 * Nothing to land, and the ticket has a check: it runs on the branch's tree as
 * it is, since that is what the ticket would be done on. Passes: `no_changes`
 * with the check. Fails or cannot run: `check_failed`, `unchanged`. No check:
 * the landing as it was.
 */
async function checkUnchanged(ctx: LandingContext, landing: Extract<Landing, { status: "no_changes" }>): Promise<Landing> {
  const { repo, wt, command, checkTimeoutMs, integration } = ctx;
  if (!command) return landing;
  const tip = await gitOut(repo.cwd, ["rev-parse", `refs/heads/${integration}`]);
  // The worktree is clean here; its files are shown the branch's tree only while the check runs.
  const putBack = await showLandingTree(wt, tip);
  let ran: Ran;
  try {
    ran = await run(command, [], { cwd: wt, shell: true, timeoutMs: checkTimeoutMs ?? 300_000 });
  } finally {
    await putBack?.();
  }
  const check: CheckRun = { command, exitCode: ran.code, output: tail(`${ran.stdout}${ran.stderr}`.trim()) };
  if (ran.code !== 0) return { status: "check_failed", branch: integration, path: wt, check, unchanged: true };
  return { ...landing, check };
}

/**
 * Move the branch to the staged commit. `raced`: it moved since it was read,
 * so nothing was changed here. A branch checked out somewhere is moved by
 * fast-forwarding that checkout (`held` says so), never by rewriting the ref
 * under it.
 */
async function moveStaged(ctx: LandingContext, s: Staged): Promise<{ moved: true; held: boolean } | { raced: true } | { landing: Landing }> {
  const { repo, integration } = ctx;
  const heldBy = await checkedOutAt(repo.cwd, integration);
  if (heldBy) {
    // Someone has the integration branch open. Fast-forward THEIR checkout so
    // its files follow the branch; refuse rather than desync it.
    if ((await gitOut(heldBy, ["rev-parse", "HEAD"])) !== s.tip) return { raced: true };
    const ff = await git(heldBy, ["merge", "--ff-only", "-q", s.sha]);
    if (ff.code !== 0) {
      return {
        landing: {
          status: "blocked",
          branch: integration,
          reason: `${integration} is checked out at ${heldBy} and could not fast-forward: ${ff.stderr.trim()}`,
        },
      };
    }
    return { moved: true, held: true };
  }
  const cas = await git(repo.cwd, ["update-ref", `refs/heads/${integration}`, s.sha, s.tip]);
  if (cas.code !== 0) return { raced: true }; // the tip moved under us: recompute on the new one
  return { moved: true, held: false };
}

/** The landed answer, once the branch is on the staged commit. */
async function landedOf(ctx: LandingContext, s: Staged): Promise<Extract<Landing, { status: "landed" }>> {
  const { repo, integration, settings, settingsNotes } = ctx;
  const { tip, sha, notes, check, rules } = s;
  const patch = await gitOut(repo.cwd, ["diff-tree", "-p", tip, sha]);
  const patchId = (await gitOut(repo.cwd, ["patch-id", "--stable"], patch)).split(" ")[0] ?? "";
  if (settings?.base) {
    // Nothing is rebased: the owner hears how far the base line has moved on.
    const behind = await git(repo.cwd, ["rev-list", "--count", `${sha}..refs/heads/${settings.base}`]);
    const n = Number(behind.stdout.trim());
    if (behind.code === 0 && n > 0) {
      settingsNotes.push({ kind: "settings", text: `${integration} is ${n} commit(s) behind ${settings.base}; nothing was rebased` });
    }
  }
  const all = [...notes, ...settingsNotes];
  const own = settings?.land === "ticket";
  return {
    status: "landed",
    sha,
    branch: integration,
    previousTip: tip,
    patchId,
    stat: await diffStat(repo.cwd, tip, sha),
    ...(check ? { check } : {}),
    ...(rules ? { rules } : {}),
    worktree: ctx.worked,
    ...(all.length ? { notes: all } : {}),
    ...(own ? { land: "ticket" as const, push: `git -C ${shellWord(repo.mainRoot)} push -u origin ${integration}` } : {}),
  };
}

export async function landTicket(input: LandInput): Promise<Landing> {
  const opened = await openLanding(input);
  if ("landing" in opened) return opened.landing;
  const { ctx } = opened;
  for (let attempt = 0; attempt < 5; attempt++) {
    const staged = await stageLanding(ctx, input);
    if ("landing" in staged) return staged.landing.status === "no_changes" ? checkUnchanged(ctx, staged.landing) : staged.landing;
    const failed = await checkStaged(ctx, staged.staged);
    if (failed) return failed;
    const moved = await moveStaged(ctx, staged.staged);
    if ("raced" in moved) continue;
    if ("landing" in moved) return moved.landing;
    return landedOf(ctx, staged.staged);
  }
  return {
    status: "blocked",
    branch: ctx.integration,
    reason: `${ctx.integration} kept moving while this ticket was landing; call task_complete again.`,
  };
}

// ── one ticket, several repos ───────────────────────────────────────────────
//
// A workspace that is a plain folder holding repos (workspace.ts): a ticket
// names the repos it touches (ticket-repos.ts), gets a worktree in each under
// that repo's own settings, and lands in every one or in none.

/**
 * The environment for one repo of a workspace. `TANDEM_VCS_WORKTREES`, when
 * set, gets a folder per repo inside it, so two repos never share a worktree
 * path. Everything else is the caller's.
 */
export function repoEnv(env: Env, repoName: string): Env {
  const override = env.TANDEM_VCS_WORKTREES?.trim();
  return override ? { ...env, TANDEM_VCS_WORKTREES: path.join(override, repoName) } : env;
}

/** One repo's part of a landing across several: its landing, named. */
export type RepoLanding = Landing & {
  repo: string;
  /** The repo's main checkout. */
  mainRoot: string;
  /** Moved, then put back because another repo stopped the landing (or the board refused it). False: could not be put back. */
  rolledBack?: boolean;
};

/** What stops a landing. Every other status lets it go ahead. */
type Refusal = "decision_error" | "model_denied" | "usage_denied" | "decision_denied" | "conflict" | "blocked" | "check_failed" | "decision";
const REFUSALS: readonly Refusal[] = ["decision_error", "model_denied", "usage_denied", "decision_denied", "conflict", "blocked", "check_failed", "decision"];
const isRefusal = (s: string): s is Refusal => (REFUSALS as readonly string[]).includes(s);

/**
 * A landing across several repos. `landed`: every repo landed, had no change,
 * or has no Tandem worktree for this ticket. Otherwise nothing moved (or what
 * moved was put back, `rolledBack` on each), `status` is the most serious
 * refusal and `repo` the repo it came from.
 */
export type MultiLanding = { status: "landed"; repos: RepoLanding[] } | { status: Refusal; repo: string; repos: RepoLanding[] };

/**
 * Land one ticket in several repos, all or none. Phase one builds the squashed
 * commit and runs the decision gate in every repo, then (only if every gate
 * passed) runs each repo's check, stopping at the first failure. No branch
 * moves in phase one. Phase two moves the branches one after another,
 * branches not checked out anywhere first. If a move finds its branch moved
 * underneath, or a checked-out branch cannot fast-forward, the branches
 * already moved are put back with `rollbackLanding` and the landing is
 * `blocked`, naming that repo. A put-back fails (`rolledBack: false`) only for
 * a branch checked out somewhere, whose checkout was fast-forwarded, or one a
 * later commit landed on top of; the answer says so. Worktrees are left as
 * they are for a retry.
 */
export async function landTicketRepos(
  input: Omit<LandInput, "cwd" | "checkCommand"> & { repos: Array<{ name: string; cwd: string; checkCommand?: string }> }
): Promise<MultiLanding> {
  const env = input.env ?? process.env;
  const out = new Map<string, RepoLanding>();
  type Open = { name: string; ctx: LandingContext; input: LandInput };
  const opened: Open[] = [];
  for (const r of input.repos) {
    const one: LandInput = { ...input, cwd: r.cwd, checkCommand: r.checkCommand, env: repoEnv(env, r.name) };
    const o = await openLanding(one);
    if ("landing" in o) out.set(r.name, { ...o.landing, repo: r.name, mainRoot: (await findRepo(r.cwd))?.mainRoot ?? r.cwd });
    else opened.push({ name: r.name, ctx: o.ctx, input: one });
  }
  const named = (o: Open, l: Landing): RepoLanding => ({ ...l, repo: o.name, mainRoot: o.ctx.repo.mainRoot });
  const ordered = () => input.repos.map((r) => out.get(r.name)).filter((x): x is RepoLanding => !!x);
  const refused = (): MultiLanding | undefined => {
    const all = ordered();
    for (const status of REFUSALS) {
      const hit = all.find((l) => l.status === status);
      if (hit) return { status, repo: hit.repo, repos: all };
    }
    return undefined;
  };

  const staged: Array<{ o: Open; s: Staged }> = [];
  const unchanged: Array<{ o: Open; l: Extract<Landing, { status: "no_changes" }> }> = [];
  for (const o of opened) {
    const st = await stageLanding(o.ctx, o.input, o.name);
    if ("landing" in st) {
      out.set(o.name, named(o, st.landing));
      if (st.landing.status === "no_changes") unchanged.push({ o, l: st.landing });
    } else staged.push({ o, s: st.staged });
  }
  const stop = refused();
  if (stop) return stop;
  // A repo with no change and a check: the check runs on its branch as it is.
  for (const x of unchanged) {
    const l = await checkUnchanged(x.o.ctx, x.l);
    out.set(x.o.name, named(x.o, l));
    if (l.status === "check_failed") return refused()!;
  }
  for (const x of staged) {
    const failed = await checkStaged(x.o.ctx, x.s);
    if (failed) {
      out.set(x.o.name, named(x.o, failed));
      return refused()!;
    }
  }

  // A branch checked out somewhere is moved by fast-forwarding that checkout,
  // which cannot be undone without touching it: move those last.
  const held = new Map<Open, boolean>();
  for (const x of staged) held.set(x.o, !!(await checkedOutAt(x.o.ctx.repo.cwd, x.o.ctx.integration)));
  const order = [...staged].sort((a, b) => Number(held.get(a.o)) - Number(held.get(b.o)));
  const moved: Array<{ o: Open; s: Staged }> = [];
  for (const x of order) {
    const m = await moveStaged(x.o.ctx, x.s);
    if ("moved" in m) {
      moved.push(x);
      continue;
    }
    const stopped: Landing =
      "landing" in m
        ? m.landing
        : {
            status: "blocked",
            branch: x.o.ctx.integration,
            reason: `${x.o.ctx.integration} in ${x.o.name} moved while this ticket was landing, so nothing landed; call task_complete again.`,
          };
    out.set(x.o.name, named(x.o, stopped));
    for (const y of moved.reverse()) {
      const back = await rollbackLanding(y.o.ctx.repo.cwd, { branch: y.o.ctx.integration, sha: y.s.sha, previousTip: y.s.tip });
      out.set(y.o.name, {
        ...named(y.o, {
          status: "blocked",
          branch: y.o.ctx.integration,
          reason: back
            ? `${y.o.ctx.integration} in ${y.o.name} was moved and then put back, because ${x.o.name} could not land.`
            : `${y.o.ctx.integration} in ${y.o.name} landed ${y.s.sha.slice(0, 10)} and could NOT be put back (it is checked out somewhere, or something landed on top). Tell the human.`,
        }),
        rolledBack: back,
      });
    }
    return { status: "blocked", repo: x.o.name, repos: ordered() };
  }
  for (const x of staged) out.set(x.o.name, named(x.o, await landedOf(x.o.ctx, x.s)));
  return { status: "landed", repos: ordered() };
}

/** Undo a landing the board then refused. Only if nothing landed on top of it. */
export async function rollbackLanding(
  cwd: string,
  landed: { branch: string; sha: string; previousTip: string }
): Promise<boolean> {
  if (await checkedOutAt(cwd, landed.branch)) return false;
  const r = await git(cwd, [
    "update-ref",
    `refs/heads/${landed.branch}`,
    landed.previousTip,
    landed.sha,
  ]);
  return r.code === 0;
}

export async function removeWorkspace(
  cwd: string,
  ticket: { taskId: string; ticketId?: string },
  env: Env = process.env
): Promise<void> {
  const repo = await findRepo(cwd);
  if (!repo) return;
  const key = ticketKey(ticket);
  const rec = await ticketRecord(repo.cwd, key);
  if (rec.settings) return removeRecorded(repo, key, rec);
  // An adopted worktree and its branch are the worker's: only Tandem's record of them goes.
  const adopted = rec.workspace ?? "";
  if (!adopted) {
    const wip = `${WIP_PREFIX}${key}`;
    // Where the landing found it: Tandem's own folder, else wherever git lists its branch.
    const at = (await worktreeOn(repo, wip)) ?? path.join(worktreeRoot(repo, env), key.toUpperCase());
    await git(repo.cwd, ["worktree", "remove", "--force", at]);
    await git(repo.cwd, ["branch", "-D", wip]);
  }
  await unsetConfig(repo.cwd, `tandem.${key}.integration`);
  await unsetConfig(repo.cwd, `tandem.${key}.workspace`);
}

/**
 * After a landing in a repo with settings: remove only what the ticket's
 * record says Tandem made. The worktree goes only if git still lists it at
 * that path with the ticket's private branch checked out; the private branch
 * goes only if it is the recorded one. A `land: ticket` branch is kept, and so
 * is the name, so a reopened ticket lands a second commit on the same branch.
 */
async function removeRecorded(repo: Repo, key: string, rec: TicketRecord): Promise<void> {
  if (!rec.workspace && rec.worktree && rec.wip) {
    const listed = await git(repo.cwd, ["worktree", "list", "--porcelain"]);
    let at = "";
    let mine = false;
    for (const line of listed.stdout.split("\n")) {
      if (line.startsWith("worktree ")) at = line.slice("worktree ".length).trim();
      else if (line.trim() === `branch refs/heads/${rec.wip}` && real(at) === real(rec.worktree)) mine = true;
    }
    if (mine) await git(repo.cwd, ["worktree", "remove", "--force", rec.worktree]);
    await git(repo.cwd, ["branch", "-D", rec.wip]);
  }
  const keep = new Set(rec.target ? ["name", "target"] : []);
  for (const k of ["integration", "workspace", "settings", "name", "worktree", "wip", "target"]) {
    if (!keep.has(k) && (rec as Record<string, unknown>)[k] !== undefined) {
      await unsetConfig(repo.cwd, `tandem.${key}.${k}`);
    }
  }
}

/**
 * A landed ticket's worktree and private branch stay: TANDEM_KEEP_WORKTREES=1,
 * or the older name TANDEM_VCS_KEEP=1. A ticket that did not land keeps both
 * either way.
 */
export function keepWorktrees(env: Env = process.env): boolean {
  return env.TANDEM_KEEP_WORKTREES?.trim() === "1" || env.TANDEM_VCS_KEEP?.trim() === "1";
}

/** A worktree Tandem made for a ticket, as `tdmcli gc` reads it. */
export type TandemWorktree = {
  /** The repo's main checkout. */
  mainRoot: string;
  /** The ticket's key in git config (`tandem.<key>.*`): `tdm-5`. */
  key: string;
  path: string;
  /** Its private branch, `tandem-wip/<name>`. */
  branch: string;
  /** Git lists it and the folder is not there. */
  missing: boolean;
};

/**
 * The linked worktrees of a repo that are on a Tandem private branch
 * (`tandem-wip/...`), each with its ticket key: the ticket whose record names
 * that branch, else the branch's own name. A worktree on any other branch
 * (the main checkout, an adopted one, the owner's) is never listed. Two git
 * calls.
 */
export async function tandemWorktrees(cwd: string): Promise<TandemWorktree[]> {
  const repo = await findRepo(cwd);
  if (!repo) return [];
  const records = await git(repo.cwd, ["config", "--local", "--get-regexp", "^tandem\\..*\\.wip$"]);
  const keyOf = new Map<string, string>();
  for (const line of records.stdout.split("\n")) {
    const m = /^tandem\.(.+)\.wip\s+(\S+)$/.exec(line.trim());
    if (m) keyOf.set(m[2], m[1]);
  }
  const listed = await gitOut(repo.cwd, ["worktree", "list", "--porcelain"]);
  const out: TandemWorktree[] = [];
  let at: { path: string; branch?: string; prunable?: boolean } | undefined;
  const flush = () => {
    if (!at?.branch?.startsWith(WIP_PREFIX) || real(at.path) === real(repo.mainRoot)) return;
    const key = keyOf.get(at.branch) ?? at.branch.slice(WIP_PREFIX.length);
    out.push({ mainRoot: repo.mainRoot, key, path: at.path, branch: at.branch, missing: !!at.prunable || !fs.existsSync(at.path) });
  };
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      at = { path: line.slice("worktree ".length).trim() };
    } else if (at && line.startsWith("branch refs/heads/")) at.branch = line.slice("branch refs/heads/".length).trim();
    else if (at && line.startsWith("prunable")) at.prunable = true;
  }
  flush();
  return out;
}

/**
 * Remove one Tandem worktree `tdmcli gc` chose, then its private branch and
 * the ticket's record. `git worktree remove` without `--force`, so a worktree
 * with uncommitted changes is refused and kept; `--force` only when its folder
 * is already gone. Never `git worktree prune`. A `land: ticket` record keeps
 * its name and branch, as after a landing.
 */
export async function removeTandemWorktree(w: TandemWorktree): Promise<{ removed: true } | { removed: false; error: string }> {
  const gone = await git(w.mainRoot, ["worktree", "remove", ...(w.missing ? ["--force"] : []), w.path]);
  if (gone.code !== 0) return { removed: false, error: (gone.stderr || gone.stdout).trim() };
  await git(w.mainRoot, ["branch", "-D", w.branch]);
  const rec = await ticketRecord(w.mainRoot, w.key);
  const keep = new Set(rec.target ? ["name", "target"] : []);
  for (const k of ["integration", "workspace", "settings", "name", "worktree", "wip", "target"]) {
    if (!keep.has(k) && (rec as Record<string, unknown>)[k] !== undefined) await unsetConfig(w.mainRoot, `tandem.${w.key}.${k}`);
  }
  return { removed: true };
}

// ── the two seams the facade calls ──────────────────────────────────────────

type TaskRead = {
  action?: {
    id?: string;
    state?: string;
    claimedBy?: string;
    ticketId?: string;
    payload?: { title?: string; body?: string; epicId?: string };
  };
  epic?: { id?: string; title?: string };
};

/** The launch folder (workspace.ts). A plain folder holding repos gives no repo here: it takes the workspace path (`folderWorkspace`). */
const repoDir = (env: Env = process.env) => launchDir(env);

/**
 * The repos of a launch folder that is not itself in a repo a worktree can be
 * made from: a plain folder's repos (workspace.ts), else none. Called only
 * after `workRepo` said no, so a session inside one repo never gets here.
 * File system only.
 */
const folderWorkspace = (env: Env): WorkspaceRepo[] => workspaceRepos(repoDir(env), env);

const readTask = (gateway: Gateway, id: string) =>
  gateway.get<TaskRead>(`/api/canvas/actions/${encodeURIComponent(id)}`);

type BoardRow = { id: string; ticketId?: string; state: string; result?: string; payload?: { epicId?: string } };

/**
 * The done tickets a body's `After:` line names, read from the board once and
 * only when asked: a claim asks only when it makes its epic's branch.
 * Undefined when the body names none.
 */
function doneBefore(gateway: Gateway, body: unknown): (() => Promise<DoneTicket[]>) | undefined {
  if (!parseAfter(body)?.refs.length) return undefined;
  let read: Promise<DoneTicket[]> | undefined;
  return () =>
    (read ??= (async () => {
      const rows = (await gateway.get<{ actions?: BoardRow[] }>("/api/canvas/actions?type=task")).actions ?? [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      return predecessors({ id: "", state: "executing", body }, rows).flatMap((p) => {
        const row = p.state === "done" && p.id ? byId.get(p.id) : undefined;
        return row ? [{ ref: p.ref, ...(row.payload?.epicId ? { epicId: row.payload.epicId } : {}), ...(row.result ? { result: row.result } : {}) }] : [];
      });
    })());
}

/** Added to the handoff's claim step unless TANDEM_VCS=0. */
export const VCS_CLAIM_STEP =
  "If you were started in a git worktree made for this work, pass its path as `workspace` " +
  "(a list of paths, one per repo, for a ticket across several); pass `workspace: \"new\"` " +
  "for a fresh worktree instead.";

export const VCS_HANDOFF_STEP =
  "If your task_claim answer carries a `workspace`, it is a git worktree made for this ticket " +
  "alone: do ALL of your work there, using that path, and commit as often as you like. Do not " +
  "push, open a PR, or touch other checkouts. The ticket's own check is the whole bar: add no " +
  "tests, gates or review rounds beyond what the ticket asks for. If it carries `workspaces` " +
  "instead, the ticket touches several repos: do each repo's part in that repo's worktree and " +
  "nowhere else. If it carries none (no git repo " +
  "with a commit where your gateway runs, or TANDEM_VCS=0 there), work in the current checkout " +
  "as usual.";

export const VCS_COMPLETE_STEP =
  "task_complete with a result summary (what changed and why). With a `workspace`, Tandem " +
  "squashes it into ONE commit and lands it on the epic's branch, and your result becomes the " +
  "commit body; if it answers `completed: false` with a `landing`, do what `_landing` says and " +
  "call it again. With `workspaces`, it lands one commit in every repo or in none. Without " +
  "one, add `links` to any commit or PR.";

/** task_claim's `workspace` argument, advertised unless TANDEM_VCS=0. */
export const VCS_WORKSPACE_PROP = {
  anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
  description:
    "Absolute path of a git worktree of this repo that you already work in (not the main " +
    "checkout). Tandem then lands this ticket from it instead of making a new worktree, and " +
    "leaves it and its branch in place afterwards. For a ticket across several repos, a list " +
    "of paths, one worktree per repo. Omitted: a worktree your session was started in is " +
    "adopted, else a fresh one is made. \"new\": always a fresh one.",
};

/** The `workspace` argument as the claim reads it: paths, or `new`. Anything else is nothing. */
export type WorkspaceArg = string | string[] | undefined;

const wantedPaths = (w: WorkspaceArg): string[] =>
  (Array.isArray(w) ? w : w ? [w] : []).map((p) => (typeof p === "string" ? p.trim() : "")).filter((p) => p && p !== FRESH_WORKSPACE);

/** The one of `paths` that is a worktree of the repo at `mainRoot`, if any. */
async function pathInRepo(paths: string[], mainRoot: string): Promise<string | undefined> {
  for (const p of paths) {
    const r = await findRepo(p);
    if (r && real(r.mainRoot) === real(mainRoot)) return p;
  }
  return undefined;
}

/**
 * After a won claim: open (or adopt) the ticket's worktree, and show the
 * owner's rules for this repo. Never fails the claim. Outside a repo a worktree
 * can be made from (`workRepo`), it adds nothing: the claim answer is the
 * flag-off one.
 */
export async function vcsAfterClaim(
  gateway: Gateway,
  id: string,
  /** A path, a list of paths (one per repo), or `new`. Omitted: the launch folder, if it is a worktree to adopt. */
  workspace?: WorkspaceArg,
  env: Env = process.env
): Promise<Record<string, unknown>> {
  // Checked before the board read, so a claim outside a usable repo costs one git call (and a
  // plain folder's scan) and nothing else.
  const here = await workRepo(repoDir(env));
  const fresh = workspace === FRESH_WORKSPACE || (Array.isArray(workspace) && workspace.includes(FRESH_WORKSPACE));
  const paths = wantedPaths(workspace);
  const ws = here
    ? await workspaceAfterClaim(
        gateway,
        id,
        paths.length > 1 ? ((await pathInRepo(paths, here.mainRoot)) ?? paths[0]) : paths[0],
        env,
        // Nothing passed: the folder the gateway was started in may be the worker's worktree.
        !paths.length && !fresh
      )
    : await workspacesAfterClaim(gateway, id, env, paths);
  if (!ws) return {};
  const several = ws.workspaces as RepoWorkspace[] | undefined;
  if (several) {
    // Only the repos whose gate is on are checked at landing, so only their rules are listed.
    const roots = several.filter((w) => w.managed && w.path && w.settings?.gate !== "off").map((w) => w.mainRoot);
    return roots.length ? { ...ws, ...(await claimDecisions(env, roots)) } : ws;
  }
  // `gate: off` for this repo: no rule is checked at landing, so none is listed.
  if ((ws.workspace as Workspace | undefined)?.settings?.gate === "off") return ws;
  return { ...ws, ...(await claimDecisions(env)) };
}

const CLAIM_RULES_MAX = 20;

/**
 * The owner's deny and ask rules for this repo as `_decisions`: one line each,
 * the verdict, the id and the owner's sentence, so a worker knows them before
 * it writes code. Nothing when there is no rules file or no rule applies here.
 * A malformed file says so instead. Never throws.
 */
export async function claimDecisions(
  env: Env = process.env,
  /** A ticket in several repos: their main checkouts. Omitted: the launch folder's repo. */
  mainRoots?: string[]
): Promise<Record<string, unknown>> {
  try {
    const { rules } = loadRules(env);
    if (!rules.length) return {};
    let mine: ReturnType<typeof rulesForRepo>;
    if (mainRoots) {
      const ids = new Set<string>();
      mine = mainRoots.flatMap((root) => rulesForRepo(rules, root)).filter((r) => !ids.has(r.id) && !!ids.add(r.id));
    } else {
      // Same repo the landing gate names: the main checkout, not a worktree.
      const repo = rules.some((r) => r.scope.repos) ? (await findRepo(repoDir(env)))?.mainRoot : undefined;
      mine = rulesForRepo(rules, repo);
    }
    if (!mine.length) return {};
    const lines = mine.slice(0, CLAIM_RULES_MAX).map((r) => {
      const where = [
        ...(r.scope.paths ? [`Only in ${r.scope.paths.join(", ")}.`] : []),
        ...(r.scope.except ? [`Not in ${r.scope.except.join(", ")}.`] : []),
        ...(r.match.usage
          ? [`Reads what this ticket's workers use, not the diff: ${Object.entries(r.match.usage).map(([m, n]) => usageLimitText(m as UsageMeasure, n as number)).join(", ")}.`]
          : []),
      ];
      return `- ${r.verdict} (${r.id}): "${r.say}"${where.length ? ` ${where.join(" ")}` : ""}`;
    });
    if (mine.length > CLAIM_RULES_MAX) {
      lines.push(`- and ${mine.length - CLAIM_RULES_MAX} more: run \`tdmcli rules\` to see them all.`);
    }
    return {
      _decisions:
        `The owner's rules for ${mainRoots && mainRoots.length > 1 ? "these repos" : "this repo"}. Landing checks your diff against them by script: a deny ` +
        `refuses the landing, an ask parks the ticket until the owner answers. Build to them from ` +
        `the start:\n${lines.join("\n")}`,
    };
  } catch (err) {
    return {
      _decisions:
        `The owner's rules file cannot be used, so landing will refuse this ticket until it is ` +
        `fixed: ${err instanceof Error ? err.message : String(err)}. Do not edit that file ` +
        `yourself; tell the human.`,
    };
  }
}

async function workspaceAfterClaim(
  gateway: Gateway,
  id: string,
  workspace: string | undefined,
  env: Env,
  /** Adopt the launch folder when it is a worktree of this repo on a branch of its own. */
  fromLaunch = false
): Promise<Record<string, unknown> | null> {
  try {
    const got = await readTask(gateway, id);
    const chart = builtChartAsk(got.action?.payload?.body);
    const ws = await prepareWorkspace({
      cwd: repoDir(env),
      taskId: got.action?.id ?? id,
      ticketId: got.action?.ticketId,
      epicId: got.epic?.id ?? got.action?.payload?.epicId,
      epicTitle: got.epic?.title,
      title: got.action?.payload?.title,
      ...(workspace ? { workspace } : {}),
      ...(fromLaunch ? { launch: repoDir(env) } : {}),
      after: doneBefore(gateway, got.action?.payload?.body),
      env,
    });
    if (!ws) return null;
    return { workspace: ws, _workspace: workspaceNote(ws), ...chart };
  } catch (err) {
    if (err instanceof SettingsClaimError || err instanceof RepoSettingsError) {
      // The claim stands; the settings say why there is no worktree.
      const why =
        err instanceof RepoSettingsError
          ? `The owner's repo settings file cannot be used: ${err.message}. No worktree was made for ` +
            `this ticket: work in the current checkout as usual, and tell the human. Do not edit that ` +
            `file yourself.`
          : err.message;
      return { workspace: { error: err.message }, _workspace: why };
    }
    return {
      workspace: { error: err instanceof Error ? err.message : String(err) },
      _workspace: workspace
        ? `${workspace} was not adopted (see workspace.error), so nothing will land from it. Tell ` +
          `the human, and work in the current checkout as usual.`
        : "No worktree could be made for this ticket, so work in the current checkout as usual.",
    };
  }
}

/** The claim answer's `_workspace` for one worktree. */
function workspaceNote(ws: Workspace): string {
  const line = settingsLine(ws) + stackLine(ws);
  if (ws.auto) {
    return (
      `Your session started in ${ws.path}, a worktree of this repo on branch ${ws.branch}, so ` +
      `Tandem adopted it for this ticket instead of making a new one. Keep working there and ` +
      `commit everything that belongs to the ticket; do not push or open a PR. task_complete ` +
      `squashes it into one commit on ${ws.integrationBranch}. Tandem does not move your branch ` +
      `or remove the worktree. Not meant for this ticket? task_claim with workspace "new" ` +
      `makes a fresh worktree instead.${line}`
    );
  }
  if (ws.adopted) {
    return (
      `Tandem adopted your worktree ${ws.path} (branch ${ws.branch}) for this ticket. Keep ` +
      `working there and commit everything that belongs to the ticket; do not push or open a ` +
      `PR. task_complete squashes it into one commit on ${ws.integrationBranch}. Tandem does ` +
      `not move your branch or remove the worktree.${line}`
    );
  }
  return (
    (ws.notAdopted ? `${ws.notAdopted} Bring over anything you already did there: commit it on its branch and \`git merge\` that branch here. ` : "") +
    `Work ONLY in ${ws.path} (branch ${ws.branch}). It is a git worktree made for this ticket` +
    `${ws.reused ? ", and it already holds earlier work on it" : ""}. Commit there freely; do ` +
    `not push or open a PR. task_complete squashes it into one commit on ${ws.integrationBranch}.${line}`
  );
}

/** One repo of a ticket's workspace in a folder of repos, as the claim answer lists it. */
export type RepoWorkspace = {
  repo: string;
  /** The repo's main checkout. */
  mainRoot: string;
  /** False: `land: off` for this repo, so Tandem leaves it alone. */
  managed: boolean;
  path?: string;
  branch?: string;
  integrationBranch?: string;
  /** The line the work builds on: the repo's `base` setting, else the branch checked out in its main checkout. */
  base?: string;
  reused?: boolean;
  adopted?: boolean;
  settings?: RepoSettings;
  /** Short words on what is special here: `land: ticket`, `gate: off`, `check: none`, `adopted`, `not managed (land: off)`. */
  notes: string[];
  /** No worktree could be made here, and why. */
  error?: string;
};

function repoNotes(ws: Workspace | null): string[] {
  if (!ws) return ["not managed (land: off)"];
  const s = ws.settings;
  return [
    ...(s?.land === "ticket" ? ["land: ticket"] : []),
    ...(s?.gate === "off" ? ["gate: off"] : []),
    ...(s?.check === "none" ? ["check: none"] : s?.check && s.check !== "ticket" ? [`check: ${s.check}`] : []),
    ...(ws.adopted ? ["adopted"] : []),
    ...(ws.notAdopted ? ["adopt: never"] : []),
    ...(ws.stackedOn ? [`starts from ${ws.stackedOn}`] : []),
  ];
}

/**
 * The claim in a plain folder holding repos: a worktree in each repo the
 * ticket touches (ticket-repos.ts), each under that repo's own settings. Null
 * when the folder holds no repo. A ticket whose repos cannot be determined
 * gets none, and the answer says to put `Repo:` on it. One repo's failure
 * leaves the others' worktrees in place and is named in its entry.
 */
async function workspacesAfterClaim(gateway: Gateway, id: string, env: Env, paths: string[] = []): Promise<Record<string, unknown> | null> {
  const repos = folderWorkspace(env);
  if (!repos.length) return null;
  const got = await readTask(gateway, id);
  const body = got.action?.payload?.body;
  const chart = builtChartAsk(body);
  const { repos: touched, problems } = ticketRepos(body, repos);
  if (problems.length) {
    return {
      workspaces: [],
      repoProblems: problems,
      _workspace:
        `No worktree was made: ${problems.join(" ")} Tandem does not guess, so completing this ticket ` +
        "lands nothing. You cannot edit an approved ticket: tell the human or the planner it needs a " +
        "`Repo:` line (`Repo: VRTeleop, LARP`). Meanwhile work in the repo folders as usual.",
      ...chart,
    };
  }
  const several = touched.length > 1;
  const entries: RepoWorkspace[] = [];
  const made: Workspace[] = [];
  const used = new Set<string>();
  const after = doneBefore(gateway, body);
  for (const t of touched) {
    const base = t.repo.branch === "HEAD" ? undefined : t.repo.branch;
    // The worker's own worktree for this repo, if it passed one.
    const own = await pathInRepo(paths, t.repo.mainRoot);
    if (own) used.add(own);
    try {
      const ws = await prepareWorkspace({
        ...(own ? { workspace: own } : {}),
        cwd: t.repo.root,
        taskId: got.action?.id ?? id,
        ticketId: got.action?.ticketId,
        epicId: got.epic?.id ?? got.action?.payload?.epicId,
        epicTitle: got.epic?.title,
        title: got.action?.payload?.title,
        ...(several ? { variant: t.name } : {}),
        after,
        env: repoEnv(env, t.name),
      });
      if (ws) made.push(ws);
      const b = ws?.settings?.base ?? base;
      entries.push({
        repo: t.name,
        mainRoot: t.repo.mainRoot,
        managed: !!ws,
        ...(ws
          ? {
              path: ws.path,
              branch: ws.branch,
              integrationBranch: ws.integrationBranch,
              ...(b ? { base: b } : {}),
              reused: ws.reused,
              ...(ws.adopted ? { adopted: true } : {}),
              ...(ws.settings ? { settings: ws.settings } : {}),
            }
          : {}),
        notes: repoNotes(ws),
      });
    } catch (err) {
      const why =
        err instanceof RepoSettingsError
          ? `the owner's repo settings file cannot be used: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      entries.push({ repo: t.name, mainRoot: t.repo.mainRoot, managed: true, notes: [], error: why });
    }
  }
  const unmanaged = entries.filter((e) => !e.managed).map((e) => `${e.repo} is not managed by Tandem (land: off): work in ${e.mainRoot} as usual; nothing lands there.`);
  const failed = entries.filter((e) => e.error).map((e) => `${e.repo} has no worktree (${e.error}). Its part cannot land: tell the human.`);
  const refusedAdopt = made.filter((w) => w.notAdopted).map((w) => `${w.notAdopted} Bring over anything you already did there.`);
  const stray = paths.filter((p) => !used.has(p)).map((p) => `${p} is not a worktree of a repo this ticket touches, so it was not adopted.`);
  const apart = made.flatMap((w) => (w.note ? [w.note] : []));
  const extra = [...unmanaged, ...failed, ...(made.length === 1 ? [] : [...refusedAdopt, ...apart]), ...stray].map((x) => ` ${x}`).join("");
  if (made.length === 1) {
    return { workspace: made[0], workspaces: entries, _workspace: `${workspaceNote(made[0])}${extra}`, ...chart };
  }
  if (!made.length) {
    return { workspaces: entries, _workspace: `No worktree was made for this ticket.${extra} Work in the repo folders as usual.`, ...chart };
  }
  const each = entries
    .filter((e) => e.path)
    .map((e) => `${e.repo} in ${e.path} (branch ${e.branch}, lands on ${e.integrationBranch}${e.notes.length ? `; ${e.notes.join(", ")}` : ""})`);
  return {
    workspaces: entries,
    _workspace:
      `This ticket touches ${entries.length} repos. Do each repo's part in that repo's worktree and nowhere else: ` +
      `${each.join("; ")}. Commit in each freely; do not push or open a PR. task_complete lands one commit in ` +
      `every repo or in none.${extra}`,
    ...chart,
  };
}

/** Where a new epic branch started, when this claim made it on the tickets it waits on. Empty otherwise. */
function stackLine(ws: Workspace): string {
  if (ws.stackedOn) return ` ${ws.integrationBranch} starts from ${ws.stackedOn}, where the tickets this one waits on landed.`;
  return ws.note ? ` ${ws.note}` : "";
}

/** What the repo's settings mean for the worker, as one or two sentences. Empty without settings. */
function settingsLine(ws: Workspace): string {
  const s = ws.settings;
  if (!s) return "";
  const parts: string[] = [];
  if (s.base) parts.push(`It builds on ${s.base}.`);
  if (s.land === "ticket") parts.push(`${ws.integrationBranch} is this ticket's own branch; Tandem keeps it after landing and never pushes it.`);
  if (s.check === "none") parts.push("This repo runs no check at landing.");
  else if (s.check && s.check !== "ticket") parts.push(`This repo's check at landing is \`${s.check}\`.`);
  if (s.gate === "off") parts.push("The decision gate is off in this repo.");
  return parts.length ? ` ${parts.join(" ")}` : "";
}

function describe(l: Extract<Landing, { status: "landed" }>, repo?: string): string {
  const s = l.stat;
  const tests = s.testFiles
    ? `; tests +${s.testLinesAdded} lines in ${s.testFiles} file(s), ${s.newTestFiles} new`
    : "";
  const check = l.check ? `; check \`${l.check.command}\` passed` : "";
  const own = l.push ? ` It is this ticket's own branch. Tandem does not push; to open it as a PR: \`${l.push}\`` : "";
  const landed = [
    `Landed ${l.sha.slice(0, 10)} on ${l.branch} (${s.files} file(s), +${s.added} -${s.deleted}${tests}${check}).${own}`,
    ...landingRecord(l, repo),
  ].join("\n");
  if (!l.notes?.length) return landed;
  const notes = l.notes.map((n) => (n.kind === "chart" || n.kind === "settings" || n.kind === "record" ? `- ${n.kind}: ${n.text}` : `- ${n.kind}: ${n.text} (${place(n)})`));
  return `${landed}\nNotes for the owner (these did not block):\n${notes.join("\n")}`;
}

const place = (x: { file: string; line?: number }) => (x.line ? `${x.file}:${x.line}` : x.file);

function denial(l: Extract<Landing, { status: "decision_denied" }>): string {
  const byRule = new Map<string, { say: string; where: string[] }>();
  const add = (ruleId: string, say: string, where: string) => {
    const r = byRule.get(ruleId) ?? { say, where: [] };
    if (r.where.length < 3) r.where.push(where);
    byRule.set(ruleId, r);
  };
  for (const h of l.hits) add(h.ruleId, h.say, `${h.kind} ${h.found} at ${place(h)}`);
  for (const f of l.findings) add(f.ruleId ?? f.detector, f.say ?? f.reason, `${f.name} at ${place(f)}`);
  const rules = [...byRule].map(([id, r]) => `- Rule ${id}: "${r.say}" Found: ${r.where.join("; ")}.`);
  return (
    `The owner's rules refuse this landing:\n${rules.join("\n")}\n` +
    `Do what the rule says instead. ${l.path} now holds the tree that would land: change it there ` +
    `so the rule no longer matches, commit, then call task_complete again. The rules are the ` +
    `owner's and live outside the repo; do not edit them or work around them.`
  );
}

function refusal(l: Landing): string | undefined {
  switch (l.status) {
    case "decision_denied":
      return denial(l);
    case "model_denied":
      return l.refusal === "model_unknown"
        ? `Nothing landed. ${l.reason} Call canvas_connect again with the same name and \`model\` set to the ` +
            `model this session runs, then call task_complete again. Never state a model this session does not run.`
        : `Nothing landed. ${l.reason} The rule reads the model the claim holder stated on canvas_connect, ` +
            `not the diff, so no change to the work lets it land. Do not reconnect under another model or ` +
            `name to get past it. Leave the ticket executing and report the refusal to the planner or the human.`;
    case "usage_denied":
      return (
        `Nothing landed. ${l.reason} The rule reads what this ticket's workers used (usage.jsonl), not the diff, ` +
        `so no change to the work lets it land. Leave the ticket executing and report the refusal to the planner or the human.`
      );
    case "decision":
      return (
        `Parked: this ticket adds something the owner has not decided on, so it did not land and ` +
        `stays executing. Question(s) for the owner:\n` +
        l.questions.map((q) => `- [${q.id}] ${q.question}`).join("\n") +
        `\nTell the human it is waiting on them; they answer with \`tdmcli decisions\`. Once ` +
        `answered, call task_complete again and the answer decides. Do not try to get around the ` +
        `question.`
      );
    case "decision_error":
      return (
        `Nothing landed: an owner's decision file cannot be used: ${l.error}. Do not edit that ` +
        `file yourself. Tell the human so they can fix it, then call task_complete again.`
      );
    case "conflict":
      return (
        `Your work conflicts with what already landed on ${l.branch} in: ${l.files.join(", ")}. ` +
        `In ${l.path} run \`git merge ${l.branch}\`, resolve the conflicts, commit, then call ` +
        `task_complete again.`
      );
    case "check_failed":
      if (l.unchanged) {
        return (
          `Not done: ${l.path} has no change over ${l.branch}, and the ticket's check ` +
          `\`${l.check.command}\` fails there (exit ${l.check.exitCode}), so the work this ticket ` +
          `asks for was not done. Nothing landed and the ticket is still executing. Do the work in ` +
          `${l.path}, commit, then call task_complete again; if it cannot be done, call ` +
          `task_complete with status "failed" and say why.`
        );
      }
      return (
        `The check \`${l.check.command}\` failed (exit ${l.check.exitCode}) on the tree that would ` +
        `land. Fix it in ${l.path}, commit, then call task_complete again.`
      );
    case "blocked":
      return l.reason;
    default:
      return undefined;
  }
}

/**
 * Wraps task_complete. Lands first, so a ticket is only ever marked done with
 * its commit on the integration branch; a board refusal afterwards rolls the
 * landing back. `complete` is the facade's existing completion, unchanged.
 */
export async function vcsComplete(
  gateway: Gateway,
  args: Record<string, unknown>,
  complete: (args: Record<string, unknown>) => Promise<unknown>
): Promise<unknown> {
  const id = String(args.id ?? "");
  if ((args.status ?? "done") !== "done") return complete(args);
  // No repo a worktree could have been made from: nothing can have been claimed into
  // one, unless the launch folder holds repos (a ticket across several).
  const here = await workRepo(repoDir());
  if (!here) {
    const repos = folderWorkspace(process.env);
    return repos.length ? completeAcrossRepos(gateway, args, complete, repos) : complete(args);
  }

  let landing: Landing;
  let ticket: { taskId: string; ticketId?: string };
  try {
    const got = await readTask(gateway, id);
    const a = got.action;
    // Not ours to land: let the board answer exactly as it always has.
    if (!a || a.state !== "executing" || (a.claimedBy && a.claimedBy !== gateway.claimant())) {
      return complete(args);
    }
    ticket = { taskId: a.id ?? id, ticketId: a.ticketId };
    const timeout = Number(process.env.TANDEM_VCS_CHECK_TIMEOUT_MS);
    landing = await landTicket({
      cwd: repoDir(),
      ...ticket,
      title: a.payload?.title ?? "",
      result: typeof args.result === "string" ? args.result : undefined,
      trailers: await landingProvenance(gateway, a),
      body: a.payload?.body,
      epicId: got.epic?.id ?? a.payload?.epicId,
      // A `Check <repo>:` line for this repo, else the plain `Check:` (ticket-repos.ts).
      checkCommand: ticketCheck(a.payload?.body, path.basename(here.mainRoot))?.command ?? process.env.TANDEM_VCS_CHECK,
      ...(Number.isFinite(timeout) && timeout > 0 ? { checkTimeoutMs: timeout } : {}),
    });
  } catch (err) {
    return {
      completed: false,
      landing: { status: "error", error: err instanceof Error ? err.message : String(err) },
      _landing:
        "Landing hit a git error and the ticket was NOT completed. Fix what the error names in " +
        "your worktree and call task_complete again.",
    };
  }

  if (landing.status === "no_workspace") {
    if (landing.unlanded) {
      // Commits of this ticket's that never landed, and nothing to land them from: the ticket
      // is not marked done past them.
      return {
        completed: false,
        landing,
        _landing:
          `Nothing landed and the ticket is still executing: ${landing.unlanded} holds commits of ` +
          `this ticket that are not on its landing branch, and no worktree has that branch checked ` +
          `out (${landing.missing} is not there). Do not move the work yourself: tell the human it ` +
          `is on ${landing.unlanded}. Once a worktree has it checked out again, call task_complete ` +
          `again and it lands from there.`,
      };
    }
    if (!landing.missing) return complete(args);
    // The claim recorded a worktree and it is not there (it could not be made, or was removed
    // since), and Tandem's branch for it holds nothing unlanded. The board is told, so a ticket
    // never reads as landed when it did not.
    const said = `Nothing landed: Tandem has no worktree for this ticket (${landing.missing} is not there). Its work is wherever the worker left it.`;
    return complete({ ...args, result: [typeof args.result === "string" ? args.result.trim() : "", said].filter(Boolean).join("\n\n") });
  }
  if (landing.status !== "landed" && landing.status !== "no_changes") {
    if (landing.status === "check_failed") await recordAttempt(gateway, ticket.taskId, landingRecord(landing));
    return { completed: false, landing, _landing: refusal(landing) };
  }

  const note = landing.status === "landed" ? describe(landing) : unchangedLine(landing);
  const result = [typeof args.result === "string" ? args.result.trim() : "", note]
    .filter(Boolean)
    .join("\n\n");

  const done = (await complete({ ...args, result })) as Record<string, unknown> | undefined;
  if (!done || done.completed === false) {
    if (landing.status === "landed") {
      const undone = await rollbackLanding(repoDir(), landing);
      return { ...done, landing: { ...landing, rolledBack: undone } };
    }
    return done;
  }
  if (!keepWorktrees()) await removeWorkspace(repoDir(), ticket);
  return { ...done, landing, _landing: note };
}

/**
 * A landing that did not happen, kept on the task as a progress report: the
 * last landing attempt, for `tdmcli trace`. Best effort: a report the board
 * refuses changes nothing about the answer.
 */
async function recordAttempt(gateway: Gateway, taskId: string, lines: string[]): Promise<void> {
  if (!lines.length) return;
  try {
    const code = gateway.getSession().canvasCode;
    const gen = gateway.claimGeneration?.();
    await gateway.postWithConflict(`/api/canvas/${encodeURIComponent(code)}/tasks/${encodeURIComponent(taskId)}/status`, {
      state: "progress",
      agent: gateway.claimant(),
      summary: [LANDING_ATTEMPT, ...lines].join("\n"),
      ...(gen ? { claimGeneration: gen } : {}),
    });
  } catch {
    // The board could not take the report; the refusal still goes back to the worker.
  }
}

/** The result's line for a ticket with nothing to land, and its check when it ran. */
function unchangedLine(l: Extract<Landing, { status: "no_changes" }>): string {
  const said = `No code change landed: the ticket's worktree (${l.path}) matches ${l.branch}.`;
  return l.check ? `${said} The check \`${l.check.command}\` passed on ${l.branch} with no change.` : said;
}

/** One line per repo for the board's result: what landed where, or why nothing did. */
function describeRepos(m: MultiLanding): string {
  return m.repos
    .map((l) => {
      if (l.status === "landed") return `${l.repo}: ${describe(l, l.repo)}`;
      if (l.status === "no_changes") return `${l.repo}: ${unchangedLine(l)}`;
      return `${l.repo}: no Tandem worktree for this ticket here, so nothing landed.`;
    })
    .join("\n");
}

/** `_landing` for a landing across repos that did not happen: which repo stopped it and what to do. */
function refusalAcrossRepos(m: Extract<MultiLanding, { repo: string }>): string {
  const parts = m.repos.filter((l) => isRefusal(l.status) && l.rolledBack === undefined).map((l) => `In ${l.repo}: ${refusal(l)}`);
  const putBack = m.repos.filter((l) => l.rolledBack !== undefined).map((l) => (l as { reason?: string }).reason ?? "");
  return [`Nothing landed in any repo: ${m.repo} stopped it. Every worktree is as it was.`, ...parts, ...putBack].join("\n");
}

/**
 * task_complete in a plain folder holding repos: land the ticket in every repo
 * it touches, or in none, then complete it on the board. A ticket whose repos
 * cannot be determined completes as without git, with that said in its
 * result. A board refusal puts every landed repo back.
 */
async function completeAcrossRepos(
  gateway: Gateway,
  args: Record<string, unknown>,
  complete: (args: Record<string, unknown>) => Promise<unknown>,
  workspace: WorkspaceRepo[]
): Promise<unknown> {
  const id = String(args.id ?? "");
  const own = typeof args.result === "string" ? args.result.trim() : "";
  let landing: MultiLanding;
  let ticket: { taskId: string; ticketId?: string };
  try {
    const got = await readTask(gateway, id);
    const a = got.action;
    if (!a || a.state !== "executing" || (a.claimedBy && a.claimedBy !== gateway.claimant())) {
      return complete(args);
    }
    const { repos, problems } = ticketRepos(a.payload?.body, workspace);
    if (problems.length) {
      const said = `Nothing landed: ${problems.join(" ")} Tandem made no worktree for this ticket and does not guess where its work goes.`;
      return complete({ ...args, result: [own, said].filter(Boolean).join("\n\n") });
    }
    ticket = { taskId: a.id ?? id, ticketId: a.ticketId };
    const timeout = Number(process.env.TANDEM_VCS_CHECK_TIMEOUT_MS);
    landing = await landTicketRepos({
      ...ticket,
      title: a.payload?.title ?? "",
      result: typeof args.result === "string" ? args.result : undefined,
      // One block, built once: every repo's commit carries the same trailers.
      trailers: await landingProvenance(gateway, a),
      body: a.payload?.body,
      epicId: got.epic?.id ?? a.payload?.epicId,
      ...(Number.isFinite(timeout) && timeout > 0 ? { checkTimeoutMs: timeout } : {}),
      repos: repos.map((t) => ({ name: t.name, cwd: t.repo.root, checkCommand: t.check ?? process.env.TANDEM_VCS_CHECK })),
    });
  } catch (err) {
    return {
      completed: false,
      landing: { status: "error", error: err instanceof Error ? err.message : String(err) },
      _landing:
        "Landing hit a git error and the ticket was NOT completed. Fix what the error names in " +
        "your worktrees and call task_complete again.",
    };
  }

  if (landing.status !== "landed") {
    if (landing.status === "check_failed") {
      const lines = landing.repos.flatMap((l) => (l.status === "check_failed" ? landingRecord(l, l.repo) : []));
      await recordAttempt(gateway, ticket.taskId, lines);
    }
    return { completed: false, landing, _landing: refusalAcrossRepos(landing) };
  }
  // Nothing of this ticket's in any repo (all `land: off`, or claimed before it was managed).
  if (landing.repos.every((l) => l.status === "no_workspace")) return complete(args);

  const note = describeRepos(landing);
  const done = (await complete({ ...args, result: [own, note].filter(Boolean).join("\n\n") })) as Record<string, unknown> | undefined;
  if (!done || done.completed === false) {
    const repos: RepoLanding[] = [];
    for (const l of [...landing.repos].reverse()) {
      repos.unshift(l.status === "landed" ? { ...l, rolledBack: await rollbackLanding(l.mainRoot, l) } : l);
    }
    return { ...done, landing: { ...landing, repos } };
  }
  if (!keepWorktrees()) {
    for (const l of landing.repos) {
      if (l.status === "landed" || l.status === "no_changes") await removeWorkspace(l.mainRoot, ticket, repoEnv(process.env, l.repo));
    }
  }
  return { ...done, landing, _landing: note };
}

// ── the proposal seam ───────────────────────────────────────────────────────
//
// The owner's rules and the built-in detectors over ticket and epic text at
// proposal, before code exists (decisions.ts `proposalReasons`). An early
// warning only: nothing is refused here, the landing gate holds. A ticket with
// a deny or ask reason is proposed with requiresApproval true, so no policy
// can birth it approved: it waits for the owner's approval of it or of its epic. A
// reason on the epic's own text holds the epic and every ticket under it (TDM-96).
// The rest are untouched: under `auto` they are born approved.

export type ProposalText = { title?: unknown; body?: unknown };

export type DecisionWarning = ProposalReason & {
  /** What the text named: the same as `name`, kept for older readers. */
  found: string;
  /** The ticket's position in the request; absent for the epic's own text. */
  index?: number;
  epic?: true;
  title: string;
  taskId?: string;
  ticketId?: string;
};

export type ProposalCheck = {
  warnings: DecisionWarning[];
  /** Request positions of the tickets held back for the owner: a deny or ask reason. */
  held: Set<number>;
  /**
   * The epic's own text carries a deny or ask reason: the epic and every ticket
   * under it are held, and one approval of the epic releases them.
   */
  epicHeld: boolean;
  error?: { file: string; ruleId?: string; error: string };
};

const textOf = (t: ProposalText) =>
  [t.title, t.body].filter((s): s is string => typeof s === "string" && s.trim() !== "").join("\n");

/**
 * Check proposed text against the owner's rules and the built-in detectors.
 * Never throws: a malformed rules file comes back as `error`. Undefined when
 * there is nothing to say, so the propose answer stays exactly as it was. A
 * reason on the epic's own text sets `epicHeld`: the whole plan waits on it.
 */
export async function vcsProposalCheck(
  input: { tickets: ProposalText[]; epic?: ProposalText },
  env: Env = process.env
): Promise<ProposalCheck | undefined> {
  try {
    const { rules } = loadRules(env);
    // Same repo the landing gate names: the main checkout, not a worktree.
    const repo = (await findRepo(repoDir(env)))?.mainRoot;
    // In a plain folder holding repos, a ticket is checked in each repo it touches
    // (its `Repo:` line or paths), so rules scoped to a repo and the detectors apply
    // as they will at landing. A ticket whose repos cannot be determined, and the
    // epic's own text, are checked against unscoped rules only, as before.
    const folder = repo ? [] : folderWorkspace(env);
    const rootsOf = (t: ProposalText): Array<string | undefined> => {
      if (!folder.length) return [repo];
      const { repos, problems } = ticketRepos(t.body, folder);
      return problems.length || !repos.length ? [undefined] : repos.map((r) => r.repo.mainRoot);
    };
    const reasonsFor = (t: ProposalText): ProposalReason[] => {
      const seen = new Set<string>();
      const out: ProposalReason[] = [];
      for (const root of rootsOf(t)) {
        for (const r of proposalReasons(textOf(t), root, rules)) {
          const key = `${r.source}:${r.ruleId ?? r.kind}:${r.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(r);
        }
      }
      return out;
    };
    const warnings: DecisionWarning[] = [];
    const held = new Set<number>();
    let epicHeld = false;
    if (input.epic) {
      const title = typeof input.epic.title === "string" ? input.epic.title.trim() : "";
      for (const r of proposalReasons(textOf(input.epic), repo, rules)) {
        warnings.push({ epic: true, title, found: r.name, ...r });
        epicHeld = true;
      }
    }
    input.tickets.forEach((t, index) => {
      const title = typeof t.title === "string" ? t.title.trim() : "";
      for (const r of reasonsFor(t)) {
        warnings.push({ index, title, found: r.name, ...r });
        held.add(index);
      }
    });
    return warnings.length ? { warnings, held, epicHeld } : undefined;
  } catch (err) {
    const e = err instanceof RulesFileError ? err : undefined;
    return {
      warnings: [],
      held: new Set(),
      epicHeld: false,
      error: {
        file: e?.file ?? decisionsPath(env),
        ...(e?.ruleId ? { ruleId: e.ruleId } : {}),
        error: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
