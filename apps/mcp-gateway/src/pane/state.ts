/**
 * The pane's data layer: one read of everything `tandem-mcp pane` shows.
 *
 *   - the board, from the same computation the `board_status` tool makes
 *     (facade.ts), mapped into the few fields a terminal pane draws;
 *   - the owner's open decision questions (decisions-cli.ts `openQuestions`);
 *   - the newest rule fires (vcs.ts `readFires`);
 *   - the owner's rules (decisions.ts `loadRules`), each with its hits and last
 *     fire counted from every fire the way `tandem-mcp rules` counts them, and
 *     the rules he retired (the rules file's `retired` array).
 *
 * The board half needs a canvas code and a reachable server. The rest are
 * local files, so they are read whatever happens to the board: a pane with the
 * server down still shows the questions waiting on the owner.
 *
 * The read comes in two halves, `loadPaneLocal` (the files) and `loadPaneBoard`
 * (the server), merged by `mergePaneState`: the live screen reloads each on its
 * own trigger (pane/live.ts). `loadPaneState` reads both once.
 *
 * Nothing here writes anything, and nothing here renders: this returns a plain
 * object for the rendering and the live screen to draw.
 */
import fs from "node:fs";
import path from "node:path";

import { openQuestions, retiredRules, type RetiredRule } from "../decisions-cli.js";
import { loadRules, VERDICTS, type Provenance, type Rule, type RuleExample, type Verdict } from "../decisions.js";
import { handleFacadeTool } from "../facade.js";
import type { Gateway } from "../gateway.js";
import { MCP_SERVER_KEY, mcpConfigPath, parseMcpConfig, readExistingCode } from "../init.js";
import { readFires, type DecisionQuestion, type RuleFire } from "../vcs.js";
import { matchWords, ruleScope } from "./answer.js";

type Env = Record<string, string | undefined>;

/** How many rule fires the pane carries: the newest ones. */
export const PANE_FIRES_SHOWN = 20;

/** A rule fire has no id: it is its time, its rule and its task. */
/** A ticketless check's fire has the branch where the task would be. */
export const fireKey = (f: RuleFire): string => `${f.at}\n${f.ruleId}\n${f.taskId ?? `branch:${f.branch ?? ""}`}`;

/** One of the owner's rules, as the pane lists it. */
export type PaneRule = {
  id: string;
  verdict: Verdict;
  /** The owner's sentence. */
  say: string;
  /** Where it applies, in words (answer.ts `ruleScope`): "notes-31", "package.json in notes-31"; absent: every repo. */
  scope?: string;
  /** The repo folder names it is limited to; empty: every repo. */
  repos: string[];
  /** Path globs it is limited to, and the ones it never applies to. */
  paths: string[];
  except: string[];
  /** What it catches, in plain words, one entry per thing (answer.ts `matchWords`, plus commands). */
  matches: string[];
  /** The line it was tested against. */
  example: RuleExample;
  /** Who wrote it, when, for which ticket; absent for a rule written by hand. */
  provenance?: Provenance;
  /** Every recorded fire of this rule, counted the way `tandem-mcp rules` counts them. */
  hits: number;
  /** The newest of those fires: when it last fired, and on which ticket. */
  lastFire?: RuleFire;
  /** Its place in the rules file, from 0. */
  index: number;
};

/** A rule the owner retired (the rules file's `retired` array). Read leniently: a field that is not there is absent. */
export type PaneRetiredRule = {
  id: string;
  verdict?: Verdict;
  say?: string;
  scope?: string;
  /** The day it was retired, as `tandem-mcp rules drop` writes it: "2026-11-29". */
  retiredAt?: string;
  /** The rule in full, when the entry still parses as one (every entry `dropRule` wrote does), with its hits; `index` is its place in `retired`. */
  rule?: PaneRule;
};

export type PaneRules = {
  /** The rules file. */
  file: string;
  /** The rules the gate reads, deny first, then ask, then allow; within each, newest first (`sortRules`). */
  active: PaneRule[];
  /** The rules the gate no longer reads, in file order. */
  retired: PaneRetiredRule[];
  /** The active rules exactly as `loadRules` parsed them, in file order: what the question card previews against. */
  rules: Rule[];
  /** Why the rules file cannot be read. The gate refuses every landing until it is fixed. */
  error?: string;
};

/** What a rule catches, in plain words: `matchWords`, and the commands it names. */
export function ruleMatches(rule: Rule): string[] {
  return [...matchWords(rule.match), ...(rule.match.commands ?? []).map((c) => `running the command ${c}`)];
}

const repoFolder = (r: string) => path.basename(r) || r;
const dateMs = (p?: Provenance) => {
  const ms = p ? Date.parse(p.at) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
};

/**
 * Deny, then ask, then allow. Within each, newest first by the provenance date;
 * a rule with no date (written by hand) comes after the dated ones. Ties go by
 * file order, later first, since every answer is appended to the end.
 */
export function sortRules(rules: PaneRule[]): PaneRule[] {
  return [...rules].sort((a, b) => {
    const v = VERDICTS.indexOf(a.verdict) - VERDICTS.indexOf(b.verdict);
    if (v) return v;
    const da = dateMs(a.provenance);
    const db = dateMs(b.provenance);
    if (da !== db) return da === undefined ? 1 : db === undefined ? -1 : db - da;
    return b.index - a.index;
  });
}

/** One rule as the pane shows it, with hits and the last fire counted from `fires`. `index` is its place in its list. */
export function paneRuleOf(r: Rule, index: number, fires: RuleFire[]): PaneRule {
  const mine = fires.filter((f) => f.ruleId === r.id);
  // Newest by time; of fires at the same moment, the later line.
  const lastFire = mine.reduce<RuleFire | undefined>((last, f) => (!last || f.at >= last.at ? f : last), undefined);
  return {
    id: r.id,
    verdict: r.verdict,
    say: r.say,
    ...(ruleScope(r) ? { scope: ruleScope(r) } : {}),
    repos: (r.scope.repos ?? []).map(repoFolder),
    paths: r.scope.paths ?? [],
    except: r.scope.except ?? [],
    matches: ruleMatches(r),
    example: r.example,
    ...(r.provenance ? { provenance: r.provenance } : {}),
    hits: mine.length,
    ...(lastFire ? { lastFire } : {}),
    index,
  };
}

/** The pane's rows for `rules`, with hits and the last fire counted from `fires` (every fire, not the newest few). */
export function paneRulesOf(rules: Rule[], fires: RuleFire[]): PaneRule[] {
  return sortRules(rules.map((r, index) => paneRuleOf(r, index, fires)));
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * The rules file's `retired` entries, leniently: the gate never reads them, so
 * a bad one is shown as far as it goes. One that still parses as a rule (any
 * `dropRule` wrote) carries it in full, with its hits, as `rule`.
 */
function readRetired(file: string, env: Env, fires: RuleFire[]): PaneRetiredRule[] {
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const list = (doc as { retired?: unknown })?.retired;
  if (!Array.isArray(list)) return [];
  let parsed: RetiredRule[] = [];
  try {
    parsed = retiredRules(env);
  } catch {
    parsed = [];
  }
  const out: PaneRetiredRule[] = [];
  (list as Record<string, unknown>[]).forEach((e, index) => {
    const id = str(e?.id);
    if (!id) return;
    const verdict = VERDICTS.find((v) => v === e.verdict);
    const say = str(e.say);
    const scope = e.scope as Rule["scope"] | undefined;
    const repos = scope && Array.isArray(scope.repos) ? scope.repos.filter((r) => typeof r === "string") : [];
    const where = repos.length ? ruleScope({ scope: { repos, ...(Array.isArray(scope?.paths) ? { paths: scope.paths } : {}) } } as Rule) : undefined;
    const retiredAt = str(e.retiredAt);
    const rule = parsed.find((p) => p.index === index)?.rule;
    out.push({
      id,
      ...(verdict ? { verdict } : {}),
      ...(say ? { say } : {}),
      ...(where ? { scope: where } : {}),
      ...(retiredAt ? { retiredAt } : {}),
      ...(rule ? { rule: paneRuleOf(rule, index, fires) } : {}),
    });
  });
  return out;
}

/**
 * The owner's rules for the pane. Never throws: a rules file that cannot be
 * read (bad JSON, a bad rule) comes back as `error`, the message naming the bad
 * rule, with no rules. Nothing here writes or repairs the file.
 */
export function loadPaneRules(env: Env, fires: RuleFire[]): PaneRules {
  let loaded: { path: string; rules: Rule[] };
  try {
    loaded = loadRules(env);
  } catch (err) {
    const file = (err as { file?: string }).file ?? "";
    return { file, active: [], retired: [], rules: [], error: (err as Error).message };
  }
  return { file: loaded.path, active: paneRulesOf(loaded.rules, fires), retired: readRetired(loaded.path, env, fires), rules: loaded.rules };
}

export type PaneCanvas = { name: string; code: string; url: string };

/** One in-flight ticket: who holds it, for how long, and what they last said. */
export type PaneWorkingRow = {
  taskId: string;
  /** Absent only for a task made before ticket numbering. */
  ticketId?: string;
  title: string;
  holder: string;
  /** Whole minutes since the claim; absent when the board did not say. */
  minutesHeld?: number;
  /** The holder's newest progress note, as board_status trims it. */
  lastProgress?: string;
  /** The claim outlived its lease with no heartbeat (board_status `staleClaim`). */
  stalled: boolean;
};

export type PaneEpicRow = {
  id: string;
  title: string;
  state: string;
  /** Task counts by state, e.g. { approved: 3, done: 2 }. */
  counts: Record<string, number>;
  /** Every task in it is finished (from the epic rollup; false when unknown). */
  drained: boolean;
};

/** One proposed ticket NOT under a proposed epic: it needs an approval of its own. */
export type PaneProposedTicket = {
  id: string;
  /** Absent only for a task made before ticket numbering. */
  ticketId?: string;
  title: string;
};

export type PaneWaiting = {
  /** Open decision questions, oldest first, as the questions file holds them. */
  questions: DecisionQuestion[];
  /** Epics still `proposed`: waiting on the owner's approval. */
  proposedEpics: number;
  /** Tasks still `proposed`. */
  proposedTasks: number;
  /**
   * The proposed tickets outside a proposed epic, in the order the board lists
   * them. Absent when they could not be read: the pane then shows only their count.
   */
  proposedTickets?: PaneProposedTicket[];
};

/** Where the canvas code came from. */
export type PaneCodeSource =
  | { kind: "arg" }
  | { kind: "mcp.json"; file: string }
  | { kind: "none" };

export type PaneState = {
  /** The canvas the board was read from; null with no code, or when the read failed. */
  canvas: PaneCanvas | null;
  /** The code the pane tried to read, whether or not the read worked. */
  code: string | null;
  codeSource: PaneCodeSource;
  /** A code was found but the board could not be read (see `boardError`). */
  offline: boolean;
  /** Why the board read failed, when `offline`. */
  boardError?: string;
  waitingOnYou: PaneWaiting;
  working: PaneWorkingRow[];
  epics: PaneEpicRow[];
  /** The newest rule fires, oldest first, at most PANE_FIRES_SHOWN. */
  fires: RuleFire[];
  /** The owner's rules and the ones he retired. A rules file that cannot be read is `rules.error`, and in `problems`. */
  rules: PaneRules;
  /** Local files that could not be read (a malformed questions or rules file, a bad .mcp.json). */
  problems: string[];
  /** When this state was read (ISO). */
  readAt: string;
};

export type LoadPaneStateOptions = {
  /** A Gateway for the API. Connected to `code` here if it is not already. */
  gateway: Gateway;
  /** Where TANDEM_DECISIONS is read from. Defaults to process.env. */
  env?: Env;
  /** The directory `.mcp.json` is looked for from, walking up. Defaults to process.cwd(). */
  cwd?: string;
  /** The canvas code. Wins over `.mcp.json`. */
  code?: string;
};

export type FoundCanvasCode = {
  code: string;
  /** The `.mcp.json` that holds it. */
  file: string;
  /** The tandem server entry's API_URL, when the file pins one. */
  apiUrl?: string;
};

/**
 * The canvas code from the nearest `.mcp.json` at or above `cwd` that has one:
 * `mcpServers.tandem.env.TANDEM_CANVAS_CODE`, the entry `tandem-mcp init`
 * writes. A `.mcp.json` with no tandem code (other servers only) does not stop
 * the walk. One that is not valid JSON is skipped and named in `problems`.
 */
export function findCanvasCode(cwd: string, problems: string[] = []): FoundCanvasCode | null {
  let dir = path.resolve(cwd);
  for (;;) {
    const file = mcpConfigPath(dir);
    let raw: string | undefined;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      raw = undefined;
    }
    if (raw !== undefined) {
      try {
        const config = parseMcpConfig(raw, file);
        const code = readExistingCode(config);
        if (code) {
          const apiUrl = config.mcpServers?.[MCP_SERVER_KEY]?.env?.API_URL;
          return { code, file, ...(typeof apiUrl === "string" && apiUrl.trim() ? { apiUrl: apiUrl.trim() } : {}) };
        }
      } catch (err) {
        problems.push((err as Error).message);
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// What the board_status tool answers, as far as the pane reads it.
type BoardInFlight = {
  id: string;
  ticketId?: string;
  title?: string;
  claimedBy?: string;
  claimAgeMinutes?: number;
  staleClaim?: boolean;
  lastProgress?: { note?: string };
};
type BoardEpic = {
  id: string;
  title?: string;
  state?: string;
  // The rollup row gives { total, byState }; the fallback for an older API gives the counts directly.
  tasks?: { total?: number; byState?: Record<string, number> } | Record<string, number>;
  drained?: boolean;
};
type BoardAnswer = {
  canvas?: { name?: string; code?: string; url?: string };
  tasks?: { byState?: Record<string, number> };
  inFlight?: BoardInFlight[];
  epics?: BoardEpic[];
};

function epicCounts(tasks: BoardEpic["tasks"]): Record<string, number> {
  if (!tasks) return {};
  const byState = (tasks as { byState?: unknown }).byState;
  if (byState && typeof byState === "object") return { ...(byState as Record<string, number>) };
  const out: Record<string, number> = {};
  for (const [state, n] of Object.entries(tasks)) if (typeof n === "number") out[state] = n;
  return out;
}

/** Map one board_status answer into the pane's board fields. */
export function mapBoardAnswer(board: unknown): {
  canvas: PaneCanvas;
  working: PaneWorkingRow[];
  epics: PaneEpicRow[];
  proposedEpics: number;
  proposedTasks: number;
} {
  const b = (board ?? {}) as BoardAnswer;
  const working = (b.inFlight ?? []).map((t) => ({
    taskId: t.id,
    ...(t.ticketId ? { ticketId: t.ticketId } : {}),
    title: t.title ?? "",
    holder: t.claimedBy ?? "agent",
    ...(typeof t.claimAgeMinutes === "number" ? { minutesHeld: t.claimAgeMinutes } : {}),
    ...(t.lastProgress?.note ? { lastProgress: t.lastProgress.note } : {}),
    stalled: t.staleClaim === true,
  }));
  const epics = (b.epics ?? []).map((e) => ({
    id: e.id,
    title: e.title ?? "",
    state: e.state ?? "",
    counts: epicCounts(e.tasks),
    drained: e.drained === true,
  }));
  return {
    canvas: { name: b.canvas?.name ?? "", code: b.canvas?.code ?? "", url: b.canvas?.url ?? "" },
    working,
    epics,
    proposedEpics: epics.filter((e) => e.state === "proposed").length,
    proposedTasks: b.tasks?.byState?.proposed ?? 0,
  };
}

/** The board_status answer, connecting the gateway to `code` first if it is not on it. */
async function readBoard(gateway: Gateway, code: string): Promise<unknown> {
  const onCode = () => gateway.isConnected() && gateway.getSession().canvasCode.toUpperCase() === code.toUpperCase();
  const fresh = !onCode();
  if (fresh) await gateway.connectWithCode(code);
  try {
    return await handleFacadeTool(gateway, "board_status", {});
  } catch (err) {
    // A pane that has been open for hours outlives its canvas token: connect
    // again once before calling the board unreachable.
    if (fresh) throw err;
    await gateway.connectWithCode(code);
    return handleFacadeTool(gateway, "board_status", {});
  }
}

type ProposedRow = { id?: string; ticketId?: string; state?: string; payload?: { title?: string; epicId?: string } };

/**
 * The proposed agent tickets that are not under a proposed epic: the same
 * tasks board_status counts (`assignee=agent`), as id, ref and title. A ticket
 * under an approved epic that is still proposed (one that needs its own
 * approval) is one of these. Throws when the read fails.
 */
export async function readProposedTickets(gateway: Gateway, epics: PaneEpicRow[]): Promise<PaneProposedTicket[]> {
  const res = (await gateway.get("/api/canvas/actions?type=task&state=proposed&assignee=agent")) as { actions?: ProposedRow[] };
  const proposedEpics = new Set(epics.filter((e) => e.state === "proposed").map((e) => e.id));
  return (res.actions ?? [])
    .filter((a) => a.state === "proposed" && typeof a.id === "string" && a.id && !proposedEpics.has(a.payload?.epicId ?? ""))
    .map((a) => ({ id: a.id as string, ...(a.ticketId ? { ticketId: a.ticketId } : {}), title: a.payload?.title ?? "" }));
}

// ── the two halves ──────────────────────────────────────────────────────────
//
// The live screen reloads each half on its own trigger (a change in the local
// files' folder, a message on the board's websocket) and merges them, so a
// board message never re-reads the rules file and a new question never waits
// on the server. `loadPaneState` is both halves, read once.

/** The local half: the decision files. Read synchronously, never throws. */
export type PaneLocal = {
  /** Open decision questions, oldest first. */
  questions: DecisionQuestion[];
  /** The newest rule fires, oldest first, at most PANE_FIRES_SHOWN. */
  fires: RuleFire[];
  rules: PaneRules;
  /** A malformed questions or rules file. */
  problems: string[];
  readAt: string;
};

/** The board half: the canvas code and what the server says about it. Never throws. */
export type PaneBoard = {
  canvas: PaneCanvas | null;
  code: string | null;
  codeSource: PaneCodeSource;
  offline: boolean;
  boardError?: string;
  working: PaneWorkingRow[];
  epics: PaneEpicRow[];
  proposedEpics: number;
  proposedTasks: number;
  proposedTickets?: PaneProposedTicket[];
  /** A `.mcp.json` that is not JSON. */
  problems: string[];
  readAt: string;
};

/** The local decision files, as the pane shows them. */
export function loadPaneLocal(env: Env = process.env): PaneLocal {
  const problems: string[] = [];
  let questions: DecisionQuestion[] = [];
  try {
    questions = openQuestions(env);
  } catch (err) {
    problems.push((err as Error).message);
  }
  const allFires = readFires(env);
  const fires = allFires.slice(-PANE_FIRES_SHOWN);
  const rules = loadPaneRules(env, allFires);
  if (rules.error) problems.push(`${rules.error}. Every landing is refused until the rules file is fixed.`);
  return { questions, fires, rules, problems, readAt: new Date().toISOString() };
}

/** Which canvas: `code` if given, else the nearest `.mcp.json`'s. Synchronous, reads no server. */
export function resolvePaneCode(opts: { code?: string; cwd?: string }): { code: string | null; codeSource: PaneCodeSource; problems: string[] } {
  const problems: string[] = [];
  const given = opts.code?.trim();
  if (given) return { code: given.toUpperCase(), codeSource: { kind: "arg" }, problems };
  const found = findCanvasCode(opts.cwd ?? process.cwd(), problems);
  return found ? { code: found.code, codeSource: { kind: "mcp.json", file: found.file }, problems } : { code: null, codeSource: { kind: "none" }, problems };
}

/** The board half before (or without) any server read: the code, nothing from the board. */
export function emptyPaneBoard(resolved: { code: string | null; codeSource: PaneCodeSource; problems: string[] }): PaneBoard {
  return { ...resolved, canvas: null, offline: false, working: [], epics: [], proposedEpics: 0, proposedTasks: 0, readAt: new Date().toISOString() };
}

/** One read of the board half. Never throws: a board that cannot be read sets `offline`. */
export async function loadPaneBoard(opts: LoadPaneStateOptions): Promise<PaneBoard> {
  const out = emptyPaneBoard(resolvePaneCode(opts));
  if (!out.code) return out;
  try {
    const board = mapBoardAnswer(await readBoard(opts.gateway, out.code));
    out.canvas = board.canvas;
    out.working = board.working;
    out.epics = board.epics;
    out.proposedEpics = board.proposedEpics;
    out.proposedTasks = board.proposedTasks;
  } catch (err) {
    out.offline = true;
    out.boardError = (err as Error).message;
    return out;
  }
  // Their ids are what lets the pane approve one; without them it shows the count.
  try {
    out.proposedTickets = await readProposedTickets(opts.gateway, out.epics);
  } catch {
    /* the count from the board read stands */
  }
  return out;
}

/** The two halves as one state. `readAt` is the newer of the two reads. */
export function mergePaneState(local: PaneLocal, board: PaneBoard): PaneState {
  return {
    canvas: board.canvas,
    code: board.code,
    codeSource: board.codeSource,
    offline: board.offline,
    ...(board.boardError !== undefined ? { boardError: board.boardError } : {}),
    waitingOnYou: {
      questions: local.questions,
      proposedEpics: board.proposedEpics,
      proposedTasks: board.proposedTasks,
      ...(board.proposedTickets ? { proposedTickets: board.proposedTickets } : {}),
    },
    working: board.working,
    epics: board.epics,
    fires: local.fires,
    rules: local.rules,
    problems: [...local.problems, ...board.problems],
    readAt: local.readAt > board.readAt ? local.readAt : board.readAt,
  };
}

/**
 * One read of everything the pane shows. Never throws: a board that cannot be
 * read sets `offline`, and a local file that cannot be read is named in
 * `problems`, so the pane always has something to draw.
 */
export async function loadPaneState(opts: LoadPaneStateOptions): Promise<PaneState> {
  const local = loadPaneLocal(opts.env ?? process.env);
  return mergePaneState(local, await loadPaneBoard(opts));
}
