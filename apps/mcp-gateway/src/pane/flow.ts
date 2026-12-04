/**
 * FLOW: a plan's order as a picture. The tickets' `After:` lines (order.ts)
 * put them in waves: a wave is every ticket whose predecessors in the plan are
 * all in earlier waves, so the tickets of one wave can run at the same time.
 *
 * Wide, the waves are columns left to right, each ticket a small box (ref,
 * state chip, short title, the holder while it runs), and lines run from a
 * ticket to the ones that wait on it. A line that skips a wave travels in the
 * free rows between boxes, never through one. A predecessor outside the plan
 * (another epic, a loose ticket, a ref that names nothing) is a one-line label
 * in a column of its own on the left. More waves than fit wrap into a band
 * under the first, whose left column names the earlier tickets it waits on;
 * a wave of more than FLOW_WAVE_ROWS tickets folds the rest into one box.
 *
 * Narrow, the waves stack top to bottom, `wave 1`, `wave 2`, with `waits on`
 * under each ticket that waits on something.
 *
 * Blocked is order.ts `orderGate`'s word: a ticket that can never start by
 * waiting (behind a failed, rejected or missing ticket, or in a cycle). It and
 * the line that blocks it are drawn in the failed tone.
 *
 * Pure: no IO. Text arrives cleaned of control characters.
 */

import { orderGate, predecessors, type OrderTask } from "../order.js";
import { STATE_TONE, agentTone, fit, padTo, visibleWidth, type Paint, type Tone } from "./theme.js";

/** One ticket of the plan, as FLOW reads it. `body` holds its `After:` lines. */
export type FlowTask = OrderTask & { ticketId?: string; title?: string; holder?: string; stalled?: boolean };

/** A predecessor outside the plan, and the plan's tickets that wait on it. */
export type FlowOutside = { ref: string; state: string; title?: string; to: { id: string; blocking: boolean }[] };

export type FlowEdge = { from: string; to: string; blocking: boolean };

export type FlowModel = {
  /** Some ticket of the plan names another by ref in an `After:` line. */
  declared: boolean;
  /** Ticket ids per wave, in drawing order. */
  waves: string[][];
  tasks: Map<string, FlowTask>;
  /** Plan ticket to plan ticket, from an earlier wave to a later one. */
  edges: FlowEdge[];
  outside: FlowOutside[];
  /** Blocked tickets, each with the refs that block it. */
  blocked: Map<string, string[]>;
  /**
   * Approved tickets no agent can take yet, because a ticket they wait on is
   * not done: the plan's by id, a predecessor outside the plan as `out:<ref>`.
   * Their chip says `waiting`; every other approved ticket's says `ready`.
   */
  waiting: Set<string>;
  /** Tickets in a cycle: drawn in the last wave, their lines back left out. */
  cycle: Set<string>;
};

const TERMINAL = new Set(["done", "rejected", "failed"]);
const DEAD = new Set(["failed", "rejected", "missing"]);

/** The plan's ticket ref, or its id's first 8 characters. */
const refOf = (t: { id: string; ticketId?: string }) => t.ticketId || t.id.slice(0, 8);

/**
 * The plan's order: its waves, its lines, what waits outside it, what is
 * blocked. `plan` is the epic's tickets in ticket order; `board` every task
 * on the board, to look predecessors up.
 */
export function flowModel(plan: FlowTask[], board: OrderTask[]): FlowModel {
  const tasks = new Map(plan.map((t) => [t.id, t]));
  const all = [...board.filter((b) => !tasks.has(b.id)), ...plan];
  const preds = new Map<string, string[]>();
  const outside = new Map<string, FlowOutside>();
  let declared = false;
  for (const t of plan) {
    const ps = predecessors(t, all);
    if (ps.length) declared = true;
    const mine: string[] = [];
    for (const p of ps) {
      if (p.id === t.id) continue;
      if (p.id && tasks.has(p.id)) {
        if (!mine.includes(p.id)) mine.push(p.id);
        continue;
      }
      const o = outside.get(p.ref) ?? { ref: p.ref, state: p.state, ...(p.title ? { title: p.title } : {}), to: [] };
      outside.set(p.ref, o);
      if (!o.to.some((x) => x.id === t.id)) o.to.push({ id: t.id, blocking: false });
    }
    preds.set(t.id, mine);
  }

  // Blocked: order.ts's own notion, over the tickets still open.
  const gate = orderGate(
    plan.filter((t) => !TERMINAL.has(t.state)),
    all
  );
  const blocked = new Map<string, string[]>();
  const cycle = new Set<string>();
  for (const b of gate.blocked) {
    blocked.set(b.task.id, b.blockedBy.map((p) => p.ref));
    if (b.cycle) cycle.add(b.task.id);
  }
  // Approved and not takeable yet: the plan's own held tickets, and any approved predecessor outside it that is held or blocked itself.
  const waiting = new Set<string>(gate.held.filter((h) => h.task.state === "approved").map((h) => h.task.id));
  const outsideRefs = new Set(outside.keys());
  if (outsideRefs.size) {
    const others = orderGate(
      all.filter((t) => t.state === "approved" && !tasks.has(t.id) && t.ticketId !== undefined && outsideRefs.has(t.ticketId)),
      all
    );
    for (const t of [...others.held.map((h) => h.task), ...others.blocked.map((b) => b.task)]) waiting.add(`out:${t.ticketId}`);
  }

  // Waves: the longest chain of plan predecessors before each ticket. A cycle's
  // tickets never come free: they go in one wave after the rest.
  const level = new Map<string, number>();
  let left = plan.filter((t) => !level.has(t.id));
  for (let guard = 0; left.length && guard <= plan.length; guard++) {
    for (const t of left) {
      const ps = preds.get(t.id) ?? [];
      if (ps.every((p) => level.has(p))) level.set(t.id, ps.length ? 1 + Math.max(...ps.map((p) => level.get(p)!)) : 0);
    }
    left = left.filter((t) => !level.has(t.id));
  }
  const last = Math.max(-1, ...level.values());
  for (const t of left) {
    level.set(t.id, last + 1);
    cycle.add(t.id);
  }
  const waves: string[][] = [];
  for (const t of plan) (waves[level.get(t.id)!] ??= []).push(t.id);

  const isBlocking = (fromId: string | undefined, fromState: string, to: string) => {
    const by = blocked.get(to);
    if (!by) return false;
    return DEAD.has(fromState) || (fromId !== undefined && blocked.has(fromId));
  };
  const edges: FlowEdge[] = [];
  for (const t of plan) {
    for (const p of preds.get(t.id) ?? []) {
      if (level.get(p)! >= level.get(t.id)!) continue;
      edges.push({ from: p, to: t.id, blocking: isBlocking(p, tasks.get(p)!.state, t.id) });
    }
  }
  for (const o of outside.values()) for (const x of o.to) x.blocking = isBlocking(undefined, o.state, x.id) || (blocked.get(x.id)?.includes(o.ref) ?? false);

  // Order inside a wave: by where the tickets they wait on sit (barycentre), down then up then down.
  const index = new Map(plan.map((t, i) => [t.id, i]));
  const pos = () => new Map(waves.flatMap((w) => w.map((id, i) => [id, i] as [string, number])));
  const succ = new Map<string, string[]>();
  for (const e of edges) succ.set(e.from, [...(succ.get(e.from) ?? []), e.to]);
  const sortBy = (w: string[], near: (id: string) => string[], at: Map<string, number>) => {
    const key = (id: string) => {
      const ns = near(id).filter((n) => at.has(n));
      return ns.length ? ns.reduce((s, n) => s + at.get(n)!, 0) / ns.length : Number.POSITIVE_INFINITY;
    };
    const keys = new Map(w.map((id) => [id, key(id)]));
    w.sort((a, b) => {
      const ka = keys.get(a)!;
      const kb = keys.get(b)!;
      if (ka !== kb) return ka === Number.POSITIVE_INFINITY ? 1 : kb === Number.POSITIVE_INFINITY ? -1 : ka - kb;
      return index.get(a)! - index.get(b)!;
    });
  };
  const inPreds = (id: string) => (preds.get(id) ?? []).filter((p) => level.get(p)! < level.get(id)!);
  for (let i = 1; i < waves.length; i++) sortBy(waves[i], inPreds, pos());
  for (let i = waves.length - 2; i >= 1; i--) sortBy(waves[i], (id) => succ.get(id) ?? [], pos());
  for (let i = 1; i < waves.length; i++) sortBy(waves[i], inPreds, pos());

  return { declared, waves, tasks, edges, outside: [...outside.values()], blocked, waiting, cycle };
}

// ── drawing ─────────────────────────────────────────────────────────────────

/** From this width inside the plan FLOW is a diagram; under it, the waves stack. */
export const FLOW_DIAGRAM_MIN = 88;
/** Boxes in one wave column at most; the rest fold into one box. */
export const FLOW_WAVE_ROWS = 6;
const BOX_MIN = 18;
const BOX_MAX = 28;
const GUTTER_MIN = 5;
/** Rows a box takes, and the blank row under it. */
const SLOT = 4;
/** The row of the wave headings. */
const HEADER = 1;

/** One cell of a drawn diagram. */
export type Cell = { ch: string; tone?: Tone };
const U = 1;
const D = 2;
const L = 4;
const R = 8;
/** The direction bits a line cell is drawn from: up, down, left, right. */
export const LINE_DIR = { U, D, L, R } as const;
/** The rounded line character for a cell's direction bits. */
export const LINE_CHAR: Record<number, string> = {
  [L]: "─", [R]: "─", [L | R]: "─", [U]: "│", [D]: "│", [U | D]: "│",
  [R | D]: "╭", [L | D]: "╮", [U | R]: "╰", [U | L]: "╯",
  [U | D | R]: "├", [U | D | L]: "┤", [L | R | D]: "┬", [L | R | U]: "┴", [U | D | L | R]: "┼",
};

type Node = {
  key: string;
  kind: "box" | "ghost" | "more";
  col: number;
  slot: number;
  /** The row lines leave and enter it by. */
  row: number;
  ref: string;
  state: string;
  title: string;
  holder?: string;
  stalled?: boolean;
  blocked: boolean;
  /** Approved, and a ticket it waits on is not done (FlowModel `waiting`). */
  waiting?: boolean;
  /** For a folded box: the refs in it. */
  refs?: string[];
};
type BandEdge = { from: Node; to: Node; blocking: boolean; lane?: number };

type Wire = { id: string; fail: boolean; h: { row: number; x0: number; x1: number; openL?: boolean; openR?: boolean }[]; v?: { x: number; y0: number; y1: number } };

/** The ticket's chip word: blocked wins over its state; an approved ticket is `ready`, or `waiting` on one that is not done (the Board's words, render.ts `standingOf`). */
const chipWord = (n: { state: string; blocked: boolean; waiting?: boolean }) => (n.blocked ? "blocked" : n.state === "approved" ? (n.waiting ? "waiting" : "ready") : n.state);
const chipTone = (n: { state: string; blocked: boolean; waiting?: boolean }): Tone | undefined =>
  n.blocked ? "failed" : n.state === "missing" ? "failed" : n.state === "approved" && n.waiting ? "dim" : STATE_TONE[n.state];

/**
 * FLOW at `width`: its heading, then the diagram (from FLOW_DIAGRAM_MIN) or
 * the stacked waves. With no `After:` line in the plan, one line.
 */
export function flowLines(m: FlowModel, o: { width: number; paint: Paint }): string[] {
  const { paint, width } = o;
  const head = paint("bold", "FLOW");
  const n = m.tasks.size;
  if (!m.declared) {
    return [fit(`${head}  ${paint("dim", `No order declared (no After: lines): ${n === 1 ? "the ticket" : n === 2 ? "both" : `all ${n}`} can run at once.`)}`, width)];
  }
  const most = Math.max(...m.waves.map((w) => w.length));
  const parts = [
    paint("dim", `${m.waves.length} ${m.waves.length === 1 ? "wave" : "waves"}`),
    paint("dim", most > 1 ? `up to ${most} at once` : "one at a time"),
    m.blocked.size ? paint("failed", `${m.blocked.size} blocked`) : "",
    m.outside.length ? paint("dim", `${m.outside.length} outside`) : "",
  ].filter(Boolean);
  // Parts that do not fit are left off the end, whole.
  while (parts.length > 1 && visibleWidth(`FLOW  ${parts.join(" · ")}`) > width) parts.pop();
  const heading = fit(`${head}  ${parts.join(paint("dim", " · "))}`, width);
  if (width >= FLOW_DIAGRAM_MIN) {
    const drawn = diagram(m, width, paint);
    if (drawn) return [heading, ...drawn];
  }
  return [heading, ...stacked(m, width, paint)];
}

/** The waves top to bottom, `waits on` under each ticket that waits. */
function stacked(m: FlowModel, width: number, paint: Paint): string[] {
  const out: string[] = [];
  const refW = Math.max(0, ...[...m.tasks.values()].map((t) => visibleWidth(refOf(t))));
  const chipW = Math.max(0, ...[...m.tasks.values()].map((t) => visibleWidth(chipWord({ state: t.state, blocked: m.blocked.has(t.id), waiting: m.waiting.has(t.id) }))));
  const byTo = new Map<string, { ref: string; state: string; blocking: boolean; outside: boolean }[]>();
  for (const e of m.edges) {
    const f = m.tasks.get(e.from)!;
    byTo.set(e.to, [...(byTo.get(e.to) ?? []), { ref: refOf(f), state: f.state, blocking: e.blocking, outside: false }]);
  }
  for (const x of m.outside) for (const t of x.to) byTo.set(t.id, [...(byTo.get(t.id) ?? []), { ref: x.ref, state: x.state, blocking: t.blocking, outside: true }]);
  const indent = 4 + refW + 2;
  m.waves.forEach((w, i) => {
    out.push(fit(`  ${paint("dim", `wave ${i + 1}`)}${w.length > 1 ? `  ${paint("dim", `${w.length} at once`)}` : ""}`, width));
    for (const id of w) {
      const t = m.tasks.get(id)!;
      const b = m.blocked.has(id);
      const tone = chipTone({ state: t.state, blocked: b, waiting: m.waiting.has(id) });
      const chipText = padTo(chipWord({ state: t.state, blocked: b, waiting: m.waiting.has(id) }), chipW);
      const chip = `${tone ? paint(tone, "●") : paint("dim", "●")} ${tone ? paint(tone, chipText) : chipText}`;
      const holder = t.state === "executing" && t.holder ? `  ${paint(agentTone(t.holder), t.holder)}${t.stalled ? ` ${paint("yellow", "stalled")}` : ""}` : "";
      const base = `    ${paint("bold", padTo(refOf(t), refW))}  ${chip}  `;
      const room = Math.max(4, width - visibleWidth(base) - visibleWidth(holder));
      out.push(fit(`${base}${fit(t.title || "(no title)", room)}${holder}`, width));
      const waits = byTo.get(id) ?? [];
      if (waits.length) {
        const refs = waits.map((x) => {
          const said = x.outside ? `${x.ref} (${x.state === "missing" ? "not on the board" : `${x.state}, outside`})` : DEAD.has(x.state) ? `${x.ref} (${x.state})` : x.ref;
          return x.blocking ? paint("failed", said) : said;
        });
        const line = `${paint("dim", "waits on")} ${refs.join(paint("dim", ", "))}`;
        out.push(fit(`${" ".repeat(indent)}${line}`, width));
      }
      if (m.cycle.has(id)) out.push(fit(`${" ".repeat(indent)}${paint("failed", "waits on itself through a cycle of After: lines")}`, width));
    }
  });
  return out;
}

/**
 * The diagram: bands of as many waves as fit at `width`, the first band's
 * left column the tickets outside the plan, a later band's the tickets it
 * waits on in earlier bands too. Undefined when not even two waves fit.
 */
function diagram(m: FlowModel, width: number, paint: Paint): string[] | undefined {
  const out: string[] = [];
  let at = 0;
  while (at < m.waves.length) {
    const left = m.waves.length - at;
    let n = left;
    let drawn = band(m, at, n, width, paint);
    while (!drawn && n > 1) drawn = band(m, at, --n, width, paint);
    // One wave a band where more are left is a list, not a picture: stack instead.
    if (!drawn || (n === 1 && left > 1)) return undefined;
    if (out.length) out.push("");
    out.push(...drawn);
    at += n;
  }
  return out;
}

/** One band: waves `from` to `from + count`. Undefined when they do not fit `width`. */
function band(m: FlowModel, from: number, count: number, width: number, paint: Paint): string[] | undefined {
  const inBand = new Map<string, number>();
  for (let i = 0; i < count; i++) for (const id of m.waves[from + i]) inBand.set(id, i);
  const earlier = new Set(m.waves.slice(0, from).flat());

  // The nodes: boxes per wave (a tall wave folded), then the left column's labels.
  const nodes: Node[] = [];
  const nodeOf = new Map<string, Node>();
  for (let i = 0; i < count; i++) {
    const ids = m.waves[from + i];
    const shown = ids.length > FLOW_WAVE_ROWS ? ids.slice(0, FLOW_WAVE_ROWS - 1) : ids;
    shown.forEach((id, slot) => {
      const t = m.tasks.get(id)!;
      const n: Node = { key: id, kind: "box", col: i + 1, slot, row: HEADER + slot * SLOT + 1, ref: refOf(t), state: t.state, title: t.title || "(no title)", blocked: m.blocked.has(id), ...(m.waiting.has(id) ? { waiting: true } : {}), ...(t.holder ? { holder: t.holder } : {}), ...(t.stalled ? { stalled: true } : {}) };
      nodes.push(n);
      nodeOf.set(id, n);
    });
    if (shown.length < ids.length) {
      const rest = ids.slice(shown.length);
      const slot = shown.length;
      const more: Node = { key: `more:${i}`, kind: "more", col: i + 1, slot, row: HEADER + slot * SLOT + 1, ref: `+${rest.length} more`, state: "", title: rest.map((id) => refOf(m.tasks.get(id)!)).join(", "), blocked: rest.some((id) => m.blocked.has(id)), refs: rest };
      nodes.push(more);
      for (const id of rest) nodeOf.set(id, more);
    }
  }
  const edges: BandEdge[] = [];
  const ghosts = new Map<string, Node>();
  const ghost = (key: string, ref: string, state: string, title: string, blocked: boolean) => {
    const g = ghosts.get(key) ?? { key, kind: "ghost" as const, col: 0, slot: -1, row: -1, ref, state, title, blocked, ...(m.waiting.has(key) ? { waiting: true } : {}) };
    ghosts.set(key, g);
    return g;
  };
  const addEdge = (f: Node, t: Node, blocking: boolean) => {
    const same = edges.find((e) => e.from === f && e.to === t);
    if (same) same.blocking ||= blocking;
    else if (f !== t) edges.push({ from: f, to: t, blocking });
  };
  let fromEarlier = false;
  for (const e of m.edges) {
    const to = nodeOf.get(e.to);
    if (!to) continue;
    if (inBand.has(e.from)) addEdge(nodeOf.get(e.from)!, to, e.blocking);
    else if (earlier.has(e.from)) {
      const f = m.tasks.get(e.from)!;
      fromEarlier = true;
      addEdge(ghost(e.from, refOf(f), f.state, f.title ?? "", m.blocked.has(e.from)), to, e.blocking);
    }
  }
  let fromOutside = false;
  for (const x of m.outside) {
    for (const t of x.to) {
      const to = nodeOf.get(t.id);
      if (!to) continue;
      fromOutside = true;
      addEdge(ghost(`out:${x.ref}`, x.ref, x.state, x.title ?? "", false), to, t.blocking);
    }
  }
  // Each label in the row of the first box it feeds, or the nearest free one.
  const taken = new Set<number>();
  // Labels that feed the next column choose first: their lines can then run straight.
  const gs = [...ghosts.values()].map((g) => {
    const outs = edges.filter((e) => e.from === g);
    const near = Math.min(...outs.map((e) => e.to.col));
    return { g, near, want: Math.min(...outs.filter((e) => e.to.col === near).map((e) => e.to.slot)) };
  });
  gs.sort((a, b) => a.near - b.near || a.want - b.want || a.g.ref.localeCompare(b.g.ref));
  for (const { g, want } of gs) {
    let s = want;
    for (let d = 0; taken.has(s); d++) s = want + (d % 2 ? -(d + 1) / 2 : d / 2 + 1);
    if (s < 0) for (s = 0; taken.has(s); s++);
    taken.add(s);
    g.slot = s;
    g.row = HEADER + s * SLOT + 1;
    nodes.push(g);
  }
  const ghostCol = ghosts.size > 0;
  const cols = count + 1;

  // Lanes: a line that skips a column runs in a row free in every column it crosses.
  const busy: Set<number>[] = Array.from({ length: cols }, () => new Set<number>());
  for (const n of nodes) if (n.kind !== "ghost") for (let r = n.row - 1; r <= n.row + 1; r++) busy[n.col].add(r);
  const attach: Set<number>[] = Array.from({ length: cols }, () => new Set<number>());
  for (const n of nodes) attach[n.col].add(n.row);
  const maxRow = Math.max(HEADER, ...nodes.map((n) => n.row + 1));
  for (const e of edges.filter((x) => x.to.col - x.from.col >= 2).sort((a, b) => a.from.row - b.from.row || a.to.row - b.to.row)) {
    const mid = Array.from({ length: e.to.col - e.from.col - 1 }, (_, i) => e.from.col + 1 + i);
    const free = (r: number) => mid.every((c) => !busy[c].has(r));
    let best = -1;
    let score = Infinity;
    for (let r = HEADER; r <= maxRow + 2 * SLOT; r++) {
      if (!free(r)) continue;
      const s = (r === e.from.row ? 0 : Math.abs(r - e.from.row)) + (r === e.to.row ? 0 : Math.abs(r - e.to.row)) + (attach[e.from.col].has(r) && r !== e.from.row ? 4 : 0) + (attach[e.to.col].has(r) && r !== e.to.row ? 4 : 0);
      if (s < score) {
        score = s;
        best = r;
      }
    }
    e.lane = best;
    for (const c of mid) busy[c].add(best);
  }

  // Each gutter: its wires, the order of their tracks (fewest crossings), its width.
  type GutterPlan = { width: number; wires: Wire[]; joins: Set<string> };
  const gutters: GutterPlan[] = [];
  for (let g = 0; g < cols - 1; g++) gutters.push(routeGutter(g, edges));

  // Widths: the label column, the gutters, then the boxes share what is left.
  const ghostW = ghostCol ? Math.max(...[...ghosts.values()].map((x) => visibleWidth(ghostLabel(x)))) + 1 : 0;
  const gutterW = gutters.map((x, g) => (g === 0 && !ghostCol ? 0 : x.width));
  const fixed = ghostW + gutterW.reduce((a, b) => a + b, 0);
  const boxW = Math.min(BOX_MAX, Math.floor((width - fixed) / count));
  if (boxW < BOX_MIN) return undefined;
  const colX: number[] = [0];
  const colW: number[] = [ghostW];
  for (let c = 1; c < cols; c++) {
    colX.push(colX[c - 1] + colW[c - 1] + gutterW[c - 1]);
    colW.push(boxW);
  }
  const total = colX[cols - 1] + colW[cols - 1];
  const height = Math.max(maxRow + 1, ...edges.filter((e) => e.lane !== undefined).map((e) => e.lane! + 1));
  const grid: Cell[][] = Array.from({ length: height }, () => Array.from({ length: total }, () => ({ ch: " " })));
  const put = (x: number, y: number, ch: string, tone?: Tone) => {
    if (y >= 0 && y < height && x >= 0 && x < total) grid[y][x] = { ch, ...(tone ? { tone } : {}) };
  };
  const text = (x: number, y: number, s: string, tone?: Tone) => [...s].forEach((ch, i) => put(x + i, y, ch, tone));

  // Lines: every wire's cells, as direction bits per wire, joined where they meet on purpose.
  const bits = new Map<string, Map<string, { b: number; fail: boolean; vertical: boolean }>>();
  const joins = new Set<string>();
  const mark = (x: number, y: number, wire: string, b: number, fail: boolean, vertical: boolean) => {
    const k = `${x},${y}`;
    const cell = bits.get(k) ?? new Map();
    bits.set(k, cell);
    const was = cell.get(wire);
    cell.set(wire, { b: (was?.b ?? 0) | b, fail: fail || !!was?.fail, vertical: vertical || !!was?.vertical });
  };
  const hline = (y: number, x0: number, x1: number, wire: string, fail: boolean, openL = false, openR = false) => {
    if (x1 < x0) return;
    for (let x = x0; x <= x1; x++) mark(x, y, wire, (x > x0 || openL ? L : 0) | (x < x1 || openR ? R : 0), fail, false);
  };
  const vline = (x: number, y0: number, y1: number, wire: string, fail: boolean) => {
    if (y1 <= y0) return;
    for (let y = y0; y <= y1; y++) mark(x, y, wire, (y > y0 ? U : 0) | (y < y1 ? D : 0), fail, true);
  };
  gutters.forEach((gp, g) => {
    if (g === 0 && !ghostCol) return;
    const gx = colX[g] + colW[g];
    for (const w of gp.wires) {
      for (const h of w.h) hline(h.row, gx + h.x0, gx + h.x1, w.id, w.fail, h.openL, h.openR);
      if (w.v) vline(gx + w.v.x, w.v.y0, w.v.y1, w.id, w.fail);
    }
    for (const j of gp.joins) {
      const [x, y] = j.split(",").map(Number);
      joins.add(`${gx + x},${y}`);
    }
  });
  // A lane across a column it skips.
  for (const e of edges) {
    if (e.lane === undefined) continue;
    for (let c = e.from.col + 1; c < e.to.col; c++) hline(e.lane, colX[c], colX[c] + colW[c] - 1, `lane:${e.from.key}>${e.to.key}`, e.blocking, true, true);
  }
  for (const [k, cell] of bits) {
    const [x, y] = k.split(",").map(Number);
    const ws = [...cell.values()];
    let b = 0;
    let fail = false;
    if (ws.length > 1 && !joins.has(k)) {
      // Two lines that only cross: the vertical one runs on, the other passes under it.
      const v = ws.find((w) => w.vertical && (w.b & (U | D)) === (U | D));
      if (v) {
        b = U | D;
        fail = v.fail;
      }
    }
    if (!b) for (const w of ws) {
      b |= w.b;
      fail ||= w.fail;
    }
    put(x, y, LINE_CHAR[b] ?? " ", fail ? "failed" : "frame");
  }

  // Headings over the columns.
  if (ghostCol) text(0, 0, fit(fromOutside && fromEarlier ? "waits on" : fromEarlier ? "earlier" : "outside", ghostW), "dim");
  for (let c = 1; c < cols; c++) text(colX[c], 0, `wave ${from + c}`, "dim");

  // The boxes and labels, over the lines.
  const outIn = new Set(edges.map((e) => e.from.key));
  const inIn = new Set(edges.map((e) => e.to.key));
  for (const n of nodes) {
    if (n.kind === "ghost") {
      const label = ghostLabel(n);
      const x = ghostW - 1 - visibleWidth(label);
      text(x, n.row, n.ref, "bold");
      const tone = chipTone(n);
      text(x + visibleWidth(n.ref) + 1, n.row, "●", tone ?? "dim");
      text(x + visibleWidth(n.ref) + 3, n.row, chipWord(n), tone ?? "dim");
      put(ghostW - 1, n.row, "─", n.blocked || edges.some((e) => e.from === n && e.blocking) ? "failed" : "frame");
      continue;
    }
    const x = colX[n.col];
    const w = colW[n.col];
    const y = n.row - 1;
    const border: Tone = n.blocked ? "failed" : n.state === "executing" ? "executing" : "frame";
    for (const [row, l, r] of [[y, "╭", "╮"], [y + 2, "╰", "╯"]] as const) {
      put(x, row, l, border);
      for (let i = 1; i < w - 1; i++) put(x + i, row, "─", border);
      put(x + w - 1, row, r, border);
    }
    const tone = chipTone(n);
    // Top: the ref set into the border. Middle: the title, the line in on the
    // left edge and the line out on the right. Bottom: the state, or who holds it.
    let cx = x + 1;
    const say = (s: string, t?: Tone) => {
      text(cx, y + 2, s, t);
      cx += visibleWidth(s);
    };
    put(x + 1, y, " ");
    text(x + 2, y, fit(n.ref, w - 4), n.kind === "more" ? "dim" : "bold");
    put(x + 2 + visibleWidth(fit(n.ref, w - 4)), y, " ");
    put(x, y + 1, inIn.has(n.key) ? "┤" : "│", border);
    put(x + w - 1, y + 1, outIn.has(n.key) ? "├" : "│", border);
    const done = n.state === "done" || n.state === "rejected";
    text(x + 2, y + 1, fit(n.title, w - 4), n.kind === "more" || done ? "dim" : undefined);
    if (n.kind !== "more") {
      const holder = n.state === "executing" && n.holder && !n.blocked ? n.holder : undefined;
      say(" ");
      say("●", tone ?? "dim");
      say(" ");
      const room = w - 6 - (n.stalled ? 8 : 0);
      if (holder) say(fit(holder, room), agentTone(holder));
      else say(fit(chipWord(n), room), tone ?? "dim");
      if (holder && n.stalled) say(" stalled", "yellow");
      say(" ");
    }
  }

  const lines = grid.map((row) => paintRow(row, paint).trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

/** A label in the left column: the ref, a dot and the state. */
const ghostLabel = (n: Node) => `${n.ref} ● ${chipWord(n)}`;

/** A row of cells as text, each run of one tone painted once. */
export function paintRow(row: Cell[], paint: Paint): string {
  let out = "";
  let run = "";
  let tone: Tone | undefined;
  const flush = () => {
    if (run) out += tone ? paint(tone, run) : run;
    run = "";
  };
  for (const c of row) {
    if (c.tone !== tone) {
      flush();
      tone = c.tone;
    }
    run += c.ch;
  }
  flush();
  return out;
}

/**
 * One gutter, between column `g` and column `g + 1`: the wires that cross it,
 * each that turns given a track (a column of the gutter), the tracks ordered to
 * cross as little as they can, and the gutter as wide as its tracks need.
 * Coordinates are the gutter's own: x from 0, rows as the band's.
 */
function routeGutter(g: number, edges: BandEdge[]): { width: number; wires: Wire[]; joins: Set<string> } {
  const right = g + 1;
  type Track = { id: string; fail: boolean; y0: number; y1: number; build: (x: number, G: number) => Wire; joinsAt: (x: number) => [number, number][] };
  const tracks: Track[] = [];
  const fixed: Wire[] = [];
  /** Per source in column g: where its trunk must reach (a track's id, or the far edge). */
  const trunk = new Map<string, { row: number; fail: boolean; to: (string | "edge")[] }>();
  const reach = (n: Node, fail: boolean, to: string | "edge") => {
    const t = trunk.get(n.key) ?? { row: n.row, fail: false, to: [] };
    t.fail ||= fail;
    t.to.push(to);
    trunk.set(n.key, t);
  };

  // Lines into each box of the right column.
  const into = new Map<Node, BandEdge[]>();
  for (const e of edges) if (e.to.col === right) into.set(e.to, [...(into.get(e.to) ?? []), e]);
  // Boxes fed by exactly the same sources share one vertical: every source on
  // it feeds every box on it, so the shared line says nothing false.
  const groups = new Map<string, { targets: Node[]; es: BandEdge[] }>();
  for (const [t, es] of into) {
    const key = es.some((e) => e.from.col !== g) ? `box:${t.key}` : `from:${es.map((e) => e.from.key).sort().join(",")}`;
    const grp = groups.get(key) ?? { targets: [], es: [] };
    grp.targets.push(t);
    grp.es.push(...es);
    groups.set(key, grp);
  }
  for (const [key, { targets, es }] of groups) {
    const rows = [...new Set(es.map((e) => (e.from.col === g ? e.from.row : e.lane!)))];
    const fail = es.some((e) => e.blocking);
    if (targets.length === 1 && rows.every((r) => r === targets[0].row)) {
      // Straight in: the source's trunk (or the lane) runs to the far edge.
      for (const e of es) {
        if (e.from.col === g) reach(e.from, e.blocking, "edge");
        else fixed.push({ id: `lane:${e.from.key}>${e.to.key}`, fail: e.blocking, h: [{ row: e.lane!, x0: 0, x1: 0, openL: true, openR: true }] });
      }
      continue;
    }
    const id = `net:${key}`;
    const lanes = es.filter((e) => e.from.col !== g);
    for (const e of es) if (e.from.col === g) reach(e.from, e.blocking, id);
    const all = [...rows, ...targets.map((t) => t.row)];
    const y0 = Math.min(...all);
    const y1 = Math.max(...all);
    tracks.push({
      id,
      fail,
      y0,
      y1,
      build: (x, G) => ({ id, fail, v: { x, y0, y1 }, h: [...targets.map((t) => ({ row: t.row, x0: x, x1: G - 1, openR: true })), ...lanes.map((e) => ({ row: e.lane!, x0: 0, x1: x, openL: true }))] }),
      // Where another wire meets this one on purpose: each line in. Not its own corners into the boxes.
      joinsAt: (x) => rows.map((r) => [x, r] as [number, number]),
    });
  }
  // Lines that start in column g and skip the right column.
  for (const e of edges) {
    if (e.from.col !== g || e.to.col <= right) continue;
    const lane = e.lane!;
    if (lane === e.from.row) {
      reach(e.from, e.blocking, "edge");
      continue;
    }
    const id = `skip:${e.from.key}>${e.to.key}`;
    reach(e.from, e.blocking, id);
    tracks.push({
      id,
      fail: e.blocking,
      y0: Math.min(e.from.row, lane),
      y1: Math.max(e.from.row, lane),
      build: (x, G) => ({ id, fail: e.blocking, v: { x, y0: Math.min(e.from.row, lane), y1: Math.max(e.from.row, lane) }, h: [{ row: lane, x0: x, x1: G - 1, openR: true }] }),
      joinsAt: (x) => [[x, e.from.row]],
    });
  }
  // Lines that cross the whole gutter.
  for (const e of edges) {
    if (e.from.col < g && e.to.col > right) fixed.push({ id: `lane:${e.from.key}>${e.to.key}`, fail: e.blocking, h: [{ row: e.lane!, x0: 0, x1: 0, openL: true, openR: true }] });
  }

  const n = tracks.length;
  const G = Math.max(GUTTER_MIN, n + 3);
  const start = Math.max(1, Math.floor((G - n) / 2));
  const fullFixed = (G0: number) => fixed.map((w) => ({ ...w, h: w.h.map((h) => ({ ...h, x0: 0, x1: G0 - 1 })) }));
  const layout = (order: number[]) => {
    const xs = new Map(order.map((ti, i) => [tracks[ti].id, start + i]));
    const wires: Wire[] = order.map((ti) => tracks[ti].build(xs.get(tracks[ti].id)!, G));
    for (const [key, t] of trunk) {
      const far = Math.max(...t.to.map((to) => (to === "edge" ? G - 1 : xs.get(to)!)));
      wires.push({ id: `trunk:${key}`, fail: t.fail, h: [{ row: t.row, x0: 0, x1: far, openL: true, openR: far === G - 1 }] });
    }
    wires.push(...fullFixed(G));
    const joins = new Set<string>();
    for (const ti of order) for (const [x, y] of tracks[ti].joinsAt(xs.get(tracks[ti].id)!)) joins.add(`${x},${y}`);
    return { wires, joins };
  };
  const cost = (wires: Wire[], joins: Set<string>) => {
    let c = 0;
    for (const a of wires) {
      for (const h of a.h) {
        for (const b of wires) {
          if (b === a) continue;
          if (b.v && b.v.x >= h.x0 && b.v.x <= h.x1 && h.row >= b.v.y0 && h.row <= b.v.y1 && !joins.has(`${b.v.x},${h.row}`)) {
            c += h.row === b.v.y0 || h.row === b.v.y1 || b.v.x === h.x0 || b.v.x === h.x1 ? 6 : 1;
          }
          for (const h2 of b.h) if (h2.row === h.row && h2.x0 <= h.x1 && h.x0 <= h2.x1 && !joins.has(`${Math.max(h.x0, h2.x0)},${h.row}`)) c += 50;
        }
      }
    }
    return c;
  };
  let best = { order: tracks.map((_, i) => i), c: Infinity };
  const orders = n <= 6 ? permutations(n) : [tracks.map((_, i) => i).sort((a, b) => tracks[a].y0 - tracks[b].y0)];
  for (const order of orders) {
    const { wires, joins } = layout(order);
    const c = cost(wires, joins);
    if (c < best.c) best = { order, c };
  }
  const { wires, joins } = layout(best.order);
  return { width: G, wires, joins };
}

function permutations(n: number): number[][] {
  if (n === 0) return [[]];
  const out: number[][] = [];
  for (const p of permutations(n - 1)) for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
  return out;
}
