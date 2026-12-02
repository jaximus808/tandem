/**
 * The live screen's feed: what makes the pane change the moment something
 * happens, with no reload key.
 *
 * The pane's state has two halves (state.ts), and each reloads on its own
 * trigger, then the two are merged into one state:
 *
 *   - the local half (the rules, the questions, the rule fires) when anything
 *     changes in the folder that holds them. The files are replaced by rename,
 *     so the folder is watched, not the files. A folder that does not exist yet
 *     (it appears with the first rule or question) or a watch that fails falls
 *     back to the `--interval` timer, which tries to watch again each time.
 *   - the board half when the server's websocket says the canvas changed. The
 *     pane only listens: it sends nothing. While the socket is down it polls
 *     every 2 seconds and reconnects with a growing, capped, jittered delay;
 *     while it is up a slow safety read runs every 15 seconds. A runtime with no
 *     `WebSocket` (Node before 22) polls on `--interval`.
 *
 * Bursts are coalesced: the first event schedules one read `debounceMs` later
 * and the events after it, until that read, add nothing. So a landing that
 * writes the questions file and the fires file a few milliseconds apart is one
 * read, one applied state and, in alertsFor, one transition.
 *
 * The boards used from each folder (folders.json, which the gateway rewrites on
 * every connect) are followed too: an event for that file, and each safety or
 * fallback read of the local files, calls `onFolders` (debounced), and never
 * reads the local files or the board. `folderFollower` tells whether the
 * rewrite added a board for this folder: a cheap stat first, then
 * `boardsForFolder` only when the file changed (this folder's boards: those
 * used from it or from a folder above it up to its workspace, so a board an
 * agent makes from ~/ws reaches a pane in ~/ws/repo). `followFolderBoards` decides:
 * a pane with no board switches to the new one; a pane on a board gets a note.
 *
 * Switching boards (`switchBoard`) replaces the board half at once with the new
 * board's placeholder, closes the old board's socket, drops any read of the old
 * board still on its way, and reads the new one; the folder watcher and the
 * local half are not touched.
 *
 * Every watcher, socket and timer comes from a factory in the options, so the
 * tests drive the feed with fakes and no real sleeps. `stop` closes them all.
 */
import fs from "node:fs";
import path from "node:path";

import { decisionsPath } from "../decisions.js";
import { boardsForFolder, foldersPath, type FolderBoard } from "../folders.js";
import { plain } from "./approve.js";
import { firesPath, questionsPath } from "../vcs.js";
import type { FleetEvent } from "./fleet.js";
import { mergePaneState, type PaneBoard, type PaneLocal, type PaneState } from "./state.js";

type Env = Record<string, string | undefined>;

/** The header's word for the board's feed. */
export type FeedWord = "live" | "polling";

/** setTimeout and clearTimeout, injectable. */
export type PaneTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type PaneWatcher = { close(): void };

/**
 * Watch the folder `dir`. `onChange` gets each event's file name, or null when
 * the platform gives none; `onError` means the watcher is dead. Throws when the
 * folder cannot be watched (it does not exist).
 */
export type WatchFactory = (dir: string, onChange: (file: string | null) => void, onError: (err: unknown) => void) => PaneWatcher;

/** The part of a WebSocket the pane uses: four handlers and `close`. It never sends. */
export type PaneSocket = {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
};

/** Open a socket to `url`. */
export type SocketFactory = (url: string) => PaneSocket;

export type PaneFeedOptions = {
  /** One read of the local half. Synchronous. */
  readLocal: () => PaneLocal;
  /** One read of the board half. Never rejects in practice (loadPaneBoard); a rejection keeps the last half. */
  readBoard: () => Promise<PaneBoard>;
  /** Each merged state, once per read. Never before both halves were read once. */
  onState: (state: PaneState) => void;
  /** The board's feed changed: `live` when the socket is open, `polling` otherwise. */
  onFeed?: (word: FeedWord) => void;
  /** The slow clock, for relative times ("2m ago") to advance with no event. */
  onTick?: () => void;
  /**
   * Each lifecycle `activity` message as the socket sends it (claimed,
   * completed, contended and so on), before the read it also asks for: the
   * Fleet draws it at once (fleet.ts fleetEventOfMessage).
   */
  onActivity?: (data: string) => void;
  /** The folder the local files live in, and their names: events for other names are ignored. */
  watchDir: string;
  watchFiles: string[];
  /** folders.json's name in `watchDir`: an event for it calls `onFolders`, not a local read. */
  foldersFile?: string;
  /** folders.json may have changed: debounced after its event, and on each safety or fallback read. Reads nothing by itself. */
  onFolders?: () => void;
  /** Null or absent: no watching, the local half is read on `intervalMs`. */
  watch?: WatchFactory | null;
  /** Null or absent: no socket (a runtime without WebSocket), the board is read on `intervalMs`. */
  socket?: SocketFactory | null;
  /** The socket's URL for a canvas code (paneSocketUrl). */
  socketUrl: (code: string) => string;
  timers?: PaneTimers;
  /** For the reconnect jitter. Default Math.random. */
  random?: () => number;
  /** `--interval`: the fallback timer. */
  intervalMs: number;
  /** Default 100. */
  debounceMs?: number;
  /** How often the board is read while the socket is down. Default 2000. */
  downPollMs?: number;
  /** The safety read while the socket is up, and of the watched local files. Default 15000. */
  safetyMs?: number;
  /** Default 10000. */
  tickMs?: number;
  /** The first reconnect delay, doubled each failure up to `reconnectMaxMs`. Defaults 1000 and 30000. */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
};

export type PaneFeed = {
  /** Watch, read both halves, connect once the board half names a canvas. */
  start(): void;
  /** Close the socket and the watcher and clear every timer. Nothing is applied after it. */
  stop(): void;
  /** Read the local half soon (debounced): after the pane itself wrote a local file. */
  reloadLocal(): void;
  /** Read the board half soon (debounced): after the pane itself changed the board. */
  reloadBoard(): void;
  /**
   * The pane switched boards: `board` (the new board, not read yet) replaces
   * the board half now and is applied; the old board's socket closes, a read
   * of the old board still on its way is dropped when it lands, the new board
   * is read at once and its socket opened. The local half and its watcher are
   * left as they are. `readBoard` must already read the new board.
   */
  switchBoard(board: PaneBoard): void;
  /** Change the local half now and apply it, with no read: an answered card leaves the screen at once. */
  patchLocal(fn: (local: PaneLocal) => PaneLocal): void;
  /** The board's feed right now. */
  feed(): FeedWord;
  /** The local folder is being watched. */
  watching(): boolean;
};

export const PANE_DEBOUNCE_MS = 100;
export const PANE_DOWN_POLL_MS = 2000;
export const PANE_SAFETY_MS = 15000;
export const PANE_TICK_MS = 10000;
export const PANE_RECONNECT_BASE_MS = 1000;
export const PANE_RECONNECT_MAX_MS = 30000;

export const realTimers: PaneTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** `fs.watch` on a folder. It does not keep the process alive. */
export const fsWatch: WatchFactory = (dir, onChange, onError) => {
  const w = fs.watch(dir, { persistent: false }, (_event, file) => onChange(file === null || file === undefined ? null : String(file)));
  w.on("error", onError);
  return { close: () => w.close() };
};

/** The runtime's own WebSocket, or null where there is none (Node before 22). No dependency, no polyfill. */
export function runtimeSocket(g: object = globalThis): SocketFactory | null {
  const Ctor = (g as { WebSocket?: new (url: string) => PaneSocket }).WebSocket;
  return typeof Ctor === "function" ? (url) => new Ctor(url) : null;
}

/** The server's websocket for a canvas, as the web board opens it: `/ws?code=CODE`, ws for http, wss for https. */
export function paneSocketUrl(apiUrl: string, code: string): string {
  const base = apiUrl.replace(/\/$/, "").replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
  return `${base}/ws?code=${encodeURIComponent(code)}`;
}

/** The folder the three local files live in, and their names. */
export function paneWatchTarget(env: Env): { dir: string; files: string[] } {
  const rules = decisionsPath(env);
  return { dir: path.dirname(rules), files: [rules, questionsPath(env), firesPath(env)].map((f) => path.basename(f)) };
}

/**
 * Whether a socket message means the board changed: a `state` push (every
 * mutation sends one) or a lifecycle `activity` fact (it carries `actionId`).
 * The bare `activity` pulse is not: the server sends `{"type":"activity",
 * "action":"read"}` on every agent read, the pane's own board reads included,
 * so reloading on it would loop. `fleet.waiting` and `access` are not either.
 */
export function boardChanged(data: unknown): boolean {
  if (typeof data !== "string") return false;
  // A state push is the whole canvas: tell it by its first field instead of parsing it all.
  const head = /^\s*\{\s*"type"\s*:\s*"([^"]*)"/.exec(data.slice(0, 80));
  if (head && head[1] === "state") return true;
  if (head && head[1] !== "activity") return false;
  let msg: { type?: unknown; actionId?: unknown } | null;
  try {
    msg = JSON.parse(data);
  } catch {
    return false;
  }
  if (msg?.type === "state") return true;
  return msg?.type === "activity" && typeof msg.actionId === "string" && msg.actionId !== "";
}

/** The local half without the questions in `ids`: what an answer just closed. */
export function withoutQuestions(local: PaneLocal, ids: Iterable<string>): PaneLocal {
  const gone = new Set(ids);
  return gone.size ? { ...local, questions: local.questions.filter((q) => !gone.has(q.id)) } : local;
}

export function createPaneFeed(o: PaneFeedOptions): PaneFeed {
  const t = o.timers ?? realTimers;
  const random = o.random ?? Math.random;
  const debounceMs = o.debounceMs ?? PANE_DEBOUNCE_MS;
  const downPollMs = o.downPollMs ?? PANE_DOWN_POLL_MS;
  const safetyMs = o.safetyMs ?? PANE_SAFETY_MS;
  const tickMs = o.tickMs ?? PANE_TICK_MS;
  const baseMs = o.reconnectBaseMs ?? PANE_RECONNECT_BASE_MS;
  const maxMs = o.reconnectMaxMs ?? PANE_RECONNECT_MAX_MS;
  const files = new Set(o.watchFiles);

  let started = false;
  let stopped = false;
  let local: PaneLocal | null = null;
  let board: PaneBoard | null = null;
  let word: FeedWord = "polling";

  let localSoon: unknown;
  let foldersSoon: unknown;
  let localTimer: unknown;
  let boardSoon: unknown;
  let boardTimer: unknown;
  let reconnectTimer: unknown;
  let tickTimer: unknown;
  const clear = (h: unknown) => {
    if (h !== undefined) t.clearTimeout(h);
  };

  const apply = () => {
    if (!stopped && local && board) o.onState(mergePaneState(local, board));
  };
  const setWord = (w: FeedWord) => {
    if (w === word) return;
    word = w;
    if (!stopped) o.onFeed?.(w);
  };

  // ── the local half ──

  let watcher: PaneWatcher | null = null;
  const dropWatcher = () => {
    const w = watcher;
    watcher = null;
    try {
      w?.close();
    } catch {
      /* already closed */
    }
  };
  const startWatching = () => {
    if (!o.watch || watcher || stopped) return;
    try {
      const w = o.watch(
        o.watchDir,
        (file) => {
          if (watcher !== w) return;
          const name = file === null ? null : path.basename(file);
          if (name === null || name === o.foldersFile) foldersChanged();
          if (name === null || files.has(name)) reloadLocal();
        },
        () => {
          if (watcher !== w) return;
          dropWatcher();
          scheduleLocalTimer();
        }
      );
      watcher = w;
    } catch {
      watcher = null;
    }
  };
  const scheduleLocalTimer = () => {
    if (stopped) return;
    clear(localTimer);
    // Watched: a slow safety read. Not: the fallback timer, which tries to watch again first.
    localTimer = t.setTimeout(() => {
      localTimer = undefined;
      startWatching();
      readLocalNow();
      foldersChanged();
    }, watcher ? safetyMs : o.intervalMs);
  };
  const readLocalNow = () => {
    if (stopped) return;
    clear(localSoon);
    localSoon = undefined;
    try {
      local = o.readLocal();
    } catch {
      /* keep the last half */
    }
    apply();
    scheduleLocalTimer();
  };
  function reloadLocal() {
    if (stopped || localSoon !== undefined) return;
    localSoon = t.setTimeout(readLocalNow, debounceMs);
  }
  /** folders.json may have changed: tell the screen once, after the debounce. */
  function foldersChanged() {
    if (stopped || !o.onFolders || foldersSoon !== undefined) return;
    foldersSoon = t.setTimeout(() => {
      foldersSoon = undefined;
      if (!stopped) o.onFolders?.();
    }, debounceMs);
  }

  // ── the board half ──

  let boardLoading = false;
  let boardAgain = false;
  /** Bumped by a switch: a read started before it is of the old board, and is dropped. */
  let boardGen = 0;
  let socket: PaneSocket | null = null;
  let socketOpen = false;
  let socketCode: string | null = null;
  let failures = 0;

  const scheduleBoardTimer = () => {
    if (stopped) return;
    clear(boardTimer);
    const ms = socketOpen ? safetyMs : o.socket && board?.code ? downPollMs : o.intervalMs;
    boardTimer = t.setTimeout(() => {
      boardTimer = undefined;
      void readBoardNow();
    }, ms);
  };
  function reloadBoard() {
    if (stopped || boardSoon !== undefined) return;
    boardSoon = t.setTimeout(() => void readBoardNow(), debounceMs);
  }
  const readBoardNow = async () => {
    if (stopped) return;
    clear(boardSoon);
    boardSoon = undefined;
    // A read in flight may predate the change that asked for this one: read once more after it.
    if (boardLoading) {
      boardAgain = true;
      return;
    }
    boardLoading = true;
    boardAgain = false;
    clear(boardTimer);
    boardTimer = undefined;
    const wasOffline = board?.offline === true;
    const gen = boardGen;
    try {
      const next = await o.readBoard();
      if (!stopped && gen === boardGen) board = next;
    } catch {
      /* keep the last half */
    } finally {
      if (gen === boardGen) boardLoading = false;
    }
    // A read of the board switched away from: dropped; the new board's read owns the timers.
    if (stopped || gen !== boardGen) return;
    apply();
    afterBoard(wasOffline);
    if (boardAgain) reloadBoard();
    scheduleBoardTimer();
  };

  const detach = (s: PaneSocket) => {
    s.onopen = null;
    s.onmessage = null;
    s.onclose = null;
    s.onerror = null;
    try {
      s.close();
    } catch {
      /* already closed */
    }
  };
  /** The socket closed, failed, or never opened: poll every 2 seconds and reconnect later, each time later. */
  const down = (s: PaneSocket | null) => {
    if (s) detach(s);
    socket = null;
    socketOpen = false;
    setWord("polling");
    if (stopped) return;
    failures++;
    const raw = Math.min(maxMs, baseMs * 2 ** (failures - 1));
    clear(reconnectTimer);
    reconnectTimer = t.setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, Math.round(raw * (1 + 0.25 * random())));
    scheduleBoardTimer();
  };
  const connect = () => {
    clear(reconnectTimer);
    reconnectTimer = undefined;
    const code = board?.code;
    if (stopped || !o.socket || !code) return;
    let s: PaneSocket;
    try {
      s = o.socket(o.socketUrl(code));
    } catch {
      down(null);
      return;
    }
    socket = s;
    socketCode = code;
    socketOpen = false;
    s.onopen = () => {
      if (socket !== s) return;
      socketOpen = true;
      failures = 0;
      setWord("live");
      // Whatever changed while it was down: one read, through the gateway, which renews its canvas token when it must.
      reloadBoard();
    };
    s.onmessage = (ev) => {
      if (socket !== s || !boardChanged(ev?.data)) return;
      const data = ev.data as string;
      // A lifecycle fact (not a state push): handed over as it came, then the board is read as before.
      if (o.onActivity && !/^\s*\{\s*"type"\s*:\s*"state"/.test(data.slice(0, 40))) o.onActivity(data);
      reloadBoard();
    };
    s.onerror = () => {
      if (socket === s) down(s);
    };
    s.onclose = () => {
      if (socket === s) down(s);
    };
  };
  /** After a board read: connect when there is a canvas and no socket, and at once when the server just came back. */
  const afterBoard = (wasOffline: boolean) => {
    const code = board?.code ?? null;
    if (!o.socket || !code) return;
    if (socket && socketCode !== code) {
      detach(socket);
      socket = null;
      socketOpen = false;
      setWord("polling");
    }
    if (socket) return;
    if (reconnectTimer === undefined) connect();
    else if (wasOffline && !board?.offline) {
      failures = 0;
      connect();
    }
  };

  // ── the clock ──

  const scheduleTick = () => {
    if (stopped || !o.onTick) return;
    tickTimer = t.setTimeout(() => {
      tickTimer = undefined;
      if (stopped) return;
      o.onTick?.();
      scheduleTick();
    }, tickMs);
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      startWatching();
      readLocalNow();
      void readBoardNow();
      scheduleTick();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const h of [localSoon, foldersSoon, localTimer, boardSoon, boardTimer, reconnectTimer, tickTimer]) clear(h);
      localSoon = foldersSoon = localTimer = boardSoon = boardTimer = reconnectTimer = tickTimer = undefined;
      dropWatcher();
      if (socket) detach(socket);
      socket = null;
      socketOpen = false;
    },
    reloadLocal,
    reloadBoard,
    switchBoard(next) {
      if (stopped) return;
      boardGen++;
      board = next;
      // A read of the old board in flight is dropped when it lands: the new one starts now.
      boardLoading = false;
      boardAgain = false;
      clear(boardSoon);
      boardSoon = undefined;
      if (socket) detach(socket);
      socket = null;
      socketOpen = false;
      failures = 0;
      clear(reconnectTimer);
      reconnectTimer = undefined;
      setWord("polling");
      apply();
      void readBoardNow();
      connect();
    },
    patchLocal(fn) {
      if (stopped || !local) return;
      local = fn(local);
      apply();
    },
    feed: () => word,
    watching: () => watcher !== null,
  };
}

// ── a board made for this folder while the pane runs ──────────────────────

/** folders.json's folder and name, for the feed: followed by the watcher only when it is the local files' folder. */
export function paneFoldersTarget(env: Env): { dir: string; file: string } {
  const file = foldersPath(env);
  return { dir: path.dirname(file), file: path.basename(file) };
}

/**
 * New boards recorded for `cwd` since the last look. `check` stats folders.json
 * first and reads it (`boardsForFolder`, one git call) only when it was
 * rewritten; a rewrite that adds no board for this folder (a `lastUsed` bump,
 * another folder's entry) returns nothing. `known`: the boards already seen,
 * by code.
 */
export function folderFollower(o: { cwd: string; env: Env; known: string[]; boardsFor?: (dir: string, env: Env) => FolderBoard[] }): { check(): FolderBoard[]; know(code: string): void } {
  const file = foldersPath(o.env);
  const boardsFor = o.boardsFor ?? boardsForFolder;
  const seen = new Set(o.known.map((c) => c.toUpperCase()));
  let last: string | undefined;
  const stamp = () => {
    try {
      const st = fs.statSync(file);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return "none";
    }
  };
  return {
    check() {
      const now = stamp();
      if (now === last) return [];
      last = now;
      const fresh = boardsFor(o.cwd, o.env).filter((b) => !seen.has(b.code.toUpperCase()));
      for (const b of fresh) seen.add(b.code.toUpperCase());
      return fresh;
    },
    /** A board the pane itself records here (opened by the owner): not news when the rewrite shows it. */
    know(code: string) {
      seen.add(code.toUpperCase());
    },
  };
}

/**
 * What a new board for this folder does to the pane: with no board on screen
 * (`following`), switch to the newest; on a board the owner chose (or the one
 * this folder already had), a one-line note and nothing moves. The board on
 * screen is never news.
 */
export function followFolderBoards(o: {
  check: () => FolderBoard[];
  following: () => boolean;
  current: () => string | undefined;
  switchTo: (board: FolderBoard) => void;
  note: (text: string) => void;
}): () => void {
  return () => {
    const current = o.current()?.toUpperCase();
    const fresh = o.check().filter((b) => b.code.toUpperCase() !== current);
    if (!fresh.length) return;
    const newest = fresh[0];
    if (o.following()) o.switchTo(newest);
    else o.note(`New board for this folder: ${plain(newest.name) || newest.code} (${plain(newest.code)}). b opens it.`);
  };
}

// ── what changed on the board ───────────────────────────────────────────────

/** A ticket row marked for a moment: the word on it, the state whose colour it takes, and when it arrived (ms). */
export type BoardFlash = { marker: string; state: string; at: number };

/** One ticket whose state changed: its id, its ref, the marker word and the state it is in now. */
export type BoardChange = { taskId: string; ticketId?: string; marker: string; state: string };

/** The marker for a ticket now in `state` that was in `before` (undefined: new on the board). Undefined: nothing to mark. */
export function changeMarker(before: string | undefined, state: string): string | undefined {
  if (before === state) return undefined;
  if (state === "executing") return "claimed";
  if (state === "done") return "landed";
  if (state === "failed") return "failed";
  if (state === "rejected") return "refused";
  if (state === "proposed") return "proposed";
  if (state === "approved") return before === "executing" ? "released" : before === "done" ? "sent back" : "approved";
  return undefined;
}

/**
 * Two reads of the same board, both with its tickets: what the board half of
 * `next` says against `previous` is news. False for a first read (`previous`
 * null), one after the board was offline or still being read (just switched
 * to), and across a switch to another board.
 */
export function sameBoardRead(previous: PaneState | null, next: PaneState): previous is PaneState {
  if (!previous) return false;
  const sameBoard = (previous.canvas?.code ?? previous.code) === (next.canvas?.code ?? next.code);
  return sameBoard && !previous.offline && !previous.reading && !!previous.tickets && !next.offline && !next.reading && !!next.tickets;
}

/**
 * The tickets whose state changed from one read of the board to the next, with
 * the marker each takes: `claimed`, `landed`, `failed`, `refused` (rejected),
 * `approved`, `released` (a claim let go), `sent back` (reworked), `proposed`
 * (new on the board), and `parked` for a ticket with a new open decision
 * question. None for a first read: `previous` null, or one that had no board
 * (offline, reading a board just switched to, or another board).
 */
export function boardChanges(previous: PaneState | null, next: PaneState): BoardChange[] {
  if (!previous) return [];
  const out: BoardChange[] = [];
  if (sameBoardRead(previous, next)) {
    const all = (s: PaneState) => [...(s.tickets?.epics.flatMap((e) => e.tickets) ?? []), ...(s.tickets?.loose ?? [])];
    const before = new Map(all(previous).map((t) => [t.id, t.state]));
    for (const t of all(next)) {
      const marker = changeMarker(before.get(t.id), t.state);
      if (marker) out.push({ taskId: t.id, ...(t.ticketId ? { ticketId: t.ticketId } : {}), marker, state: t.state });
    }
  }
  // A ticket parked on a decision question: from the local questions file, not the server.
  const asked = new Set(previous.waitingOnYou.questions.map((q) => q.id));
  const parked = new Set<string>();
  for (const q of next.waitingOnYou.questions) {
    const id = q.ticket?.taskId;
    if (!id || asked.has(q.id) || parked.has(id)) continue;
    parked.add(id);
    out.push({ taskId: id, ...(q.ticket?.ticketId ? { ticketId: q.ticket.ticketId } : {}), marker: "parked", state: "parked" });
  }
  return out;
}

/** A socket fact as a change on its ticket's row, before the read it causes. Null for a fact that changes no ticket's state. */
export function changeOfFact(e: FleetEvent): BoardChange | null {
  if (e.kind === "epic" || !e.actionId) return null;
  const by: Partial<Record<FleetEvent["verb"], [string, string]>> = {
    claimed: ["claimed", "executing"],
    approved: ["approved", "approved"],
    rejected: ["refused", "rejected"],
    released: ["released", "approved"],
    requeued: ["released", "approved"],
    claim_expired: ["released", "approved"],
    reworked: ["sent back", "approved"],
    proposed: ["proposed", "proposed"],
    completed: e.state === "failed" || e.error ? ["failed", "failed"] : ["landed", "done"],
  };
  const hit = by[e.verb];
  return hit ? { taskId: e.actionId, ...(e.ticketId ? { ticketId: e.ticketId } : {}), marker: hit[0], state: hit[1] } : null;
}

/** The same marker on the same ticket within this is one change: the read that confirms a socket fact does not mark it again. */
const FLASH_MATCH_MS = 15_000;

export type BoardFlashes = {
  /** A read's changes (boardChanges), arriving `now`. */
  read(changes: BoardChange[], now: number): void;
  /** A socket fact. False when it marks nothing new, or before the first read. */
  live(fact: FleetEvent, now: number): boolean;
  /** The marks still settling at `now`, by ticket id. */
  current(now: number): ReadonlyMap<string, BoardFlash>;
  /** A switch to another board: nothing is marked, and the next read is a first read again. */
  reset(): void;
};

/** The rows marked on screen, from the reads and the socket. Each lasts FLEET_SETTLE_MS on screen; renderPane draws it. */
export function createBoardFlashes(settleMs: number): BoardFlashes {
  let marks = new Map<string, BoardFlash>();
  let ready = false;
  const add = (c: BoardChange, now: number): boolean => {
    const had = marks.get(c.taskId);
    if (had && had.marker === c.marker && now - had.at < FLASH_MATCH_MS) return false;
    marks.set(c.taskId, { marker: c.marker, state: c.state, at: now });
    return true;
  };
  return {
    read(changes, now) {
      for (const c of changes) add(c, now);
      ready = true;
    },
    live(fact, now) {
      const c = ready ? changeOfFact(fact) : null;
      return c ? add(c, now) : false;
    },
    current(now) {
      // Kept past the settle as long as the read that confirms a socket fact may take.
      for (const [id, f] of marks) if (now - f.at >= FLASH_MATCH_MS) marks.delete(id);
      return new Map([...marks].filter(([, f]) => now - f.at < settleMs));
    },
    reset() {
      marks = new Map();
      ready = false;
    },
  };
}
