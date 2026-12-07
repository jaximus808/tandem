/**
 * The live screen's Fleet: one card per agent, its board calls one per line,
 * newest at the bottom, the planner's card wide on the left.
 *
 * What a card can show is what the server records, and nothing else:
 *
 *   - the roster (GET /api/canvas/agents): name, id, role, model, parent,
 *     when it registered, its newest provable activity, and whether it holds
 *     the queue long poll open right now (`waiting`);
 *   - the facts on each task and epic row the board read already holds (the
 *     same columns the server's own activity feed is derived from): proposed,
 *     approved while still approved, rejected, claimed (the claim record's
 *     start, which heartbeats do not move), completed with its result or error,
 *     and every progress note with who wrote it;
 *   - the websocket's lifecycle `activity` messages, applied as they come:
 *     the same verbs, plus the ones no row keeps (contended, claim_expired,
 *     reworked, released, requeued).
 *
 * Each fact is drawn as the call that made it (`task_claim TDM-33`, `└
 * claimed`). Calls that change nothing on the board (queue_next, board_status,
 * context_get, task_get) leave no fact with a name on it, so no card shows them.
 *
 * Pure functions, and a small log (`createFleetLog`) that remembers when each
 * fact first reached the screen, so a new line can enter bright and settle.
 *
 * Launched processes (`state.launches`, the rows of launch/spawn.ts): the
 * process `agent_launch` started for an agent is named in the bottom border of
 * that agent's card, with its harness and whether it is alive or how it ended.
 * One with no card (still starting, it ended before it registered, or no agent
 * is provably its own) is one row under the cards (`launchViews`). A board
 * with no launches draws exactly what it drew before they existed. Which agent
 * a process is, and what is wrong with it, is launch/status.ts's rule
 * (`launchStandings`), the one board_status answers from too.
 *
 * The keeper (`state.keep`, keep.json): one line at the top of the section and
 * one red row under it per ticket it gave up on, drawn by keep.ts and put
 * above the cards here (`renderFleet`). A board with no keeper draws exactly
 * what it drew before the keeper existed.
 */
import type { Launch } from "../launch/spawn.js";
import { agentNamer, launchStandings, type LaunchBoard } from "../launch/status.js";
import { keepPicks, renderKeep, type FleetPickKeeper } from "./keep.js";
import { nearLimit, paintUsage, roomTexts, usageWords, type PaneLaunchUsage } from "./room.js";
import { quietStopOf, type PaneState, type PaneTicketRow, type PaneWorkingRow } from "./state.js";
import { agentTone, box, dot, fit, joinColumns, padTo, visibleWidth, type Paint, type Tone } from "./theme.js";

/** An agent counts as active for this long after its newest fact (the web Fleet view's window). */
export const FLEET_ACTIVE_MS = 30 * 60_000;
/** A new line is drawn bright for this long, then settles. */
export const FLEET_SETTLE_MS = 1500;
/** The animation frame: 8 a second at most. */
export const FLEET_FRAME_MS = 125;
/** From this many columns: the planner's card wide on the left, the others in a grid beside it. */
export const FLEET_WIDE_MIN = 100;
/** Event rows in a card: in the grid, and stacked under FLEET_WIDE_MIN columns. */
export const FLEET_BODY_ROWS = 4;
export const FLEET_STACKED_ROWS = 3;
/** Taking the screen (Fleet focused), a card grows to at most this many rows. */
const FLEET_FILL_ROWS = 12;
/** A socket fact and a read fact are the same one when they agree within this. */
const FLEET_MATCH_MS = 15_000;
/** Socket-only facts kept at most. */
const FLEET_LIVE_KEEP = 200;
/** Facts drawn per card at most (the rest scrolled off long ago). */
const FLEET_CARD_EVENTS = 40;
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export type FleetVerb =
  | "registered"
  | "waiting"
  | "proposed"
  | "approved"
  | "rejected"
  | "claimed"
  | "progress"
  | "completed"
  | "released"
  | "requeued"
  | "claim_expired"
  | "contended"
  | "reworked";

/** One fact about one agent, as a card line. */
export type FleetEvent = {
  /** Stable across reads: what tells a new fact from one already on screen. */
  key: string;
  verb: FleetVerb;
  /** Who did it, as the server names them: an agent's name or id, `agent:<name>`, `human`, `policy:epic`. */
  actor: string;
  /** Another name for the same actor (a task's `authoredBy` beside a `proposedBy` id). */
  alias?: string;
  /** When it happened (ms). */
  at: number;
  actionId?: string;
  kind?: "task" | "epic";
  ticketId?: string;
  title?: string;
  /** A progress note. */
  note?: string;
  /** A completion's result and error, and its state (done or failed). */
  result?: string;
  error?: string;
  state?: string;
  /** A proposed epic: how many tickets its proposer filed with it. */
  tickets?: number;
  /** A ticket proposed together with its epic: drawn as part of the epic's line. */
  folded?: true;
  /** Registered: its role and the agent it registered under. */
  role?: string;
  parent?: string;
  /** Waiting: on the whole queue or one epic. */
  scope?: string;
  /** From the socket, not (yet) from a read. */
  live?: true;
};

/** One agent as the roster has it. */
export type FleetAgent = {
  name: string;
  id?: string;
  role?: string;
  model?: string;
  parentId?: string;
  registeredAt?: number;
  lastActivityAt?: number;
  /** It holds the queue long poll open right now. */
  waiting?: { since: number; scope: string };
};

/** What a board read holds for the Fleet. */
export type PaneFleet = {
  agents: FleetAgent[];
  /** Oldest first. */
  events: FleetEvent[];
  /** The roster was read (false: an older server, or the read failed; the cards come from the facts alone). */
  roster: boolean;
};

/** What the live screen hands the renderer: the log's facts and when each reached the screen, and the selected card. */
export type FleetRenderView = {
  /** Oldest first. Absent: the state's own (`state.fleet.events`), all as history. */
  events?: FleetEvent[];
  /** When each fact (by key) first reached the screen, in ms; 0 or absent: history, never bright. */
  arrivals?: ReadonlyMap<string, number>;
  /** The card with the selection, by agent name: drawn with the accent border. A launched process's own row: by `launchPickKey`. */
  selected?: string;
};

// ── reading ─────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const msOf = (v: unknown): number | undefined => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : undefined;
};
/** Text from the server, safe for one line. */
const oneLine = (s: string | undefined): string => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** The roster answer (GET /api/canvas/agents) as agents. */
export function rosterOf(answer: unknown): FleetAgent[] {
  const list = obj(answer).agents;
  if (!Array.isArray(list)) return [];
  const out: FleetAgent[] = [];
  for (const raw of list) {
    const a = obj(raw);
    const name = str(a.name);
    if (!name) continue;
    const w = obj(a.waiting);
    const since = msOf(w.since);
    const reg = msOf(a.registeredAt);
    const last = msOf(a.lastActivityAt);
    out.push({
      name,
      ...(str(a.id) ? { id: str(a.id) } : {}),
      ...(str(a.role) ? { role: str(a.role) } : {}),
      ...(str(a.model) ? { model: str(a.model) } : {}),
      ...(str(a.parentAgentId) ? { parentId: str(a.parentAgentId) } : {}),
      ...(reg !== undefined ? { registeredAt: reg } : {}),
      ...(last !== undefined ? { lastActivityAt: last } : {}),
      ...(since !== undefined ? { waiting: { since, scope: str(w.scope) ?? "queue" } } : {}),
    });
  }
  return out;
}

/** A proposal filed this close to its epic, by the same proposer, is part of the epic's proposal. */
const WITH_EPIC_MS = 120_000;

/**
 * The facts the task and epic lists already hold, and the roster's
 * registrations and open waits, oldest first. The rows are the server's
 * action rows as GET /api/canvas/actions lists them.
 */
export function fleetEventsOf(tasks: unknown[], epics: unknown[], agents: FleetAgent[]): FleetEvent[] {
  const out: FleetEvent[] = [];
  const epicProposals = new Map<string, FleetEvent>();
  for (const raw of epics) {
    const e = obj(raw);
    const id = str(e.id);
    const at = msOf(e.createdAt);
    if (!id || at === undefined) continue;
    const alias = str(e.authoredBy);
    const ev: FleetEvent = { key: `${id}:proposed`, verb: "proposed", kind: "epic", actor: str(e.proposedBy) ?? "", at, actionId: id, title: oneLine(str(obj(e.payload).title)), tickets: 0, ...(alias ? { alias } : {}) };
    epicProposals.set(id, ev);
    out.push(ev);
  }
  for (const raw of tasks) {
    const t = obj(raw);
    const id = str(t.id);
    if (!id) continue;
    const p = obj(t.payload);
    const ticketId = str(t.ticketId);
    const title = oneLine(str(p.title));
    const base = { actionId: id, kind: "task" as const, ...(ticketId ? { ticketId } : {}), ...(title ? { title } : {}) };
    const state = str(t.state);
    const updated = msOf(t.updatedAt);
    const proposer = str(t.proposedBy) ?? "";
    const alias = str(t.authoredBy);
    const created = msOf(t.createdAt);
    if (created !== undefined) {
      const epic = epicProposals.get(str(p.epicId) ?? "");
      const folded = !!epic && (epic.actor === proposer || (!!alias && epic.alias === alias)) && Math.abs(created - epic.at) <= WITH_EPIC_MS;
      if (folded) epic.tickets = (epic.tickets ?? 0) + 1;
      out.push({ key: `${id}:proposed`, verb: "proposed", actor: proposer, at: created, ...base, ...(alias ? { alias } : {}), ...(folded ? { folded: true as const } : {}) });
    }
    const approver = str(t.approvedBy);
    if (state === "approved" && approver && updated !== undefined) out.push({ key: `${id}:approved:${approver}`, verb: "approved", actor: approver, at: updated, ...base });
    if (state === "rejected" && updated !== undefined) {
      const error = oneLine(str(t.error));
      out.push({ key: `${id}:rejected`, verb: "rejected", actor: approver ?? "human", at: updated, ...base, ...(error ? { error } : {}) });
    }
    const claim = obj(p.claim);
    // The claim record's start: the lease stamp (claimedAt) moves with every heartbeat.
    const claimAt = msOf(claim.at) ?? msOf(t.claimedAt);
    const holder = str(t.claimedBy) ?? str(claim.holder);
    const gen = typeof claim.generation === "number" ? String(claim.generation) : "";
    if (claimAt !== undefined && holder) out.push({ key: `${id}:claimed:${gen || claimAt}`, verb: "claimed", actor: holder, at: claimAt, ...base });
    if ((state === "done" || state === "failed") && updated !== undefined) {
      const result = str(t.result);
      const error = oneLine(str(t.error));
      out.push({ key: `${id}:completed:${gen}`, verb: "completed", actor: holder ?? "agent", at: updated, state, ...base, ...(result ? { result } : {}), ...(error ? { error } : {}) });
    }
    const progress = Array.isArray(p.progress) ? p.progress : [];
    for (const entry of progress) {
      const e = obj(entry);
      const at = msOf(e.at);
      const note = oneLine(str(e.note));
      if (at === undefined || !note) continue;
      out.push({ key: `${id}:progress:${str(e.at)}:${note}`, verb: "progress", actor: str(e.agent) ?? holder ?? "agent", at, note, ...base });
    }
  }
  const nameOfId = new Map(agents.filter((a) => a.id).map((a) => [a.id as string, a.name]));
  for (const a of agents) {
    if (a.registeredAt !== undefined) {
      const parent = a.parentId ? nameOfId.get(a.parentId) : undefined;
      out.push({ key: `reg:${a.id ?? a.name}`, verb: "registered", actor: a.name, at: a.registeredAt, ...(a.role ? { role: a.role } : {}), ...(parent ? { parent } : {}) });
    }
    if (a.waiting) out.push({ key: `wait:${a.name}:${a.waiting.since}`, verb: "waiting", actor: a.name, at: a.waiting.since, scope: a.waiting.scope });
  }
  return out.sort((x, y) => x.at - y.at);
}

/** The Fleet's half of a board read: the roster (null when it could not be read) and the lists the read holds. */
export function fleetOf(roster: unknown | null, tasks: unknown[], epics: unknown[]): PaneFleet {
  const agents = roster === null ? [] : rosterOf(roster);
  return { agents, events: fleetEventsOf(tasks, epics, agents), roster: roster !== null };
}

const LIVE_VERBS = new Set<FleetVerb>(["proposed", "approved", "rejected", "claimed", "completed", "released", "requeued", "claim_expired", "contended", "reworked"]);

/**
 * A websocket message as a fact: a lifecycle `activity` message (it carries an
 * `actionId`). Null for anything else: a state push, the bare read pulse,
 * `fleet.waiting`, a verb the Fleet does not draw.
 */
export function fleetEventOfMessage(data: unknown): FleetEvent | null {
  if (typeof data !== "string" || !/^\s*\{\s*"type"\s*:\s*"activity"/.test(data.slice(0, 40))) return null;
  let m: Obj;
  try {
    m = obj(JSON.parse(data));
  } catch {
    return null;
  }
  const actionId = str(m.actionId);
  const verb = str(m.action) as FleetVerb | undefined;
  const at = msOf(m.at);
  if (m.type !== "activity" || !actionId || !verb || !LIVE_VERBS.has(verb) || at === undefined) return null;
  const ticketId = str(m.ticketId);
  const title = oneLine(str(m.title));
  const state = str(m.state);
  const result = str(m.result);
  const error = oneLine(str(m.error));
  return {
    key: `live:${actionId}:${verb}:${str(m.at)}`,
    verb,
    actor: str(m.actor) ?? "",
    at,
    actionId,
    kind: m.actionType === "epic" ? "epic" : "task",
    live: true,
    ...(ticketId ? { ticketId } : {}),
    ...(title ? { title } : {}),
    ...(state ? { state } : {}),
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
  };
}

// ── the log ─────────────────────────────────────────────────────────────────

/**
 * What the screen has seen of the Fleet: the newest read's facts, the socket's
 * facts no read has shown yet, and when each first reached the screen.
 */
export type FleetLog = {
  /** A board read's facts. New ones arrive `now`, except on the first read since start or a switch: that is history. */
  read(events: FleetEvent[], now: number): void;
  /** One socket fact. False when a read (or the socket) already brought it. */
  live(event: FleetEvent, now: number): boolean;
  /** Every fact, oldest first. */
  events(): FleetEvent[];
  /** When each fact first reached the screen (ms), by key; 0: history. */
  arrivals(): ReadonlyMap<string, number>;
  /** A switch to another board: everything goes, and the next read is history again. */
  reset(): void;
};

const sameFact = (a: FleetEvent, b: FleetEvent) =>
  !!a.actionId && a.actionId === b.actionId && a.verb === b.verb && (a.actor === b.actor || !!a.folded || !!b.folded) && Math.abs(a.at - b.at) <= FLEET_MATCH_MS;

export function createFleetLog(): FleetLog {
  let fromRead: FleetEvent[] = [];
  let fromSocket: FleetEvent[] = [];
  let arrived = new Map<string, number>();
  let first = true;
  let merged: FleetEvent[] | null = [];
  return {
    read(events, now) {
      const next = new Map<string, number>();
      const left = [...fromSocket];
      for (const e of events) {
        let at = arrived.get(e.key);
        // The socket already brought it: it keeps the moment it arrived, so it does not flash twice.
        const i = left.findIndex((l) => sameFact(l, e));
        if (i >= 0) {
          at ??= arrived.get(left[i].key);
          left.splice(i, 1);
        }
        next.set(e.key, at ?? (first ? 0 : now));
      }
      fromSocket = left.filter((l) => now - l.at <= FLEET_ACTIVE_MS).slice(-FLEET_LIVE_KEEP);
      for (const l of fromSocket) next.set(l.key, arrived.get(l.key) ?? now);
      arrived = next;
      fromRead = events;
      first = false;
      merged = null;
    },
    live(event, now) {
      // Before the first read there is nothing to add it to: that read brings it.
      if (first || arrived.has(event.key)) return false;
      if (fromRead.some((e) => sameFact(e, event)) || fromSocket.some((e) => sameFact(e, event))) return false;
      fromSocket.push(event);
      arrived.set(event.key, now);
      merged = null;
      return true;
    },
    events() {
      merged ??= [...fromRead, ...fromSocket].sort((a, b) => a.at - b.at);
      return merged;
    },
    arrivals: () => arrived,
    reset() {
      fromRead = [];
      fromSocket = [];
      arrived = new Map();
      first = true;
      merged = [];
    },
  };
}

// ── who gets a card ─────────────────────────────────────────────────────────

/** One agent's card: who it is, what it holds, whether it is live. */
export type FleetCard = {
  name: string;
  /** Its roster id, when it registered: what its session is looked up by. */
  id?: string;
  tone: Tone;
  role?: string;
  model?: string;
  /** The agent it registered under, by name. */
  parent?: string;
  planner: boolean;
  /** Its claims, as the board read has them. */
  holds: PaneWorkingRow[];
  waiting?: { since: number; scope: string };
  /** Holds a claim still reporting, or holds the queue open: its newest line has a spinner. */
  live: boolean;
  /** Holds claims and every one outlived its lease. */
  stalled: boolean;
  /** For a stable order: when it registered, else its first fact. */
  firstAt: number;
  lastAt: number;
};

/** An actor as a card's name: by roster name, by id, `agent:<name>`; undefined for a human, a policy, or an id nobody is named by (launch/status.ts `agentNamer`). */
const resolver: (agents: FleetAgent[]) => (actor: string | undefined) => string | undefined = agentNamer;

const actorOf = (e: FleetEvent, who: (a: string | undefined) => string | undefined) => who(e.actor) ?? who(e.alias);

/**
 * The agents that get a card, oldest first (by registration, else first fact):
 * every one holding a claim or the queue open, and every one with a fact or
 * roster activity in the last 30 minutes (`FLEET_ACTIVE_MS`) before `now`
 * (default: when the state was read). Dead registrations get none.
 */
export function fleetCards(state: PaneState, opts: { now?: number } = {}): FleetCard[] {
  const now = opts.now ?? Date.parse(state.readAt);
  const agents = state.fleet?.agents ?? [];
  const who = resolver(agents);
  const nameOfId = new Map(agents.filter((a) => a.id).map((a) => [a.id as string, a.name]));
  const cards = new Map<string, FleetCard>();
  const card = (name: string): FleetCard => {
    let c = cards.get(name);
    if (!c) {
      c = { name, tone: agentTone(name), planner: false, holds: [], live: false, stalled: false, firstAt: Infinity, lastAt: -Infinity };
      cards.set(name, c);
    }
    return c;
  };
  for (const a of agents) {
    const c = card(a.name);
    if (a.id) c.id = a.id;
    if (a.role) c.role = a.role;
    if (a.model) c.model = a.model;
    const parent = a.parentId ? nameOfId.get(a.parentId) : undefined;
    if (parent) c.parent = parent;
    c.planner = a.role === "planner";
    if (a.waiting) c.waiting = a.waiting;
    if (a.registeredAt !== undefined) c.firstAt = a.registeredAt;
    if (a.lastActivityAt !== undefined) c.lastAt = Math.max(c.lastAt, a.lastActivityAt);
  }
  for (const w of state.working) card(who(w.holder) ?? (oneLine(w.holder) || "agent")).holds.push(w);
  for (const e of state.fleet?.events ?? []) {
    const name = actorOf(e, who);
    if (!name) continue;
    const c = card(name);
    c.lastAt = Math.max(c.lastAt, e.at);
    if (!agents.some((a) => a.name === name && a.registeredAt !== undefined)) c.firstAt = Math.min(c.firstAt, e.at);
  }
  const out: FleetCard[] = [];
  for (const c of cards.values()) {
    if (!c.name || (!c.holds.length && !c.waiting && !(c.lastAt >= now - FLEET_ACTIVE_MS))) continue;
    c.live = c.holds.some((h) => !h.stalled) || !!c.waiting;
    c.stalled = c.holds.length > 0 && !c.live;
    if (!Number.isFinite(c.firstAt)) c.firstAt = Number.isFinite(c.lastAt) ? c.lastAt : now;
    out.push(c);
  }
  return out.sort((a, b) => a.firstAt - b.firstAt || a.name.localeCompare(b.name));
}

/** The planner whose card goes wide: the one most agents registered under, then the newest. */
function mainPlanner(cards: FleetCard[]): FleetCard | undefined {
  const planners = cards.filter((c) => c.planner);
  const kids = (p: FleetCard) => cards.filter((c) => c.parent === p.name).length;
  return planners.sort((a, b) => kids(b) - kids(a) || b.lastAt - a.lastAt)[0];
}

/** The launched process behind a pick: its name (what its log and `stopProcess` go by), what it is for, and whether it is alive. `own`: it has no card, the pick is its row. */
export type FleetPickLaunch = { name: string; ref: string; alive: boolean; own?: true };

/**
 * One card as the selection moves over it: its name, the ticket `i` opens (the claim it holds, a live one first), and who `w` watches (its roster id and model).
 * `launch`: the launched process drawn on it. A launched process with no card is a pick of its own, named by `launchPickKey`.
 * The keeper line is a pick too (`keeper`, named keep.ts `KEEPER_PICK`), and so is each ticket the keeper gave up on (keep.ts `gaveUpPickKey`), its log as `launch`.
 */
export type FleetPick = { name: string; taskId?: string; agentId?: string; model?: string; launch?: FleetPickLaunch; keeper?: FleetPickKeeper };

/** The name a launched process's own row is selected by. No agent's card has it: a launch name has no colon. */
export const launchPickKey = (launchName: string) => `launch:${launchName}`;
/** The launch a row's pick name is for; undefined for a card's name. */
export const launchOfPickKey = (name: string | undefined) => (name?.startsWith("launch:") ? name.slice(7) : undefined);

/** The picks in the order j and k move over them: the keeper line and its gave-up tickets when the board has a keeper, the wide planner's card, the other cards as the grid reads, then the launched processes with no card. */
export function fleetPicks(state: PaneState): FleetPick[] {
  const cards = fleetCards(state);
  const main = mainPlanner(cards);
  const views = state.launches?.length ? viewsFor(state, cards, stateNow(state), stateNow(state)) : [];
  const pickOf = (v: LaunchView): FleetPickLaunch => ({ name: v.launch.name, ref: v.ref, alive: v.launch.alive });
  const cardPicks: FleetPick[] = [...(main ? [main] : []), ...cards.filter((c) => c !== main)].map((c) => {
    const hold = c.holds.find((h) => !h.stalled) ?? c.holds[0];
    const launched = views.find((v) => v.card === c.name);
    return {
      name: c.name,
      ...(hold ? { taskId: hold.taskId } : {}),
      ...(c.id ? { agentId: c.id } : {}),
      ...(c.model ? { model: c.model } : {}),
      ...(launched ? { launch: pickOf(launched) } : {}),
    };
  });
  const picks: FleetPick[] = state.keep ? [...keepPicks(state), ...cardPicks] : cardPicks;
  for (const v of views) if (!v.card) picks.push({ name: launchPickKey(v.launch.name), ...(v.taskId ? { taskId: v.taskId } : {}), launch: { ...pickOf(v), own: true } });
  return picks;
}

// ── launched processes ──────────────────────────────────────────────────────

/** An ended process that left its ticket open stays in the Fleet this long; any other, FLEET_ACTIVE_MS (launch/status.ts holds both windows). */
export { LAUNCH_PROBLEM_SHOWN_MS } from "../launch/status.js";
/** Rows of launched processes under the cards at most; with the Fleet taking the screen. */
export const LAUNCH_ROWS = 4;
export const LAUNCH_ROWS_FILL = 8;
/** The facts that show an agent worked a ticket (a proposal or a review does not). */
const WORKED: ReadonlySet<FleetVerb> = new Set<FleetVerb>(["claimed", "progress", "completed", "released"]);

/** One launched process as the Fleet shows it. */
export type LaunchView = {
  launch: Launch;
  /** The agent whose card it is drawn on, by name. Absent: it is a row of its own. */
  card?: string;
  /** What it is for, short: `TDM-12`, or `epic "Launch agents"`. */
  ref: string;
  /** Its ticket, when it is for one. */
  taskId?: string;
  /** The process's state in a few characters: `alive 3m`, `starting`, `stopping`, `exit 0`, `exit 7`, `ended`, `stopped`, `not started`. */
  word: string;
  /** Why the owner should look: it ended and left its ticket open, or it never started. Drawn in the failed tone. */
  problem?: string;
  /** It is running and its ticket's claim outlived its lease with no heartbeat: `alive 21m · stalled`, in the accent tone. */
  stalled?: true;
  /** Its memory and CPU now (room.ts), while it is alive and has been sampled: `1.3 GB  42%`. */
  usage?: PaneLaunchUsage;
};

const stateNow = (state: PaneState): number => {
  const t = Date.parse(state.readAt);
  return Number.isFinite(t) ? t : Date.now();
};

const everyTicket = (state: PaneState): PaneTicketRow[] => [...state.tickets.epics.flatMap((e) => e.tickets), ...state.tickets.loose];

/** How a process is, in a few characters. */
function launchWord(l: Launch, now: number): string {
  if (l.alive) return l.status === "starting" ? "starting" : l.status === "stopping" ? "stopping" : `alive ${spanOf(now - Date.parse(l.startedAt))}`;
  if (l.pid === null && l.error) return "not started";
  if (typeof l.exitCode === "number") return `exit ${l.exitCode}`;
  if (l.stopRequestedAt) return "stopped";
  return l.signal ? `ended ${oneLine(l.signal)}` : "ended";
}

/**
 * The board as launch/status.ts reads a launched process against it: the
 * roster, every ticket, who holds a claim now (the Working rows) and who
 * worked a ticket (the facts of the read and of the socket).
 */
function launchBoard(state: PaneState): LaunchBoard {
  const agents = state.fleet?.agents ?? [];
  const who = resolver(agents);
  const events = state.fleet?.events ?? [];
  return {
    agents,
    tickets: everyTicket(state),
    holds: (agent, taskId) => state.working.some((w) => w.taskId === taskId && who(w.holder) === agent),
    worked: (agent, taskId) => events.some((e) => e.actionId === taskId && e.kind !== "epic" && WORKED.has(e.verb) && actorOf(e, who) === agent),
  };
}

/**
 * The launched processes the Fleet shows now, newest first: every live one,
 * one that ended and left its ticket open for LAUNCH_PROBLEM_SHOWN_MS, any
 * other for FLEET_ACTIVE_MS after it ended. Which agent a process is (never a
 * guess: with none it gets a row of its own), what is wrong with it and
 * whether it is shown is launch/status.ts `launchStandings`. `card` names the
 * card it is drawn on. `at` is when the state was read (what is shown), `now`
 * the clock the live words (`alive 3m`) are measured from.
 */
function viewsFor(state: PaneState, cards: FleetCard[], at: number, now: number): LaunchView[] {
  const launches = state.launches ?? [];
  if (!launches.length) return [];
  return launchStandings(launches, launchBoard(state), at).map((s) => {
    const l = s.launch;
    const target = l.for;
    const title = target.kind === "epic" ? oneLine(target.title) || oneLine(state.epics.find((e) => e.id === target.epicId)?.title) : "";
    const ref = target.kind === "task" ? oneLine(target.ticketId) || oneLine(s.ticket?.ticketId) || `task ${target.taskId.slice(0, 8)}` : title ? `epic "${fit(title, 24)}"` : `epic ${target.epicId.slice(0, 8)}`;
    return {
      launch: l,
      ...(s.agent && cards.some((c) => c.name === s.agent) ? { card: s.agent } : {}),
      ref,
      ...(target.kind === "task" ? { taskId: target.taskId } : {}),
      word: launchWord(l, now),
      ...(s.problem ? { problem: s.problem.text } : {}),
      ...(s.stalled ? { stalled: true as const } : {}),
      ...(l.alive && state.launchUsage?.[l.name] ? { usage: state.launchUsage[l.name] } : {}),
    };
  });
}

/**
 * The launched processes the Fleet shows for this state (`viewsFor`), each on
 * its agent's card or as a row of its own. Empty on a board with no launches.
 */
export function launchViews(state: PaneState, opts: { now?: number } = {}): LaunchView[] {
  if (!state.launches?.length) return [];
  return viewsFor(state, fleetCards(state), stateNow(state), opts.now ?? stateNow(state));
}

/** The launched process behind a held ticket, as the line under its full view's HELD BY draws it (TDM-125). */
export type TicketLaunch = { name: string; alive: boolean; usage: PaneLaunchUsage };

/**
 * The launched process working ticket `taskId`, with its usage: the live one
 * for that ticket, else the newest that the Fleet would still show
 * (launch/status.ts `launchStandings`). A launch the board proves is an agent
 * other than `holder` is not the holder's. No launch, or none with a usage
 * read: none.
 */
export function ticketLaunch(state: PaneState, taskId: string, holder: string | undefined): TicketLaunch | undefined {
  const launches = state.launches ?? [];
  if (!launches.length || !state.launchUsage) return undefined;
  const mine = launchStandings(launches, launchBoard(state), stateNow(state)).filter((s) => s.launch.for.kind === "task" && s.launch.for.taskId === taskId);
  const s = mine.find((x) => x.launch.alive) ?? mine[0];
  const usage = s ? state.launchUsage[s.launch.name] : undefined;
  if (!s || !usage) return undefined;
  if (s.agent && resolver(state.fleet?.agents ?? [])(holder) !== s.agent) return undefined;
  return { name: s.launch.name, alive: s.launch.alive, usage };
}

/** The harness a process runs in, and the model it was launched with when the row has one. */
const harnessWords = (l: Launch, model: boolean) => `${oneLine(l.harness) || "agent"}${model && l.model ? ` ${modelLabel(l.model)}` : ""}`;

/** A worker near its limit (room.ts `nearLimit`) is drawn in the warning colour. */
const launchTone = (v: LaunchView): Tone => (v.problem ? "failed" : nearLimit(v.usage) ? "yellow" : v.stalled || v.launch.status === "stopping" ? "accent" : "dim");

/** How the process is and what is wrong with it: `alive 3m`, `alive 21m · stalled`, `exit 1 · exited without completing`. */
const launchSaid = (v: LaunchView) => `${v.word}${v.stalled ? " · stalled" : ""}${v.problem ? ` · ${v.problem}` : ""}`;

/** The first of `texts` that fits `width` columns, else the last (the shortest), for the caller to cut. */
const firstFit = (texts: string[], width: number) => texts.find((t) => visibleWidth(t) <= width) ?? texts[texts.length - 1];

/** The card's bottom border for the process launched for its agent: `codex · alive 3m · 1.3 GB  42%`, `claude sonnet 5.5 · exit 1 · exited without completing`. The model goes first when it does not fit, then the state, so the usage stays. */
function launchFooter(v: LaunchView, width: number, paint: Paint): string {
  const tail = launchSaid(v);
  if (!v.usage) return paint(launchTone(v), firstFit([`${harnessWords(v.launch, true)} · ${tail}`, `${harnessWords(v.launch, false)} · ${tail}`], width));
  // The usage keeps its own colours (memory, CPU), so the lead is painted apart from it.
  const used = usageWords(v.usage);
  const leads = [`${harnessWords(v.launch, true)} · ${tail} · `, `${harnessWords(v.launch, false)} · ${tail} · `, `${harnessWords(v.launch, false)} · `];
  const lead = leads.find((l) => visibleWidth(l + used) <= width) ?? leads[leads.length - 1];
  return `${paint(launchTone(v), lead)}${paintUsage(v.usage, paint)}`;
}

/** A launched process with no card, as one row of exactly `width` columns: its mark, what it is for, its harness, its state. */
function launchRow(v: LaunchView, o: { width: number; selected: boolean; paint: Paint }): string {
  const { paint } = o;
  const tone = launchTone(v);
  const mark = v.problem ? paint("failed", "✗") : paint(v.launch.alive ? agentTone(v.launch.name) : "dim", "◌");
  const lead = `${o.selected ? paint("cyan", "› ") : "  "}${mark} ${paint(v.launch.alive || o.selected ? "mid" : "dim", v.ref)}`;
  const tail = paint(tone, launchSaid(v));
  // Its usage (`1.3 GB  42%`) stays when the name and the model go.
  const used = v.usage ? `  ${paintUsage(v.usage, paint)}` : "";
  const line = firstFit(
    [
      `${lead}  ${paint("dim", harnessWords(v.launch, true))}  ${tail}${used}  ${paint("dim", v.launch.name)}`,
      `${lead}  ${paint("dim", harnessWords(v.launch, true))}  ${tail}${used}`,
      `${lead}  ${paint("dim", harnessWords(v.launch, false))}  ${tail}${used}`,
      ...(used ? [`${lead}  ${tail}${used}`] : []),
    ],
    o.width
  );
  return padTo(fit(line, o.width), o.width);
}

// ── drawing ─────────────────────────────────────────────────────────────────

/** "claude-opus-5-5" → "opus 5.5"; anything else as given. */
export function modelLabel(model: string | undefined): string {
  const m = /^(?:claude-)?([a-z]+)-(\d+)(?:[-.](\d+))?(?:-\d{8})?$/i.exec((model ?? "").trim());
  return m ? `${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : oneLine(model);
}

/** The commit a landing note names: `Landed 9ea3a289a5 on main (...)`, or `repo: Landed ...` for one of several repos. */
const LANDED_SHA_RE = /\bLanded ([0-9a-f]{7,40})\b/;

/**
 * A short commit hash in a result, the way the hero shows a completion: `b19f04e`.
 * The commit the result says landed comes first (its first landing note); a
 * result that names no landing gives its first hash-like word, so a hash the
 * prose mentions before the landing note is not taken for the landed one.
 */
export function shaIn(result: string | undefined): string | undefined {
  const landed = LANDED_SHA_RE.exec(result ?? "");
  if (landed) return landed[1].slice(0, 7);
  for (const m of (result ?? "").matchAll(/\b[0-9a-f]{7,40}\b/g)) if (/[a-f]/.test(m[0]) && /\d/.test(m[0])) return m[0].slice(0, 7);
  return undefined;
}

const spanOf = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};

/** A fact as the call that made it, and its result. */
type Shape = { call: string; arg?: string; result?: string; bad?: boolean; tone?: Tone; mark?: Tone };

function shapeOf(e: FleetEvent, card: FleetCard, now: number, holderOf: (actionId?: string) => string | undefined): Shape | null {
  const ref = e.ticketId ?? (e.title ? `"${e.title}"` : "");
  switch (e.verb) {
    case "registered":
      // On the parent's card: the agent that joined under it, in its own colour.
      if (e.actor !== card.name) return { call: e.actor, arg: "joined", tone: agentTone(e.actor), mark: agentTone(e.actor) };
      return { call: "canvas_connect", ...(e.role ? { arg: e.role } : {}), result: e.parent ? `under ${e.parent}` : "connected" };
    case "waiting":
      return { call: "queue_wait", ...(e.scope === "epic" ? { arg: "epic" } : {}), result: `waiting ${spanOf(now - e.at)}` };
    case "proposed":
      if (e.kind === "epic") return { call: "epic_propose", arg: `"${e.title ?? ""}"`, result: e.tickets ? `${e.tickets} ticket${e.tickets === 1 ? "" : "s"}` : "proposed" };
      return { call: "task_propose", arg: ref, ...(e.ticketId && e.title ? { result: e.title } : {}) };
    case "approved":
      return { call: "task_review", arg: ref, result: "pass" };
    case "reworked":
      return { call: "task_review", arg: ref, result: "changes requested" };
    case "rejected":
      return { call: "rejected", arg: ref, ...(e.error ? { result: e.error } : {}) };
    case "claimed":
      return { call: "task_claim", arg: ref, result: "claimed" };
    case "contended": {
      const holder = holderOf(e.actionId);
      return { call: "task_claim", arg: ref, result: `claimed: false${holder && holder !== card.name ? ` · held by ${holder}` : ""}`, bad: true };
    }
    case "progress":
      return { call: "task_progress", arg: `"${e.note ?? ""}"` };
    case "completed": {
      // Failed by the server for going quiet (TDM-66): no task_complete was made, so it reads as that.
      const quiet = e.state === "failed" ? quietStopOf(e.error) : undefined;
      if (quiet) return { call: "stopped", arg: ref, result: `no report for ${quiet.minutes}m`, bad: true };
      if (e.state === "failed") return { call: "task_complete", arg: ref, result: `failed${e.error ? `: ${e.error}` : ""}`, bad: true };
      return { call: "task_complete", arg: ref, result: shaIn(e.result) ?? (oneLine(e.result?.split("\n")[0]) || "done") };
    }
    case "claim_expired":
      return { call: "lease lapsed", arg: ref, tone: "accent" };
    case "released":
    case "requeued":
      return { call: e.verb, arg: ref };
  }
  return null;
}

/** Whether the Fleet on screen needs another frame soon: a live agent's spinner is drawn, or a line arrived under FLEET_SETTLE_MS ago. */
export function fleetNeedsTick(o: { spinners: number; arrivals: Iterable<number>; now: number }): boolean {
  if (o.spinners > 0) return true;
  for (const at of o.arrivals) if (at > 0 && o.now - at < FLEET_SETTLE_MS) return true;
  return false;
}

type CardCtx = {
  now: number;
  paint: Paint;
  arrivals: ReadonlyMap<string, number> | undefined;
  holderOf: (actionId?: string) => string | undefined;
};

/** A card's body rows, oldest first (each fact a call row and its result row), and what is settling in them. */
function cardRows(card: FleetCard, events: FleetEvent[], width: number, ctx: CardCtx): { rows: string[]; fresh: number[]; spinner: boolean } {
  const { paint, now } = ctx;
  const shapes = events.map((e) => ({ e, s: shapeOf(e, card, now, ctx.holderOf) })).filter((x): x is { e: FleetEvent; s: Shape } => !!x.s);
  // An open wait is what the agent is doing now: the last line, whatever came before it.
  shapes.sort((a, b) => Number(a.e.verb === "waiting") - Number(b.e.verb === "waiting"));
  // A claim with nothing of its own on the card yet: what the board says it holds, and its newest progress.
  for (const h of card.holds) {
    if (shapes.some((x) => x.e.actionId === h.taskId)) continue;
    const note = oneLine(h.lastProgress);
    shapes.push({
      e: { key: `hold:${h.taskId}`, verb: "claimed", actor: card.name, at: now, actionId: h.taskId },
      s: { call: h.ticketId ?? h.taskId.slice(0, 8), arg: oneLine(h.title), result: note ? `"${note}"` : h.stalled ? "no report" : "holding" },
    });
  }
  const rows: string[] = [];
  const fresh: number[] = [];
  const last = shapes.length - 1;
  const inner = Math.max(1, width);
  shapes.forEach(({ e, s }, i) => {
    const arrived = ctx.arrivals?.get(e.key) ?? 0;
    const isFresh = arrived > 0 && now - arrived < FLEET_SETTLE_MS;
    if (isFresh) fresh.push(arrived);
    const newest = i === last;
    const spin = newest && card.live;
    const markTone: Tone = card.stalled ? "dim" : (s.mark ?? card.tone);
    const mark = spin ? paint(card.tone, SPINNER[Math.floor(now / FLEET_FRAME_MS) % SPINNER.length]) : dot(markTone, paint);
    const lineTone: Tone | undefined = isFresh ? "bright" : card.stalled ? "dim" : (s.tone ?? (newest ? undefined : "dim"));
    const ink = (text: string) => (lineTone ? paint(lineTone, text) : text);
    const call = oneLine(s.call);
    const arg = oneLine(s.arg);
    // A dispatch line: the agent's name in its colour, `joined` quiet.
    const text = s.mark && !isFresh ? `${paint(card.stalled ? "dim" : s.mark, call)}${arg ? paint("dim", ` ${arg}`) : ""}` : ink(`${call}${arg ? ` ${arg}` : ""}`);
    rows.push(fit(`${mark} ${text}`, inner));
    if (s.result) {
      const resultTone: Tone = isFresh ? "mid" : s.bad && newest && !card.stalled ? "failed" : "dim";
      rows.push(fit(`  ${paint("dim", "└")} ${paint(resultTone, oneLine(s.result))}`, inner));
    }
  });
  return { rows, fresh, spinner: card.live && shapes.length > 0 };
}

/** The time since the last report shows from this many minutes (TDM-69): under it a claim is reporting as it should. */
export const QUIET_SHOWN_MINUTES = 5;

/**
 * How long a claim has been held, how long since its last report (from
 * QUIET_SHOWN_MINUTES) and `slow` in the warning colour, as the server sent
 * them: `42m · quiet 11m · slow`. Empty when the board said none of it.
 * `tone`: the minutes' tone (plain when absent). `held: false` or `quiet:
 * false` leaves those minutes out, for a short line.
 */
export function heldWords(r: PaneWorkingRow, paint: Paint, o: { tone?: Tone; held?: boolean; quiet?: boolean } = {}): string {
  const ink = (text: string) => (o.tone ? paint(o.tone, text) : text);
  const parts = [
    o.held !== false && typeof r.minutesHeld === "number" ? ink(`${r.minutesHeld}m`) : "",
    o.quiet !== false && typeof r.quietMinutes === "number" && r.quietMinutes >= QUIET_SHOWN_MINUTES ? paint("dim", `quiet ${r.quietMinutes}m`) : "",
    r.slow ? paint("yellow", "slow") : "",
  ].filter(Boolean);
  return parts.join(paint("dim", " · "));
}

/**
 * A card's top border on the right, fullest first: the ticket it
 * holds with its held minutes, quiet minutes and `slow` when the server sent
 * them, then shorter (the quiet minutes outlast the held ones: they are the
 * alarm), then the ticket alone (`stalled` beside it); else
 * `planner`, `queue` or `idle`. An older server's board draws the ticket alone.
 */
function holdsWords(card: FleetCard, paint: Paint): string[] {
  if (card.holds.length) {
    const ref = (h: PaneWorkingRow) => oneLine(h.ticketId) || h.taskId.slice(0, 8);
    const first = card.holds.find((h) => !h.stalled) ?? card.holds[0];
    const more = card.holds.length > 1 ? ` +${card.holds.length - 1}` : "";
    const alone = card.stalled ? paint("accent", `${ref(first)}${more} stalled`) : paint("dim", `${ref(first)}${more}`);
    // Only from a server that sends the held fields: an older one draws as before.
    if (first.quietMinutes === undefined && !first.slow) return [alone];
    const said = (held: string) => (card.stalled ? `${paint("accent", `${ref(first)}${more}`)} ${held} ${paint("accent", "stalled")}` : `${paint("dim", `${ref(first)}${more}`)} ${held}`);
    const shorter = [heldWords(first, paint, { tone: "dim" }), heldWords(first, paint, { tone: "dim", held: false }), heldWords(first, paint, { tone: "dim", quiet: false }), first.slow ? paint("yellow", "slow") : ""];
    return [...new Set([...shorter.map((w) => (w ? said(w) : alone)), alone])];
  }
  return [paint("dim", card.planner ? "planner" : card.waiting ? "queue" : "idle")];
}

function drawCard(card: FleetCard, events: FleetEvent[], o: { width: number; body: number; selected: boolean; launch?: LaunchView } & CardCtx): { lines: string[]; fresh: number[]; spinner: boolean } {
  const { paint } = o;
  const mine = events.slice(-FLEET_CARD_EVENTS);
  const { rows, fresh, spinner } = cardRows(card, mine, o.width - 4, o);
  // Nothing on the board from it: when it was last seen.
  if (!rows.length) rows.push(paint("dim", Number.isFinite(card.lastAt) ? `seen ${spanOf(o.now - card.lastAt)} ago` : "nothing on the board yet"));
  // The newest at the bottom; when the card is full, the oldest scroll off the top.
  const body = rows.slice(-Math.max(1, o.body));
  // The name keeps its room: the model goes first, then the held minutes shorten, then the ticket's ref beside `stalled`.
  const model = modelLabel(card.model);
  const ink: Tone = card.stalled ? "dim" : "mid";
  const mark = paint(card.stalled ? "dim" : card.tone, card.planner ? "■" : "●");
  // The selection: the accent border, and the row cursor `›` for a screen without colour.
  const name = `${o.selected ? paint("cyan", "› ") : ""}${mark} ${paint(ink, card.name)}`;
  const room = (right: string) => o.width - 6 - (right ? visibleWidth(right) + 3 : 0);
  const rights = holdsWords(card, o.paint);
  let right = rights[0];
  let title = model ? `${name}${paint("dim", ` · ${model}`)}` : name;
  if (visibleWidth(title) > room(right)) title = name;
  right = rights.find((r) => visibleWidth(title) <= room(r)) ?? rights[rights.length - 1];
  if (visibleWidth(title) > room(right) && card.stalled) right = paint("accent", "stalled");
  // The process launched for this agent, in the bottom border: it costs the card no row.
  const footer = o.launch ? launchFooter(o.launch, o.width - 6, paint) : undefined;
  const lines = box(body, { width: o.width, title, right, height: o.body + 2, focused: o.selected, paint, ...(footer ? { footer } : {}) });
  // A spinner scrolled off the card is not on screen.
  return { lines, fresh, spinner: spinner && body.length > 0 };
}

/** What renderFleet drew. */
export type FleetDraw = {
  /** The cards, laid out, every line exactly `width` columns. Empty: no card fits (the section shrinks to its heading), or there is no card. */
  lines: string[];
  /** Every card that qualifies, drawn or not. */
  cards: number;
  /** Every launched process with no card (a row of its own under the cards), drawn or not. Absent: none. */
  rows?: number;
  /** The cards, and the launched processes' rows, left out for room. */
  more: number;
  /** The heading's counts: `4 agents · 2 working · 1 stalled`. With a keeper: `· keeping`, or `· keep stopped` for one that needs nothing. */
  detail: string;
  /** What the heading says before the counts, in the warning colour: the keeper needs the owner (keep.ts `KeepDraw.alert`). Absent: nothing. */
  alert?: string;
  /** A spinner is drawn or a line is settling: draw again in FLEET_FRAME_MS (fleetNeedsTick). */
  animating: boolean;
};

/**
 * The Fleet's cards in `width` columns and at most `maxRows` rows.
 *
 * From FLEET_WIDE_MIN columns: the planner's card wide on the left (45%), the
 * other cards two per row beside it, each row as tall as its tallest; with no
 * planner, two or three per row across the whole width. Narrower: one card per
 * row, FLEET_STACKED_ROWS lines each. When rows run short the cards lose lines
 * first, then the last grid row goes (`more`); when not even one line fits,
 * nothing is drawn. `fill` (the Fleet taking the screen): the cards grow to
 * FLEET_FILL_ROWS lines. `share` (the Fleet in its own column, stacked): the
 * stacked cards share `maxRows` between them, each between FLEET_STACKED_ROWS
 * and FLEET_FILL_ROWS lines.
 *
 * With launched processes (`state.launches`): each one that has no card is a
 * row under the cards, LAUNCH_ROWS at most (LAUNCH_ROWS_FILL with `fill`), one
 * that left its ticket open first. The rows take their room before the cards
 * do, so a launch that failed is on screen whatever the cards need.
 *
 * With a keeper (`state.keep`): its line and its gave-up tickets' rows are the
 * first lines (keep.ts `renderKeep`), and take their room before everything
 * else, leaving a card its three rows when they can. They count as `rows`, so
 * a Fleet with a keeper and no agent is not empty. With no keeper to show,
 * this is `renderLaunched` and nothing else.
 *
 * With the machine's room (`state.room`, room.ts): one line above the keeper,
 * `room 6.2 GB free · load 0.4/core · 2 of 3 running`, shortened to fit. A
 * state with no room draws the Fleet exactly as before the room existed.
 */
export function renderFleet(state: PaneState, o: FleetRenderOptions): FleetDraw {
  if (!state.room) return renderKept(state, o);
  // The machine's room (room.ts): one line above everything else, when a row is left for it.
  const width = Math.floor(o.width);
  if (width < 12 || (o.maxRows !== undefined && Math.floor(o.maxRows) < 2)) return renderKept(state, o);
  const line = padTo(fit(o.paint("dim", firstFit(roomTexts(state.room), width)), width), width);
  const draw = renderKept(state, { ...o, ...(o.maxRows !== undefined ? { maxRows: Math.floor(o.maxRows) - 1 } : {}) });
  return { ...draw, lines: [line, ...draw.lines] };
}

/** The Fleet under the room line: the keeper first, then the cards and the launched rows. */
function renderKept(state: PaneState, o: FleetRenderOptions): FleetDraw {
  const cards = fleetCards(state);
  const keep = state.keep ? renderKeep(state, { width: o.width, now: o.now, paint: o.paint, ...(o.maxRows !== undefined ? { maxRows: o.maxRows } : {}), ...(o.fill ? { fill: true } : {}), ...(o.view?.selected ? { selected: o.view.selected } : {}), reserve: cards.length ? 3 : 0 }) : undefined;
  if (!keep) return renderLaunched(state, cards, o);
  const draw = renderLaunched(state, cards, { ...o, ...(o.maxRows !== undefined ? { maxRows: Math.max(0, Math.floor(o.maxRows) - keep.lines.length) } : {}) });
  const detail = [draw.detail, keep.say].filter(Boolean).join(" · ");
  return { ...draw, lines: [...keep.lines, ...draw.lines], rows: (draw.rows ?? 0) + keep.rows, more: draw.more + keep.left, detail, ...(keep.alert ? { alert: keep.alert } : {}) };
}

/** The cards and the launched processes (renderFleet), with no keeper: what the Fleet drew before the keeper existed. */
function renderLaunched(state: PaneState, cards: FleetCard[], o: FleetRenderOptions): FleetDraw {
  const views = state.launches?.length ? viewsFor(state, cards, stateNow(state), o.now) : [];
  if (!views.length) return renderCards(state, cards, o);
  const width = Math.floor(o.width);
  const maxRows = o.maxRows === undefined ? Infinity : Math.floor(o.maxRows);
  const own = views.filter((v) => !v.card);
  const selected = o.view?.selected;
  // Who stays when not all fit: one that left its ticket open, then a live one, then the newest. The selection always stays.
  // With cards to draw, the rows leave one card its three rows when they can, and always keep one row for themselves.
  const room = cards.length && Number.isFinite(maxRows) ? Math.max(1, maxRows - 3) : maxRows;
  const cap = width < 12 ? 0 : Math.max(0, Math.min(own.length, o.fill ? LAUNCH_ROWS_FILL : LAUNCH_ROWS, room, maxRows));
  const need = (v: LaunchView) => (v.problem ? 0 : v.launch.alive ? 1 : 2);
  const kept = [...own].sort((a, b) => need(a) - need(b)).slice(0, cap);
  const sel = own.find((v) => launchPickKey(v.launch.name) === selected);
  if (sel && cap > 0 && !kept.includes(sel)) kept[kept.length - 1] = sel;
  const rows = own.filter((v) => kept.includes(v)).map((v) => launchRow(v, { width, selected: v === sel, paint: o.paint }));
  const draw = renderCards(state, cards, { ...o, ...(Number.isFinite(maxRows) ? { maxRows: maxRows - rows.length } : {}) }, new Map(views.flatMap((v) => (v.card ? [[v.card, v] as const] : []))));
  const alive = views.filter((v) => v.launch.alive).length;
  const problems = views.filter((v) => v.problem).length;
  // The heading is cut from the right on a narrow screen: what needs the owner goes right after the agents' count.
  const parts = draw.detail ? draw.detail.split(" · ") : [];
  if (problems) parts.splice(cards.length ? 1 : 0, 0, `${problems} exited early`);
  if (alive) parts.push(`${alive} launched`);
  const detail = parts.join(" · ");
  return { ...draw, lines: [...draw.lines, ...rows], rows: own.length, more: draw.more + own.length - kept.length, detail };
}

export type FleetRenderOptions = { width: number; maxRows?: number; now: number; paint: Paint; fill?: boolean; share?: boolean; view?: FleetRenderView };

/** The cards alone (renderFleet). `launched`: the launched process drawn on a card, by the card's name. */
function renderCards(state: PaneState, cards: FleetCard[], o: FleetRenderOptions, launched?: ReadonlyMap<string, LaunchView>): FleetDraw {
  const width = Math.floor(o.width);
  const maxRows = o.maxRows === undefined ? Infinity : Math.floor(o.maxRows);
  const events = o.view?.events ?? state.fleet?.events ?? [];
  const agents = state.fleet?.agents ?? [];
  const who = resolver(agents);
  const working = state.working.filter((r) => !r.stalled).length;
  const stalledCards = cards.filter((c) => c.stalled).length;
  const liveCards = cards.filter((c) => c.holds.some((h) => !h.stalled)).length;
  const queued = cards.filter((c) => c.waiting && !c.holds.length).length;
  const refused = events.filter((e) => e.verb === "contended" && o.now - e.at <= FLEET_ACTIVE_MS).length;
  const detail = [
    cards.length ? `${cards.length} agent${cards.length === 1 ? "" : "s"}` : "",
    liveCards ? `${liveCards} working` : working ? `${working} working` : "",
    stalledCards ? `${stalledCards} stalled` : "",
    queued ? `${queued} on the queue` : "",
    refused ? `${refused} refused` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const none: FleetDraw = { lines: [], cards: cards.length, more: 0, detail, animating: false };
  if (!cards.length || width < 12 || maxRows < 3) return { ...none, more: cards.length };

  // Each card's facts, by who did them; a registration also goes on its parent's card.
  const byCard = new Map<string, FleetEvent[]>(cards.map((c) => [c.name, []]));
  for (const e of events) {
    if (e.folded || e.verb === "waiting") {
      if (e.verb === "waiting") {
        const c = cards.find((x) => x.name === actorOf(e, who));
        // Only the wait still open: an old one is gone from the roster.
        if (c?.waiting && c.waiting.since === e.at) byCard.get(c.name)?.push(e);
      }
      continue;
    }
    const name = actorOf(e, who);
    if (name) byCard.get(name)?.push(e);
    if (e.verb === "registered" && e.parent && e.parent !== name) byCard.get(e.parent)?.push(e);
  }
  const holderByTask = new Map(state.working.map((w) => [w.taskId, oneLine(w.holder)]));
  const ctx: CardCtx = { now: o.now, paint: o.paint, arrivals: o.view?.arrivals, holderOf: (id) => (id ? holderByTask.get(id) : undefined) };
  const selected = o.view?.selected;
  const fresh: number[] = [];
  let spinners = 0;
  const draw = (c: FleetCard, w: number, body: number) => {
    const view = launched?.get(c.name);
    const d = drawCard(c, byCard.get(c.name) ?? [], { ...ctx, width: w, body, selected: c.name === selected, ...(view ? { launch: view } : {}) });
    fresh.push(...d.fresh);
    if (d.spinner) spinners++;
    return d.lines;
  };

  const main = mainPlanner(cards);
  const rest = cards.filter((c) => c !== main);
  // Who stays when not all fit: live claims, stalled ones, waits, then the newest. The selection always stays.
  const rank = (c: FleetCard) => (c.holds.some((h) => !h.stalled) || launched?.get(c.name)?.problem ? 0 : c.stalled ? 1 : c.waiting ? 2 : 3);
  const byNeed = [...rest].sort((a, b) => rank(a) - rank(b) || b.lastAt - a.lastAt);
  const pick = (n: number): FleetCard[] => {
    const kept = byNeed.slice(0, n);
    const sel = rest.find((c) => c.name === selected);
    if (sel && n > 0 && !kept.includes(sel)) kept[kept.length - 1] = sel;
    return kept.sort((a, b) => a.firstAt - b.firstAt || a.name.localeCompare(b.name));
  };
  const pref = o.fill && Number.isFinite(maxRows) ? FLEET_FILL_ROWS : FLEET_BODY_ROWS;
  const done = (lines: string[], shown: number): FleetDraw => ({
    lines,
    cards: cards.length,
    more: cards.length - shown,
    detail,
    animating: fleetNeedsTick({ spinners, arrivals: fresh, now: o.now }),
  });

  if (width < FLEET_WIDE_MIN) {
    // Stacked: the planner first, then the rest, each FLEET_STACKED_ROWS lines (fewer only when one card would not fit).
    const order = [...(main ? [main] : []), ...byNeed];
    let body = o.share && Number.isFinite(maxRows) ? Math.max(FLEET_STACKED_ROWS, Math.min(FLEET_FILL_ROWS, Math.floor(maxRows / order.length) - 2)) : FLEET_STACKED_ROWS;
    let n = Math.min(order.length, Math.floor(maxRows / (body + 2)));
    if (n < 1) {
      n = 1;
      body = maxRows - 2;
    }
    const shown = main ? [main, ...pick(n - 1)].slice(0, n) : pick(n);
    return done(
      shown.flatMap((c) => draw(c, width, body)),
      shown.length
    );
  }

  // The rows the grid takes: as many grid rows as fit with at least 2 lines a card, else 1.
  const fitGrid = (need: number): { rows: number; body: number } | null => {
    for (const least of [2, 1]) {
      for (let g = need; g >= 1; g--) {
        const body = Math.min(pref, Math.floor(maxRows / g) - 2);
        if (body >= least) return { rows: g, body };
      }
    }
    return null;
  };

  if (main && !rest.length) {
    return done(draw(main, width, Math.min(pref, maxRows - 2)), 1);
  }
  const left = main ? Math.round(width * 0.45) : 0;
  const area = main ? width - left - 1 : width;
  const cols = Math.min(rest.length, main ? 2 : width >= 140 ? 3 : 2);
  const grid = fitGrid(Math.ceil(rest.length / cols));
  if (!grid) return { ...none, more: cards.length };
  const shown = pick(grid.rows * cols);
  const cell = Math.floor((area - (cols - 1)) / cols);
  const widths = Array.from({ length: cols }, (_, i) => (i === cols - 1 ? area - cell * (cols - 1) - (cols - 1) : cell));
  const gridLines: string[] = [];
  for (let r = 0; r * cols < shown.length; r++) {
    const row = shown.slice(r * cols, r * cols + cols);
    gridLines.push(...joinColumns(widths.map((w, i) => ({ lines: row[i] ? draw(row[i], w, grid.body) : [], width: w }))));
  }
  if (!main) return done(gridLines, shown.length);
  const tall = gridLines.length;
  const plannerLines = draw(main, left, tall - 2);
  return done(
    joinColumns([
      { lines: plannerLines, width: left },
      { lines: gridLines, width: area },
    ]),
    shown.length + 1
  );
}

// ── a launched process's log ────────────────────────────────────────────────

/** Lines of a log kept for the view at most: the newest ones. */
export const LAUNCH_LOG_LINES = 1000;

/**
 * Terminal escape sequences, as a harness's output may carry them: CSI (a
 * colour, a cursor move, an erase), OSC (a window title, a hyperlink), the
 * string sequences (DCS, SOS, PM, APC), and the short escapes (a charset, a
 * cursor save). The 8-bit forms too. A string sequence is taken up to its
 * terminator, within a bound, so one with none cannot swallow the log.
 */
const LOG_ESCAPES = new RegExp(
  [
    "(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]",
    "(?:\\x1b\\]|\\x9d)[^\\x07\\x1b\\x9c]{0,2048}(?:\\x07|\\x1b\\\\|\\x9c)",
    "(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])[^\\x1b\\x9c]{0,2048}(?:\\x1b\\\\|\\x9c)",
    "\\x1b[ -/]*[0-~]",
  ].join("|"),
  "g"
);
/** What is left that is not text: the other control characters, and the characters that reorder or hide text (bidi marks and overrides, zero-width ones). */
const LOG_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/**
 * A log's text as lines that are safe to draw: a harness's output is untrusted,
 * and nothing in it may move the cursor, recolour the pane or ring. Every
 * escape sequence and control character is taken out; a tab is two spaces; a
 * line a progress bar redrew with carriage returns is its last drawing; runs of
 * empty lines are one. At most `max` lines, the newest.
 */
export function cleanLogLines(text: string, max: number = LAUNCH_LOG_LINES): string[] {
  const out: string[] = [];
  for (const raw of text.replace(LOG_ESCAPES, "").split(/\r?\n|\u2028|\u2029/)) {
    const redrawn = raw.replace(/\r+$/, "");
    const line = redrawn
      .slice(redrawn.lastIndexOf("\r") + 1)
      .replace(/\t/g, "  ")
      .replace(LOG_CONTROLS, "")
      .replace(/\s+$/, "");
    if (!line && !out[out.length - 1]) continue;
    out.push(line);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out.slice(-Math.max(0, Math.floor(max)));
}

/** What the screen holds of the log open over the Fleet: the tail of the file, cleaned, or why there is none. */
export type LaunchLogData = {
  /** The launched process, by name. */
  name: string;
  /** The log file, for the owner to open elsewhere. */
  path?: string;
  /** The tail's lines, cleaned (`cleanLogLines`), oldest first. */
  lines: string[];
  /** The file is longer than what was read: the lines are its end only. */
  cut?: boolean;
  /** There is no log file (yet). */
  missing?: boolean;
  /** Why the file could not be read. */
  error?: string;
};

/** The log's heading detail: which process, and whether the view follows the newest line. */
export function launchLogDetail(data: LaunchLogData, scroll: number): string {
  return `${oneLine(data.name)} · ${scroll > 0 ? "scrolled back" : "following"}`;
}

/**
 * The log's body in at most `rows` lines of `width` (the heading is the
 * caller's): what the process is and how it is, then the last lines of its
 * log that fit, the newest at the bottom, `scroll` lines back from it. Each
 * line is cut to the width, not wrapped. Reports the largest scroll that still
 * moves the view.
 */
export function launchLogLines(data: LaunchLogData, o: { width: number; rows: number; scroll: number; paint: Paint; view?: LaunchView }): { lines: string[]; scrollMax: number } {
  const { width, paint, view } = o;
  const rows = Math.max(1, Math.floor(o.rows));
  const say = (tone: Tone, text: string) => fit(`  ${paint(tone, text)}`, width);
  const top: string[] = [];
  if (view) {
    const pid = view.launch.pid === null ? "" : paint("dim", ` · pid ${view.launch.pid}`);
    const said = (model: boolean, tail: string) => `  ${paint("mid", view.ref)}${paint("dim", ` · ${harnessWords(view.launch, model)} · `)}${paint(launchTone(view), launchSaid(view))}${tail}`;
    // What the process is and how it ended come before its model and its pid on a narrow screen.
    top.push(fit(firstFit([said(true, pid), said(false, pid), said(false, "")], width), width));
  }
  if (data.path) top.push(say("dim", oneLine(data.path)));
  if (data.error) top.push(say("yellow", `Could not read the log: ${oneLine(data.error)}`));
  else if (data.missing) top.push(say("dim", "No log file yet."));
  const all = [...(data.cut && data.lines.length ? [say("dim", "… earlier output not shown")] : []), ...data.lines.map((l) => fit(`  ${l}`, width))];
  if (!all.length && !data.error && !data.missing) all.push(say("dim", "Nothing written to the log yet."));
  const room = Math.max(1, rows - top.length);
  if (all.length <= room) return { lines: [...top, ...all].slice(0, rows), scrollMax: 0 };
  const scrollMax = Math.max(0, all.length - room + 1);
  const s = Math.max(0, Math.min(scrollMax, Math.floor(o.scroll)));
  const end = all.length - s;
  let avail = room - (s > 0 ? 1 : 0);
  let start = end - avail;
  if (start > 0) {
    avail -= 1;
    start = end - avail;
  }
  start = Math.max(0, start);
  const above = start > 0 ? [say("dim", `↑ ${start} earlier ${start === 1 ? "line" : "lines"} · k scrolls back`)] : [];
  const below = s > 0 ? [say("accent", `↓ ${s} newer ${s === 1 ? "line" : "lines"} · G jumps to the latest`)] : [];
  return { lines: [...top, ...above, ...all.slice(start, end), ...below].slice(0, rows), scrollMax };
}
