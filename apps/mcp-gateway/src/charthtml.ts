/**
 * CHARTHTML: the whole app chart as one HTML file. Every region a titled
 * frame, its machines inside, each machine drawn as boxes and arrows, the
 * tickets numbered on what they add, change or remove, and the legend of
 * those tickets under the drawing. docs/STATECHART.md "The app chart as one
 * HTML file" is the reference.
 *
 * The file is self-contained: inline SVG and inline CSS, no script, no font
 * or image to fetch, no link that leaves the page. Every name that comes from
 * the board is escaped, and none is ever placed inside a style, a URL or an
 * id: ids are the ticket numbers.
 *
 * The layout is the terminal diagram's (pane/chartdraw.ts): states in columns
 * by the longest path from the start state, lines back left out of the count,
 * each column ordered by barycentre sweeps. On top of that, every label is a
 * node of its own in the gutter between two columns, and a line that skips
 * columns passes through a slot of its own in each, so no label can sit on a
 * box or on another label: the space is reserved, not hoped for.
 *
 * `renderChartHtml` is pure: the view and the meta in (the caller passes the
 * time), the document out. `writeChartHtml` writes it to a file.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AppView, MachineView, TicketOnMachine } from "./appchart.js";
import type { AppTransition, ChartCollision, ProvenanceMark } from "./statechart.js";
import { TONES } from "./pane/theme.js";

export interface ChartHtmlMeta {
  /** The board's name, as the board has it. */
  board: string;
  /** The board's code. */
  code: string;
  /** When the file was written, as it should be printed. */
  writtenAt: string;
}

// ── colours: the pane's palette ─────────────────────────────────────────────

type Rgb = readonly [number, number, number];
const hex = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as unknown as Rgb;

/** The pane paints no background (the terminal's stays); the page's is the key cap's ground, taken darker. */
const KEY_BG: Rgb = TONES.key.bg.rgb;
const C = {
  page: hex(mix(KEY_BG, [0, 0, 0], 0.55)),
  region: hex(mix(KEY_BG, [0, 0, 0], 0.3)),
  box: hex(KEY_BG),
  frame: hex(TONES.frame.rgb),
  dim: hex(TONES.dim.rgb),
  mid: hex(TONES.mid.rgb),
  bright: hex(TONES.bright.rgb),
  accent: hex(TONES.accent.rgb),
  line: hex(mix(TONES.dim.rgb, TONES.mid.rgb, 0.35)),
};

/** A ticket state's colour: the pane's state tones. */
const STATE_RGB: Record<string, Rgb> = {
  proposed: TONES.proposed.rgb,
  approved: TONES.approved.rgb,
  executing: TONES.executing.rgb,
  done: TONES.done.rgb,
  failed: TONES.failed.rgb,
  rejected: TONES.rejected.rgb,
};
const stateColor = (state: string) => hex(STATE_RGB[state] ?? TONES.mid.rgb);
/** A class name per known state; an unknown state word gets the plain one. */
const stateClass = (state: string) => (STATE_RGB[state] ? `s-${state}` : "s-other");

// ── text ────────────────────────────────────────────────────────────────────

const clean = (s: string | undefined) =>
  (s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩﻿]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** For HTML text and for double- or single-quoted attributes alike. */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** Board text, as it may appear on the page. */
const t = (s: string | undefined) => esc(clean(s));

/** Strings in code-unit order: the same on every machine, whatever its locale. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1faff], [0x20000, 0x3fffd],
] as const;
/** Monospace cells a string takes: a wide character counts two. */
function cells(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += WIDE.some(([a, b]) => c >= a && c <= b) ? 2 : 1;
  }
  return n;
}
/** A cell's width as a share of the font size; above every common monospace font's, so text never outgrows its box. */
const CELL = 0.62;
const textW = (s: string, size: number) => cells(s) * size * CELL;

/** Cut to `max` cells with an ellipsis. */
function cut(s: string, max: number): string {
  if (cells(s) <= max) return s;
  let out = "";
  for (const ch of s) {
    if (cells(out + ch) > max - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** Words over lines of at most `cap` cells; a word too long is split; past `maxLines` the last line ends in an ellipsis. */
function wrap(s: string, cap: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = "";
  const push = () => {
    lines.push(line);
    line = "";
  };
  for (let word of s.split(" ")) {
    while (cells(word) > cap) {
      if (line) push();
      let head = "";
      for (const ch of word) {
        if (cells(head + ch) > cap) break;
        head += ch;
      }
      lines.push(head);
      word = word.slice(head.length);
    }
    if (!word) continue;
    if (line && cells(`${line} ${word}`) > cap) push();
    line = line ? `${line} ${word}` : word;
  }
  if (line || !lines.length) push();
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = cut(`${kept[maxLines - 1]} ${lines[maxLines]}`, cap);
  if (!kept[maxLines - 1].endsWith("…")) kept[maxLines - 1] = cut(`${kept[maxLines - 1]}……`, cap);
  return kept;
}

/** A coordinate as printed: one decimal at most, so the bytes do not depend on float noise. */
const n = (v: number) => {
  const r = Math.round(v * 10) / 10;
  return String(Object.is(r, -0) ? 0 : r);
};

/** Ticket refs in natural order: TDM-2 before TDM-10. */
function refCmp(a: string, b: string): number {
  const ma = /^(.*?)(\d+)$/.exec(a);
  const mb = /^(.*?)(\d+)$/.exec(b);
  if (ma && mb && ma[1] === mb[1]) return Number(ma[2]) - Number(mb[2]) || cmp(a, b);
  return cmp(a, b);
}

// ── sizes ───────────────────────────────────────────────────────────────────

const NAME_SIZE = 12;
const LABEL_SIZE = 11;
const LINE_H = 14;
const NAME_MAX = 36;
const LABEL_CAP = 30;
const LABEL_LINES = 5;
const BOX_MIN_W = 64;
const BOX_H = 28;
const BOX_PAD_X = 12;
const BADGE_H = 14;
const BADGE_GAP = 3;
/** Room over a box for the badges that sit on its top edge. */
const TOP_ROOM = 9;
const COL_GAP = 36;
const ROW_SEP = 14;
const LEAD = 30;
const MACHINE_PAD = 8;
const MACHINE_TITLE = 24;
const REGION_PAD = 18;
const REGION_TITLE = 30;
const GAP_X = 28;
const GAP_Y = 24;
const REGION_GAP = 20;

const badgeW = (num: number) => Math.max(BADGE_H, String(num).length * 7 + 6);
const badgesW = (bs: Badge[]) => bs.reduce((s, b) => s + badgeW(b.n) + BADGE_GAP, 0) - (bs.length ? BADGE_GAP : 0);

// ── the tickets on the page ─────────────────────────────────────────────────

interface Badge {
  n: number;
  ref: string;
  state: string;
  title: string;
}

interface Numbered {
  n: number;
  ref: string;
  state: string;
  title: string;
  open: boolean;
  /** One line per machine it touches: what it does there. */
  accounts: Array<{ machine: string; summary: string; problems: string[] }>;
}

/** Every ticket on any machine, numbered in ref order: one sequence for the whole page. */
function numberTickets(view: AppView): Map<string, Numbered> {
  const seen = new Map<string, { t: TicketOnMachine; on: Array<{ m: MachineView; t: TicketOnMachine }> }>();
  for (const r of view.regions) {
    for (const m of r.machines) {
      for (const tk of m.tickets) {
        const hit = seen.get(tk.ref);
        if (hit) hit.on.push({ m, t: tk });
        else seen.set(tk.ref, { t: tk, on: [{ m, t: tk }] });
      }
    }
  }
  const refs = [...seen.keys()].sort(refCmp);
  const out = new Map<string, Numbered>();
  refs.forEach((ref, i) => {
    const { t: first, on } = seen.get(ref)!;
    out.set(ref, {
      n: i + 1,
      ref,
      state: first.state,
      title: first.title ?? "",
      open: first.open,
      accounts: on.map(({ m, t: tk }) => accountOf(m, tk)),
    });
  });
  return out;
}

/** What one ticket does to one machine, in one line. */
function accountOf(m: MachineView, tk: TicketOnMachine): Numbered["accounts"][number] {
  if (tk.change) {
    return { machine: m.label, summary: tk.change.summary, problems: tk.change.problems.map((p) => p.message) };
  }
  if (tk.open) {
    const bad = tk.planned?.problems.find((p) => p.level === "error");
    return {
      machine: m.label,
      summary: `not applied to ${m.label}: line ${bad?.line ?? tk.planned?.line ?? 0} of its chart has an error${bad ? ` (${bad.message})` : ""}`,
      problems: [],
    };
  }
  const kinds = new Map<string, number>();
  for (const tr of m.composed.transitions) for (const mk of tr.marks) if (mk.ref === tk.ref) kinds.set(mk.kind, (kinds.get(mk.kind) ?? 0) + 1);
  const parts = (["added", "changed", "removed"] as const).filter((k) => kinds.get(k)).map((k) => `${k} ${plural(kinds.get(k)!, "transition")}`);
  if (parts.length) return { machine: m.label, summary: `${parts.join(", ")} in ${m.label}, as its result states`, problems: [] };
  return {
    machine: m.label,
    summary: `planned a change to ${m.label}; ${tk.built ? "its result states a chart, and no mark of it is left on the machine" : "its result states no chart"}`,
    problems: [],
  };
}

const badgesOf = (marks: ProvenanceMark[] | undefined, numbered: Map<string, Numbered>): Badge[] => {
  const out: Badge[] = [];
  for (const mk of marks ?? []) {
    const tk = numbered.get(mk.ref);
    if (tk && !out.some((b) => b.ref === mk.ref)) out.push({ n: tk.n, ref: tk.ref, state: tk.state, title: tk.title });
  }
  return out;
};

// ── one machine: the model ──────────────────────────────────────────────────

type Style = "built" | "planned" | "removed";

/** One transition's label. */
interface Item {
  lines: string[];
  /** For a transition an open ticket changed: where it went before. */
  was?: string[];
  style: Style;
  badges: Badge[];
  /** The full label, for the hover title. */
  full: string;
}

interface Group {
  from: number;
  to: number;
  items: Item[];
  style: Style;
  /** The line's colour for a planned group: its ticket's state. */
  color?: string;
  self: boolean;
  back: boolean;
}

interface StateInfo {
  name: string;
  shown: string;
  final: boolean;
  style: Style;
  color?: string;
  badges: Badge[];
}

interface Node {
  kind: "state" | "label" | "dummy";
  sub: number;
  /** State index, or group index for a label. */
  ref: number;
  w: number;
  h: number;
  /** From the slot's top to the line's height (a box's middle). */
  anchor: number;
  top: number;
  order: number;
  preds: number[];
  succs: number[];
  /** For states: the box. */
  boxW?: number;
  boxH?: number;
  self?: { group: number; w: number; h: number };
}

interface Chain {
  group: number;
  nodes: number[];
}

/** The size of a label block: its items stacked. */
function itemsSize(items: Item[]): { w: number; h: number } {
  let w = 0;
  let rows = 0;
  for (const it of items) {
    const first = textW(it.lines[0], LABEL_SIZE) + (it.badges.length ? 5 + badgesW(it.badges) : 0);
    w = Math.max(w, first, ...[...it.lines.slice(1), ...(it.was ?? [])].map((l) => textW(l, LABEL_SIZE)));
    rows += it.lines.length + (it.was?.length ?? 0);
  }
  return { w: w + 8, h: rows * LINE_H + (items.length - 1) * 3 + 4 };
}

interface Laid {
  w: number;
  h: number;
  svg: string;
}

/** One machine, laid out and drawn at the origin. */
function layMachine(m: MachineView, numbered: Map<string, Numbered>): Laid {
  const c = m.composed;
  const openRefs = new Set(m.tickets.filter((x) => x.open).map((x) => x.ref));
  const colorOfRef = (ref: string) => stateColor(numbered.get(ref)?.state ?? "");

  // States: the machine's, then the removed ones, then any a line names that neither lists.
  const states: StateInfo[] = [];
  const index = new Map<string, number>();
  const finals = new Set(c.final.map(clean));
  const addState = (raw: string, style: Style) => {
    const name = clean(raw);
    if (index.has(name)) return;
    index.set(name, states.length);
    const marks = c.stateMarks[raw] ?? c.stateMarks[name];
    const openAdd = [...(marks ?? [])].reverse().find((mk) => openRefs.has(mk.ref) && mk.kind === "added");
    const st: Style = style === "removed" ? "removed" : openAdd ? "planned" : "built";
    states.push({
      name,
      shown: cut(`${st === "removed" ? "× " : ""}${name}`, NAME_MAX),
      final: finals.has(name),
      style: st,
      ...(st === "planned" && openAdd ? { color: colorOfRef(openAdd.ref) } : {}),
      badges: badgesOf(marks, numbered),
    });
  };
  for (const s of c.states) addState(s, "built");
  for (const s of c.removedStates) addState(s, "removed");
  const live: Array<{ tr: AppTransition; removed: boolean }> = [
    ...c.transitions.map((tr) => ({ tr, removed: false })),
    ...c.removed.map((tr) => ({ tr, removed: true })),
  ];
  for (const { tr, removed } of live) {
    addState(tr.from, removed ? "removed" : "built");
    addState(tr.to, removed ? "removed" : "built");
  }
  const start = index.get(clean(c.start)) ?? 0;

  // Lines: one per ordered pair of states and look, in order of first appearance.
  const groups: Group[] = [];
  const gi = new Map<string, Group>();
  for (const { tr, removed } of live) {
    const from = index.get(clean(tr.from))!;
    const to = index.get(clean(tr.to))!;
    const openMarks = tr.marks.filter((mk) => openRefs.has(mk.ref) && (mk.kind === "added" || mk.kind === "changed"));
    const last = openMarks[openMarks.length - 1];
    const style: Style = removed ? "removed" : last ? "planned" : "built";
    const color = style === "planned" ? colorOfRef(last.ref) : undefined;
    const label = `${clean(tr.event)}${tr.guard ? ` [${clean(tr.guard)}]` : ""}`;
    const changed = !removed ? [...tr.marks].reverse().find((mk) => openRefs.has(mk.ref) && mk.kind === "changed" && mk.was) : undefined;
    const was = changed?.was ? wrap(`was ${clean(changed.was).replace(/^->\s*/, "→ ")}`, LABEL_CAP, 2) : undefined;
    const item: Item = {
      lines: wrap(`${removed ? "× " : ""}${label}`, LABEL_CAP, LABEL_LINES),
      ...(was ? { was } : {}),
      style,
      badges: badgesOf(tr.marks, numbered),
      full: `${clean(tr.from)} → ${clean(tr.to)} : ${label}${removed ? " (removed)" : ""}`,
    };
    const key = `${from}>${to}|${style}|${color ?? ""}`;
    let g = gi.get(key);
    if (!g) {
      g = { from, to, items: [], style, ...(color ? { color } : {}), self: from === to, back: false };
      gi.set(key, g);
      groups.push(g);
    }
    g.items.push(item);
  }

  // Back lines: into the start state, or to a state still on the depth-first path (as the terminal's).
  const outs: Group[][] = states.map(() => []);
  for (const g of groups) outs[g.from].push(g);
  const seen = states.map(() => 0);
  const dfs = (v: number) => {
    seen[v] = 1;
    for (const g of outs[v]) {
      if (g.self) continue;
      if (g.to === start || seen[g.to] === 1) g.back = true;
      else if (seen[g.to] === 0) dfs(g.to);
    }
    seen[v] = 2;
  };
  if (states.length) dfs(start);
  for (let v = 0; v < states.length; v++) if (seen[v] === 0) dfs(v);
  // Several looks of one pair split into groups; a pair is back or forward as a whole.
  for (const g of groups) {
    if (g.self) continue;
    const twin = groups.find((x) => x !== g && x.from === g.from && x.to === g.to);
    if (twin && twin.back !== g.back) g.back = twin.back = g.back || twin.back;
  }

  // Columns: the longest path over the forward lines (as the terminal's).
  const layer = states.map(() => 0);
  const fwd = groups.filter((g) => !g.self && !g.back);
  const indeg = states.map(() => 0);
  for (const g of fwd) indeg[g.to]++;
  const ready = states.map((_, i) => i).filter((i) => indeg[i] === 0);
  while (ready.length) {
    ready.sort((a, b) => a - b);
    const v = ready.shift()!;
    for (const g of outs[v]) {
      if (g.self || g.back) continue;
      layer[g.to] = Math.max(layer[g.to], layer[v] + 1);
      if (--indeg[g.to] === 0) ready.push(g.to);
    }
  }
  // A state nothing leads to (but the start) sits one column before the nearest state it leads to, where
  // no line back into it says otherwise: a removed state stays beside what it used to lead to.
  for (let v = 0; v < states.length; v++) {
    if (v === start || fwd.some((g) => g.to === v)) continue;
    const next = fwd.filter((g) => g.from === v).map((g) => layer[g.to]);
    if (!next.length) continue;
    const want = Math.min(...next) - 1;
    if (want > layer[v] && groups.every((g) => !g.back || g.self || g.to !== v || layer[g.from] > want)) layer[v] = want;
  }
  // A line back to a state in the same column (only into the start, from another root) moves its source one on.
  for (let pass = 0; pass <= states.length; pass++) {
    let moved = false;
    for (const g of groups) {
      if (g.self) continue;
      const [a, b] = g.back ? [g.to, g.from] : [g.from, g.to];
      if (layer[b] <= layer[a]) {
        layer[b] = layer[a] + 1;
        moved = true;
      }
    }
    if (!moved) break;
  }
  const nLayers = Math.max(0, ...layer) + 1;
  const nSubs = nLayers * 2 - 1;

  // Nodes: the states at even sub-columns, every line's label in the sub-column next to its source,
  // and a pass-through slot for it in every other sub-column it crosses.
  const nodes: Node[] = [];
  const stateNode: number[] = [];
  const portCount = states.map(() => ({ l: 0, r: 0 }));
  for (const g of groups) {
    if (g.self) continue;
    const [a, b] = g.back ? [g.to, g.from] : [g.from, g.to];
    portCount[a].r++;
    portCount[b].l++;
  }
  // First order: the start, then breadth first from it, then the rest (as the terminal's).
  const bfs: number[] = [];
  const queued = new Set<number>(states.length ? [start] : []);
  const q = states.length ? [start] : [];
  while (q.length) {
    const v = q.shift()!;
    bfs.push(v);
    for (const g of outs[v]) if (!queued.has(g.to)) {
      queued.add(g.to);
      q.push(g.to);
    }
  }
  for (let v = 0; v < states.length; v++) if (!queued.has(v)) bfs.push(v);
  const selfOf = new Map<number, number>();
  groups.forEach((g, i) => {
    if (g.self && !selfOf.has(g.from)) selfOf.set(g.from, i);
  });
  // Every self group of a state is drawn as one hook; its items are gathered.
  const selfItems = new Map<number, Item[]>();
  for (const g of groups) if (g.self) selfItems.set(g.from, [...(selfItems.get(g.from) ?? []), ...g.items]);
  for (const s of bfs) {
    const st = states[s];
    const boxW = Math.max(BOX_MIN_W, textW(st.shown, NAME_SIZE) + 2 * BOX_PAD_X, badgesW(st.badges) + 2 * BOX_PAD_X);
    const ports = Math.max(portCount[s].l, portCount[s].r);
    const boxH = Math.max(BOX_H, ports * 8 + 8);
    const items = selfItems.get(s);
    const sz = items ? itemsSize(items) : undefined;
    const selfRoom = sz ? sz.h + 22 : 0;
    const node: Node = {
      kind: "state",
      sub: layer[s] * 2,
      ref: s,
      w: Math.max(boxW, sz ? sz.w + 4 : 0),
      h: TOP_ROOM + selfRoom + boxH,
      anchor: TOP_ROOM + selfRoom + boxH / 2,
      top: 0,
      order: 0,
      preds: [],
      succs: [],
      boxW,
      boxH,
      ...(sz ? { self: { group: selfOf.get(s)!, w: sz.w, h: sz.h } } : {}),
    };
    stateNode[s] = nodes.length;
    nodes.push(node);
  }
  const chains: Chain[] = [];
  groups.forEach((g, gIdx) => {
    if (g.self) return;
    const [a, b] = g.back ? [g.to, g.from] : [g.from, g.to];
    const sa = layer[a] * 2;
    const sb = layer[b] * 2;
    const labelAt = g.back ? sb - 1 : sa + 1;
    const chain: number[] = [stateNode[a]];
    for (let sub = sa + 1; sub < sb; sub++) {
      if (sub === labelAt) {
        const sz = itemsSize(g.items);
        nodes.push({ kind: "label", sub, ref: gIdx, w: sz.w, h: sz.h, anchor: sz.h / 2, top: 0, order: 0, preds: [], succs: [] });
      } else {
        nodes.push({ kind: "dummy", sub, ref: gIdx, w: 0, h: 2, anchor: 1, top: 0, order: 0, preds: [], succs: [] });
      }
      chain.push(nodes.length - 1);
    }
    chain.push(stateNode[b]);
    for (let i = 1; i < chain.length; i++) {
      nodes[chain[i - 1]].succs.push(chain[i]);
      nodes[chain[i]].preds.push(chain[i - 1]);
    }
    chains.push({ group: gIdx, nodes: chain });
  });

  // Order inside a sub-column: barycentre of the neighbours, down and up (the terminal's sweeps, over more passes).
  const subs: number[][] = Array.from({ length: Math.max(1, nSubs) }, () => []);
  nodes.forEach((nd, i) => subs[nd.sub].push(i));
  const setOrder = () => subs.forEach((col) => col.forEach((v, i) => (nodes[v].order = i)));
  setOrder();
  const startNode = stateNode[start];
  const sweep = (s: number, near: (v: number) => number[]) => {
    const key = new Map(
      subs[s].map((v) => {
        const ns = near(v);
        return [v, ns.length ? ns.reduce((acc, x) => acc + nodes[x].order, 0) / ns.length : Number.POSITIVE_INFINITY] as [number, number];
      })
    );
    const was = new Map(subs[s].map((v, i) => [v, i]));
    subs[s].sort((a, b) => {
      if (s === 0 && (a === startNode || b === startNode)) return a === startNode ? -1 : 1;
      const ka = key.get(a)!;
      const kb = key.get(b)!;
      if (ka !== kb) return ka === Number.POSITIVE_INFINITY ? 1 : kb === Number.POSITIVE_INFINITY ? -1 : ka - kb;
      return was.get(a)! - was.get(b)!;
    });
    subs[s].forEach((v, i) => (nodes[v].order = i));
  };
  for (let pass = 0; pass < 4; pass++) {
    for (let s = 1; s < nSubs; s++) sweep(s, (v) => nodes[v].preds);
    for (let s = nSubs - 2; s >= 0; s--) sweep(s, (v) => nodes[v].succs);
  }
  for (let s = 1; s < nSubs; s++) sweep(s, (v) => nodes[v].preds);

  // Heights: each sub-column stacked in order, then pulled level with its neighbours, order kept.
  for (const col of subs) {
    let y = 0;
    for (const v of col) {
      nodes[v].top = y;
      y += nodes[v].h + ROW_SEP;
    }
  }
  const anchorY = (v: number) => nodes[v].top + nodes[v].anchor;
  const place = (col: number[]) => {
    type Block = { items: number[]; offs: number[]; sum: number; count: number; height: number; pos: number };
    const blocks: Block[] = [];
    for (const v of col) {
      const nd = nodes[v];
      const near = [...nd.preds, ...nd.succs];
      const want = near.length ? near.reduce((acc, x) => acc + anchorY(x), 0) / near.length - nd.anchor : nd.top;
      let b: Block = { items: [v], offs: [0], sum: want, count: 1, height: nd.h, pos: want };
      while (blocks.length) {
        const prev = blocks[blocks.length - 1];
        if (prev.pos + prev.height + ROW_SEP <= b.pos) break;
        blocks.pop();
        const shift = prev.height + ROW_SEP;
        b = {
          items: [...prev.items, ...b.items],
          offs: [...prev.offs, ...b.offs.map((o) => o + shift)],
          sum: prev.sum + b.sum - b.count * shift,
          count: prev.count + b.count,
          height: shift + b.height,
          pos: 0,
        };
        b.pos = b.sum / b.count;
      }
      blocks.push(b);
    }
    for (const b of blocks) b.items.forEach((v, i) => (nodes[v].top = b.pos + b.offs[i]));
  };
  for (let round = 0; round < 8; round++) {
    for (let s = 0; s < nSubs; s++) place(subs[s]);
    for (let s = nSubs - 1; s >= 0; s--) place(subs[s]);
  }
  const minTop = Math.min(0, ...nodes.map((nd) => nd.top));
  const maxBottom = Math.max(0, ...nodes.map((nd) => nd.top + nd.h)) - minTop;

  // Columns, left to right.
  const colW = subs.map((col) => Math.max(0, ...col.map((v) => nodes[v].w)));
  const colX: number[] = [];
  let x = LEAD;
  for (let s = 0; s < colW.length; s++) {
    colX.push(x);
    x += colW[s] + (s < colW.length - 1 ? COL_GAP : 0);
  }
  const width = x + MACHINE_PAD;
  const height = maxBottom + MACHINE_PAD;
  const top = (v: number) => nodes[v].top - minTop;
  const left = (v: number) => colX[nodes[v].sub] + (colW[nodes[v].sub] - nodes[v].w) / 2;
  const boxOf = (v: number) => {
    const nd = nodes[v];
    const bx = nd.self ? left(v) : left(v) + (nd.w - nd.boxW!) / 2;
    return { x: bx, y: top(v) + nd.h - nd.boxH!, w: nd.boxW!, h: nd.boxH! };
  };
  const midY = (v: number) => top(v) + nodes[v].anchor;

  // Ports: where each chain leaves or meets a box, spread down its side in the order of the other end.
  const portY = new Map<string, number>();
  for (let s = 0; s < states.length; s++) {
    const v = stateNode[s];
    const box = boxOf(v);
    for (const side of ["r", "l"] as const) {
      const ends = chains
        .map((ch, i) => ({ ch, i }))
        .filter(({ ch }) => (side === "r" ? ch.nodes[0] === v : ch.nodes[ch.nodes.length - 1] === v))
        .map(({ ch, i }) => ({ i, other: midY(side === "r" ? ch.nodes[1] : ch.nodes[ch.nodes.length - 2]) }))
        .sort((a, b) => a.other - b.other || a.i - b.i);
      ends.forEach((e, k) => portY.set(`${e.i}${side}`, box.y + (box.h * (k + 1)) / (ends.length + 1)));
    }
  }

  // Drawing.
  const out: string[] = [];
  const lineClass = (g: Group) => `e ${g.style === "planned" ? "pl" : g.style === "removed" ? "rm" : "bu"}`;
  const strokeOf = (g: Group) => (g.style === "planned" && g.color ? ` stroke="${g.color}"` : "");
  const fillOf = (g: Group) => (g.style === "planned" && g.color ? g.color : g.style === "removed" ? C.dim : C.line);
  const arrow = (tipX: number, y: number, dir: 1 | -1, fill: string) =>
    `<path class="ah" d="M${n(tipX)} ${n(y)}L${n(tipX - dir * 7)} ${n(y - 3.5)}L${n(tipX - dir * 7)} ${n(y + 3.5)}Z" fill="${fill}"/>`;

  chains.forEach((ch, i) => {
    const g = groups[ch.group];
    const d: string[] = [];
    const first = boxOf(ch.nodes[0]);
    const last = boxOf(ch.nodes[ch.nodes.length - 1]);
    const y0 = portY.get(`${i}r`)!;
    const y1 = portY.get(`${i}l`)!;
    // From the first box's right side, through every slot, to the last box's left side.
    let px = first.x + first.w + (g.back ? 7 : 0);
    let py = y0;
    d.push(`M${n(px)} ${n(py)}`);
    const colRight = (v: number) => colX[nodes[v].sub] + colW[nodes[v].sub];
    d.push(`H${n(colRight(ch.nodes[0]))}`);
    px = colRight(ch.nodes[0]);
    for (let k = 1; k < ch.nodes.length; k++) {
      const v = ch.nodes[k];
      const isLast = k === ch.nodes.length - 1;
      const inX = colX[nodes[v].sub];
      const inY = isLast ? y1 : midY(v);
      const dx = (inX - px) / 2;
      if (Math.abs(inY - py) < 0.05) d.push(`H${n(inX)}`);
      else d.push(`C${n(px + dx)} ${n(py)} ${n(inX - dx)} ${n(inY)} ${n(inX)} ${n(inY)}`);
      if (isLast) {
        d.push(`H${n(last.x - (g.back ? 0 : 7))}`);
        break;
      }
      const nd = nodes[v];
      if (nd.kind === "label") {
        const lx = left(v);
        d.push(`H${n(lx)}M${n(lx + nd.w)} ${n(inY)}`);
      }
      d.push(`H${n(colRight(v))}`);
      px = colRight(v);
      py = inY;
    }
    out.push(`<path class="${lineClass(g)}"${strokeOf(g)} d="${d.join("")}"/>`);
    if (g.back) out.push(arrow(first.x + first.w, y0, -1, fillOf(g)));
    else out.push(arrow(last.x, y1, 1, fillOf(g)));
  });

  // Labels.
  const drawItems = (items: Item[], lx: number, ty: number, color: string | undefined) => {
    let y = ty + 2;
    for (const it of items) {
      const cls = it.style === "removed" ? "lb rm" : "lb";
      const fill = it.style === "planned" && color ? ` fill="${color}"` : "";
      out.push(`<g><title>${esc(it.full)}</title>`);
      it.lines.forEach((line, k) => {
        const by = y + LINE_H * (k + 1) - 3.5;
        out.push(`<text class="${cls}"${fill} x="${n(lx + 4)}" y="${n(by)}">${esc(line)}</text>`);
        if (it.style === "removed") out.push(`<path class="st" d="M${n(lx + 4)} ${n(by - 3.5)}h${n(textW(line, LABEL_SIZE))}"/>`);
        if (k === 0 && it.badges.length) out.push(badges(it.badges, lx + 4 + textW(line, LABEL_SIZE) + 5, by - 4));
      });
      y += LINE_H * it.lines.length;
      for (const line of it.was ?? []) {
        out.push(`<text class="lb was" x="${n(lx + 4)}" y="${n(y + LINE_H - 3.5)}">${esc(line)}</text>`);
        y += LINE_H;
      }
      out.push(`</g>`);
      y += 3;
    }
  };
  nodes.forEach((nd, v) => {
    if (nd.kind !== "label") return;
    const g = groups[nd.ref];
    drawItems(g.items, left(v), top(v), g.color);
  });

  // States.
  for (let s = 0; s < states.length; s++) {
    const v = stateNode[s];
    const st = states[s];
    const b = boxOf(v);
    const cls = `bx ${st.style === "planned" ? "pl" : st.style === "removed" ? "rm" : "bu"}`;
    const stroke = st.style === "planned" && st.color ? ` stroke="${st.color}"` : "";
    out.push(`<g><title>${esc(st.name)}${st.final ? " (final)" : ""}${s === start ? " (start)" : ""}</title>`);
    out.push(`<rect class="${cls}"${stroke} x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="6"/>`);
    if (st.final) out.push(`<rect class="fin"${stroke} x="${n(b.x + 3)}" y="${n(b.y + 3)}" width="${n(b.w - 6)}" height="${n(b.h - 6)}" rx="4"/>`);
    const ty = b.y + b.h / 2 + 4;
    out.push(`<text class="nm${st.style === "removed" ? " rm" : ""}" x="${n(b.x + b.w / 2)}" y="${n(ty)}">${esc(st.shown)}</text>`);
    if (st.style === "removed") {
      const tw = textW(st.shown, NAME_SIZE);
      out.push(`<path class="st" d="M${n(b.x + b.w / 2 - tw / 2)} ${n(ty - 4)}h${n(tw)}"/>`);
    }
    out.push(`</g>`);
    if (st.badges.length) out.push(badges(st.badges, b.x + b.w - 6 - badgesW(st.badges), b.y));
    if (s === start) {
      const ly = b.y + b.h / 2;
      out.push(`<circle class="st0" cx="${n(b.x - LEAD + 8)}" cy="${n(ly)}" r="4.5"/>`);
      out.push(`<path class="e bu" d="M${n(b.x - LEAD + 12)} ${n(ly)}H${n(b.x - 7)}"/>`);
      out.push(arrow(b.x, ly, 1, C.line));
    }
    const nd = nodes[v];
    if (nd.self) {
      const g = groups[nd.self.group];
      const items = selfItems.get(s)!;
      const x1 = b.x + 12;
      const x2 = b.x + 32;
      out.push(
        `<path class="${lineClass(g)}"${strokeOf(g)} d="M${n(x1)} ${n(b.y)}C${n(x1)} ${n(b.y - 20)} ${n(x2)} ${n(b.y - 20)} ${n(x2)} ${n(b.y - 7)}"/>`
      );
      out.push(`<path class="ah" d="M${n(x2)} ${n(b.y)}L${n(x2 - 3.5)} ${n(b.y - 7)}L${n(x2 + 3.5)} ${n(b.y - 7)}Z" fill="${fillOf(g)}"/>`);
      drawItems(items, b.x, b.y - 18 - nd.self.h, g.color);
    }
  }
  return { w: width, h: height, svg: out.join("") };
}

/** Numbered squares, each a link to its row in the legend. `y` is the squares' middle. */
function badges(bs: Badge[], x: number, y: number): string {
  const out: string[] = [];
  let at = x;
  for (const b of bs) {
    const w = badgeW(b.n);
    out.push(
      `<a href="#t${b.n}"><g class="bd ${stateClass(b.state)}"><title>${esc(clean(b.ref))} · ${esc(clean(b.state))} · ${t(b.title)}</title>` +
        `<rect x="${n(at)}" y="${n(y - BADGE_H / 2)}" width="${n(w)}" height="${BADGE_H}" rx="2"/>` +
        `<text x="${n(at + w / 2)}" y="${n(y + 3.5)}">${b.n}</text></g></a>`
    );
    at += w + BADGE_GAP;
  }
  return out.join("");
}

// ── packing ─────────────────────────────────────────────────────────────────

interface Box {
  w: number;
  h: number;
}

/** The whole picture is packed to about this many times as wide as tall. */
const ASPECT = 1.6;

/** Shelves left to right, in order, no wider than `width` (else a width for a picture ASPECT times as wide as tall). */
function shelves<T extends Box>(
  items: T[],
  gapX: number,
  gapY: number,
  width?: number
): { rows: Array<{ items: T[]; y: number; h: number; w: number }>; w: number; h: number } {
  const area = items.reduce((s, it) => s + (it.w + gapX) * (it.h + gapY), 0);
  const widest = Math.max(0, ...items.map((it) => it.w));
  const target = Math.max(widest, width ?? Math.sqrt(area * ASPECT));
  const rows: Array<{ items: T[]; y: number; h: number; w: number }> = [];
  let row: (typeof rows)[number] | undefined;
  let y = 0;
  for (const it of items) {
    if (!row || row.w + gapX + it.w > target + 0.5) {
      if (row) y += row.h + gapY;
      row = { items: [], y, h: 0, w: -gapX };
      rows.push(row);
    }
    row.items.push(it);
    row.w += gapX + it.w;
    row.h = Math.max(row.h, it.h);
  }
  const w = Math.max(0, ...rows.map((r) => r.w));
  const h = rows.length ? rows[rows.length - 1].y + rows[rows.length - 1].h : 0;
  return { rows, w, h };
}

interface MachineBlock extends Box {
  m: MachineView;
  laid: Laid;
}

interface RegionBlock extends Box {
  name: string;
  machines: MachineBlock[];
  inner: ReturnType<typeof shelves<MachineBlock>>;
}

function machineTitle(m: MachineView): string {
  const name = clean(m.composed.machine) || "(unnamed)";
  return cut(name, 60);
}

// ── the page ────────────────────────────────────────────────────────────────

const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;

function css(): string {
  const states = Object.keys(STATE_RGB)
    .map((s) => `.s-${s} rect{fill:${stateColor(s)}}.chip.s-${s}{color:${stateColor(s)}}.chip.s-${s} i{background:${stateColor(s)}}`)
    .join("");
  return [
    `:root{color-scheme:dark}`,
    `*{box-sizing:border-box}`,
    `html,body{margin:0;background:${C.page};color:${C.mid}}`,
    `body{font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;padding:28px 32px 48px}`,
    `.mono,code,svg text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace}`,
    `header{margin:0 0 20px}`,
    `h1{margin:0 0 4px;font-size:17px;font-weight:600;color:${C.bright}}`,
    `h1 .code{color:${C.dim};font-weight:400;margin-left:8px;font-size:13px}`,
    `.meta{color:${C.mid}}`,
    `.meta b{color:${C.bright};font-weight:600}`,
    `.meta .warn{color:${C.accent}}`,
    `.note{color:${C.dim}}`,
    `.canvas{overflow:auto;border:1px solid ${C.frame};border-radius:8px;background:${C.page};padding:16px;margin:0 0 28px}`,
    `.canvas>svg{display:block}`,
    `.rg{fill:${C.region};stroke:${C.frame};stroke-width:1}`,
    `.rt{fill:${C.mid};font-size:12px;font-weight:600;letter-spacing:.06em}`,
    `.mt{fill:${C.bright};font-size:12px;font-weight:600}`,
    `.mn{fill:${C.dim};font-size:11px}`,
    `.bx{fill:${C.box};stroke:${C.mid};stroke-width:1}`,
    `.bx.pl{stroke-dasharray:4 3;fill:${C.region}}`,
    `.bx.rm{fill:none;stroke:${C.frame};stroke-dasharray:2 3}`,
    `.fin{fill:none;stroke:${C.mid};stroke-width:1}`,
    `.nm{fill:${C.bright};font-size:${NAME_SIZE}px;text-anchor:middle}`,
    `.nm.rm{fill:${C.dim}}`,
    `.e{fill:none;stroke-width:1.25}`,
    `.e.bu{stroke:${C.line}}`,
    `.e.pl{stroke-dasharray:5 4;stroke-width:1.5}`,
    `.e.rm{stroke:${C.frame};stroke-dasharray:2 3}`,
    `.lb{fill:${C.mid};font-size:${LABEL_SIZE}px}`,
    `.lb.rm,.lb.was{fill:${C.dim}}`,
    `.st{stroke:${C.dim};stroke-width:1}`,
    `.st0{fill:${C.bright}}`,
    `.bd rect{fill:${C.mid}}`,
    `.bd text{fill:${C.page};font-size:10px;font-weight:700;text-anchor:middle}`,
    `a:hover .bd rect,a:focus .bd rect{stroke:${C.bright};stroke-width:1.5}`,
    states,
    `h2{font-size:12px;font-weight:600;letter-spacing:.06em;color:${C.mid};margin:0 0 10px}`,
    `h2.warn{color:${C.accent}}`,
    `.collisions{margin:0 0 24px;padding:0;list-style:none}`,
    `.collisions li{padding:8px 12px;border-left:2px solid ${C.accent};background:${C.region};margin:0 0 6px;color:${C.bright}}`,
    `.collisions .why{color:${C.mid};display:block}`,
    `table{border-collapse:collapse;width:100%}`,
    `th{text-align:left;font-weight:500;color:${C.dim};padding:6px 10px;border-bottom:1px solid ${C.frame}}`,
    `td{vertical-align:top;padding:7px 10px;border-bottom:1px solid ${C.frame}}`,
    `tr:target td{background:${C.box}}`,
    `td.ref{color:${C.bright};white-space:nowrap}`,
    `td.title{color:${C.bright}}`,
    `.acct{display:block}`,
    `.prob{display:block;color:${C.accent}}`,
    `.num{display:inline-block;min-width:20px;height:18px;padding:0 4px;border-radius:2px;color:${C.page};font-weight:700;font-size:11px;line-height:18px;text-align:center;background:${C.mid}}`,
    Object.keys(STATE_RGB).map((s) => `.num.s-${s}{background:${stateColor(s)}}`).join(""),
    `.chip{white-space:nowrap}`,
    `.chip i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;background:${C.mid}}`,
    `.key{display:flex;flex-wrap:wrap;gap:6px 20px;margin:0 0 14px;color:${C.dim};font-size:12px}`,
    `.key span{display:inline-flex;align-items:center;white-space:nowrap}`,
    `.key svg{display:inline-block;flex:none;margin-right:6px}`,
    `footer{margin-top:28px;color:${C.dim};font-size:12px}`,
  ].join("\n");
}

/** How the drawing reads: one line of small samples, drawn the way the chart draws them. */
function keyLine(): string {
  const sample = (svg: string, w: number, text: string) =>
    `<span><svg width="${w}" height="14" viewBox="0 0 ${w} 14" aria-hidden="true">${svg}</svg>${esc(text)}</span>`;
  return [
    `<div class="key">`,
    sample(`<path class="e bu" d="M1 7H26"/><path d="M33 7L26 3.5L26 10.5Z" fill="${C.line}"/>`, 34, "built"),
    sample(`<path class="e pl" stroke="${C.mid}" d="M1 7H26"/><path d="M33 7L26 3.5L26 10.5Z" fill="${C.mid}"/>`, 34, "planned by an open ticket, in its state's colour"),
    sample(`<path class="e rm" d="M1 7H33"/>`, 34, "removed by an open ticket"),
    sample(`<circle class="st0" cx="5" cy="7" r="4"/><path class="e bu" d="M9 7H22"/>`, 24, "start"),
    sample(`<rect class="bx bu" x="1" y="1" width="26" height="12" rx="3"/><rect class="fin" x="3" y="3" width="22" height="8" rx="2"/>`, 28, "final"),
    `</div>`,
  ].join("");
}

/**
 * The whole app chart as one HTML document. Pure: no file, network, clock or
 * environment access. The same view and meta give the same bytes.
 */
export function renderChartHtml(view: AppView, meta: ChartHtmlMeta): string {
  const numbered = numberTickets(view);
  const tickets = [...numbered.values()];
  const open = tickets.filter((x) => x.open).length;
  const machinesCount = view.regions.reduce((s, r) => s + r.machines.length, 0);

  // Machines laid out, packed into their regions, the regions packed into rows, all to one width.
  const laidOut = view.regions
    .filter((r) => r.machines.length)
    .map((r) => ({
      r,
      machines: r.machines.map((m): MachineBlock => {
        const laid = layMachine(m, numbered);
        const title = machineTitle(m);
        const note = m.built ? "" : "not built yet";
        const titleW = textW(title, 12) + (note ? 10 + textW(note, 11) : 0);
        return { m, laid, w: Math.max(laid.w, titleW + LEAD), h: laid.h + MACHINE_TITLE };
      }),
    }));
  const all = laidOut.flatMap((x) => x.machines);
  const area = all.reduce((s, mb) => s + (mb.w + GAP_X) * (mb.h + GAP_Y), 0);
  const innerW = Math.max(0, ...all.map((mb) => mb.w), Math.sqrt(area * ASPECT) - 2 * REGION_PAD);
  const regions: RegionBlock[] = laidOut.map(({ r, machines }) => {
    const inner = shelves(machines, GAP_X, GAP_Y, innerW);
    const name = cut(clean(r.region) || "(no region)", 60);
    return {
      name,
      machines,
      inner,
      w: Math.max(inner.w, textW(name, 12) * 1.1) + 2 * REGION_PAD,
      h: inner.h + REGION_TITLE + REGION_PAD,
    };
  });
  const page = shelves(regions, REGION_GAP, REGION_GAP, innerW + 2 * REGION_PAD);
  // Every row as wide as the widest, its last region taking the rest; every region as tall as its row.
  const pageW = page.w;
  for (const row of page.rows) {
    for (const r of row.items) r.h = row.h;
    const lastR = row.items[row.items.length - 1];
    if (lastR) lastR.w += pageW - row.w;
  }

  const svg: string[] = [];
  for (const row of page.rows) {
    let rx = 0;
    for (const r of row.items) {
      svg.push(`<g transform="translate(${n(rx)} ${n(row.y)})">`);
      svg.push(`<rect class="rg" x="0.5" y="0.5" width="${n(r.w - 1)}" height="${n(r.h - 1)}" rx="8"/>`);
      svg.push(`<text class="rt" x="${REGION_PAD}" y="20">${esc(r.name)}</text>`);
      for (const mrow of r.inner.rows) {
        let mx = REGION_PAD;
        for (const mb of mrow.items) {
          const title = machineTitle(mb.m);
          svg.push(`<g transform="translate(${n(mx)} ${n(REGION_TITLE + mrow.y)})">`);
          svg.push(`<text class="mt" x="0" y="13">${esc(title)}</text>`);
          if (!mb.m.built) svg.push(`<text class="mn" x="${n(textW(title, 12) + 10)}" y="13">not built yet</text>`);
          svg.push(`<g transform="translate(0 ${MACHINE_TITLE})">${mb.laid.svg}</g>`);
          svg.push(`</g>`);
          mx += mb.w + GAP_X;
        }
      }
      svg.push(`</g>`);
      rx += r.w + REGION_GAP;
    }
  }
  const W = Math.ceil(pageW);
  const H = Math.ceil(page.h);

  const collisions = view.collisions;
  const out: string[] = [];
  out.push(`<!doctype html>`);
  out.push(`<html lang="en"><head><meta charset="utf-8">`);
  out.push(`<meta name="viewport" content="width=device-width, initial-scale=1">`);
  out.push(`<meta name="referrer" content="no-referrer">`);
  out.push(`<title>App chart · ${t(meta.board) || t(meta.code)}</title>`);
  out.push(`<style>\n${css()}\n</style></head><body>`);
  out.push(`<header>`);
  out.push(`<h1>App chart of ${t(meta.board) || t(meta.code)}<span class="code mono">${t(meta.code)}</span></h1>`);
  const counts = [
    plural(view.regions.length, "region"),
    plural(machinesCount, "machine"),
    plural(open, "open ticket"),
  ];
  out.push(
    `<div class="meta">Written ${t(meta.writtenAt)} · ${counts.map((s) => `<b>${esc(s)}</b>`).join(" · ")} · ` +
      `${collisions.length ? `<b class="warn">${esc(plural(collisions.length, "collision"))}</b>` : "<b>no collisions</b>"}</div>`
  );
  out.push(
    `<div class="note">A snapshot of the board when it was written; it does not update. ` +
      `Solid lines are built, dashed lines are what open tickets plan, and each number is a ticket in the list below.</div>`
  );
  out.push(`</header>`);

  if (W > 0 && H > 0) {
    out.push(`<div class="canvas">`);
    out.push(keyLine());
    out.push(`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="App chart">${svg.join("")}</svg>`);
    out.push(`</div>`);
  } else {
    out.push(`<p class="note">The app chart holds no machines yet. A finished ticket whose result states a Statechart: block adds one.</p>`);
  }

  if (collisions.length) {
    out.push(`<h2 class="warn">COLLISIONS</h2><ul class="collisions">`);
    for (const c of collisions) out.push(collisionItem(c, numbered));
    out.push(`</ul>`);
  }

  if (tickets.length) {
    out.push(`<h2>TICKETS</h2><table><thead><tr><th>#</th><th>Ticket</th><th>State</th><th>Title</th><th>What it does to the app</th></tr></thead><tbody>`);
    for (const tk of tickets) {
      const accounts = tk.accounts
        .map((a) => `<span class="acct">${t(a.summary)}</span>${a.problems.slice(0, 3).map((p) => `<span class="prob">${t(p)}</span>`).join("")}`)
        .join("");
      out.push(
        `<tr id="t${tk.n}"><td><span class="num mono ${stateClass(tk.state)}">${tk.n}</span></td>` +
          `<td class="ref mono">${t(tk.ref)}</td>` +
          `<td><span class="chip ${stateClass(tk.state)}"><i></i>${t(tk.state)}</span></td>` +
          `<td class="title">${t(tk.title) || `<span class="note">(no title)</span>`}</td>` +
          `<td>${accounts}</td></tr>`
      );
    }
    out.push(`</tbody></table>`);
  } else {
    out.push(`<p class="note">No ticket on the board changes the app chart.</p>`);
  }
  out.push(`<footer>Written by tandem-mcp chart --html from board ${t(meta.code)}. Nothing on this page is live.</footer>`);
  out.push(`</body></html>`);
  return `${out.join("\n")}\n`;
}

function collisionItem(c: ChartCollision, numbered: Map<string, Numbered>): string {
  const num = (ref: string) => {
    const tk = numbered.get(ref);
    return tk ? `<a href="#t${tk.n}"><span class="num mono ${stateClass(tk.state)}">${tk.n}</span></a> ` : "";
  };
  return (
    `<li>${num(c.a.ref)}<span class="mono">${t(c.a.ref)}</span> and ${num(c.b.ref)}<span class="mono">${t(c.b.ref)}</span> ` +
    `disagree in ${t(c.machine)} about <span class="mono">${t(c.from)}</span> on <span class="mono">${t(c.event)}</span>` +
    `<span class="why">${t(c.message)}</span></li>`
  );
}

// ── writing it ──────────────────────────────────────────────────────────────

/**
 * Write the document and return the file's absolute path. With no `file`, a
 * new file in the system temp dir, readable by its owner only, named for the
 * board's code.
 */
export function writeChartHtml(view: AppView, meta: ChartHtmlMeta, file?: string): string {
  const html = renderChartHtml(view, meta);
  if (file) {
    const at = path.resolve(file);
    fs.writeFileSync(at, html, { mode: 0o600 });
    return at;
  }
  const code = meta.code.replace(/[^A-Za-z0-9]/g, "").slice(0, 16) || "board";
  for (;;) {
    const at = path.join(os.tmpdir(), `tandem-chart-${code}-${crypto.randomBytes(4).toString("hex")}.html`);
    try {
      fs.writeFileSync(at, html, { mode: 0o600, flag: "wx" });
      return at;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * Open a file with the platform's opener (`open` on macOS, `xdg-open`
 * elsewhere), detached. Resolves with nothing when the opener started, or a
 * one-line reason when it could not.
 */
export function openChartFile(file: string, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const cmd = platform === "darwin" ? "open" : "xdg-open";
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, [file], { stdio: "ignore", detached: true });
      child.once("error", (e) => resolve(`could not open it with ${cmd}: ${e.message}`));
      child.once("spawn", () => {
        child.unref();
        resolve(undefined);
      });
    } catch (e) {
      resolve(`could not open it with ${cmd}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
}
