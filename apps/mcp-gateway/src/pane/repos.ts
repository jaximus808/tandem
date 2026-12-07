/**
 * The workspace's repos, over the whole screen (`v`): how each repo is set up
 * for Tandem (reposettings.ts) and what Tandem has in it right now, and the
 * one place in the pane where the owner changes a repo's settings.
 *
 * THE REPOS are the workspace's (workspace.ts): the repo the pane runs in, or
 * every repo directly inside the folder it runs in or the nearest folder above
 * that holds repos. `TANDEM_VCS_REPO`, when set, is the one repo.
 *
 * THE READS. Settings come from repos.json (a file read, no git). Git is read
 * only while the view is open, never on a timer:
 *
 *   - when the view opens, one `git for-each-ref` per repo listed (the row's
 *     warnings: the base branch, its upstream as git last fetched it, and the
 *     repo's usual line), and the full read of the selected repo;
 *   - the full read of a repo: `git config --local --get-regexp ^tandem\.`
 *     (every record Tandem keeps there: a ticket's worktree and branch, an
 *     epic's branch, a `land: ticket` branch), one `git for-each-ref` with how
 *     far each Tandem branch is ahead of and behind the base, and one
 *     `git log` per branch not merged into the base. Never `git worktree list`:
 *     a repo with hundreds of worktrees of its own costs the same;
 *   - again when the selection moves to a repo not yet fully read, and for the
 *     selected repo after a board read while the view is open;
 *   - the repo's local branches, once, when the base picker opens.
 *
 * CHANGING A SETTING is Enter on its row: the choices in the footer, then the
 * change and what it means for tickets claimed from now on, then `y`. The save
 * (`saveRepoSetting`) goes through the same checks as `tdmcli repos set`:
 * the terminal check, the settings read again from the file, the value
 * validated (`applySettingWords`, `settingsProblems`), then `writeRepoSettings`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readHarnesses } from "../launch/harness.js";
import {
  AGENT_DEFAULT,
  applySettingWords,
  DEFAULTS,
  effectiveSettings,
  repoAgentOf,
  repoSettingsPath,
  RepoSettingsError,
  settingsFor,
  settingsProblems,
  writeRepoSettings,
  type RepoSettings,
  type SettingKey,
} from "../reposettings.js";
import { slugify, vcsEnabled } from "../vcs.js";
import { launchDir, realDir, workspaceOf, workspaceRepos, type WorkspaceRepo } from "../workspace.js";
import { docLine, wrapText } from "./docs.js";
import { heading, plural, screenHead } from "./render.js";
import type { PaneState } from "./state.js";
import { fit, padTo, painter, spread, visibleWidth, type Color, type Paint } from "./theme.js";

type Env = Record<string, string | undefined>;

// ── git ─────────────────────────────────────────────────────────────────────

/** One git call: its stdout, or undefined when git failed. Injectable, so a test can count the calls. */
export type GitRun = (cwd: string, args: string[]) => Promise<string | undefined>;

/** Git itself, 5 seconds at most a call. */
export const runGit: GitRun = (cwd, args) =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : stdout));
  });

// ── what is read ────────────────────────────────────────────────────────────

/** The base branch and what git already knows about it, from one `for-each-ref`. */
export type RepoRefs = {
  /** The branch new work builds on: the `base` setting, else the branch checked out (`HEAD` when detached). */
  base: string;
  /** The base branch exists (always, for the checked-out one). */
  baseExists: boolean;
  /** The base's upstream and how far the base is behind it, as of the last fetch; absent: no upstream. */
  upstream?: { name: string; behind: number; gone?: boolean };
  /** The repo's usual line: what `origin/HEAD` points at, else `main`, else `master`; absent: none known. */
  line?: string;
};

/** A ticket's worktree, from the records Tandem keeps in the repo's git config (`tandem.<ticket>.*`). */
export type TicketWorktree = {
  /** The ticket, as the board names it: TDM-12. */
  ticket: string;
  path: string;
  /** The ticket's private branch; absent for the worker's own worktree. */
  branch?: string;
  /** The worker's own worktree, adopted at claim: Tandem did not make it. */
  adopted: boolean;
  /** Its folder is gone (removed by hand). */
  missing: boolean;
};

/** One of Tandem's branches not merged into the base. */
export type TandemBranch = {
  name: string;
  /** `epic`: an epic's branch; `ticket`: a `land: ticket` branch. */
  kind: "epic" | "ticket";
  /** The epic's key (its id, slugified), for an epic branch. */
  epicKey?: string;
  ahead: number;
  behind: number;
  /** One line per commit, newest first: each a ticket's title (at most LOG_MAX). */
  log: string[];
  /** The command that pushes it. Shown, never run. */
  push: string;
};

/** What Tandem has in a repo right now. */
export type RepoNow = {
  refs: RepoRefs;
  worktrees: TicketWorktree[];
  branches: TandemBranch[];
  /** How many git calls the read made. */
  calls: number;
};

/** One repo of the workspace, as the view holds it. */
export type RepoEntry = {
  repo: WorkspaceRepo;
  /** Its settings; absent: none (or the file is malformed, `ReposData.problem`). */
  settings?: RepoSettings;
  /** The row's read: the base and its upstream. */
  refs?: RepoRefs | { error: string };
  /** The full read; absent until made. */
  now?: RepoNow | { error: string };
  /** A full read is on its way. */
  reading?: boolean;
  /** The local branches, once the base picker asked for them. */
  branches?: string[];
};

/** repos.json does not parse: what it says, and where. */
export type SettingsProblem = { message: string; file: string; repo?: string; key?: string };

export type ReposData = {
  /** The workspace folder, symlinks resolved. */
  root: string;
  entries: RepoEntry[];
  /** repos.json, where a save goes. */
  file: string;
  problem?: SettingsProblem;
  /** Git handling is off in this pane's environment (TANDEM_VCS=0). */
  vcsOff?: boolean;
};

/** The workspace's repos and their settings. Synchronous; no git call for a plain folder (workspace.ts). */
export function listRepos(cwd: string, env: Env = process.env): ReposData {
  const forced = env.TANDEM_VCS_REPO?.trim();
  let root: string;
  let repos: WorkspaceRepo[];
  if (forced) {
    root = realDir(launchDir(env));
    repos = workspaceRepos(root, env);
  } else {
    const ws = workspaceOf(cwd);
    root = ws?.root ?? realDir(cwd);
    repos = ws?.repos ?? [];
  }
  const file = repoSettingsPath(env);
  let problem: SettingsProblem | undefined;
  const entries = repos.map((repo): RepoEntry => {
    if (problem) return { repo };
    try {
      const settings = settingsFor(repo.mainRoot, env);
      return settings ? { repo, settings } : { repo };
    } catch (err) {
      const e = err instanceof RepoSettingsError ? err : undefined;
      problem = { message: err instanceof Error ? err.message : String(err), file: e?.file ?? file, ...(e?.repo ? { repo: e.repo } : {}), ...(e?.key ? { key: e.key } : {}) };
      return { repo };
    }
  });
  return { root, entries: problem ? entries.map((e) => ({ repo: e.repo })) : entries, file, ...(problem ? { problem } : {}), ...(vcsEnabled(env) ? {} : { vcsOff: true }) };
}

/** The base new work builds on: the setting, else the branch checked out (`HEAD` when detached). */
export const baseOf = (e: RepoEntry): string => e.settings?.base ?? e.repo.branch;

const baseRef = (base: string) => (base === "HEAD" ? "HEAD" : `refs/heads/${base}`);

/** `behind 3`, `ahead 1, behind 3`, `gone`: git's own words for a branch against its upstream. */
function trackOf(track: string): { behind: number; gone?: boolean } {
  if (/gone/.test(track)) return { behind: 0, gone: true };
  const m = /behind (\d+)/.exec(track);
  return { behind: m ? Number(m[1]) : 0 };
}

type RefRow = { ref: string; upstream: string; track: string; symref: string; ahead?: number; behind?: number };

/** `git for-each-ref` over the base, the usual-line refs and `extra` branches: one call, two when this git has no `ahead-behind`. */
async function forEachRef(e: RepoEntry, extra: string[], git: GitRun, count: () => void): Promise<RefRow[] | undefined> {
  const base = baseOf(e);
  const patterns = [...(base === "HEAD" ? [] : [baseRef(base)]), "refs/heads/main", "refs/heads/master", "refs/remotes/origin/HEAD", ...extra.map((b) => `refs/heads/${b}`)];
  const fields = "%(refname)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(symref:short)";
  const parse = (out: string, ab: boolean): RefRow[] =>
    out
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [ref = "", upstream = "", track = "", symref = "", aheadBehind = ""] = l.split("\t");
        const [a, b] = aheadBehind.split(" ").map(Number);
        return { ref, upstream, track, symref, ...(ab && Number.isFinite(a) && Number.isFinite(b) ? { ahead: a, behind: b } : {}) };
      });
  const root = e.repo.mainRoot;
  if (extra.length) {
    count();
    // `ahead-behind` needs git 2.41 and a base that exists: either missing, the plain read below.
    const out = await git(root, ["for-each-ref", `--format=${fields}%09%(ahead-behind:${baseRef(base)})`, ...patterns]);
    if (out !== undefined) return parse(out, true);
  }
  count();
  const out = await git(root, ["for-each-ref", `--format=${fields}`, ...patterns]);
  return out === undefined ? undefined : parse(out, false);
}

function refsOf(e: RepoEntry, rows: RefRow[]): RepoRefs {
  const base = baseOf(e);
  const has = (ref: string) => rows.find((r) => r.ref === ref);
  const b = base === "HEAD" ? undefined : has(baseRef(base));
  const originHead = has("refs/remotes/origin/HEAD")?.symref;
  const line = originHead ? originHead.replace(/^origin\//, "") : has("refs/heads/main") ? "main" : has("refs/heads/master") ? "master" : undefined;
  return {
    base,
    baseExists: base === "HEAD" || !!b,
    ...(b?.upstream ? { upstream: { name: b.upstream, ...trackOf(b.track) } } : {}),
    ...(line ? { line } : {}),
  };
}

/** The row's read: the base, its upstream and the repo's usual line. One git call. Never throws. */
export async function readRepoRefs(e: RepoEntry, git: GitRun = runGit): Promise<RepoRefs | { error: string }> {
  try {
    const rows = await forEachRef(e, [], git, () => {});
    return rows ? refsOf(e, rows) : { error: "git could not read its branches" };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** The records Tandem keeps in a repo's git config, by subsection: `tandem.<key>.<name> <value>`. */
function recordsOf(out: string): Map<string, Record<string, string>> {
  const recs = new Map<string, Record<string, string>>();
  for (const line of out.split("\n")) {
    const sp = line.indexOf(" ");
    const name = sp < 0 ? line : line.slice(0, sp);
    const dot = name.lastIndexOf(".");
    if (!name.startsWith("tandem.") || dot <= "tandem.".length) continue;
    const key = name.slice("tandem.".length, dot);
    const rec = recs.get(key) ?? {};
    rec[name.slice(dot + 1)] = sp < 0 ? "" : line.slice(sp + 1).trim();
    recs.set(key, rec);
  }
  return recs;
}

/** The most log lines kept per branch. */
export const LOG_MAX = 8;

/** The folder a repo's ticket worktrees go in with no `worktrees` setting (vcs.ts worktreeRoot). */
export function defaultWorktrees(repo: WorkspaceRepo, env: Env = process.env): string {
  const override = env.TANDEM_VCS_WORKTREES?.trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(repo.mainRoot), `${path.basename(repo.mainRoot)}-tandem`);
}

/** A path as a shell takes it (vcs.ts shellWord). */
const shellWord = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** The command that pushes a branch: the landing's own words (vcs.ts landTicket), the repo as `~/...` when that needs no quoting. */
export function pushCommand(repo: WorkspaceRepo, branch: string): string {
  const short = shortPath(repo.mainRoot);
  const where = short.startsWith("~/") && /^[\w@%+=:,./-]+$/.test(short.slice(2)) ? short : shellWord(repo.mainRoot);
  return `git -C ${where} push -u origin ${branch}`;
}

const exists = (p: string) => {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * The full read of one repo: its records (one `git config`), the base with
 * every Tandem branch ahead of and behind it (one `for-each-ref`), and the log
 * of each branch not merged into the base (one `git log` each). Whether a
 * worktree is still there is a file check, not a git call. Never throws.
 */
export async function readRepoNow(e: RepoEntry, env: Env = process.env, git: GitRun = runGit): Promise<RepoNow | { error: string }> {
  let calls = 0;
  const count = () => void calls++;
  try {
    const root = e.repo.mainRoot;
    count();
    // Exit 1 (no record at all) reads as none.
    const recs = recordsOf((await git(root, ["config", "--local", "--get-regexp", "^tandem\\."])) ?? "");
    const worktrees: TicketWorktree[] = [];
    const epicOf = new Map<string, string>();
    const owned = new Map<string, "epic" | "ticket">();
    for (const [key, rec] of recs) {
      if (rec.branch) {
        epicOf.set(rec.branch, key);
        owned.set(rec.branch, "epic");
      }
      if (rec.target && !owned.has(rec.target)) owned.set(rec.target, "ticket");
      // A ticket's record has its integration branch while it is open: removed when it lands.
      if (rec.integration === undefined) continue;
      const adopted = !!rec.workspace;
      const at = rec.workspace || rec.worktree || path.join(defaultWorktrees(e.repo, env), key.toUpperCase());
      worktrees.push({
        ticket: /^[a-z]+-\d+$/.test(key) ? key.toUpperCase() : key,
        path: at,
        ...(adopted ? {} : { branch: rec.wip || `tandem-wip/${key}` }),
        adopted,
        missing: !exists(path.join(at, ".git")),
      });
    }
    worktrees.sort((a, b) => a.ticket.localeCompare(b.ticket, undefined, { numeric: true }));
    const names = [...owned.keys()].sort();
    const rows = await forEachRef(e, names, git, count);
    if (!rows) return { error: "git could not read its branches" };
    const refs = refsOf(e, rows);
    const branches: TandemBranch[] = [];
    for (const name of names) {
      const row = rows.find((r) => r.ref === `refs/heads/${name}`);
      if (!row || !refs.baseExists) continue;
      let ahead = row.ahead;
      let behind = row.behind;
      if (ahead === undefined || behind === undefined) {
        // A git without `ahead-behind`: one rev-list for this branch.
        count();
        const lr = (await git(root, ["rev-list", "--left-right", "--count", `${baseRef(refs.base)}...refs/heads/${name}`]))?.trim().split(/\s+/).map(Number);
        if (!lr || lr.length !== 2 || lr.some((n) => !Number.isFinite(n))) continue;
        [behind, ahead] = lr;
      }
      if (!ahead) continue; // merged into the base: nothing to show
      count();
      const log = ((await git(root, ["log", "--format=%s", `-n${LOG_MAX}`, `${baseRef(refs.base)}..refs/heads/${name}`])) ?? "").split("\n").map(docLine).filter(Boolean);
      const kind = owned.get(name)!;
      branches.push({ name, kind, ...(kind === "epic" ? { epicKey: epicOf.get(name)! } : {}), ahead, behind: behind ?? 0, log, push: pushCommand(e.repo, name) });
    }
    return { refs, worktrees, branches, calls };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// ── warnings ────────────────────────────────────────────────────────────────

/** Something that goes wrong silently: a few words for the repo's row, and the sentence for the detail. */
export type RepoWarning = { short: string; long: string };

const refsRead = (e: RepoEntry): RepoRefs | undefined => (e.now && !("error" in e.now) ? e.now.refs : e.refs && !("error" in e.refs) ? e.refs : undefined);

/** The worktrees folder is the repo or inside it. A file check, no git. */
export function worktreesInside(e: RepoEntry): boolean {
  const wt = e.settings?.worktrees;
  if (!wt) return false;
  const at = realDir(wt);
  const root = realDir(e.repo.mainRoot);
  return at === root || at.startsWith(root + path.sep);
}

/** The repo's warnings, each worth a line: from its settings and what git already knows. */
export function repoWarnings(e: RepoEntry, data: Pick<ReposData, "problem">): RepoWarning[] {
  if (data.problem) return [{ short: "repos.json has an error", long: `repos.json has an error, so no repo's settings can be shown or changed until it is fixed: ${data.problem.message}` }];
  const out: RepoWarning[] = [];
  const s = e.settings;
  const refs = refsRead(e);
  const off = s?.land === "off";
  if (!off && !s?.base) {
    const b = e.repo.branch;
    if (b === "HEAD") out.push({ short: "detached HEAD, no base set", long: "Checked out: a detached HEAD. Work will build on that commit until base names the line this repo develops on." });
    else if (refs?.line && refs.line !== b) out.push({ short: `on ${b}, no base set`, long: `Checked out: ${b}. Work will build on ${b} until base names the line this repo develops on.` });
  }
  if (!off && s?.base && refs && !refs.baseExists) {
    out.push({ short: `base ${s.base} is missing`, long: `The base branch ${s.base} does not exist here, so a claim in this repo makes no worktree until base names a branch that does.` });
  }
  if (!off && refs?.upstream && refs.upstream.behind > 0) {
    const u = refs.upstream;
    out.push({
      short: `${refs.base} behind ${u.name}`,
      long: `${refs.base} is ${plural(u.behind, "commit")} behind ${u.name} as of the last fetch, so new work starts from the older tip. Tandem never fetches or pulls.`,
    });
  }
  if (worktreesInside(e)) out.push({ short: "worktrees inside the repo", long: `The worktrees folder ${shortPath(s!.worktrees!)} is inside the repo; worktrees go outside it.` });
  return out;
}

/** The row's one word: `default` (no settings), `set`, or `off` (land: off). */
export const statusWord = (e: RepoEntry): "default" | "set" | "off" => (e.settings?.land === "off" ? "off" : e.settings && Object.keys(e.settings).length ? "set" : "default");

// ── what each setting means ─────────────────────────────────────────────────

/** The settings the view shows, one row each, in `repos show`'s order. */
export const ROW_KEYS: readonly SettingKey[] = ["base", "worktrees", "name", "land", "check", "checkTimeout", "gate", "adopt", "agent"];

const home = () => os.homedir();
/** `~/northstar/worktrees`. */
export function shortPath(p: string): string {
  const h = home();
  return h && (p === h || p.startsWith(h + path.sep)) ? `~${p.slice(h.length)}` : p;
}

/** The check's time limit with no setting, in seconds (vcs.ts landTicket). */
const defaultTimeout = (env: Env) => {
  const ms = Number(env.TANDEM_VCS_CHECK_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 300;
};

/** A setting's value as its row shows it; for a default, what that default is here. */
export function valueText(key: SettingKey, e: RepoEntry, env: Env = process.env): string {
  const v = e.settings?.[key];
  switch (key) {
    case "base":
      return v !== undefined ? String(v) : e.repo.branch === "HEAD" ? "the checked-out commit" : `${e.repo.branch}, the checked-out branch`;
    case "worktrees":
      return shortPath(v !== undefined ? String(v) : defaultWorktrees(e.repo, env));
    case "checkTimeout":
      return `${v !== undefined ? v : defaultTimeout(env)}s`;
    case "agent":
      return v !== undefined ? String(v) : AGENT_DEFAULT;
    default:
      return v !== undefined ? String(v) : String(DEFAULTS[key as keyof typeof DEFAULTS]);
  }
}

/** A setting's default as a list's head names it. */
const defaultWord = (key: ListKey): string => (key === "agent" ? AGENT_DEFAULT : DEFAULTS[key]);

/**
 * What a setting's value does, in plain words, for the repo `e` (its
 * settings, with `key` at `value`; undefined: the default).
 */
export function meaning(key: SettingKey, value: string | number | undefined, e: RepoEntry, env: Env = process.env): string {
  const name = e.repo.name;
  const with_: RepoSettings = { ...(e.settings ?? {}) };
  if (value === undefined) delete (with_ as Record<string, unknown>)[key];
  else (with_ as Record<string, unknown>)[key] = value;
  const base = with_.base ?? (e.repo.branch === "HEAD" ? "the checked-out commit" : e.repo.branch);
  const eff = effectiveSettings(with_);
  switch (key) {
    case "base":
      return with_.base
        ? `New epic and ticket branches start from the tip of ${with_.base}. Nothing is checked out or moved.`
        : e.repo.branch === "HEAD"
          ? `New branches start from whatever ${name} has checked out when a ticket is claimed: a detached HEAD now.`
          : `New branches start from whatever ${name} has checked out when a ticket is claimed: ${e.repo.branch} now.`;
    case "worktrees":
      return with_.worktrees
        ? `Each ticket's worktree is made in ${shortPath(with_.worktrees)}. A name already there is never reused.`
        : `Each ticket's worktree is made in ${shortPath(defaultWorktrees(e.repo, env))}, beside the repo.`;
    case "name":
      return eff.name === "title" ? "A ticket's worktree and branch are named from its title, such as fix-the-login-redirect." : "A ticket's worktree and branch are named by its ticket, such as TDM-5.";
    case "land":
      return eff.land === "ticket"
        ? `Each ticket becomes its own branch off ${base}, one commit, for its own PR.`
        : eff.land === "off"
          ? `Tandem leaves git alone in ${name}: no worktree, no branch, no landing.`
          : `Each ticket lands as one commit on its epic's branch, off ${base}.`;
    case "check":
      return eff.check === "none"
        ? "Nothing is run at landing, not even a ticket's own Check: command."
        : eff.check === "ticket"
          ? "Each landing runs the ticket's own Check: command, when it has one."
          : `Each landing runs \`${eff.check}\` instead of the ticket's Check: command.`;
    case "checkTimeout":
      return `A check still running after ${eff.checkTimeout ?? defaultTimeout(env)} seconds is stopped, and the landing fails.`;
    case "gate":
      return eff.gate === "off" ? "No rule or detector runs when work lands here." : "The decision gate checks every landing here against the rules and detectors.";
    case "adopt":
      return eff.adopt === "never"
        ? "Tandem always makes its own worktree for a ticket, and says which worktree of the worker's it declined, with the reason."
        : "A worker's own worktree is used when it passes one at claim or was started in one, on its own branch. Tandem never resets or removes it.";
    case "agent": {
      const agent = repoAgentOf(with_);
      return agent
        ? `Workers on a ticket with no Agent: line run in ${agent.harness}${agent.model ? ` on model ${agent.model}` : ", on its default model"}. An Agent: line, or a harness named at launch, comes first.`
        : "Workers on a ticket with no Agent: line run in claude, on its default model. An Agent: line, or a harness named at launch, comes first.";
    }
    default:
      return "";
  }
}

// ── the view ────────────────────────────────────────────────────────────────

/** What part of the view the keys move: the repos, the selected repo's settings, or what it has now. */
export type ReposFocus = "repos" | "settings" | "now";

/** The settings chosen from a numbered list. */
export type ListKey = "name" | "land" | "check" | "gate" | "adopt" | "agent";

/** The settings typed in the footer. */
export type TypedKey = "worktrees" | "check" | "checkTimeout" | "agent";

/** A choice or prompt open in the footer, or the confirmation: while open, its keys are the only ones. */
export type ReposStep =
  /** A numbered list: `name`, `land`, `check`, `gate`, `adopt`, `agent`. For `agent`, `harnesses` are the harness names it offers, read when it opened. */
  | { kind: "list"; root: string; key: ListKey; harnesses?: string[] }
  /** The base picker: the repo's local branches (absent while read), filtered by `filter`. */
  | { kind: "branches"; root: string; branches?: string[]; filter: string; filtering: boolean; at: number }
  /** A typed value: `worktrees`, a check command, `checkTimeout`, a harness and model. */
  | { kind: "type"; root: string; key: TypedKey; text: string }
  /** The change, asked once: `y` saves `word` (`key=value`, or `key=` back to the default). */
  | { kind: "confirm"; root: string; key: SettingKey; word: string; from: string; to: string; value?: string | number };

export type ReposView = {
  data?: ReposData;
  /** The selected repo, by its main checkout root. */
  selected?: string;
  focus: ReposFocus;
  /** The selected setting row (ROW_KEYS index). */
  row: number;
  /** How far "In this repo now" is scrolled. */
  scroll: number;
  step?: ReposStep;
  /** One line the last key left (a refused value), until the next key. */
  said?: string;
};

export const emptyReposView = (): ReposView => ({ focus: "repos", row: 0, scroll: 0 });

/** The selected entry. */
export function selectedRepo(v: ReposView): RepoEntry | undefined {
  const entries = v.data?.entries ?? [];
  return entries.find((e) => e.repo.mainRoot === v.selected) ?? entries[0];
}

const entryAt = (v: ReposView, root: string) => v.data?.entries.find((e) => e.repo.mainRoot === root);

const withEntry = (v: ReposView, root: string, f: (e: RepoEntry) => RepoEntry): ReposView =>
  v.data ? { ...v, data: { ...v.data, entries: v.data.entries.map((e) => (e.repo.mainRoot === root ? f(e) : e)) } } : v;

/** The view with the repos as just listed. What was read with git stays for a repo still listed whose base did not change. */
export function withReposData(v: ReposView, data: ReposData): ReposView {
  const old = new Map((v.data?.entries ?? []).map((e) => [e.repo.mainRoot, e]));
  const entries = data.entries.map((e) => {
    const was = old.get(e.repo.mainRoot);
    if (!was || baseOf(was) !== baseOf(e)) return e;
    return { ...e, ...(was.refs ? { refs: was.refs } : {}), ...(was.now ? { now: was.now } : {}), ...(was.branches ? { branches: was.branches } : {}), ...(was.reading ? { reading: true } : {}) };
  });
  const selected = entries.some((e) => e.repo.mainRoot === v.selected) ? v.selected : entries[0]?.repo.mainRoot;
  return { ...v, data: { ...data, entries }, ...(selected ? { selected } : {}) };
}

export const withRepoRefs = (v: ReposView, root: string, refs: RepoRefs | { error: string }): ReposView => withEntry(v, root, (e) => ({ ...e, refs }));

export const withRepoReading = (v: ReposView, root: string): ReposView => withEntry(v, root, (e) => ({ ...e, reading: true }));

export function withRepoNow(v: ReposView, root: string, now: RepoNow | { error: string }): ReposView {
  return withEntry(v, root, (e) => {
    const { reading: _done, ...rest } = e;
    // A re-read that fails keeps the last good one.
    return "error" in now && e.now && !("error" in e.now) ? rest : { ...rest, now, ...("error" in now ? {} : { refs: now.refs }) };
  });
}

/** The repo's local branches, for the base picker. */
export function withRepoBranches(v: ReposView, root: string, branches: string[]): ReposView {
  const next = withEntry(v, root, (e) => ({ ...e, branches }));
  return next.step?.kind === "branches" && next.step.root === root ? { ...next, step: { ...next.step, branches } } : next;
}

/** What the view asks the screen for. */
export type ReposAsk = { type: "repoRead"; root: string } | { type: "repoBranches"; root: string } | { type: "repoSave"; root: string; key: SettingKey; word: string; from: string; to: string };

/** j/k over the repos: the selection, and a full read of a repo not yet read. */
export function moveRepo(v: ReposView, by: number): { view: ReposView; ask?: ReposAsk } {
  const entries = v.data?.entries ?? [];
  if (!entries.length) return { view: v };
  const i = Math.max(0, entries.findIndex((e) => e.repo.mainRoot === v.selected));
  const to = entries[Math.max(0, Math.min(entries.length - 1, i + by))];
  const view = { ...v, selected: to.repo.mainRoot, scroll: 0 };
  if (to.now || to.reading) return { view };
  return { view: withRepoReading(view, to.repo.mainRoot), ask: { type: "repoRead", root: to.repo.mainRoot } };
}

export const moveRow = (v: ReposView, by: number): ReposView => ({ ...v, row: Math.max(0, Math.min(ROW_KEYS.length - 1, v.row + by)) });

export const scrollNow = (v: ReposView, by: number): ReposView => ({ ...v, scroll: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, v.scroll + by)) });

const FOCI: ReposFocus[] = ["repos", "settings", "now"];
export const cycleFocus = (v: ReposView, by: number): ReposView => ({ ...v, focus: FOCI[(FOCI.indexOf(v.focus) + by + FOCI.length) % FOCI.length] });

/** Settings can be changed here: a repo is selected and repos.json is readable. */
export const editable = (v: ReposView): boolean => !!selectedRepo(v) && !v.data?.problem;

/** Enter: on the repos, on to the settings; on a setting row, its choices in the footer. `env` is read for the harnesses `agent` offers. */
export function enterRepos(v: ReposView, env: Env = process.env): { view: ReposView; ask?: ReposAsk } {
  if (v.focus !== "settings") return { view: { ...v, focus: "settings" } };
  const e = selectedRepo(v);
  if (!e || !editable(v)) return { view: v };
  const root = e.repo.mainRoot;
  const key = ROW_KEYS[v.row];
  switch (key) {
    case "name":
    case "land":
    case "check":
    case "gate":
    case "adopt":
      return { view: { ...v, step: { kind: "list", root, key } } };
    case "agent":
      // The built-ins and the owner's harnesses.json, read once as the list opens.
      return { view: { ...v, step: { kind: "list", root, key, harnesses: [...readHarnesses(env).harnesses.keys()].sort() } } };
    case "base": {
      const current = e.settings?.base;
      const list = e.branches;
      const step: Extract<ReposStep, { kind: "branches" }> = { kind: "branches", root, filter: "", filtering: false, at: 0, ...(list ? { branches: list } : {}) };
      // On the base set now, when there is one.
      if (current) step.at = Math.max(0, pickerRows(step, e).findIndex((r) => r.value === current));
      return list ? { view: { ...v, step } } : { view: { ...v, step }, ask: { type: "repoBranches", root } };
    }
    default:
      return { view: { ...v, step: { kind: "type", root, key: key as "worktrees" | "checkTimeout", text: "" } } };
  }
}

/** The `agent` list's last choice: a harness and model typed in. No harness name has `<`, so it is never one. */
export const AGENT_TYPED = "<typed>";

/** Harness names the `agent` list offers at most, so that every choice has a key from 1 to 9. */
const AGENT_LISTED = 7;

/**
 * The choices of a numbered list: the value to write (`""` back to the
 * default) and its label. `agent`'s are none, then each of `harnesses`, then
 * a typed harness and model (AGENT_TYPED).
 */
export function listChoices(key: ListKey, harnesses: readonly string[] = []): { value: string; label: string }[] {
  if (key === "agent") {
    return [
      { value: "", label: AGENT_DEFAULT },
      ...harnesses.slice(0, AGENT_LISTED).map((h) => ({ value: h, label: h })),
      { value: AGENT_TYPED, label: "a typed harness and model" },
    ];
  }
  const vals = key === "name" ? ["ticket", "title"] : key === "land" ? ["epic", "ticket", "off"] : key === "gate" ? ["on", "off"] : key === "adopt" ? ["ask", "never"] : ["ticket", "none", "command"];
  const def = DEFAULTS[key];
  return vals.map((x) => ({ value: x === def ? "" : x, label: x === "command" ? "a typed command" : x }));
}

const shown = (s: RepoSettings | undefined, k: SettingKey) => (s?.[k] === undefined ? "(default)" : String(s[k]));

/**
 * The confirmation for `key` at `raw` (`""`: back to the default), or why not:
 * the value as `tdmcli repos set` would read it (applySettingWords), for a
 * folder, not inside the repo, and for `agent`, a harness that exists here
 * (`env`'s harnesses.json). A value that changes nothing says so.
 */
export function askChange(v: ReposView, root: string, key: SettingKey, raw: string, env: Env = process.env): ReposView {
  const e = entryAt(v, root);
  const data = v.data;
  const close = (said: string): ReposView => ({ ...v, step: undefined, said });
  if (!e || !data) return close("Not changed: the repo is gone from the list.");
  if (data.problem) return close(`Not changed: ${data.problem.message}`);
  let next: RepoSettings;
  try {
    next = applySettingWords(e.repo.mainRoot, e.settings, [`${key}=${raw}`], data.root, data.file);
  } catch (err) {
    // The repo by its folder name, not its whole path: the footer has one line to say it in.
    return close(`Not changed: ${(err instanceof Error ? err.message : String(err)).split(e.repo.mainRoot).join(e.repo.name)}`);
  }
  if ((key === "worktrees" && next.worktrees !== undefined) || (key === "agent" && next.agent !== undefined)) {
    const problem = settingsProblems(e.repo.mainRoot, { [key]: next[key] }, env)[0];
    if (problem) return close(`Not changed: ${problem}`);
  }
  const from = shown(e.settings, key);
  const to = shown(next, key);
  if (from === to) return close(`Nothing changes: ${key} is already ${from === "(default)" ? "the default" : from} in ${e.repo.name}.`);
  const value = next[key] as string | number | undefined;
  return { ...v, step: { kind: "confirm", root, key, word: `${key}=${value === undefined ? "" : value}`, from, to, ...(value !== undefined ? { value } : {}) } };
}

/** The branches the picker shows: the checked-out branch first (`""`: base back to the default), then the local branches matching the filter. */
export function pickerRows(step: Extract<ReposStep, { kind: "branches" }>, e: RepoEntry): { value: string; label: string }[] {
  const f = step.filter.toLowerCase();
  const first = { value: "", label: e.repo.branch === "HEAD" ? "the checked-out commit (no base)" : `the checked-out branch (${e.repo.branch})` };
  // The repo's usual line (origin/HEAD, main, master) right after the checked-out branch: the likely pick.
  const line = refsRead(e)?.line;
  const all = step.branches ?? [];
  const ordered = line && all.includes(line) ? [line, ...all.filter((b) => b !== line)] : all;
  const list = ordered.filter((b) => b.toLowerCase().includes(f)).map((b) => ({ value: b, label: b }));
  return f ? list : [first, ...list];
}

/**
 * A key while a step is open: the only one that acts. `name` is keys.ts
 * keyName's, `text` the key's printable character (absent for a named key).
 * Returns the view (the step gone when closed) and what to ask the screen.
 */
export function reposStepKey(v: ReposView, name: string, text: string | undefined): { view: ReposView; ask?: ReposAsk } {
  const step = v.step;
  if (!step) return { view: v };
  const cancel = { view: { ...v, step: undefined } };
  const e = entryAt(v, step.root);
  if (!e) return cancel;
  const printable = text !== undefined && text.length === 1 && text >= " " && text !== "\x7f" && !name.startsWith("ctrl-") && !name.startsWith("meta-");
  switch (step.kind) {
    case "list": {
      const choices = listChoices(step.key, step.harnesses);
      const n = /^[1-9]$/.test(name) ? Number(name) : NaN;
      const c = choices[n - 1];
      if (!c) return cancel;
      if (step.key === "check" && c.value === "command") return { view: { ...v, step: { kind: "type", root: step.root, key: "check", text: "" } } };
      if (step.key === "agent" && c.value === AGENT_TYPED) return { view: { ...v, step: { kind: "type", root: step.root, key: "agent", text: "" } } };
      return { view: askChange(v, step.root, step.key, c.value) };
    }
    case "type": {
      if (name === "escape") return cancel;
      if (name === "return" || name === "enter") return { view: askChange(v, step.root, step.key, step.text.trim()) };
      if (name === "backspace") return { view: { ...v, step: { ...step, text: [...step.text].slice(0, -1).join("") } } };
      if (printable) return { view: { ...v, step: { ...step, text: (step.text + text).slice(0, 400) } } };
      return { view: v };
    }
    case "branches": {
      if (step.filtering) {
        if (name === "escape") return { view: { ...v, step: { ...step, filter: "", filtering: false, at: 0 } } };
        if (name === "return" || name === "enter") return { view: { ...v, step: { ...step, filtering: false, at: 0 } } };
        if (name === "backspace") return { view: { ...v, step: { ...step, filter: [...step.filter].slice(0, -1).join(""), at: 0 } } };
        if (printable) return { view: { ...v, step: { ...step, filter: (step.filter + text).slice(0, 100), at: 0 } } };
        return { view: v };
      }
      const rows = pickerRows(step, e);
      const to = (at: number) => ({ view: { ...v, step: { ...step, at: Math.max(0, Math.min(Math.max(0, rows.length - 1), at)) } } });
      if (name === "j" || name === "down") return to(step.at + 1);
      if (name === "k" || name === "up") return to(step.at - 1);
      if (name === "home") return to(0);
      if (name === "end" || text === "G") return to(rows.length - 1);
      if (name === "pagedown" || name === "ctrl-d" || name === "ctrl-f") return to(step.at + PICKER_ROWS);
      if (name === "pageup" || name === "ctrl-u" || name === "ctrl-b") return to(step.at - PICKER_ROWS);
      if (name === "/") return { view: { ...v, step: { ...step, filtering: true, at: 0 } } };
      if (name === "return" || name === "enter") {
        const r = rows[step.at];
        return r ? { view: askChange(v, step.root, "base", r.value) } : { view: v };
      }
      if (name === "escape" && step.filter) return { view: { ...v, step: { ...step, filter: "", at: 0 } } };
      // j/k and the page keys move; any other key cancels.
      return cancel;
    }
    case "confirm":
      return name === "y" ? { view: { ...v, step: undefined }, ask: { type: "repoSave", root: step.root, key: step.key, word: step.word, from: step.from, to: step.to } } : cancel;
  }
}

/** "Each ticket ..." as "each ticket ...", after a colon. */
const lowerFirst = (s: string) => (/^Tandem\b/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

/** Rows of the base picker shown at once. */
export const PICKER_ROWS = 8;

// ── saving ──────────────────────────────────────────────────────────────────

export type RepoSave = { ok: true; path: string; name: string; key: SettingKey; from: string; to: string } | { ok: false; name: string; why: string };

/**
 * Save one setting of one repo, as `tdmcli repos set` does: the terminal
 * check first (`check`, decisions-cli answerRefusals: no write inside a Claude
 * Code session or without a terminal); the settings read again from the file,
 * and refused if the setting is no longer what the confirmation showed; the
 * value validated (applySettingWords, settingsProblems); then written
 * (writeRepoSettings: atomic, never over a malformed file). Never throws.
 */
export function saveRepoSetting(input: {
  repo: WorkspaceRepo;
  key: SettingKey;
  word: string;
  /** What the confirmation showed as the value now: refused if the file says otherwise. */
  from: string;
  /** Where a relative `worktrees` resolves: the workspace folder. */
  cwd: string;
  check: () => string[];
  env?: Env;
}): RepoSave {
  const { repo, key } = input;
  const env = input.env ?? process.env;
  const refuse = (why: string): RepoSave => ({ ok: false, name: repo.name, why });
  const refusals = input.check();
  if (refusals.length) return refuse(`refusing to write: ${refusals.join(", and ")}. Only the owner changes a repo's settings, from their own terminal`);
  try {
    const before = settingsFor(repo.mainRoot, env);
    if (shown(before, key) !== input.from) return refuse(`${key} is ${shown(before, key)} in repos.json now, not ${input.from}`);
    const next = applySettingWords(repo.mainRoot, before, [input.word], input.cwd, repoSettingsPath(env));
    const check: RepoSettings = {};
    if (next[key] !== undefined) (check as Record<string, unknown>)[key] = next[key];
    const problems = settingsProblems(repo.mainRoot, check, env);
    if (problems.length) return refuse(problems.join("; "));
    const saved = writeRepoSettings(repo.mainRoot, next, env);
    return { ok: true, path: saved.path, name: repo.name, key, from: shown(before, key), to: shown(saved.settings, key) };
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
}

/** The footer after a save: `repos set`'s own words. */
export function describeRepoSave(s: RepoSave): string {
  if (!s.ok) return `Not saved: ${s.why.replace(/\.$/, "")}. Nothing was written.`;
  return `Saved to ${shortPath(s.path)}: ${s.name} ${s.key}: ${s.from} -> ${s.to}. Claims from now on use them; a ticket already claimed lands under the settings it was claimed with.`;
}

// ── drawing ─────────────────────────────────────────────────────────────────

/** From this many columns the repos list sits beside the detail; under it, a one-line picker above. */
export const REPOS_SIDE_MIN = 110;

/** The line at the top when git handling is off in this environment. */
export const VCS_OFF_LINE = "Git handling is off here: TANDEM_VCS=0. Settings are kept and take effect when it is on.";

export type ReposOptions = {
  width: number;
  /** Rows above the footer. Absent: as many as it needs. */
  height?: number;
  color?: Color;
  frames?: boolean;
  feed?: "live" | "polling";
  folder?: string;
  env?: Env;
  /** Filled in: how far "In this repo now" can scroll. */
  layout?: { reposScrollMax?: number };
};

const say = (text: string, width: number, paint: Paint, tone?: "dim" | "yellow", indent = 2) =>
  wrapText(text, Math.max(1, width - indent)).map((l) => fit(`${" ".repeat(indent)}${tone ? paint(tone, l) : l}`, width));

/** The epic's title for an epic branch, from the board on screen; absent when the board does not have it. */
function epicTitle(state: PaneState | null, key: string | undefined): string | undefined {
  if (!state || !key) return undefined;
  const epic = state.tickets.epics.find((x) => slugify(x.id) === key);
  return epic ? docLine(epic.title) : undefined;
}

/** Who holds the ticket, from the board on screen. */
function holderOf(state: PaneState | null, ticket: string): string | undefined {
  const w = state?.working.find((r) => (r.ticketId ?? "").toUpperCase() === ticket.toUpperCase());
  return w?.holder;
}

/** The repos list: a row per repo, its name, the branch checked out and its word; a warning's few words under it. */
function repoList(v: ReposView, width: number, room: number | undefined, paint: Paint): string[] {
  const entries = v.data?.entries ?? [];
  const focused = v.focus === "repos";
  const lines: string[] = [];
  const nameW = Math.min(18, Math.max(4, ...entries.map((e) => visibleWidth(docLine(e.repo.name)))));
  let at = 0;
  for (const e of entries) {
    const sel = e.repo.mainRoot === selectedRepo(v)?.repo.mainRoot;
    if (sel) at = lines.length;
    const warns = repoWarnings(e, v.data ?? {});
    const word = statusWord(e);
    const right = `${warns.length ? paint("yellow", "! ") : ""}${paint(word === "default" ? "dim" : "mid", word)}`;
    const name = padTo(fit(docLine(e.repo.name), nameW), nameW);
    const branch = paint("dim", e.repo.branch === "HEAD" ? "detached" : docLine(e.repo.branch));
    const left = `${sel ? paint(focused ? "cyan" : "dim", "› ") : "  "}${sel ? paint("bold", name) : name}  ${branch}`;
    lines.push(spread(left, right, width));
    if (warns.length) lines.push(fit(`    ${paint("yellow", warns[0].short)}${warns.length > 1 ? paint("dim", ` +${warns.length - 1}`) : ""}`, width));
  }
  if (room === undefined || lines.length <= room) return lines;
  const start = Math.max(0, Math.min(lines.length - room, at - Math.floor(room / 2)));
  return lines.slice(start, start + room);
}

/** The list's width: the longest name and branch, within 30 to 44 columns. */
function listWidth(v: ReposView): number {
  const entries = v.data?.entries ?? [];
  const nameW = Math.min(18, Math.max(4, ...entries.map((e) => visibleWidth(docLine(e.repo.name)))));
  const branchW = Math.min(16, Math.max(4, ...entries.map((e) => visibleWidth(e.repo.branch === "HEAD" ? "detached" : docLine(e.repo.branch)))));
  return Math.max(30, Math.min(44, 2 + nameW + 2 + branchW + 2 + 9));
}

/** The narrow screen's picker: `▸ ‹ LARP ›  v1.2 · default · 2 of 4`. */
function pickerLine(v: ReposView, e: RepoEntry, width: number, paint: Paint): string {
  const entries = v.data?.entries ?? [];
  const focused = v.focus === "repos";
  const arrows = (s: string) => paint(focused ? "accent" : "dim", s);
  const warns = repoWarnings(e, v.data ?? {});
  const facts = [e.repo.branch === "HEAD" ? "detached" : docLine(e.repo.branch), statusWord(e), `${entries.indexOf(e) + 1} of ${entries.length}`].join(" · ");
  return fit(`  ${arrows("‹")} ${paint("bold", docLine(e.repo.name))} ${arrows("›")}  ${paint("dim", facts)}${warns.length ? `  ${paint("yellow", "!")}` : ""}`, width);
}

/** The selected repo's settings: one row each, defaults dim, the selected row's meaning under it. Pinned above "In this repo now". */
function settingsLines(v: ReposView, e: RepoEntry, width: number, paint: Paint, env: Env): string[] {
  const focused = v.focus === "settings";
  const out = [fit(heading("Settings", "", focused, paint), width)];
  if (v.data?.problem) {
    const p = v.data.problem;
    out.push(...say(`${p.message}`, width, paint, "yellow", 4));
    out.push(...say(["file " + shortPath(p.file), p.repo ? `repo ${shortPath(p.repo)}` : "", p.key ? `setting ${p.key}` : ""].filter(Boolean).join(" · "), width, paint, "dim", 4));
    out.push(...say("Fix the file by hand; nothing can be changed here until it reads.", width, paint, "dim", 4));
    return out;
  }
  const keyW = Math.max(...ROW_KEYS.map((k) => k.length));
  const values = ROW_KEYS.map((k) => docLine(valueText(k, e, env)));
  // The values in a column, `default` after them: cut to leave it room.
  const valueW = Math.max(4, Math.min(Math.max(...values.map((x) => visibleWidth(x))), width - keyW - 6 - 9));
  ROW_KEYS.forEach((k, i) => {
    const sel = focused && i === v.row;
    const isDefault = e.settings?.[k] === undefined;
    const value = padTo(fit(values[i], valueW), valueW);
    const shownValue = isDefault ? paint("dim", value) : sel ? paint("bold", value) : value;
    out.push(fit(`  ${sel ? paint("cyan", "› ") : "  "}${padTo(k, keyW)}  ${shownValue}${isDefault ? `  ${paint("dim", "default")}` : ""}`.trimEnd(), width));
    if (sel) out.push(...say(meaning(k, e.settings?.[k], e, env), width, paint, "dim", 6 + keyW));
  });
  return out;
}

/** What Tandem has in the repo now: the ticket worktrees, then the branches not merged into the base. */
function nowLines(state: PaneState | null, v: ReposView, e: RepoEntry, width: number, paint: Paint): string[] {
  const focused = v.focus === "now";
  const now = e.now;
  const facts = now && !("error" in now) ? [now.worktrees.length ? plural(now.worktrees.length, "worktree") : "", now.branches.length ? plural(now.branches.length, "branch to push", "branches to push") : ""].filter(Boolean).join(" · ") : "";
  const out = [fit(heading("In this repo now", facts, focused, paint), width)];
  if (!now) return [...out, ...say("reading git…", width, paint, "dim")];
  if ("error" in now) return [...out, ...say(`Could not read git here: ${docLine(now.error)}.`, width, paint, "yellow")];
  const base = now.refs.base === "HEAD" ? "the checked-out commit" : now.refs.base;
  if (!now.worktrees.length && !now.branches.length) return [...out, ...say(`No ticket worktree open, and no Tandem branch waiting to be merged into ${base}.`, width, paint, "dim")];
  if (now.worktrees.length) {
    out.push(fit(`  ${paint("mid", "Ticket worktrees")}`, width));
    for (const w of now.worktrees) {
      const who = w.missing ? paint("yellow", "missing: its folder was removed") : holderOf(state, w.ticket) ? paint("dim", `held by ${holderOf(state, w.ticket)}`) : "";
      out.push(fit(`    ${paint("bold", w.ticket)}  ${who}`, width));
      // The branch is said only when its name is not the folder's: tandem-wip/<folder> goes without saying.
      const branch = w.adopted ? "the worker's own worktree" : w.branch && w.branch !== `tandem-wip/${path.basename(w.path)}` && w.branch.toLowerCase() !== `tandem-wip/${path.basename(w.path).toLowerCase()}` ? w.branch : "";
      out.push(fit(`      ${paint("dim", [shortPath(w.path), branch].filter(Boolean).join(" · "))}`, width));
    }
  }
  if (now.branches.length) {
    if (now.worktrees.length) out.push("");
    out.push(fit(`  ${paint("mid", `Branches not merged into ${base}`)}`, width));
    for (const b of now.branches) {
      const what = b.kind === "epic" ? epicTitle(state, b.epicKey) : undefined;
      const counts = [`${b.ahead} ahead`, b.behind ? `${b.behind} behind` : ""].filter(Boolean).join(" · ");
      out.push(fit(`    ${paint("bold", b.name)}  ${paint("dim", [counts, what ? `epic: ${what}` : b.kind === "ticket" ? "one ticket" : ""].filter(Boolean).join(" · "))}`, width));
      for (const l of b.log.slice(0, b.ahead)) out.push(fit(`      ${l}`, width));
      if (b.ahead > b.log.length) out.push(fit(`      ${paint("dim", `and ${b.ahead - b.log.length} more`)}`, width));
      out.push(...commandLines(b.push, width, paint));
    }
  }
  return out;
}

/**
 * A command to copy, `$ git -C ... push ...`: on one line when it fits, else
 * broken at spaces with a trailing `\` so it still pastes as one command.
 */
function commandLines(cmd: string, width: number, paint: Paint): string[] {
  const indent = "      ";
  const room = Math.max(8, width - indent.length - 4);
  const lines: string[] = [];
  let line = "";
  for (const word of cmd.split(" ")) {
    if (line && visibleWidth(`${line} ${word}`) > room) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.map((l, i) => fit(`${indent}${paint("dim", i ? " " : "$")} ${l}${i < lines.length - 1 ? " \\" : ""}`, width));
}

/** The selected repo in full: its name and folder, its warnings, its settings, then what it has now (scrolled, `view.scroll`). */
function detailLines(state: PaneState | null, v: ReposView, e: RepoEntry, width: number, room: number | undefined, paint: Paint, env: Env, layout?: ReposOptions["layout"]): string[] {
  const head = [fit(`  ${paint("bold", docLine(e.repo.name))}  ${paint("dim", shortPath(e.repo.root))}`, width)];
  for (const w of repoWarnings(e, v.data ?? {})) head.push(...say(`! ${w.long}`, width, paint, "yellow"));
  const pinned = [...head, "", ...settingsLines(v, e, width, paint, env), ""];
  const rest = nowLines(state, v, e, width, paint);
  if (room === undefined) return [...pinned, ...rest];
  const space = Math.max(1, room - pinned.length);
  if (rest.length <= space) return [...pinned, ...rest];
  // "In this repo now" scrolls under the pinned part; its heading stays.
  const body = rest.slice(1);
  const shownRows = Math.max(1, space - 2);
  const max = Math.max(0, body.length - shownRows);
  if (layout) layout.reposScrollMax = max;
  const scroll = Math.max(0, Math.min(max, v.scroll));
  const below = body.length - scroll - shownRows;
  const where = [scroll ? `↑ ${scroll} above` : "", below > 0 ? `↓ ${below} below` : "", v.focus === "now" ? "j/k scroll" : "tab to scroll"].filter(Boolean).join(" · ");
  return [...pinned, rest[0], ...body.slice(scroll, scroll + shownRows), fit(`  ${paint("dim", where)}`, width)].slice(0, room);
}

/** The view over the whole screen above the footer. */
export function renderRepos(state: PaneState | null, v: ReposView, opts: ReposOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color);
  const env = opts.env ?? process.env;
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  if (opts.layout) opts.layout.reposScrollMax = 0;
  const data = v.data;
  const n = data?.entries.length ?? 0;
  const top = [
    screenHead(state, opts),
    "",
    fit(heading("Repos", data ? [shortPath(data.root), n ? plural(n, "repo") : ""].filter(Boolean).join(" · ") : "", v.focus === "repos", paint), width),
    ...(data?.vcsOff ? say(VCS_OFF_LINE, width, paint, "yellow") : []),
  ];
  const done = (body: string[]) => [...top, ...body].slice(0, h ?? Infinity);
  if (!data) return done(say("reading the repos…", width, paint, "dim"));
  if (!n) return done(say(`No git repo here: ${shortPath(data.root)} is not in a repo and holds none. \`tdm <path>\` opens another folder.`, width, paint, "dim"));
  const e = selectedRepo(v)!;
  const room = h === undefined ? undefined : Math.max(1, h - top.length - 1);
  if (width >= REPOS_SIDE_MIN) {
    const listW = listWidth(v);
    const gap = 3;
    const rightW = width - listW - gap;
    const left = repoList(v, listW, room, paint);
    const right = detailLines(state, v, e, rightW, room, paint, env, opts.layout);
    const body: string[] = [];
    for (let i = 0; i < Math.max(left.length, right.length); i++) body.push(`${padTo(fit(left[i] ?? "", listW), listW)}${" ".repeat(gap)}${fit(right[i] ?? "", rightW)}`.trimEnd());
    return done(["", ...body]);
  }
  const picker = pickerLine(v, e, width, paint);
  return done(["", picker, ...detailLines(state, v, e, width, room === undefined ? undefined : Math.max(1, room - 1), paint, env, opts.layout)]);
}

/** The key hint under the view, by focus. `q quit` goes first on a narrow screen. */
export function reposHint(v: ReposView, width = Infinity): string {
  const n = v.data?.entries.length ?? 0;
  const parts = !n
    ? ["esc close", "q quit"]
    : v.focus === "repos"
      ? ["j/k repo", "enter settings", "tab next", "esc close", "q quit"]
      : v.focus === "settings"
        ? ["j/k setting", ...(editable(v) ? ["enter change"] : []), "tab next", "esc close", "q quit"]
        : ["j/k scroll", "tab next", "esc close", "q quit"];
  const hint = parts.join(" · ");
  return visibleWidth(hint) > width ? parts.filter((p) => p !== "q quit").join(" · ") : hint;
}

/**
 * The footer while a step is open, its last line the keys. A list: the
 * setting now, then each choice numbered with its meaning. The base picker:
 * a window of the branches. A prompt: the text to type, then the text. The
 * confirmation, two lines: the repo and `repos set`'s `key: old -> new`, for
 * tickets claimed from now on; then `y`.
 */
export function reposStepLines(v: ReposView, width: number, color: Color | undefined, env: Env = process.env): string[] {
  const paint = painter(color);
  const bold = (s: string) => paint("bold", s);
  const step = v.step;
  const e = step ? entryAt(v, step.root) : undefined;
  if (!step || !e) return [fit("any key closes", width)];
  const wrapped = (s: string, n: number) => {
    const ls = wrapText(s, Math.max(1, width));
    return ls.length > n ? [...ls.slice(0, n - 1), fit(`${ls[n - 1]} …`, width)] : ls;
  };
  const name = docLine(e.repo.name);
  switch (step.kind) {
    case "list": {
      const current = e.settings?.[step.key];
      const head = fit(`${name} · ${step.key} now: ${current === undefined ? `${defaultWord(step.key)} (default)` : docLine(String(current))}. Change it to:`, width);
      const choices = listChoices(step.key, step.harnesses);
      const rows = choices.flatMap((c, i) => {
        const what =
          c.value === "command" && step.key === "check"
            ? "a typed command runs instead of the ticket's Check: command."
            : c.value === AGENT_TYPED
              ? "a harness and a model, typed like an Agent: line (claude opus)."
              : lowerFirst(meaning(step.key, c.value === "" ? undefined : c.value, e, env));
        return wrapped(`${bold(String(i + 1))} ${c.label}${c.value === "" ? " (default)" : ""}: ${what}`, 2).map((l, j) => fit(j ? `  ${l}` : l, width));
      });
      return [head, ...rows, fit(`${bold(`1-${choices.length} pick one`)}  · another key cancels`, width)];
    }
    case "type": {
      const label =
        step.key === "worktrees"
          ? `${name} · worktrees: the folder ticket worktrees go in (~ works). Enter with nothing puts it back beside the repo.`
          : step.key === "checkTimeout"
            ? `${name} · checkTimeout: seconds a check may run. Enter with nothing puts back the default.`
            : step.key === "agent"
              ? `${name} · agent: a harness and an optional model, like claude opus. Enter with nothing puts back the default.`
              : `${name} · check: the command each landing runs instead of the ticket's Check:.`;
      const head = `${step.key}: `;
      const tail = "█  enter, then y · esc cancels";
      const roomT = Math.max(1, width - head.length - tail.length);
      const t = docLine(step.text);
      return [...wrapped(label, 2), fit(head + (t.length > roomT ? `…${t.slice(-(roomT - 1))}` : t) + tail, width)];
    }
    case "branches": {
      const rows = pickerRows(step, e);
      const current = e.settings?.base;
      const head = fit(`${name} · base now: ${current ? docLine(current) : `the checked-out branch (${e.repo.branch === "HEAD" ? "detached" : e.repo.branch})`}. Build new work on:`, width);
      if (!step.branches) return [head, fit(paint("dim", "  reading the branches…"), width), fit("any key cancels", width)];
      const start = Math.max(0, Math.min(Math.max(0, rows.length - PICKER_ROWS), step.at - Math.floor(PICKER_ROWS / 2)));
      const shownRows = rows.slice(start, start + PICKER_ROWS).map((r, i) => {
        const at = start + i === step.at;
        const now = r.value !== "" && r.value === current ? paint("dim", "  now") : "";
        return fit(`${at ? paint("cyan", "› ") : "  "}${at ? bold(docLine(r.label)) : docLine(r.label)}${now}`, width);
      });
      const more = rows.length > PICKER_ROWS ? paint("dim", `  ${step.at + 1} of ${rows.length}`) : "";
      const keys = step.filtering
        ? fit(`filter: ${docLine(step.filter)}█  enter keeps it · esc clears it`, width)
        : fit(`${bold("j/k move · enter pick · / filter")}${more}  · another key cancels`, width);
      return [head, ...(rows.length ? shownRows : [fit(paint("dim", `  no branch matches "${docLine(step.filter)}"`), width)]), keys];
    }
    case "confirm": {
      // Two lines: the repo, the setting from its value now to the new one, the tickets it holds for; then `y`.
      return [fit(`${bold(name)} · ${step.key}: ${docLine(step.from)} -> ${docLine(step.to)}, for tickets claimed from now on`, width), fit(`${bold("y save")} · any key cancels`, width)];
    }
  }
}
