/**
 * `tdmcli repos`: the repos of the workspace this terminal is in, and
 * their settings. Reads the file system and git only; talks to no server.
 * `repos set` is the one write, and only the owner at a terminal may make it.
 */
import path from "node:path";
import readline from "node:readline/promises";

import { answerRefusals } from "./decisions-cli.js";
import {
  applySettingWords,
  expandHome,
  repoSettingsPath,
  RepoSettingsError,
  SETTING_KEYS,
  settingsFor,
  settingsProblems,
  settingsText,
  writeRepoSettings,
  type RepoSettings,
} from "./reposettings.js";
import { launchDir, repoAt, repoFor, reposText, workspaceRepos, type WorkspaceRepo } from "./workspace.js";

type Env = Record<string, string | undefined>;

class ReposUsageError extends Error {}

export function reposHelp(): string {
  return (
    `Usage:\n` +
    `  tdmcli repos [-C <dir>]                  The workspace's repos, one line each: name, path, checked-out branch.\n` +
    `  tdmcli repos show [REPO]                 The settings of REPO (default: every repo here), defaults marked.\n` +
    `  tdmcli repos set REPO key=value ...      Change REPO's settings. key= puts one back to its default.\n` +
    `\n` +
    `The workspace is the folder agents are launched from (here, or -C <dir>): the repo it is in,\n` +
    `or else every repo directly inside it. TANDEM_VCS_REPO, when set, names the one repo instead.\n` +
    `REPO is a repo's folder name (any case) or a path.\n` +
    `\n` +
    `Settings:\n` +
    `  base=<branch>          the branch finished work builds on (default: the checked-out branch)\n` +
    `  worktrees=<folder>     where its ticket worktrees go (default: <repo>-tandem beside it)\n` +
    `  name=ticket|title      a ticket's worktree and branch: TDM-5, or a slug of its title\n` +
    `  land=epic|ticket|off   squash onto the epic's branch, onto the ticket's own branch, or leave git alone\n` +
    `  check=ticket|none|<command>   the ticket's Check, no check, or this command instead\n` +
    `  checkTimeout=<seconds> the check's time limit\n` +
    `  gate=on|off            the decision gate in this repo\n` +
    `  adopt=ask|never        use a worktree the worker passes or was started in, or never\n` +
    `  agent=<harness> [model]  what workers run on when a ticket has no Agent: line, like\n` +
    `                         agent="claude opus" (default: none, so claude). The harness is\n` +
    `                         a built-in or one in harnesses.json. The launch's own harness wins.\n` +
    `\n` +
    `Settings live in ${repoSettingsPath()}, outside every repo.\n` +
    `Setting them only works from your own terminal.\n`
  );
}

/** A repo of the workspace by name or path, or any repo by path. */
function resolveRepo(word: string, env: Env): WorkspaceRepo {
  const found = repoFor(launchDir(env), word, env) ?? (/[/~.]/.test(word) ? repoAt(path.resolve(expandHome(word))) : undefined);
  if (!found) {
    const here = workspaceRepos(launchDir(env), env).map((r) => r.name);
    throw new ReposUsageError(`no repo "${word}" here${here.length ? ` (repos here: ${here.join(", ")})` : ""}`);
  }
  return found;
}

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const shown = (s: RepoSettings | undefined, k: keyof RepoSettings) => (s?.[k] === undefined ? "(default)" : String(s[k]));

/** What `runReposCli` touches besides the files. Each has the real thing as its default, and a test passes its own. */
export type ReposCliDeps = {
  /** Why this process may not write (decisions-cli `answerRefusals`): not a terminal, or inside a Claude Code session. */
  refusals?: () => string[];
  /** The `[y/N]` question before a save. */
  confirm?: (question: string) => Promise<boolean>;
  out?: (text: string) => void;
  err?: (text: string) => void;
};

/** `tdmcli repos ...`. Returns the exit code. */
export async function runReposCli(args: string[], env: Env = process.env, deps: ReposCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => void process.stdout.write(s));
  const err = deps.err ?? ((s: string) => void process.stderr.write(s));
  const ask = deps.confirm ?? confirm;
  const [sub, ...rest] = args;
  try {
    if (sub === "help" || sub === "--help" || sub === "-h") {
      out(reposHelp());
      return 0;
    }
    if (sub === undefined || sub === "list" || sub === "-C") {
      const words = sub === "-C" ? args : rest;
      if (words.length && (words[0] !== "-C" || words.length !== 2)) throw new ReposUsageError(`list takes no arguments but -C <dir>`);
      const dir = words.length ? path.resolve(words[1]) : launchDir(env);
      out(reposText(dir, words.length ? { ...env, TANDEM_VCS_REPO: undefined } : env));
      return 0;
    }
    if (sub === "show") {
      if (rest.length > 1) throw new ReposUsageError(`show takes at most one repo`);
      const repos = rest.length ? [resolveRepo(rest[0], env)] : workspaceRepos(launchDir(env), env);
      if (!repos.length) {
        out(`No git repos with a commit in ${launchDir(env)}.\n`);
        return 0;
      }
      out(repos.map((r) => settingsText(r, settingsFor(r.mainRoot, env), env)).join("\n"));
      return 0;
    }
    if (sub === "set") {
      // Before anything else, so an agent gets the same answer however it calls this.
      const refusals = (deps.refusals ?? answerRefusals)();
      if (refusals.length) {
        err(
          `tandem repos set: refusing to write: ${refusals.join(", and ")}.\n` +
            `Only the owner changes a repo's settings, by typing this command in their own terminal. ` +
            `An agent must not change them; tell the human what setting you think is needed.\n`
        );
        return 1;
      }
      const [word, ...pairs] = rest;
      if (!word) throw new ReposUsageError(`set needs a repo and key=value pairs`);
      const repo = resolveRepo(word, env);
      const before = settingsFor(repo.mainRoot, env);
      const next = applySettingWords(repo.mainRoot, before, pairs, process.cwd(), repoSettingsPath(env));
      const changed = SETTING_KEYS.filter((k) => pairs.some((p) => p.split("=")[0].trim() === k));
      const toCheck: RepoSettings = {};
      for (const k of changed) if (next[k] !== undefined) (toCheck as Record<string, unknown>)[k] = next[k];
      const problems = settingsProblems(repo.mainRoot, toCheck, env);
      if (problems.length) {
        err(`tandem repos set: not saved:\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
        return 1;
      }
      out(`${repo.name}  ${repo.mainRoot}\n${changed.map((k) => `  ${k}: ${shown(before, k)} -> ${shown(next, k)}`).join("\n")}\n`);
      if (!(await ask(`Save to ${repoSettingsPath(env)}? [y/N] `))) {
        out(`Not saved.\n`);
        return 1;
      }
      const saved = writeRepoSettings(repo.mainRoot, next, env);
      out(`Saved to ${saved.path}. Claims from now on use them; a ticket already claimed lands under the settings it was claimed with.\n`);
      return 0;
    }
    throw new ReposUsageError(`unknown subcommand "${sub}"`);
  } catch (e) {
    err(`tandem repos${sub && sub !== "-C" ? ` ${sub}` : ""}: ${e instanceof Error ? e.message : String(e)}\n`);
    if (e instanceof ReposUsageError) err(reposHelp());
    if (e instanceof RepoSettingsError && sub === "set") err(`Nothing was written.\n`);
    return e instanceof ReposUsageError ? 2 : 1;
  }
}
