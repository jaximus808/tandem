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
  | "large";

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
    // Outside a fence: the lines indented deeper than the header, up to a blank line.
    const head = indentOf(raw);
    i = j;
    while (i < lines.length && lines[i].trim() && indentOf(lines[i]) > head && !HEADER.test(lines[i])) {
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
  | { kind: "error"; why: string };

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

  if (transitions.length === 0) {
    problems.push({ level: "error", code: "empty", line: block.line, message: "no transitions under it (one per line, from -> to : event)" });
  }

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
        line: firstLine.get(s)!,
        message: `${quote(seen)} and ${quote(s)} differ only by case or spacing: one state or two?`,
      });
    }
  }

  const out = new Map<string, StatechartTransition[]>();
  for (const t of transitions) out.set(t.from, [...(out.get(t.from) ?? []), t]);

  // The same transition twice, and one event with two targets nothing tells apart.
  const exact = new Map<string, number>();
  const ambiguousSeen = new Set<string>();
  for (const [i, t] of transitions.entries()) {
    const key = JSON.stringify([t.from, t.event, t.guard ?? "", t.to]);
    const first = exact.get(key);
    if (first !== undefined) {
      problems.push({
        level: "warning",
        code: "duplicate",
        line: t.line,
        message: `${quote(`${t.from} -> ${t.to} : ${t.event}${t.guard ? ` [${t.guard}]` : ""}`, 60)} is also on line ${first}`,
      });
      continue;
    }
    exact.set(key, t.line);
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
        message: `${quote(t.event)} from ${quote(t.from)} goes to ${quote(clash.to)} (line ${clash.line}) and to ${quote(t.to)}, with no guard to choose`,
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
      });
    }
    if (!final.has(s) && exits.length === 0) {
      problems.push({
        level: "warning",
        code: "dead_end",
        line: firstLine.get(s)!,
        message: `${quote(s)} has no way out and is not marked [final]`,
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
          line: firstLine.get(s)!,
          message: `nothing leads to ${quote(s)} from the start state ${quote(start)}`,
        });
      }
    }
  }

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
    problems: problems.map((p, i) => ({ p, i })).sort((a, b) => a.p.line - b.p.line || a.i - b.i).map(({ p }) => p),
  };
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
  const out = [fit(paint("title", `Plan against built: ${clean(diff.name) || "(unnamed)"}`), width)];
  const counts = [`${diff.both.length} kept`, `${diff.onlyPlanned.length} missing`, `${diff.onlyBuilt.length} added`];
  const same = builtAsPlanned(diff);
  out.push(fit(paint("dim", same ? `Built as planned: ${counts[0]}` : counts.join(", ")), width));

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
