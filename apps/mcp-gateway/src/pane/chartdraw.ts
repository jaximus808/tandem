/**
 * CHARTDRAW: one state machine drawn as boxes and arrows, for the pane.
 *
 *          ╭─╮ share [no recipient]
 *        ╭─┴─▼──╮                              ╭─────────╮
 *   ●─┬─▶│ idle ├── share [has a recipient] ─┬─▶│ sending ├─┬─ delivered ──▶ …
 *     │  ╰──────╯                            │  ╰─────────╯ │
 *     │                                      ╰──── ◀ retry ─…
 *     ╰──────────────────────────────────────────── ◀ give up ─…
 *
 * Bands, ghosts: a machine wider than the width wraps its columns into bands,
 * one under the other. A line with an end in another band is drawn once, in
 * the band of its other end, to or from a ghost: the far state's name in a
 * column on the left, without a box.
 *
 * Each state is a box with its name; the start state has a `●─▶` lead-in,
 * a final state a double border. States sit in columns, left to right, by the
 * longest path that leads to them from the start (edges back to an earlier
 * column are left out of that count), ordered inside a column to cross as
 * little as a few barycentre sweeps allow, and set level with what leads to
 * them where there is room.
 *
 * A transition to a later column is a line out of the right side of its
 * source and into the left side of its target, with its event and guard set
 * into the line between the two columns; every such line between two columns
 * has a row of its own there, so no label sits on another's line. A line that
 * skips columns runs through a free row of each column it crosses. A
 * transition back to an earlier column (or to its own column) leaves its
 * source to the right, runs down to a channel row under the boxes, left along
 * it with `◀` and its label, and up into its target from the left. A
 * transition from a state to itself is a hook over the box, its label beside
 * the hook. Transitions between the same two states, in the same direction,
 * share one line, their labels joined with ` · ` or stacked.
 *
 * Markers (a short string per state or transition) sit in the box's top
 * border by its right corner, `(1)`, and right after a transition's label.
 * Styles: `planned` is drawn dashed (`┄` `┆`), `removed` is dim and its name
 * or label starts with `×`. Both read without colour.
 *
 * Every layout is drawn into a grid and checked cell by cell: a label, box or
 * line that would land on another is refused, and the next layout is tried
 * (narrower labels, then more bands). When none fits, or the machine is over
 * CHART_DRAW_LIMITS, the indented list (statechart.ts `renderStatechart`)
 * comes back instead with a one-line reason.
 *
 * Pure: a machine, options and a width in; lines out.
 */

import { renderStatechart, type Statechart } from "../statechart.js";
import { LINE_CHAR, LINE_DIR, paintRow, type Cell } from "./flow.js";
import { fit, painter, visibleWidth, type Color, type Tone } from "./theme.js";

const { U, D, L, R } = LINE_DIR;

// ── the contract ────────────────────────────────────────────────────────────

/**
 * How a state or transition is drawn: `built` (the default), `planned` dashed,
 * `building` (an agent is working the ticket that adds it) in the heavy dash
 * between the two, `removed` dim with a `×`.
 */
export type ChartStyle = "built" | "building" | "planned" | "removed";

/** What the caller adds to one state or transition. */
export type ChartMark = {
  /** Up to 3 characters, such as `1` or `2·3`. Drawn as `(1)`. */
  marker?: string;
  /** The box border (or line and arrowhead) and the marker take this tone. */
  tone?: Tone;
  style?: ChartStyle;
};

export type ChartDrawOptions = {
  /** Visible columns every line fits in. */
  width: number;
  /** Rows the caller can show. A taller diagram is still returned whole, with `tall` set. */
  maxHeight?: number;
  /** Colour depth, as theme.ts `painter` takes it. Absent or false: no escape codes. */
  color?: Color;
  /** Marks by state name. */
  states?: Record<string, ChartMark>;
  /** Marks by transition, in the order of `chart.transitions`. */
  transitions?: (ChartMark | undefined)[];
};

/** One transition as drawn: its full label, and whether the drawing had to cut it. */
export type ChartLabel = {
  /** Its index in `chart.transitions`. */
  index: number;
  from: string;
  to: string;
  event: string;
  guard?: string;
  /** `event [guard]`, never cut. */
  text: string;
  /** The drawn label ends in an ellipsis. */
  cut: boolean;
  marker?: string;
  style: ChartStyle;
};

export type ChartDrawing = {
  lines: string[];
  form: "diagram" | "list";
  /** Why the list form came back, in one line (also the first of `lines`). */
  reason?: string;
  /** Rows in `lines`. */
  height: number;
  /** Taller than `maxHeight`: the caller scrolls. */
  tall: boolean;
  /** Bands the layers were wrapped into (0 for the list form). */
  bands: number;
  /** Every transition, in chart order. */
  cut: ChartLabel[];
};

/**
 * Above `states` states or `transitions` transitions, or under `width`
 * columns, the list form comes back without trying a diagram. Picked by
 * rendering: past these the diagram needs more bands than reads as one
 * picture, even at 160 columns.
 */
export const CHART_DRAW_LIMITS = { states: 16, transitions: 32, width: 44, bands: 3 } as const;

/** Widest label line tried first; narrower ones wrap onto more rows. */
const CAPS = [28, 22, 16, 12] as const;
/** Lines one transition's label may take before it is cut. */
const LABEL_LINES = 4;
const NAME_MAX = 22;
const MARKER_MAX = 3;
/** Channel rows are numbered from here until the body's height is known. */
const CH_BASE = 100_000;

/** Strings in code-unit order: the same on every machine, whatever its locale. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const clean = (s: string | undefined) =>
  (s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// ── labels ──────────────────────────────────────────────────────────────────

type Span = { text: string; tone?: Tone };
type Block = { lines: Span[][]; width: number; cut: Set<number> };

const spansWidth = (l: Span[]) => l.reduce((s, x) => s + visibleWidth(x.text), 0);

type T = { from: string; to: string; event: string; guard: string };

function markerText(mark: ChartMark | undefined): string | undefined {
  const m = clean(mark?.marker);
  return m ? `(${fit(m, MARKER_MAX)})` : undefined;
}

/** A transition's label as words, each in its tone. */
function tokens(t: T, mark: ChartMark | undefined): Span[] {
  const removed = mark?.style === "removed";
  const out: Span[] = [];
  if (removed) out.push({ text: "×", tone: "dim" });
  for (const w of (t.event || "(no event)").split(" ").filter(Boolean)) out.push(removed ? { text: w, tone: "dim" } : { text: w });
  if (t.guard) for (const w of `[${t.guard}]`.split(" ").filter(Boolean)) out.push({ text: w, tone: removed ? "dim" : "mid" });
  const mk = markerText(mark);
  if (mk) out.push({ text: mk, tone: mark?.tone ?? "accent" });
  return out;
}

/** Words on lines of at most `cap` columns, at most `maxLines` of them. */
function wrapSpans(words: Span[], cap: number, maxLines: number): { lines: Span[][]; cut: boolean } {
  const lines: Span[][] = [];
  let cur: Span[] = [];
  let w = 0;
  let cut = false;
  for (const word of words) {
    let t: Span = { ...word };
    let tw = visibleWidth(t.text);
    if (tw > cap) {
      t = { ...word, text: fit(word.text, cap) };
      tw = cap;
      cut = true;
    }
    if (w && w + 1 + tw <= cap) {
      cur.push({ text: " " }, t);
      w += 1 + tw;
    } else if (!w) {
      cur.push(t);
      w = tw;
    } else {
      lines.push(cur);
      cur = [t];
      w = tw;
    }
  }
  if (cur.length) lines.push(cur);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    const last = lines[maxLines - 1];
    while (last.length && spansWidth(last) + 1 > cap) {
      const s = last[last.length - 1];
      const chars = [...s.text];
      chars.pop();
      if (chars.length) s.text = chars.join("");
      else last.pop();
    }
    while (last.length && last[last.length - 1].text === " ") last.pop();
    last.push({ text: "…", ...(last.length && last[last.length - 1].tone ? { tone: last[last.length - 1].tone } : {}) });
    cut = true;
  }
  return { lines, cut };
}

/** The label of one line: its transitions joined with ` · ` when that fits `cap`, else each on its own lines. */
function groupBlock(idx: number[], m: Model, cap: number): Block {
  const cut = new Set<number>();
  const toks = idx.map((i) => tokens(m.trans[i], m.tmark[i]));
  if (idx.length > 1) {
    const joined: Span[] = [];
    toks.forEach((t, k) => {
      if (k) joined.push({ text: "·", tone: "dim" });
      joined.push(...t);
    });
    const jw = joined.reduce((s, x) => s + visibleWidth(x.text), 0) + joined.length - 1;
    if (jw <= cap) {
      const w = wrapSpans(joined, cap, 1);
      return { lines: w.lines, width: Math.max(...w.lines.map(spansWidth)), cut };
    }
  }
  const lines: Span[][] = [];
  toks.forEach((t, k) => {
    const w = wrapSpans(k < toks.length - 1 ? [...t, { text: "·", tone: "dim" }] : t, cap, LABEL_LINES);
    lines.push(...w.lines);
    if (w.cut) cut.add(idx[k]);
  });
  return { lines, width: Math.max(0, ...lines.map(spansWidth)), cut };
}

// ── the model: states, lines, layers ────────────────────────────────────────

type Group = { id: number; from: number; to: number; idx: number[]; self: boolean; back: boolean };
type Model = {
  names: string[];
  final: boolean[];
  start: number;
  trans: T[];
  groups: Group[];
  layer: number[];
  layers: number[][];
  pos: number[];
  smark: (ChartMark | undefined)[];
  tmark: (ChartMark | undefined)[];
  gstyle: ChartStyle[];
  gtone: (Tone | undefined)[];
};

function buildModel(chart: Statechart, o: ChartDrawOptions): Model {
  const trans: T[] = chart.transitions.map((t) => ({ from: clean(t.from), to: clean(t.to), event: clean(t.event), guard: clean(t.guard) }));
  const names: string[] = [];
  const index = new Map<string, number>();
  const add = (s: string) => {
    if (!index.has(s)) {
      index.set(s, names.length);
      names.push(s);
    }
  };
  for (const s of chart.states) add(clean(s));
  for (const t of trans) {
    add(t.from);
    add(t.to);
  }
  const finals = new Set(chart.final.map(clean));
  const final = names.map((s) => finals.has(s));
  const st = clean(chart.start);
  const start = index.get(st) ?? 0;

  const byState = new Map<string, ChartMark>();
  for (const [k, v] of Object.entries(o.states ?? {})) byState.set(clean(k), v);
  const smark = names.map((s) => byState.get(s));
  const tmark = trans.map((_, i) => o.transitions?.[i]);

  // Lines: one per ordered pair of states, in order of first appearance.
  const groups: Group[] = [];
  const gi = new Map<string, Group>();
  trans.forEach((t, i) => {
    const from = index.get(t.from)!;
    const to = index.get(t.to)!;
    const key = `${from}>${to}`;
    let g = gi.get(key);
    if (!g) {
      g = { id: groups.length, from, to, idx: [], self: from === to, back: false };
      gi.set(key, g);
      groups.push(g);
    }
    g.idx.push(i);
  });
  const out: Group[][] = names.map(() => []);
  for (const g of groups) out[g.from].push(g);

  // Back edges: into the start state, or to a state still on the depth-first path.
  const seen = names.map(() => 0);
  const dfs = (v: number) => {
    seen[v] = 1;
    for (const g of out[v]) {
      if (g.self) continue;
      if (g.to === start || seen[g.to] === 1) g.back = true;
      else if (seen[g.to] === 0) dfs(g.to);
    }
    seen[v] = 2;
  };
  if (names.length) dfs(start);
  for (let v = 0; v < names.length; v++) if (seen[v] === 0) dfs(v);

  // Layers: the longest path over the forward lines.
  const indeg = names.map(() => 0);
  for (const g of groups) if (!g.self && !g.back) indeg[g.to]++;
  const layer = names.map(() => 0);
  const ready = names.map((_, i) => i).filter((i) => indeg[i] === 0);
  while (ready.length) {
    ready.sort((a, b) => a - b);
    const v = ready.shift()!;
    for (const g of out[v]) {
      if (g.self || g.back) continue;
      layer[g.to] = Math.max(layer[g.to], layer[v] + 1);
      if (--indeg[g.to] === 0) ready.push(g.to);
    }
  }
  const nLayers = Math.max(0, ...layer) + 1;
  // First order: the start, then the order the machine reads in (breadth first), then the rest.
  const bfs: number[] = [];
  const queued = new Set<number>([start]);
  const q = [start];
  while (q.length) {
    const v = q.shift()!;
    bfs.push(v);
    for (const g of out[v]) if (!queued.has(g.to)) {
      queued.add(g.to);
      q.push(g.to);
    }
  }
  for (let v = 0; v < names.length; v++) if (!queued.has(v)) bfs.push(v);
  const layers: number[][] = Array.from({ length: nLayers }, () => []);
  for (const v of bfs) layers[layer[v]].push(v);

  // Order inside a layer: barycentre of the forward neighbours, down, up, down.
  const pos = names.map(() => 0);
  const setPos = () => layers.forEach((l) => l.forEach((v, i) => (pos[v] = i)));
  setPos();
  const fwd = groups.filter((g) => !g.self && !g.back);
  const sweep = (l: number, near: (v: number) => number[]) => {
    const key = new Map(layers[l].map((v) => {
      const ns = near(v);
      return [v, ns.length ? ns.reduce((s, n) => s + pos[n], 0) / ns.length : Number.POSITIVE_INFINITY] as [number, number];
    }));
    const was = new Map(layers[l].map((v, i) => [v, i]));
    layers[l].sort((a, b) => {
      if (l === 0 && (a === start || b === start)) return a === start ? -1 : 1;
      const ka = key.get(a)!;
      const kb = key.get(b)!;
      if (ka !== kb) return ka === Number.POSITIVE_INFINITY ? 1 : kb === Number.POSITIVE_INFINITY ? -1 : ka - kb;
      return was.get(a)! - was.get(b)!;
    });
    layers[l].forEach((v, i) => (pos[v] = i));
  };
  const preds = (v: number) => fwd.filter((g) => g.to === v).map((g) => g.from);
  const succs = (v: number) => fwd.filter((g) => g.from === v).map((g) => g.to);
  for (let pass = 0; pass < 2; pass++) {
    for (let l = 1; l < nLayers; l++) sweep(l, preds);
    for (let l = nLayers - 2; l >= 0; l--) sweep(l, succs);
  }
  for (let l = 1; l < nLayers; l++) sweep(l, preds);

  const gstyle = groups.map((g): ChartStyle => {
    const ss = g.idx.map((i) => tmark[i]?.style ?? "built");
    return ss.every((s) => s === ss[0]) ? ss[0] : "built";
  });
  const gtone = groups.map((g) => {
    const ts = g.idx.map((i) => tmark[i]?.tone);
    return ts.every((t) => t === ts[0]) ? ts[0] : undefined;
  });
  return { names, final, start, trans, groups, layer, layers, pos, smark, tmark, gstyle, gtone };
}

// ── one gutter: the lines between two columns ───────────────────────────────

/** A line across the gutter, from a row on its left edge to a row on its right edge. */
type GWire = { id: string; lg: string; lrow: number; rg: string; rrow: number; block?: Block; fixed?: number; dot?: boolean; edges: number[] };
/** A back line leaving by the left edge's row `at` down to channel row `chan` (exit), or coming up from it (entry). */
type GChan = { id: string; g: string; at: number; chan: number; edges: number[] };
type GutterIn = {
  kind: "first" | "inner" | "last";
  wires: GWire[];
  exits: GChan[];
  entries: GChan[];
  passing: { id: string; chan: number; edges: number[] }[];
  boxes: Set<string>;
  /** Rows no line may run along: a self-loop's label reaching over from the left. */
  blocked: [number, number][];
};

/** A straight piece of line. Horizontal: row `at`, x from `a` to `b`. Vertical: column `at`, rows `a` to `b`. */
type Seg = { net: string; h: boolean; at: number; a: number; b: number; openA?: boolean; openB?: boolean; edges: number[]; costOnly?: boolean };
type Text = { x: number; y: number; spans: Span[]; nets?: string[] };
type GutterOut = {
  width: number;
  segs: Seg[];
  joins: string[];
  texts: Text[];
  arrows: { x: number; y: number; edges: number[] }[];
  /** Per channel id: the column its vertical runs in. */
  chanX: Map<string, number>;
  rows: number[];
};

function permutations(n: number): number[][] {
  if (n === 0) return [[]];
  const out: number[][] = [];
  for (const p of permutations(n - 1)) for (let i = 0; i <= p.length; i++) out.push([...p.slice(0, i), n - 1, ...p.slice(i)]);
  return out;
}

/** Crossings and refusals between pieces of different nets. */
function segCost(segs: Seg[], joins: Set<string>): { conflicts: number; crossings: number } {
  let conflicts = 0;
  let crossings = 0;
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const p = segs[i];
      const q = segs[j];
      if (p.net === q.net) continue;
      if (p.h === q.h) {
        if (p.at !== q.at) continue;
        const lo = Math.max(p.a, q.a);
        const hi = Math.min(p.b, q.b);
        if (lo > hi) continue;
        if (lo === hi && joins.has(p.h ? `${lo},${p.at}` : `${p.at},${lo}`)) continue;
        conflicts++;
        continue;
      }
      const h = p.h ? p : q;
      const v = p.h ? q : p;
      if (v.at < h.a || v.at > h.b || h.at < v.a || h.at > v.b) continue;
      if (joins.has(`${v.at},${h.at}`)) continue;
      const hIn = (v.at > h.a || !!h.openA) && (v.at < h.b || !!h.openB);
      const vIn = h.at > v.a && h.at < v.b;
      if (hIn && vIn) crossings++;
      else conflicts++;
    }
  }
  return { conflicts, crossings };
}

function routeGutter(gi: GutterIn): GutterOut | undefined {
  const { wires, exits, entries, passing } = gi;
  if (!wires.length && !exits.length && !entries.length) {
    const width = gi.kind === "inner" ? 3 : 0;
    const segs: Seg[] = passing.map((p) => ({ net: `C:${p.id}`, h: true, at: p.chan, a: 0, b: width - 1, openA: true, openB: true, edges: p.edges, costOnly: true }));
    return { width, segs, joins: [], texts: [], arrows: [], chanX: new Map(), rows: [] };
  }
  const attachL = new Map<string, number>();
  const attachR = new Map<string, number>();
  for (const w of wires) {
    attachL.set(w.lg, w.lrow);
    attachR.set(w.rg, w.rrow);
  }
  for (const x of exits) attachL.set(x.g, x.at);
  for (const x of entries) attachR.set(x.g, x.at);
  const lines = (w: GWire) => w.block?.lines.length ?? 1;

  const assign = (order: GWire[]): Map<GWire, number> | undefined => {
    const rows = new Map<GWire, number>();
    const taken: [number, number][] = [];
    const free = (lo: number, hi: number) => [...taken, ...gi.blocked].every(([a, b]) => hi < a || lo > b);
    const forbidden = (w: GWire, r: number) => {
      for (const [g, row] of attachL) if (row === r && g !== w.lg) return true;
      for (const [g, row] of attachR) if (row === r && g !== w.rg) return true;
      return false;
    };
    const top = Math.max(0, ...[...attachL.values(), ...attachR.values()].filter((r) => r < CH_BASE)) + wires.reduce((s, w) => s + lines(w), 0) + 2;
    for (const w of [...order.filter((x) => x.fixed !== undefined), ...order.filter((x) => x.fixed === undefined)]) {
      const k = lines(w);
      let best = -1;
      let score = Infinity;
      if (w.fixed !== undefined) best = w.fixed;
      else {
        for (let r = 0; r <= top; r++) {
          if (forbidden(w, r) || !free(r, r + k - 1)) continue;
          const s = Math.abs(r - w.lrow) + Math.abs(r - w.rrow) + (r !== w.lrow && r !== w.rrow ? 0.5 : 0);
          if (s < score) {
            score = s;
            best = r;
          }
        }
      }
      if (best < 0 || !free(best, best + k - 1)) return undefined;
      rows.set(w, best);
      taken.push([best, best + k - 1]);
    }
    return rows;
  };

  const byL = [...wires].sort((a, b) => a.lrow - b.lrow || a.rrow - b.rrow || cmp(a.id, b.id));
  const byR = [...wires].sort((a, b) => a.rrow - b.rrow || a.lrow - b.lrow || cmp(a.id, b.id));
  const byLen = [...wires].sort((a, b) => Math.abs(a.lrow - a.rrow) - Math.abs(b.lrow - b.rrow) || a.lrow - b.lrow || cmp(a.id, b.id));

  const labelW = Math.max(0, ...wires.map((w) => w.block?.width ?? 0));
  const labelled = wires.some((w) => w.block);

  type Plan = { out: GutterOut; score: number[] };
  let best: Plan | undefined;
  const tall = (w: GWire) => lines(w);
  const shortFirst = [...byL].sort((a, b) => tall(a) - tall(b));
  const tallFirst = [...byL].sort((a, b) => tall(b) - tall(a));
  for (const order of [byL, byR, byLen, shortFirst, tallFirst]) {
    const rows = assign(order);
    if (!rows) continue;
    type Side = { row: number; lo: number; hi: number; n: number; edges: number[] };
    const side = (attach: Map<string, number>, pick: (w: GWire) => string, chans: GChan[]) => {
      const m = new Map<string, Side>();
      for (const [g, row] of attach) m.set(g, { row, lo: row, hi: row, n: 0, edges: [] });
      for (const w of wires) {
        const s = m.get(pick(w))!;
        const r = rows.get(w)!;
        s.n++;
        if (r !== s.row) s.n += 1;
        s.lo = Math.min(s.lo, r);
        s.hi = Math.max(s.hi, r);
        s.edges.push(...w.edges);
      }
      for (const x of chans) {
        const s = m.get(x.g)!;
        s.n += 2;
        s.lo = Math.min(s.lo, x.chan);
        s.hi = Math.max(s.hi, x.chan);
        s.edges.push(...x.edges);
      }
      return m;
    };
    const left = side(attachL, (w) => w.lg, exits);
    const right = side(attachR, (w) => w.rg, entries);
    const lTracks = [...left].filter(([, s]) => s.n >= 2).map(([g]) => g);
    const rTracks = [...right].filter(([, s]) => s.n >= 2).map(([g]) => g);
    // Tracks two columns apart, so a line crossing one never sits against the next.
    const nL = lTracks.length ? 2 * lTracks.length - 1 : 0;
    const nR = rTracks.length ? 2 * rTracks.length - 1 : 0;
    let LR = labelled ? labelW + 4 : 1;
    let width: number;
    if (gi.kind === "last") width = nL + 1;
    else {
      // A free cell between the last right track and the arrowhead.
      width = nL + LR + nR + 2 + (nR ? 1 : 0);
      const min = gi.kind === "inner" ? 5 : 3;
      if (width < min) {
        LR += min - width;
        width = min;
      }
    }

    const build = (lo: string[], ro: string[]) => {
      const xl = new Map(lo.map((g, i) => [g, 1 + 2 * i]));
      const xr = new Map(ro.map((g, i) => [g, nL + LR + 1 + 2 * i]));
      const segs: Seg[] = [];
      const joins = new Set<string>();
      for (const [g, s] of left) {
        const t = xl.get(g);
        if (t === undefined) continue;
        segs.push({ net: `L:${g}`, h: true, at: s.row, a: 0, b: t, openA: true, edges: s.edges });
        segs.push({ net: `L:${g}`, h: false, at: t, a: s.lo, b: s.hi, edges: s.edges });
      }
      for (const w of wires) {
        const r = rows.get(w)!;
        const t = xl.get(w.lg);
        const u = xr.get(w.rg);
        const a = t !== undefined && r !== w.lrow ? t : 0;
        const b = u !== undefined ? u : width - 1;
        segs.push({ net: `L:${w.lg}`, h: true, at: r, a, b, openA: a === 0, openB: b === width - 1 && !gi.boxes.has(w.rg), edges: w.edges });
        if (u !== undefined) joins.add(`${u},${r}`);
      }
      for (const [g, s] of right) {
        const u = xr.get(g);
        if (u === undefined) continue;
        segs.push({ net: `R:${g}`, h: false, at: u, a: s.lo, b: s.hi, edges: s.edges });
        segs.push({ net: `R:${g}`, h: true, at: s.row, a: u, b: width - 1, openB: !gi.boxes.has(g), edges: s.edges });
      }
      for (const x of exits) {
        const t = xl.get(x.g)!;
        segs.push({ net: `C:${x.id}`, h: true, at: x.chan, a: 0, b: t, openA: true, edges: x.edges, costOnly: true });
        joins.add(`${t},${x.chan}`);
      }
      for (const x of entries) {
        const u = xr.get(x.g)!;
        segs.push({ net: `C:${x.id}`, h: true, at: x.chan, a: u, b: width - 1, openB: true, edges: x.edges, costOnly: true });
        joins.add(`${u},${x.chan}`);
      }
      for (const p of passing) segs.push({ net: `C:${p.id}`, h: true, at: p.chan, a: 0, b: width - 1, openA: true, openB: true, edges: p.edges, costOnly: true });
      return { segs, joins, xl, xr };
    };
    const span = (m: Map<string, Side>) => (g: string) => m.get(g)!;
    const sortSide = (ts: string[], m: Map<string, Side>) => [...ts].sort((a, b) => span(m)(a).lo - span(m)(b).lo || span(m)(a).hi - span(m)(b).hi || cmp(a, b));
    let lo = sortSide(lTracks, left);
    let ro = sortSide(rTracks, right);
    const costOf = (l: string[], r: string[]) => {
      const { segs, joins } = build(l, r);
      const c = segCost(segs, joins);
      return c.conflicts * 1000 + c.crossings;
    };
    const tryPerms = (ts: string[], apply: (p: string[]) => number) => {
      if (ts.length > 5) {
        const rev = [...ts].reverse();
        return apply(rev) < apply(ts) ? rev : ts;
      }
      let bestP = ts;
      let bestC = apply(ts);
      for (const p of permutations(ts.length)) {
        const cand = p.map((i) => ts[i]);
        const c = apply(cand);
        if (c < bestC) {
          bestC = c;
          bestP = cand;
        }
      }
      return bestP;
    };
    lo = tryPerms(lo, (p) => costOf(p, ro));
    ro = tryPerms(ro, (p) => costOf(lo, p));
    const { segs, joins, xl, xr } = build(lo, ro);
    const c = segCost(segs, joins);

    const texts: Text[] = [];
    for (const w of wires) {
      if (!w.block) continue;
      const r = rows.get(w)!;
      const x = nL + 2;
      w.block.lines.forEach((ln, i) => {
        texts.push(i === 0 ? { x, y: r, spans: [{ text: " " }, ...ln, { text: " " }], nets: [`L:${w.lg}`] } : { x: x + 1, y: r + i, spans: ln });
      });
    }
    for (const w of wires) if (w.dot) texts.push({ x: 0, y: rows.get(w)!, spans: [{ text: "●", tone: "bright" }], nets: [`L:${w.lg}`] });
    const arrows: GutterOut["arrows"] = [];
    for (const [g, s] of right) if (gi.boxes.has(g)) arrows.push({ x: width - 1, y: s.row, edges: s.edges });
    const chanX = new Map<string, number>();
    for (const x of exits) chanX.set(x.id, xl.get(x.g)!);
    for (const x of entries) chanX.set(x.id, xr.get(x.g)!);
    const travel = wires.reduce((s, w) => s + Math.abs(rows.get(w)! - w.lrow) + Math.abs(rows.get(w)! - w.rrow), 0);
    const maxRow = Math.max(0, ...wires.map((w) => rows.get(w)! + lines(w) - 1));
    const plan: Plan = {
      out: { width, segs, joins: [...joins], texts, arrows, chanX, rows: wires.map((w) => rows.get(w)! + lines(w) - 1) },
      score: [c.conflicts, c.crossings, maxRow, travel],
    };
    const better = (a: number[], b: number[]) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
      return false;
    };
    if (!best || better(plan.score, best.score)) best = plan;
  }
  return best && best.score[0] === 0 ? best.out : undefined;
}

// ── one band: some layers side by side ──────────────────────────────────────

type BNode = { key: string; s: number; ghost: boolean; col: number; y0: number; bt: number; port: number; hook: number; self?: Group; selfBlock?: Block };
type BEdge = { id: string; g: Group; src: BNode; dst: BNode; back: boolean; lane?: number; block: Block; chan?: number };
type BandOut = { lines: string[]; width: number; cut: Set<number> };

const DASHED: Record<string, string> = { "─": "┄", "│": "┆" };
/** `building`: a heavier dash than `planned`, so the two differ without colour. */
const HEAVY: Record<string, string> = { "─": "╍", "│": "╏" };
/** The horizontal and vertical strokes of a style that is not yet whole; undefined for `built` and `removed`. */
const strokeOf = (style: ChartStyle | undefined): [string, string] | undefined => (style === "planned" ? ["┄", "┆"] : style === "building" ? ["╍", "╏"] : undefined);

function layoutBand(m: Model, from: number, to: number, cap: number, width: number, color: Color | undefined): BandOut | undefined {
  return bandAt(m, from, to, cap, width, color, false) ?? bandAt(m, from, to, cap, width, color, true);
}

/**
 * One band. A self-loop's label reaches over the gutter to the right of its
 * box; when that lands on something, `widen` makes its column wide enough to
 * hold the label instead.
 */
function bandAt(m: Model, from: number, to: number, cap: number, width: number, color: Color | undefined, widen: boolean): BandOut | undefined {
  const paint = painter(color);
  const inBand = (s: number) => m.layer[s] >= from && m.layer[s] < to;
  const cut = new Set<number>();
  const blocks = new Map<number, Block>();
  const blockOf = (g: Group) => {
    let b = blocks.get(g.id);
    if (!b) {
      b = groupBlock(g.idx, m, cap);
      blocks.set(g.id, b);
      for (const i of b.cut) cut.add(i);
    }
    return b;
  };

  // A line with one end in another band is drawn once, in this band, with a
  // ghost (the state's name, no box) in a column on the left standing for the
  // far end: the source of a line forward into this band, or the target of a
  // line back out of it, which reaches the ghost by a channel as any back line.
  const fromLeft = (g: Group) => !g.self && !g.back && inBand(g.to) && !inBand(g.from);
  const backOut = (g: Group) => !g.self && g.back && inBand(g.from) && !inBand(g.to);
  const ghosts: number[] = [];
  for (const g of m.groups) {
    if (fromLeft(g) && !ghosts.includes(g.from)) ghosts.push(g.from);
    if (backOut(g) && !ghosts.includes(g.to)) ghosts.push(g.to);
  }
  const off = ghosts.length ? 1 : 0;
  const ncols = to - from + off;
  const cols: BNode[][] = Array.from({ length: ncols }, () => []);
  const nodeOf = new Map<string, BNode>();
  const selfOf = new Map<number, Group>();
  for (const g of m.groups) if (g.self) selfOf.set(g.from, g);

  const dispName = (s: number) => fit((m.smark[s]?.style === "removed" ? "× " : "") + m.names[s], NAME_MAX);
  const markW = (s: number) => visibleWidth(markerText(m.smark[s]) ?? "");
  const colW: number[] = [];
  const boxW: number[] = [];
  if (off) {
    // A space for the arrowhead of a line back into it, the name, a space, the line out.
    colW.push(Math.max(...ghosts.map((s) => visibleWidth(dispName(s)))) + 3);
    boxW.push(0);
  }
  for (let l = from; l < to; l++) {
    let bw = 0;
    let cw = 0;
    for (const s of m.layers[l]) {
      const self = selfOf.get(s);
      const mw = markW(s);
      const need = Math.max(visibleWidth(dispName(s)) + 4, self ? 8 : 0, mw ? mw + (self ? 8 : 4) : 0);
      bw = Math.max(bw, need);
      if (self && widen) cw = Math.max(cw, 6 + blockOf(self).width + 1);
    }
    boxW.push(bw);
    colW.push(Math.max(bw, cw));
  }

  // Rows: each box as level as it can be with what leads to it. Ghosts first
  // every other row, then again level with the boxes they feed, and the boxes
  // once more after them.
  const startIn = inBand(m.start);
  const startHook = startIn && selfOf.has(m.start) ? blockOf(selfOf.get(m.start)!).lines.length : 0;
  const startPort = 1 + startHook;
  const fwdInto = (s: number) => m.groups.filter((g) => !g.self && g.to === s && ((inBand(g.from) && !g.back) || fromLeft(g)));
  const placeGhosts = (want: (s: number) => number) => {
    cols[0] = [];
    const order = [...ghosts].sort((a, b) => want(a) - want(b) || a - b);
    let prev = -1;
    for (const s of order) {
      let y = Math.max(prev + 2, want(s), 0);
      if (startIn && y === startPort) y += 1;
      const n: BNode = { key: `g${s}`, s, ghost: true, col: 0, y0: y, bt: y, port: y, hook: 0 };
      cols[0].push(n);
      nodeOf.set(n.key, n);
      prev = y;
    }
  };
  const placeBoxes = () => {
    for (let l = from; l < to; l++) {
      const c = l - from + off;
      cols[c] = [];
      let prevBottom = -2;
      for (const s of m.layers[l]) {
        const self = selfOf.get(s);
        const hook = self ? blockOf(self).lines.length : 0;
        const ps: number[] = [];
        for (const g of fwdInto(s)) {
          const src = nodeOf.get(inBand(g.from) ? `s${g.from}` : `g${g.from}`);
          if (src) ps.push(src.port);
        }
        const want = ps.length && s !== m.start ? Math.round(ps.reduce((a, b) => a + b, 0) / ps.length) - 1 - hook : 0;
        const y0 = Math.max(prevBottom + 2, want, 0);
        const n: BNode = { key: `s${s}`, s, ghost: false, col: c, y0, bt: y0 + hook, port: y0 + hook + 1, hook, ...(self ? { self, selfBlock: blockOf(self) } : {}) };
        cols[c].push(n);
        nodeOf.set(n.key, n);
        prevBottom = n.bt + 2;
      }
    }
  };
  if (off) {
    const firstKey = (s: number) => {
      const ks = m.groups.filter((g) => (g.from === s && fromLeft(g)) || (g.to === s && backOut(g))).map((g) => {
        const t = g.from === s ? g.to : g.from;
        return (m.layer[t] - from) * 100 + m.pos[t];
      });
      return Math.min(...ks);
    };
    const rank = new Map([...ghosts].sort((a, b) => firstKey(a) - firstKey(b) || a - b).map((s, i) => [s, 1 + 2 * i]));
    placeGhosts((s) => rank.get(s)!);
    placeBoxes();
    const level = (s: number) => {
      const ps = m.groups.filter((g) => g.from === s && fromLeft(g)).map((g) => nodeOf.get(`s${g.to}`)!.port);
      return ps.length ? Math.round(ps.reduce((a, b) => a + b, 0) / ps.length) : rank.get(s)!;
    };
    placeGhosts(level);
  }
  placeBoxes();

  // Lines drawn in this band.
  const edges: BEdge[] = [];
  for (const g of m.groups) {
    if (g.self) continue;
    if (inBand(g.from) && inBand(g.to)) edges.push({ id: `e${g.id}`, g, src: nodeOf.get(`s${g.from}`)!, dst: nodeOf.get(`s${g.to}`)!, back: g.back, block: blockOf(g) });
    else if (fromLeft(g)) edges.push({ id: `e${g.id}`, g, src: nodeOf.get(`g${g.from}`)!, dst: nodeOf.get(`s${g.to}`)!, back: false, block: blockOf(g) });
    else if (backOut(g)) edges.push({ id: `e${g.id}`, g, src: nodeOf.get(`s${g.from}`)!, dst: nodeOf.get(`g${g.to}`)!, back: true, block: blockOf(g) });
  }

  // Lanes: a line that skips columns runs through a row free in each.
  const busy: Set<number>[] = cols.map((ns) => {
    const b = new Set<number>();
    for (const n of ns) for (let y = n.ghost ? n.port : n.y0; y <= (n.ghost ? n.port : n.bt + 2); y++) b.add(y);
    return b;
  });
  const boxRows = busy.map((b) => new Set(b));
  const bottom = Math.max(0, ...cols.flat().map((n) => (n.ghost ? n.port : n.bt + 2)));
  const skips = edges.filter((e) => !e.back && e.dst.col - e.src.col >= 2).sort((a, b) => a.src.col - b.src.col || a.src.port - b.src.port || a.dst.port - b.dst.port || a.g.id - b.g.id);
  for (const e of skips) {
    const mid = Array.from({ length: e.dst.col - e.src.col - 1 }, (_, i) => e.src.col + 1 + i);
    let best = -1;
    let score = Infinity;
    for (let r = 0; r <= bottom + 2 * skips.length + 4; r++) {
      if (mid.some((c) => busy[c].has(r))) continue;
      const near = mid.some((c) => boxRows[c].has(r - 1) || boxRows[c].has(r + 1)) ? 2 : 0;
      const s = Math.abs(r - e.src.port) + Math.abs(r - e.dst.port) + near;
      if (s < score) {
        score = s;
        best = r;
      }
    }
    e.lane = best;
    for (const c of mid) busy[c].add(best);
  }

  // Channels: back lines under the boxes, the shortest nearest; ones that do not overlap share a row.
  // Of two the same length, the one from lower down runs nearer: the lines nest instead of crossing.
  const backs = edges.filter((e) => e.back).sort((a, b) => a.src.col + 1 - a.dst.col - (b.src.col + 1 - b.dst.col) || b.src.port - a.src.port || b.dst.port - a.dst.port || a.g.id - b.g.id);
  const levels: { lo: number; hi: number; e: BEdge }[][] = [];
  for (const e of backs) {
    const lo = e.dst.col;
    const hi = e.src.col + 1;
    let l = levels.findIndex((lv) => lv.every((x) => hi < x.lo || lo > x.hi));
    if (l < 0) {
      levels.push([]);
      l = levels.length - 1;
    }
    levels[l].push({ lo, hi, e });
  }
  let chanOff = 0;
  for (const lv of levels) {
    for (const x of lv) x.e.chan = CH_BASE + chanOff;
    chanOff += Math.max(...lv.map((x) => x.e.block.lines.length));
  }

  // Gutters: gutter g lies left of column g; gutter ncols right of the last column.
  const gins: GutterIn[] = Array.from({ length: ncols + 1 }, (_, g) => ({ kind: g === 0 ? "first" : g === ncols ? "last" : "inner", wires: [], exits: [], entries: [], passing: [], boxes: new Set<string>(), blocked: [] }));
  for (const ns of cols) for (const n of ns) if (n.self && !widen) gins[n.col + 1].blocked.push([n.y0, n.bt - 1]);
  const nodeG = (n: BNode) => `n:${n.key}`;
  for (const ns of cols) for (const n of ns) gins[n.col].boxes.add(nodeG(n));
  const groupEdges = (e: BEdge) => [e.g.id];
  for (const e of edges) {
    if (e.back) {
      gins[e.src.col + 1].exits.push({ id: e.id, g: nodeG(e.src), at: e.src.port, chan: e.chan!, edges: groupEdges(e) });
      gins[e.dst.col].entries.push({ id: e.id, g: nodeG(e.dst), at: e.dst.port, chan: e.chan!, edges: groupEdges(e) });
      for (let g = e.dst.col + 1; g <= e.src.col; g++) gins[g].passing.push({ id: e.id, chan: e.chan!, edges: groupEdges(e) });
      continue;
    }
    const a = e.src.col;
    const b = e.dst.col;
    if (b === a + 1) {
      gins[a + 1].wires.push({ id: e.id, lg: nodeG(e.src), lrow: e.src.port, rg: nodeG(e.dst), rrow: e.dst.port, block: e.block, edges: groupEdges(e) });
      continue;
    }
    const lane = `lane:${e.id}`;
    gins[a + 1].wires.push({ id: e.id, lg: nodeG(e.src), lrow: e.src.port, rg: lane, rrow: e.lane!, block: e.block, edges: groupEdges(e) });
    for (let g = a + 2; g < b; g++) gins[g].wires.push({ id: `${e.id}:${g}`, lg: lane, lrow: e.lane!, rg: lane, rrow: e.lane!, fixed: e.lane!, edges: groupEdges(e) });
    gins[b].wires.push({ id: `${e.id}:in`, lg: lane, lrow: e.lane!, rg: nodeG(e.dst), rrow: e.dst.port, edges: groupEdges(e) });
  }
  if (startIn) {
    const sn = nodeOf.get(`s${m.start}`)!;
    gins[sn.col].wires.push({ id: "start", lg: "start", lrow: sn.port, rg: nodeG(sn), rrow: sn.port, fixed: sn.port, dot: true, edges: [] });
  }
  const gouts: GutterOut[] = [];
  for (const gi of gins) {
    const o = routeGutter(gi);
    if (!o) return undefined;
    gouts.push(o);
  }

  // Columns and gutters side by side.
  const gX: number[] = [];
  const colX: number[] = [];
  let x = 0;
  for (let c = 0; c <= ncols; c++) {
    gX.push(x);
    x += gouts[c].width;
    if (c < ncols) {
      colX.push(x);
      x += colW[c];
    }
  }
  const total = x;
  if (total > width) return undefined;

  // The body's height, then the channels under it.
  const H =
    Math.max(
      bottom,
      ...gouts.flatMap((o) => o.rows),
      ...edges.filter((e) => e.lane !== undefined).map((e) => e.lane!)
    ) + 1;
  const rowOf = (r: number) => (r >= CH_BASE ? H + 1 + (r - CH_BASE) : r);

  const segs: Seg[] = [];
  const joins = new Set<string>();
  gouts.forEach((o, g) => {
    for (const s of o.segs) {
      if (s.costOnly) continue;
      segs.push(s.h ? { ...s, at: rowOf(s.at), a: s.a + gX[g], b: s.b + gX[g] } : { ...s, at: s.at + gX[g], a: rowOf(s.a), b: rowOf(s.b) });
    }
    for (const j of o.joins) {
      const [jx, jy] = j.split(",").map(Number);
      joins.add(`${jx + gX[g]},${rowOf(jy)}`);
    }
  });
  for (const e of edges) {
    if (e.lane !== undefined) for (let c = e.src.col + 1; c < e.dst.col; c++) segs.push({ net: `LANE:${e.id}`, h: true, at: e.lane, a: colX[c], b: colX[c] + colW[c] - 1, openA: true, openB: true, edges: [e.g.id] });
    if (e.back) {
      const xe = gX[e.dst.col] + gouts[e.dst.col].chanX.get(e.id)!;
      const xx = gX[e.src.col + 1] + gouts[e.src.col + 1].chanX.get(e.id)!;
      segs.push({ net: `C:${e.id}`, h: true, at: rowOf(e.chan!), a: xe, b: xx, edges: [e.g.id] });
    }
  }
  // Out of a box narrower than its column, and out of a ghost: a stub to the gutter.
  const outOf = new Set<string>();
  for (const gi of gins) {
    for (const w of gi.wires) outOf.add(w.lg);
    for (const xg of gi.exits) outOf.add(xg.g);
  }
  for (const ns of cols) for (const n of ns) {
    if (!outOf.has(nodeG(n))) continue;
    const x0 = n.ghost ? colX[n.col] + visibleWidth(dispName(n.s)) + 2 : colX[n.col] + boxW[n.col];
    const x1 = colX[n.col] + colW[n.col] - 1;
    const gi = gins[n.col + 1];
    const es = [...gi.wires.filter((w) => w.lg === nodeG(n)).flatMap((w) => w.edges), ...gi.exits.filter((xg) => xg.g === nodeG(n)).flatMap((xg) => xg.edges)];
    if (x0 <= x1) segs.push({ net: `L:${nodeG(n)}`, h: true, at: n.port, a: x0, b: x1, openA: !n.ghost, openB: true, edges: es });
  }

  // Channel labels: in the longest stretch no other line crosses.
  const chanTexts: Text[] = [];
  for (const e of backs) {
    const c = rowOf(e.chan!);
    const ch = segs.find((s) => s.net === `C:${e.id}`)!;
    const crossed = new Set(segs.filter((s) => !s.h && s.net !== ch.net && s.a < c && s.b > c && s.at > ch.a && s.at < ch.b).map((s) => s.at));
    let runA = -1;
    let runL = 0;
    for (let xx = ch.a + 1; xx < ch.b; ) {
      if (crossed.has(xx)) {
        xx++;
        continue;
      }
      let y = xx;
      while (y < ch.b && !crossed.has(y)) y++;
      if (y - xx > runL) {
        runL = y - xx;
        runA = xx;
      }
      xx = y;
    }
    const room = runL - 5;
    if (room < 1) return undefined;
    let lines = e.block.lines;
    if (e.block.width > room) {
      lines = lines.map((ln) => {
        if (spansWidth(ln) <= room) return ln;
        for (const i of e.g.idx) cut.add(i);
        return wrapSpans(ln.filter((s) => s.text !== " "), room, 1).lines[0];
      });
    }
    const wv = Math.max(...lines.map(spansWidth)) + 3;
    const x0 = runA + Math.floor((runL - wv) / 2);
    const tone = m.gtone[e.g.id] ?? "mid";
    lines.forEach((ln, i) => {
      chanTexts.push(i === 0 ? { x: x0, y: c, spans: [{ text: "◀", tone }, { text: " " }, ...ln, { text: " " }], nets: [ch.net] } : { x: x0 + 2, y: c + i, spans: ln });
    });
  }

  // ── raster ──
  const height = Math.max(H, ...segs.map((s) => (s.h ? s.at : s.b) + 1), ...chanTexts.map((t) => t.y + 1));
  const grid: Cell[][] = Array.from({ length: height }, () => Array.from({ length: total }, () => ({ ch: " " })));
  const lineNets: (string[] | undefined)[][] = Array.from({ length: height }, () => Array.from({ length: total }, () => undefined));
  const owned: boolean[][] = Array.from({ length: height }, () => Array.from({ length: total }, () => false));
  let conflicts = 0;

  type LCell = { nets: Map<string, number>; edges: Set<number> };
  const lc = new Map<number, LCell>();
  const mark = (xx: number, y: number, net: string, b: number, edges: number[]) => {
    if (xx < 0 || xx >= total || y < 0 || y >= height) {
      conflicts++;
      return;
    }
    const k = y * total + xx;
    const cell = lc.get(k) ?? { nets: new Map(), edges: new Set() };
    lc.set(k, cell);
    cell.nets.set(net, (cell.nets.get(net) ?? 0) | b);
    for (const e of edges) cell.edges.add(e);
  };
  for (const s of segs) {
    if (s.h) for (let xx = s.a; xx <= s.b; xx++) mark(xx, s.at, s.net, (xx > s.a || s.openA ? L : 0) | (xx < s.b || s.openB ? R : 0), s.edges);
    else for (let y = s.a; y <= s.b; y++) mark(s.at, y, s.net, (y > s.a ? U : 0) | (y < s.b ? D : 0), s.edges);
  }
  for (const [k, cell] of lc) {
    const y = Math.floor(k / total);
    const xx = k % total;
    const ws = [...cell.nets.values()];
    let b = 0;
    if (ws.length > 1 && !joins.has(`${xx},${y}`)) {
      const v = ws.filter((w) => w === (U | D));
      const h = ws.filter((w) => (w & (U | D)) === 0);
      if (ws.length === 2 && v.length === 1 && h.length === 1) b = U | D;
      else conflicts++;
    }
    if (!b) for (const w of ws) b |= w;
    const es = [...cell.edges];
    const heavy = es.length > 0 && es.every((e) => m.gstyle[e] === "building");
    // A stretch two lines share, one being built and one planned, is not built yet: it takes the lighter dash.
    const dashed = !heavy && es.length > 0 && es.every((e) => m.gstyle[e] === "planned" || m.gstyle[e] === "building");
    const tones = es.map((e) => m.gtone[e]);
    const tone: Tone = tones.length && tones.every((t) => t && t === tones[0]) ? tones[0]! : "dim";
    let chr = LINE_CHAR[b] ?? "─";
    if (dashed) chr = DASHED[chr] ?? chr;
    else if (heavy) chr = HEAVY[chr] ?? chr;
    grid[y][xx] = { ch: chr, tone };
    lineNets[y][xx] = [...cell.nets.keys()];
  }

  /** Text or box over the grid: only on blank cells, or on the line of one of `nets` (`any`: any line). */
  const put = (xx: number, y: number, ch: string, tone: Tone | undefined, nets?: string[] | "any") => {
    if (xx < 0 || xx >= total || y < 0 || y >= height) {
      conflicts++;
      return;
    }
    const ln = lineNets[y][xx];
    if (owned[y][xx]) conflicts++;
    else if (ln && nets !== "any" && (!nets || ln.some((n) => !nets.includes(n)))) conflicts++;
    owned[y][xx] = true;
    grid[y][xx] = tone ? { ch, tone } : { ch };
  };
  const putSpans = (t: Text) => {
    let xx = t.x;
    for (const s of t.spans) for (const ch of s.text) put(xx++, t.y, ch, s.tone, t.nets);
  };

  // Boxes.
  for (const ns of cols) for (const n of ns) {
    const x0 = colX[n.col];
    if (n.ghost) {
      putSpans({ x: x0 + 1, y: n.port, spans: [{ text: dispName(n.s), tone: "dim" }, { text: " " }] });
      continue;
    }
    const w = boxW[n.col];
    const mk = m.smark[n.s];
    const style = mk?.style ?? "built";
    const fin = m.final[n.s];
    const bTone: Tone = mk?.tone ?? (style === "built" ? "mid" : style === "building" ? "executing" : "dim");
    const stroke = strokeOf(style);
    const hz = stroke ? stroke[0] : fin ? "═" : "─";
    const vt = stroke ? stroke[1] : fin ? "║" : "│";
    const [tl, tr, bl, br] = fin ? ["╔", "╗", "╚", "╝"] : ["╭", "╮", "╰", "╯"];
    const y = n.bt;
    for (let i = 0; i < w; i++) {
      put(x0 + i, y, i === 0 ? tl : i === w - 1 ? tr : hz, bTone);
      put(x0 + i, y + 2, i === 0 ? bl : i === w - 1 ? br : hz, bTone);
    }
    const out = outOf.has(nodeG(n));
    put(x0, y + 1, vt, bTone);
    put(x0 + w - 1, y + 1, out ? (fin && !stroke ? "╟" : "├") : vt, bTone);
    const nameTone: Tone | undefined = style === "removed" ? "dim" : style === "planned" ? "mid" : "bold";
    const name = dispName(n.s);
    for (let i = 1; i < w - 1; i++) {
      // The name and its padding: owned cells, so nothing else lands inside the box.
      const chs = [...name];
      const at = i - 2;
      put(x0 + i, y + 1, at >= 0 && at < chs.length ? chs[at] : " ", at >= 0 && at < chs.length ? nameTone : undefined);
    }
    const mt = markerText(mk);
    if (mt) {
      const mx = x0 + w - 2 - visibleWidth(mt);
      [...mt].forEach((chr, i) => {
        owned[y][mx + i] = false;
        put(mx + i, y, chr, mk?.tone ?? "accent");
      });
    }
    if (n.self && n.selfBlock) {
      const sb = n.selfBlock;
      const gs = m.gstyle[n.self.id];
      const lt: Tone = m.gtone[n.self.id] ?? "dim";
      const k = sb.lines.length;
      const top = n.bt - k;
      const [hch, vch] = strokeOf(gs) ?? ["─", "│"];
      put(x0 + 2, top, "╭", lt);
      put(x0 + 3, top, hch, lt);
      put(x0 + 4, top, "╮", lt);
      for (let r = top + 1; r < n.bt; r++) {
        put(x0 + 2, r, vch, lt);
        put(x0 + 4, r, vch, lt);
      }
      owned[y][x0 + 2] = false;
      owned[y][x0 + 4] = false;
      put(x0 + 2, y, fin && !stroke ? "╧" : "┴", bTone);
      put(x0 + 4, y, "▼", m.gtone[n.self.id] ?? "mid");
      sb.lines.forEach((ln, i) => putSpans({ x: x0 + 6, y: top + i, spans: ln }));
    }
  }
  // Labels, arrowheads, the start's dot, channel labels.
  gouts.forEach((o, g) => {
    for (const t of o.texts) putSpans({ ...t, x: t.x + gX[g] });
    for (const a of o.arrows) {
      const tones = a.edges.map((e) => m.gtone[e]);
      const tone: Tone = tones.length && tones.every((t) => t && t === tones[0]) ? tones[0]! : "mid";
      put(a.x + gX[g], a.y, "▶", tone, "any");
    }
  });
  for (const t of chanTexts) putSpans(t);
  if (conflicts) return undefined;

  const lines = grid.map((row) => paintRow(row, paint).trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  while (lines.length && !lines[0]) lines.shift();
  return { lines, width: total, cut };
}

// ── the whole machine ───────────────────────────────────────────────────────

type Layout = { lines: string[]; bands: number; cut: Set<number>; cap: number };

/** Bands of as many layers as fit `width`, at one label width. Undefined when a band would be one layer with more left. */
function layoutBands(m: Model, cap: number, width: number, color: Color | undefined, maxBands: number): Layout | undefined {
  const out: string[] = [];
  const cut = new Set<number>();
  let at = 0;
  let bands = 0;
  const n = m.layers.length;
  while (at < n) {
    let k = n - at;
    let drawn = layoutBand(m, at, at + k, cap, width, color);
    while (!drawn && k > 1 && maxBands > 1) drawn = layoutBand(m, at, at + --k, cap, width, color);
    if (!drawn || (k === 1 && n - at > 1 && n > 1)) return undefined;
    if (++bands > maxBands) return undefined;
    if (out.length) out.push("");
    out.push(...drawn.lines);
    for (const i of drawn.cut) cut.add(i);
    at += k;
  }
  return { lines: out, bands, cut, cap };
}

/**
 * The machine as a diagram of boxes and arrows in at most `width` columns, or
 * as the indented list with a one-line reason when no diagram reads.
 */
export function drawStatechart(chart: Statechart, o: ChartDrawOptions): ChartDrawing {
  const width = Math.max(1, Math.floor(o.width));
  const paint = painter(o.color);
  const tmarks = chart.transitions.map((_, i) => o.transitions?.[i]);
  const labelsWith = (cutSet: Set<number>): ChartLabel[] =>
    chart.transitions.map((t, i) => {
      const event = clean(t.event);
      const guard = clean(t.guard);
      const mk = markerText(tmarks[i]);
      return {
        index: i,
        from: clean(t.from),
        to: clean(t.to),
        event,
        ...(guard ? { guard } : {}),
        text: guard ? `${event} [${guard}]` : event,
        cut: cutSet.has(i),
        ...(mk ? { marker: clean(tmarks[i]?.marker) } : {}),
        style: tmarks[i]?.style ?? "built",
      };
    });
  const list = (reason: string): ChartDrawing => {
    const lines = [fit(paint("dim", reason), width), ...renderStatechart(chart, { width, color: !!o.color }).map((l) => fit(l, width))];
    return { lines, form: "list", reason, height: lines.length, tall: o.maxHeight !== undefined && lines.length > o.maxHeight, bands: 0, cut: labelsWith(new Set()) };
  };

  const nStates = new Set([...chart.states.map(clean), ...chart.transitions.flatMap((t) => [clean(t.from), clean(t.to)])]).size;
  if (!chart.transitions.length) return list("Drawn as a list: the chart has no transitions.");
  if (nStates > CHART_DRAW_LIMITS.states) return list(`Drawn as a list: ${nStates} states, more than the diagram draws (${CHART_DRAW_LIMITS.states}).`);
  if (chart.transitions.length > CHART_DRAW_LIMITS.transitions) return list(`Drawn as a list: ${chart.transitions.length} transitions, more than the diagram draws (${CHART_DRAW_LIMITS.transitions}).`);
  if (width < CHART_DRAW_LIMITS.width) return list(`Drawn as a list: ${width} columns is too narrow for the diagram (${CHART_DRAW_LIMITS.width}).`);

  const m = buildModel(chart, o);
  // The fewest labels cut, then the fewest bands, then the widest labels.
  let chosen: Layout | undefined;
  for (const cap of CAPS) {
    const l = layoutBands(m, cap, width, o.color, 1) ?? layoutBands(m, cap, width, o.color, CHART_DRAW_LIMITS.bands);
    if (l && (!chosen || l.cut.size < chosen.cut.size || (l.cut.size === chosen.cut.size && l.bands < chosen.bands))) chosen = l;
  }
  if (!chosen) return list(`Drawn as a list: the diagram does not fit ${width} columns.`);
  const lines = chosen.lines;
  return { lines, form: "diagram", height: lines.length, tall: o.maxHeight !== undefined && lines.length > o.maxHeight, bands: chosen.bands, cut: labelsWith(chosen.cut) };
}

// ── the short form: one line per state ──────────────────────────────────────

/**
 * How far a state is, for the short form: `done` (built), `moving` (an agent
 * is building it, or a transition into it), `todo` (planned, not started),
 * `removed`.
 */
export type ChartStage = "done" | "moving" | "todo" | "removed";

/** The mark before a state's name in the short form, and its tone. Each reads without colour. */
export const STAGE_MARK: Record<ChartStage, { mark: string; tone: Tone }> = {
  done: { mark: "●", tone: "done" },
  moving: { mark: "◐", tone: "executing" },
  todo: { mark: "○", tone: "dim" },
  removed: { mark: "×", tone: "dim" },
};

/** The marks' meaning, in one line. */
export const STAGE_LEGEND = "● built · ◐ being built · ○ not built yet";

/**
 * Each state of the machine, start first, then in the chart's order, with how
 * far it is, from the same marks the diagram draws its boxes by: `building`
 * (the heavy dash) is in motion, `planned` (dashed) not started, `removed`
 * removed, the rest (solid) built.
 */
export function chartStages(chart: Statechart, o: Pick<ChartDrawOptions, "states">): { name: string; stage: ChartStage }[] {
  const key = (s: string | undefined) => clean(s).toLowerCase();
  const seen = new Set<string>();
  const names: string[] = [];
  for (const s of [...(chart.start !== undefined ? [chart.start] : []), ...chart.states, ...chart.transitions.flatMap((t) => [t.from, t.to])]) {
    const k = key(s);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    names.push(clean(s));
  }
  const styleOf = new Map(Object.entries(o.states ?? {}).map(([s, mk]) => [key(s), mk.style ?? "built"] as const));
  return names.map((name) => {
    const style = styleOf.get(key(name)) ?? "built";
    const stage: ChartStage = style === "removed" ? "removed" : style === "building" ? "moving" : style === "planned" ? "todo" : "done";
    return { name, stage };
  });
}

/**
 * The machine in short: one line per state, its mark (STAGE_MARK) then its
 * name, in at most `rows` lines. More states than that: the states in motion
 * are kept, then the others in order, and the last line counts the rest
 * ("and 4 more"). The lines keep the chart's order.
 */
export function shortChart(chart: Statechart, o: Pick<ChartDrawOptions, "width" | "color" | "states"> & { rows?: number }): string[] {
  const width = Math.max(1, Math.floor(o.width));
  const paint = painter(o.color);
  const all = chartStages(chart, o);
  const rows = o.rows === undefined ? all.length : Math.max(0, Math.floor(o.rows));
  if (!rows) return [];
  const shown = all.length > rows ? keptStages(all, rows - 1) : all;
  const lines = shown.map((s) => fit(stageWords(s, paint), width));
  if (shown.length < all.length) lines.push(fit(paint("dim", `and ${all.length - shown.length} more`), width));
  return lines;
}

/**
 * The machine in short on one line: each state's mark and name in the chart's
 * order, two spaces apart. More than `width` holds: the states in motion are
 * kept, then the others in order, and `+4` at the end counts the rest.
 */
export function shortLine(chart: Statechart, o: Pick<ChartDrawOptions, "width" | "color" | "states">): string {
  const width = Math.max(1, Math.floor(o.width));
  const paint = painter(o.color);
  const all = chartStages(chart, o);
  const join = (shown: { name: string; stage: ChartStage }[]) => {
    const rest = all.length - shown.length;
    return [...shown.map((s) => stageWords(s, paint)), ...(rest ? [paint("dim", `+${rest}`)] : [])].join("  ");
  };
  for (let n = all.length; n > 0; n--) {
    const line = join(n === all.length ? all : keptStages(all, n));
    if (visibleWidth(line) <= width) return line;
  }
  return fit(join(keptStages(all, 1)), width);
}

/** At most `slots` of the states: the ones in motion first, then the others in order; the chart's order kept. */
function keptStages<T extends { stage: ChartStage }>(all: T[], slots: number): T[] {
  const kept = new Set<number>();
  for (const pass of [(s: ChartStage) => s === "moving", () => true]) {
    all.forEach((x, i) => {
      if (kept.size < slots && pass(x.stage)) kept.add(i);
    });
  }
  return all.filter((_, i) => kept.has(i));
}

/** One state in short: its mark (STAGE_MARK), then its name, bold while in motion and dim until built. */
function stageWords({ name, stage }: { name: string; stage: ChartStage }, paint: ReturnType<typeof painter>): string {
  const { mark, tone } = STAGE_MARK[stage];
  const text = stage === "moving" ? paint("bold", name) : stage === "done" ? name : paint("dim", name);
  return `${paint(tone, mark)} ${text}`;
}
