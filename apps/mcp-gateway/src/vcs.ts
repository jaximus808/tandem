/**
 * Ticket worktrees and landing. OFF unless TANDEM_VCS=1.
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
 * See docs/VCS.md for how to try it and docs/PSTACK.md for why it has this shape.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { Gateway } from "./gateway.js";

type Env = Record<string, string | undefined>;

export function vcsEnabled(env: Env = process.env): boolean {
  return ["1", "true", "on", "yes"].includes((env.TANDEM_VCS ?? "").trim().toLowerCase());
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

/** Run git and return trimmed stdout, or throw with git's own message. */
async function gitOut(cwd: string, args: string[], input?: string): Promise<string> {
  const r = await git(cwd, args, input);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout.trim();
}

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

type Repo = { cwd: string; mainRoot: string };

async function findRepo(cwd: string): Promise<Repo | null> {
  const listed = await git(cwd, ["worktree", "list", "--porcelain"]);
  if (listed.code !== 0) return null;
  const first = listed.stdout.split("\n").find((l) => l.startsWith("worktree "));
  if (!first) return null;
  return { cwd, mainRoot: first.slice("worktree ".length).trim() };
}

function worktreeRoot(repo: Repo, env: Env): string {
  const override = env.TANDEM_VCS_WORKTREES?.trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(repo.mainRoot), `${path.basename(repo.mainRoot)}-tandem`);
}

const branchExists = async (cwd: string, branch: string) =>
  (await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;

/**
 * The integration branch for an epic, created at the current HEAD on first use.
 * The epic → branch mapping is kept in the repo's own git config so it survives
 * an epic being retitled and is shared by every gateway process in this repo.
 */
async function integrationBranch(
  repo: Repo,
  epic: { id?: string; title?: string }
): Promise<string> {
  const key = epic.id ? slugify(epic.id) : "loose";
  const configKey = `tandem.${key}.branch`;
  const known = await git(repo.cwd, ["config", "--local", "--get", configKey]);
  if (known.code === 0 && known.stdout.trim()) {
    const branch = known.stdout.trim();
    if (!(await branchExists(repo.cwd, branch))) {
      await gitOut(repo.cwd, ["branch", branch, "HEAD"]);
    }
    return branch;
  }
  const base = epic.id ? slugify(epic.title ?? "") || `epic-${key.slice(0, 8)}` : "loose";
  let branch = `tandem/${base}`;
  if (await branchExists(repo.cwd, branch)) {
    // Taken by another epic with the same title (or a leftover): keep both.
    if (epic.id) branch = `tandem/${base}-${key.slice(0, 4)}`;
  }
  if (!(await branchExists(repo.cwd, branch))) {
    // Two first claims can race here; the loser's "already exists" is fine.
    await git(repo.cwd, ["branch", branch, "HEAD"]);
  }
  await git(repo.cwd, ["config", "--local", configKey, branch]);
  return branch;
}

// ── workspace on claim ──────────────────────────────────────────────────────

export type Workspace = {
  path: string;
  branch: string;
  integrationBranch: string;
  reused: boolean;
};

export async function prepareWorkspace(input: {
  cwd: string;
  taskId: string;
  ticketId?: string;
  epicId?: string;
  epicTitle?: string;
  env?: Env;
}): Promise<Workspace | null> {
  const repo = await findRepo(input.cwd);
  if (!repo) return null;
  const env = input.env ?? process.env;
  const key = ticketKey(input);
  const branch = `${WIP_PREFIX}${key}`;
  const wtPath = path.join(worktreeRoot(repo, env), key.toUpperCase());
  const integration = await integrationBranch(repo, { id: input.epicId, title: input.epicTitle });

  await git(repo.cwd, ["config", "--local", `tandem.${key}.integration`, integration]);
  if (fs.existsSync(path.join(wtPath, ".git"))) {
    return { path: wtPath, branch, integrationBranch: integration, reused: true };
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  await git(repo.cwd, ["worktree", "prune"]);
  // A leftover branch (an expired claim's partial work) is picked up as-is.
  const args = (await branchExists(repo.cwd, branch))
    ? ["worktree", "add", wtPath, branch]
    : ["worktree", "add", "-b", branch, wtPath, integration];
  await gitOut(repo.cwd, args);
  return { path: wtPath, branch, integrationBranch: integration, reused: false };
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

export type CheckRun = { command: string; exitCode: number; output: string };

export type Landing =
  | {
      status: "landed";
      sha: string;
      branch: string;
      previousTip: string;
      patchId: string;
      stat: DiffStat;
      check?: CheckRun;
    }
  | { status: "no_changes"; branch: string; path: string }
  | { status: "no_workspace" }
  | { status: "conflict"; branch: string; path: string; files: string[] }
  | { status: "check_failed"; branch: string; path: string; check: CheckRun }
  | { status: "blocked"; branch: string; reason: string };

const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[a-z0-9]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$/i;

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

/** The subject is the ticket title on one line; the body is the agent's result. */
export function commitMessage(title: string, result?: string): string {
  let subject = title.replace(/\s+/g, " ").trim() || "Tandem ticket";
  if (subject.length > 72) {
    const cut = subject.slice(0, 72);
    subject = cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 72);
  }
  const body = (result ?? "").trim();
  return body ? `${subject}\n\n${body}\n` : `${subject}\n`;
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

const tail = (s: string, n = 3000) => (s.length > n ? `…${s.slice(-n)}` : s);

export async function landTicket(input: {
  cwd: string;
  taskId: string;
  ticketId?: string;
  title: string;
  result?: string;
  checkCommand?: string;
  checkTimeoutMs?: number;
  env?: Env;
}): Promise<Landing> {
  const repo = await findRepo(input.cwd);
  if (!repo) return { status: "no_workspace" };
  const env = input.env ?? process.env;
  const key = ticketKey(input);
  const branch = `${WIP_PREFIX}${key}`;
  const wt = path.join(worktreeRoot(repo, env), key.toUpperCase());
  if (!fs.existsSync(path.join(wt, ".git"))) return { status: "no_workspace" };

  const mapped = await git(repo.cwd, ["config", "--local", "--get", `tandem.${key}.integration`]);
  const integration = mapped.stdout.trim();
  if (mapped.code !== 0 || !integration) return { status: "no_workspace" };

  // Everything in the worktree belongs to this ticket, so sweep it all in.
  if ((await gitOut(wt, ["status", "--porcelain"])) !== "") {
    await gitOut(wt, ["add", "-A"]);
    await gitOut(wt, ["commit", "--no-verify", "-q", "-m", "wip"]);
  }

  const command = input.checkCommand?.trim();
  for (let attempt = 0; attempt < 5; attempt++) {
    const head = await gitOut(wt, ["rev-parse", "HEAD"]);
    const tip = await gitOut(repo.cwd, ["rev-parse", `refs/heads/${integration}`]);

    // Merge in the object database only: the worktree is not touched until the
    // result is known to be clean.
    const merged = await git(repo.cwd, ["merge-tree", "--write-tree", "--name-only", tip, head]);
    const lines = merged.stdout.split("\n");
    if (merged.code === 1) {
      const end = lines.indexOf("", 1);
      const files = [...new Set(lines.slice(1, end === -1 ? undefined : end).filter(Boolean))];
      return { status: "conflict", branch: integration, path: wt, files };
    }
    if (merged.code !== 0) {
      throw new Error(`git merge-tree failed: ${(merged.stderr || merged.stdout).trim()}`);
    }
    const tree = lines[0].trim();
    if (tree === (await gitOut(repo.cwd, ["rev-parse", `${tip}^{tree}`]))) {
      return { status: "no_changes", branch: integration, path: wt };
    }

    const sha = await gitOut(
      repo.cwd,
      ["commit-tree", tree, "-p", tip, "-F", "-"],
      commitMessage(input.title, input.result)
    );
    // The worktree now holds exactly the tree that would land.
    await gitOut(wt, ["reset", "--hard", "-q", sha]);

    let check: CheckRun | undefined;
    if (command) {
      const ran = await run(command, [], {
        cwd: wt,
        shell: true,
        timeoutMs: input.checkTimeoutMs ?? 300_000,
      });
      check = { command, exitCode: ran.code, output: tail(`${ran.stdout}${ran.stderr}`.trim()) };
      if (ran.code !== 0) return { status: "check_failed", branch: integration, path: wt, check };
    }

    const heldBy = await checkedOutAt(repo.cwd, integration);
    if (heldBy) {
      // Someone has the integration branch open. Fast-forward THEIR checkout so
      // its files follow the branch; refuse rather than desync it.
      if ((await gitOut(heldBy, ["rev-parse", "HEAD"])) !== tip) continue;
      const ff = await git(heldBy, ["merge", "--ff-only", "-q", sha]);
      if (ff.code !== 0) {
        return {
          status: "blocked",
          branch: integration,
          reason: `${integration} is checked out at ${heldBy} and could not fast-forward: ${ff.stderr.trim()}`,
        };
      }
    } else {
      const cas = await git(repo.cwd, ["update-ref", `refs/heads/${integration}`, sha, tip]);
      if (cas.code !== 0) continue; // the tip moved under us: recompute on the new one
    }

    const patch = await gitOut(repo.cwd, ["diff-tree", "-p", tip, sha]);
    const patchId = (await gitOut(repo.cwd, ["patch-id", "--stable"], patch)).split(" ")[0] ?? "";
    return {
      status: "landed",
      sha,
      branch: integration,
      previousTip: tip,
      patchId,
      stat: await diffStat(repo.cwd, tip, sha),
      ...(check ? { check } : {}),
    };
  }
  return {
    status: "blocked",
    branch: integration,
    reason: `${integration} kept moving while this ticket was landing; call task_complete again.`,
  };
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
  await git(repo.cwd, [
    "worktree",
    "remove",
    "--force",
    path.join(worktreeRoot(repo, env), key.toUpperCase()),
  ]);
  await git(repo.cwd, ["branch", "-D", `${WIP_PREFIX}${key}`]);
  await git(repo.cwd, ["config", "--local", "--unset", `tandem.${key}.integration`]);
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

const repoDir = (env: Env = process.env) => env.TANDEM_VCS_REPO?.trim() || process.cwd();

const readTask = (gateway: Gateway, id: string) =>
  gateway.get<TaskRead>(`/api/canvas/actions/${encodeURIComponent(id)}`);

export const VCS_HANDOFF_STEP =
  "Your task_claim answer carries a `workspace`: a git worktree made for this ticket alone. Do " +
  "ALL of your work there, using that path, and commit as often as you like. Do not push, open a " +
  "PR, or touch other checkouts. The ticket's own check is the whole bar: add no tests, gates or " +
  "review rounds beyond what the ticket asks for.";

export const VCS_COMPLETE_STEP =
  "task_complete with a result summary (what changed and why). Tandem squashes your worktree " +
  "into ONE commit and lands it on the epic's branch; your result becomes the commit body. If it " +
  "answers `completed: false` with a `landing`, do what `_landing` says and call it again.";

/** After a won claim: open the ticket's worktree. Never fails the claim. */
export async function vcsAfterClaim(
  gateway: Gateway,
  id: string
): Promise<Record<string, unknown>> {
  try {
    const got = await readTask(gateway, id);
    const ws = await prepareWorkspace({
      cwd: repoDir(),
      taskId: got.action?.id ?? id,
      ticketId: got.action?.ticketId,
      epicId: got.epic?.id ?? got.action?.payload?.epicId,
      epicTitle: got.epic?.title,
    });
    if (!ws) return {};
    return {
      workspace: ws,
      _workspace:
        `Work ONLY in ${ws.path} (branch ${ws.branch}). It is a git worktree made for this ticket` +
        `${ws.reused ? ", and it already holds earlier work on it" : ""}. Commit there freely; do ` +
        `not push or open a PR. task_complete squashes it into one commit on ${ws.integrationBranch}.`,
    };
  } catch (err) {
    return {
      workspace: { error: err instanceof Error ? err.message : String(err) },
      _workspace:
        "No worktree could be made for this ticket, so work in the current checkout as usual.",
    };
  }
}

function describe(l: Extract<Landing, { status: "landed" }>): string {
  const s = l.stat;
  const tests = s.testFiles
    ? `; tests +${s.testLinesAdded} lines in ${s.testFiles} file(s), ${s.newTestFiles} new`
    : "";
  const check = l.check ? `; check \`${l.check.command}\` passed` : "";
  return `Landed ${l.sha.slice(0, 10)} on ${l.branch} (${s.files} file(s), +${s.added} -${s.deleted}${tests}${check}).`;
}

function refusal(l: Landing): string | undefined {
  switch (l.status) {
    case "conflict":
      return (
        `Your work conflicts with what already landed on ${l.branch} in: ${l.files.join(", ")}. ` +
        `In ${l.path} run \`git merge ${l.branch}\`, resolve the conflicts, commit, then call ` +
        `task_complete again.`
      );
    case "check_failed":
      return (
        `The check \`${l.check.command}\` failed (exit ${l.check.exitCode}) on the tree that would ` +
        `land. ${l.path} now holds that tree. Fix it there, commit, then call task_complete again.`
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
      checkCommand: checkFromBody(a.payload?.body) ?? process.env.TANDEM_VCS_CHECK,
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

  if (landing.status === "no_workspace") return complete(args);
  if (landing.status !== "landed" && landing.status !== "no_changes") {
    return { completed: false, landing, _landing: refusal(landing) };
  }

  const note =
    landing.status === "landed"
      ? describe(landing)
      : `No code change landed: the ticket's worktree (${landing.path}) matches ${landing.branch}.`;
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
  if (process.env.TANDEM_VCS_KEEP !== "1") await removeWorkspace(repoDir(), ticket);
  return { ...done, landing, _landing: note };
}
