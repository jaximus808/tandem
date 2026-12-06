/**
 * `tdmcli check`: the decision gate over any diff, with no ticket.
 *
 *   tdmcli check [--staged]          what is staged, against HEAD (the default)
 *   tdmcli check --worktree          the working tree, tracked and untracked, against HEAD
 *   tdmcli check <base>..<head>      a range of commits, as one diff
 *   tdmcli check --range <a>..<b>    every commit in a range, one by one
 *
 * The same gate a ticket landing runs (`runDecisionGate` in vcs.ts): the
 * owner's rules and the three built-in detectors. It needs no server, no
 * canvas and no TANDEM_VCS, and makes no network call. It never changes the
 * repo: the trees it compares are written with a scratch index outside the
 * repo, so the real index, the working tree, HEAD, refs and config are left as
 * they were (git may add objects to the object store, as any `git add` does).
 *
 * Exit codes: 0 clean (and prints nothing), 1 a deny rule refuses it, 2 the
 * owner has been asked, 3 the gate cannot run (a malformed rules or questions
 * file, not a git repo, a range that does not resolve), 64 a usage error.
 *
 * `--hook <caller>` runs it inside a hook and speaks that caller's contract:
 *   git     (also a bare `--hook`) the pre-commit hook: exit 2 stops the commit
 *   claude  the Claude Code `Stop` hook, over the uncommitted work
 *   codex   the Codex `Stop` hook, the same
 * A turn-end hook never blocks on a failure and never twice in a row; see
 * agentHookOutcome.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectDecisions, loadRules, matchRules, readChange, RulesFileError, type Finding, type Hit, type Rule } from "./decisions.js";
import {
  findRepo,
  runDecisionGate,
  type DecisionQuestion,
  type GateFrom,
  type GateOutcome,
  type LandingNote,
  type Repo,
} from "./vcs.js";

type Env = Record<string, string | undefined>;

export const CHECK_EXIT = { clean: 0, denied: 1, asked: 2, error: 3, usage: 64 } as const;

/** git's id for the empty tree: the base of a repo with no commits yet. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// ── arguments ───────────────────────────────────────────────────────────────

/** Who runs `check --hook`: the git pre-commit hook, or an agent's turn-end hook. */
export const HOOK_CALLERS = ["git", "claude", "codex"] as const;
export type HookCaller = (typeof HOOK_CALLERS)[number];
const isAgentHook = (c: HookCaller | undefined): c is "claude" | "codex" => c === "claude" || c === "codex";

export type CheckOptions = {
  kind: GateFrom["kind"];
  /** For `range`: the range as given. */
  range?: string;
  json: boolean;
  /** `--hook <caller>`: run inside that caller's hook (git: HOOK_EXIT; claude, codex: agentHookOutcome). */
  hook?: HookCaller;
  /** `-C <dir>`: run as if started there. */
  dir?: string;
  /** `--range <a>..<b>`: read every commit in `range` one by one, not the range as one diff. */
  perCommit?: boolean;
  help: boolean;
};

export class CheckUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckUsageError";
  }
}

type Parsing = {
  kinds: GateFrom["kind"][];
  range?: string;
  perCommit?: boolean;
  json: boolean;
  hook?: HookCaller;
  dir?: string;
  help: boolean;
};

/** `<base>..<head>`, as given. Throws a usage error for anything else. */
function takeRange(p: Parsing, a: string): void {
  if (a.split("..").length !== 2 || a.includes("...") || a === "..") {
    throw new CheckUsageError(`"${a}" is not a range: give <base>..<head>, e.g. main..HEAD`);
  }
  if (p.range !== undefined) throw new CheckUsageError(`give one range, not "${p.range}" and "${a}"`);
  p.range = a;
  p.kinds.push("range");
}

/**
 * One entry per flag. `value` flags take the next argument. `choices` flags
 * take the next argument only when it is one of them (or `--flag=<choice>`),
 * so a bare `--hook`, which the pre-commit hooks already installed run, still
 * means git.
 */
export const CHECK_FLAGS: Record<
  string,
  { value?: true; arg?: string; choices?: readonly string[]; help: string; apply: (p: Parsing, v: string) => void }
> = {
  "--staged": { help: "Check what is staged, against HEAD. The default.", apply: (p) => void p.kinds.push("staged") },
  "--worktree": {
    help: "Check the working tree, tracked and untracked (not ignored), against HEAD.",
    apply: (p) => void p.kinds.push("worktree"),
  },
  "--json": { help: "Print the result as one JSON object. Same exit codes.", apply: (p) => void (p.json = true) },
  "--hook": {
    choices: HOOK_CALLERS,
    help:
      "Run inside a hook init --gate writes. git (the default): the pre-commit hook, exit 2 stops the commit. " +
      "claude, codex: the turn-end hook, over --worktree, answering with the Stop hook's JSON.",
    apply: (p, v) => void (p.hook = (v || "git") as HookCaller),
  },
  "--range": {
    value: true,
    arg: "<a>..<b>",
    help:
      "Read every commit in a..b one by one (merges left out): one line per commit with its verdict. " +
      "Exit 2 when any commit is refused or asks. The pre-merge-commit hook runs it.",
    apply: (p, v) => {
      takeRange(p, v);
      p.perCommit = true;
    },
  },
  "-C": { value: true, help: "Run as if started in <dir>.", apply: (p, v) => void (p.dir = v) },
  "--help": { help: "Show this help.", apply: (p) => void (p.help = true) },
  "-h": { help: "Show this help.", apply: (p) => void (p.help = true) },
};

export function parseCheckArgs(args: string[]): CheckOptions {
  const p: Parsing = { kinds: [], json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const choice = eq > 0 ? CHECK_FLAGS[a.slice(0, eq)] : undefined;
    if (choice?.choices) {
      const [name, v] = [a.slice(0, eq), a.slice(eq + 1)];
      if (!choice.choices.includes(v)) throw new CheckUsageError(`${name} takes one of ${choice.choices.join(", ")}, not "${v}"`);
      choice.apply(p, v);
      continue;
    }
    const flag = CHECK_FLAGS[a];
    if (flag) {
      if (flag.choices) {
        const next = args[i + 1];
        flag.apply(p, next !== undefined && flag.choices.includes(next) ? args[++i] : "");
      } else if (flag.value) {
        const v = args[++i];
        if (v === undefined || v === "") throw new CheckUsageError(`${a} needs a value`);
        flag.apply(p, v);
      } else flag.apply(p, "");
      continue;
    }
    if (a.startsWith("-")) throw new CheckUsageError(`unknown flag ${a}`);
    takeRange(p, a);
  }
  if (p.help) return { kind: "staged", json: p.json, help: true };
  const kinds = [...new Set(p.kinds)];
  if (kinds.length > 1) {
    throw new CheckUsageError(`give exactly one of --staged, --worktree or a range`);
  }
  if (p.perCommit && p.hook) {
    throw new CheckUsageError(`--range reads commits that are already made and speaks no hook's contract: it goes without --hook`);
  }
  // git's hook checks what is being committed; an agent's turn-end hook, the uncommitted work.
  const kind = kinds[0] ?? (isAgentHook(p.hook) ? "worktree" : "staged");
  if (p.hook === "git" && (p.json || kind !== "staged")) {
    throw new CheckUsageError(`--hook git checks what is staged, as text: it goes with neither --worktree, a range nor --json`);
  }
  if (isAgentHook(p.hook) && (p.json || kind !== "worktree")) {
    throw new CheckUsageError(`--hook ${p.hook} checks the uncommitted work (--worktree) and prints its own JSON: it goes with neither --staged, a range nor --json`);
  }
  return {
    kind,
    ...(p.range !== undefined ? { range: p.range } : {}),
    json: p.json,
    ...(p.hook ? { hook: p.hook } : {}),
    ...(p.dir !== undefined ? { dir: p.dir } : {}),
    ...(p.perCommit ? { perCommit: true } : {}),
    help: false,
  };
}

export function checkHelp(): string {
  const flags = Object.entries(CHECK_FLAGS)
    .filter(([name]) => name !== "-h")
    .map(([name, f]) => {
      const usage = `${name}${f.value ? ` ${f.arg ?? "<dir>"}` : f.choices ? ` [${f.choices.join("|")}]` : ""}`;
      return `  ${usage.padEnd(16)}${usage.length >= 16 ? `\n${" ".repeat(18)}` : ""}${f.help}`;
    });
  return (
    `Usage: tdmcli check [--staged | --worktree | <base>..<head>] [--json] [-C <dir>]\n` +
    `       tdmcli check --range <a>..<b> [--json] [-C <dir>]\n` +
    `       tdmcli check --hook [git | claude | codex]       (inside the hooks init --gate writes)\n` +
    `\n` +
    `Runs the owner's decision rules and the built-in detectors (a new dependency,\n` +
    `datastore or service, or secret-shaped env var) over a diff, with no ticket,\n` +
    `board or server. It never changes the repo.\n` +
    `\n` +
    `${flags.join("\n")}\n` +
    `  <base>..<head>  Check a range of commits.\n` +
    `\n` +
    `Exit codes:\n` +
    `  0   clean: nothing is printed\n` +
    `  1   an owner rule refuses the diff\n` +
    `  2   something new: the owner has been asked, and answers in their terminal\n` +
    `  3   the gate cannot run (a malformed rules file, not a git repo, a bad range)\n` +
    `  64  a usage error\n` +
    `With --range: 0 every commit passes, 2 a commit is refused or asks (or the\n` +
    `rules file is malformed), 3 the gate cannot run.\n` +
    `With --hook git: 2 stops the commit, 0 lets it through. With --hook claude or\n` +
    `codex: 0, with the Stop hook's JSON on stdout, or nothing when clean.\n` +
    `Notes (new outside hosts, weakened tests or CI, shortcut markers) go to\n` +
    `stderr and never change the exit code.\n`
  );
}

// ── the trees ───────────────────────────────────────────────────────────────

/** A reason the gate cannot run: exit 3. */
export class CheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckError";
  }
}

function gitRun(cwd: string, args: string[], env?: Env): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(env ? { env: env as NodeJS.ProcessEnv } : {}) },
      (err, stdout, stderr) => {
        const errCode = (err as { code?: unknown } | null)?.code;
        resolve({ code: !err ? 0 : typeof errCode === "number" ? errCode : 127, stdout, stderr: stderr || (err ? String(err) : "") });
      }
    );
  });
}

async function gitOut(cwd: string, args: string[], env?: Env): Promise<string> {
  const r = await gitRun(cwd, args, env);
  if (r.code !== 0) throw new CheckError(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

/**
 * The tree of the index, or with `worktree` of the whole working tree. Built in
 * a scratch copy of the index outside the repo, so the real one (and its
 * cached data, which `git write-tree` would update) is never touched.
 */
async function indexTree(top: string, worktree: boolean, env: Env): Promise<string> {
  const real = path.resolve(top, await gitOut(top, ["rev-parse", "--git-path", "index"], env));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-check-"));
  try {
    const tmp = path.join(dir, "index");
    // A copy, not an empty index: its cached file stats let `git add` skip unchanged files.
    if (fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const withTmp = { ...env, GIT_INDEX_FILE: tmp };
    if (worktree) await gitOut(top, ["add", "-A"], withTmp);
    return await gitOut(top, ["write-tree"], withTmp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function treeOf(top: string, rev: string, env: Env): Promise<string> {
  const r = await gitRun(top, ["rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{tree}`], env);
  if (r.code !== 0 || !r.stdout.trim()) throw new CheckError(`${rev} does not name a commit here`);
  return r.stdout.trim();
}

export type CheckTarget = { repo: Repo; base: string; head: string; from: GateFrom };

/** Where the check runs, and the two trees it compares. Reads only. */
export async function checkTarget(opts: Pick<CheckOptions, "kind" | "range" | "dir">, env: Env = process.env): Promise<CheckTarget> {
  const dir = path.resolve(opts.dir ?? process.cwd());
  const top = await gitRun(dir, ["rev-parse", "--show-toplevel"], env);
  if (top.code !== 0 || !top.stdout.trim()) throw new CheckError(`${dir} is not in a git repository`);
  const root = top.stdout.trim();
  const repo = await findRepo(root);
  if (!repo) throw new CheckError(`${dir} is not in a git repository`);
  const sym = await gitRun(root, ["symbolic-ref", "-q", "--short", "HEAD"], env);
  const branch = sym.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : "HEAD";

  if (opts.kind === "range") {
    const range = opts.range ?? "";
    const [a, b] = range.split("..");
    return {
      repo,
      base: await treeOf(root, a || "HEAD", env),
      head: await treeOf(root, b || "HEAD", env),
      from: { kind: "range", branch, range },
    };
  }
  const head = await gitRun(root, ["rev-parse", "--verify", "-q", "HEAD^{tree}"], env);
  const base = head.code === 0 && head.stdout.trim() ? head.stdout.trim() : EMPTY_TREE;
  return { repo, base, head: await indexTree(root, opts.kind === "worktree", env), from: { kind: opts.kind, branch } };
}

// ── the result ──────────────────────────────────────────────────────────────

export type CheckResult = {
  status: "clean" | "denied" | "asked" | "error";
  /** The main checkout's root, which rules scoped to a repo name. */
  repo?: string;
  from?: GateFrom;
  /** Denied: the deny hits and findings. Asked: the ask ones. Clean: none. */
  hits: Hit[];
  findings: Finding[];
  questions: DecisionQuestion[];
  notes: LandingNote[];
  /** Status `error` only. */
  error?: { message: string; file?: string; ruleId?: string };
};

function resultOf(target: CheckTarget, gate: GateOutcome): CheckResult {
  const base = { repo: target.repo.mainRoot, from: target.from, hits: [], findings: [], questions: [], notes: [] };
  switch (gate.status) {
    case "error":
      return {
        status: "error",
        ...base,
        error: { message: gate.error, file: gate.file, ...(gate.ruleId ? { ruleId: gate.ruleId } : {}) },
      };
    case "denied":
      return { status: "denied", ...base, hits: gate.hits, findings: gate.findings, notes: gate.notes };
    case "asked":
      return {
        status: "asked",
        ...base,
        hits: gate.detection.hits.filter((h) => h.verdict === "ask"),
        findings: gate.detection.findings.filter((f) => f.verdict === "ask"),
        questions: gate.questions,
        notes: gate.notes,
      };
    case "clean":
      return { status: "clean", ...base, notes: gate.notes };
  }
}

/** Run the check. Never throws for a reason the gate cannot run: that is status `error`. */
export async function runCheck(opts: Pick<CheckOptions, "kind" | "range" | "dir">, env: Env = process.env): Promise<CheckResult> {
  let target: CheckTarget;
  try {
    target = await checkTarget(opts, env);
  } catch (err) {
    if (!(err instanceof CheckError)) throw err;
    return { status: "error", hits: [], findings: [], questions: [], notes: [], error: { message: err.message } };
  }
  // Nothing to compare: clean, and nothing is read or written.
  if (target.base === target.head) {
    return { status: "clean", repo: target.repo.mainRoot, from: target.from, hits: [], findings: [], questions: [], notes: [] };
  }
  const gate = await runDecisionGate({
    repo: target.repo,
    base: target.base,
    head: target.head,
    branch: target.from.branch,
    source: { from: target.from },
    env,
  });
  return resultOf(target, gate);
}

const place = (x: { file: string; line?: number }) => (x.line ? `${x.file}:${x.line}` : x.file);
const PLACES_SHOWN = 10;

/** The text a person or an agent reads: stdout for the outcome, stderr for notes and errors. */
export function formatCheck(r: CheckResult): { stdout: string; stderr: string } {
  const notes = r.notes.map((n) => `note: ${n.kind}: ${n.text} (${place(n)})\n`).join("");
  if (r.status === "error") {
    return {
      stdout: "",
      stderr:
        `tdmcli check: ${r.error?.message ?? "the gate cannot run"}\n` +
        (r.error?.file ? `Every check is refused until this file is fixed. Do not edit it yourself; tell the owner.\n` : ""),
    };
  }
  if (r.status === "denied") {
    const byRule = new Map<string, { say: string; where: string[] }>();
    const add = (id: string, say: string, where: string) => {
      const rule = byRule.get(id) ?? { say, where: [] };
      if (!rule.where.includes(where)) rule.where.push(where);
      byRule.set(id, rule);
    };
    for (const h of r.hits) add(h.ruleId, h.say, `${place(h)}  ${h.kind} ${h.found}`);
    for (const f of r.findings) add(f.ruleId ?? f.detector, f.say ?? f.reason, `${place(f)}  ${f.name}`);
    const blocks = [...byRule].map(([id, rule]) => {
      const shown = rule.where.slice(0, PLACES_SHOWN).map((w) => `  ${w}\n`).join("");
      const more = rule.where.length > PLACES_SHOWN ? `  and ${rule.where.length - PLACES_SHOWN} more\n` : "";
      return `Refused by the owner's rule ${id}: "${rule.say}"\n${shown}${more}`;
    });
    return {
      stdout:
        blocks.join("\n") +
        `\nChange the code so ${byRule.size === 1 ? "the rule no longer matches" : "these rules no longer match"}. ` +
        `The rules are the owner's and live outside the repo: do not edit them or work around them.\n`,
      stderr: notes,
    };
  }
  if (r.status === "asked") {
    return {
      stdout:
        `The owner has not decided on ${r.questions.length === 1 ? "this" : "these"} yet:\n` +
        r.questions.map((q) => `- [${q.id}] ${q.question}\n`).join("") +
        `The owner has been asked and will answer in their terminal (\`tdmcli pane\` or ` +
        `\`tdmcli decisions\`). Run the check again after that.\n`,
      stderr: notes,
    };
  }
  return { stdout: "", stderr: notes };
}

export const exitCodeOf = (r: CheckResult): number => CHECK_EXIT[r.status];

// ── --hook: inside the pre-commit hook ─────────────────────────────────────

/**
 * `--hook` exit codes. The hook stops the commit on `stop` only, and lets it
 * through with one warning line on any other code, so a crash (node exits 1)
 * or a program that is gone never blocks every commit.
 */
export const HOOK_EXIT = { pass: 0, stop: 2 } as const;

/** The line the hook ends a stopped commit with: read by whichever agent ran `git commit`. */
export const HOOK_CLOSING = {
  denied:
    "tandem gate: commit refused. Change the code so the rule no longer matches, then commit again. " +
    "Do not edit or work around the rules, and do not use --no-verify.\n",
  asked:
    "tandem gate: commit stopped. The owner has been asked: tell the human it is waiting on him, " +
    "then commit again after he answers. Do not use --no-verify.\n",
  broken:
    "tandem gate: commit stopped until the owner fixes the file above. Tell the human; " +
    "do not edit it yourself, and do not use --no-verify.\n",
} as const;

/**
 * What the hook prints and whether the commit stops. Refused, asked, and a
 * malformed rules or questions file (the landing gate refuses on that too)
 * stop it, with check's own output and one closing line. Any other reason the
 * gate cannot run lets the commit through with one warning line.
 */
export function hookOutcome(r: CheckResult): { code: number; out: string } {
  const text = formatCheck(r);
  if (r.status === "error" && !r.error?.file) {
    const why = (r.error?.message ?? "the gate cannot run").replace(/\s+/g, " ").trim();
    return { code: HOOK_EXIT.pass, out: `tandem gate: the check could not run (${why}); this commit goes through unchecked.\n` };
  }
  if (r.status === "clean") return { code: HOOK_EXIT.pass, out: text.stderr };
  const closing = r.status === "denied" ? HOOK_CLOSING.denied : r.status === "asked" ? HOOK_CLOSING.asked : HOOK_CLOSING.broken;
  return { code: HOOK_EXIT.stop, out: text.stdout + text.stderr + closing };
}

// ── --hook claude | codex: at the end of an agent's turn ────────────────────

/**
 * What a turn-end hook is handed on stdin. Both Claude Code and Codex send one
 * JSON object with `cwd` (where the agent is working, a worktree included) and
 * `stop_hook_active` (true when this turn was already continued by a stop
 * hook: the field exists to stop hooks from looping). Anything unreadable is
 * an empty input: a turn end is never refused for it.
 */
export type HookInput = { cwd?: string; stopHookActive: boolean };

export function parseHookInput(raw: string): HookInput {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { stopHookActive: false };
  }
  if (!v || typeof v !== "object") return { stopHookActive: false };
  const o = v as { cwd?: unknown; stop_hook_active?: unknown };
  return { ...(typeof o.cwd === "string" && o.cwd ? { cwd: o.cwd } : {}), stopHookActive: o.stop_hook_active === true };
}

/** stdin, read to its end, or "" at a terminal or after `ms` (a hook that never closes stdin must not hang). */
export function readStdin(ms = 2000): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    const done = () => {
      clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.pause();
      resolve(data);
    };
    const onData = (chunk: string) => {
      data += chunk;
      if (data.length > 1 << 20) done();
    };
    const timer = setTimeout(done, ms);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.once("end", done);
    stdin.once("error", done);
  });
}

/** The last line of the reason a refused turn end hands the agent. */
export const AGENT_CLOSING =
  "tandem gate: your turn did not end, because this uncommitted work is refused. Fix it, then finish. " +
  "If you cannot, tell the human why and stop: the work stays refused either way.\n";

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** `rule factory-sdk ("Use ...") at package.json:5`, one per deny rule, for a one-line message. */
function refusedBy(r: CheckResult): string {
  const rules = new Map<string, { say: string; at: string }>();
  for (const h of r.hits) if (!rules.has(h.ruleId)) rules.set(h.ruleId, { say: h.say, at: place(h) });
  for (const f of r.findings) {
    const id = f.ruleId ?? f.detector;
    if (!rules.has(id)) rules.set(id, { say: f.say ?? f.reason, at: place(f) });
  }
  const list = [...rules].map(([id, x]) => `${id} ("${oneLine(x.say)}") at ${x.at}`);
  return `the owner's rule${list.length === 1 ? "" : "s"} ${list.join("; ")}`;
}

/**
 * What a turn-end hook prints on stdout: one JSON object, or nothing. Its exit
 * code is always 0, so every outcome below goes through the JSON the
 * Claude Code and Codex `Stop` contracts read the same way:
 *
 *   clean                       nothing: the turn ends silently
 *   denied, first stop          {decision: "block", reason}: the agent keeps
 *                               working, with the rule's sentence and where
 *   denied, stop_hook_active    {systemMessage}: the turn ends, and the user is
 *                               told the work is still refused and not accepted
 *                               (blocking again could loop for ever)
 *   asked                       {systemMessage}: never blocks; the owner is told
 *                               he has been asked (the question is written and
 *                               the pane rings)
 *   cannot run                  {systemMessage}: one warning line, never blocks;
 *                               a malformed rules file says commits and
 *                               landings are refused until it is fixed
 *
 * `systemMessage` reaches the user, not the agent: neither contract has a way
 * to tell the agent something at a turn end without continuing the turn
 * (Claude Code's `additionalContext` continues it; `continue: false` would
 * also cancel every other Stop hook's continuation).
 */
export function agentHookOutcome(r: CheckResult, input: Pick<HookInput, "stopHookActive">): { stdout: string } {
  const json = (o: Record<string, string>) => ({ stdout: `${JSON.stringify(o)}\n` });
  switch (r.status) {
    case "clean":
      return { stdout: "" };
    case "denied": {
      if (input.stopHookActive) {
        return json({
          systemMessage:
            `tandem gate: the turn ended, but its uncommitted work is still refused by ${refusedBy(r)}. ` +
            `It has not been accepted.`,
        });
      }
      const text = formatCheck(r);
      return json({ decision: "block", reason: text.stdout + text.stderr + AGENT_CLOSING });
    }
    case "asked":
      return json({
        systemMessage:
          `tandem gate: you have been asked about this turn's uncommitted work: ` +
          r.questions.map((q) => `[${q.id}] ${oneLine(q.question)}`).join(" ") +
          ` Answer in tdmcli pane or with tdmcli decisions answer <id>. The agent's turn ended; it was not held.`,
      });
    case "error": {
      const why = oneLine(r.error?.message ?? "the gate cannot run");
      return json({
        systemMessage: r.error?.file
          ? `tandem gate: ${why.replace(/[.\s]*$/, ".")} This turn was not checked, and every commit and landing is refused until the file is fixed.`
          : `tandem gate: the check could not run (${why}); this turn was not checked.`,
      });
    }
  }
}

// ── --range: every commit in a range, one by one ───────────────────────────
//
// A merge hook's view: the commits a branch brings, each read on its own, so a
// commit made by hand on an epic branch is named, not lost in one diff. A
// commit that came through a landing was read by the rules then.

/** `--range` exit codes: the hook's, so the pre-merge-commit block needs no other. */
export const RANGE_EXIT = { pass: 0, stop: 2, error: 3 } as const;

/** The trailer a landing writes naming its ticket (TDM-82). Read here with git alone. */
export const TICKET_TRAILER = "Tandem-Ticket";

export type CommitCheck = {
  sha: string;
  subject: string;
  /** The `Tandem-Ticket` trailer: the commit came through a landing. */
  ticket?: string;
  /** Committer date, ISO: for a landed commit, when it landed. */
  at: string;
  /**
   * clean: read, nothing refused or asked. landed: came through a landing and
   * no rule saved since refuses it. denied: a rule refuses it. asks: something
   * in it no rule decides (the questions are on the range's result).
   */
  verdict: "clean" | "landed" | "denied" | "asks";
  /** Landed: the rules saved since its landing, read over it again. */
  reread?: string[];
  /** Denied: the deny hits and findings. Asks: the ask ones. */
  hits: Hit[];
  findings: Finding[];
};

export type RangeCheckResult = {
  status: "clean" | "denied" | "asked" | "error";
  range: string;
  repo?: string;
  commits: CommitCheck[];
  /** Denied where no commit alone was: the range as one diff is refused by these. */
  whole?: { hits: Hit[]; findings: Finding[] };
  /** Asked: the questions the range as a whole raised, parked once. */
  questions: DecisionQuestion[];
  notes: LandingNote[];
  /** Status `error` only. `file`: a malformed rules or questions file. */
  error?: { message: string; file?: string; ruleId?: string };
};

type RawCommit = { sha: string; parent?: string; at: string; subject: string; ticket?: string };

/** The commits in `a..b`, oldest first, merges left out, with their `Tandem-Ticket` trailer. */
async function commitsIn(top: string, a: string, b: string, env: Env): Promise<RawCommit[]> {
  const fmt = `%H%x1f%P%x1f%cI%x1f%s%x1f%(trailers:key=${TICKET_TRAILER},valueonly,separator=%x2C)%x1e`;
  const out = await gitOut(top, ["log", "--no-merges", "--reverse", `--format=${fmt}`, `${a}..${b}`, "--"], env);
  return out
    .split("\x1e")
    .map((r) => r.replace(/^\n+/, ""))
    .filter(Boolean)
    .map((r) => {
      const [sha, parents, at, subject, ticket] = r.split("\x1f");
      const t = (ticket ?? "").split(",")[0].trim();
      return { sha, ...(parents ? { parent: parents.split(" ")[0] } : {}), at, subject, ...(t ? { ticket: t } : {}) };
    });
}

/**
 * Was this rule saved after `landedAt`? A rule's `provenance.at` is a day
 * (`2026-12-05`) or a time. A day counts to its end, and a rule with no date,
 * or one that does not parse, counts as saved after: a landed commit is
 * skipped only for rules known to be older than its landing.
 */
export function savedAfter(rule: Rule, landedAt: string): boolean {
  const at = rule.provenance?.at;
  const landed = Date.parse(landedAt);
  if (!at || Number.isNaN(landed)) return true;
  const saved = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T23:59:59.999Z` : at);
  return Number.isNaN(saved) || saved >= landed;
}

const rangeError = (range: string, message: string, more: { file?: string; ruleId?: string } = {}): RangeCheckResult => ({
  status: "error",
  range,
  commits: [],
  questions: [],
  notes: [],
  error: { message, ...more },
});

/**
 * `check --range a..b`. Every commit in the range, merges left out, oldest first:
 *
 *   a commit with a `Tandem-Ticket` trailer   landed: the rules read it when it
 *                                             landed, so only rules saved after
 *                                             its date are read over it again
 *   any other commit                          the rules and the built-in
 *                                             detectors, over that commit alone
 *
 * A deny in any commit refuses the range; no question is asked then. With no
 * deny, a commit that asks makes the gate run once over the whole range, so
 * its questions are parked once (one commit's run must not resolve another's)
 * and a thing a later commit took out again is not asked about.
 *
 * Landed is read from the trailer alone: `check` makes no network call, so the
 * board is not asked whether the ticket is done, and nothing records a landed
 * tree to compare with. A trailer typed by hand passes as landed.
 */
export async function runRangeCheck(opts: { range: string; dir?: string }, env: Env = process.env): Promise<RangeCheckResult> {
  const range = opts.range;
  const dir = path.resolve(opts.dir ?? process.cwd());
  const top = await gitRun(dir, ["rev-parse", "--show-toplevel"], env);
  if (top.code !== 0 || !top.stdout.trim()) return rangeError(range, `${dir} is not in a git repository`);
  const root = top.stdout.trim();
  const repo = await findRepo(root);
  if (!repo) return rangeError(range, `${dir} is not in a git repository`);
  const sym = await gitRun(root, ["symbolic-ref", "-q", "--short", "HEAD"], env);
  const branch = sym.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : "HEAD";
  const [a, b] = range.split("..").map((x) => x || "HEAD");
  for (const rev of [a, b]) {
    const r = await gitRun(root, ["rev-parse", "--verify", "-q", "--end-of-options", `${rev}^{commit}`], env);
    if (r.code !== 0 || !r.stdout.trim()) return rangeError(range, `${rev} does not name a commit here`);
  }

  let rules: Rule[];
  try {
    rules = loadRules(env).rules;
  } catch (err) {
    if (!(err instanceof RulesFileError)) throw err;
    return rangeError(range, err.message, { file: err.file, ...(err.ruleId ? { ruleId: err.ruleId } : {}) });
  }

  const base = { range, repo: repo.mainRoot, questions: [] as DecisionQuestion[], notes: [] as LandingNote[] };
  const commits: CommitCheck[] = [];
  for (const c of await commitsIn(root, a, b, env)) {
    const parent = c.parent ?? EMPTY_TREE;
    const head = { sha: c.sha, subject: c.subject, at: c.at, ...(c.ticket ? { ticket: c.ticket } : {}) };
    if (c.ticket) {
      const since = rules.filter((r) => r.verdict !== "allow" && savedAfter(r, c.at));
      const hits = since.length
        ? matchRules(since, await readChange(repo.mainRoot, parent, c.sha)).filter((h) => h.verdict === "deny")
        : [];
      commits.push({
        ...head,
        verdict: hits.length ? "denied" : "landed",
        ...(since.length ? { reread: since.map((r) => r.id) } : {}),
        hits,
        findings: [],
      });
      continue;
    }
    const d = await detectDecisions({ cwd: repo.mainRoot, base: parent, head: c.sha, rules, env });
    const denyHits = d.hits.filter((h) => h.verdict === "deny");
    const denyFindings = d.findings.filter(
      (f) => f.verdict === "deny" && !denyHits.some((h) => h.ruleId === f.ruleId && h.file === f.file && h.line === f.line)
    );
    if (denyHits.length || denyFindings.length) {
      // Through the gate itself, so the refusal is recorded as the owner's rule firing. A deny asks nothing.
      const gate = await runDecisionGate({
        repo,
        base: parent,
        head: c.sha,
        branch,
        source: { from: { kind: "range", branch, range: `${parent.slice(0, 10)}..${c.sha.slice(0, 10)}` } },
        env,
      });
      if (gate.status === "error") return { ...rangeError(range, gate.error, { file: gate.file, ...(gate.ruleId ? { ruleId: gate.ruleId } : {}) }), commits };
      const [hits, findings] = gate.status === "denied" ? [gate.hits, gate.findings] : [denyHits, denyFindings];
      commits.push({ ...head, verdict: "denied", hits, findings });
      continue;
    }
    const askHits = d.hits.filter((h) => h.verdict === "ask");
    const askFindings = d.findings.filter((f) => f.verdict === "ask");
    commits.push({ ...head, verdict: askHits.length || askFindings.length ? "asks" : "clean", hits: askHits, findings: askFindings });
  }

  if (commits.some((c) => c.verdict === "denied")) return { status: "denied", ...base, commits };
  if (!commits.some((c) => c.verdict === "asks")) return { status: "clean", ...base, commits };

  // Something new in a commit made outside a landing: ask about what the range brings, once.
  const mb = await gitRun(root, ["merge-base", a, b], env);
  const from = mb.code === 0 && mb.stdout.trim() ? mb.stdout.trim() : EMPTY_TREE;
  const gate = await runDecisionGate({ repo, base: from, head: b, branch, source: { from: { kind: "range", branch, range } }, env });
  switch (gate.status) {
    case "error":
      return { ...rangeError(range, gate.error, { file: gate.file, ...(gate.ruleId ? { ruleId: gate.ruleId } : {}) }), commits };
    case "asked":
      return { status: "asked", ...base, commits, questions: gate.questions, notes: gate.notes };
    case "denied":
      // The range as one diff is refused where no commit alone was.
      return { status: "denied", ...base, commits, whole: { hits: gate.hits, findings: gate.findings }, notes: gate.notes };
    case "clean":
      // Every thing asked about was taken out again by a later commit.
      return { status: "clean", ...base, commits: commits.map((c) => (c.verdict === "asks" ? { ...c, verdict: "clean" as const } : c)), notes: gate.notes };
  }
}

/** What a commit's verdict is called on its line. */
const VERDICT_WORD: Record<CommitCheck["verdict"], string> = { clean: "clean", landed: "landed", denied: "refused", asks: "asks" };

/** One line for a commit: its short sha, its verdict, its subject, and why. */
export function commitLine(c: CommitCheck): string {
  const why: string[] = [];
  if (c.verdict === "denied") why.push(`rule ${[...new Set([...c.hits.map((h) => h.ruleId), ...c.findings.map((f) => f.ruleId ?? f.detector)])].join(", ")}`);
  if (c.verdict === "asks") why.push(`new: ${[...new Set([...c.hits.map((h) => h.found), ...c.findings.map((f) => f.name)])].join(", ")}`);
  if (c.ticket) {
    why.push(
      c.reread?.length
        ? `${c.ticket}, read at landing, then by the rules saved since: ${c.reread.join(", ")}`
        : `${c.ticket}, read at landing`
    );
  }
  return `${c.sha.slice(0, 10)}  ${VERDICT_WORD[c.verdict].padEnd(7)}  ${c.subject}${why.length ? `  (${why.join("; ")})` : ""}\n`;
}

/** The last line of a refused range. */
export const RANGE_CLOSING =
  "tandem gate: a commit in this range is refused. Rewrite that commit (git rebase -i, or squash the branch) so no commit adds " +
  "the line the rule refuses: a later commit that takes it out does not clear an earlier one. Do not edit or work around the rules, " +
  "and do not use --no-verify.\n";

/** The text of a range check: one line per commit, then each refusal, or the questions. */
export function formatRangeCheck(r: RangeCheckResult): { stdout: string; stderr: string } {
  const notes = r.notes.map((n) => `note: ${n.kind}: ${n.text} (${place(n)})\n`).join("");
  const head = r.commits.length
    ? `${r.commits.length} commit${r.commits.length === 1 ? "" : "s"} in ${r.range}:\n` + r.commits.map((c) => `  ${commitLine(c)}`).join("")
    : r.status === "error"
      ? ""
      : `No commits in ${r.range} to read (merge commits are left out).\n`;
  const one = (status: CheckResult["status"], extra: Partial<CheckResult> = {}) =>
    formatCheck({ status, hits: [], findings: [], questions: [], notes: [], ...extra });
  if (r.status === "error") {
    const err = one("error", { error: r.error });
    return { stdout: head, stderr: err.stderr + notes };
  }
  if (r.status === "denied") {
    const refused = r.commits
      .filter((c) => c.verdict === "denied")
      .map((c) => `\n${c.sha.slice(0, 10)} ${c.subject}\n${one("denied", { hits: c.hits, findings: c.findings }).stdout}`)
      .join("");
    const whole = r.whole ? `\n${r.range} as one diff\n${one("denied", r.whole).stdout}` : "";
    return { stdout: head + refused + whole + "\n" + RANGE_CLOSING, stderr: notes };
  }
  if (r.status === "asked") return { stdout: head + "\n" + one("asked", { questions: r.questions }).stdout, stderr: notes };
  return { stdout: head, stderr: notes };
}

/** The exit code of a range check: 2 stops a merge (a refusal, a question, a malformed rules file), 3 cannot run. */
export function rangeExitCode(r: RangeCheckResult): number {
  if (r.status === "clean") return RANGE_EXIT.pass;
  if (r.status === "error" && !r.error?.file) return RANGE_EXIT.error;
  return RANGE_EXIT.stop;
}

/** `tdmcli check --range <a>..<b> [--json] [-C <dir>]`. Returns the exit code. */
export async function runRangeCheckCli(
  opts: { range: string; json: boolean; dir?: string },
  env: Env,
  io: { out: (s: string) => void; err: (s: string) => void }
): Promise<number> {
  let r: RangeCheckResult;
  try {
    r = await runRangeCheck(opts, env);
  } catch (e) {
    r = rangeError(opts.range, e instanceof Error ? e.message : String(e));
  }
  if (opts.json) io.out(`${JSON.stringify(r)}\n`);
  else {
    const text = formatRangeCheck(r);
    if (text.stdout) io.out(text.stdout);
    if (text.stderr) io.err(text.stderr);
  }
  return rangeExitCode(r);
}

/** `tdmcli check ...`. Returns the exit code. */
export async function runCheckCli(
  args: string[],
  env: Env = process.env,
  io: { out: (s: string) => void; err: (s: string) => void; stdin?: () => Promise<string> } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  }
): Promise<number> {
  let opts: CheckOptions;
  try {
    opts = parseCheckArgs(args);
  } catch (e) {
    if (!(e instanceof CheckUsageError)) throw e;
    io.err(`tdmcli check: ${e.message}\n\n${checkHelp()}`);
    return CHECK_EXIT.usage;
  }
  if (opts.help) {
    io.out(checkHelp());
    return 0;
  }
  if (opts.perCommit) return runRangeCheckCli({ range: opts.range ?? "", json: opts.json, dir: opts.dir }, env, io);
  let input: HookInput = { stopHookActive: false };
  let r: CheckResult;
  try {
    if (isAgentHook(opts.hook)) {
      input = parseHookInput(await (io.stdin ?? readStdin)());
      // Where the agent is working, unless -C says otherwise.
      if (opts.dir === undefined && input.cwd) opts = { ...opts, dir: input.cwd };
    }
    r = await runCheck(opts, env);
  } catch (e) {
    // A git failure mid-gate: the gate could not run.
    r = {
      status: "error",
      hits: [],
      findings: [],
      questions: [],
      notes: [],
      error: { message: e instanceof Error ? e.message : String(e) },
    };
  }
  if (isAgentHook(opts.hook)) {
    // Exit 0 always: the JSON decides, and a failure never blocks a turn end.
    const h = agentHookOutcome(r, input);
    if (h.stdout) io.out(h.stdout);
    return 0;
  }
  if (opts.hook === "git") {
    // git sends a hook's stdout to stderr anyway: one stream keeps the order.
    const h = hookOutcome(r);
    if (h.out) io.err(h.out);
    return h.code;
  }
  if (opts.json) io.out(`${JSON.stringify(r)}\n`);
  else {
    const text = formatCheck(r);
    if (text.stdout) io.out(text.stdout);
    if (text.stderr) io.err(text.stderr);
  }
  return exitCodeOf(r);
}
