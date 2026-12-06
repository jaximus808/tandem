/**
 * `tdmcli trace`: who made a ticket's commit and how it got there (TDM-84).
 *
 *   tdmcli trace TDM-81            a ticket, by its ref
 *   tdmcli trace 55f8576           a commit, by its sha (or any git revision)
 *   tdmcli trace TDM-81 --code ABCD1234   that board
 *
 * One fact per line, at most 80 columns. Each fact comes from a record, never
 * from a guess; a fact with no record prints no line.
 *
 *   ticket, title, state, epic  the board's task and its epic
 *   proposed by, approved by  the task's authoredBy / proposedBy and approvedBy
 *                             (`human`, `agent:<name>`, `policy:epic`, `policy:auto`)
 *   planner, worker, model    the commit's Tandem-* trailers (vcs.ts `readTrailers`);
 *                             with no trailers, the claim holder and its roster row
 *                             (GET /api/canvas/agents)
 *   harness, launch           the trailers' Tandem-Launch and this board's launch
 *                             rows (launch/spawn.ts `readLaunches`), for the pid
 *   worktree, branch          the landing record (vcs.ts `readLandingRecord`);
 *                             without one, the ticket's worktree in this repo
 *                             while it exists (git config `tandem.<key>.*` and
 *                             `git worktree list`)
 *   claim N                   the task's `payload.claims`, one entry per claim
 *                             (TDM-88); without it, the claim record (the
 *                             current lease), its contention events, and the
 *                             progress reports of earlier holders: a report is
 *                             fenced to the holder, so its author held a claim
 *   landed                    the landing note Tandem adds to the board's result
 *   rule                      the landing record's rules read, fired or not;
 *                             without it, the rules that fired on the ticket's
 *                             landing (decision-fires.jsonl, vcs.ts `readFires`)
 *   check, check exit         the landing record's check, exit code and time,
 *                             or the last landing attempt's (a progress report)
 *                             when the check failed; without one, the ticket
 *                             body's `Check:` line, and exit 0 when the landing
 *                             note says the check passed
 *   trailers                  whether the commit carries the Tandem-* block
 *
 * Exit codes: 0 printed, 1 nothing found for the ref, 3 the board could not be
 * read, 64 usage.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { readLaunches, type Launch } from "./launch/spawn.js";
import { paneGateway } from "./pane/index.js";
import { resolvePaneCodeSync } from "./pane/state.js";
import {
  checkFromBody,
  LANDING_ATTEMPT,
  readFires,
  readLandingRecord,
  readTrailers,
  slugify,
  type LandingRecordRead,
  type Provenance,
} from "./vcs.js";

type Env = Record<string, string | undefined>;

export const TRACE_EXIT = { ok: 0, notFound: 1, error: 3, usage: 64 } as const;

/** The printout's width. Longer values wrap under the value column. */
export const TRACE_WIDTH = 80;
const LABEL_WIDTH = 14;

export function traceHelp(): string {
  return (
    `Usage: tdmcli trace <TICKET|SHA> [--code CODE]\n` +
    `\n` +
    `Prints who made a ticket's commit and how it got there, one fact per\n` +
    `line: the ticket and its epic, who proposed and approved it, the planner,\n` +
    `the worker, its stated model, the harness and launch, the worktree, each\n` +
    `claim and its generation, the landed commit and branch, the rules read\n` +
    `at landing and which fired, and the check with its exit code. Reads the\n` +
    `board for the ticket and the commit's Tandem-* trailers for the rest. A\n` +
    `fact with no record prints no line.\n` +
    `\n` +
    `  TICKET       A ticket ref: TDM-81, #81 or 81.\n` +
    `  SHA          A commit: a sha or any git revision in this repo.\n` +
    `  --code CODE  The board. Default: this folder's board.\n` +
    `  --help, -h   Show this help.\n`
  );
}

/** The one board read trace needs. A Gateway is one. */
export type TraceBoard = { get: (path: string) => Promise<unknown> };

type Audit = { actor?: string; fromState?: string; toState?: string; at?: string };
type Progress = { at?: string; agent?: string; note?: string };
type Contention = { at?: string; holder?: string; generation?: number };
type ClaimRecord = { generation?: number; holder?: string; at?: string };
type ClaimEntry = { agent?: string; generation?: number; at?: string };

/** A task as GET /api/canvas/actions/{id} answers it, as far as trace reads it. */
export type TraceTask = {
  id?: string;
  type?: string;
  ticketId?: string;
  state?: string;
  proposedBy?: string;
  authoredBy?: string;
  approvedBy?: string;
  claimedBy?: string;
  claimedByAgentId?: string;
  claimedAt?: string;
  result?: string;
  payload?: {
    title?: string;
    body?: string;
    epicId?: string;
    claim?: ClaimRecord;
    /** Every claim on record, oldest first (TDM-88). */
    claims?: ClaimEntry[];
    progress?: Progress[];
    contention?: Contention[];
    audit?: Audit[];
  };
};

type RosterRow = { id?: string; name?: string; model?: string; parentAgentId?: string; registered?: boolean };

/** Ticket forms: "TDM-21", "tdm-21", "#21", "21". */
export function asTraceTicket(ref: string): string | undefined {
  const m = /^(?:tdm-|#)?(\d{1,9})$/i.exec(ref.trim());
  return m ? `TDM-${Number(m[1])}` : undefined;
}

// ── git ─────────────────────────────────────────────────────────────────────

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", args, { cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

type Commit = { sha: string; message: string; trailers?: Provenance };

async function readCommit(cwd: string, rev: string): Promise<Commit | undefined> {
  const sha = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]))?.trim();
  if (!sha) return undefined;
  const message = (await git(cwd, ["log", "-1", "--format=%B", sha])) ?? "";
  const trailers = readTrailers(message);
  return { sha, message, ...(trailers ? { trailers } : {}) };
}

/** The newest commit on any branch whose trailer block names this ticket. */
async function commitForTicket(cwd: string, ticketId: string): Promise<Commit | undefined> {
  const found = await git(cwd, ["log", "--all", "-F", `--grep=Tandem-Ticket: ${ticketId}`, "--format=%H"]);
  for (const sha of (found ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) {
    const c = await readCommit(cwd, sha);
    if (c?.trailers?.ticket?.toUpperCase() === ticketId.toUpperCase()) return c;
  }
  return undefined;
}

/**
 * The ticket's worktree in this repo, while it exists: the path its record in
 * the repo's git config names, else the worktree on its `tandem-wip/<key>`
 * branch. A landing removes both, so a landed ticket has none.
 */
async function worktreeFor(cwd: string, task: { ticketId?: string; id?: string }): Promise<{ path: string; branch?: string } | undefined> {
  const key = slugify(task.ticketId || (task.id ?? "").slice(0, 8));
  if (!key) return undefined;
  const rec = new Map<string, string>();
  for (const line of ((await git(cwd, ["config", "--local", "--get-regexp", `^tandem\\.${key}\\.`])) ?? "").split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0 && line.startsWith(`tandem.${key}.`)) rec.set(line.slice(`tandem.${key}.`.length, at), line.slice(at + 1).trim());
  }
  const listed = (await git(cwd, ["worktree", "list", "--porcelain"])) ?? "";
  const all: { path: string; branch?: string }[] = [];
  for (const line of listed.split("\n")) {
    if (line.startsWith("worktree ")) all.push({ path: line.slice("worktree ".length).trim() });
    else if (line.startsWith("branch refs/heads/") && all.length) all[all.length - 1].branch = line.slice("branch refs/heads/".length).trim();
  }
  const named = rec.get("workspace") || rec.get("worktree");
  const wip = rec.get("wip") || `tandem-wip/${key}`;
  return (named ? all.find((w) => w.path === named) : undefined) ?? all.slice(1).find((w) => w.branch === wip);
}

// ── board facts ─────────────────────────────────────────────────────────────

/** Every landing note in a board result: `Landed <sha> on <branch> (`, with its repo when there are several. */
export function landedFrom(result: string | undefined): { repo?: string; sha: string; branch: string; checkPassed: boolean }[] {
  const out: { repo?: string; sha: string; branch: string; checkPassed: boolean }[] = [];
  for (const line of (result ?? "").split("\n")) {
    const m = /^(?:([\w.-]+): )?Landed ([0-9a-f]{7,40}) on (\S+) \((.*)$/.exec(line.trim());
    if (m) out.push({ ...(m[1] ? { repo: m[1] } : {}), sha: m[2], branch: m[3], checkPassed: /check `[^`]*` passed/.test(m[4]) });
  }
  return out;
}

/** Who approved it, in words: a person, a reviewer agent, or a policy. */
export function approverWords(approvedBy: string | undefined): string | undefined {
  const a = approvedBy?.trim();
  if (!a) return undefined;
  if (a === "human") return "a person";
  if (a === "policy:epic") return "the epic policy, with its epic";
  if (a === "policy:auto") return "the auto policy";
  if (a.startsWith("policy:")) return `the ${a.slice("policy:".length)} policy`;
  if (a.startsWith("agent:")) return `${a.slice("agent:".length)}, a reviewer agent`;
  return a;
}

function proposerWords(t: TraceTask): string | undefined {
  const a = t.authoredBy?.trim();
  if (a === "human") return "a person";
  if (a?.startsWith("agent:")) return `${a.slice("agent:".length)}, an agent`;
  return t.proposedBy?.trim() || a || undefined;
}

/** `2026-12-05T04:30:18Z` as `2026-12-05 04:30 UTC`. */
function when(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export type ClaimFact = { generation?: number; holder: string; since?: string; lastReport?: string; current?: boolean };

/**
 * The claims a task's records show. The claim record is the current lease
 * (generation, holder, when). An earlier lease is on record two ways: a
 * contention event names the holder and generation live at that moment, and a
 * progress report (fenced to the holder) names a holder at its time. When the
 * earlier holders found number exactly the generations before the current one,
 * each held one and they are numbered in order; otherwise they print unnumbered.
 */
export function claimFacts(t: TraceTask): ClaimFact[] {
  const rec = t.payload?.claim ?? {};
  const holder = rec.holder?.trim() || t.claimedBy?.trim();
  if (!holder || holder === "agent") return [];
  const gen = typeof rec.generation === "number" && rec.generation > 0 ? rec.generation : undefined;
  const since = rec.at ?? t.claimedAt;
  const sinceMs = since ? Date.parse(since) : NaN;
  const before = (at: string | undefined) => Number.isNaN(sinceMs) || (at !== undefined && Date.parse(at) < sinceMs);

  const byGen = new Map<number, string>();
  for (const c of t.payload?.contention ?? []) {
    if (c.holder && c.holder !== "nobody" && typeof c.generation === "number" && c.generation > 0 && (!gen || c.generation < gen)) {
      byGen.set(c.generation, c.holder);
    }
  }
  const lastReport = new Map<string, string>();
  const order: string[] = [];
  for (const p of t.payload?.progress ?? []) {
    const who = p.agent?.trim();
    if (!who || who === holder || !before(p.at)) continue;
    if (!lastReport.has(who)) order.push(who);
    if (p.at) lastReport.set(who, p.at);
  }
  const numbered = new Set(byGen.values());
  const loose = order.filter((who) => !numbered.has(who));
  const facts: ClaimFact[] = [];
  if (gen && byGen.size + loose.length === gen - 1) {
    const free = [...Array(gen - 1).keys()].map((i) => i + 1).filter((g) => !byGen.has(g));
    loose.forEach((who, i) => byGen.set(free[i], who));
    for (const [g, who] of [...byGen].sort((a, b) => a[0] - b[0])) {
      facts.push({ generation: g, holder: who, ...(lastReport.get(who) ? { lastReport: lastReport.get(who) } : {}) });
    }
  } else {
    for (const [g, who] of [...byGen].sort((a, b) => a[0] - b[0])) facts.push({ generation: g, holder: who });
    for (const who of loose) facts.push({ holder: who, ...(lastReport.get(who) ? { lastReport: lastReport.get(who) } : {}) });
  }
  facts.push({ ...(gen ? { generation: gen } : {}), holder, ...(since ? { since } : {}), current: true });
  return facts;
}

// ── the printout ────────────────────────────────────────────────────────────

export type TraceFact = [label: string, value: string];

/** `label  value`, the value wrapped at word breaks under its column, every line at most `width`. */
export function traceLines(facts: TraceFact[], width = TRACE_WIDTH): string[] {
  const room = width - LABEL_WIDTH;
  const out: string[] = [];
  for (const [label, value] of facts) {
    const parts: string[] = [];
    let rest = value.replace(/\s+/g, " ").trim();
    while (rest.length > room) {
      const cut = rest.lastIndexOf(" ", room);
      const at = cut > room / 3 ? cut : room;
      parts.push(rest.slice(0, at).trimEnd());
      rest = rest.slice(at).trimStart();
    }
    parts.push(rest);
    const head = label.length >= LABEL_WIDTH ? `${label.slice(0, LABEL_WIDTH - 2)}  ` : label.padEnd(LABEL_WIDTH);
    parts.forEach((p, i) => out.push(`${i === 0 ? head : " ".repeat(LABEL_WIDTH)}${p}`.trimEnd()));
  }
  return out;
}

export type TraceInput = {
  /** A ticket ref or a git revision. */
  ref: string;
  board?: TraceBoard;
  /** The board's code: its launch rows are read under it. */
  code?: string;
  /** The repo the commit is read from. */
  cwd: string;
  env?: Env;
};

/**
 * The facts for a ticket or a commit, in print order. `found` is false when
 * neither the board nor git knows the ref.
 */
export async function traceFacts(input: TraceInput): Promise<{ found: boolean; facts: TraceFact[] }> {
  const env = input.env ?? process.env;
  const facts: TraceFact[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value && value.trim()) facts.push([label, value]);
  };
  const boardGet = async <T>(p: string): Promise<T | undefined> => {
    if (!input.board) return undefined;
    try {
      return ((await input.board.get(p)) ?? undefined) as T | undefined;
    } catch {
      return undefined;
    }
  };
  const readTask = async (ref: string) =>
    (await boardGet<{ action?: TraceTask }>(`/api/canvas/actions/${encodeURIComponent(ref)}`))?.action;

  // Which ticket, which commit.
  const ticketRef = asTraceTicket(input.ref);
  let commit: Commit | undefined;
  let task: TraceTask | undefined;
  if (ticketRef) {
    task = await readTask(ticketRef);
  } else {
    commit = await readCommit(input.cwd, input.ref);
    if (commit?.trailers?.ticket) task = await readTask(commit.trailers.ticket);
    if (!task && commit) {
      // No trailer names a ticket: the board's landing note may name this commit.
      const listed = await boardGet<{ actions?: TraceTask[] }>("/api/canvas/actions?type=task");
      task = (listed?.actions ?? []).find((a) => landedFrom(a.result).some((l) => commit!.sha.startsWith(l.sha)));
    }
  }
  if (task && task.type && task.type !== "task") task = undefined;
  const landings = landedFrom(task?.result);
  // The landing record: on the result when it landed, else on the last landing attempt.
  let records: LandingRecordRead[] = landings.length ? readLandingRecord(task?.result) : [];
  let attempt = false;
  if (!landings.length && task) {
    const last = [...(task.payload?.progress ?? [])].reverse().find((p) => p.note?.startsWith(LANDING_ATTEMPT));
    if (last) {
      records = readLandingRecord(last.note);
      attempt = records.length > 0;
    }
  }
  const pre = (r: LandingRecordRead) => (r.repo ? `${r.repo}: ` : "");
  const ticketId = task?.ticketId ?? ticketRef ?? commit?.trailers?.ticket;
  if (!commit && ticketRef) {
    for (const l of landings) {
      commit = await readCommit(input.cwd, l.sha);
      if (commit) break;
    }
    if (!commit) commit = await commitForTicket(input.cwd, ticketRef);
  }
  if (!task && !commit) return { found: false, facts };

  // The ticket and its epic.
  if (task) {
    add("ticket", task.ticketId ?? task.id);
    add("title", task.payload?.title);
    add("state", task.state);
    const epicId = task.payload?.epicId;
    if (epicId) {
      const epic = await readTask(epicId);
      add("epic", epic?.payload?.title ?? epicId);
      if (task.approvedBy === "policy:epic") add("epic approval", approverWords(epic?.approvedBy));
    }
    add("proposed by", proposerWords(task));
    add("approved by", approverWords(task.approvedBy));
  } else if (ticketId) {
    add("ticket", ticketId);
  }

  // Who wrote it: the trailers, else the claim holder and its roster row.
  const t = commit?.trailers;
  let worker = t?.agent;
  let model = t?.model;
  let planner = t?.planner;
  if (!t && task) {
    const holder = task.payload?.claim?.holder?.trim() || task.claimedBy?.trim();
    if (holder && holder !== "agent") {
      worker = holder;
      const roster = (await boardGet<{ agents?: RosterRow[] }>("/api/canvas/agents"))?.agents ?? [];
      const row =
        (task.claimedByAgentId ? roster.find((r) => r.id === task!.claimedByAgentId) : undefined) ??
        roster.find((r) => r.name === holder && r.registered !== false);
      model = row?.model?.trim() || undefined;
      const parent = row?.parentAgentId?.trim();
      if (parent) planner = roster.find((r) => r.id === parent)?.name ?? parent;
    }
  }
  add("planner", planner);
  add("worker", worker);
  add("stated model", model);

  // The launch: the trailer's, else this board's launch row for the task.
  let launches: Launch[] = [];
  if (input.code) launches = readLaunches(input.code, env);
  const launch = t?.launch
    ? launches.find((l) => l.name === t.launch!.id)
    : task?.id
      ? launches.find((l) => l.for.kind === "task" && l.for.taskId === task!.id)
      : undefined;
  const launchId = t?.launch?.id ?? launch?.name;
  add("harness", t?.launch?.harness || launch?.harness);
  if (launchId) {
    const bits = [launchId];
    if (launch?.pid) bits.push(`pid ${launch.pid}`);
    if (launch) {
      if (launch.status === "exited") {
        bits.push(launch.exitCode !== null ? `exited ${launch.exitCode}` : launch.signal ? `ended by ${launch.signal}` : "exited");
      } else bits.push(launch.status);
    }
    add("launch", bits.join(", "));
  } else if (t) {
    add("launch", "none: no Tandem-Launch trailer");
  }

  // The worktree: the landing record's, else the one that exists now.
  const worked = records.filter((r) => r.worktree);
  if (worked.length) {
    for (const r of worked) {
      add("worktree", `${pre(r)}${r.worktree!.path}`);
      if (r.worktree!.branch) add("branch", `${pre(r)}${r.worktree!.branch}`);
    }
  } else if (task) {
    const wt = await worktreeFor(input.cwd, task);
    if (wt) {
      add("worktree", wt.path);
      add("branch", wt.branch);
    }
  }

  // Each claim and its generation: the claims on record, else what the other records show.
  const claims = (task?.payload?.claims ?? []).filter((c) => c.agent?.trim());
  if (claims.length) {
    for (const c of claims) {
      const label = typeof c.generation === "number" && c.generation > 0 ? `claim ${c.generation}` : "earlier claim";
      add(label, [c.agent!.trim(), when(c.at) && `claimed ${when(c.at)}`].filter(Boolean).join(", "));
    }
  } else if (task) {
    for (const c of claimFacts(task)) {
      const label = c.generation ? `claim ${c.generation}` : "earlier claim";
      const time = c.current ? when(c.since) && `since ${when(c.since)}` : when(c.lastReport) && `last report ${when(c.lastReport)}`;
      add(label, [c.holder, time].filter(Boolean).join(", "));
    }
  }

  // Where it landed.
  if (landings.length) {
    for (const l of landings) add("landed", `${l.repo ? `${l.repo}: ` : ""}${l.sha.slice(0, 10)} on ${l.branch}`);
  } else if (commit) {
    add("commit", commit.sha.slice(0, 10));
  }

  // The rules read at landing, fired or not; else the rules that fired.
  const read = records.filter((r) => r.rules);
  if (read.length) {
    for (const r of read) {
      if (!r.rules!.length) add("rule", `${pre(r)}none in scope`);
      for (const rule of r.rules!) add("rule", `${pre(r)}${rule.id}: ${rule.verdict}, ${rule.fired ? "fired" : "not fired"}`);
    }
  } else if (task) {
    const fired = new Map<string, string>();
    for (const f of readFires(env)) {
      if ((ticketId && f.ticketId === ticketId) || (task.id && f.taskId === task.id)) fired.set(f.ruleId, f.verdict);
    }
    for (const [rule, verdict] of fired) add("rule", `${rule}: ${verdict}`);
  }

  // The check: the record's run, else the body's line.
  const checked = records.filter((r) => r.check);
  if (checked.length) {
    for (const r of checked) {
      const c = r.check!;
      add("check", `${pre(r)}${c.command}`);
      const took = typeof c.durationMs === "number" ? `, ${(c.durationMs / 1000).toFixed(1)}s` : "";
      add("check exit", `${pre(r)}${c.exitCode}${took}${attempt ? ", last landing attempt" : ""}`);
    }
  } else {
    const check = checkFromBody(task?.payload?.body);
    add("check", check);
    if (check && landings.length && landings.every((l) => l.checkPassed)) add("check exit", "0");
  }

  // The trailer block itself.
  if (commit) {
    add("trailers", t ? `Tandem-* block on ${commit.sha.slice(0, 10)}` : `none: commit ${commit.sha.slice(0, 10)} carries no Tandem trailers`);
  } else if (landings.length) {
    add("trailers", `not read: ${landings[0].sha.slice(0, 10)} is not in this repo`);
  }
  if (!input.board) add("board", "not read");
  return { found: true, facts };
}

// ── the command ─────────────────────────────────────────────────────────────

export interface TraceCliDeps {
  env?: Env;
  cwd?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** The board's reader; by default a quiet gateway connected to the board's code. */
  board?: (code: string) => Promise<TraceBoard>;
}

export async function runTraceCli(argv: string[], deps: TraceCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const out = deps.out ?? ((s: string) => process.stdout.write(s));
  const err = deps.err ?? ((s: string) => process.stderr.write(s));

  let code: string | undefined;
  let ref: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out(traceHelp());
      return TRACE_EXIT.ok;
    }
    if (a === "--code" && argv[i + 1] && !argv[i + 1].startsWith("-")) code = argv[++i];
    else if (a.startsWith("--code=")) code = a.slice("--code=".length);
    else if (!a.startsWith("-") && ref === undefined) ref = a;
    else {
      err(`tdmcli trace: unknown argument "${a}"\n${traceHelp()}`);
      return TRACE_EXIT.usage;
    }
  }
  if (!ref) {
    err(`tdmcli trace: name a ticket or a commit.\n${traceHelp()}`);
    return TRACE_EXIT.usage;
  }

  const boardCode = (code ?? resolvePaneCodeSync({ cwd, env }).code ?? "").trim().toUpperCase();
  let board: TraceBoard | undefined;
  if (boardCode) {
    try {
      board = deps.board
        ? await deps.board(boardCode)
        : await (async () => {
            const g = paneGateway(env, cwd, code);
            await g.connectWithCode(boardCode);
            return g;
          })();
    } catch (e) {
      // A ticket needs the board. A commit's trailers do not.
      if (asTraceTicket(ref)) {
        err(`tdmcli trace: the board ${boardCode} could not be read: ${e instanceof Error ? e.message : String(e)}\n`);
        return TRACE_EXIT.error;
      }
    }
  } else if (asTraceTicket(ref)) {
    err("tdmcli trace: no board. Pass --code CODE, or run it in a folder set up with `tdmcli init`.\n");
    return TRACE_EXIT.usage;
  }

  const traced = await traceFacts({ ref, cwd, env, ...(board ? { board } : {}), ...(boardCode ? { code: boardCode } : {}) });
  if (!traced.found) {
    err(`tdmcli trace: nothing found for ${ref}: no ticket on the board and no commit in this repo.\n`);
    return TRACE_EXIT.notFound;
  }
  out(`${traceLines(traced.facts).join("\n")}\n`);
  return TRACE_EXIT.ok;
}
