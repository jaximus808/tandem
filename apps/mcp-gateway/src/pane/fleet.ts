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
 */
import type { PaneState, PaneWorkingRow } from "./state.js";
import { agentTone, box, dot, fit, joinColumns, visibleWidth, type Paint, type Tone } from "./theme.js";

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
  /** The card with the selection, by agent name: drawn with the accent border. */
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

const NOT_AN_AGENT = new Set(["", "human", "agent", "owner", "anonymous", "unknown"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An actor as a card's name: by roster name, by id, `agent:<name>`; undefined for a human, a policy, or an id nobody is named by. */
function resolver(agents: FleetAgent[]): (actor: string | undefined) => string | undefined {
  const names = new Set(agents.map((a) => a.name));
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id as string, a.name]));
  return (actor) => {
    const s = (actor ?? "").trim();
    const bare = s.startsWith("agent:") ? s.slice(6).trim() : s;
    if (names.has(bare)) return bare;
    if (byId.has(s)) return byId.get(s);
    if (NOT_AN_AGENT.has(bare.toLowerCase()) || /^(policy|human|owner|user):/i.test(bare) || UUID.test(bare)) return undefined;
    return bare;
  };
}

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

/** One card as the selection moves over it: its name, the ticket `i` opens (the claim it holds, a live one first), and who `w` watches (its roster id and model). */
export type FleetPick = { name: string; taskId?: string; agentId?: string; model?: string };

/** The cards in the order j and k move over them: the wide planner first, then the rest as the grid reads. */
export function fleetPicks(state: PaneState): FleetPick[] {
  const cards = fleetCards(state);
  const main = mainPlanner(cards);
  return [...(main ? [main] : []), ...cards.filter((c) => c !== main)].map((c) => {
    const hold = c.holds.find((h) => !h.stalled) ?? c.holds[0];
    return { name: c.name, ...(hold ? { taskId: hold.taskId } : {}), ...(c.id ? { agentId: c.id } : {}), ...(c.model ? { model: c.model } : {}) };
  });
}

// ── drawing ─────────────────────────────────────────────────────────────────

/** "claude-opus-5-5" → "opus 5.5"; anything else as given. */
export function modelLabel(model: string | undefined): string {
  const m = /^(?:claude-)?([a-z]+)-(\d+)(?:[-.](\d+))?(?:-\d{8})?$/i.exec((model ?? "").trim());
  return m ? `${m[1]} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : oneLine(model);
}

/** A short commit hash in a result, the way the hero shows a completion: `b19f04e`. */
function shaIn(result: string | undefined): string | undefined {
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
    case "completed":
      if (e.state === "failed") return { call: "task_complete", arg: ref, result: `failed${e.error ? `: ${e.error}` : ""}`, bad: true };
      return { call: "task_complete", arg: ref, result: shaIn(e.result) ?? (oneLine(e.result?.split("\n")[0]) || "done") };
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

/** What a card's top border says on the right: the ticket it holds, `stalled`, `planner`, `queue` or `idle`. */
function holdsWord(card: FleetCard, paint: Paint): string {
  if (card.holds.length) {
    const ref = (h: PaneWorkingRow) => oneLine(h.ticketId) || h.taskId.slice(0, 8);
    const first = card.holds.find((h) => !h.stalled) ?? card.holds[0];
    const more = card.holds.length > 1 ? ` +${card.holds.length - 1}` : "";
    return card.stalled ? paint("accent", `${ref(first)}${more} stalled`) : paint("dim", `${ref(first)}${more}`);
  }
  return paint("dim", card.planner ? "planner" : card.waiting ? "queue" : "idle");
}

function drawCard(card: FleetCard, events: FleetEvent[], o: { width: number; body: number; selected: boolean } & CardCtx): { lines: string[]; fresh: number[]; spinner: boolean } {
  const { paint } = o;
  const mine = events.slice(-FLEET_CARD_EVENTS);
  const { rows, fresh, spinner } = cardRows(card, mine, o.width - 4, o);
  // Nothing on the board from it: when it was last seen.
  if (!rows.length) rows.push(paint("dim", Number.isFinite(card.lastAt) ? `seen ${spanOf(o.now - card.lastAt)} ago` : "nothing on the board yet"));
  // The newest at the bottom; when the card is full, the oldest scroll off the top.
  const body = rows.slice(-Math.max(1, o.body));
  // The name keeps its room: the model goes first, then the ticket's ref beside `stalled`.
  const model = modelLabel(card.model);
  const ink: Tone = card.stalled ? "dim" : "mid";
  const mark = paint(card.stalled ? "dim" : card.tone, card.planner ? "■" : "●");
  // The selection: the accent border, and `▸` for a screen without colour.
  const name = `${o.selected ? paint("accent", "▸ ") : ""}${mark} ${paint(ink, card.name)}`;
  const room = (right: string) => o.width - 6 - (right ? visibleWidth(right) + 3 : 0);
  let right = holdsWord(card, o.paint);
  let title = model ? `${name}${paint("dim", ` · ${model}`)}` : name;
  if (visibleWidth(title) > room(right)) title = name;
  if (visibleWidth(title) > room(right) && card.stalled) right = paint("accent", "stalled");
  const lines = box(body, { width: o.width, title, right, height: o.body + 2, focused: o.selected, paint });
  // A spinner scrolled off the card is not on screen.
  return { lines, fresh, spinner: spinner && body.length > 0 };
}

/** What renderFleet drew. */
export type FleetDraw = {
  /** The cards, laid out, every line exactly `width` columns. Empty: no card fits (the section shrinks to its heading), or there is no card. */
  lines: string[];
  /** Every card that qualifies, drawn or not. */
  cards: number;
  /** The cards left out for room. */
  more: number;
  /** The heading's counts: `4 agents · 2 working · 1 stalled`. */
  detail: string;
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
 */
export function renderFleet(state: PaneState, o: { width: number; maxRows?: number; now: number; paint: Paint; fill?: boolean; share?: boolean; view?: FleetRenderView }): FleetDraw {
  const width = Math.floor(o.width);
  const maxRows = o.maxRows === undefined ? Infinity : Math.floor(o.maxRows);
  const cards = fleetCards(state);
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
    const d = drawCard(c, byCard.get(c.name) ?? [], { ...ctx, width: w, body, selected: c.name === selected });
    fresh.push(...d.fresh);
    if (d.spinner) spinners++;
    return d.lines;
  };

  const main = mainPlanner(cards);
  const rest = cards.filter((c) => c !== main);
  // Who stays when not all fit: live claims, stalled ones, waits, then the newest. The selection always stays.
  const rank = (c: FleetCard) => (c.holds.some((h) => !h.stalled) ? 0 : c.stalled ? 1 : c.waiting ? 2 : 3);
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
