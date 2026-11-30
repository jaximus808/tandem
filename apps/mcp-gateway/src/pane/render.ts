/**
 * The pane's rendering: a PaneState (state.ts) into lines of text.
 *
 * Pure functions only. Nothing here touches the terminal, reads a file or looks
 * at the clock: "now" comes from the options (default: when the state was read).
 * The live screen draws what this returns.
 *
 * Every line fits `width` in visible columns. A long line is cut with an
 * ellipsis, never wrapped, so the terminal never wraps one either. With `color`
 * on, the escape sequences do not count toward the width.
 */
import path from "node:path";

import type { DecisionQuestion, RuleFire } from "../vcs.js";
import type { PaneState, PaneWorkingRow } from "./state.js";

/** The pane's sections, top to bottom: what `section` can focus. */
export const PANE_SECTIONS = ["waiting", "working", "recent"] as const;
export type PaneSection = (typeof PANE_SECTIONS)[number];

export type RenderOptions = {
  /** Columns. No line is ever longer. */
  width: number;
  /** Rows. Absent: as many lines as the state needs. */
  height?: number;
  /** The focused section. Default "waiting". */
  section?: PaneSection;
  /** Index of the selected row in the focused section. Default 0. */
  selected?: number;
  /** ANSI colors. Default false. */
  color?: boolean;
  /** What relative times are measured from. Default: the state's `readAt`. */
  now?: Date | number | string;
};

export type QuestionsOptions = {
  width: number;
  /** The waiting section has focus, so the selected question is open. */
  focused: boolean;
  /** Index of the open question. Default 0. */
  selected?: number;
  color?: boolean;
};

// ── width and color ─────────────────────────────────────────────────────────

const ESC = "\x1b";
const SGR = /\x1b\[[0-9;]*m/g;
const SGR_AT = /\x1b\[[0-9;]*m/y;
const RESET = `${ESC}[0m`;
const ELLIPSIS = "…";

const STYLE = {
  bold: "1",
  dim: "2",
  red: "31",
  green: "32",
  yellow: "33",
  cyan: "36",
} as const;
type Style = keyof typeof STYLE;

type Paint = (style: Style, text: string) => string;
const painter = (color: boolean): Paint =>
  color ? (style, text) => (text ? `${ESC}[${STYLE[style]}m${text}${RESET}` : text) : (_style, text) => text;

/**
 * Columns a line takes, escape sequences not counted. One column per code
 * point: wide characters (CJK, most emoji) are undercounted.
 */
export function visibleWidth(s: string): number {
  return [...s.replace(SGR, "")].length;
}

/** The line cut to `width` visible columns, ending in an ellipsis when cut. */
export function fit(s: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(s) <= width) return s;
  let out = "";
  let used = 0;
  let styled = false;
  for (let i = 0; i < s.length && used < width - 1; ) {
    if (s[i] === ESC) {
      SGR_AT.lastIndex = i;
      const m = SGR_AT.exec(s);
      if (m) {
        out += m[0];
        styled = true;
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    used += 1;
    i += ch.length;
  }
  return `${out}${ELLIPSIS}${styled ? RESET : ""}`;
}

/**
 * Text from a file or an agent, made safe for one line: control characters
 * (escape sequences included) and runs of whitespace become one space.
 */
function clean(s: string | undefined): string {
  return (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Plain text cut to `width` at the last whole word, with an ellipsis. */
function cutAtWord(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const head = fit(text, width).slice(0, -ELLIPSIS.length);
  const space = head.lastIndexOf(" ");
  // A word too long to keep whole is cut inside it rather than leave the line near empty.
  return space > width / 2 ? `${head.slice(0, space)} ${ELLIPSIS}` : `${head}${ELLIPSIS}`;
}

/** Words laid out on at most `maxLines` lines of `width`; the last is cut when there is more. */
function wrapWords(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = "";
  const words = text.split(" ").filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (visibleWidth(next) <= width || !line) {
      line = next;
      continue;
    }
    if (lines.length === maxLines - 1) {
      lines.push(cutAtWord(`${line} ${words.slice(i).join(" ")}`, width));
      return lines;
    }
    lines.push(fit(line, width));
    line = words[i];
  }
  if (line) lines.push(fit(line, width));
  return lines;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));

function toMs(t: Date | number | string | undefined): number {
  if (t instanceof Date) return t.getTime();
  if (typeof t === "number") return t;
  return t ? Date.parse(t) : NaN;
}

/** "just now", "4m ago", "2h ago", "3d ago"; "?" when either time is unreadable. */
function ago(at: string, now: number): string {
  const ms = now - Date.parse(at);
  if (!Number.isFinite(ms)) return "?";
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// ── counts ──────────────────────────────────────────────────────────────────

/** Proposed tasks NOT under a proposed epic: those are one approval each. */
function looseProposedTasks(state: PaneState): number {
  const underEpics = state.epics
    .filter((e) => e.state === "proposed")
    .reduce((n, e) => n + (e.counts.proposed ?? 0), 0);
  return Math.max(0, state.waitingOnYou.proposedTasks - underEpics);
}

/** Things the owner has to act on: questions, epics to approve, loose tasks to approve. */
function waitingCount(state: PaneState): number {
  return state.waitingOnYou.questions.length + state.waitingOnYou.proposedEpics + looseProposedTasks(state);
}

// ── sections ────────────────────────────────────────────────────────────────

const repoName = (q: DecisionQuestion) => path.basename(q.repo || "") || q.repo || "?";
const ticketRef = (t: { taskId: string; ticketId?: string }) => t.ticketId ?? t.taskId.slice(0, 8);

/**
 * The question, without the `TDM-7 "Title": ` it starts with: the row shows the
 * ticket in its own column.
 */
function questionText(q: DecisionQuestion): string {
  const text = clean(q.question);
  const who = clean(`${ticketRef(q.ticket)} "${q.ticket.title}":`);
  return text.startsWith(who) ? text.slice(who.length).trim() || text : text;
}

function heading(title: string, detail: string, focused: boolean, paint: Paint): string {
  const mark = focused ? paint("cyan", "▸ ") : "  ";
  return `${mark}${paint("bold", title)}${detail ? `  ${paint("dim", detail)}` : ""}`;
}

function rowMark(selected: boolean, paint: Paint): string {
  return selected ? paint("cyan", "› ") : "  ";
}

/**
 * The open decision questions: one row each (id, repo, ticket, question), and
 * under the selected one, when the section has focus, the ticket's title, the
 * agent's own reason and what the repo already has.
 */
export function renderQuestions(questions: DecisionQuestion[], opts: QuestionsOptions): string[] {
  const { width } = opts;
  const paint = painter(opts.color === true);
  const selected = clamp(opts.selected ?? 0, 0, Math.max(0, questions.length - 1));
  const idWidth = Math.max(0, ...questions.map((q) => visibleWidth(clean(q.id))));
  const repoWidth = Math.min(16, Math.max(0, ...questions.map((q) => visibleWidth(clean(repoName(q))))));
  const refWidth = Math.max(0, ...questions.map((q) => visibleWidth(clean(ticketRef(q.ticket)))));
  const lines: string[] = [];
  const indent = "    ";
  const inner = Math.max(1, width - indent.length);
  const LABEL = 8; // "Repo has"
  const detail = (label: string, text: string, maxLines: number) =>
    wrapWords(text, Math.max(1, inner - LABEL - 2), maxLines).forEach((l, j) =>
      lines.push(fit(`${indent}${j === 0 ? paint("dim", pad(label, LABEL)) : " ".repeat(LABEL)}  ${l}`, width))
    );
  questions.forEach((q, i) => {
    const open = opts.focused && i === selected;
    const prefix =
      rowMark(open, paint) +
      `${paint("yellow", pad(clean(q.id), idWidth))}  ` +
      `${pad(fit(clean(repoName(q)), repoWidth), repoWidth)}  ` +
      `${paint("bold", pad(clean(ticketRef(q.ticket)), refWidth))}  `;
    const text = questionText(q);
    if (!open) {
      lines.push(fit(prefix + text, width));
      return;
    }
    // The open question is read in full: laid out over up to three lines, in
    // its own column when there is room for one, else under the row.
    const col = visibleWidth(prefix);
    if (width - col >= 24) {
      wrapWords(text, width - col, 3).forEach((l, j) => lines.push(fit((j === 0 ? prefix : " ".repeat(col)) + l, width)));
    } else {
      lines.push(fit(prefix.trimEnd(), width));
      wrapWords(text, inner, 3).forEach((l) => lines.push(fit(indent + l, width)));
    }
    const title = clean(q.ticket.title);
    if (title) detail("Ticket", title, 1);
    const reason = clean(q.reason);
    if (reason) detail("Agent", reason, 3);
    // An empty list is "none of this kind yet", which tells the owner nothing on a row.
    const has = (q.has ?? []).map(clean).filter(Boolean);
    if (has.length) detail("Repo has", has.join(", "), 1);
  });
  return lines;
}

function waitingSection(state: PaneState, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  const focused = (opts.section ?? "waiting") === "waiting";
  const { questions, proposedEpics } = state.waitingOnYou;
  const loose = looseProposedTasks(state);
  const parts = [
    questions.length ? plural(questions.length, "question") : "",
    proposedEpics ? `${plural(proposedEpics, "epic")} to approve` : "",
    loose ? `${plural(loose, "task")} to approve` : "",
  ].filter(Boolean);
  const lines = [fit(heading("Waiting on you", parts.join(" · "), focused, paint), width)];
  if (!parts.length) {
    lines.push(fit(`  ${paint("dim", "Nothing.")}`, width));
    return lines;
  }
  lines.push(...renderQuestions(questions, { width, focused, selected: opts.selected, color: opts.color }));
  for (const e of state.epics.filter((x) => x.state === "proposed")) {
    const n = e.counts.proposed ?? 0;
    lines.push(fit(`  ${paint("dim", "epic")}  ${clean(e.title) || e.id}${n ? paint("dim", `  ${plural(n, "task")}`) : ""}`, width));
  }
  if (loose) lines.push(fit(`  ${paint("dim", "task")}  ${plural(loose, "task")} outside an epic`, width));
  if (proposedEpics || loose) lines.push(fit(`  ${paint("dim", "Approve on the board.")}`, width));
  return lines;
}

function workingSection(state: PaneState, opts: RenderOptions, paint: Paint): string[] {
  const { width } = opts;
  const focused = opts.section === "working";
  const rows = state.working;
  const stalled = rows.filter((r) => r.stalled).length;
  const live = rows.length - stalled;
  const detail = [live ? `${live} working` : "", stalled ? `${stalled} stalled` : ""].filter(Boolean).join(" · ");
  const lines = [fit(heading("Working", detail, focused, paint), width)];
  if (!rows.length) {
    lines.push(fit(`  ${paint("dim", state.offline ? "Unknown: the board is offline." : "Nothing in flight.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, rows.length - 1) : -1;
  const refWidth = Math.max(...rows.map((r) => visibleWidth(clean(workingRef(r)))));
  const holderWidth = Math.min(18, Math.max(...rows.map((r) => visibleWidth(clean(r.holder)))));
  const minWidth = Math.max(...rows.map((r) => minutes(r).length));
  rows.forEach((r, i) => {
    const note = clean(r.lastProgress);
    const mark = r.stalled ? paint("yellow", "stalled") + "  " : "";
    const what = [clean(r.title), note ? paint("dim", note) : r.stalled ? paint("dim", "no report") : ""].filter(Boolean).join(paint("dim", " · "));
    const row =
      rowMark(i === selected, paint) +
      `${paint("bold", pad(clean(workingRef(r)), refWidth))}  ` +
      `${pad(fit(clean(r.holder), holderWidth), holderWidth)}  ` +
      `${pad(minutes(r), minWidth)}  ` +
      mark +
      what;
    lines.push(fit(row, width));
  });
  return lines;
}

const workingRef = (r: PaneWorkingRow) => r.ticketId ?? r.taskId.slice(0, 8);
const minutes = (r: PaneWorkingRow) => (typeof r.minutesHeld === "number" ? `${r.minutesHeld}m` : "");

function recentSection(state: PaneState, opts: RenderOptions, paint: Paint, maxRows: number): string[] {
  const { width } = opts;
  const focused = opts.section === "recent";
  const now = toMs(opts.now ?? state.readAt);
  // Newest first, and only as many as there is room for.
  const fires = [...state.fires].reverse().slice(0, Math.max(0, maxRows));
  const hidden = state.fires.length - fires.length;
  const lines = [fit(heading("Recent", hidden > 0 ? `${hidden} older not shown` : "", focused, paint), width)];
  if (!state.fires.length) {
    lines.push(fit(`  ${paint("dim", "No rule has fired.")}`, width));
    return lines;
  }
  const selected = focused ? clamp(opts.selected ?? 0, 0, Math.max(0, fires.length - 1)) : -1;
  const ages = fires.map((f) => ago(f.at, now));
  const ageWidth = Math.max(0, ...ages.map((a) => a.length));
  const ruleWidth = Math.min(24, Math.max(0, ...fires.map((f) => visibleWidth(clean(f.ruleId)))));
  fires.forEach((f, i) => {
    const row =
      rowMark(i === selected, paint) +
      `${paint("dim", pad(ages[i], ageWidth))}  ` +
      `${paint(verdictStyle(f), pad(clean(f.verdict), 5))}  ` +
      `${pad(fit(clean(f.ruleId), ruleWidth), ruleWidth)}  ` +
      `${paint("bold", clean(f.ticketId ?? f.taskId.slice(0, 8)))}` +
      (f.repo ? `  ${paint("dim", clean(path.basename(f.repo)))}` : "");
    lines.push(fit(row, width));
  });
  return lines;
}

const verdictStyle = (f: RuleFire): Style => (f.verdict === "deny" ? "red" : f.verdict === "allow" ? "green" : "yellow");

function header(state: PaneState, paint: Paint): string {
  if (state.canvas) {
    const name = clean(state.canvas.name) || "canvas";
    return `${paint("bold", "Tandem")}  ${name}${state.canvas.code ? paint("dim", ` · ${clean(state.canvas.code)}`) : ""}`;
  }
  if (state.code) return `${paint("bold", "Tandem")}  ${paint("dim", clean(state.code))}`;
  return `${paint("bold", "Tandem")}  ${paint("dim", "no canvas for this folder")}`;
}

function isEmpty(state: PaneState): boolean {
  return !state.offline && !waitingCount(state) && !state.working.length && !state.fires.length && !state.problems.length;
}

// ── the screen ──────────────────────────────────────────────────────────────

/**
 * The pane's lines, top to bottom: a header, an offline banner and any file
 * problems, then "Waiting on you", "Working" and "Recent". With `height`, the
 * oldest rule fires give way first, then the screen is cut with a count.
 */
export function renderPane(state: PaneState, opts: RenderOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color === true);
  const lines: string[] = [fit(header(state, paint), width)];

  if (state.offline) {
    const why = clean(state.boardError) || "the board could not be read";
    // Why it is offline is the fix ("Start it: ..."), so it is read in full.
    wrapWords(why, Math.max(1, width - 9), 3).forEach((l, j) => lines.push(fit(`${j === 0 ? paint("red", "OFFLINE") : " ".repeat(7)}  ${l}`, width)));
    lines.push(fit(paint("dim", "Showing local questions and rule fires only."), width));
  }
  for (const p of state.problems) lines.push(fit(`${paint("yellow", "!")} ${clean(p)}`, width));

  if (isEmpty(state)) {
    lines.push("");
    lines.push(fit("Nothing waiting on you, nothing in flight.", width));
    const watching = state.canvas
      ? `Watching ${clean(state.canvas.name) || "the board"}${state.canvas.code ? ` (${clean(state.canvas.code)})` : ""} and your decision questions.`
      : "Watching your decision questions and rule fires. Link a canvas: tandem-mcp init";
    lines.push(fit(paint("dim", watching), width));
    return cut(lines, opts.height, width, paint);
  }

  lines.push("", ...waitingSection(state, opts, paint));
  lines.push("", ...workingSection(state, opts, paint));
  const room = opts.height === undefined ? state.fires.length : Math.floor(opts.height) - lines.length - 2;
  lines.push("", ...recentSection(state, opts, paint, Math.max(1, room)));
  return cut(lines, opts.height, width, paint);
}

/** At most `height` lines; the last one says how many were cut. */
function cut(lines: string[], height: number | undefined, width: number, paint: Paint): string[] {
  if (height === undefined) return lines;
  const h = Math.floor(height);
  if (h <= 0) return [];
  if (lines.length <= h) return lines;
  const kept = lines.slice(0, h - 1);
  return [...kept, fit(paint("dim", `… ${lines.length - kept.length} more lines`), width)];
}

/**
 * One short line for a status bar: "2 waiting on you · 3 working · 1 stalled".
 * Zero parts are left out; "" when there is nothing to report. `working`
 * counts the claims still reporting, `stalled` the rest.
 */
export function renderLine(state: PaneState): string {
  const waiting = waitingCount(state);
  const stalled = state.working.filter((r) => r.stalled).length;
  const working = state.working.length - stalled;
  return [
    state.offline ? "board offline" : "",
    waiting ? `${waiting} waiting on you` : "",
    working ? `${working} working` : "",
    stalled ? `${stalled} stalled` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
