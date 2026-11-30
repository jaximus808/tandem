/**
 * `tandem-mcp init --gate`: a git pre-commit hook that runs
 * `check --staged --hook` with the program that ran init, so the decision gate
 * stands before every commit in the repo, whichever agent (or person) makes it.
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
 *                      renamed to `pre-commit.local`, and a small shell
 *                      `pre-commit` runs the block, then it
 * A second run changes nothing. `--remove` takes the block out and undoes
 * exactly what the install did: the original file comes back byte for byte,
 * with its mode.
 *
 * The block stops the commit only when the check exits 2 (`HOOK_EXIT.stop`).
 * Any other code, and a program that is gone, prints one warning line and lets
 * the commit through: a broken tool must never block every commit.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { programThere, shellLine, shellQuote } from "./pane/open.js";

export const GATE_BEGIN = "# >>> tandem gate >>>";
export const GATE_END = "# <<< tandem gate <<<";
export const LOCAL_HOOK = "pre-commit.local";

const SHEBANG = "#!/bin/sh\n";
/** A pre-commit that init --gate created from nothing: `--remove` deletes it. */
export const FRESH_HEAD = `${SHEBANG}# Written by tandem-mcp init --gate. init --gate --remove deletes it.\n`;
/** The pre-commit that runs the gate, then the hook that was there before. */
export const WRAPPER_HEAD =
  `${SHEBANG}# Written by tandem-mcp init --gate: the gate, then your hook, moved to ${LOCAL_HOOK}.\n` +
  `# init --gate --remove puts it back.\n`;
export const WRAPPER_TAIL = `exec "$(dirname -- "$0")/${LOCAL_HOOK}" "$@"\n`;

/** Our block: the program check, the check, and what its exit code means for the commit. */
export function gateBlock(self: string[]): string {
  const missing = `tandem gate: ${self.join(" ")} is not there any more, so this commit was not checked; run init --gate in this repo again.`;
  return [
    `${GATE_BEGIN} init --gate wrote this block; init --gate --remove takes it out`,
    `(`,
    `  ${programThere(self)} || { echo ${shellQuote(missing)} >&2; exit 0; }`,
    `  out=$(${shellLine(self, ["check", "--staged", "--hook"])} 2>&1)`,
    `  code=$?`,
    `  case $code in`,
    `    0) [ -z "$out" ] || printf '%s\\n' "$out" >&2 ;;`,
    `    2) printf '%s\\n' "$out" >&2; exit 1 ;;`,
    `    *) echo "tandem gate: the check failed (exit $code), so this commit was not checked." >&2 ;;`,
    `  esac`,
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

/** The new pre-commit for an install, from what is there now (null: no file). Pure. */
export function installText(existing: Buffer | null, block: string): Install {
  if (existing === null) return { kind: "fresh", text: FRESH_HEAD + block };
  const text = existing.toString("utf8");
  if (!existing.includes(0) && BLOCK.test(text)) {
    const next = text.replace(BLOCK, () => block);
    return { kind: next === text ? "unchanged" : "updated", text: next };
  }
  if (!isShellScript(existing)) return { kind: "wrapped", text: WRAPPER_HEAD + block + WRAPPER_TAIL };
  const nl = text.indexOf("\n");
  const head = nl < 0 ? `${text}\n` : text.slice(0, nl + 1);
  return { kind: "chained", text: head + block + (nl < 0 ? "" : text.slice(nl + 1)) };
}

export type Removal = { kind: "none" } | { kind: "delete" } | { kind: "restore" } | { kind: "chained"; text: string };

/** What `--remove` does with the pre-commit that is there. Pure. */
export function removalOf(existing: Buffer): Removal {
  const text = existing.toString("utf8");
  if (existing.includes(0) || !BLOCK.test(text)) return { kind: "none" };
  const rest = text.replace(BLOCK, "");
  if (rest === FRESH_HEAD) return { kind: "delete" };
  if (rest === WRAPPER_HEAD + WRAPPER_TAIL) return { kind: "restore" };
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

/** `tandem-mcp init --gate [--remove]`. Touches nothing but the pre-commit hook (and `pre-commit.local`). */
export function runGate(opts: GateOptions): number {
  const place = hooksPlace(opts.dir, opts.self);
  const file = path.join(place.dir, "pre-commit");
  const local = path.join(place.dir, LOCAL_HOOK);
  const shown = (p: string) => (under(p, place.top) ? path.relative(place.top, p) : p);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`${shown(file)} is a symlink, so init --gate does not edit it: put the gate in the file it points at yourself, or replace the link.`);
  }
  const existing = stat ? fs.readFileSync(file) : null;

  if (opts.remove) {
    const r = existing ? removalOf(existing) : ({ kind: "none" } as const);
    if (r.kind === "none") {
      opts.out(existing ? `  ${shown(file)} has no decision gate in it. Nothing changed.` : `  There is no pre-commit hook at ${shown(file)}. Nothing changed.`);
    } else if (r.kind === "delete") {
      fs.rmSync(file);
      opts.out(`  Removed ${shown(file)}: the decision gate no longer runs before commits in this repo.`);
    } else if (r.kind === "restore") {
      if (!fs.existsSync(local)) throw new Error(`${shown(local)} is gone, so the hook it held cannot be put back. Nothing changed.`);
      fs.renameSync(local, file);
      opts.out(`  Removed the decision gate and moved ${LOCAL_HOOK} back to ${shown(file)}.`);
    } else {
      writeKeepingMode(file, r.text, stat!.mode & 0o7777);
      opts.out(`  Took the decision gate out of ${shown(file)}; the rest of the hook is as it was.`);
    }
    return 0;
  }

  if (stat && (stat.mode & 0o111) === 0) {
    throw new Error(`${shown(file)} is not executable, so git does not run it: make it executable or move it aside, then run init --gate again.`);
  }
  const plan = installText(existing, gateBlock(opts.self));
  if (place.inTree) {
    opts.out(`  core.hooksPath is ${place.inTree}, a folder in this repo, so the hook is written there; a tool that manages that folder may rewrite it.`);
  }
  const where = shown(file);
  switch (plan.kind) {
    case "unchanged":
      opts.out(`  ${where} already runs the decision gate before every commit in this repo. Nothing changed.`);
      break;
    case "fresh":
      fs.mkdirSync(place.dir, { recursive: true });
      writeKeepingMode(file, plan.text, 0o755);
      opts.out(`  Wrote ${where}: the decision gate (check --staged) runs before every commit in this repo.`);
      break;
    case "chained":
      writeKeepingMode(file, plan.text, stat!.mode & 0o7777);
      opts.out(`  Added the decision gate (check --staged) to ${where}: it runs before every commit in this repo, then the hook that was there.`);
      break;
    case "updated":
      writeKeepingMode(file, plan.text, stat!.mode & 0o7777);
      opts.out(`  Updated the decision gate in ${where} to run ${opts.self.join(" ")}, before every commit in this repo.`);
      break;
    case "wrapped":
      if (fs.existsSync(local)) throw new Error(`${shown(local)} already exists, so ${where} cannot be moved there: move it aside and run init --gate again.`);
      fs.renameSync(file, local);
      writeKeepingMode(file, plan.text, 0o755);
      opts.out(`  Moved ${where} (not a shell script) to ${LOCAL_HOOK}; the new pre-commit runs the decision gate (check --staged), then it, before every commit in this repo.`);
      break;
  }
  opts.out("  Remove it with init --gate --remove. git commit --no-verify skips it for one commit.");
  return 0;
}
