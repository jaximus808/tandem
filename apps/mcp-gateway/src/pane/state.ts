/**
 * The pane's data layer: one read of everything `tdmcli pane` shows.
 *
 *   - the board, from the same computation the `board_status` tool makes
 *     (facade.ts), mapped into the few fields a terminal pane draws, plus
 *     every ticket under its epic, from the task list that computation read;
 *     `loadTicket` reads one ticket in full, on demand;
 *   - the owner's open decision questions (decisions-cli.ts `openQuestions`);
 *   - the newest rule fires (vcs.ts `readFires`);
 *   - the owner's rules (decisions.ts `loadRules`), each with its hits and last
 *     fire counted from every fire the way `tdmcli rules` counts them, and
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
import { loadRules, proposalReasons, repoInScope, VERDICTS, type ProposalReason, type Provenance, type Rule, type RuleExample, type Verdict } from "../decisions.js";
import { handleFacadeTool } from "../facade.js";
import { boardsForFolder, type FolderBoard } from "../folders.js";
import type { Gateway } from "../gateway.js";
import { MCP_SERVER_KEY, mcpConfigPath, parseMcpConfig, readExistingCode } from "../init.js";
import { parseAfter } from "../order.js";
import type { Suggestion } from "../suggest.js";
import type { UpdateNote } from "../update-check.js";
import { builtVerdict, pairStatecharts, parseStatecharts } from "../statechart.js";
import { checkFromBody, readFires, vcsProposalCheck, type DecisionQuestion, type RuleFire } from "../vcs.js";
import { matchWords, ruleScope } from "./answer.js";
import { ownerGet, plain, serverReason } from "./approve.js";
import { fleetOf, type PaneFleet } from "./fleet.js";
import type { Launch } from "../launch/spawn.js";
import type { PaneKeep } from "./keep.js";
import type { PaneLaunchUsage, PaneRoom } from "./room.js";
import { loadPaneProposals, type PaneProposal } from "./proposed.js";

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
  /** Every recorded fire of this rule, counted the way `tdmcli rules` counts them. */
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
  /** The day it was retired, as `tdmcli rules drop` writes it: "2026-11-29". */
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
  /** Rules agents proposed (proposed-rules.json, proposed.ts), not in force; and why that file cannot be read. */
  proposed?: PaneProposal[];
  proposedError?: string;
  /** Set by `withRulesHere`: the repo the lists above were cut to (its main checkout). */
  here?: string;
  /** Set by `withRulesHere`: how many rules, retired rules and proposals were left out because they belong to other repos. */
  elsewhere?: number;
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
  const proposals = loadPaneProposals(env, loaded.rules, (r) => paneRuleOf(r, -1, []));
  return { file: loaded.path, active: paneRulesOf(loaded.rules, fires), retired: readRetired(loaded.path, env, fires), rules: loaded.rules, ...proposals };
}

/**
 * The Rules section as the pane's own repo sees it. The rules file and the
 * proposals file are one per machine, so they hold rules for every repo; the
 * pane lists the rules and proposals that apply in `repoRoot` (unscoped, or
 * scoped to it) and counts the rest as `elsewhere`. A proposal replayed in
 * another repo is that repo's, whatever its scope. `rules.rules` stays whole:
 * question cards preview against every rule. With no repo (a pane outside
 * git) the state is returned as it is. Applying it twice changes nothing.
 */
export function withRulesHere(state: PaneState, repoRoot: string | undefined): PaneState {
  const book = state.rules;
  if (!repoRoot || !book || book.here !== undefined) return state;
  const root = path.resolve(repoRoot);
  const applies = (r: Pick<Rule, "scope"> | undefined) => !r || repoInScope(r, root);
  // A retired rule keeps its repos only as folder names (`paneRuleOf`); a name matches the same way a path's folder does.
  const retiredApplies = (e: PaneRetiredRule) => !e.rule || applies({ scope: e.rule.repos.length ? { repos: e.rule.repos } : {} });
  const replayedIn = (p: PaneProposal) => [p.replay, ...(p.replays ?? [])].flatMap((r) => (r?.repo ? [path.resolve(r.repo)] : []));
  const proposalApplies = (p: PaneProposal) => applies(p.rule) && (!replayedIn(p).length || replayedIn(p).includes(root));
  const active = book.active.filter((r) => applies(book.rules[r.index]));
  const retired = book.retired.filter(retiredApplies);
  const proposed = book.proposed?.filter(proposalApplies);
  const elsewhere = book.active.length - active.length + book.retired.length - retired.length + (book.proposed?.length ?? 0) - (proposed?.length ?? 0);
  const { proposed: _all, ...rest } = book;
  return { ...state, rules: { ...rest, active, retired, ...(proposed?.length ? { proposed } : {}), here: root, elsewhere } };
}

export type PaneCanvas = { name: string; code: string; url: string };

/** One in-flight ticket: who holds it, for how long, and what they last said. */
export type PaneWorkingRow = {
  taskId: string;
  /** Absent only for a task made before ticket numbering. */
  ticketId?: string;
  title: string;
  holder: string;
  /** Whole minutes since the claim (the server's `heldMinutes`, else the claim's age); absent when the board did not say. */
  minutesHeld?: number;
  /** Whole minutes since the holder's last report (the server's `quietMinutes`, TDM-68); absent from an older server. */
  quietMinutes?: number;
  /** The server's rule marks it slow (held past twice its epic's median, else past 45 minutes). */
  slow?: true;
  /** The holder's newest progress note, as board_status trims it. */
  lastProgress?: string;
  /** The claim outlived its lease with no heartbeat (board_status `staleClaim`). */
  stalled: boolean;
};

/** The error the server writes on a ticket it failed for going quiet (TDM-66, store.QuietError). */
const QUIET_ERROR = /^no report from (.*) for (\d+) min: stopped by Tandem$/;

/** A ticket the server failed for going quiet: who held it and how many minutes it went without a report. */
export type QuietStop = { minutes: number; holder?: string };

/** The quiet stop an error line says, else undefined: any other failure is a plain one. */
export function quietStopOf(error: unknown): QuietStop | undefined {
  if (typeof error !== "string") return undefined;
  const m = QUIET_ERROR.exec(error.trim());
  if (!m) return undefined;
  const holder = m[1].trim();
  return { minutes: Number(m[2]), ...(holder && holder !== "agent" ? { holder } : {}) };
}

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
  /** Its body, from the task list the board read already holds. */
  body?: string;
  /**
   * It asked for its own approval (`requiresApproval`): the proposal check
   * held it back, or its proposer asked. Shown as a card, not a row.
   */
  held?: true;
  /** The epic it was filed under, when it names one: held-back tickets of one epic are one card (render.ts `heldEntries`). */
  epicId?: string;
  /**
   * A held ticket's epic's own title and body, when the epic list holds them:
   * a trip in the epic's text holds every ticket under it (vcs.ts
   * `ProposalCheck.epicHeld`), so `withHeldReasons` reads it too.
   */
  epicText?: string;
  /** Its assignee is the owner (`assignee: human`): an agent proposed work for him, and it waits for his approval like any other. */
  yours?: true;
};

/**
 * One ticket as a board row: what a list of tickets draws, and no more. The
 * board half is rebuilt on every change, so bodies, progress logs and results
 * stay out of it; `loadTicket` reads one ticket in full.
 */
export type PaneTicketRow = {
  id: string;
  /** Absent only for a task made before ticket numbering. */
  ticketId?: string;
  title: string;
  /** The server's state word, as it sent it: proposed, approved, executing, done, rejected, failed, or another. */
  state: string;
  /** The epic it was filed under; absent for a loose ticket. Kept when that epic is not on the board. */
  epicId?: string;
  /** It needs an approval of its own even under an approved epic. */
  requiresApproval?: true;
  /** When executing: who holds it, for how long, and whether the claim outlived its lease (as `working` has them). */
  holder?: string;
  minutesHeld?: number;
  stalled?: boolean;
  /** Its body has a `Check:` command the gate runs (vcs.ts `checkFromBody`). */
  hasCheck: boolean;
  /** That command, clipped: the plan view lists it before any body is read. */
  check?: string;
  /** The body's "Done when" sentence, when it has one. */
  doneWhen?: string;
  /** How many statecharts its body carries (`chartCount`); absent for none. The plan says one is coming before the body is read. */
  charts?: number;
  /** When done: the first line of its result. */
  resultLine?: string;
  /** When failed by the server for going quiet (`quietStopOf` on its error): Recent lists it as stopped, not as a plain failure. */
  stopped?: QuietStop;
  /** When done and its body plans a chart: the chart its result states is the plan, differs, or is not stated (`builtOf`). */
  built?: "same" | "differs" | "not_stated";
  /** No check, though the body has a backticked `Check:` after other text on its line, which the gate does not read (`checkNotOnOwnLine`). */
  checkNotOwnLine?: true;
  /** When it was created (ISO): how long an open ticket has been open, as the web's Oldest open counts it. */
  createdAt?: string;
  /** When the server last wrote it (ISO): a claim, a progress note, an edit, a completion. What is open in full is read again only when this moves (reread.ts). */
  updatedAt?: string;
  /** The refs its `After:` lines name (order.ts `parseAfter`), upper-cased, then its positions as digits ("1": its epic's first ticket); absent for none. The plan's FLOW draws them. */
  after?: string[];
  /**
   * While approved and kept out of the ready queue by its `After:` lines: the
   * tickets it waits on that are not done, or the ones it can never get past
   * (`blocked`: failed, rejected, named nowhere on the board, or in a cycle).
   * Worked out by the Board model over every ticket on the board (render.ts
   * `boardModel`, with order.ts `orderGate`), not by the read; absent on a
   * ticket an agent can take now.
   */
  waits?: { kind: "held" | "blocked"; refs: string[] };
  /**
   * Its body and result as the task list holds them, when either says
   * "statechart": what the app chart view (appview.ts) composes, with no
   * request of its own. `updatedAt` says how recently a finished one finished.
   */
  chartText?: { body?: string; result?: string; updatedAt?: string };
};

/** One epic with its tickets, by ticket number. */
export type PaneEpicTickets = {
  id: string;
  title: string;
  state: string;
  tickets: PaneTicketRow[];
  /** The first paragraph of the epic's body, clipped, from the epic list board_status read; absent when that list was not read. */
  intro?: string;
  /** How many statecharts the epic's body carries, from the same list; absent for none, or when the list was not read. */
  charts?: number;
  /** Who proposed it ("agent:<name>", "human"), and when (ISO), when the epic list says. */
  proposedBy?: string;
  createdAt?: string;
  /** What the batch delivered, in the words its last worker or the owner wrote (`payload.summary`), from the same list. */
  summary?: string;
  /**
   * When it finished (ISO), as the web's timeline counts it: every ticket
   * finished, the newest update among them; a rejected epic, its own update.
   * Absent while it has open work.
   */
  drainedAt?: string;
  /**
   * A proposed epic's decision hits (its and its tickets' text against the
   * owner's rules), counted from the bodies the board read already holds. Only
   * when the read was asked for them (`decisionCounts`): the snapshot is.
   */
  decisionHits?: { deny: number; ask: number };
};

/** Every ticket on the board: under their epics in board order, and the loose ones. */
export type PaneTickets = {
  /** In the order board_status lists them (oldest first). */
  epics: PaneEpicTickets[];
  /** Tickets with no epic, or whose epic is not on the board, by ticket number. */
  loose: PaneTicketRow[];
};

/** One progress entry on a ticket. */
export type PaneTicketProgress = { at?: string; by?: string; note: string };

/** Why a ticket came back: rejected at the gate, or sent back for rework. */
export type PaneTicketReview = { outcome: string; reason?: string; by?: string; at?: string };

/** A note or roadmap item a ticket links (`linkedIds`), as the ticket read hydrates it. */
export type PaneLinked = { id: string; /** "note" or "roadmap", as the server says. */ kind: string; title?: string; body: string; status?: string };

/**
 * One entry of a ticket's server-owned edit history (`payload.audit`): a
 * content edit (`change` names title and/or body) or a person's state move
 * (`change` is ["state"]). `reverted`: the edit sent approved work back to
 * proposed.
 */
export type PaneAudit = { at?: string; actor?: string; change: string[]; fromState?: string; toState?: string; reverted: boolean; summary?: string };

/** One ticket read in full (`loadTicket`). */
export type PaneTicket = {
  ok: true;
  id: string;
  ticketId?: string;
  title: string;
  state: string;
  body: string;
  /** The `Check:` command in the body (vcs.ts `checkFromBody`). */
  check?: string;
  result?: string;
  /** Newest first. */
  progress: PaneTicketProgress[];
  /** Present when it came back rejected or bounced. */
  review?: PaneTicketReview;
  links: string[];
  epic?: { id: string; title: string };
  requiresApproval?: true;
  /** Who proposed it: the server's own record ("agent:<name>", "human") when it has one, else the label the proposer sent. */
  proposedBy?: string;
  /** Who approved it: "human", "policy:epic", an agent. */
  approvedBy?: string;
  /** Its `linkedIds` name at least one note or item: the ticket-quality contract's "context linked" fact. */
  linksContext?: true;
  /** The notes and roadmap items it links, hydrated by the read; absent when none. */
  linked?: PaneLinked[];
  /** Its edit history, newest first; absent when it has none. */
  audit?: PaneAudit[];
};

/** A ticket that could not be read: the view shows `error`. */
/** `refused`: the server answered 401, 403 or 404, so the same read again answers the same (reread.ts does not repeat it). */
export type PaneTicketError = { ok: false; id: string; error: string; refused?: true };

/** A gateway error that says the server refused the read: the token ran out (401), no access (403), or no such ticket (404). */
const REFUSED_READ = /expired \(401\)|failed: (?:401|403|404)\b|^(?:401|403|404)\b/;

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

/**
 * Where the canvas code came from. `folder`: the board recorded for this folder
 * in folders.json, the newest of `of` boards used from it. `picked`: picked from
 * the board list.
 */
export type PaneCodeSource =
  | { kind: "arg" }
  | { kind: "mcp.json"; file: string }
  | { kind: "folder"; of: number }
  | { kind: "picked" }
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
  /** The pane just switched to this board and its first read is on its way: nothing from the board yet. */
  reading?: boolean;
  waitingOnYou: PaneWaiting;
  working: PaneWorkingRow[];
  epics: PaneEpicRow[];
  /** Every ticket on the board, grouped by epic; empty with no code or when offline. */
  tickets: PaneTickets;
  /** The newest rule fires, oldest first, at most PANE_FIRES_SHOWN. */
  fires: RuleFire[];
  /** The owner's rules and the ones he retired. A rules file that cannot be read is `rules.error`, and in `problems`. */
  rules: PaneRules;
  /** Rules suggested from what the repo the pane runs in already has (suggest.ts), set by the live screen. Absent: none, or not worked out. */
  suggestions?: Suggestion[];
  /** Local files that could not be read (a malformed questions or rules file, a bad .mcp.json). */
  problems: string[];
  /** When this state was read (ISO). */
  readAt: string;
  /** The agents and their facts, for the live screen's Fleet (fleet.ts). Only when the read was asked for them (`fleet`). */
  fleet?: PaneFleet;
  /**
   * The processes `agent_launch` started on this board (launch/spawn.ts
   * `readLaunches`), newest first, set by the live screen. Absent on a board
   * with no launches: the Fleet then draws exactly what it draws without them.
   */
  launches?: Launch[];
  /**
   * Each launched process's usage now, by launch name (room.ts, from
   * launch/status.ts `launchUsage`, the numbers board_status `launched`
   * carries), set by the live screen with `launches`. Absent: none sampled.
   */
  launchUsage?: Record<string, PaneLaunchUsage>;
  /**
   * The machine's room (room.ts `readRoom`): free memory, load per core, live
   * launches against `maxProcesses`. Set by the live screen on a board with
   * launches or a keeper; absent, the Fleet draws no room line.
   */
  room?: PaneRoom;
  /**
   * The board's keeper as keep.json has it (keep/state.ts), set by the live
   * screen where it sets `launches`. Absent on a board with no keep.json: the
   * Fleet then draws exactly what it draws without one (pane/keep.ts).
   */
  keep?: PaneKeep;
  /**
   * The owner's own tasks (`assignee: human`), by ticket number: from the same
   * task list as the agent tickets, and kept out of everything counted for the
   * agents. Absent when the board was not read.
   */
  todos?: PaneTicketRow[];
  /**
   * Why each held-back ticket was held back, by ticket id, worked out again
   * from its text and the local rules (`withHeldReasons`). Absent: not worked
   * out (the card says the ticket asked for approval and shows its body).
   */
  heldReasons?: Record<string, HeldReason[]>;
  /** The main checkout the held reasons were worked out against; absent outside a repo. */
  repoRoot?: string;
  /**
   * The tdmcli running the pane is behind npm's (update-check.ts), set by the
   * live screen: the top line then ends `tdmcli 0.5.4 · 0.5.5 on npm`, dim.
   * Absent: same or newer, or not known.
   */
  update?: UpdateNote;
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
  /** Where `code` came from, when the caller resolved it (resolvePaneStart). Default: `arg`. */
  codeSource?: PaneCodeSource;
  /** Count each proposed epic's decision hits (`decisionHits`) from the bodies the board read holds. No extra request; it reads the rules file. */
  decisionCounts?: boolean;
  /** Read the agent roster too (one request) and the facts the task and epic lists hold, for the live screen's Fleet. */
  fleet?: boolean;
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
 * `mcpServers.tandem.env.TANDEM_CANVAS_CODE`, the entry `tdmcli init`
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
  // The server's held fields (TDM-68), absent from an older server.
  heldMinutes?: number;
  quietMinutes?: number;
  slow?: boolean;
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
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const working = (b.inFlight ?? []).map((t) => {
    // The server's minutes since the claim; an older server sends only the claim's age.
    const held = count(t.heldMinutes) ?? count(t.claimAgeMinutes);
    const quiet = count(t.quietMinutes);
    return {
      taskId: t.id,
      ...(t.ticketId ? { ticketId: t.ticketId } : {}),
      title: t.title ?? "",
      holder: t.claimedBy ?? "agent",
      ...(held !== undefined ? { minutesHeld: held } : {}),
      ...(quiet !== undefined ? { quietMinutes: quiet } : {}),
      ...(t.slow === true ? { slow: true as const } : {}),
      ...(t.lastProgress?.note ? { lastProgress: t.lastProgress.note } : {}),
      stalled: t.staleClaim === true,
    };
  });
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

/**
 * The task list board_status reads (facade.ts `listAgentTasks`): every agent
 * task on the canvas, with its payload. The pane's ticket board and its
 * proposed tickets come from this same answer rather than a second read.
 */
const AGENT_TASKS_PATH = "/api/canvas/actions?type=task&assignee=agent";

/**
 * What the pane asks for in its place: every task, the owner's own todos
 * included, split here (`splitByAssignee`) so board_status still sees exactly
 * the agent list and the todos cost no request of their own.
 */
const ALL_TASKS_PATH = "/api/canvas/actions?type=task";

/**
 * The server's `assignee` filter, client side (store/sqlite/actions.go): an
 * agent task is one whose `payload.assignee` is "agent" or missing (tasks from
 * before the field); a human one says "human". Anything else is in neither,
 * as the server's filter has it. The order is kept.
 */
export function splitByAssignee<T extends { payload?: { assignee?: unknown } }>(rows: T[]): { agent: T[]; human: T[] } {
  const agent: T[] = [];
  const human: T[] = [];
  for (const r of rows) {
    const a = r?.payload?.assignee;
    if (a === undefined || a === null || a === "agent") agent.push(r);
    else if (a === "human") human.push(r);
  }
  return { agent, human };
}

/** The agent roster: who is registered, their role, model and parent, and who holds the queue open. Read only for the Fleet. */
const ROSTER_PATH = "/api/canvas/agents";

/** The epic list board_status reads beside it: each epic's body, proposer and age come from here, at no request of their own. */
const EPICS_PATH = "/api/canvas/actions?type=epic";

/**
 * `gateway`, with every GET answer it gives also kept in `seen` by path. The
 * board read runs board_status through this, so the task list board_status
 * fetched is at hand afterwards without fetching it again. Everything else is
 * the real gateway, called on itself.
 */
function recordingGateway(gateway: Gateway): { gateway: Gateway; seen: Map<string, unknown>; todos: () => TaskListRow[] } {
  const seen = new Map<string, unknown>();
  let human: TaskListRow[] = [];
  const recording = new Proxy(gateway, {
    get(target, prop) {
      if (prop === "get") {
        return async (p: string) => {
          if (p === AGENT_TASKS_PATH) {
            // Every task in one read; board_status is handed the agent ones, as if it had asked for them.
            const all = (await target.get(ALL_TASKS_PATH)) as { actions?: TaskListRow[] } | null;
            const split = splitByAssignee(Array.isArray(all?.actions) ? all.actions : []);
            human = split.human;
            const answer = { ...(all ?? {}), actions: split.agent };
            seen.set(p, answer);
            return answer;
          }
          const answer = await target.get(p);
          seen.set(p, answer);
          return answer;
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { gateway: recording, seen, todos: () => human };
}

/**
 * The board_status answer and the task list it was computed from, connecting
 * the gateway to `code` first if it is not on it. `roster` is the roster
 * answer when board_status read it (it does for a board with a launched
 * process to show), and the key is absent when it did not.
 */
async function readBoard(gateway: Gateway, code: string): Promise<{ board: unknown; tasks: TaskListRow[]; epics: EpicListRow[]; todos: TaskListRow[]; roster?: unknown }> {
  const onCode = () => gateway.isConnected() && gateway.getSession().canvasCode.toUpperCase() === code.toUpperCase();
  const fresh = !onCode();
  if (fresh) await gateway.connectWithCode(code);
  const rec = recordingGateway(gateway);
  let board: unknown;
  try {
    board = await handleFacadeTool(rec.gateway, "board_status", {});
  } catch (err) {
    // A pane that has been open for hours outlives its canvas token: connect
    // again once before calling the board unreachable.
    if (fresh) throw err;
    await gateway.connectWithCode(code);
    board = await handleFacadeTool(rec.gateway, "board_status", {});
  }
  // Should board_status ever stop reading this list, read it here: one more request, never a wrong board.
  const listed = rec.seen.has(AGENT_TASKS_PATH) ? rec.seen.get(AGENT_TASKS_PATH) : await rec.gateway.get(AGENT_TASKS_PATH);
  const tasks = (listed as { actions?: TaskListRow[] } | null)?.actions;
  // The epic list only when board_status read it: an extra request for an intro line is not worth it.
  const epicList = (rec.seen.get(EPICS_PATH) as { actions?: EpicListRow[] } | null | undefined)?.actions;
  return {
    board,
    tasks: Array.isArray(tasks) ? tasks : [],
    epics: Array.isArray(epicList) ? epicList : [],
    todos: rec.todos(),
    ...(rec.seen.has(ROSTER_PATH) ? { roster: rec.seen.get(ROSTER_PATH) } : {}),
  };
}

/** One epic as GET /api/canvas/actions?type=epic lists it, as far as the pane reads it. */
type EpicListRow = {
  id?: string;
  createdAt?: string;
  updatedAt?: string;
  proposedBy?: string;
  authoredBy?: string;
  payload?: { title?: string; body?: string; summary?: string };
};

/** One task as GET /api/canvas/actions lists it, as far as the pane reads it. */
type TaskListRow = {
  id?: string;
  ticketId?: string;
  ticket?: number;
  state?: string;
  result?: string;
  error?: string;
  createdAt?: string;
  updatedAt?: string;
  claimedBy?: string;
  payload?: { title?: string; body?: string; epicId?: string; requiresApproval?: unknown; assignee?: unknown };
};

/**
 * The proposed tickets that are not under a proposed epic, as id, ref and
 * title, in list order. A ticket under an approved epic that is still proposed
 * (one that needs its own approval) is one of these. A ticket assigned to the
 * owner is marked `yours`.
 */
export function proposedTicketsOf(tasks: TaskListRow[], epics: PaneEpicRow[], epicList: EpicListRow[] = []): PaneProposedTicket[] {
  const proposedEpics = new Set(epics.filter((e) => e.state === "proposed").map((e) => e.id));
  const epicTexts = new Map(
    epicList
      .filter((e): e is EpicListRow & { id: string } => typeof e.id === "string")
      .map((e) => [e.id, joinText(e.payload?.title, e.payload?.body)])
  );
  return tasks
    .filter((a) => a.state === "proposed" && typeof a.id === "string" && a.id && !proposedEpics.has(a.payload?.epicId ?? ""))
    .map((a) => ({
      id: a.id as string,
      ...(a.ticketId ? { ticketId: a.ticketId } : {}),
      title: a.payload?.title ?? "",
      ...(typeof a.payload?.body === "string" ? { body: a.payload.body } : {}),
      ...(a.payload?.requiresApproval === true ? { held: true as const } : {}),
      ...(typeof a.payload?.epicId === "string" && a.payload.epicId ? { epicId: a.payload.epicId } : {}),
      ...(a.payload?.requiresApproval === true && epicTexts.get(a.payload?.epicId ?? "") ? { epicText: epicTexts.get(a.payload!.epicId!) } : {}),
      ...(a.payload?.assignee === "human" ? { yours: true as const } : {}),
    }));
}

/** Title and body as the proposal check reads them: the non-blank ones, a line apart. */
const joinText = (...parts: unknown[]) => parts.filter((x): x is string => typeof x === "string" && x.trim() !== "").join("\n");

/**
 * A reason a held ticket waits on, as the pane keeps it: the proposal check's
 * reason, and `epic` when it tripped on the epic's own text, which holds every
 * ticket under it.
 */
export type HeldReason = ProposalReason & { epic?: true };

/** What `withHeldReasons` keeps between reads: per ticket, the text and rules its reasons were worked out from. */
export type HeldCache = Map<string, { key: string; reasons: HeldReason[] }>;

/**
 * The state with each held-back ticket's reasons worked out again
 * (decisions.ts `proposalReasons`, the function the proposal check runs) from
 * its title and body, the rules this state loaded and `repoRoot`. A ticket
 * whose text, the rules and the root are as they were last time takes its
 * reasons from `cache`, so a board read that changed nothing about it costs
 * nothing, and a redraw never runs it. Never throws.
 */
export function withHeldReasons(state: PaneState, repoRoot: string | undefined, cache: HeldCache = new Map()): PaneState {
  const held = (state.waitingOnYou.proposedTickets ?? []).filter((t) => t.held);
  if (!held.length) return state.heldReasons || state.repoRoot ? { ...state, heldReasons: undefined, repoRoot: undefined } : state;
  const rules = state.rules?.rules ?? [];
  const rulesKey = JSON.stringify(rules);
  const out: Record<string, HeldReason[]> = {};
  const reasonsOf = (text: string): ProposalReason[] => {
    try {
      return text ? proposalReasons(text, repoRoot, rules) : [];
    } catch {
      return [];
    }
  };
  for (const t of held) {
    const text = joinText(t.title, t.body);
    // As the proposal check: the epic's own text holds every ticket under it, so its trips are this ticket's too.
    const epicText = t.epicText ?? "";
    const key = `${repoRoot ?? ""}\0${rulesKey}\0${text}\0${epicText}`;
    const hit = cache.get(t.id);
    if (hit?.key === key) {
      out[t.id] = hit.reasons;
      continue;
    }
    const reasons: HeldReason[] = [...reasonsOf(epicText).map((r) => ({ ...r, epic: true as const })), ...reasonsOf(text)];
    cache.set(t.id, { key, reasons });
    out[t.id] = reasons;
  }
  return { ...state, heldReasons: out, ...(repoRoot ? { repoRoot } : { repoRoot: undefined }) };
}

/**
 * The proposed agent tickets that are not under a proposed epic, read on their
 * own: the same tasks board_status counts (`assignee=agent`). The board read
 * no longer needs this (it uses `proposedTicketsOf` on the list it already
 * has); it is kept for a caller that has only the epics. Throws when the read fails.
 */
export async function readProposedTickets(gateway: Gateway, epics: PaneEpicRow[]): Promise<PaneProposedTicket[]> {
  const res = (await gateway.get("/api/canvas/actions?type=task&state=proposed&assignee=agent")) as { actions?: TaskListRow[] };
  return proposedTicketsOf(res.actions ?? [], epics);
}

// ── tickets ─────────────────────────────────────────────────────────────────

/** How long a "Done when" sentence, a check command or a result's first line may be in a board row. */
const ROW_TEXT_CHARS = 300;

/** How long an epic's first paragraph may be in the board state. */
const INTRO_CHARS = 600;

const clip = (s: string, n = ROW_TEXT_CHARS) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The first paragraph of `body` (up to its first blank line), on one line, clipped; undefined when there is none. */
export function firstParagraph(body: string | undefined, n = INTRO_CHARS): string | undefined {
  const para = (body ?? "").trim().split(/\r?\n[ \t]*\r?\n/)[0] ?? "";
  const one = para.replace(/\s+/g, " ").trim();
  return one ? clip(one, n) : undefined;
}

/** The first non-empty line of `text`, clipped; undefined when there is none. */
function firstLine(text: string | undefined): string | undefined {
  const line = (text ?? "").split("\n").find((l) => l.trim());
  return line ? clip(line.trim()) : undefined;
}

/**
 * The body's "Done when" sentence: a line that starts with "Done when", to its
 * end, clipped. A ticket body states its done condition there (the ticket
 * contract); the words quoted inside another line are not it.
 */
export function doneWhenOf(body: string | undefined): string | undefined {
  const m = /^[ \t]*(done when\b[^\n]*)/im.exec(body ?? "");
  return m ? clip(m[1].trim()) : undefined;
}

/**
 * How many statecharts `body` carries (statechart.ts): the one fact a board row
 * keeps of them, so the plan can say a chart is coming before any body is
 * read. A body that never says "statechart" is not parsed.
 */
export function chartCount(body: string | undefined): number {
  return body && /state[\s-]?chart/i.test(body) ? parseStatecharts(body).length : 0;
}

/**
 * A finished ticket's planned charts against the ones its result states, in
 * one word (statechart.ts `builtVerdict`); undefined when the body plans none.
 * What the result states is the agent's own account: no code is read.
 */
export function builtOf(body: string | undefined, result: string | undefined): PaneTicketRow["built"] {
  const planned = body && /state[\s-]?chart/i.test(body) ? parseStatecharts(body) : [];
  return planned.length ? builtVerdict(pairStatecharts(planned, parseStatecharts(result))) : undefined;
}

/** The body has no check the gate reads, but has a backticked `Check:` that does not start its line. */
export function checkNotOnOwnLine(body: string | undefined): boolean {
  return checkFromBody(body) === undefined && /\bcheck:\s*`[^`\n]+`/i.test(body ?? "");
}

/** The ticket's number, for ordering: `ticket`, else the digits of its ref; none sorts last. */
function ticketNumber(t: TaskListRow): number {
  if (typeof t.ticket === "number") return t.ticket;
  const m = /(\d+)$/.exec(t.ticketId ?? "");
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
}

/** By ticket number; the unnumbered after, oldest first. Stable. */
function byTicket(a: TaskListRow, b: TaskListRow): number {
  const na = ticketNumber(a);
  const nb = ticketNumber(b);
  if (na !== nb) return na < nb ? -1 : 1;
  return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
}

/** One task as a board row. Holder, minutes and stalled come from `working`, the board_status in-flight rows. */
function ticketRowOf(t: TaskListRow & { id: string }, working: Map<string, PaneWorkingRow>): PaneTicketRow {
  const state = typeof t.state === "string" ? t.state : "";
  const held = state === "executing" ? working.get(t.id) : undefined;
  const doneWhen = doneWhenOf(t.payload?.body);
  const check = checkFromBody(t.payload?.body);
  const resultLine = state === "done" ? firstLine(t.result) : undefined;
  const stopped = state === "failed" ? quietStopOf(t.error) : undefined;
  const charts = chartCount(t.payload?.body);
  const built = state === "done" && charts ? builtOf(t.payload?.body, t.result) : undefined;
  const parsed = parseAfter(t.payload?.body);
  const after = parsed ? [...parsed.refs, ...parsed.positions.map(String)] : undefined;
  const said = (x: string | undefined) => !!x && /state[\s-]?chart/i.test(x);
  const chartText =
    said(t.payload?.body) || said(t.result)
      ? { ...(t.payload?.body ? { body: t.payload.body } : {}), ...(t.result ? { result: t.result } : {}), ...(text(t.updatedAt) ? { updatedAt: t.updatedAt } : {}) }
      : undefined;
  return {
    id: t.id,
    ...(t.ticketId ? { ticketId: t.ticketId } : {}),
    title: t.payload?.title ?? "",
    state,
    ...(t.payload?.epicId ? { epicId: t.payload.epicId } : {}),
    ...(t.payload?.requiresApproval === true ? { requiresApproval: true as const } : {}),
    ...(state === "executing"
      ? {
          holder: held?.holder ?? "agent",
          ...(held?.minutesHeld !== undefined ? { minutesHeld: held.minutesHeld } : {}),
          stalled: held?.stalled === true,
        }
      : {}),
    hasCheck: check !== undefined,
    ...(check ? { check: clip(check) } : {}),
    ...(doneWhen ? { doneWhen } : {}),
    ...(charts ? { charts } : {}),
    ...(resultLine ? { resultLine } : {}),
    ...(stopped ? { stopped } : {}),
    ...(built ? { built } : {}),
    ...(check === undefined && checkNotOnOwnLine(t.payload?.body) ? { checkNotOwnLine: true as const } : {}),
    ...(text(t.createdAt) ? { createdAt: t.createdAt } : {}),
    ...(text(t.updatedAt) ? { updatedAt: t.updatedAt } : {}),
    ...(after?.length ? { after } : {}),
    ...(chartText ? { chartText } : {}),
  };
}

/** Ticket states no one works again. */
const TERMINAL = new Set(["done", "rejected", "failed"]);

/**
 * When an epic finished, as the web's timeline (summaryDerive `epicTimeline`)
 * counts it: with tickets, all finished, the newest update among them; a
 * rejected epic, its own update. Undefined while any ticket is open.
 */
function drainedAtOf(state: string, epicUpdatedAt: string | undefined, tasks: TaskListRow[]): string | undefined {
  if (tasks.length && tasks.every((t) => TERMINAL.has(t.state ?? ""))) {
    const newest = Math.max(...tasks.map((t) => Date.parse(t.updatedAt ?? "")).filter(Number.isFinite));
    return Number.isFinite(newest) ? new Date(newest).toISOString() : undefined;
  }
  return state === "rejected" ? text(epicUpdatedAt) : undefined;
}

/**
 * Every ticket in `tasks`, under its epic in `epics` order, by ticket number;
 * the loose ones apart. A ticket whose epic is not in `epics` is loose, never dropped.
 */
export function ticketsOf(tasks: TaskListRow[], epics: PaneEpicRow[], working: PaneWorkingRow[], epicList: EpicListRow[] = []): PaneTickets {
  const held = new Map(working.map((w) => [w.taskId, w]));
  const under = new Map<string, PaneTicketRow[]>(epics.map((e) => [e.id, []]));
  const rawUnder = new Map<string, TaskListRow[]>(epics.map((e) => [e.id, []]));
  const loose: PaneTicketRow[] = [];
  const rows = tasks.filter((t): t is TaskListRow & { id: string } => typeof t.id === "string" && t.id !== "");
  for (const t of [...rows].sort(byTicket)) {
    const row = ticketRowOf(t, held);
    const list = row.epicId ? under.get(row.epicId) : undefined;
    (list ?? loose).push(row);
    if (list) rawUnder.get(row.epicId!)!.push(t);
  }
  const listed = new Map(epicList.filter((e) => typeof e.id === "string").map((e) => [e.id as string, e]));
  return {
    epics: epics.map((e) => {
      const l = listed.get(e.id);
      const intro = firstParagraph(l?.payload?.body);
      const charts = chartCount(l?.payload?.body);
      const proposedBy = text(l?.authoredBy) ?? text(l?.proposedBy);
      const createdAt = text(l?.createdAt);
      const summary = text(l?.payload?.summary?.trim());
      const drainedAt = drainedAtOf(e.state, l?.updatedAt, rawUnder.get(e.id) ?? []);
      return {
        id: e.id,
        title: e.title,
        state: e.state,
        tickets: under.get(e.id) ?? [],
        ...(intro ? { intro } : {}),
        ...(charts ? { charts } : {}),
        ...(proposedBy ? { proposedBy } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(summary ? { summary } : {}),
        ...(drainedAt ? { drainedAt } : {}),
      };
    }),
    loose,
  };
}

/**
 * The owner's own tasks as board rows, by ticket number. Not in board_status's
 * in-flight list, so one he started takes its holder from the task itself.
 */
export function todosOf(tasks: TaskListRow[]): PaneTicketRow[] {
  const rows = tasks.filter((t): t is TaskListRow & { id: string } => typeof t.id === "string" && t.id !== "");
  return [...rows].sort(byTicket).map((t) => {
    const row = ticketRowOf(t, new Map());
    return row.state === "executing" ? { ...row, holder: t.claimedBy || "human" } : row;
  });
}

/** What GET /api/canvas/actions/{id} answers, as far as the full ticket view reads it. */
type TicketAnswer = {
  action?: TaskListRow & {
    proposedBy?: string;
    authoredBy?: string;
    approvedBy?: string;
    payload?: { progress?: unknown; links?: unknown; linkedIds?: unknown; audit?: unknown };
  };
  linked?: unknown;
  epic?: { id?: string; title?: string };
  review?: { outcome?: string; reason?: string; by?: string; at?: string };
};

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/**
 * One ticket in full, by uuid or ticket ref ("TDM-31"): one read of
 * GET /api/canvas/actions/{id}, the read task_get makes. The gateway must
 * already be on the canvas (the board read connects it). Never throws: a
 * failed read is a `PaneTicketError` naming why.
 */
export async function loadTicket(gateway: Gateway, id: string): Promise<PaneTicket | PaneTicketError> {
  let got: TicketAnswer;
  try {
    got = (await gateway.get(`/api/canvas/actions/${encodeURIComponent(id)}`)) as TicketAnswer;
  } catch (err) {
    const error = (err as Error).message;
    return { ok: false, id, error, ...(REFUSED_READ.test(error) ? { refused: true as const } : {}) };
  }
  const a = got?.action;
  if (!a || typeof a.id !== "string") return { ok: false, id, error: "The server answered with no ticket." };
  const body = a.payload?.body ?? "";
  const check = checkFromBody(body);
  const raw = Array.isArray(a.payload?.progress) ? (a.payload.progress as { at?: unknown; agent?: unknown; note?: unknown }[]) : [];
  const progress: PaneTicketProgress[] = [];
  for (const p of raw) {
    const note = text(p?.note);
    if (!note) continue;
    const at = text(p.at);
    const by = text(p.agent);
    progress.unshift({ ...(at ? { at } : {}), ...(by ? { by } : {}), note });
  }
  const links = Array.isArray(a.payload?.links) ? (a.payload.links as unknown[]).filter((l): l is string => typeof l === "string" && l !== "") : [];
  const r = got.review;
  const review: PaneTicketReview | undefined = r && text(r.outcome)
    ? { outcome: r.outcome as string, ...(text(r.reason) ? { reason: r.reason } : {}), ...(text(r.by) ? { by: r.by } : {}), ...(text(r.at) ? { at: r.at } : {}) }
    : undefined;
  const epicId = text(got.epic?.id) ?? text(a.payload?.epicId);
  const proposedBy = text(a.authoredBy) ?? text(a.proposedBy);
  const approvedBy = text(a.approvedBy);
  const result = text(a.result);
  const linked = linkedOf(got.linked);
  const audit = auditOf(a.payload?.audit);
  return {
    ok: true,
    id: a.id,
    ...(a.ticketId ? { ticketId: a.ticketId } : {}),
    title: a.payload?.title ?? "",
    state: typeof a.state === "string" ? a.state : "",
    body,
    ...(check ? { check } : {}),
    ...(result ? { result } : {}),
    progress,
    ...(review ? { review } : {}),
    links,
    ...(epicId ? { epic: { id: epicId, title: got.epic?.title ?? "" } } : {}),
    ...(a.payload?.requiresApproval === true ? { requiresApproval: true as const } : {}),
    ...(proposedBy ? { proposedBy } : {}),
    ...(approvedBy ? { approvedBy } : {}),
    ...(linksContext(a.payload?.linkedIds) ? { linksContext: true as const } : {}),
    ...(linked.length ? { linked } : {}),
    ...(audit.length ? { audit } : {}),
  };
}

/** The read's `linked` list: each item with an id and a kind, in the order the server gave them. */
function linkedOf(raw: unknown): PaneLinked[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((l: { id?: unknown; kind?: unknown; title?: unknown; body?: unknown; status?: unknown }) => {
    const id = text(l?.id);
    const kind = text(l?.kind);
    if (!id || !kind) return [];
    const title = text(l.title);
    const status = text(l.status);
    return [{ id, kind, ...(title ? { title } : {}), body: typeof l.body === "string" ? l.body : "", ...(status ? { status } : {}) }];
  });
}

/** `payload.audit`, newest first (the server appends). An entry with no change, summary or time is left out. */
function auditOf(raw: unknown): PaneAudit[] {
  if (!Array.isArray(raw)) return [];
  const out: PaneAudit[] = [];
  for (const e of raw as { at?: unknown; actor?: unknown; change?: unknown; fromState?: unknown; toState?: unknown; reverted?: unknown; summary?: unknown }[]) {
    if (!e || typeof e !== "object") continue;
    const change = Array.isArray(e.change) ? e.change.filter((c): c is string => typeof c === "string" && c !== "") : [];
    const at = text(e.at);
    const summary = text(e.summary);
    if (!change.length && !summary && !at) continue;
    const actor = text(e.actor);
    const fromState = text(e.fromState);
    const toState = text(e.toState);
    out.unshift({
      ...(at ? { at } : {}),
      ...(actor ? { actor } : {}),
      change,
      ...(fromState ? { fromState } : {}),
      ...(toState ? { toState } : {}),
      reverted: e.reverted === true,
      ...(summary ? { summary } : {}),
    });
  }
  return out;
}

/** A payload's `linkedIds` names at least one thing. */
const linksContext = (ids: unknown) => Array.isArray(ids) && ids.length > 0;

// ── a plan: a proposed epic read whole ──────────────────────────────────────
//
// The board state carries no bodies (it is rebuilt on every change). A plan
// needs them once: for the decisions in it, and for its tickets in full. So
// `loadPlan` reads the epic and each of its tickets, one request each, in
// parallel, and only for the one epic whose plan is open. `planDecisions` runs
// the owner's rules over that text (vcs.ts `vcsProposalCheck`): local only, so
// it runs again when the rules change, with no request.

/** The epic itself, read whole. */
export type PlanEpicRead =
  | { ok: true; id: string; title: string; state: string; body: string; proposedBy?: string; createdAt?: string; /** The epic's own `linkedIds` name something: context linked once for every ticket. */ linksContext?: true }
  | { ok: false; id: string; error: string };

/** What opening a plan reads: the epic, and each ticket by id. */
export type PlanRead = { epic: PlanEpicRead; tickets: Record<string, PaneTicket | PaneTicketError> };

/**
 * One reason in the plan's text that would hold a ticket back: a hit of the
 * owner's rules, or a built-in detector's finding (decisions.ts
 * `proposalReasons`). `taskId` names the ticket; `epic` the epic's own text.
 */
export type PlanHit = {
  verdict: Verdict;
  /** A rule's hit, or a detector's finding. Absent: a rule (older callers). */
  source?: "rule" | "detector";
  /** The rule's match kind, or the detector (`dependency`, `datastore`, `env`). */
  kind?: string;
  /** The rule's id; for a detector, the rule that settles it, when one does. */
  ruleId?: string;
  /** The rule's sentence; absent for a detector finding no rule names. */
  say?: string;
  /** One plain sentence for the owner. */
  reason?: string;
  /** What in the text it caught: "@anthropic-ai/sdk". */
  found: string;
  /** The line of the text it was found in (an excerpt). */
  text: string;
  taskId?: string;
  epic?: true;
};

/** The decisions in a plan: the hits, deny first, then ask, each in text order. `error`: the rules file cannot be read. */
export type PlanDecisions = {
  hits: PlanHit[];
  error?: string;
  /** The epic's own text tripped: the epic and every ticket under it wait on it (vcs.ts `ProposalCheck.epicHeld`). */
  epicHeld?: true;
};

/** The text a plan's decisions are read from. */
export type PlanText = { epic?: { title?: string; body?: string }; tickets: { id: string; title?: string; body?: string }[] };

/**
 * The epic and every one of `ticketIds`, one request each, all at once. Never
 * throws: a read that fails is an error entry for that one.
 */
export async function loadPlan(gateway: Gateway, epicId: string, ticketIds: string[]): Promise<PlanRead> {
  const readEpic = async (): Promise<PlanEpicRead> => {
    try {
      const got = (await gateway.get(`/api/canvas/actions/${encodeURIComponent(epicId)}`)) as { action?: EpicListRow & { state?: string; type?: string; payload?: { linkedIds?: unknown } } };
      const a = got?.action;
      if (!a || typeof a.id !== "string") return { ok: false, id: epicId, error: "The server answered with no epic." };
      const proposedBy = text(a.authoredBy) ?? text(a.proposedBy);
      const createdAt = text(a.createdAt);
      return {
        ok: true,
        id: a.id,
        title: a.payload?.title ?? "",
        state: typeof a.state === "string" ? a.state : "",
        body: a.payload?.body ?? "",
        ...(proposedBy ? { proposedBy } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(linksContext(a.payload?.linkedIds) ? { linksContext: true as const } : {}),
      };
    } catch (err) {
      return { ok: false, id: epicId, error: (err as Error).message };
    }
  };
  const [epic, ...reads] = await Promise.all([readEpic(), ...ticketIds.map((id) => loadTicket(gateway, id))]);
  const tickets: PlanRead["tickets"] = {};
  ticketIds.forEach((id, i) => (tickets[id] = reads[i]));
  return { epic, tickets };
}

/**
 * The owner's rules over a plan's text: the epic's title and body, and each
 * ticket's. Never throws: a rules file that cannot be read is `error`. No hit
 * (and no rules file) is an empty list.
 */
export async function planDecisions(plan: PlanText, env: Env = process.env): Promise<PlanDecisions> {
  const checked = await vcsProposalCheck({ tickets: plan.tickets.map((t) => ({ title: t.title, body: t.body })), ...(plan.epic ? { epic: plan.epic } : {}) }, env);
  if (!checked) return { hits: [] };
  // Every reason the proposal check holds a ticket back for: the owner's rules and the built-in detectors.
  const hits: PlanHit[] = checked.warnings.map((w) => {
    const taskId = w.index !== undefined ? plan.tickets[w.index]?.id : undefined;
    return {
      verdict: w.verdict,
      source: w.source,
      kind: w.kind,
      ...(w.ruleId ? { ruleId: w.ruleId } : {}),
      ...(w.say ? { say: w.say } : {}),
      reason: w.reason,
      found: w.found,
      text: w.text,
      ...(taskId ? { taskId } : {}),
      ...(w.epic ? { epic: true as const } : {}),
    };
  });
  // Deny first, then ask; the sort is stable, so each keeps its text order.
  hits.sort((a, b) => VERDICTS.indexOf(a.verdict) - VERDICTS.indexOf(b.verdict));
  return { hits, ...(checked.error ? { error: checked.error.error } : {}), ...(checked.epicHeld ? { epicHeld: true as const } : {}) };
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
  /** Switched to and not read yet (`switchedBoard`). */
  reading?: boolean;
  working: PaneWorkingRow[];
  epics: PaneEpicRow[];
  tickets: PaneTickets;
  proposedEpics: number;
  proposedTasks: number;
  proposedTickets?: PaneProposedTicket[];
  /** A `.mcp.json` that is not JSON. */
  problems: string[];
  readAt: string;
  /** Read when asked (`LoadPaneStateOptions.fleet`). */
  fleet?: PaneFleet;
  /** The owner's own tasks, from the same task list; absent until the board is read. */
  todos?: PaneTicketRow[];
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
  if (rules.proposedError) problems.push(rules.proposedError);
  return { questions, fires, rules, problems, readAt: new Date().toISOString() };
}

/** Which canvas: `code` if given, else the nearest `.mcp.json`'s. Synchronous, reads no server. */
export function resolvePaneCode(opts: { code?: string; cwd?: string; codeSource?: PaneCodeSource }): { code: string | null; codeSource: PaneCodeSource; problems: string[] } {
  const problems: string[] = [];
  const given = opts.code?.trim();
  if (given) return { code: given.toUpperCase(), codeSource: opts.codeSource ?? { kind: "arg" }, problems };
  const found = findCanvasCode(opts.cwd ?? process.cwd(), problems);
  return found ? { code: found.code, codeSource: { kind: "mcp.json", file: found.file }, problems } : { code: null, codeSource: { kind: "none" }, problems };
}

/** The board half before (or without) any server read: the code, nothing from the board. */
export function emptyPaneBoard(resolved: { code: string | null; codeSource: PaneCodeSource; problems: string[] }): PaneBoard {
  return { ...resolved, canvas: null, offline: false, working: [], epics: [], tickets: { epics: [], loose: [] }, proposedEpics: 0, proposedTasks: 0, readAt: new Date().toISOString() };
}

/** One read of the board half. Never throws: a board that cannot be read sets `offline`. */
export async function loadPaneBoard(opts: LoadPaneStateOptions): Promise<PaneBoard> {
  const out = emptyPaneBoard(resolvePaneCode(opts));
  if (!out.code) return out;
  let read: Awaited<ReturnType<typeof readBoard>>;
  try {
    read = await readBoard(opts.gateway, out.code);
  } catch (err) {
    out.offline = true;
    out.boardError = (err as Error).message;
    return out;
  }
  const board = mapBoardAnswer(read.board);
  out.canvas = board.canvas;
  out.working = board.working;
  out.epics = board.epics;
  out.proposedEpics = board.proposedEpics;
  out.proposedTasks = board.proposedTasks;
  // Both from the task list board_status itself read: no request of their own.
  // The proposed tickets' ids are what lets the pane approve one.
  out.tickets = ticketsOf(read.tasks, board.epics, board.working, read.epics);
  // A proposed ticket assigned to the owner is one an agent proposed for him (his own are born approved): it waits
  // for his approval too, so it is listed with the agents', after them. Every other count leaves his todos out.
  out.proposedTickets = proposedTicketsOf([...read.tasks, ...read.todos], board.epics, read.epics);
  // The owner's own: split from the same list, so no request of their own, and never in the counts above.
  out.todos = todosOf(read.todos);
  if (opts.decisionCounts) await countDecisions(out.tickets, read, opts.env ?? process.env);
  if (opts.fleet) {
    // The one request the Fleet adds, and not even that when board_status already read the roster for its `launched`
    // block: that answer is used again. A server without the roster (or a failed read) still gives the facts the lists hold.
    const roster = "roster" in read ? read.roster : await opts.gateway.get(ROSTER_PATH).catch(() => null);
    out.fleet = fleetOf(roster, read.tasks, read.epics);
  }
  return out;
}

/** Each proposed epic's decision hits, from the bodies `read` holds: no request, one rules read per proposed epic. */
async function countDecisions(tickets: PaneTickets, read: { tasks: TaskListRow[]; epics: EpicListRow[] }, env: Env): Promise<void> {
  for (const e of tickets.epics) {
    if (e.state !== "proposed") continue;
    const own = read.epics.find((x) => x.id === e.id)?.payload;
    const mine = read.tasks.filter((t) => t.payload?.epicId === e.id && typeof t.id === "string");
    const found = await planDecisions(
      { epic: { title: own?.title ?? e.title, body: own?.body ?? "" }, tickets: mine.map((t) => ({ id: t.id as string, title: t.payload?.title, body: t.payload?.body })) },
      env
    );
    if (found.error) continue;
    e.decisionHits = { deny: found.hits.filter((h) => h.verdict === "deny").length, ask: found.hits.filter((h) => h.verdict === "ask").length };
  }
}

/** The two halves as one state. `readAt` is the newer of the two reads. */
export function mergePaneState(local: PaneLocal, board: PaneBoard): PaneState {
  return {
    canvas: board.canvas,
    code: board.code,
    codeSource: board.codeSource,
    offline: board.offline,
    ...(board.boardError !== undefined ? { boardError: board.boardError } : {}),
    ...(board.reading ? { reading: true } : {}),
    waitingOnYou: {
      questions: local.questions,
      proposedEpics: board.proposedEpics,
      proposedTasks: board.proposedTasks,
      ...(board.proposedTickets ? { proposedTickets: board.proposedTickets } : {}),
    },
    working: board.working,
    epics: board.epics,
    tickets: board.tickets,
    fires: local.fires,
    rules: local.rules,
    problems: [...local.problems, ...board.problems],
    readAt: local.readAt > board.readAt ? local.readAt : board.readAt,
    ...(board.fleet ? { fleet: board.fleet } : {}),
    ...(board.todos ? { todos: board.todos } : {}),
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

// ── the boards on this server ──────────────────────────────────────────────

/** One board as the server lists it to its owner: what the board list shows. */
export type PaneBoardEntry = {
  code: string;
  name: string;
  /** When anything on it last changed (ISO), when the server says. */
  updatedAt?: string;
  /** When it was made (ISO), when the server says. */
  createdAt?: string;
  /** Its approval policy as the server names it (`strict`, `epic`, `auto`, `peer`); an empty one is `epic`. Absent: the server did not say. */
  approvalPolicy?: string;
};

/**
 * What reading the board list came to. `onTheWeb`: the server is not in local
 * mode, or refused the list: the boards are on the web page, and the pane
 * offers nothing.
 */
export type PaneBoardList = { ok: true; boards: PaneBoardEntry[] } | { ok: false; onTheWeb: boolean; why: string };

/** The web dashboard's read (apps/web/src/lib/api.ts `listMyCanvases`): the owner's boards, newest-changed first. */
export const BOARD_LIST_PATH = "/api/me/canvases";
/** The page loaded for the owner cookie: the dashboard, the page that lists boards on the web. */
export const BOARD_LIST_PAGE = "/";

/**
 * The boards on the server, as its local owner: `/api/config` read now (it
 * must say `local: true`, else no other request), the dashboard page for the
 * owner cookie, then `GET /api/me/canvases` with that cookie alone. No canvas
 * token, no agent header, no request per board. The cookie is held for this
 * one call (approve.ts `ownerGet`). Names and codes come back with control
 * characters taken out. Never throws.
 */
export async function loadBoardList(opts: { apiUrl: string; timeoutMs?: number }): Promise<PaneBoardList> {
  const call = await ownerGet(BOARD_LIST_PATH, { apiUrl: opts.apiUrl, page: BOARD_LIST_PAGE, onTheWeb: "boards are listed on the web page", ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
  if (!call.ok) return { ok: false, onTheWeb: call.onTheWeb, why: call.refused };
  if (!call.res.ok) return { ok: false, onTheWeb: true, why: `the server refused the list (${await serverReason(call.res)}): boards are listed on the web page` };
  let body: unknown;
  try {
    body = await call.res.json();
  } catch {
    return { ok: false, onTheWeb: false, why: "the server's answer was not a list of boards" };
  }
  if (!Array.isArray(body)) return { ok: false, onTheWeb: false, why: "the server's answer was not a list of boards" };
  const boards: PaneBoardEntry[] = [];
  for (const raw of body) {
    const c = raw as { code?: unknown; name?: unknown; updatedAt?: unknown; createdAt?: unknown; approvalPolicy?: unknown } | null;
    const code = typeof c?.code === "string" ? plain(c.code) : "";
    if (!code) continue;
    const time = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : undefined);
    const updated = time(c?.updatedAt);
    const created = time(c?.createdAt);
    const policy = typeof c?.approvalPolicy === "string" ? plain(c.approvalPolicy).slice(0, 20) : undefined;
    boards.push({
      code,
      name: typeof c?.name === "string" ? plain(c.name) : "",
      ...(updated ? { updatedAt: updated } : {}),
      ...(created ? { createdAt: created } : {}),
      ...(policy !== undefined ? { approvalPolicy: policy } : {}),
    });
  }
  return { ok: true, boards };
}

/**
 * The board half right after a switch to `canvas`, before its first read:
 * its name and code, nothing from the board, `reading`. What was on the
 * board before is not carried over.
 */
export function switchedBoard(canvas: PaneCanvas): PaneBoard {
  return { ...emptyPaneBoard({ code: canvas.code, codeSource: { kind: "picked" }, problems: [] }), canvas, reading: true };
}

const DID_NOT_ANSWER = "the server did not answer";

/** Why connecting to a board for a switch failed, in plain words for the footer. */
function switchRefusal(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/^This canvas is private/.test(msg)) return "the board is private";
  const m = /^Auth failed \((\d+)\)/.exec(msg);
  if (m && m[1] === "404") return "the server has no board with that code";
  if (m) return `the server refused it (HTTP ${m[1]})`;
  if (/fetch failed|ECONNREFUSED|timed out|aborted/i.test(msg)) return DID_NOT_ANSWER;
  return plain(msg.split(/(?<=\.)\s/)[0] ?? msg);
}

/**
 * Connect the gateway to `code` for a switch: one `POST /api/mcp/auth`, the
 * call every board read starts with. On success, the new board's placeholder
 * (`switchedBoard`, named as the server names it); on failure, why, and the
 * gateway is still on the board it was on (a failed connect changes nothing).
 * Writes nothing: `.mcp.json` is not touched. Never throws.
 */
export async function connectForSwitch(gateway: Gateway, code: string): Promise<{ ok: true; board: PaneBoard } | { ok: false; why: string }> {
  try {
    const s = await gateway.connectWithCode(code);
    return { ok: true, board: switchedBoard({ name: s.canvasName, code: s.canvasCode, url: "" }) };
  } catch (err) {
    return { ok: false, why: switchRefusal(err) };
  }
}

// ── which board the pane starts on ────────────────────────────────────────

/**
 * Which board, without a server read: `--code`, else the nearest `.mcp.json`'s,
 * else this folder's newest board (folders.json: its own first, then those of
 * the folders above it up to its workspace, folders.ts `boardsForFolder`), with
 * every board that is this folder's. What `--once` and `--line` use: they never open a list.
 */
export function resolvePaneCodeSync(opts: { code?: string; cwd: string; env: Env }): {
  code: string | null;
  codeSource: PaneCodeSource;
  problems: string[];
  folderBoards: FolderBoard[];
} {
  const resolved = resolvePaneCode(opts);
  const folderBoards = boardsForFolder(opts.cwd, opts.env);
  if (resolved.code || !folderBoards.length) return { ...resolved, folderBoards };
  return { ...resolved, code: folderBoards[0].code.toUpperCase(), codeSource: { kind: "folder", of: folderBoards.length }, folderBoards };
}

/** What the live pane opens on. */
export type PaneStart =
  | { kind: "board"; code: string; codeSource: PaneCodeSource; folderBoards: FolderBoard[] }
  /** No single board: the list was read (this folder's boards, `folder`, or every board, `all`); the live pane opens at home. `why`: a one-line reason for the footer. */
  | { kind: "list"; scope: "folder" | "all"; read: PaneBoardList; folderBoards: FolderBoard[]; why?: string }
  /** No board, and no list to offer (the server is down or not in local mode): the local-only screen. */
  | { kind: "none"; folderBoards: FolderBoard[]; why?: string; answered?: boolean };

/**
 * Which board the live pane starts on. `--code` or a `.mcp.json` code opens that
 * board with no other read. Else this folder's boards decide (folders.ts
 * `boardsForFolder`: those used from it, then those used from the folders above
 * it up to its workspace):
 *
 *   - one: it opens, once the server confirms it has it (`connect`). A server
 *     that answers it has no such board gets the list of every board, with the
 *     reason. A server that does not answer opens it anyway: it reads as
 *     offline until the server is back.
 *   - several: the list of this folder's boards, its own first. Where the list
 *     cannot be read, the newest opens, as `--once` does.
 *   - none: the list of every board on the server.
 *
 * Where the list cannot be read (not local mode, or down), the local-only
 * screen. Never throws.
 */
export async function resolvePaneStart(opts: {
  code?: string;
  cwd: string;
  env: Env;
  /** Connect to a board by code (Gateway.connectWithCode): throws when the server refuses or does not answer. */
  connect: (code: string) => Promise<unknown>;
  /** The board list (loadBoardList). */
  listBoards: () => Promise<PaneBoardList>;
}): Promise<PaneStart> {
  const sync = resolvePaneCodeSync(opts);
  const { folderBoards } = sync;
  if (sync.code && sync.codeSource.kind !== "folder") return { kind: "board", code: sync.code, codeSource: sync.codeSource, folderBoards };
  const listAll = async (why?: string): Promise<PaneStart> => {
    const read = await opts.listBoards().catch((): PaneBoardList => ({ ok: false, onTheWeb: false, why: DID_NOT_ANSWER }));
    // `answered`: the server answered but is not in local mode (home says so, not offline).
    return read.ok
      ? { kind: "list", scope: "all", read, folderBoards, ...(why ? { why } : {}) }
      : { kind: "none", folderBoards, ...(why ? { why } : {}), ...(read.onTheWeb ? { answered: true } : {}) };
  };
  if (folderBoards.length === 1) {
    const only = folderBoards[0];
    const code = only.code.toUpperCase();
    try {
      await opts.connect(code);
    } catch (err) {
      const why = switchRefusal(err);
      if (why !== DID_NOT_ANSWER) return listAll(`Not opened ${plain(only.name) || code}, this folder's board: ${why}.`);
    }
    return { kind: "board", code, codeSource: { kind: "folder", of: 1 }, folderBoards };
  }
  if (folderBoards.length > 1) {
    const read = await opts.listBoards().catch((): PaneBoardList => ({ ok: false, onTheWeb: false, why: DID_NOT_ANSWER }));
    if (!read.ok) return { kind: "board", code: sync.code!, codeSource: sync.codeSource, folderBoards };
    const known = new Set(read.boards.map((b) => b.code.toUpperCase()));
    if (!folderBoards.some((b) => known.has(b.code.toUpperCase()))) {
      return { kind: "list", scope: "all", read, folderBoards, why: "None of the boards used from this folder is on this server." };
    }
    return { kind: "list", scope: "folder", read, folderBoards };
  }
  return listAll();
}
