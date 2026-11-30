/**
 * `tandem-mcp check`: the decision gate over any diff, with no ticket.
 *
 *   tandem-mcp check [--staged]      what is staged, against HEAD (the default)
 *   tandem-mcp check --worktree      the working tree, tracked and untracked, against HEAD
 *   tandem-mcp check <base>..<head>  a range of commits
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
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Finding, Hit } from "./decisions.js";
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

export type CheckOptions = {
  kind: GateFrom["kind"];
  /** For `range`: the range as given. */
  range?: string;
  json: boolean;
  /** `--hook`: run for the pre-commit hook `init --gate` writes (see HOOK_EXIT). */
  hook: boolean;
  /** `-C <dir>`: run as if started there. */
  dir?: string;
  help: boolean;
};

export class CheckUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckUsageError";
  }
}

type Parsing = { kinds: GateFrom["kind"][]; range?: string; json: boolean; hook: boolean; dir?: string; help: boolean };

/** One entry per flag. `value` flags take the next argument. Later tickets add theirs here (e.g. `--hook`). */
export const CHECK_FLAGS: Record<string, { value?: true; help: string; apply: (p: Parsing, v: string) => void }> = {
  "--staged": { help: "Check what is staged, against HEAD. The default.", apply: (p) => void p.kinds.push("staged") },
  "--worktree": {
    help: "Check the working tree, tracked and untracked (not ignored), against HEAD.",
    apply: (p) => void p.kinds.push("worktree"),
  },
  "--json": { help: "Print the result as one JSON object. Same exit codes.", apply: (p) => void (p.json = true) },
  "--hook": {
    help: "For the pre-commit hook init --gate writes: exit 2 stops the commit, 0 lets it through.",
    apply: (p) => void (p.hook = true),
  },
  "-C": { value: true, help: "Run as if started in <dir>.", apply: (p, v) => void (p.dir = v) },
  "--help": { help: "Show this help.", apply: (p) => void (p.help = true) },
  "-h": { help: "Show this help.", apply: (p) => void (p.help = true) },
};

export function parseCheckArgs(args: string[]): CheckOptions {
  const p: Parsing = { kinds: [], json: false, hook: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const flag = CHECK_FLAGS[a];
    if (flag) {
      if (flag.value) {
        const v = args[++i];
        if (v === undefined || v === "") throw new CheckUsageError(`${a} needs a value`);
        flag.apply(p, v);
      } else flag.apply(p, "");
      continue;
    }
    if (a.startsWith("-")) throw new CheckUsageError(`unknown flag ${a}`);
    if (a.split("..").length !== 2 || a.includes("...") || a === "..") {
      throw new CheckUsageError(`"${a}" is not a range: give <base>..<head>, e.g. main..HEAD`);
    }
    if (p.range !== undefined) throw new CheckUsageError(`give one range, not "${p.range}" and "${a}"`);
    p.range = a;
    p.kinds.push("range");
  }
  if (p.help) return { kind: "staged", json: p.json, hook: false, help: true };
  const kinds = [...new Set(p.kinds)];
  if (kinds.length > 1) {
    throw new CheckUsageError(`give exactly one of --staged, --worktree or a range`);
  }
  if (p.hook && (p.json || (kinds[0] ?? "staged") !== "staged")) {
    throw new CheckUsageError(`--hook checks what is staged, as text: it goes with neither --worktree, a range nor --json`);
  }
  return {
    kind: kinds[0] ?? "staged",
    ...(p.range !== undefined ? { range: p.range } : {}),
    json: p.json,
    hook: p.hook,
    ...(p.dir !== undefined ? { dir: p.dir } : {}),
    help: false,
  };
}

export function checkHelp(): string {
  const flags = Object.entries(CHECK_FLAGS)
    .filter(([name]) => name !== "-h")
    .map(([name, f]) => `  ${`${name}${f.value ? " <dir>" : ""}`.padEnd(16)}${f.help}`);
  return (
    `Usage: tandem-mcp check [--staged | --worktree | <base>..<head>] [--json] [-C <dir>]\n` +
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
        `tandem-mcp check: ${r.error?.message ?? "the gate cannot run"}\n` +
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
        `The owner has been asked and will answer in their terminal (\`tandem-mcp pane\` or ` +
        `\`tandem-mcp decisions\`). Run the check again after that.\n`,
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

/** `tandem-mcp check ...`. Returns the exit code. */
export async function runCheckCli(
  args: string[],
  env: Env = process.env,
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  }
): Promise<number> {
  let opts: CheckOptions;
  try {
    opts = parseCheckArgs(args);
  } catch (e) {
    if (!(e instanceof CheckUsageError)) throw e;
    io.err(`tandem-mcp check: ${e.message}\n\n${checkHelp()}`);
    return CHECK_EXIT.usage;
  }
  if (opts.help) {
    io.out(checkHelp());
    return 0;
  }
  let r: CheckResult;
  try {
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
  if (opts.hook) {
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
