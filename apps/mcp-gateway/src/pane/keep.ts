/**
 * The keeper in the live screen's Fleet: one line at the top of the section,
 * and one red row under it for each ticket the keeper gave up on.
 *
 * The keeper is the process `tdmcli keep` runs (keep/run.ts): it starts a
 * worker for each ready ticket and starts a dead worker's ticket again. All
 * the pane knows of it is the board's keep.json (keep/state.ts) and whether a
 * process with its pid exists. Nothing here starts a keeper.
 *
 * What is shown is keep/status.ts `keptOf`, the rule board_status answers
 * from, read against the tickets and epics this state holds. So the pane and
 * board_status agree on whether a stopped keeper is still shown and on which
 * tickets still need the owner:
 *
 *   KEEPING       the file has no `stopped` and its process exists: the scope
 *                 (`the board`, or the epic's title), how long it has run, and
 *                 `until <time>` when the run has a limit.
 *   KEEP STOPPED  the file says `stopped`, with the reason in plain words; or
 *                 it does not and the process is gone (`died: no reason
 *                 recorded`). Shown for KEPT_SHOWN_MS after it stopped (a
 *                 dead one: after its last tick), and for as long as a ticket
 *                 it gave up on still needs its owner.
 *
 * A ticket in `gaveUp` that the board now has as done, failed or rejected
 * needs nobody, and has no row.
 *
 * The line is a pick of the Fleet like a launched process's row (`j` and `k`
 * reach it). `T` on a live one asks, then sends SIGTERM to the keeper's pid
 * and to nothing else (keep/stop.ts): its workers keep running. A gave-up
 * ticket's row is a pick too: `o` opens the log of the last worker started for
 * it, in the view a launched process's log has, and `i` opens the ticket.
 *
 * A state with no `keep` draws nothing of this, and fleet.ts then draws
 * exactly what it drew before the keeper existed.
 *
 * `createKeepReads` is what the live screen reads keep.json through, at the
 * pace it reads the launches at (index.ts): one `stat` on a board with no
 * keep.json, one `stat` and one signal 0 on a board with a live keeper, and a
 * read of the file only when it changed. No request is made.
 */
import fs from "node:fs";
import path from "node:path";

import { keepPath, pidAlive, readKeep, type KeepFile } from "../keep/state.js";
import { keptOf, type KeptStopReason } from "../keep/status.js";
import { stopKeeper, type KeepStopResult } from "../keep/stop.js";
import { launchLogPath } from "../launch/spawn.js";
import type { PaneState } from "./state.js";
import { fit, padTo, visibleWidth, type Paint, type Tone } from "./theme.js";

type Env = Record<string, string | undefined>;

/** Rows of gave-up tickets under the keeper line at most; with the Fleet taking the screen. */
export const KEEP_GAVE_UP_ROWS = 4;
export const KEEP_GAVE_UP_ROWS_FILL = 8;

/** The name the keeper line is selected by. No agent's card and no launched row has it. */
export const KEEPER_PICK = "keep:";
/** The name a gave-up ticket's row is selected by. */
export const gaveUpPickKey = (taskId: string) => `keep:${taskId}`;
/** Whether a pick's name is the keeper line's or a gave-up row's: neither is an agent, so there is no session to watch. */
export const isKeepPick = (name: string | undefined) => !!name?.startsWith("keep:");

/** What the live screen holds of the board's keeper, set on the state beside `launches`. */
export type PaneKeep = {
  /** keep.json as it was last read. */
  keep: KeepFile;
  /** The file has no `stopped` and a process with its pid exists (keep/state.ts `keeperAlive`), as of the last refresh. */
  alive: boolean;
  /** The launch whose log each gave-up ticket's `log` is, by task id: what `o` opens it by. A ticket with no `log`, or one that is not a log of this board's launches, has no entry. */
  logs?: Record<string, string>;
  /** The owner stopped it from here and its file does not say `stopped` yet. */
  stopping?: true;
};

/** One ticket the keeper gave up on, as its row shows it. */
export type KeepGaveUpView = {
  taskId: string;
  /** `TDM-12`, or `task 1a2b3c4d` for a task with no ticket id. */
  ref: string;
  /** Workers started for it in this run. */
  starts: number;
  /** The launch its log is read by (`PaneKeep.logs`). Absent: no key is offered. */
  log?: string;
};

/** The keeper as the Fleet shows it. */
export type KeepView = {
  pid: number;
  alive: boolean;
  /** A stop was sent from here and the keeper has not written `stopped` yet. */
  stopping: boolean;
  /** `the board`, or the epic's title (`epic 1a2b3c4d` for an epic the board read does not hold). */
  scope: string;
  /** When it started, and its time limit when it has one (ms). */
  startedAt: number;
  until?: number;
  /** Not alive: why, in plain words, and when (its `stopped.at`; for one that died, its last tick). */
  reason?: string;
  endedAt?: number;
  /** Not alive, and its file does not say `stopped`: it was killed outright. */
  died?: boolean;
  /** Not alive and it needs the owner: it stopped with tickets it gave up on, or it died. Drawn in the warning colour. */
  warn: boolean;
  gaveUp: KeepGaveUpView[];
};

/** Text from a file or the server, safe for one line. */
const oneLine = (s: string | undefined): string => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

const stateNow = (state: PaneState): number => {
  const t = Date.parse(state.readAt);
  return Number.isFinite(t) ? t : Date.now();
};

/** Why a keeper is not alive, in plain words. `died`: its process is gone and its file does not say `stopped`. */
const REASON_WORDS: Record<KeptStopReason, string> = {
  drained: "drained: nothing left to do",
  time_up: "time limit reached",
  signal: "stopped by the owner",
  once: "one tick",
  died: "died: no reason recorded",
};

/**
 * The keeper the Fleet shows for this state, or undefined: the state has no
 * keeper, or `keptOf` has nothing to show at `at` (default: when the state
 * was read): it stopped more than KEPT_SHOWN_MS before and no ticket it gave
 * up on still needs its owner.
 */
export function keepView(state: PaneState, at: number = stateNow(state)): KeepView | undefined {
  const held = state.keep;
  if (!held) return undefined;
  const k = held.keep;
  const kept = keptOf(
    k,
    { tasks: [...state.tickets.epics.flatMap((e) => e.tickets), ...state.tickets.loose], epicTitle: (id) => state.epics.find((e) => e.id === id)?.title },
    at,
    held.alive
  );
  if (!kept) return undefined;
  // `keptOf` keeps the file's order and names a ticket by its ref: each row's task id is the next file entry that matches it.
  let from = 0;
  const gaveUp: KeepGaveUpView[] = kept.gaveUp.flatMap((g) => {
    const i = k.gaveUp.findIndex((s, n) => n >= from && (g.taskId ? s.taskId === g.taskId : oneLine(s.ticketId) === g.ticketId));
    if (i < 0) return [];
    from = i + 1;
    const taskId = k.gaveUp[i].taskId;
    const log = held.logs?.[taskId];
    return [{ taskId, ref: g.ticketId ?? `task ${taskId.slice(0, 8)}`, starts: g.starts, ...(log ? { log } : {}) }];
  });
  const scope = kept.scope === "board" ? "the board" : (kept.scope.title ?? `epic ${kept.scope.epicId.slice(0, 8)}`);
  const until = kept.until === undefined ? NaN : Date.parse(kept.until);
  const base = { pid: k.pid, scope, startedAt: Date.parse(k.startedAt), ...(Number.isFinite(until) ? { until } : {}), gaveUp };
  if (kept.alive || !kept.stopped) return { ...base, alive: true, stopping: !!held.stopping, warn: false };
  const died = kept.stopped.reason === "died";
  // A keeper that died left no time of its own: its last tick is the last that is known of it.
  const endedAt = Date.parse(died ? k.lastTickAt : (kept.stopped.at ?? ""));
  return { ...base, alive: false, stopping: false, died, reason: REASON_WORDS[kept.stopped.reason], ...(Number.isFinite(endedAt) ? { endedAt } : {}), warn: died || gaveUp.length > 0 };
}

/** A span of time, short: `40s`, `7m`, `2h 14m`, `3d 4h`. */
function spanOf(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");

/** A time limit in this machine's time: `06:00` within a day of `now`, else with its date, `Dec 4 06:00`. */
function clockOf(at: number, now: number): string {
  const d = new Date(at);
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return Math.abs(at - now) < 24 * 3600_000 ? clock : `${MONTHS[d.getMonth()]} ${d.getDate()} ${clock}`;
}

type RowOptions = { width: number; now: number; selected: boolean; paint: Paint };

/**
 * The keeper line, exactly `width` columns:
 * `◆ KEEPING  <scope>  2h 14m  until 06:00`, or
 * `◇ KEEP STOPPED  drained: nothing left to do  12m ago`.
 * The epic's title is cut to what the rest leaves it. On a narrow screen a
 * stopped keeper's `12m ago` goes first.
 */
export function keepLine(v: KeepView, o: RowOptions): string {
  const { paint, width } = o;
  const lead = o.selected ? paint("cyan", "› ") : "  ";
  if (v.alive) {
    const head = `${lead}${paint("green", "◆")} ${paint("bold", "KEEPING")}  `;
    const ran = Number.isFinite(v.startedAt) ? `  ${paint("dim", spanOf(o.now - v.startedAt))}` : "";
    const until = v.until === undefined ? "" : `  ${paint("dim", `until ${clockOf(v.until, o.now)}`)}`;
    const stopping = v.stopping ? `  ${paint("accent", "stopping")}` : "";
    const tail = `${ran}${until}${stopping}`;
    // The scope takes the room the rest leaves, and never under 8 columns.
    const scope = fit(v.scope, Math.max(8, width - visibleWidth(head) - visibleWidth(tail)));
    return padTo(fit(`${head}${paint("mid", scope)}${tail}`, width), width);
  }
  const tone: Tone = v.warn ? "yellow" : "dim";
  const said = `${lead}${paint(tone, "◇")} ${paint(v.warn ? "yellow" : o.selected ? "mid" : "dim", "KEEP STOPPED")}  ${paint(tone, v.reason ?? "")}`;
  // One that died has no stop time: what is known is its last tick.
  const ago = v.endedAt === undefined ? "" : `  ${paint("dim", `${v.died ? "last tick " : ""}${spanOf(o.now - v.endedAt)} ago`)}`;
  return padTo(fit(visibleWidth(said) + visibleWidth(ago) <= width ? `${said}${ago}` : said, width), width);
}

/** A gave-up ticket's row, exactly `width` columns, in red: `✗ TDM-12  needs the owner: started 3 times  o log`. The key is named only when there is a log to open. */
export function gaveUpLine(g: KeepGaveUpView, o: RowOptions): string {
  const { paint } = o;
  const lead = o.selected ? paint("cyan", "› ") : "  ";
  const said = `${lead}  ${paint("failed", "✗")} ${paint("failed", g.ref)}  ${paint("red", `needs the owner: started ${g.starts} time${g.starts === 1 ? "" : "s"}`)}`;
  const key = g.log ? `  ${paint("dim", "o log")}` : "";
  return padTo(fit(`${said}${key}`, o.width), o.width);
}

/** What `renderKeep` drew. */
export type KeepDraw = {
  /** The keeper line, then the gave-up rows that fit, every line exactly `width` columns. Empty: not even the keeper line fits. */
  lines: string[];
  /** The keeper line and every gave-up row, drawn or not. */
  rows: number;
  /** The rows left out for room. */
  left: number;
  /** The Fleet heading's word for it, with the counts: `keeping`, or `keep stopped` for one that stopped and needs nothing. */
  say?: string;
  /** The Fleet heading's word for it when the owner is needed, in the warning colour: `keep stopped` (it stopped with tickets it gave up on, or died), `1 needs the owner` (it is keeping and gave up on a ticket). */
  alert?: string;
};

/**
 * The keeper's rows for the top of the Fleet, in `width` columns and at most
 * `maxRows` rows, or undefined when the state has no keeper to show
 * (`keepView`). The keeper line always takes the first row there is. The
 * gave-up rows: KEEP_GAVE_UP_ROWS at most (KEEP_GAVE_UP_ROWS_FILL with
 * `fill`), leaving `reserve` rows for what the Fleet draws under them when
 * they can, and always keeping one row for themselves. The selected row
 * always stays.
 */
export function renderKeep(state: PaneState, o: { width: number; maxRows?: number; now: number; paint: Paint; fill?: boolean; selected?: string; reserve?: number }): KeepDraw | undefined {
  const v = keepView(state);
  if (!v) return undefined;
  const width = Math.floor(o.width);
  const maxRows = o.maxRows === undefined ? Infinity : Math.floor(o.maxRows);
  const n = v.gaveUp.length;
  const words = {
    ...(v.alive ? { say: "keeping" } : v.warn ? {} : { say: "keep stopped" }),
    ...(!v.alive && v.warn ? { alert: "keep stopped" } : v.alive && n ? { alert: `${n} need${n === 1 ? "s" : ""} the owner` } : {}),
  };
  if (width < 12 || maxRows < 1) return { lines: [], rows: 1 + n, left: 1 + n, ...words };
  const room = Math.max(1, maxRows - 1 - (o.reserve ?? 0));
  const cap = Math.max(0, Math.min(n, o.fill ? KEEP_GAVE_UP_ROWS_FILL : KEEP_GAVE_UP_ROWS, room, maxRows - 1));
  const kept = v.gaveUp.slice(0, cap);
  const sel = v.gaveUp.find((g) => gaveUpPickKey(g.taskId) === o.selected);
  if (sel && cap > 0 && !kept.includes(sel)) kept[kept.length - 1] = sel;
  const row = { width, now: o.now, paint: o.paint };
  const lines = [keepLine(v, { ...row, selected: o.selected === KEEPER_PICK }), ...v.gaveUp.filter((g) => kept.includes(g)).map((g) => gaveUpLine(g, { ...row, selected: g === sel }))];
  return { lines, rows: 1 + n, left: n - kept.length, ...words };
}

/** The keeper behind the keeper line's pick: what `T` asks about. */
export type FleetPickKeeper = { pid: number; alive: boolean; scope: string };

/** The keeper's picks as the Fleet's selection moves over them, structurally fleet.ts's `FleetPick`. */
export type KeepPick = { name: string; taskId?: string; keeper?: FleetPickKeeper; launch?: { name: string; ref: string; alive: boolean; own: true } };

/**
 * The picks of the keeper's rows, in the order they are drawn: the keeper
 * line, then each gave-up ticket. A gave-up ticket with a log carries it as a
 * launched process's pick does (`launch`), so `o` opens it by the same key and
 * in the same view; `alive` is its launch row's, false when no row is left.
 * Empty when the state has no keeper to show.
 */
export function keepPicks(state: PaneState): KeepPick[] {
  const v = keepView(state);
  if (!v) return [];
  return [
    { name: KEEPER_PICK, keeper: { pid: v.pid, alive: v.alive, scope: v.scope } },
    ...v.gaveUp.map((g) => ({
      name: gaveUpPickKey(g.taskId),
      taskId: g.taskId,
      ...(g.log ? { launch: { name: g.log, ref: g.ref, alive: state.launches?.find((l) => l.name === g.log)?.alive ?? false, own: true as const } } : {}),
    })),
  ];
}

// ── reading and stopping ────────────────────────────────────────────────────

/**
 * Everything the screen does with the keeper outside its own memory: the
 * reads of keep.json, the pid probe, and the one signal. Injected, so a test
 * never reads the owner's data dir or signals a process.
 */
export type KeepIo = {
  /** What tells the board's keep.json from the one last read, without reading it (its size and change time). Undefined: the board has none. */
  stamp(code: string): string | undefined;
  /** The board's keep.json (`readKeep`). */
  read(code: string): KeepFile | undefined;
  /** Whether a process with this pid exists (signal 0, `pidAlive`). */
  alive(pid: number): boolean;
  /** The launch whose log `file` is, by name, or undefined when it is not a log of this board's launches. */
  logName(code: string, file: string): string | undefined;
  /** Ask the keeper with this pid to stop (`stopKeeper`). */
  stop(code: string, pid: number): KeepStopResult;
};

/** The real thing: the data dir `env` names, and `stopKeeper`. */
export function keepIo(env: Env): KeepIo {
  return {
    stamp: (code) => {
      const file = keepPath(code, env);
      if (!file) return undefined;
      try {
        const s = fs.statSync(file);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return undefined;
      }
    },
    read: (code) => readKeep(code, env),
    alive: pidAlive,
    // Only a file the board's launches could have written is opened: a path keep.json names is not trusted beyond that.
    logName: (code, file) => {
      const name = path.basename(file, ".log");
      const own = launchLogPath(code, name, env);
      return own && path.resolve(own) === path.resolve(file) ? name : undefined;
    },
    stop: (code, pid) => stopKeeper(code, pid, env),
  };
}

/** What tells one keeper's run from another's in the same file: its pid and when it started. */
const runKey = (keep: KeepFile) => `${keep.pid}:${keep.startedAt}`;

/**
 * What the live screen holds of the board's keeper.
 *
 * `refresh` is called where the launches are refreshed (each new state, the
 * slow clock, after a stop), not per frame. A board with no keep.json costs
 * it one `stat` and nothing is read. With one, the file is read only when its
 * stamp changed, and a keeper that has not stopped has its pid probed each
 * time, so one that died says so within a tick. It returns the same object
 * while nothing changed, so the caller can tell.
 *
 * `stop` is the owner's `T` then `y`. A keeper that was signalled reads
 * `stopping` until its file changes. One whose pid was found to belong to
 * another process is held as dead from then on: the probe alone cannot tell
 * (keep/state.ts), and `stopKeeper` just did.
 */
export function createKeepReads(io: KeepIo): { refresh(code: string | undefined): PaneKeep | undefined; stop(code: string, pid: number): KeepStopResult } {
  let heldCode: string | undefined;
  let stamp: string | undefined;
  let file: KeepFile | undefined;
  let logs: Record<string, string> = {};
  let held: PaneKeep | undefined;
  /** The run a stop was sent to, and the run whose pid is another process's now. */
  let asked: string | undefined;
  let gone: string | undefined;
  return {
    refresh(code) {
      const now = code ? io.stamp(code) : undefined;
      if (!code || now === undefined) {
        heldCode = code;
        stamp = undefined;
        file = held = undefined;
        return undefined;
      }
      if (code !== heldCode || now !== stamp) {
        file = io.read(code);
        logs = {};
        for (const g of file?.gaveUp ?? []) {
          const name = g.log ? io.logName(code, g.log) : undefined;
          if (name) logs[g.taskId] = name;
        }
        heldCode = code;
        stamp = now;
      }
      if (!file) return (held = undefined);
      const run = runKey(file);
      const alive = !file.stopped && run !== gone && io.alive(file.pid);
      const next: PaneKeep = { keep: file, alive, ...(Object.keys(logs).length ? { logs } : {}), ...(alive && asked === run ? { stopping: true as const } : {}) };
      if (!held || JSON.stringify(next) !== JSON.stringify(held)) held = next;
      return held;
    },
    stop(code, pid) {
      const out = io.stop(code, pid);
      const run = code === heldCode && file?.pid === pid ? runKey(file) : undefined;
      if (out.stopped) asked = run;
      if (out.outcome === "pid_reused") gone = run;
      return out;
    },
  };
}

/**
 * `T` then `y` on the keeper line: stop the keeper with this pid, behind the
 * terminal check every owner's act from the pane passes (`check`: why not, as
 * `answerRefusals` gives it). Returns the footer's sentence. Nothing is
 * signalled when the check refuses or no board is open.
 */
export function stopKeeperFromPane(reads: { stop(code: string, pid: number): KeepStopResult }, code: string | undefined, pid: number, check: () => string[]): string {
  const refused = check();
  if (refused.length) return `Not stopped: ${refused.join(", and ")}. Stop it from the owner's terminal.`;
  if (!code) return "Not stopped: no board is open here.";
  const out = reads.stop(code, pid);
  return out.stopped ? out.detail : `Not stopped: ${out.detail}`;
}
