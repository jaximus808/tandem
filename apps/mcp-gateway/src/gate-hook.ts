/**
 * `tdmcli init --gate`: a git pre-commit hook that runs
 * `check --staged --hook` with the program that ran init, so the decision gate
 * stands before every commit in the repo, whichever agent (or person) makes it,
 * and a pre-merge-commit hook that runs `check --range HEAD..<head>` over every
 * commit a merge brings. Both hooks are written, kept and removed the same way.
 *
 * Where: `git rev-parse --git-path hooks`, which honours `core.hooksPath` and
 * linked worktrees. A `core.hooksPath` inside the repo (`.githooks`, `.husky`)
 * is written to and said so; one outside the repo is refused. Git config is
 * only ever read.
 *
 * What: our lines are one block between a begin and an end marker line.
 *   no hook yet        a new `#!/bin/sh` file: a head line and the block
 *   a shell hook       the block goes in after its first line, the rest kept
 *                      byte for byte, so the gate runs first (a hook that ends
 *                      in `exit 0` cannot skip it) and the hook after it still
 *                      runs and still decides
 *   any other hook     (a binary, or another interpreter) left untouched:
 *                      renamed to `pre-commit.local` (`pre-merge-commit.local`),
 *                      and a small shell hook runs the block, then it
 * A second run changes nothing. `--remove` takes the block out and undoes
 * exactly what the install did: the original file comes back byte for byte,
 * with its mode.
 *
 * The block stops the commit (or merge) only when the check exits 2
 * (`HOOK_EXIT.stop`). Any other code, and a program that is gone, prints one
 * warning line and lets it through: a broken tool must never block every commit.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { programThere, shellLine, shellQuote } from "./pane/open.js";

export const GATE_BEGIN = "# >>> tandem gate >>>";
export const GATE_END = "# <<< tandem gate <<<";

/** One git hook init --gate writes: its file name, the file an existing non-shell hook moves to, and what one run of it checks. */
export type GateHook = { name: "pre-commit" | "pre-merge-commit"; local: string; act: "commit" | "merge" };
export const PRE_COMMIT: GateHook = { name: "pre-commit", local: "pre-commit.local", act: "commit" };
/**
 * Runs when `git merge` is about to make a merge commit (not on a fast-forward,
 * and not when the merge stops on a conflict: the commit that ends it runs
 * pre-commit). git names each merged head in a `GITHEAD_<sha>` variable;
 * `MERGE_HEAD` is not written yet at that point.
 */
export const PRE_MERGE_COMMIT: GateHook = { name: "pre-merge-commit", local: "pre-merge-commit.local", act: "merge" };
/** Every hook init --gate writes, in the order it writes them. */
export const GATE_HOOKS: readonly GateHook[] = [PRE_COMMIT, PRE_MERGE_COMMIT];
export const LOCAL_HOOK = PRE_COMMIT.local;

const SHEBANG = "#!/bin/sh\n";
/** A hook that init --gate created from nothing: `--remove` deletes it. */
export const FRESH_HEAD = `${SHEBANG}# Written by tdmcli init --gate. init --gate --remove deletes it.\n`;
/** The hook that runs the gate, then the hook that was there before, moved to `hook.local`. */
export const wrapperHead = (hook: GateHook = PRE_COMMIT) =>
  `${SHEBANG}# Written by tdmcli init --gate: the gate, then your hook, moved to ${hook.local}.\n` +
  `# init --gate --remove puts it back.\n`;
export const wrapperTail = (hook: GateHook = PRE_COMMIT) => `exec "$(dirname -- "$0")/${hook.local}" "$@"\n`;
export const WRAPPER_HEAD = wrapperHead(PRE_COMMIT);
export const WRAPPER_TAIL = wrapperTail(PRE_COMMIT);

/** What the block does with the check's exit code: 2 stops the commit or merge, anything else lets it through. */
function verdictCase(act: GateHook["act"], indent: string): string[] {
  return [
    `${indent}code=$?`,
    `${indent}case $code in`,
    `${indent}  0) [ -z "$out" ] || printf '%s\\n' "$out" >&2 ;;`,
    `${indent}  2) printf '%s\\n' "$out" >&2; exit 1 ;;`,
    `${indent}  *) echo "tandem gate: the check failed (exit $code), so this ${act} was not checked." >&2 ;;`,
    `${indent}esac`,
  ];
}

/**
 * Our block: the program check, the check, and what its exit code means.
 * pre-commit checks what is staged; pre-merge-commit checks, one by one, the
 * commits each merged head brings (`check --range HEAD..<head>`).
 */
export function gateBlock(self: string[], hook: GateHook = PRE_COMMIT): string {
  const missing = `tandem gate: ${self.join(" ")} is not there any more, so this ${hook.act} was not checked; run init --gate in this repo again.`;
  const check =
    hook.act === "commit"
      ? [`  out=$(${shellLine(self, ["check", "--staged", "--hook"])} 2>&1)`, ...verdictCase("commit", "  ")]
      : [
          `  heads=$(env | sed -n 's/^GITHEAD_\\([0-9a-fA-F]\\{40,64\\}\\)=.*/\\1/p')`,
          `  [ -n "$heads" ] || { echo 'tandem gate: git named no merged commit, so this merge was not checked.' >&2; exit 0; }`,
          `  for head in $heads; do`,
          `    out=$(${shellLine(self, ["check", "--range"])} "HEAD..$head" 2>&1)`,
          ...verdictCase("merge", "    "),
          `  done`,
        ];
  return [
    `${GATE_BEGIN} init --gate wrote this block; init --gate --remove takes it out`,
    `(`,
    `  ${programThere(self)} || { echo ${shellQuote(missing)} >&2; exit 0; }`,
    ...check,
    `) || exit 1`,
    GATE_END,
    "",
  ].join("\n");
}

const BLOCK = new RegExp(`^${reEscape(GATE_BEGIN)}.*\\n[\\s\\S]*?^${reEscape(GATE_END)}.*(?:\\n|$)`, "m");
function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A script the block can go into: a shebang naming a POSIX-style shell. */
export function isShellScript(raw: Buffer): boolean {
  if (raw.includes(0)) return false;
  const first = raw.toString("utf8").split("\n", 1)[0];
  return /^#!\s*(\S*\/)?(env\s+(-\S+\s+)*)?(sh|bash|dash|zsh|ksh|ash)(\s|$)/.test(first);
}

export type Install =
  | { kind: "fresh" | "chained" | "updated" | "unchanged"; text: string }
  | { kind: "wrapped"; text: string };

/** The new hook for an install, from what is there now (null: no file). Pure. */
export function installText(existing: Buffer | null, block: string, hook: GateHook = PRE_COMMIT): Install {
  if (existing === null) return { kind: "fresh", text: FRESH_HEAD + block };
  const text = existing.toString("utf8");
  if (!existing.includes(0) && BLOCK.test(text)) {
    const next = text.replace(BLOCK, () => block);
    return { kind: next === text ? "unchanged" : "updated", text: next };
  }
  if (!isShellScript(existing)) return { kind: "wrapped", text: wrapperHead(hook) + block + wrapperTail(hook) };
  const nl = text.indexOf("\n");
  const head = nl < 0 ? `${text}\n` : text.slice(0, nl + 1);
  return { kind: "chained", text: head + block + (nl < 0 ? "" : text.slice(nl + 1)) };
}

export type Removal = { kind: "none" } | { kind: "delete" } | { kind: "restore" } | { kind: "chained"; text: string };

/** What `--remove` does with the hook that is there. Pure. */
export function removalOf(existing: Buffer, hook: GateHook = PRE_COMMIT): Removal {
  const text = existing.toString("utf8");
  if (existing.includes(0) || !BLOCK.test(text)) return { kind: "none" };
  const rest = text.replace(BLOCK, "");
  if (rest === FRESH_HEAD) return { kind: "delete" };
  if (rest === wrapperHead(hook) + wrapperTail(hook)) return { kind: "restore" };
  return { kind: "chained", text: rest };
}

// ── where the hook goes ─────────────────────────────────────────────────────

function gitLine(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
}

/** realpath of a path that may not exist yet: its nearest existing parent, resolved. */
function realish(p: string): string {
  const rest: string[] = [];
  let at = path.resolve(p);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    rest.unshift(path.basename(at));
    at = path.dirname(at);
  }
  return path.join(fs.realpathSync(at), ...rest);
}

const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

export type HooksPlace = {
  /** The working tree's root. */
  top: string;
  /** The hooks folder git runs this repo's hooks from. */
  dir: string;
  /** Set when `core.hooksPath` puts that folder in the working tree: what it says. */
  inTree?: string;
};

/** Where git runs this repo's hooks from. Throws, with one actionable line, when init --gate must not write there. */
export function hooksPlace(cwd: string, self: string[]): HooksPlace {
  const top = gitLine(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.out) throw new Error(`${cwd} is not in a git working tree, so there is no commit to put a hook before.`);
  const root = fs.realpathSync(top.out);
  const common = realish(path.resolve(root, gitLine(root, ["rev-parse", "--git-common-dir"]).out));
  const dir = realish(path.resolve(root, gitLine(root, ["rev-parse", "--git-path", "hooks"]).out));
  const configured = gitLine(root, ["config", "--get", "core.hooksPath"]);
  if (under(dir, common)) return { top: root, dir };
  if (under(dir, root)) return { top: root, dir, inTree: configured.out || path.relative(root, dir) };
  throw new Error(
    `core.hooksPath is ${configured.out || dir}, outside this repo, so init --gate does not write there: ` +
      `add ${shellLine(self, ["check", "--staged", "--hook"])} to that pre-commit hook yourself (exit 2 means stop the commit), ` +
      `and ${shellLine(self, ["check", "--range"])} HEAD..<merged head> to its pre-merge-commit hook, ` +
      `or unset core.hooksPath in this repo and run init --gate again.`
  );
}

// ── the command ─────────────────────────────────────────────────────────────

export type GateOptions = { dir: string; remove: boolean; self: string[]; out: (line: string) => void };

function writeKeepingMode(file: string, text: string, mode: number): void {
  const tmp = `${file}.tandem-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

type HookFile = { hook: GateHook; file: string; local: string; stat: fs.Stats | undefined; existing: Buffer | null };

/** The hook's file as it is now. Throws on a symlink, which init --gate never edits. */
function hookFile(dir: string, hook: GateHook, shown: (p: string) => string): HookFile {
  const file = path.join(dir, hook.name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`${shown(file)} is a symlink, so init --gate does not edit it: put the gate in the file it points at yourself, or replace the link.`);
  }
  return { hook, file, local: path.join(dir, hook.local), stat, existing: stat ? fs.readFileSync(file) : null };
}

/** What the installed hook does, in the words init prints. */
const RUNS: Record<GateHook["name"], { runs: string; when: string }> = {
  "pre-commit": { runs: "the decision gate (check --staged)", when: "before every commit in this repo" },
  "pre-merge-commit": { runs: "the decision gate (check --range)", when: "over every commit a merge brings, before the merge commit" },
};

/**
 * `tdmcli init --gate [--remove]`. Touches nothing but the pre-commit and
 * pre-merge-commit hooks (and their `.local` files). Every hook is read and
 * checked before either is written, so a refusal changes nothing.
 */
export function runGate(opts: GateOptions): number {
  const place = hooksPlace(opts.dir, opts.self);
  const shown = (p: string) => (under(p, place.top) ? path.relative(place.top, p) : p);
  const files = GATE_HOOKS.map((hook) => hookFile(place.dir, hook, shown));

  if (opts.remove) {
    const plans = files.map((f) => ({ f, r: f.existing ? removalOf(f.existing, f.hook) : ({ kind: "none" } as const) }));
    for (const { f, r } of plans) {
      if (r.kind === "restore" && !fs.existsSync(f.local)) {
        throw new Error(`${shown(f.local)} is gone, so the hook it held cannot be put back. Nothing changed.`);
      }
    }
    for (const { f, r } of plans) {
      const name = f.hook.name;
      if (r.kind === "none") {
        opts.out(f.existing ? `  ${shown(f.file)} has no decision gate in it. Nothing changed.` : `  There is no ${name} hook at ${shown(f.file)}. Nothing changed.`);
      } else if (r.kind === "delete") {
        fs.rmSync(f.file);
        opts.out(`  Removed ${shown(f.file)}: the decision gate no longer runs ${RUNS[name].when}.`);
      } else if (r.kind === "restore") {
        fs.renameSync(f.local, f.file);
        opts.out(`  Removed the decision gate and moved ${f.hook.local} back to ${shown(f.file)}.`);
      } else {
        writeKeepingMode(f.file, r.text, f.stat!.mode & 0o7777);
        opts.out(`  Took the decision gate out of ${shown(f.file)}; the rest of the hook is as it was.`);
      }
    }
    return 0;
  }

  const plans = files.map((f) => {
    if (f.stat && (f.stat.mode & 0o111) === 0) {
      throw new Error(`${shown(f.file)} is not executable, so git does not run it: make it executable or move it aside, then run init --gate again.`);
    }
    const plan = installText(f.existing, gateBlock(opts.self, f.hook), f.hook);
    if (plan.kind === "wrapped" && fs.existsSync(f.local)) {
      throw new Error(`${shown(f.local)} already exists, so ${shown(f.file)} cannot be moved there: move it aside and run init --gate again.`);
    }
    return { f, plan };
  });
  if (place.inTree) {
    opts.out(`  core.hooksPath is ${place.inTree}, a folder in this repo, so the hooks are written there; a tool that manages that folder may rewrite them.`);
  }
  for (const { f, plan } of plans) {
    const where = shown(f.file);
    const { runs, when } = RUNS[f.hook.name];
    switch (plan.kind) {
      case "unchanged":
        opts.out(`  ${where} already runs the decision gate ${when}. Nothing changed.`);
        break;
      case "fresh":
        fs.mkdirSync(place.dir, { recursive: true });
        writeKeepingMode(f.file, plan.text, 0o755);
        opts.out(`  Wrote ${where}: ${runs} runs ${when}.`);
        break;
      case "chained":
        writeKeepingMode(f.file, plan.text, f.stat!.mode & 0o7777);
        opts.out(`  Added ${runs} to ${where}: it runs ${when}, then the hook that was there.`);
        break;
      case "updated":
        writeKeepingMode(f.file, plan.text, f.stat!.mode & 0o7777);
        opts.out(`  Updated the decision gate in ${where} to run ${opts.self.join(" ")}, ${when}.`);
        break;
      case "wrapped":
        fs.renameSync(f.file, f.local);
        writeKeepingMode(f.file, plan.text, 0o755);
        opts.out(`  Moved ${where} (not a shell script) to ${f.hook.local}; the new ${f.hook.name} runs ${runs}, then it, ${when}.`);
        break;
    }
  }
  opts.out("  Remove them with init --gate --remove. git commit --no-verify (or git merge --no-verify) skips them once.");
  return 0;
}
