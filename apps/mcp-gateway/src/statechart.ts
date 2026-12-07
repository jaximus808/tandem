/**
 * Statecharts in ticket text: the format, its parser, its structural checks,
 * how a chart is drawn for a terminal, and how two charts are compared.
 *
 * A chart is a block in a ticket or epic body:
 *
 *   Statechart: share a note by email
 *     idle -> sending : share [has a recipient]
 *     sending -> sent [final] : delivered
 *
 * Pure: no file, network, clock or environment access. Nothing here refuses
 * anything; problems carry a level and the caller decides. docs/STATECHART.md
 * is the format's reference.
 */

// ── types ───────────────────────────────────────────────────────────────────

export type StatechartLevel = "error" | "warning";

export type StatechartProblemCode =
  /** error: a line in the block that does not read as any line form. */
  | "unreadable"
  /** error: a block with no transitions. */
  | "empty"
  /** error when `start:` names a state no line uses; warning for a second `start:`. */
  | "bad_start"
  /** warning: no path from the start state leads here. */
  | "unreachable"
  /** warning: a state with no way out that is not marked `[final]`. */
  | "dead_end"
  /** warning: a state marked `[final]` that has a way out. */
  | "final_exit"
  /** warning: the same from, event, guard and to written twice. */
  | "duplicate"
  /** warning: one event leaves one state for two targets with no guard to tell them apart. */
  | "ambiguous"
  /** warning: two state names that differ only by case or spacing. */
  | "case_only"
  /** warning: a second chart with a name already used in this body. */
  | "duplicate_name"
  /** warning: `Statechart:` with no name after it. */
  | "unnamed"
  /** warning: more states or transitions than STATECHART_LIMITS. */
  | "large"
  /** warning: a change removes a transition or renames a state the machine does not have. */
  | "not_in_machine"
  /** error: a change longer than CHANGE_LIMITS.lines; it is not applied. */
  | "too_large";

export interface StatechartProblem {
  level: StatechartLevel;
  code: StatechartProblemCode;
  /** 1-based line in the body that was parsed. */
  line: number;
  message: string;
}

export interface StatechartTransition {
  from: string;
  to: string;
  event: string;
  guard?: string;
  /** 1-based line in the body. */
  line: number;
}

export interface Statechart {
  /** As written after `Statechart:`; empty when none was given. */
  name: string;
  /** 1-based line of the `Statechart:` header. */
  line: number;
  /** The state named by `start:`, else the first `from`. Absent when there is neither. */
  start?: string;
  /** Every state, in order of first appearance. */
  states: string[];
  /** The states marked `[final]`, in order of first appearance. */
  final: string[];
  transitions: StatechartTransition[];
  /** Ordered by line. */
  problems: StatechartProblem[];
  /** `remove: from -> to : event` lines, as a change to a machine. Absent when there are none. */
  removals?: StatechartTransition[];
  /** `rename: old -> new` lines, as a change to a machine. Absent when there are none. */
  renames?: StatechartRename[];
  /** The line of a `start:` that named a state the chart uses. Absent when the start is implied. */
  startLine?: number;
}

/** One `rename: old -> new` line. */
export interface StatechartRename {
  from: string;
  to: string;
  /** 1-based line in the body. */
  line: number;
}

/** Above either of these, a chart gets one `large` warning. */
export const STATECHART_LIMITS = { states: 12, transitions: 30 } as const;

// ── reading ─────────────────────────────────────────────────────────────────

const HEADER =
  /^\s*(?:[-*+]\s+)?(?:#{1,6}\s+)?(?:\*\*|__)?state[\s-]?chart(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.*)$/i;
const FENCE = /^\s*(?:`{3,}|~{3,})/;
const ARROW = /\s*(?:-{1,2}>|→)\s*/;
const ARROW_ALL = /\s*(?:-{1,2}>|→)\s*/g;
const FINAL = /^(.*?)\s*\[\s*final\s*\]$/i;

/**
 * Agent text made safe for one line: control characters, escape sequences and
 * bidi overrides become a space, runs of whitespace one space.
 */
function clean(s: string | undefined): string {
  return (s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The key two names are compared by in a diff: trimmed, spaces collapsed, case-folded. */
const fold = (s: string | undefined) => clean(s).toLowerCase();

/** The key a case-or-spacing typo is caught by: case-folded, all whitespace out. */
const squash = (s: string) => clean(s).toLowerCase().replace(/\s+/g, "");

const indentOf = (line: string) => (/^[ \t]*/.exec(line)![0]).replace(/\t/g, "    ").length;

const quote = (s: string, max = 40) => `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;

interface Block {
  name: string;
  line: number;
  rows: { text: string; line: number }[];
}

/** The `Statechart:` blocks in a body and their lines, before any line is read. */
function blocksOf(body: string): Block[] {
  const lines = body.split(/\r?\n/);
  const blocks: Block[] = [];
  let inFence = false;
  let i = 0;
  const fencedRows = (block: Block, from: number): number => {
    let j = from;
    for (; j < lines.length && !FENCE.test(lines[j]) && !HEADER.test(lines[j]); j++) {
      if (lines[j].trim()) block.rows.push({ text: lines[j], line: j + 1 });
    }
    return j;
  };
  while (i < lines.length) {
    const raw = lines[i];
    if (FENCE.test(raw)) {
      inFence = !inFence;
      i++;
      continue;
    }
    const h = HEADER.exec(raw);
    if (!h) {
      i++;
      continue;
    }
    const name = clean(h[1].replace(/\*\*|__|`/g, "")).replace(/\.$/, "").trim();
    const block: Block = { name, line: i + 1, rows: [] };
    blocks.push(block);
    i++;
    if (inFence) {
      // Inside a fence: to the closing fence or the next header, indentation free.
      i = fencedRows(block, i);
      continue;
    }
    let j = i;
    while (j < lines.length && !lines[j].trim()) j++;
    if (j < lines.length && FENCE.test(lines[j])) {
      // A fence opened right under the header holds the block.
      j = fencedRows(block, j + 1);
      if (j < lines.length && FENCE.test(lines[j])) j++;
      else if (j < lines.length) inFence = true; // stopped at a header inside the same fence
      i = j;
      continue;
    }
    // Outside a fence: the lines indented deeper than the header, up to a blank
    // line. A block whose first line is not indented also takes every line that
    // reads as a chart line, so it ends at a blank line or a line of prose.
    const head = indentOf(raw);
    i = j;
    const flush = i < lines.length && indentOf(lines[i]) <= head;
    const under = (line: string) => indentOf(line) > head || (flush && readsAsChartLine(line));
    while (i < lines.length && lines[i].trim() && under(lines[i]) && !HEADER.test(lines[i])) {
      block.rows.push({ text: lines[i], line: i + 1 });
      i++;
    }
  }
  return blocks;
}

type Row =
  | { kind: "skip" }
  | { kind: "start"; state: string }
  | { kind: "final"; state: string }
  | { kind: "transition"; from: string; fromFinal: boolean; to: string; toFinal: boolean; event: string; guard?: string }
  | { kind: "remove"; from: string; to: string; event: string; guard?: string }
  | { kind: "rename"; from: string; to: string }
  | { kind: "error"; why: string };

/** A line that reads as one of the chart's line forms; a comment does not count. */
function readsAsChartLine(raw: string): boolean {
  const kind = readRow(raw).kind;
  return kind !== "skip" && kind !== "error";
}

/** A state as written, `[final]` taken off. */
function stateOf(text: string): { name: string; final: boolean } | { why: string } {
  const m = FINAL.exec(text.trim());
  const name = clean(m ? m[1] : text);
  if (!name) return { why: "a state has no name" };
  if (/[[\]]/.test(name)) return { why: `only [final] can follow a state, in ${quote(name)}` };
  if (name.includes(":")) return { why: `a state name cannot hold ":", in ${quote(name)}` };
  return { name, final: m !== null };
}

function readRow(raw: string): Row {
  const text = raw
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/`/g, "")
    .trim()
    .replace(/\.$/, "")
    .trim();
  if (!text || text.startsWith("#") || text.startsWith("//")) return { kind: "skip" };
  const remove = /^remove\s*:\s*(.*)$/i.exec(text);
  if (remove) {
    const t = transitionRow(remove[1]);
    if (t.kind === "error") return { kind: "error", why: `in a remove line, ${t.why}` };
    if (t.kind !== "transition") return { kind: "error", why: "remove takes one transition (remove: from -> to : event)" };
    return { kind: "remove", from: t.from, to: t.to, event: t.event, ...(t.guard ? { guard: t.guard } : {}) };
  }
  const rename = /^rename\s*:\s*(.*)$/i.exec(text);
  if (rename) {
    const sides = rename[1].split(ARROW_ALL);
    if (sides.length !== 2 || sides[1].includes(":")) return { kind: "error", why: "rename takes two states (rename: old -> new)" };
    const from = stateOf(sides[0]);
    if ("why" in from) return { kind: "error", why: from.why };
    const to = stateOf(sides[1]);
    if ("why" in to) return { kind: "error", why: to.why };
    return { kind: "rename", from: from.name, to: to.name };
  }
  return transitionRow(text);
}

/** A line that is not a remove or rename: a transition, `start:`, a `[final]` line, or an error. */
function transitionRow(text: string): Row {
  const parts = text.split(ARROW_ALL);
  if (parts.length === 1) {
    const start = /^start\s*:\s*(.*)$/i.exec(text);
    if (start) {
      const s = stateOf(start[1]);
      return "why" in s ? { kind: "error", why: s.why } : { kind: "start", state: s.name };
    }
    if (FINAL.test(text)) {
      const s = stateOf(text);
      return "why" in s ? { kind: "error", why: s.why } : { kind: "final", state: s.name };
    }
    return { kind: "error", why: "no arrow (write from -> to : event)" };
  }
  if (parts.length > 2) return { kind: "error", why: "more than one arrow (one transition per line)" };
  const [left, right] = text.split(ARROW);
  const colon = right.indexOf(":");
  if (colon < 0) return { kind: "error", why: "no event (write from -> to : event)" };
  const eventPart = right.slice(colon + 1).trim();
  if (eventPart.includes(":")) return { kind: "error", why: 'more than one ":"' };
  const from = stateOf(left);
  if ("why" in from) return { kind: "error", why: from.why };
  const to = stateOf(right.slice(0, colon));
  if ("why" in to) return { kind: "error", why: to.why };
  const g = /^(.*?)\s*\[([^[\]]*)\]$/.exec(eventPart);
  const event = clean(g ? g[1] : eventPart);
  const guard = g ? clean(g[2]) : "";
  if (!event) return { kind: "error", why: 'no event after ":"' };
  if (/[[\]]/.test(event)) return { kind: "error", why: "a guard goes in one [ ] at the end of the event" };
  if (guard.toLowerCase() === "final") {
    return { kind: "error", why: "[final] marks a state, so it goes after the target, not the event" };
  }
  return {
    kind: "transition",
    from: from.name,
    fromFinal: from.final,
    to: to.name,
    toFinal: to.final,
    event,
    ...(guard ? { guard } : {}),
  };
}

/** One block read into a chart, its structural checks run. */
function chartOf(block: Block): Statechart {
  const problems: StatechartProblem[] = [];
  const states: string[] = [];
  const firstLine = new Map<string, number>();
  const final = new Set<string>();
  const transitions: StatechartTransition[] = [];
  const removals: StatechartTransition[] = [];
  const renames: StatechartRename[] = [];
  let named: { state: string; line: number } | undefined;

  const see = (state: string, line: number) => {
    if (!firstLine.has(state)) {
      firstLine.set(state, line);
      states.push(state);
    }
  };

  if (!block.name) {
    problems.push({ level: "warning", code: "unnamed", line: block.line, message: "the chart has no name after Statechart:" });
  }
  for (const { text, line } of block.rows) {
    const row = readRow(text);
    if (row.kind === "skip") continue;
    if (row.kind === "error") {
      problems.push({ level: "error", code: "unreadable", line, message: `cannot read ${quote(clean(text))}, ${row.why}` });
    } else if (row.kind === "start") {
      if (named) {
        problems.push({ level: "warning", code: "bad_start", line, message: `a second start line; the one on line ${named.line} counts` });
      } else named = { state: row.state, line };
    } else if (row.kind === "final") {
      see(row.state, line);
      final.add(row.state);
    } else if (row.kind === "remove") {
      removals.push({ from: row.from, to: row.to, event: row.event, ...(row.guard ? { guard: row.guard } : {}), line });
    } else if (row.kind === "rename") {
      renames.push({ from: row.from, to: row.to, line });
    } else {
      see(row.from, line);
      see(row.to, line);
      if (row.fromFinal) final.add(row.from);
      if (row.toFinal) final.add(row.to);
      transitions.push({ from: row.from, to: row.to, event: row.event, ...(row.guard ? { guard: row.guard } : {}), line });
    }
  }

  let start = transitions[0]?.from;
  if (named) {
    if (firstLine.has(named.state)) start = named.state;
    else {
      problems.push({
        level: "error",
        code: "bad_start",
        line: named.line,
        message: `start names ${quote(named.state)}, which no line uses${start ? `; starting at ${quote(start)}` : ""}`,
      });
    }
  }

  if (transitions.length === 0 && removals.length === 0 && renames.length === 0) {
    problems.push({ level: "error", code: "empty", line: block.line, message: 'no transitions; put one "from -> to : event" line per transition right under the heading' });
  }

  problems.push(
    ...structuralChecks({ states, final, transitions, start, lineOf: (s) => firstLine.get(s)!, at: (t) => `line ${t.line}` })
  );

  if (states.length > STATECHART_LIMITS.states || transitions.length > STATECHART_LIMITS.transitions) {
    problems.push({
      level: "warning",
      code: "large",
      line: block.line,
      message:
        `${states.length} states and ${transitions.length} transitions: above ${STATECHART_LIMITS.states} states or ` +
        `${STATECHART_LIMITS.transitions} transitions a chart is hard to review; split it`,
    });
  }

  return {
    name: block.name,
    line: block.line,
    ...(start !== undefined ? { start } : {}),
    states,
    final: states.filter((s) => final.has(s)),
    transitions,
    problems: problems
      .map(({ level, code, line, message }, i) => ({ p: { level, code, line, message }, i }))
      .sort((a, b) => a.p.line - b.p.line || a.i - b.i)
      .map(({ p }) => p),
    ...(removals.length ? { removals } : {}),
    ...(renames.length ? { renames } : {}),
    ...(named && start === named.state ? { startLine: named.line } : {}),
  };
}

/** A structural problem and what it is about: a state, or `[from, event]` as JSON for `ambiguous`. */
interface CheckedProblem extends StatechartProblem {
  subject: string;
}

/**
 * The checks that look at a chart's shape: case-only names, duplicates,
 * ambiguous events, final states with a way out, dead ends, unreachable
 * states. Shared by a ticket's chart and a composed machine; `lineOf` and `at`
 * say where a state or transition is written.
 */
function structuralChecks(c: {
  states: string[];
  final: Set<string>;
  transitions: StatechartTransition[];
  start: string | undefined;
  lineOf: (state: string) => number;
  at: (t: StatechartTransition) => string;
}): CheckedProblem[] {
  const { states, final, transitions, start, lineOf, at } = c;
  const problems: CheckedProblem[] = [];

  // Case or spacing: one state split in two by a typo.
  const bySquash = new Map<string, string>();
  for (const s of states) {
    const k = squash(s);
    const seen = bySquash.get(k);
    if (seen === undefined) bySquash.set(k, s);
    else {
      problems.push({
        level: "warning",
        code: "case_only",
        line: lineOf(s),
        message: `${quote(seen)} and ${quote(s)} differ only by case or spacing: one state or two?`,
        subject: s,
      });
    }
  }

  const out = new Map<string, StatechartTransition[]>();
  for (const t of transitions) out.set(t.from, [...(out.get(t.from) ?? []), t]);

  // The same transition twice, and one event with two targets nothing tells apart.
  const exact = new Map<string, StatechartTransition>();
  const ambiguousSeen = new Set<string>();
  for (const [i, t] of transitions.entries()) {
    const key = JSON.stringify([t.from, t.event, t.guard ?? "", t.to]);
    const first = exact.get(key);
    if (first !== undefined) {
      problems.push({
        level: "warning",
        code: "duplicate",
        line: t.line,
        message: `${quote(`${t.from} -> ${t.to} : ${t.event}${t.guard ? ` [${t.guard}]` : ""}`, 60)} is also on ${at(first)}`,
        subject: key,
      });
      continue;
    }
    exact.set(key, t);
    const group = JSON.stringify([t.from, t.event]);
    if (ambiguousSeen.has(group)) continue;
    const clash = transitions
      .slice(0, i)
      .find((u) => u.from === t.from && u.event === t.event && u.to !== t.to && (!u.guard || !t.guard || u.guard === t.guard));
    if (clash) {
      ambiguousSeen.add(group);
      problems.push({
        level: "warning",
        code: "ambiguous",
        line: t.line,
        message: `${quote(t.event)} from ${quote(t.from)} goes to ${quote(clash.to)} (${at(clash)}) and to ${quote(t.to)}, with no guard to choose`,
        subject: group,
      });
    }
  }

  for (const s of states) {
    const exits = out.get(s) ?? [];
    if (final.has(s) && exits.length > 0) {
      problems.push({
        level: "warning",
        code: "final_exit",
        line: exits[0].line,
        message: `${quote(s)} is marked [final] but ${quote(exits[0].event)} leads out of it`,
        subject: s,
      });
    }
    if (!final.has(s) && exits.length === 0) {
      problems.push({
        level: "warning",
        code: "dead_end",
        line: lineOf(s),
        message: `${quote(s)} has no way out and is not marked [final]`,
        subject: s,
      });
    }
  }

  if (start !== undefined) {
    const reached = reachable(start, transitions);
    for (const s of states) {
      if (!reached.has(s)) {
        problems.push({
          level: "warning",
          code: "unreachable",
          line: lineOf(s),
          message: `nothing leads to ${quote(s)} from the start state ${quote(start)}`,
          subject: s,
        });
      }
    }
  }
  return problems;
}

/** The states reached from `start`, following transitions, in the order a flow reads. */
function flowOrder(start: string, transitions: StatechartTransition[]): string[] {
  const order = [start];
  const seen = new Set(order);
  for (let i = 0; i < order.length; i++) {
    for (const t of transitions) {
      if (t.from === order[i] && !seen.has(t.to)) {
        seen.add(t.to);
        order.push(t.to);
      }
    }
  }
  return order;
}

const reachable = (start: string, transitions: StatechartTransition[]) => new Set(flowOrder(start, transitions));

/**
 * Every chart in a ticket or epic body, in the order they appear. A chart whose
 * name repeats an earlier one carries a `duplicate_name` warning. A body with
 * no `Statechart:` line gives an empty list.
 */
export function parseStatecharts(body: string | undefined): Statechart[] {
  const charts = blocksOf(body ?? "").map(chartOf);
  const names = new Map<string, number>();
  for (const c of charts) {
    const k = fold(c.name);
    const first = names.get(k);
    if (first === undefined) names.set(k, c.line);
    else if (c.name) {
      c.problems.unshift({
        level: "warning",
        code: "duplicate_name",
        line: c.line,
        message: `a chart named ${quote(c.name)} is already on line ${first}`,
      });
      c.problems.sort((a, b) => a.line - b.line);
    }
  }
  return charts;
}

/** The first chart in a body, or undefined when it has none. */
export function parseStatechart(body: string | undefined): Statechart | undefined {
  return parseStatecharts(body)[0];
}

// ── drawing ─────────────────────────────────────────────────────────────────

export interface StatechartRenderOptions {
  /** Visible columns every line fits in. Below 24 it is taken as 24. */
  width: number;
  /** ANSI colours. Default false, which writes no escape bytes. */
  color?: boolean;
}

const ESC = "\x1b";
const SGR = /\x1b\[[0-9;]*m/g;
const SGR_AT = /\x1b\[[0-9;]*m/y;
const RESET = `${ESC}[0m`;
const ELLIPSIS = "…";

const TONE = {
  title: "1",
  start: "1;36",
  final: "32",
  dim: "2",
  guard: "36",
  error: "1;31",
  warning: "33",
  missing: "31",
  added: "32",
} as const;
type Tone = keyof typeof TONE;
type Paint = (tone: Tone, text: string) => string;

const painter = (color: boolean | undefined): Paint =>
  color ? (tone, text) => (text ? `${ESC}[${TONE[tone]}m${text}${RESET}` : text) : (_tone, text) => text;

/** Columns a line takes, escape sequences not counted; one per code point. */
const visibleWidth = (s: string) => [...s.replace(SGR, "")].length;

/** The line cut to `width` visible columns, ending in an ellipsis when cut. */
function fit(s: string, width: number): string {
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

/** Plain words on lines of `width`; a word longer than a line is cut with an ellipsis. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ").filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (visibleWidth(next) <= width) line = next;
    else {
      if (line) lines.push(line);
      line = fit(word, width);
    }
  }
  if (line || lines.length === 0) lines.push(line);
  return lines;
}

const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - visibleWidth(s)));

const labelOf = (t: Pick<StatechartTransition, "event" | "guard">) =>
  clean(t.guard) ? `${clean(t.event)} [${clean(t.guard)}]` : clean(t.event);

/** The event, its guard in its own colour. Plain text in, styled text out, same width. */
function paintLabel(text: string, paint: Paint): string {
  const at = text.indexOf("[");
  return at < 0 ? text : `${text.slice(0, at)}${paint("guard", text.slice(at))}`;
}

function problemLines(problems: StatechartProblem[], width: number, paint: Paint): string[] {
  if (problems.length === 0) return [];
  const digits = Math.max(...problems.map((p) => String(p.line).length));
  const lead = 2 + "line ".length + digits + 2;
  const levelW = "warning".length + 2;
  const room = Math.max(8, width - lead - levelW);
  const out = ["", paint("title", problems.length === 1 ? "1 problem" : `${problems.length} problems`)];
  for (const p of problems) {
    const msg = wrap(clean(p.message), room);
    const head = pad(`  line ${String(p.line).padStart(digits)}`, lead) + paint(p.level, pad(p.level, levelW));
    out.push(fit(head + msg[0], width));
    for (const more of msg.slice(1)) out.push(fit(" ".repeat(lead + levelW) + more, width));
  }
  return out;
}

/**
 * A chart as lines for a terminal, `width` visible columns at most: the name,
 * then one group per state from the start state outward (unreachable states
 * last), each with one line per outgoing transition, then the problems.
 */
export function renderStatechart(chart: Statechart, opts: StatechartRenderOptions): string[] {
  const width = Math.max(24, Math.floor(opts.width));
  const paint = painter(opts.color);
  const transitions = chart.transitions.map((t) => ({ ...t, from: clean(t.from), to: clean(t.to) }));
  const states = [...new Set([...chart.states.map(clean), ...transitions.flatMap((t) => [t.from, t.to])])];
  const final = new Set(chart.final.map(clean));
  const start = chart.start !== undefined ? clean(chart.start) : undefined;

  const flow = start !== undefined ? flowOrder(start, transitions) : [];
  const reached = new Set(flow);
  const order = [...flow, ...states.filter((s) => !reached.has(s))];

  const out = [fit(paint("title", `Statechart: ${clean(chart.name) || "(unnamed)"}`), width)];

  const indent = 2;
  const arrow = "  → ";
  const avail = width - indent - arrow.length;
  const labels = transitions.map(labelOf);
  const maxLabel = Math.max(0, ...labels.map(visibleWidth));
  const maxTo = Math.max(0, ...transitions.map((t) => visibleWidth(t.to)));
  const labelW = Math.max(1, Math.min(maxLabel, Math.max(avail - maxTo, Math.ceil(avail * 0.55))));
  const toW = avail - labelW;

  for (const s of order) {
    const tags = [
      ...(s === start ? ["start"] : []),
      ...(final.has(s) ? ["final"] : []),
      ...(start !== undefined && !reached.has(s) ? ["unreachable"] : []),
    ];
    const tag = tags.length ? `  (${tags.join(", ")})` : "";
    const tone: Tone = s === start ? "start" : final.has(s) ? "final" : start !== undefined && !reached.has(s) ? "warning" : "title";
    out.push(paint(tone, fit(s, width - visibleWidth(tag))) + paint("dim", tag));
    for (const [i, t] of transitions.entries()) {
      if (t.from !== s) continue;
      const [first, ...rest] = wrap(labels[i], labelW);
      const target = paint(final.has(t.to) ? "final" : "title", fit(t.to, toW));
      out.push(fit(`${" ".repeat(indent)}${pad(paintLabel(first, paint), labelW)}${paint("dim", arrow)}${target}`, width));
      let inGuard = first.includes("[");
      for (const more of rest) {
        out.push(fit(`${" ".repeat(indent + 2)}${inGuard ? paint("guard", more) : paintLabel(more, paint)}`, width));
        inGuard ||= more.includes("[");
      }
    }
  }

  return [...out, ...problemLines(chart.problems, width, paint)];
}

// ── comparing ───────────────────────────────────────────────────────────────

export interface StatechartDiff {
  /** The planned chart's name. */
  name: string;
  /** Transitions in the plan and not in the built chart, in plan order. */
  onlyPlanned: StatechartTransition[];
  /** Transitions in the built chart and not in the plan, in built order. */
  onlyBuilt: StatechartTransition[];
  /** Transitions in both, as the plan wrote them, in plan order. */
  both: StatechartTransition[];
  /** States only the plan has, as it wrote them. */
  statesOnlyPlanned: string[];
  /** States only the built chart has, as it wrote them. */
  statesOnlyBuilt: string[];
}

const transitionKey = (t: StatechartTransition) => JSON.stringify([fold(t.from), fold(t.event), fold(t.guard), fold(t.to)]);

/**
 * The plan against what was built. A transition matches on its from, event,
 * guard and to, each trimmed with spaces collapsed and case folded; each
 * transition on one side matches at most one on the other.
 */
export function diffStatecharts(planned: Statechart, built: Statechart): StatechartDiff {
  const pool = new Map<string, number>();
  for (const t of built.transitions) pool.set(transitionKey(t), (pool.get(transitionKey(t)) ?? 0) + 1);
  const both: StatechartTransition[] = [];
  const onlyPlanned: StatechartTransition[] = [];
  for (const t of planned.transitions) {
    const k = transitionKey(t);
    const n = pool.get(k) ?? 0;
    if (n > 0) {
      pool.set(k, n - 1);
      both.push(t);
    } else onlyPlanned.push(t);
  }
  const claimed = new Map<string, number>();
  for (const t of planned.transitions) claimed.set(transitionKey(t), (claimed.get(transitionKey(t)) ?? 0) + 1);
  const onlyBuilt: StatechartTransition[] = [];
  for (const t of built.transitions) {
    const k = transitionKey(t);
    const n = claimed.get(k) ?? 0;
    if (n > 0) claimed.set(k, n - 1);
    else onlyBuilt.push(t);
  }
  const plannedStates = new Set(planned.states.map(fold));
  const builtStates = new Set(built.states.map(fold));
  return {
    name: planned.name,
    onlyPlanned,
    onlyBuilt,
    both,
    statesOnlyPlanned: planned.states.filter((s) => !builtStates.has(fold(s))),
    statesOnlyBuilt: built.states.filter((s) => !plannedStates.has(fold(s))),
  };
}

/** Nothing differs: no transition and no state only one side has. */
export function builtAsPlanned(diff: StatechartDiff): boolean {
  return diff.onlyPlanned.length + diff.onlyBuilt.length + diff.statesOnlyPlanned.length + diff.statesOnlyBuilt.length === 0;
}

export interface StatechartPairing {
  /** Each planned chart, in plan order, with the built chart it pairs with and their diff; neither when none pairs. */
  pairs: { planned: Statechart; built?: Statechart; diff?: StatechartDiff }[];
  /** Built charts no planned chart pairs with, in built order. */
  extra: Statechart[];
}

/**
 * The planned charts against the built ones. One of each pairs whatever their
 * names; otherwise a chart pairs with the first unpaired one of the same name,
 * trimmed, spaces collapsed and case folded.
 */
export function pairStatecharts(planned: Statechart[], built: Statechart[]): StatechartPairing {
  const left = [...built];
  const pairs = planned.map((p) => {
    const at = planned.length === 1 && built.length === 1 ? 0 : left.findIndex((b) => fold(b.name) === fold(p.name));
    if (at < 0) return { planned: p };
    const [b] = left.splice(at, 1);
    return { planned: p, built: b, diff: diffStatecharts(p, b) };
  });
  return { pairs, extra: left };
}

/**
 * One word for a finished ticket: its built charts are the plan (`same`), at
 * least one differs or is extra (`differs`), or a planned chart has no built
 * one (`not_stated`). Undefined when nothing was planned.
 */
export function builtVerdict(pairing: StatechartPairing): "same" | "differs" | "not_stated" | undefined {
  if (!pairing.pairs.length) return undefined;
  if (pairing.extra.length || pairing.pairs.some((p) => p.diff && !builtAsPlanned(p.diff))) return "differs";
  return pairing.pairs.some((p) => !p.built) ? "not_stated" : "same";
}

/**
 * A diff as lines for a terminal, `width` visible columns at most: a count,
 * then the missing transitions, the added ones, the kept ones, and states only
 * one side has.
 */
export function renderStatechartDiff(diff: StatechartDiff, opts: StatechartRenderOptions): string[] {
  const width = Math.max(24, Math.floor(opts.width));
  const paint = painter(opts.color);
  const out = [fit(paint("title", `Ticket against built: ${clean(diff.name) || "(unnamed)"}`), width)];
  const counts = [`${diff.both.length} kept`, `${diff.onlyPlanned.length} missing`, `${diff.onlyBuilt.length} added`];
  const same = builtAsPlanned(diff);
  out.push(fit(paint("dim", same ? `Built as the ticket says: ${counts[0]}` : counts.join(", ")), width));

  const markW = "- missing  ".length;
  const room = Math.max(8, width - markW);
  const row = (mark: string, tone: Tone, text: string) => {
    const [first, ...rest] = wrap(text, room);
    out.push(fit(paint(tone, pad(mark, markW)) + (tone === "dim" ? paint("dim", first) : first), width));
    for (const more of rest) out.push(fit(" ".repeat(markW) + (tone === "dim" ? paint("dim", more) : more), width));
  };
  const line = (t: StatechartTransition) => `${clean(t.from)} → ${clean(t.to)} : ${labelOf(t)}`;

  for (const t of diff.onlyPlanned) row("- missing", "missing", line(t));
  for (const t of diff.onlyBuilt) row("+ added", "added", line(t));
  for (const t of diff.both) row("  kept", "dim", line(t));
  if (diff.statesOnlyPlanned.length) row("- state", "missing", diff.statesOnlyPlanned.map(clean).join(", "));
  if (diff.statesOnlyBuilt.length) row("+ state", "added", diff.statesOnlyBuilt.map(clean).join(", "));
  return out;
}

// ── the app: machines in regions, a ticket's chart as a change ──────────────
//
// A chart's header addresses a machine: `Statechart: checkout / payment` is
// machine `payment` in region `checkout`; a name with no slash is a machine in
// the region `app`. A ticket's chart is a CHANGE to that machine: a plain line
// adds the transition or keeps it, `remove: from -> to : event` takes one out,
// `rename: old -> new` renames a state. Composing applies changes in order and
// records, on every state and transition, which tickets added, changed,
// renamed or removed it.

/** Above either of these a composed machine gets one `large` warning. Per machine, not per ticket. */
export const MACHINE_LIMITS = { states: 40, transitions: 100 } as const;

/**
 * A ticket's change: transitions, removals and renames together. Above this the
 * change is not applied at all (`too_large`). A ticket's own chart still gets
 * the `large` warning at STATECHART_LIMITS.
 */
export const CHANGE_LIMITS = { lines: 60 } as const;

/** The region of a chart whose name has no slash. */
export const DEFAULT_REGION = "app";

export interface MachineAddress {
  /** As first written, trimmed. */
  region: string;
  /** As first written, trimmed; empty for an unnamed chart. */
  machine: string;
  /** `region / machine`, for headers and messages. */
  label: string;
  /** Trimmed, spaces collapsed, case folded: what two addresses are compared by. */
  key: string;
}

/** Where a chart's name points: `checkout / payment`, or `payment` in the region `app`. */
export function machineAddress(name: string | undefined): MachineAddress {
  const n = clean(name);
  const at = n.indexOf("/");
  let region = at >= 0 ? n.slice(0, at).trim() : "";
  let machine = at >= 0 ? n.slice(at + 1).trim() : n;
  if (!machine) {
    machine = region;
    region = "";
  }
  if (!region) region = DEFAULT_REGION;
  return { region, machine, label: `${region} / ${machine || "(unnamed)"}`, key: `${fold(region)} / ${fold(machine)}` };
}

export type ChangeKind = "added" | "changed" | "renamed" | "removed";

/** One ticket's hand on a state or a transition. */
export interface ProvenanceMark {
  /** The ticket ref, e.g. `TDM-12`. */
  ref: string;
  kind: ChangeKind;
  /** The line in that ticket's chart (body or result), 0 when unknown. */
  line: number;
  /** For `changed`: where it went before (`-> idle [guard]`). For `renamed`: the old name. */
  was?: string;
}

export interface AppTransition extends StatechartTransition {
  /** Oldest first. Empty for a transition nobody has changed since the machine was read. */
  marks: ProvenanceMark[];
}

/**
 * One machine of the app. It is a Statechart (`name` is the label), so it can
 * be drawn or diffed as one, plus its address and provenance.
 */
export interface AppMachine extends Statechart {
  region: string;
  machine: string;
  key: string;
  transitions: AppTransition[];
  /** Marks per state, keyed by the state as shown. A removed state keeps its marks here. */
  stateMarks: Record<string, ProvenanceMark[]>;
  /** Transitions a change took out, with their marks (the last is `removed`). */
  removed: AppTransition[];
  /** States that went with their last transition, as shown. */
  removedStates: string[];
}

/** A ticket's chart, to apply as a change. */
export interface TicketChange {
  ref: string;
  chart: Statechart;
}

/** What one change did to one machine. Everything in it refers to the machine after the change. */
export interface AppliedChange {
  ref: string;
  /** The machine the change addresses (its header). */
  address: MachineAddress;
  /** The change made the machine. */
  created: boolean;
  /** Too large to apply (`too_large`); `machine` is what it was. */
  skipped: boolean;
  /** The change left the machine with no transitions; composeApp drops it. */
  emptied: boolean;
  machine: AppMachine;
  added: AppTransition[];
  changed: { transition: AppTransition; was: { to: string; guard?: string } }[];
  kept: AppTransition[];
  removed: AppTransition[];
  renamed: StatechartRename[];
  addedStates: string[];
  removedStates: string[];
  /**
   * What the change does to the app that its own chart cannot show: the
   * structural problems it leaves in the machine (each at the line of its own
   * chart that caused it), and removals or renames of what is not there.
   */
  problems: StatechartProblem[];
  /** One line: `adds 2 states and 3 transitions to checkout / payment; changes sending -> failed : bounced`. */
  summary: string;
}

/** One side of a collision. */
export interface CollisionSide {
  ref: string;
  kind: "added" | "changed" | "removed";
  to: string;
  guard?: string;
  /** Line in that ticket's chart. */
  line: number;
}

/** Two tickets that disagree about one from and event of one machine. */
export interface ChartCollision {
  key: string;
  machine: string;
  from: string;
  event: string;
  /** `target`: they send it to different states or guards. `remove`: one removes what the other adds or changes. */
  kind: "target" | "remove";
  /** Applied first. */
  a: CollisionSide;
  /** Applied second. */
  b: CollisionSide;
  message: string;
}

export interface AppChart {
  machines: AppMachine[];
}

export interface AppComposition {
  /** Grouped by region in order of first appearance, then machines in order of first appearance. */
  machines: AppMachine[];
  /** One per change, in the order applied. */
  applied: AppliedChange[];
  collisions: ChartCollision[];
}

const emptyMachine = (a: MachineAddress, line: number): AppMachine => ({
  name: a.label,
  line,
  states: [],
  final: [],
  transitions: [],
  problems: [],
  region: a.region,
  machine: a.machine,
  key: a.key,
  stateMarks: {},
  removed: [],
  removedStates: [],
});

const cloneT = (t: AppTransition): AppTransition => ({ ...t, marks: [...t.marks] });

function cloneMachine(m: AppMachine): AppMachine {
  return {
    ...m,
    states: [...m.states],
    final: [...m.final],
    transitions: m.transitions.map(cloneT),
    problems: [...m.problems],
    stateMarks: Object.fromEntries(Object.entries(m.stateMarks).map(([k, v]) => [k, [...v]])),
    removed: m.removed.map(cloneT),
    removedStates: [...m.removedStates],
  };
}

/** Problems of a machine as a whole: the structural checks and MACHINE_LIMITS, at line 0. */
function machineChecks(m: Pick<AppMachine, "states" | "final" | "transitions" | "start" | "name">): CheckedProblem[] {
  const at = (t: StatechartTransition) => {
    const marks = (t as AppTransition).marks ?? [];
    return marks.length ? `as ${marks[marks.length - 1].ref} has it` : "as the app has it";
  };
  const out = structuralChecks({ states: m.states, final: new Set(m.final), transitions: m.transitions, start: m.start, lineOf: () => 0, at });
  if (m.states.length > MACHINE_LIMITS.states || m.transitions.length > MACHINE_LIMITS.transitions) {
    out.push({
      level: "warning",
      code: "large",
      line: 0,
      message:
        `${m.states.length} states and ${m.transitions.length} transitions: above ${MACHINE_LIMITS.states} states or ` +
        `${MACHINE_LIMITS.transitions} transitions a machine is hard to read; split it into machines`,
      subject: "",
    });
  }
  return out.map((p) => ({ ...p, line: 0 }));
}

const stripSubject = ({ level, code, line, message }: StatechartProblem): StatechartProblem => ({ level, code, line, message });

/** A plain chart (a stored machine) as a machine with no marks. Its problems are the machine checks, at line 0. */
export function toMachine(chart: Statechart): AppMachine {
  const a = machineAddress(chart.name);
  const m: AppMachine = {
    ...emptyMachine(a, chart.line),
    ...(chart.start !== undefined ? { start: chart.start } : {}),
    states: [...chart.states],
    final: [...chart.final],
    transitions: chart.transitions.map((t) => ({ ...t, marks: [] })),
  };
  m.problems = machineChecks(m).map(stripSubject);
  return m;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const arrowText = (t: Pick<StatechartTransition, "from" | "to" | "event" | "guard">) =>
  `${t.from} -> ${t.to} : ${t.event}${t.guard ? ` [${t.guard}]` : ""}`;
const wasText = (to: string, guard?: string) => `-> ${to}${guard ? ` [${guard}]` : ""}`;

function summaryOf(c: AppliedChange): string {
  const label = c.address.label;
  if (c.skipped) return `does not change ${label}: the change is too large to apply`;
  if (c.created) {
    return `creates ${label} with ${plural(c.machine.states.length, "state")} and ${plural(c.machine.transitions.length, "transition")}`;
  }
  const parts: string[] = [];
  const list = (verb: string, items: string[]) => {
    if (!items.length) return;
    const shown = items.slice(0, 3).join(", ");
    parts.push(`${verb} ${shown}${items.length > 3 ? ` and ${items.length - 3} more` : ""}`);
  };
  if (c.added.length || c.addedStates.length) {
    const what = [
      ...(c.addedStates.length ? [plural(c.addedStates.length, "state")] : []),
      ...(c.added.length ? [plural(c.added.length, "transition")] : []),
    ].join(" and ");
    parts.push(`adds ${what} to ${label}`);
  }
  list("changes", c.changed.map(({ transition }) => arrowText(transition)));
  list("removes", c.removed.map(arrowText));
  list("renames", c.renamed.map((r) => `${r.from} to ${r.to}`));
  if (!parts.length) return `keeps ${label} as it is`;
  if (!parts[0].startsWith("adds")) parts[0] = `${parts[0]} in ${label}`;
  if (c.emptied) parts.push(`which leaves ${label} with no transitions`);
  return parts.join("; ");
}

/**
 * One ticket's chart applied to one machine (or to none, which creates it).
 * Pure: `machine` is not touched; the answer carries a new one. Renames are
 * applied first, then removals, then the transition lines, then `[final]` and
 * `start:`. Names match their machine's after trimming and case folding; the
 * machine's spelling is kept.
 *
 * A transition line finds its partner by from, event and guard; failing that,
 * by from and event when one side has no guard. Same target and guard: kept.
 * Otherwise: changed. No partner: added. A state a removal leaves with no
 * transition goes with it.
 */
export function applyChange(machine: AppMachine | undefined, change: Statechart, ref: string): AppliedChange {
  const address = machineAddress(change.name);
  const created = !machine;
  const m = machine ? cloneMachine(machine) : emptyMachine(address, change.line);
  const result: AppliedChange = {
    ref,
    address,
    created,
    skipped: false,
    emptied: false,
    machine: m,
    added: [],
    changed: [],
    kept: [],
    removed: [],
    renamed: [],
    addedStates: [],
    removedStates: [],
    problems: [],
    summary: "",
  };
  const removals = change.removals ?? [];
  const renames = change.renames ?? [];
  const size = change.transitions.length + removals.length + renames.length;
  if (size > CHANGE_LIMITS.lines) {
    result.skipped = true;
    result.created = false;
    if (machine) result.machine = machine;
    result.problems.push({
      level: "error",
      code: "too_large",
      line: change.line,
      message: `${size} lines change ${quote(address.label, 60)}: above ${CHANGE_LIMITS.lines} a change is not applied; split the ticket`,
    });
    result.summary = summaryOf(result);
    return result;
  }

  const before = machine ? machineChecks(machine) : [];
  const find = (s: string) => m.states.find((x) => fold(x) === fold(s));
  const mark = (state: string, p: ProvenanceMark) => (m.stateMarks[state] = [...(m.stateMarks[state] ?? []), p]);
  const see = (s: string, line: number): string => {
    const has = find(s);
    if (has !== undefined) return has;
    m.states.push(s);
    result.addedStates.push(s);
    mark(s, { ref, kind: "added", line });
    return s;
  };

  for (const r of renames) {
    const old = find(r.from);
    if (old === undefined) {
      result.problems.push({
        level: "warning",
        code: "not_in_machine",
        line: r.line,
        message: `renames ${quote(r.from)}, which ${quote(address.label, 60)} does not have`,
      });
      continue;
    }
    const into = find(r.to) ?? r.to;
    const swap = (s: string) => (fold(s) === fold(old) ? into : s);
    for (const t of m.transitions) {
      t.from = swap(t.from);
      t.to = swap(t.to);
    }
    if (m.start !== undefined) m.start = swap(m.start);
    m.final = [...new Set(m.final.map(swap))];
    m.states = [...new Set(m.states.map(swap))];
    const moved = m.stateMarks[old] ?? [];
    delete m.stateMarks[old];
    m.stateMarks[into] = [...(m.stateMarks[into] ?? []), ...moved];
    mark(into, { ref, kind: "renamed", line: r.line, was: old });
    result.renamed.push({ from: old, to: into, line: r.line });
  }

  const orphans = new Set<string>();
  for (const r of removals) {
    const at = m.transitions.findIndex((t) => transitionKey(t) === transitionKey(r));
    if (at < 0) {
      result.problems.push({
        level: "warning",
        code: "not_in_machine",
        line: r.line,
        message: `removes ${quote(arrowText(r), 60)}, which ${quote(address.label, 60)} does not have`,
      });
      continue;
    }
    const [t] = m.transitions.splice(at, 1);
    t.marks.push({ ref, kind: "removed", line: r.line });
    m.removed.push(t);
    result.removed.push(t);
    orphans.add(t.from).add(t.to);
  }

  const paired = new Set<AppTransition>();
  for (const c of change.transitions) {
    const from = see(c.from, c.line);
    const to = see(c.to, c.line);
    const sameEvent = (t: AppTransition) => fold(t.from) === fold(from) && fold(t.event) === fold(c.event);
    const event = m.transitions.find(sameEvent)?.event ?? c.event;
    const group = m.transitions.filter((t) => sameEvent(t) && !paired.has(t));
    const partner = group.find((t) => fold(t.guard) === fold(c.guard)) ?? group.find((t) => !t.guard || !c.guard);
    if (!partner) {
      const t: AppTransition = { from, to, event, ...(c.guard ? { guard: c.guard } : {}), line: c.line, marks: [{ ref, kind: "added", line: c.line }] };
      m.transitions.push(t);
      paired.add(t);
      result.added.push(t);
      continue;
    }
    paired.add(partner);
    if (fold(partner.to) === fold(to) && fold(partner.guard) === fold(c.guard)) {
      result.kept.push(partner);
      continue;
    }
    const was = { to: partner.to, ...(partner.guard ? { guard: partner.guard } : {}) };
    partner.to = to;
    if (c.guard) partner.guard = c.guard;
    else delete partner.guard;
    partner.line = c.line;
    partner.marks.push({ ref, kind: "changed", line: c.line, was: wasText(was.to, was.guard) });
    result.changed.push({ transition: partner, was });
    orphans.add(was.to);
  }

  for (const s of change.final) {
    const state = see(s, change.line);
    if (!m.final.some((x) => fold(x) === fold(state))) m.final.push(state);
  }
  if (change.start !== undefined && (created || change.startLine !== undefined)) m.start = find(change.start) ?? change.start;

  // A state a removal or a change left with no transition at all goes with it.
  for (const s of orphans) {
    const state = find(s);
    if (state === undefined) continue;
    if (m.transitions.some((t) => fold(t.from) === fold(state) || fold(t.to) === fold(state))) continue;
    m.states = m.states.filter((x) => x !== state);
    m.final = m.final.filter((x) => x !== state);
    m.removedStates.push(state);
    result.removedStates.push(state);
    mark(state, { ref, kind: "removed", line: removals.find((r) => fold(r.from) === fold(state) || fold(r.to) === fold(state))?.line ?? change.line });
  }
  if (m.start !== undefined && find(m.start) === undefined) {
    const next = m.transitions[0]?.from;
    if (next !== undefined) m.start = next;
    else delete m.start;
  }
  if (m.start === undefined && m.transitions.length) m.start = m.transitions[0].from;
  result.emptied = m.transitions.length === 0;
  m.final = m.states.filter((s) => m.final.includes(s));

  // The machine after the change, checked as a whole. What is new is this change's doing.
  const after = machineChecks(m);
  m.problems = after.map(stripSubject);
  const old = new Set(before.map((p) => `${p.code}\u0000${fold(p.subject)}`));
  for (const p of after) {
    if (old.has(`${p.code}\u0000${fold(p.subject)}`)) continue;
    result.problems.push({ level: p.level, code: p.code, line: lineFor(p, change), message: `in ${quote(address.label, 60)}, ${p.message}` });
  }
  result.problems.sort((a, b) => a.line - b.line);
  result.summary = summaryOf(result);
  return result;
}

/** The line of a change's own chart that a problem in the composed machine comes from. */
function lineFor(p: CheckedProblem, change: Statechart): number {
  const removals = change.removals ?? [];
  const renames = change.renames ?? [];
  if (p.code === "ambiguous") {
    const [from, event] = JSON.parse(p.subject) as [string, string];
    return change.transitions.find((t) => fold(t.from) === fold(from) && fold(t.event) === fold(event))?.line ?? change.line;
  }
  if (p.code === "large" || !p.subject) return change.line;
  const s = fold(p.subject);
  const touches = (t: { from: string; to: string }) => fold(t.from) === s || fold(t.to) === s;
  const rem = removals.find(touches);
  const tr = change.transitions.find(touches);
  const rn = renames.find(touches);
  const pick = p.code === "unreachable" ? rem ?? tr ?? removals[0] ?? rn : tr ?? rem ?? rn;
  return pick?.line ?? change.line;
}

/**
 * Changes applied in order on top of `base` (what is built). Returns the
 * machines with every mark, what each change did, and the collisions: two
 * changes that send the same from and event of one machine to different
 * targets or guards, or one that removes what another adds or changes. Only
 * changes in `changes` collide; changing what `base` holds is just a change.
 */
export function composeApp(base: AppChart | AppMachine[], changes: TicketChange[]): AppComposition {
  const machines = new Map<string, AppMachine>();
  for (const m of Array.isArray(base) ? base : base.machines) machines.set(m.key, m);
  const applied: AppliedChange[] = [];
  const collisions: ChartCollision[] = [];
  const slots = new Map<string, (CollisionSide & { from: string; event: string })[]>();
  const seenPairs = new Set<string>();

  for (const { ref, chart } of changes) {
    const address = machineAddress(chart.name);
    const r = applyChange(machines.get(address.key), chart, ref);
    applied.push(r);
    if (r.skipped) continue;
    if (r.emptied) machines.delete(address.key);
    else machines.set(address.key, r.machine);

    const touches: (CollisionSide & { from: string; event: string; was?: { to: string; guard?: string } })[] = [
      ...r.added.map((t) => ({ ref, kind: "added" as const, from: t.from, event: t.event, to: t.to, guard: t.guard, line: t.line })),
      ...r.changed.map(({ transition: t, was }) => ({ ref, kind: "changed" as const, from: t.from, event: t.event, to: t.to, guard: t.guard, line: t.line, was })),
      ...r.removed.map((t) => ({ ref, kind: "removed" as const, from: t.from, event: t.event, to: t.to, guard: t.guard, line: t.marks[t.marks.length - 1].line })),
    ];
    for (const b of touches) {
      const slot = JSON.stringify([address.key, fold(b.from), fold(b.event)]);
      const prior = slots.get(slot) ?? [];
      for (const a of prior) {
        if (a.ref === b.ref) continue;
        const same = (x: { to: string; guard?: string }, y: { to: string; guard?: string }) => fold(x.to) === fold(y.to) && fold(x.guard) === fold(y.guard);
        let kind: ChartCollision["kind"] | undefined;
        if (b.kind === "changed" && a.kind !== "removed" && b.was && same(a, b.was)) kind = "target";
        else if (b.kind === "removed" && a.kind !== "removed" && same(a, b)) kind = "remove";
        else if (b.kind !== "removed" && a.kind === "removed" && fold(a.guard) === fold(b.guard)) kind = "remove";
        if (!kind) continue;
        const pair = JSON.stringify([slot, a.ref, b.ref]);
        if (seenPairs.has(pair)) continue;
        seenPairs.add(pair);
        const side = ({ ref: sref, kind: k, to, guard, line }: CollisionSide): CollisionSide => ({ ref: sref, kind: k, to, ...(guard ? { guard } : {}), line });
        collisions.push({
          key: address.key,
          machine: r.machine.name,
          from: b.from,
          event: b.event,
          kind,
          a: side(a),
          b: side(b),
          message: collisionMessage(kind, r.machine.name, a, b),
        });
      }
      slots.set(slot, [...prior, b]);
    }
  }

  // Regions in order of first appearance, machines in order within each.
  const regions: string[] = [];
  for (const m of machines.values()) if (!regions.includes(fold(m.region))) regions.push(fold(m.region));
  const ordered = regions.flatMap((r) => [...machines.values()].filter((m) => fold(m.region) === r));
  return { machines: ordered, applied, collisions };
}

function collisionMessage(
  kind: ChartCollision["kind"],
  label: string,
  a: CollisionSide & { from: string; event: string },
  b: CollisionSide & { from: string; event: string }
): string {
  const target = (x: CollisionSide) => `${quote(x.to)}${x.guard ? ` [${x.guard}]` : ""}`;
  if (kind === "target") {
    return `in ${label}, ${a.ref} sends ${quote(a.event)} from ${quote(a.from)} to ${target(a)} and ${b.ref} sends it to ${target(b)}`;
  }
  if (b.kind === "removed") return `in ${label}, ${b.ref} removes ${arrowText(b)}, which ${a.ref} ${a.kind === "added" ? "adds" : "changes"}`;
  return `in ${label}, ${b.ref} ${b.kind === "added" ? "adds" : "changes"} ${arrowText(b)}, where ${a.ref} removes ${arrowText(a)}`;
}
