/**
 * Which repos of a workspace a ticket touches.
 *
 * One line in the body, like `Check:` and `After:`:
 *
 *   Repo: VRTeleop, LARP
 *
 * Names match the workspace's repos ignoring case. Without that line the repos
 * are inferred from paths: a path whose FIRST segment is a repo's folder name
 * (`LARP/larp/policy.py`, `VRTeleop/`) names that repo, and so does a path
 * starting with a repo's absolute root. The word "LARP" in prose is not a
 * path; neither is `foo/LARP/x` or a URL.
 *
 * In a workspace that is one repo, the ticket's repo is that repo, always: a
 * `Repo:` line there is ignored. A workspace with no repos gives none and no
 * problem.
 *
 * A check can be written per repo, `Check LARP: \`pytest -q\``, falling back
 * to the plain `Check:` line for every other repo.
 *
 * `ticketRepos` is pure: no IO. The claim, the landing, the proposal warnings
 * and the pane all call it. `folderRepos` reads the workspace (workspace.ts).
 */
import { launchDir, workspaceRepos, type WorkspaceRepo } from "./workspace.js";

type Env = Record<string, string | undefined>;

/** What `ticketRepos` needs of a repo: its folder name, and its roots when known. */
export type NamedRepo = { name: string; root?: string; mainRoot?: string };

export type TicketRepo<R extends NamedRepo = NamedRepo> = {
  repo: R;
  name: string;
  /** `stated`: a `Repo:` line. `inferred`: a path in the body. `only`: the workspace's one repo. */
  how: "stated" | "inferred" | "only";
  /** The body line that determined it, trimmed (stated and inferred only). */
  line?: string;
  /** 1-based line number of `line`. */
  lineNo?: number;
  /** The path that named it (inferred only). */
  path?: string;
  /** The check for this repo: its own `Check <name>:` line, else the plain `Check:` line. */
  check?: string;
  /** Where `check` came from. */
  checkFrom?: "repo" | "ticket";
};

export type TicketRepos<R extends NamedRepo = NamedRepo> = {
  /** The repos found, in the order the body names them. Not used for work while `problems` is non-empty. */
  repos: TicketRepo<R>[];
  /** Why the ticket's repos cannot be trusted, one sentence each. Empty when they can. */
  problems: string[];
};

const MAX_LINE = 200;

const PLAIN_CHECK = /^\s*check:\s*`([^`\n]+)`/im;
const REPO_CHECK = /^[\s>*_-]*check\s+([^\s:`*_]+)[*_]*\s*:[\s*_]*`([^`\n]+)`/gim;
const REPO_LINE = /^[\s>*_-]*repos?[*_]*\s*:\s*(.*)$/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const short = (s: string) => {
  const t = s.trim();
  return t.length > MAX_LINE ? `${t.slice(0, MAX_LINE - 3)}...` : t;
};

/** The workspace's repos, however the caller holds them. */
const reposOf = <R extends NamedRepo>(w: readonly R[] | { repos: readonly R[] }): readonly R[] =>
  Array.isArray(w) ? (w as readonly R[]) : (w as { repos: readonly R[] }).repos;

/** A name as written, matched to a repo: exact first, then ignoring case. */
function byName<R extends NamedRepo>(repos: readonly R[], want: string): R | undefined {
  return repos.find((r) => r.name === want) ?? repos.find((r) => r.name.toLowerCase() === want.toLowerCase());
}

/** The names a `Repo:` line gives: split on commas, semicolons, "and" and spaces; parentheses dropped. */
function namesIn(value: string): string[] {
  const out: string[] = [];
  const cleaned = value.replace(/\([^)]*\)/g, " ").replace(/[`*_"']/g, " ");
  for (const raw of cleaned.split(/\s*(?:,|;|\band\b|\s)\s*/i)) {
    let item = raw.trim().replace(/[.:]+$/, "").replace(/\/+$/, "");
    if (!item) continue;
    // A path names the folder it ends in: `~/northstar/LARP` is LARP.
    if (item.includes("/")) item = item.slice(item.lastIndexOf("/") + 1);
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

/** The `Repo:` lines of a body, with their names. */
export function repoLines(body: unknown): Array<{ line: string; lineNo: number; names: string[] }> {
  if (typeof body !== "string") return [];
  const out: Array<{ line: string; lineNo: number; names: string[] }> = [];
  body.split("\n").forEach((text, i) => {
    const m = REPO_LINE.exec(text);
    if (m) out.push({ line: short(text), lineNo: i + 1, names: namesIn(m[1]) });
  });
  return out;
}

/** The ticket's check for one repo: its `Check <repo>:` line (name ignoring case), else the plain `Check:` line. */
export function ticketCheck(body: unknown, repoName: string): { command: string; from: "repo" | "ticket" } | undefined {
  if (typeof body !== "string") return undefined;
  for (const m of body.matchAll(REPO_CHECK)) {
    if (m[1].toLowerCase() === repoName.toLowerCase()) return { command: m[2].trim(), from: "repo" };
  }
  const plain = PLAIN_CHECK.exec(body);
  return plain ? { command: plain[1].trim(), from: "ticket" } : undefined;
}

/** The first path in `line` that names `repo`, if any. */
function pathFor(line: string, repo: NamedRepo): string | undefined {
  // A token starting with the folder name and a slash, not preceded by a path
  // or word character: `LARP/x`, `(LARP/x)`, `\`VRTeleop/\``, not `a/LARP/x`.
  const rel = new RegExp(`(?<![\\w./~@:-])${escape(repo.name)}/[^\\s\`'"),;]*`, "i").exec(line);
  if (rel) return rel[0].replace(/[.:]+$/, "");
  for (const root of [repo.root, repo.mainRoot]) {
    if (!root) continue;
    const abs = new RegExp(`${escape(root)}(?=$|[/\\s\`'"),;])[^\\s\`'"),;]*`).exec(line);
    if (abs) return abs[0].replace(/[.:]+$/, "");
  }
  return undefined;
}

/**
 * The repos a ticket touches in this workspace, how each was determined, and
 * the problems. The workspace is its repos (`workspaceRepos`) or anything with
 * `repos`. Each repo carries its check.
 */
export function ticketRepos<R extends NamedRepo>(body: unknown, workspace: readonly R[] | { repos: readonly R[] }): TicketRepos<R> {
  const repos = reposOf(workspace);
  const text = typeof body === "string" ? body : "";
  const withCheck = (t: Omit<TicketRepo<R>, "check" | "checkFrom">): TicketRepo<R> => {
    const c = ticketCheck(text, t.name);
    return c ? { ...t, check: c.command, checkFrom: c.from } : t;
  };
  if (repos.length === 0) return { repos: [], problems: [] };
  if (repos.length === 1) return { repos: [withCheck({ repo: repos[0], name: repos[0].name, how: "only" })], problems: [] };

  const names = repos.map((r) => r.name).join(", ");
  const found: TicketRepo<R>[] = [];
  const problems: string[] = [];
  const stated = repoLines(text).filter((l) => l.names.length);

  if (stated.length) {
    for (const l of stated) {
      for (const n of l.names) {
        const repo = byName(repos, n);
        if (!repo) {
          problems.push(`\`${l.line}\` (line ${l.lineNo}) names "${n}", which is not a repo in this workspace. Its repos: ${names}.`);
          continue;
        }
        if (found.some((f) => f.repo === repo)) continue;
        found.push(withCheck({ repo, name: repo.name, how: "stated", line: l.line, lineNo: l.lineNo }));
      }
    }
    return { repos: found, problems };
  }

  const hits: Array<{ repo: R; lineNo: number; at: number; line: string; path: string }> = [];
  text.split("\n").forEach((line, i) => {
    for (const repo of repos) {
      if (hits.some((h) => h.repo === repo)) continue;
      const p = pathFor(line, repo);
      if (p) hits.push({ repo, lineNo: i + 1, at: line.indexOf(p), line: short(line), path: p });
    }
  });
  hits.sort((a, b) => a.lineNo - b.lineNo || a.at - b.at);
  for (const h of hits) found.push(withCheck({ repo: h.repo, name: h.repo.name, how: "inferred", line: h.line, lineNo: h.lineNo, path: h.path }));
  if (!found.length) {
    problems.push(
      `The ticket does not say which repo it touches: it has no \`Repo:\` line and no path starting with a repo's folder name. This workspace's repos: ${names}.`
    );
  }
  return { repos: found, problems };
}

/**
 * The launch folder's repos when it is a plain folder holding two or more, else
 * undefined. A session started inside a repo gets undefined: its ticket's repo
 * is that repo. File system only for a plain folder (workspace.ts, cached).
 */
export function folderRepos(env: Env = process.env): WorkspaceRepo[] | undefined {
  const repos = workspaceRepos(launchDir(env), env);
  return repos.length >= 2 ? repos : undefined;
}

export type RepoWarning = { index: number; title: string; taskId?: string; ticketId?: string; problems: string[] };

/** The proposed tickets whose repos cannot be determined in this workspace, by position. Never refuses anything. */
export function proposalRepoWarnings(tickets: Array<{ title?: unknown; body?: unknown }>, repos: readonly NamedRepo[]): RepoWarning[] {
  const out: RepoWarning[] = [];
  tickets.forEach((t, index) => {
    const { problems } = ticketRepos(t.body, repos);
    if (problems.length) out.push({ index, title: typeof t.title === "string" ? t.title.trim() : "", problems });
  });
  return out;
}

/** The handoff step for a ticket whose repos cannot be determined here, or undefined. */
export function repoHandoffStep(body: unknown, repos: readonly NamedRepo[]): string | undefined {
  const { problems } = ticketRepos(body, repos);
  if (!problems.length) return undefined;
  return (
    `This ticket does not say which repo of the workspace it touches (${problems.join(" ")}) ` +
    "So no worktree is made for it and completing lands nothing. You cannot edit an approved ticket: " +
    "tell the human or the planner it needs a `Repo:` line, and work in the repo folders as usual."
  );
}
