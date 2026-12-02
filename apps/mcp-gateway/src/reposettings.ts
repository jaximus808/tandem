/**
 * Per-repo settings, kept outside the repos.
 *
 * One file, `repos.json` in the Tandem data dir (`TANDEM_DATA_DIR`, default
 * ~/.tandem), keyed by a repo's main checkout root with symlinks resolved. The
 * gateway reads it; only the owner writes it, with `tandem-mcp repos set` from
 * a terminal. Every setting is optional, and an absent one means what 3.3.0
 * does with no settings at all.
 *
 *   {
 *     "repos": {
 *       "/Users/me/northstar/larp": {
 *         "base": "release-0.3.x",
 *         "worktrees": "/Users/me/northstar/worktrees",
 *         "name": "title",
 *         "land": "ticket",
 *         "check": "none"
 *       }
 *     }
 *   }
 *
 * Validation is strict, like the rules file: an unknown key or value is an
 * error naming the repo and the key, never a silent default. A missing file is
 * no settings. The write is a temp file renamed over the original, re-validated
 * first, and a malformed file is never rewritten.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultDataDir } from "./up.js";
import { realDir } from "./workspace.js";

type Env = Record<string, string | undefined>;

export type NameStyle = "ticket" | "title";
export type LandMode = "epic" | "ticket" | "off";
export type GateMode = "on" | "off";
export type AdoptMode = "ask" | "never";

/** One repo's settings as the file holds them. Absent means the default. */
export type RepoSettings = {
  /** The branch finished work builds on. Default: the branch checked out in the main checkout. */
  base?: string;
  /** The folder the repo's ticket worktrees go in, absolute. Default: `<repo>-tandem` beside the repo. */
  worktrees?: string;
  /** How a ticket's worktree and branch are named. Default `ticket` (TDM-5). */
  name?: NameStyle;
  /** How finished work lands. Default `epic`. */
  land?: LandMode;
  /** `ticket` (the ticket's own Check, the default), `none`, or a command that replaces it. */
  check?: string;
  /** Check time limit in seconds. Default: TANDEM_VCS_CHECK_TIMEOUT_MS, else 300. */
  checkTimeout?: number;
  /** The decision gate in this repo. Default `on`. */
  gate?: GateMode;
  /** Reserved: whether a worktree the worker is already in may be adopted. Default `ask`. Not read yet. */
  adopt?: AdoptMode;
};

export type SettingKey = keyof RepoSettings;

export const SETTING_KEYS: readonly SettingKey[] = ["base", "worktrees", "name", "land", "check", "checkTimeout", "gate", "adopt"];

const CHOICES: Partial<Record<SettingKey, readonly string[]>> = {
  name: ["ticket", "title"],
  land: ["epic", "ticket", "off"],
  gate: ["on", "off"],
  adopt: ["ask", "never"],
};

export const DEFAULTS = {
  name: "ticket",
  land: "epic",
  check: "ticket",
  gate: "on",
  adopt: "ask",
} as const;

export class RepoSettingsError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly repo?: string,
    readonly key?: string
  ) {
    super(message);
    this.name = "RepoSettingsError";
  }
}

export function repoSettingsPath(env: Env = process.env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "repos.json");
}

/** The key a repo's settings are kept under: its main checkout root, symlinks resolved. */
export const settingsKey = (mainRoot: string): string => realDir(mainRoot);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `~` and `~/x` expanded against the home folder. */
export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** A branch name git would take. */
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f\x7f]+(?<![./])$/;

/**
 * One setting's value, validated. `bad` throws with the key named. A path in
 * `worktrees` may start with `~`; it comes back expanded. Relative paths are
 * resolved against `cwd` when given (the `set` command), refused otherwise.
 */
function checkValue(key: SettingKey, value: unknown, bad: (msg: string) => never, cwd?: string): RepoSettings[SettingKey] {
  const choices = CHOICES[key];
  if (choices) {
    if (typeof value !== "string" || !choices.includes(value)) {
      bad(`must be ${choices.slice(0, -1).join(", ")} or ${choices.at(-1)} (got ${JSON.stringify(value)})`);
    }
    return value as RepoSettings[SettingKey];
  }
  if (key === "checkTimeout") {
    const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) bad(`must be a whole number of seconds above 0 (got ${JSON.stringify(value)})`);
    return n as number;
  }
  if (typeof value !== "string" || value.trim() === "") bad(`must be a non-empty string (got ${JSON.stringify(value)})`);
  const s = (value as string).trim();
  if (key === "base") {
    if (!BRANCH.test(s)) bad(`is not a branch name git accepts (got ${JSON.stringify(s)})`);
    return s.replace(/^refs\/heads\//, "");
  }
  if (key === "worktrees") {
    const expanded = expandHome(s);
    if (!path.isAbsolute(expanded)) {
      if (!cwd) bad(`must be an absolute path or start with ~ (got ${JSON.stringify(s)})`);
      return path.resolve(cwd!, expanded);
    }
    return path.normalize(expanded);
  }
  return s; // check: ticket, none, or a command
}

/** Parse and validate the file's text. Throws a RepoSettingsError naming the repo and the key. */
export function parseRepoSettings(text: string, file = "repos.json"): Record<string, RepoSettings> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new RepoSettingsError(`${file}: not valid JSON: ${(err as Error).message}`, file);
  }
  if (!isObject(doc) || !isObject(doc.repos)) {
    throw new RepoSettingsError(`${file}: expected an object with a "repos" object`, file);
  }
  for (const key of Object.keys(doc)) {
    if (key !== "repos") throw new RepoSettingsError(`${file}: unknown key "${key}"`, file, undefined, key);
  }
  const out: Record<string, RepoSettings> = {};
  for (const [repo, entry] of Object.entries(doc.repos)) {
    const fail = (msg: string, key?: string): never => {
      throw new RepoSettingsError(`${file}: repo ${repo}: ${key ? `"${key}" ` : ""}${msg}`, file, repo, key);
    };
    if (!path.isAbsolute(expandHome(repo))) fail(`must be named by the absolute path of its main checkout`);
    if (!isObject(entry)) fail(`settings must be an object`);
    const settings: RepoSettings = {};
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (!SETTING_KEYS.includes(key as SettingKey)) {
        fail(`unknown setting "${key}" (known: ${SETTING_KEYS.join(", ")})`, key);
      }
      (settings as Record<string, unknown>)[key] = checkValue(key as SettingKey, value, (msg) => fail(msg, key));
    }
    out[path.normalize(expandHome(repo))] = settings;
  }
  return out;
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new RepoSettingsError(`${file}: cannot read: ${(err as Error).message}`, file);
  }
}

/** Every repo's settings. A missing file is none; a malformed one throws a RepoSettingsError. */
export function loadRepoSettings(env: Env = process.env): { path: string; repos: Record<string, RepoSettings> } {
  const file = repoSettingsPath(env);
  const text = readText(file);
  return { path: file, repos: text === undefined ? {} : parseRepoSettings(text, file) };
}

/** One repo's settings, by its main checkout root. Undefined when it has none. Throws on a malformed file. */
export function settingsFor(mainRoot: string, env: Env = process.env): RepoSettings | undefined {
  const file = repoSettingsPath(env);
  // No file: no settings, and nothing else is done (no realpath, no parse).
  const text = readText(file);
  if (text === undefined) return undefined;
  const repos = parseRepoSettings(text, file);
  const key = settingsKey(mainRoot);
  const hit = repos[key] ?? Object.entries(repos).find(([k]) => settingsKey(k) === key)?.[1];
  return hit && Object.keys(hit).length ? hit : undefined;
}

export type Effective = {
  base: string | null;
  worktrees: string | null;
  name: NameStyle;
  land: LandMode;
  check: string;
  checkTimeout: number | null;
  gate: GateMode;
  adopt: AdoptMode;
  /** The keys not set, so at their default. */
  defaults: SettingKey[];
};

/** Settings with every default filled in. `base`, `worktrees` and `checkTimeout` default to null: decided elsewhere. */
export function effectiveSettings(s: RepoSettings | undefined): Effective {
  const set = s ?? {};
  return {
    base: set.base ?? null,
    worktrees: set.worktrees ?? null,
    name: set.name ?? DEFAULTS.name,
    land: set.land ?? DEFAULTS.land,
    check: set.check ?? DEFAULTS.check,
    checkTimeout: set.checkTimeout ?? null,
    gate: set.gate ?? DEFAULTS.gate,
    adopt: set.adopt ?? DEFAULTS.adopt,
    defaults: SETTING_KEYS.filter((k) => set[k] === undefined),
  };
}

/**
 * `key=value` words applied to a repo's settings. `key=` (empty) removes the
 * setting, back to its default. Relative `worktrees` paths resolve against
 * `cwd`. Throws a RepoSettingsError naming the repo and the key.
 */
export function applySettingWords(
  mainRoot: string,
  current: RepoSettings | undefined,
  words: string[],
  cwd: string = process.cwd(),
  file = "repos.json"
): RepoSettings {
  const repo = settingsKey(mainRoot);
  const next: RepoSettings = { ...(current ?? {}) };
  if (!words.length) throw new RepoSettingsError(`nothing to set: give key=value pairs (${SETTING_KEYS.join(", ")})`, file, repo);
  for (const word of words) {
    const eq = word.indexOf("=");
    const key = (eq < 0 ? word : word.slice(0, eq)).trim();
    const fail = (msg: string): never => {
      throw new RepoSettingsError(`repo ${repo}: "${key}" ${msg}`, file, repo, key);
    };
    if (!SETTING_KEYS.includes(key as SettingKey)) fail(`is not a setting (known: ${SETTING_KEYS.join(", ")})`);
    if (eq < 0) fail(`needs a value: ${key}=<value>, or ${key}= to go back to the default`);
    const raw = word.slice(eq + 1).trim();
    if (raw === "") {
      delete (next as Record<string, unknown>)[key];
      continue;
    }
    (next as Record<string, unknown>)[key] = checkValue(key as SettingKey, raw, fail, cwd);
  }
  return next;
}

const gitOk = (cwd: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  } catch {
    return undefined;
  }
};

/** The repo's local branches, sorted. */
export function localBranches(mainRoot: string): string[] {
  const out = gitOk(mainRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]);
  return (out ?? "").split("\n").filter(Boolean).sort();
}

/**
 * What can be checked before saving: the base branch exists, and the
 * worktrees folder is not the repo or inside it. Returns the problems, one
 * line each; empty when the settings can be saved.
 */
export function settingsProblems(mainRoot: string, s: RepoSettings): string[] {
  const problems: string[] = [];
  const root = settingsKey(mainRoot);
  if (s.base !== undefined && gitOk(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${s.base}^{commit}`]) === undefined) {
    const have = localBranches(root);
    problems.push(`base: no branch "${s.base}" in ${root}. Its branches: ${have.length ? have.join(", ") : "(none)"}`);
  }
  if (s.worktrees !== undefined) {
    const wt = realDir(s.worktrees);
    if (wt === root || wt.startsWith(root + path.sep)) {
      problems.push(`worktrees: ${s.worktrees} is inside the repo ${root}; worktrees go outside it`);
    }
  }
  return problems;
}

/**
 * Write one repo's settings: the whole file re-validated, then a temp file
 * renamed over the original. An empty object removes the repo's entry. Never
 * rewrites a malformed file, and writes nothing if the file changed while this
 * ran. Returns the file and what was saved.
 */
export function writeRepoSettings(mainRoot: string, settings: RepoSettings, env: Env = process.env): { path: string; settings: RepoSettings } {
  const file = repoSettingsPath(env);
  const before = readText(file);
  let doc: { repos: Record<string, unknown> } = { repos: {} };
  if (before !== undefined) {
    parseRepoSettings(before, file); // throws on a malformed file: never clobber it
    doc = JSON.parse(before);
  }
  const key = settingsKey(mainRoot);
  // An entry written under another spelling of the same folder is replaced, not kept beside it.
  for (const k of Object.keys(doc.repos)) if (k !== key && settingsKey(expandHome(k)) === key) delete doc.repos[k];
  const ordered: Record<string, unknown> = {};
  for (const k of SETTING_KEYS) if (settings[k] !== undefined) ordered[k] = settings[k];
  if (Object.keys(ordered).length) doc.repos[key] = ordered;
  else delete doc.repos[key];
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const saved = parseRepoSettings(text, file)[key] ?? {};
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try {
    if (readText(file) !== before) {
      throw new RepoSettingsError(`${file}: changed while the settings were being written; nothing was written, run it again`, file);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { path: file, settings: saved };
}

/** What each setting means at its default, for `repos show`. */
function defaultWords(key: SettingKey, repo: { mainRoot: string; branch?: string }, env: Env): string {
  switch (key) {
    case "base":
      return repo.branch && repo.branch !== "HEAD" ? `the checked-out branch (${repo.branch})` : "the checked-out commit";
    case "worktrees":
      return path.join(path.dirname(repo.mainRoot), `${path.basename(repo.mainRoot)}-tandem`);
    case "checkTimeout": {
      const ms = Number(env.TANDEM_VCS_CHECK_TIMEOUT_MS);
      return `${Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 300}`;
    }
    default:
      return String(DEFAULTS[key as keyof typeof DEFAULTS]);
  }
}

/** `tandem-mcp repos show`: one block per repo, each setting with `(default)` when it is not set. */
export function settingsText(
  repo: { name: string; mainRoot: string; branch?: string },
  settings: RepoSettings | undefined,
  env: Env = process.env
): string {
  const eff = effectiveSettings(settings);
  const width = Math.max(...SETTING_KEYS.map((k) => k.length));
  const lines = SETTING_KEYS.map((k) => {
    const isDefault = eff.defaults.includes(k);
    const value = isDefault ? defaultWords(k, repo, env) : String(settings![k]);
    const unit = k === "checkTimeout" ? "s" : "";
    const tag = isDefault ? "  (default)" : "";
    const reserved = k === "adopt" ? "  (reserved, not used yet)" : "";
    return `  ${k.padEnd(width)}  ${value}${unit}${tag}${reserved}`;
  });
  return `${repo.name}  ${settingsKey(repo.mainRoot)}\n${lines.join("\n")}\n`;
}
