/**
 * Watching one agent's Claude Code session from its Fleet card: the read the
 * web's AgentWatch makes, and the lines the pane draws for it.
 *
 * THE READ. GET /api/canvas/agents/{agentId}/transcript, with the canvas
 * token (a canvas read, like the roster; the server serves it in local mode
 * only). It opens with `tail=100`, then follows with
 * `after=<next>&transcript=<id>` every 1.5 s, one request at a time: the next
 * waits for the answer before its timer starts. A page with `more` is drained
 * at once. A `reset` page (the agent moved to a newer file, or this one was
 * rewritten) is dropped and the watch opens again on a fresh tail.
 *
 * `found:false` is a normal answer (no Claude Code session on this machine
 * names the agent): it says so and looks again every 4 s. The refusals no
 * polling changes (`transcripts_local_only`, `transcripts_disabled`,
 * `agent_not_found`, `invalid_agent_id`) say so in one line and stop. A
 * network error is said above the log and retried after 5 s.
 *
 * Nothing runs unless a watch is open: `startWatch` begins the loop and
 * `stop` ends it, clearing its timer and dropping an answer still on its way.
 * The transcript is held in memory only, newest 2000 events at most: it is
 * never written to disk or a log, and goes with the watch.
 */
import { fit, visibleWidth, type Paint } from "./theme.js";

export const WATCH_TAIL = 100;
export const WATCH_POLL_MS = 1500;
/** No session found yet: look again, less eagerly (each miss may be a scan of ~/.claude on the server). */
export const WATCH_NOT_FOUND_MS = 4000;
export const WATCH_ERROR_MS = 5000;
export const WATCH_MAX_EVENTS = 2000;
/** Refusals that no amount of polling changes: the watch says why and stops. */
export const WATCH_FATAL = new Set(["transcripts_local_only", "transcripts_disabled", "agent_not_found", "invalid_agent_id"]);

/** Who is watched: the Fleet card's agent, by name, with its roster id when it registered. */
export type WatchAgent = { name: string; id?: string; model?: string };

/** One event as the server pages it (transcripts.Event), as far as the pane reads it. */
export type WatchEvent = {
  id: string;
  offset: number;
  /** "user" (a prompt), "text" (assistant prose), "tool_use", "tool_result". */
  kind: string;
  text?: string;
  tool?: string;
  input?: string;
  isError?: boolean;
  model?: string;
};

/** Which file it is, as the server says. */
export type WatchInfo = {
  kind?: string;
  project?: string;
  subagent?: { agentType?: string; description?: string; model?: string; finished?: boolean };
};

/**
 * Where the watch is: looking for the session, none found, live, refused for
 * good, or not possible at all (an agent the roster does not list has no id to
 * ask with).
 */
export type WatchPhase = "looking" | "not_found" | "live" | "fatal" | "unregistered";

/** What the screen draws. */
export type WatchData = {
  agent: WatchAgent;
  phase: WatchPhase;
  fatal?: { code: string; message: string };
  /** The last read failed (not a refusal); cleared by the next good one. */
  error?: string;
  info?: WatchInfo;
  /** Oldest first. */
  events: WatchEvent[];
  /** Earlier events exist that are not held: the tail started past the file's start, or the cap dropped some. */
  dropped: boolean;
};

/** The timer the loop sleeps on; a test passes its own. */
export type WatchTimers = { set: (fn: () => void, ms: number) => unknown; clear: (t: unknown) => void };

export type Watcher = {
  /** What to draw now. */
  data(): WatchData;
  /** Stop: no request after this, and an answer on its way is dropped. */
  stop(): void;
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The request for the next page: a fresh tail, or the rest of the file being followed. */
export function transcriptPath(agentId: string, from: { transcript: string; next: number } | null): string {
  const base = `/api/canvas/agents/${encodeURIComponent(agentId)}/transcript`;
  return from ? `${base}?after=${from.next}&transcript=${encodeURIComponent(from.transcript)}` : `${base}?tail=${WATCH_TAIL}`;
}

function eventsOf(v: unknown): WatchEvent[] {
  if (!Array.isArray(v)) return [];
  return v.map((raw) => {
    const e = obj(raw);
    return {
      id: str(e.id) ?? "",
      offset: num(e.offset),
      kind: str(e.kind) ?? "",
      ...(str(e.text) ? { text: str(e.text) } : {}),
      ...(str(e.tool) ? { tool: str(e.tool) } : {}),
      ...(str(e.input) ? { input: str(e.input) } : {}),
      ...(e.isError === true ? { isError: true } : {}),
      ...(str(e.model) ? { model: str(e.model) } : {}),
    };
  });
}

function infoOf(t: Obj): WatchInfo {
  const s = obj(t.subagent);
  const sub = {
    ...(str(s.agentType) ? { agentType: str(s.agentType) } : {}),
    ...(str(s.description) ? { description: str(s.description) } : {}),
    ...(str(s.model) ? { model: str(s.model) } : {}),
    ...(typeof s.finished === "boolean" ? { finished: s.finished } : {}),
  };
  return {
    ...(str(t.kind) ? { kind: str(t.kind) } : {}),
    ...(str(t.project) ? { project: str(t.project) } : {}),
    ...(Object.keys(sub).length ? { subagent: sub } : {}),
  };
}

/** The server's error code and message in a gateway error (`GET … failed: 404 {"error":"…","message":"…"}`). */
function refusalOf(err: unknown): { code?: string; message: string } {
  const text = err instanceof Error ? err.message : String(err);
  const json = /\{.*\}\s*$/s.exec(text)?.[0];
  if (json) {
    try {
      const j = obj(JSON.parse(json));
      return { ...(str(j.error) ? { code: str(j.error) } : {}), message: str(j.message) ?? str(j.error) ?? text };
    } catch {
      /* not json */
    }
  }
  return { message: text };
}

const REAL_TIMERS: WatchTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) };

/**
 * Start watching `agent`: the first read at once, then the loop above.
 * `onChange` is called after each answer that changed what is drawn, with how
 * many events it added at the bottom (the screen keeps a scrolled-back view
 * where it was). An agent with no id makes no request.
 */
export function startWatch(o: { agent: WatchAgent; get: (path: string) => Promise<unknown>; onChange: (appended: number) => void; timers?: WatchTimers }): Watcher {
  const timers = o.timers ?? REAL_TIMERS;
  const data: WatchData = { agent: o.agent, phase: o.agent.id ? "looking" : "unregistered", events: [], dropped: false };
  let stopped = false;
  let timer: unknown;
  let cursor: { transcript: string; next: number } | null = null;
  const id = o.agent.id;

  const tick = async () => {
    timer = undefined;
    if (stopped || !id) return;
    const from = cursor;
    let delay = WATCH_POLL_MS;
    let appended = 0;
    try {
      const page = obj(await o.get(transcriptPath(id, from)));
      if (stopped) return;
      data.error = undefined;
      const t = obj(page.transcript);
      const tid = str(t.id);
      if (page.found !== true || !tid) {
        cursor = null;
        data.phase = "not_found";
        data.info = undefined;
        data.events = [];
        data.dropped = false;
        delay = WATCH_NOT_FOUND_MS;
      } else if (from && page.reset === true) {
        // Another file, or this one rewritten: open again on a fresh tail rather than page it from byte 0.
        cursor = null;
        delay = 0;
      } else {
        cursor = { transcript: tid, next: num(page.next) };
        data.info = infoOf(t);
        data.phase = "live";
        const fresh = eventsOf(page.events);
        if (!from) {
          data.events = fresh.slice(-WATCH_MAX_EVENTS);
          data.dropped = fresh.length > WATCH_MAX_EVENTS || (fresh.length > 0 && fresh[0].offset > 0);
        } else if (fresh.length) {
          appended = fresh.length;
          const merged = data.events.concat(fresh);
          if (merged.length > WATCH_MAX_EVENTS) data.dropped = true;
          data.events = merged.slice(-WATCH_MAX_EVENTS);
        }
        if (page.more === true) delay = 0;
      }
    } catch (err) {
      if (stopped) return;
      const r = refusalOf(err);
      if (r.code && WATCH_FATAL.has(r.code)) {
        data.phase = "fatal";
        data.fatal = { code: r.code, message: r.message };
        o.onChange(0);
        return;
      }
      data.error = r.message;
      delay = WATCH_ERROR_MS;
    }
    o.onChange(appended);
    if (!stopped) timer = timers.set(() => void tick(), delay);
  };
  if (id) void tick();

  return {
    data: () => data,
    stop: () => {
      stopped = true;
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
  };
}

// ── drawing ─────────────────────────────────────────────────────────────────

/**
 * Whole escape sequences (CSI and OSC) taken out of untrusted text, so their
 * tails are not left as text. Newlines and other control characters stay: the
 * caller decides what they become (docs.ts keeps the lines of a note).
 */
export const stripEscapes = (s: string): string =>
  s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "");

/**
 * Untrusted text made safe for one terminal line, as the board's text is
 * (render.ts `clean`): control characters and runs of whitespace become one
 * space. Tool output is often coloured, so whole escape sequences (CSI and
 * OSC) are taken out first rather than leaving their tails as text.
 */
const oneLine = (s: string | undefined): string =>
  stripEscapes(s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "claude-sonnet-5-5" → "sonnet 5.5"; anything else as given. */
const modelWord = (m: string | undefined) => {
  const x = /^(?:claude-)?([a-z]+)-(\d+)(?:[-.](\d+))?(?:-\d{8})?$/i.exec((m ?? "").trim());
  return x ? `${x[1]} ${x[2]}${x[3] ? `.${x[3]}` : ""}` : oneLine(m);
};

/** The heading's counts: the agent, then following or scrolled back. */
export function watchDetail(data: WatchData, scroll: number): string {
  const name = oneLine(data.agent.name);
  if (data.phase !== "live") return name;
  return `${name} · ${scroll > 0 ? "scrolled back" : "following"}`;
}

/** One event, one line: prose as it is, a tool call and its target, a result collapsed to its size and first line. */
function eventLine(e: WatchEvent, width: number, paint: Paint): string {
  switch (e.kind) {
    case "tool_use": {
      const input = oneLine(e.input);
      return fit(`${paint("executing", "▸")} ${paint("bold", oneLine(e.tool) || "tool")}${input ? ` ${paint("dim", input)}` : ""}`, width);
    }
    case "tool_result": {
      const raw = e.text ?? "";
      const n = raw ? raw.split("\n").length : 0;
      const first = oneLine(raw.split("\n").find((l) => l.trim()));
      const size = n ? ` · ${n} ${n === 1 ? "line" : "lines"}` : "";
      const head = `  └ ${e.isError ? "error" : "result"}${size}`;
      return fit(`${paint(e.isError ? "red" : "dim", head)}${first ? paint("dim", `  ${first}`) : ""}`, width);
    }
    case "user":
      return fit(`${paint("dim", "prompt")}  ${oneLine(e.text)}`, width);
    default:
      return fit(`  ${oneLine(e.text)}`, width);
  }
}

/** The line under the heading: which file it is, and the newest model it named. */
function infoLine(data: WatchData, width: number, paint: Paint): string {
  const info = data.info ?? {};
  const sub = info.subagent;
  const model = sub?.model ?? [...data.events].reverse().find((e) => e.model)?.model ?? data.agent.model;
  const parts = [
    info.kind === "subagent" ? `subagent${sub?.agentType ? ` ${oneLine(sub.agentType)}` : ""}` : "session",
    ...(info.project ? [`in ${oneLine(info.project)}`] : []),
    ...(model ? [modelWord(model)] : []),
    ...(sub?.finished ? ["finished"] : []),
    ...(sub?.description ? [oneLine(sub.description)] : []),
  ];
  return fit(`  ${paint("dim", parts.join(" · "))}`, width);
}

/** Words wrapped to `width`, at most `max` lines. */
function wrap(text: string, width: number, max = 4): string[] {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ").filter(Boolean)) {
    if (line && visibleWidth(`${line} ${w}`) > width) {
      out.push(line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out.length > max ? [...out.slice(0, max - 1), fit(out.slice(max - 1).join(" "), width)] : out;
}

/** Why there is no log to show, in plain words: one or two short paragraphs. */
function noticeOf(data: WatchData): string[] {
  const name = oneLine(data.agent.name);
  switch (data.phase) {
    case "unregistered":
      return [`${name} is not registered on this board, so the server has no session to look up for it.`];
    case "looking":
      return [`Looking for ${name}'s Claude Code session on this machine. The first look can take a few seconds.`];
    case "not_found": {
      const model = data.agent.model;
      const other = model && !/claude/i.test(model);
      return [
        other
          ? `${name} declared ${oneLine(model)}, so it is probably not a Claude Code session. Only a Claude Code session on this machine can be shown here.`
          : `No Claude Code session on this machine names ${name}. It may run in another tool or on another machine, or it has not connected from a session yet.`,
        "Looking again every 4 seconds while this is open.",
      ];
    }
    case "fatal": {
      const code = data.fatal?.code;
      if (code === "transcripts_local_only") return ["The server serves sessions only in local mode (TANDEM_AUTH=none). Nothing more is read."];
      if (code === "transcripts_disabled") return ["Sessions are turned off on this server (TANDEM_TRANSCRIPTS=off). Restart it without that setting to watch agents. Nothing more is read."];
      return [`${name} is not registered on this board any more, so there is no session to read. Nothing more is read.`];
    }
    default:
      return [];
  }
}

/**
 * The watch's body in at most `rows` lines of `width` (the heading is the
 * caller's): the file it is, a read error, then one line per event, newest at
 * the bottom, `scroll` lines back from it. Reports the largest scroll that
 * still moves the view.
 */
export function watchLines(data: WatchData, o: { width: number; rows: number; scroll: number; paint: Paint }): { lines: string[]; scrollMax: number } {
  const { width, paint } = o;
  const rows = Math.max(1, Math.floor(o.rows));
  const top: string[] = [];
  // The request's path says nothing to the owner: the status and the server's words do.
  const why = oneLine(data.error).replace(/^GET \S+ failed: /, "");
  const error = data.error ? wrap(`Could not read it just now: ${why}. Trying again in 5 seconds.`, Math.max(1, width - 2), 2).map((l) => fit(`  ${paint("yellow", l)}`, width)) : [];
  if (data.phase !== "live") {
    const notice = noticeOf(data).flatMap((p, i) => [...(i ? [""] : []), ...wrap(oneLine(p), Math.max(1, width - 2)).map((l) => fit(`  ${paint(data.phase === "fatal" ? "yellow" : "dim", l)}`, width))]);
    return { lines: [...error, ...notice].slice(0, rows), scrollMax: 0 };
  }
  top.push(infoLine(data, width, paint), ...error);
  const all = [
    ...(data.dropped ? [fit(`  ${paint("dim", "… earlier activity not shown")}`, width)] : []),
    ...(data.events.length ? data.events.map((e) => eventLine(e, width, paint)) : [fit(`  ${paint("dim", "No activity in this session yet.")}`, width)]),
  ];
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
  const body = all.slice(start, end);
  const above = start > 0 ? [fit(`  ${paint("dim", `↑ ${start} earlier ${start === 1 ? "line" : "lines"} · k scrolls back`)}`, width)] : [];
  const below = s > 0 ? [fit(`  ${paint("accent", `↓ ${s} newer ${s === 1 ? "line" : "lines"} · G jumps to the latest`)}`, width)] : [];
  return { lines: [...top, ...above, ...body, ...below].slice(0, rows), scrollMax };
}
