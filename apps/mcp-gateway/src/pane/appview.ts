/**
 * The app chart in the pane (`c`): the board's machines, grouped in regions,
 * each drawn as a diagram (chartdraw.ts) with the open and recently finished
 * tickets that change it marked on it by number, and a legend of those
 * tickets under it. docs/PANE.md "The app chart" is the reference.
 *
 * THE READS. Opening the view reads the `App chart` tab, one request (the
 * scoped notes endpoint doc_read uses). The tickets cost nothing more: the
 * board read already holds every task's body and result, and a row keeps them
 * when either says "statechart" (state.ts `chartText`). The screen reads the
 * tab again after a board read while the view is open; nothing is read while
 * it is closed, and there is no timer.
 *
 * NUMBERS. Every ticket in the view gets one number, by ticket order, the same
 * on every machine. A state or transition shows one number: the selected
 * ticket's when it is one of them, else the lowest, with `+` when more tickets
 * touch it. The legend is the complete record.
 *
 * STYLES. Built is drawn solid; what an open ticket adds or changes is dashed
 * (`planned`); what an open ticket removes is dim with `×` (`removed`). The
 * number takes the ticket's state colour; with a legend row selected, the
 * other tickets' numbers are dim. Two open tickets that disagree about one
 * transition put both numbers on it, `2·3`, in the failed tone.
 *
 * Pure but for `loadAppChart`: the read in, lines out.
 */
import fs from "node:fs";
import path from "node:path";

import {
  appChartProblemLines,
  appView,
  gatewayAppChartIO,
  isOpenTicket,
  readAppChart,
  ticketCharts,
  type AppChartGateway,
  type BoardTicket,
  type MachineView,
  type StoredAppChart,
  type TicketOnMachine,
} from "../appchart.js";
import { builtVerdict, pairStatecharts, type AppTransition, type ChartCollision, type Statechart, type StatechartDiff, type StatechartTransition } from "../statechart.js";
import { drawStatechart, shortChart, shortLine, type ChartDrawing, type ChartMark, type ChartStyle } from "./chartdraw.js";
import type { ApproveOptions } from "./approve.js";
import { createTaskFromPane, type ComposeOutcome } from "./compose.js";
import { docLine, wrapText } from "./docs.js";
import { boardModel, everyBoardTicket, heading, plural, renderTicketView, screenHead, standingOf, ticketRefOf, type BoardModel } from "./render.js";
import type { PaneState, PaneTicket, PaneTicketError, PaneTicketRow } from "./state.js";
import { STATE_TONE, fit, padTo, painter, stateChip, visibleWidth, type Color, type Paint, type Tone } from "./theme.js";

// ── the read ────────────────────────────────────────────────────────────────

/** What reading the tab returned. */
export type AppChartRead = { ok: true; chart: StoredAppChart } | { ok: false; why: string };

/** One request: the tab's notes through the scoped endpoint. Never throws. */
export async function loadAppChart(gateway: AppChartGateway): Promise<AppChartRead> {
  try {
    return { ok: true, chart: await readAppChart(gatewayAppChartIO(gateway), { cheap: true }) };
  } catch (err) {
    return { ok: false, why: docLine(err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

// ── the model ───────────────────────────────────────────────────────────────

/** A finished ticket stays on the chart this long after it finished. */
export const RECENT_MS = 24 * 60 * 60 * 1000;

const fold = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const refNumber = (ref: string) => {
  const m = /(\d+)$/.exec(ref);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};

/**
 * The tickets the view composes, oldest first: every open ticket whose body or
 * result says "statechart", and every done one that finished within RECENT_MS
 * of `at` (one with no update time counts as recent).
 */
export function chartTickets(rows: PaneTicketRow[], at?: number): { tickets: BoardTicket[]; rowOf: Map<string, PaneTicketRow> } {
  const recent = (r: PaneTicketRow) => {
    const t = Date.parse(r.chartText?.updatedAt ?? "");
    return at === undefined || !Number.isFinite(t) || at - t <= RECENT_MS;
  };
  const picked = rows
    .filter((r) => r.chartText && (isOpenTicket(r.state) || (r.state === "done" && recent(r))))
    .sort((a, b) => refNumber(ticketRefOf(a)) - refNumber(ticketRefOf(b)));
  const rowOf = new Map(picked.map((r) => [ticketRefOf(r), r] as const));
  const tickets = picked.map((r) => ({
    ref: ticketRefOf(r),
    state: r.state,
    title: r.title,
    ...(r.chartText?.body ? { body: r.chartText.body } : {}),
    ...(r.chartText?.result ? { result: r.chartText.result } : {}),
  }));
  return { tickets, rowOf };
}

/** One numbered ticket on one machine, as the legend lists it. */
export type LegendEntry = {
  num: number;
  ref: string;
  /** The task's id, for opening it in full. */
  id?: string;
  state: string;
  /** The word the legend shows for `state`, as the Board says it (render.ts `standingOf`): an approved ticket is `ready`, or `waits on TDM-n`. */
  shown: string;
  title: string;
  open: boolean;
  on: TicketOnMachine;
  /** One line: what it does to this machine. */
  summary: string;
  /** Indexes into the drawn chart's transitions it touches, and the states. */
  transitions: number[];
  states: string[];
  /**
   * A finished ticket's plan against what it says it built, for this machine
   * (statechart.ts `builtVerdict`): `differs`, or `not_stated` when the result
   * states no chart for it (its plan is then drawn as not built). Absent: it
   * planned nothing here, or built it as planned.
   */
  verdict?: "differs" | "not_stated";
  /** With `differs`: the planned chart against the built one. */
  diff?: StatechartDiff;
};

/** What one drawn state or transition carries: the tickets that touch it, by ref in number order, and how it is drawn. */
export type Touch = {
  refs: string[];
  style: ChartStyle;
  collision?: [string, string];
  /** In only one of the selected ticket's plan and build (the flip): drawn in the accent. */
  accent?: boolean;
};

export type MachineModel = {
  view: MachineView;
  /** What is drawn: the composed machine, then the transitions and states open tickets remove. */
  chart: Statechart;
  transitions: Touch[];
  states: Record<string, Touch>;
  legend: LegendEntry[];
  collisions: ChartCollision[];
};

export type AppModel = {
  exists: boolean;
  regions: { region: string; key: string; machines: MachineModel[] }[];
  /** Every machine, regions in order. */
  machines: MachineModel[];
  collisions: ChartCollision[];
  /** Every ticket in the view, by ref: its number. */
  numbers: Map<string, number>;
  rowOf: Map<string, PaneTicketRow>;
  /** What the tab's notes themselves get wrong, as lines. */
  problems: string[];
  /** Open tickets in the view. */
  open: number;
};

const uniq = <T>(xs: T[]) => [...new Set(xs)];

function machineModel(mv: MachineView, numbers: Map<string, number>, rowOf: Map<string, PaneTicketRow>, collisions: ChartCollision[]): MachineModel {
  const c = mv.composed;
  const drawn: AppTransition[] = [...c.transitions, ...c.removed];
  const gone = c.removedStates.filter((s) => !c.states.some((x) => fold(x) === fold(s)));
  const chart: Statechart = {
    name: mv.label,
    line: c.line,
    ...(c.start !== undefined ? { start: c.start } : {}),
    states: [...c.states, ...gone],
    final: c.final,
    transitions: drawn,
    problems: [],
  };
  const inView = new Set(mv.tickets.map((t) => t.ref));
  const open = new Set(mv.tickets.filter((t) => t.open).map((t) => t.ref));
  const byNum = (a: string, b: string) => (numbers.get(a) ?? 0) - (numbers.get(b) ?? 0);

  const transitions: Touch[] = drawn.map((t, i) => {
    const refs = uniq(t.marks.map((m) => m.ref).filter((r) => inView.has(r))).sort(byNum);
    const planned = t.marks.some((m) => open.has(m.ref) && m.kind !== "removed");
    return { refs, style: i >= c.transitions.length ? "removed" : planned ? "planned" : "built" };
  });
  const states: Record<string, Touch> = {};
  for (const s of chart.states) {
    const marks = c.stateMarks[s] ?? [];
    const refs = marks.map((m) => m.ref).filter((r) => inView.has(r));
    const removed = gone.includes(s);
    const planned = marks.some((m) => open.has(m.ref) && (m.kind === "added" || m.kind === "renamed"));
    states[s] = { refs, style: removed ? "removed" : planned ? "planned" : "built" };
  }
  // A finished ticket's marks are kept on transitions only: a state every line of which it added is a state it added.
  for (const t of mv.tickets.filter((x) => !x.open)) {
    for (const s of c.states) {
      const touching = c.transitions.filter((x) => fold(x.from) === fold(s) || fold(x.to) === fold(s));
      if (touching.length && touching.every((x) => x.marks.some((m) => m.ref === t.ref && m.kind === "added"))) states[s].refs.push(t.ref);
    }
  }
  for (const s of Object.values(states)) s.refs = uniq(s.refs).sort(byNum);

  const mine = collisions.filter((x) => x.key === mv.key);
  for (const x of mine) {
    const hit = (i: number) => fold(drawn[i].from) === fold(x.from) && fold(drawn[i].event) === fold(x.event);
    let at = drawn.findIndex((_, i) => i < c.transitions.length && hit(i));
    if (at < 0) at = drawn.findIndex((_, i) => hit(i));
    if (at >= 0) transitions[at].collision = [x.a.ref, x.b.ref];
  }

  const legend: LegendEntry[] = mv.tickets
    .filter((t) => numbers.has(t.ref))
    .map((t) => {
      const row = rowOf.get(t.ref);
      const touched = transitions.flatMap((x, i) => (x.refs.includes(t.ref) ? [i] : []));
      const touchedStates = Object.entries(states).flatMap(([s, x]) => (x.refs.includes(t.ref) ? [s] : []));
      // A finished ticket composed as not built (its result states no chart) is open only to the composition.
      const state = row?.state ?? t.state;
      const finished = !isOpenTicket(state);
      const pairing = finished && t.planned ? pairStatecharts([t.planned], t.built ? [t.built] : []) : undefined;
      const verdict = pairing ? builtVerdict(pairing) : undefined;
      return {
        num: numbers.get(t.ref)!,
        ref: t.ref,
        ...(row ? { id: row.id } : {}),
        state,
        shown: standingOf({ state, ...(row?.waits ? { waits: row.waits } : {}) }).word,
        title: docLine(t.title ?? row?.title) || "(no title)",
        open: !finished,
        on: t,
        summary: summaryOf(t, touched.length, verdict),
        transitions: touched,
        states: touchedStates,
        ...(verdict === "differs" || verdict === "not_stated" ? { verdict } : {}),
        ...(verdict === "differs" && pairing?.pairs[0].diff ? { diff: pairing.pairs[0].diff } : {}),
      };
    })
    .sort((a, b) => a.num - b.num);
  return { view: mv, chart, transitions, states, legend, collisions: mine };
}

function summaryOf(t: TicketOnMachine, touched: number, verdict?: string): string {
  if (verdict === "not_stated") return "its chart is drawn as not built: the app chart was not updated for it";
  if (t.open) {
    if (t.change) return docLine(t.change.summary);
    const bad = t.planned?.problems.find((p) => p.level === "error");
    return bad ? `not applied: line ${bad.line} of its chart: ${docLine(bad.message)}` : "not applied";
  }
  return touched ? `done; ${plural(touched, "transition")} of the built machine name it` : "done; the built machine does not name it";
}

/** The app chart with the board's tickets on it, numbered. `at`: what "recently finished" is measured from (ms). */
export function appModel(stored: StoredAppChart, rows: PaneTicketRow[], at?: number): AppModel {
  const { tickets, rowOf } = chartTickets(rows, at);
  // A done ticket that planned charts and whose result states none never updated the app chart: its plan is composed as not built.
  const unbuilt = (t: BoardTicket) => {
    if (isOpenTicket(t.state)) return false;
    const c = ticketCharts(t.body, t.result);
    return c.planned.length > 0 && c.built.length === 0;
  };
  const view = appView(stored, tickets.map((t) => (unbuilt(t) ? { ...t, state: "proposed" } : t)), { recent: 20 });
  const shown = new Set(view.regions.flatMap((r) => r.machines.flatMap((m) => m.tickets.map((t) => t.ref))));
  const numbers = new Map(tickets.filter((t) => shown.has(t.ref)).map((t, i) => [t.ref, i + 1] as const));
  const regions = view.regions.map((r) => ({ region: r.region, key: r.key, machines: r.machines.map((m) => machineModel(m, numbers, rowOf, view.collisions)) }));
  return {
    exists: stored.exists,
    regions,
    machines: regions.flatMap((r) => r.machines),
    collisions: view.collisions,
    numbers,
    rowOf,
    problems: appChartProblemLines(stored),
    open: tickets.filter((t) => isOpenTicket(t.state) && shown.has(t.ref)).length,
  };
}

/** Finished tickets on the chart that built something other than their plan, and that stated no built chart. Each ticket once. */
export function verdictCounts(model: AppModel): { differs: number; notStated: number } {
  const seen = new Map<string, string>();
  for (const m of model.machines) for (const e of m.legend) if (e.verdict && seen.get(e.ref) !== "differs") seen.set(e.ref, e.verdict);
  const all = [...seen.values()];
  return { differs: all.filter((v) => v === "differs").length, notStated: all.filter((v) => v === "not_stated").length };
}

let lastModel: { stored: StoredAppChart; rows: PaneTicketRow[]; at?: number; model: AppModel } | undefined;

/** `appModel` for the read and the board on screen; the same inputs give the same model without working it out again. */
export function appModelOf(read: AppChartRead | undefined, board: BoardModel, at?: number): AppModel | undefined {
  if (!read?.ok) return undefined;
  const rows = everyBoardTicket(board);
  const l = lastModel;
  if (l && l.stored === read.chart && l.at === at && l.rows.length === rows.length && l.rows.every((r, i) => r === rows[i])) return l.model;
  const model = appModel(read.chart, rows, at);
  lastModel = { stored: read.chart, rows, at, model };
  return model;
}

// ── marks ───────────────────────────────────────────────────────────────────

/** The one number a state or transition shows, by the rule above. */
export function markerText(refs: string[], numbers: Map<string, number>, selected?: string): string | undefined {
  if (!refs.length) return undefined;
  const first = selected && refs.includes(selected) ? selected : refs[0];
  return `${numbers.get(first) ?? "?"}${refs.length > 1 ? "+" : ""}`;
}

function markOf(x: Touch, numbers: Map<string, number>, stateOf: (ref: string) => string, selected?: string): ChartMark | undefined {
  if (x.accent) return { marker: markerText(x.refs, numbers, selected) ?? "", tone: "accent", style: x.style };
  if (x.collision) {
    const [a, b] = x.collision.map((r) => numbers.get(r) ?? 0);
    const both = `${a}·${b}`;
    return { marker: both.length <= 3 ? both : `${Math.min(a, b)}!`, tone: "failed", style: x.style };
  }
  const marker = markerText(x.refs, numbers, selected);
  if (!marker) return x.style === "built" ? undefined : { style: x.style };
  const first = selected && x.refs.includes(selected) ? selected : x.refs[0];
  const tone: Tone = selected && !x.refs.includes(selected) ? "dim" : (STATE_TONE[stateOf(first)] ?? "mid");
  return { marker, tone, style: x.style };
}

/** The marks chartdraw takes, for one machine, with `selected` (a ref) highlighted and the others dim. */
export function machineMarks(m: MachineModel, numbers: Map<string, number>, selected?: string): { states: Record<string, ChartMark>; transitions: (ChartMark | undefined)[] } {
  const stateOf = (ref: string) => m.legend.find((e) => e.ref === ref)?.state ?? "";
  const states: Record<string, ChartMark> = {};
  for (const [s, x] of Object.entries(m.states)) {
    const mk = markOf(x, numbers, stateOf, selected);
    if (mk) states[s] = mk;
  }
  return { states, transitions: m.transitions.map((x) => markOf(x, numbers, stateOf, selected)) };
}

const GLYPH: Record<ChartStyle, string> = { built: " ", building: "╍", planned: "┄", removed: "×" };

/**
 * A machine as an indented list that keeps the marks: what the view draws when
 * the diagram does not fit (chartdraw's own list form drops them). One line
 * per state (start first), its transitions under it; `┄` before what is
 * planned, `×` before what is removed, the number after.
 */
export function markedList(chart: Statechart, marks: { states: Record<string, ChartMark>; transitions: (ChartMark | undefined)[] }, width: number, paint: Paint): string[] {
  const order = uniq([...(chart.start !== undefined ? [chart.start] : []), ...chart.states, ...chart.transitions.flatMap((t) => [t.from, t.to])]);
  const final = new Set(chart.final.map(fold));
  const num = (mk: ChartMark | undefined) => (mk?.marker ? `  ${paint(mk.tone ?? "mid", `(${mk.marker})`)}` : "");
  const style = (mk: ChartMark | undefined): ChartStyle => mk?.style ?? "built";
  const out: string[] = [];
  for (const s of order) {
    const mk = marks.states[s];
    const tags = [...(s === chart.start ? ["start"] : []), ...(final.has(fold(s)) ? ["final"] : [])];
    const name = docLine(s);
    out.push(fit(`${GLYPH[style(mk)]} ${style(mk) === "removed" ? paint("dim", name) : paint("bold", name)}${tags.length ? paint("dim", `  (${tags.join(", ")})`) : ""}${num(mk)}`, width));
    chart.transitions.forEach((t, i) => {
      if (fold(t.from) !== fold(s)) return;
      const tm = marks.transitions[i];
      const text = `${docLine(t.event)}${t.guard ? ` [${docLine(t.guard)}]` : ""} → ${docLine(t.to)}`;
      out.push(fit(`   ${GLYPH[style(tm)]} ${style(tm) === "removed" ? paint("dim", text) : text}${num(tm)}`, width));
    });
  }
  return out;
}

/** One machine drawn at `width`: the diagram with its marks, or the marked list under chartdraw's one-line reason. */
export function drawMachine(m: MachineModel, numbers: Map<string, number>, o: { width: number; color?: Color; selected?: string; side?: "planned" | "built" }): ChartDrawing {
  const e = o.selected ? m.legend.find((x) => x.ref === o.selected) : undefined;
  const shown = e?.verdict === "differs" && e.diff ? compared(m, e, o.side ?? "built") : m;
  const marks = machineMarks(shown, numbers, o.selected);
  const d = drawStatechart(shown.chart, { width: o.width, ...(o.color ? { color: o.color } : {}), ...marks });
  if (d.form === "diagram") return d;
  const paint = painter(o.color);
  const lines = [fit(paint("dim", d.reason ?? "Drawn as a list."), o.width), ...markedList(shown.chart, marks, o.width, paint)];
  return { ...d, lines, height: lines.length };
}

const tkey = (t: Pick<StatechartTransition, "from" | "to" | "event" | "guard">) => JSON.stringify([fold(t.from), fold(t.event), fold(t.guard), fold(t.to)]);

/**
 * A machine with a finished ticket that built something other than its plan,
 * as built (`built`: the machine as the app chart holds it, the transitions
 * only the build has in the accent) or as planned (`planned`: the transitions
 * only the build added taken out, the ones only the plan has put in, dashed,
 * in the accent). Transitions the build changed rather than added stay.
 */
export function compared(m: MachineModel, e: LegendEntry, side: "planned" | "built"): MachineModel {
  const diff = e.diff!;
  const onlyBuilt = new Set(diff.onlyBuilt.map(tkey));
  if (side === "built") {
    const builtOnly = new Set(diff.statesOnlyBuilt.map(fold));
    const states = Object.fromEntries(Object.entries(m.states).map(([s, x]) => [s, builtOnly.has(fold(s)) ? { ...x, refs: x.refs.includes(e.ref) ? x.refs : [e.ref, ...x.refs], accent: true } : x]));
    return { ...m, states, transitions: m.transitions.map((x, i) => (onlyBuilt.has(tkey(m.chart.transitions[i])) ? { ...x, refs: x.refs.includes(e.ref) ? x.refs : [e.ref, ...x.refs], accent: true } : x)) };
  }
  const keep = m.chart.transitions.map((t, i) => {
    const mine = (t as AppTransition).marks?.filter((x) => x.ref === e.ref).pop();
    return !(onlyBuilt.has(tkey(t)) && mine?.kind === "added") ? i : -1;
  }).filter((i) => i >= 0);
  const have = new Set(keep.map((i) => tkey(m.chart.transitions[i])));
  const extra = diff.onlyPlanned.filter((t) => !have.has(tkey(t)));
  const transitions: StatechartTransition[] = [...keep.map((i) => m.chart.transitions[i]), ...extra.map((t) => ({ ...t, marks: [] }))];
  const touched = new Set(transitions.flatMap((t) => [fold(t.from), fold(t.to)]));
  const names = [...new Set([...m.chart.states, ...extra.flatMap((t) => [t.from, t.to])])].filter((s) => touched.has(fold(s)) || fold(s) === fold(m.chart.start));
  const states: Record<string, Touch> = {};
  for (const s of names) states[s] = m.states[s] ?? { refs: [e.ref], style: "planned", accent: true };
  return {
    ...m,
    chart: { ...m.chart, states: names, transitions, final: m.chart.final.filter((s) => touched.has(fold(s))) },
    transitions: [...keep.map((i) => m.transitions[i]), ...extra.map((): Touch => ({ refs: [e.ref], style: "planned", accent: true }))],
    states,
  };
}

// ── the view ────────────────────────────────────────────────────────────────

/** Where the keys act: the machines list, the legend, or the diagram's scroll. */
export type AppChartFocus = "machines" | "legend" | "diagram";

/** The app chart as the live screen holds it (keys.ts `ui.appChart`). */
export type AppChartView = {
  /** What reading the tab returned; absent while it is read. */
  read?: AppChartRead;
  /** When it was read (ms): what "recently finished" is measured from. */
  at?: number;
  /** The selected machine, by key; absent: the first. */
  machine?: string;
  /** The selected legend ticket, by ref; absent: the first. */
  ticket?: string;
  focus: AppChartFocus;
  /** Lines the diagram is scrolled. */
  scroll: number;
  /** A legend ticket open in full (Enter), by id, and its scroll. */
  open?: { id: string; scroll: number };
  /** `f` on a ticket that built differently: the diagram shows what it planned instead of what it built. */
  flip?: boolean;
};

/** The selected machine: the one `view.machine` names, else the first. */
export function selectedMachine(model: AppModel | undefined, view: Pick<AppChartView, "machine">): MachineModel | undefined {
  if (!model) return undefined;
  return model.machines.find((m) => m.view.key === view.machine) ?? model.machines[0];
}

/** The selected legend entry of the selected machine: the one `view.ticket` names, else the first. */
export function selectedEntry(m: MachineModel | undefined, view: Pick<AppChartView, "ticket">): LegendEntry | undefined {
  if (!m) return undefined;
  return m.legend.find((e) => e.ref === view.ticket) ?? m.legend[0];
}

export type AppChartOptions = {
  width: number;
  /** Rows above the footer. Absent: as many as it needs. */
  height?: number;
  color?: Color;
  frames?: boolean;
  feed?: "live" | "polling";
  now?: number;
  /** What reading the ticket open in full returned. */
  ticket?: PaneTicket | PaneTicketError;
  /** Filled in: how far the diagram (or an open ticket) can scroll. */
  layout?: { appScrollMax?: number };
};

/** From this many columns the machines list sits beside the diagram; under it, a one-line picker above. */
export const APP_SIDE_MIN = 110;

/** The key hint under the view. */
export function appChartHint(view: AppChartView, width = Infinity, entry?: LegendEntry): string {
  const flip = entry?.verdict === "differs" ? [view.flip ? "f as built" : "f as the ticket says"] : [];
  const parts = view.open
    ? ["j/k scroll", "M move", "esc chart", "q quit"]
    : !view.read?.ok
      ? ["esc close", "q quit"]
      : !view.read.chart.exists
        ? ["S start it", "esc close", "q quit"]
      : view.focus === "machines"
        ? ["j/k machine", "tab tickets", "o html", "esc close", "q quit"]
        : view.focus === "legend"
          ? ["j/k ticket", ...flip, "enter open", "M move", "h/l machine", "tab diagram", "esc close", "q quit"]
          : ["j/k scroll", "h/l machine", "tab machines", "esc close", "q quit"];
  const hint = parts.join(" · ");
  return visibleWidth(hint) > width ? parts.filter((p) => p !== "q quit").join(" · ") : hint;
}

/** What the view says on a board with no App chart tab. */
export const NO_CHART_LINE = "No app chart yet. S files tasks that chart what is already built.";

/** The one line saying how each style reads, colour or not. */
export const STYLE_LINE = "solid built · ┄ dashed not built yet · × removed · (n) ticket";
/** The same for a plan's machines, where what a ticket adds is drawn by how far that ticket is. */
export const PLAN_STYLE_LINE = "solid built · ╍ being built · ┄ dashed not built yet · × removed · (n) the epic's ticket";

const say = (text: string, width: number, paint: Paint, tone?: Tone) => wrapText(text, Math.max(1, width - 2)).map((l) => fit(`  ${tone ? paint(tone, l) : l}`, width));

const boardCache = new WeakMap<PaneState, BoardModel>();
/** Every ticket on the board as the view reads them (render.ts `boardModel`), once per state. */
function boardOf(state: PaneState): BoardModel {
  let b = boardCache.get(state);
  if (!b) {
    b = boardModel(state);
    boardCache.set(state, b);
  }
  return b;
}

/** The model for what is on screen: the tab read and the board's tickets. */
export const appModelFor = (state: PaneState | null, view: AppChartView): AppModel | undefined => (state ? appModelOf(view.read, boardOf(state), view.at) : undefined);

/** The legend ticket the keys act on: the selected one while the legend has the focus. */
export function focusedEntry(state: PaneState | null, view: AppChartView): LegendEntry | undefined {
  if (view.focus !== "legend") return undefined;
  return selectedEntry(selectedMachine(appModelFor(state, view), view), view);
}

/** The view over the whole screen above the footer. */
export function renderAppChart(state: PaneState | null, view: AppChartView, opts: AppChartOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color);
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const head = screenHead(state, opts);
  const model = appModelFor(state, view);
  if (opts.layout) opts.layout.appScrollMax = 0;
  if (view.open && model) return renderOpenTicket(head, model, view, opts).slice(0, h ?? Infinity);

  const verdicts = model ? verdictCounts(model) : { differs: 0, notStated: 0 };
  const facts = model
    ? [
        model.machines.length ? plural(model.machines.length, "machine") : "",
        model.open ? plural(model.open, "open ticket") : "",
        model.collisions.length ? paint("failed", plural(model.collisions.length, "collision")) : "",
        verdicts.differs ? paint("accent", `${verdicts.differs} built differently`) : "",
        verdicts.notStated ? paint("accent", `${verdicts.notStated} not stated`) : "",
      ]
        .filter(Boolean)
        .join(paint("dim", " · "))
    : "";
  const top = [head, "", fit(heading("App chart", facts, true, paint), width)];
  const done = (body: string[]) => [...top, ...body].slice(0, h ?? Infinity);
  if (!view.read) return done(say("reading the app chart…", width, paint, "dim"));
  if (!view.read.ok) return done(say(`Could not read the app chart: ${view.read.why || "the server did not answer"}. Esc closes this view.`, width, paint, "yellow"));
  if (!model) return done(say("reading the board…", width, paint, "dim"));
  if (!model.machines.length) return done([...say(model.exists ? "The App chart tab holds no machines yet." : NO_CHART_LINE, width, paint, "dim"), ...problemLines(model, width, paint)]);

  // No tab yet, but open tickets plan machines: those, under the one line.
  const problems = [...(model.exists ? [] : say(NO_CHART_LINE, width, paint, "dim")), ...problemLines(model, width, paint)];
  const inner = h === undefined ? undefined : Math.max(1, h - top.length - problems.length);
  const m = selectedMachine(model, view)!;
  const entry = view.focus === "legend" ? selectedEntry(m, view) : undefined;
  const draw = (w: number) =>
    drawMachine(m, model.numbers, { width: w, ...(opts.color ? { color: opts.color } : {}), ...(entry ? { selected: entry.ref } : {}), side: view.flip ? "planned" : "built" });
  const listW = Math.max(20, Math.min(30, Math.max(0, ...model.machines.map((x) => visibleWidth(docLine(x.view.composed.machine) || "(unnamed)") + 10))));
  const gap = 3;
  const rightW = width - listW - gap;
  // The diagram is the point: beside the list when it fits there as a diagram, else the whole width under a one-line picker.
  let drawing = width >= APP_SIDE_MIN ? draw(rightW) : undefined;
  if (!drawing || drawing.form === "list") {
    const wide = draw(width);
    if (!drawing || wide.form === "diagram") {
      const picker = pickerLine(model, m, view, width, paint, wide);
      const pane = machinePane(model, m, view, width, inner === undefined ? undefined : Math.max(1, inner - 1), opts, paint, wide, entry, false);
      return done([...problems, picker, ...pane]);
    }
  }
  const left = machineList(model, m, view, listW, inner, paint);
  const right = machinePane(model, m, view, rightW, inner, opts, paint, drawing, entry, true);
  const body: string[] = [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) body.push(`${padTo(fit(left[i] ?? "", listW), listW)}${" ".repeat(gap)}${fit(right[i] ?? "", rightW)}`.trimEnd());
  return done([...problems, ...body]);
}

/** The tab's own problems: a count and the first two, never hidden. */
function problemLines(model: AppModel, width: number, paint: Paint): string[] {
  if (!model.problems.length) return [];
  const more = model.problems.length > 2 ? paint("dim", `  (${model.problems.length - 2} more: tdmcli chart --check)`) : "";
  return [
    fit(`  ${paint("yellow", `${plural(model.problems.length, "problem")} in the App chart tab`)}${more}`, width),
    ...model.problems.slice(0, 2).map((p) => fit(`    ${paint("dim", docLine(p))}`, width)),
  ];
}

/** Open tickets on a machine, and whether two of them collide there. */
const machineFacts = (m: MachineModel) => ({ open: m.legend.filter((e) => e.open).length, clash: m.collisions.length > 0 });

/** The narrow screen's picker: `‹ checkout / payment ›  2 of 4`, its counts after. */
function pickerLine(model: AppModel, m: MachineModel, view: AppChartView, width: number, paint: Paint, drawing: ChartDrawing): string {
  const at = model.machines.indexOf(m);
  const f = machineFacts(m);
  const focused = view.focus === "machines" || view.focus === "diagram";
  const arrows = (s: string) => paint(focused ? "accent" : "dim", s);
  const facts = [`${at + 1} of ${model.machines.length}`, ...builtFacts(m, drawing), f.open ? plural(f.open, "open ticket") : "", f.clash ? paint("failed", "collision") : ""].filter(Boolean).join(paint("dim", " · "));
  return fit(`${focused ? paint("cyan", "▸ ") : "  "}${arrows("‹")} ${paint("bold", docLine(m.view.label))} ${arrows("›")}  ${paint("dim", facts)}`, width);
}

/** The wide screen's list: each region a heading, each machine a row with its open tickets and a collision mark. */
function machineList(model: AppModel, m: MachineModel, view: AppChartView, width: number, room: number | undefined, paint: Paint): string[] {
  const focused = view.focus === "machines";
  const lines: string[] = [fit(heading("Machines", "", focused, paint), width)];
  let at = 0;
  for (const r of model.regions) {
    lines.push(fit(`  ${paint("dim", docLine(r.region))}`, width));
    for (const x of r.machines) {
      const sel = x === m;
      if (sel) at = lines.length;
      const f = machineFacts(x);
      const right = `${f.clash ? paint("failed", "!") : " "} ${f.open ? paint("mid", String(f.open)) : paint("dim", "·")}`;
      const name = docLine(x.view.composed.machine) || "(unnamed)";
      const left = `  ${sel ? paint(focused ? "cyan" : "dim", "› ") : "  "}${sel ? paint("bold", name) : name}`;
      const rw = visibleWidth(right);
      lines.push(`${padTo(fit(left, width - rw - 1), width - rw)}${right}`);
    }
  }
  if (room === undefined || lines.length <= room) return lines;
  const start = Math.max(1, Math.min(lines.length - room + 1, at - Math.floor(room / 2)));
  return [lines[0], ...lines.slice(start, start + room - 1)];
}

/** The selected machine: its title, the diagram (scrolled when tall), the legend with the selected ticket's detail, the style line. */
function machinePane(
  model: AppModel,
  m: MachineModel,
  view: AppChartView,
  width: number,
  room: number | undefined,
  opts: AppChartOptions,
  paint: Paint,
  drawing: ChartDrawing,
  entry: LegendEntry | undefined,
  titled: boolean
): string[] {
  const title = titled ? [fit(heading(docLine(m.view.label), builtFacts(m, drawing).join(" · "), view.focus === "diagram", paint), width)] : [];
  const legend = legendLines(model, m, entry, width, paint, !!view.flip);
  const style = fit(`  ${paint("dim", STYLE_LINE)}`, width);
  if (room === undefined) return [...title, ...drawing.lines.map((l) => fit(l, width)), "", ...legend, style];

  // The diagram keeps at least 8 rows (or all it has); the legend takes what is left, and is cut first.
  const chrome = title.length + 2; // the title, the blank under the diagram, the style line
  const legendRoom = Math.max(0, Math.min(legend.length, room - chrome - Math.min(drawing.height, 8)));
  const shownLegend = cutLegend(legend, legendRoom, paint, width);
  const diagramRoom = Math.max(1, room - chrome - shownLegend.length);
  let diagram = drawing.lines;
  if (drawing.height > diagramRoom) {
    const max = Math.max(0, drawing.height - (diagramRoom - 1));
    if (opts.layout) opts.layout.appScrollMax = max;
    const scroll = Math.max(0, Math.min(max, view.scroll));
    const window = drawing.lines.slice(scroll, scroll + diagramRoom - 1);
    const below = drawing.height - scroll - window.length;
    const where = [scroll ? `↑ ${scroll} above` : "", below ? `↓ ${below} below` : "", view.focus === "diagram" ? "j/k scroll" : "tab to scroll"].filter(Boolean).join(" · ");
    diagram = [...window, fit(`  ${paint(view.focus === "diagram" ? "accent" : "dim", where)}`, width)];
  }
  return [...title, ...diagram.map((l) => fit(l, width)), "", ...shownLegend, style].slice(0, room);
}

/** What is built of a machine, and how it is drawn. */
const builtFacts = (m: MachineModel, drawing: ChartDrawing) => [
  m.view.built ? `${plural(m.view.built.states.length, "state")} built` : "not built yet",
  ...(drawing.form === "list" ? ["drawn as a list"] : []),
];

/** A legend cut to `room` lines, the last saying how many were left out. */
function cutLegend(lines: string[], room: number, paint: Paint, width: number): string[] {
  if (lines.length <= room) return lines;
  if (room <= 0) return [];
  return [...lines.slice(0, room - 1), fit(`  ${paint("dim", `… ${lines.length - room + 1} more lines`)}`, width)];
}

/** Lines of the selected ticket's detail at most. */
const DETAIL_LINES = 6;

/**
 * The legend: a line per collision at the top, then one entry per numbered
 * ticket (its number, ref, state, title, and what it does here, on a second
 * line when it does not fit the first), and under the selected one exactly
 * what it adds, changes and removes.
 */
function legendLines(model: AppModel, m: MachineModel, entry: LegendEntry | undefined, width: number, paint: Paint, flip = false): string[] {
  const focused = !!entry;
  const out: string[] = [fit(heading("Tickets", "", focused, paint), width)];
  if (!m.legend.length) return [...out, fit(`  ${paint("dim", "no open ticket changes this machine")}`, width)];
  for (const x of m.collisions) {
    const a = model.numbers.get(x.a.ref) ?? 0;
    const b = model.numbers.get(x.b.ref) ?? 0;
    out.push(...wrapText(`${a}·${b} collide: ${docLine(x.message)}`, Math.max(1, width - 4)).slice(0, 2).map((l, i) => fit(`  ${i ? "  " : ""}${paint("failed", l)}`, width)));
  }
  const numW = Math.max(...m.legend.map((e) => String(e.num).length)) + 2;
  const refW = Math.max(...m.legend.map((e) => visibleWidth(e.ref)));
  for (const e of m.legend) {
    const sel = e === entry;
    const tone: Tone = focused && !sel ? "dim" : (STATE_TONE[e.state] ?? "mid");
    const lead = `${sel ? paint("cyan", "› ") : "  "}${paint(tone, padTo(`(${e.num})`, numW))} ${paint(sel ? "bold" : "mid", padTo(e.ref, refW))}  ${stateChip(e.state, paint, e.shown)}  `;
    const title = `${sel ? paint("bold", e.title) : e.title}${e.verdict ? `  ${paint("accent", e.verdict === "differs" ? "built differently" : "built chart not stated")}` : ""}`;
    // The selected one says it item by item instead.
    const detail = sel ? detailLines(m, e, width, paint, flip) : [];
    const one = `${lead}${title}  ${paint("dim", e.summary)}`;
    const hang = 2 + numW + 1;
    if (detail.length) out.push(fit(`${lead}${title}`, width), ...detail);
    else if (visibleWidth(one) <= width) out.push(one);
    else out.push(fit(`${lead}${title}`, width), ...wrapText(e.summary, Math.max(8, width - hang)).slice(0, 3).map((l) => fit(`${" ".repeat(hang)}${paint("dim", l)}`, width)));
  }
  return out;
}

const arrowText = (t: { from: string; to: string; event: string; guard?: string }) =>
  `${docLine(t.from)} -> ${docLine(t.to)} : ${docLine(t.event)}${t.guard ? ` [${docLine(t.guard)}]` : ""}`;

/** What a legend ticket does to its machine, item by item, every label in full (a label the diagram cut reads whole here). */
export function detailItems(m: MachineModel, e: LegendEntry): { verb: string; text: string }[] {
  const items: { verb: string; text: string }[] = [];
  if (e.verdict === "differs" && e.diff) {
    for (const t of e.diff.onlyBuilt) items.push({ verb: "built, not in the ticket", text: arrowText(t) });
    for (const t of e.diff.onlyPlanned) items.push({ verb: "in the ticket, not built", text: arrowText(t) });
    for (const s of e.diff.statesOnlyBuilt) items.push({ verb: "state built only", text: docLine(s) });
    for (const s of e.diff.statesOnlyPlanned) items.push({ verb: "state in the ticket only", text: docLine(s) });
    return items;
  }
  const c = e.on.change;
  if (c) {
    for (const s of c.addedStates) items.push({ verb: "adds state", text: docLine(s) });
    for (const t of c.added) items.push({ verb: "adds", text: arrowText(t) });
    for (const x of c.changed) items.push({ verb: "changes", text: `${arrowText(x.transition)}  (was -> ${docLine(x.was.to)}${x.was.guard ? ` [${docLine(x.was.guard)}]` : ""})` });
    for (const t of c.removed) items.push({ verb: "removes", text: arrowText(t) });
    for (const s of c.removedStates) items.push({ verb: "drops state", text: docLine(s) });
    for (const r of c.renamed) items.push({ verb: "renames", text: `${docLine(r.from)} to ${docLine(r.to)}` });
    for (const p of c.problems) items.push({ verb: p.level, text: `line ${p.line}: ${docLine(p.message)}` });
    return items;
  }
  if (e.open) {
    for (const p of e.on.planned?.problems ?? []) items.push({ verb: p.level, text: `line ${p.line}: ${docLine(p.message)}` });
    return items;
  }
  for (const i of e.transitions) {
    const t = m.chart.transitions[i] as AppTransition;
    const mark = t.marks.filter((x) => x.ref === e.ref).pop();
    items.push({ verb: mark?.kind ?? "names", text: `${arrowText(t)}${mark?.was ? `  (was ${docLine(mark.was)})` : ""}` });
  }
  return items;
}

function detailLines(m: MachineModel, e: LegendEntry, width: number, paint: Paint, flip = false): string[] {
  const items = detailItems(m, e);
  const indent = 6;
  const verbW = Math.max(0, ...items.map((x) => x.verb.length)) + 2;
  const said =
    e.verdict === "differs"
      ? [fit(`${" ".repeat(indent)}${paint("accent", flip ? "drawn as the ticket says · f draws it as built" : "drawn as built · f draws it as the ticket says")}`, width)]
      : [];
  const out = items.slice(0, DETAIL_LINES).map((x) => {
    const tone: Tone = x.verb === "error" ? "failed" : x.verb === "warning" ? "yellow" : x.verb.includes(" only") || x.verb.includes(", not ") ? "accent" : "dim";
    return fit(`${" ".repeat(indent)}${paint(tone, padTo(x.verb, verbW))}${x.text}`, width);
  });
  if (items.length > DETAIL_LINES) out.push(fit(`${" ".repeat(indent)}${paint("dim", `… ${items.length - DETAIL_LINES} more; enter opens the ticket`)}`, width));
  return [...said, ...out];
}

/** A legend ticket open in full: the ticket view, scrolled, under the header. */
function renderOpenTicket(head: string, model: AppModel, view: AppChartView, opts: AppChartOptions): string[] {
  const width = Math.floor(opts.width);
  const open = view.open!;
  const row = [...model.rowOf.values()].find((r) => r.id === open.id);
  const lines = renderTicketView(row, opts.ticket, { width, ...(opts.color ? { color: opts.color } : {}), ...(opts.now !== undefined ? { now: opts.now } : {}) }).map((l) => fit(l, width));
  const room = opts.height === undefined ? lines.length : Math.max(1, Math.floor(opts.height) - 2);
  const max = Math.max(0, lines.length - room);
  if (opts.layout) opts.layout.appScrollMax = max;
  const scroll = Math.max(0, Math.min(max, open.scroll));
  return [head, "", ...lines.slice(scroll, scroll + room)];
}

// ── a plan's machines (the plan view's HOW IT WILL BEHAVE) ──────────────────

/** A ticket of a plan, as the plan numbers it. */
export type PlanChartTicket = {
  num: number;
  ref: string;
  state: string;
  title: string;
  body?: string;
  /** While executing: who holds it, and for how many minutes. */
  holder?: string;
  minutesHeld?: number;
  /** When done: how the chart its completion note states compares with the one it planned (state.ts `builtOf`). */
  built?: "same" | "differs" | "not_stated";
};

/** How far a plan's tickets are with the transitions they add or change: how many there are, how many are built, how many an agent is building now. */
export type BuildProgress = { total: number; built: number; building: number };

/** `7 of 12 transitions built · 2 being built`; with nothing counted, nothing. */
export function progressWords(p: BuildProgress | undefined, short = false): string {
  if (!p?.total) return "";
  const built = short ? `${p.built}/${p.total} built` : `${p.built} of ${p.total} ${p.total === 1 ? "transition" : "transitions"} built`;
  return p.building ? `${built} · ${p.building} being built` : built;
}

/**
 * What a plan's ticket adds to a machine is drawn by how far that ticket is:
 * dashed while every ticket that touches it is still to be worked, the heavy
 * dash while an agent holds one of them, solid once all of them are done. A
 * ticket done with a note that states a different chart built what the app
 * chart now holds, not its plan: of what it touches, only what the app chart
 * has is solid, and the rest stays dashed. Changes `m` in place and counts its
 * transitions.
 */
function applyBuildProgress(m: MachineModel, ticketOf: (ref: string) => PlanChartTicket | undefined): BuildProgress {
  const stored = m.view.built;
  const storedLines = new Set((stored?.transitions ?? []).map(tkey));
  const storedStates = new Set((stored?.states ?? []).map(fold));
  const far = (x: Touch, inStored: boolean): ChartStyle => {
    const ts = x.refs.map(ticketOf);
    if (ts.some((t) => t?.state === "executing")) return "building";
    return ts.length > 0 && ts.every((t) => t?.state === "done" && (t.built !== "differs" || inStored)) ? "built" : "planned";
  };
  const progress: BuildProgress = { total: 0, built: 0, building: 0 };
  m.transitions.forEach((t, i) => {
    if (t.style === "removed" || !t.refs.length) return;
    if (t.style === "planned") t.style = far(t, storedLines.has(tkey(m.chart.transitions[i])));
    progress.total++;
    if (t.style === "built") progress.built++;
    else if (t.style === "building") progress.building++;
  });
  for (const [name, st] of Object.entries(m.states)) if (st.style === "planned" && st.refs.length) st.style = far(st, storedStates.has(fold(name)));
  return progress;
}

/** What a ticket's line under a machine says of how far it is; nothing while it waits. */
function buildStatus(t: PlanChartTicket | undefined): string {
  if (t?.state === "executing") return `being built${t.holder ? ` by ${docLine(t.holder)}` : ""}${t.minutesHeld !== undefined ? ` · ${Math.max(0, Math.round(t.minutesHeld))}m` : ""}`;
  if (t?.state !== "done") return "";
  return t.built === "not_stated" ? "done, no chart stated" : t.built === "differs" ? "done, its note states a different chart: dashed is in its ticket and not in the app chart" : "done";
}

const NO_CHART: StoredAppChart = { regions: [], problems: [], exists: false };

/**
 * A plan's machines apart: each one's key and its lines (drawn only when asked
 * for), the tickets whose chart has an error and so is in no machine, and the
 * line that says what the strokes mean. The plan view draws them all
 * (`planChartLines`); the main view draws one at a time (render.ts
 * `behaveSection`).
 */
export type PlanChartParts = {
  machines: {
    key: string;
    /** The machine's name. */
    label: string;
    lines: () => string[];
    /** The machine in short (chartdraw `shortChart`): one line per state with how far it is, in at most `rows` lines. */
    short: (o: { width: number; rows?: number }) => string[];
    /** The machine in short on one line (chartdraw `shortLine`): its states in order, the ones in motion kept, the rest counted. */
    line: (o: { width: number }) => string;
    progress: BuildProgress;
  }[];
  broken: { num: number; ref: string }[];
  style: string;
  /** Over every machine of the plan. */
  progress: BuildProgress;
};

/**
 * The machines a plan's tickets change, each drawn as the app chart view draws
 * it, scoped to the plan: what is built (`stored`, when it was read), the
 * plan's tickets composed on top in plan order and marked by the plan's own
 * numbers, then one line per ticket saying what it does there, and the
 * collisions between them. None when no ticket of the plan carries a chart.
 */
export function planChartParts(stored: StoredAppChart | undefined, tickets: PlanChartTicket[], o: { width: number; color?: Color }): PlanChartParts | undefined {
  const charted = tickets.filter((t) => t.body && /state[\s-]?chart/i.test(t.body));
  if (!charted.length) return undefined;
  const paint = painter(o.color);
  const width = Math.max(1, Math.floor(o.width));
  // Every plan ticket is composed as a change, whatever its state: the plan is what it will do.
  const view = appView(stored ?? NO_CHART, charted.map((t) => ({ ref: t.ref, state: "proposed", title: t.title, body: t.body })));
  const numbers = new Map(tickets.map((t) => [t.ref, t.num] as const));
  const byRef = new Map(tickets.map((t) => [t.ref, t] as const));
  const machines: PlanChartParts["machines"] = [];
  const total: BuildProgress = { total: 0, built: 0, building: 0 };
  for (const r of view.regions) {
    for (const mv of r.machines) {
      if (!mv.tickets.some((t) => t.open && numbers.has(t.ref))) continue;
      // The model is cheap and gives the count; the drawing is made only when the machine is the one shown.
      const m = machineModel(mv, numbers, new Map(), view.collisions);
      for (const e of m.legend) e.state = byRef.get(e.ref)?.state ?? e.state;
      const progress = applyBuildProgress(m, (ref) => byRef.get(ref));
      total.total += progress.total;
      total.built += progress.built;
      total.building += progress.building;
      machines.push({
        key: mv.key,
        label: docLine(mv.label),
        progress,
        short: (s) => shortChart(m.chart, { width: Math.max(1, Math.floor(s.width)), ...(s.rows !== undefined ? { rows: s.rows } : {}), ...(o.color ? { color: o.color } : {}), ...machineMarks(m, numbers) }),
        line: (s) => shortLine(m.chart, { width: Math.max(1, Math.floor(s.width)), ...(o.color ? { color: o.color } : {}), ...machineMarks(m, numbers) }),
        lines: () => {
          const d = drawMachine(m, numbers, { width, ...(o.color ? { color: o.color } : {}) });
          // How far the plan's tickets are with this machine leads its line; with nothing of theirs to count, what the app chart has of it.
          const [stored, ...how] = builtFacts(m, d);
          const count = progressWords(progress, true);
          // With a count, what the app chart already has of the machine follows it in other words, so "built" is said once.
          const had = count && m.view.built ? [`on ${plural(m.view.built.states.length, "state")} already built`] : [];
          const out = [fit(`${paint("bold", docLine(mv.label))}  ${paint("dim", [count || stored, ...had, ...how].join(" · "))}`, width)];
          out.push(...d.lines.map((l) => fit(l, width)));
          for (const x of m.collisions) out.push(...wrapText(`${numbers.get(x.a.ref)}·${numbers.get(x.b.ref)} collide: ${docLine(x.message)}`, Math.max(1, width - 2)).map((l, i) => fit(`${i ? "  " : ""}${paint("failed", l)}`, width)));
          for (const e of m.legend) {
            const lead = `(${e.num}) ${e.ref}  `;
            const status = buildStatus(byRef.get(e.ref));
            const lines = wrapText(status ? `${status} · ${e.summary}` : e.summary, Math.max(8, width - lead.length));
            // How far the ticket is leads its line, in its state's colour; what it does there follows, dim.
            const first = status && lines[0].startsWith(status) ? `${paint(STATE_TONE[e.state] ?? "mid", status)}${paint("dim", lines[0].slice(status.length))}` : paint("dim", lines[0]);
            out.push(fit(`${paint(STATE_TONE[e.state] ?? "mid", `(${e.num})`)} ${paint("mid", e.ref)}  ${first}`, width), ...lines.slice(1).map((l) => fit(`${" ".repeat(lead.length)}${paint("dim", l)}`, width)));
          }
          return out;
        },
      });
    }
  }
  // A chart with an error is not composed: its ticket is named rather than vanishing.
  const broken = charted.filter((t) => !view.regions.some((r) => r.machines.some((m) => m.tickets.some((x) => x.ref === t.ref && x.change)))).map((t) => ({ num: t.num, ref: t.ref }));
  if (!machines.length && !broken.length) return undefined;
  return { machines, broken, style: fit(paint("dim", PLAN_STYLE_LINE), width), progress: total };
}

/** Those machines as one list, a blank line between them, for the plan view; `machines` names them in order. */
export function planChartLines(stored: StoredAppChart | undefined, tickets: PlanChartTicket[], o: { width: number; color?: Color }): { lines: string[]; machines: string[]; progress: BuildProgress } | undefined {
  const parts = planChartParts(stored, tickets, o);
  if (!parts) return undefined;
  const paint = painter(o.color);
  const width = Math.max(1, Math.floor(o.width));
  // A ticket whose chart is not drawn says so, and where to read it: its entry in the plan's list.
  const notes = parts.broken.flatMap((t) => wrapText(`(${t.num}) ${t.ref}'s chart has an error, so it is not drawn here; its entry below shows it`, width).map((l, i) => fit(`${i ? "    " : ""}${paint("yellow", l)}`, width)));
  const lines = [...parts.machines.flatMap((m, i) => [...(i ? [""] : []), ...m.lines()]), ...notes, parts.style];
  return { lines, machines: parts.machines.map((m) => m.key), progress: parts.progress };
}

// ── starting an app chart for an app that already exists (`S`) ──────────────

/**
 * The brief each seeding ticket carries: what an agent with no other context
 * reads to chart one region of an app that already exists. `{region}` and
 * `{path}` are filled in per ticket. Its example is quoted behind `> ` so the
 * ticket itself carries no chart (the parser does not read a quoted line), and
 * test/pane-appview.test.ts parses that example with the real parser.
 */
export const APP_CHART_SEED_BRIEF = `Chart what is already built in the region "{region}" ({path}), so the board's app chart starts from the app as it is. Add no code and change no file.

Read the code for this region. Find each flow a user or another system drives: signing in, a checkout, an upload, a job that retries. Write one state machine per flow, of what the code does now.

Put the charts in your task_complete result, not in this ticket. They are BUILT charts: the result is what stores them in the app chart, as the region "{region}", with this ticket named as where they came from. Name each one "{region} / <flow>".

The format (docs/STATECHART.md), one line each:
- \`Statechart: {region} / <flow>\` starts a chart. Its lines go under it, indented two spaces, or the whole chart goes in a \`\`\` fence.
- \`start: <state>\` names the state it starts in.
- \`<from> -> <to> : <event>\` is a transition.
- \`<from> -> <to> : <event> [<guard>]\` is a transition taken only when the guard holds; it tells apart two transitions for one event.
- \`<state> [final]\` on its own line marks a state with no way out.
- \`# <text>\` is a comment, skipped.

Rules:
- Name a state by what is true in it (signed out, waiting for payment), an event by what happens (submit, payment declined).
- One machine per flow. A machine holds at most 40 states and 100 transitions; over 12 states or 30 transitions it is hard to read, so split it.
- One chart is applied only if it has at most 60 lines (transitions, removes and renames together); a longer one is skipped whole.
- Names hold no "->", ":" or square brackets.
- Every state is reached from the start state; a state with no way out is marked [final].
- What you could not determine from the code, write as a comment ("# not determined: what happens when the link expires") instead of guessing a transition.

An example, for a region "web":

> Statechart: web / sign in
>   start: signed out
>   signed out -> checking : submit [email and password filled]
>   checking -> signed in : accepted
>   checking -> signed out : rejected
>   signed in -> signed out : sign out
>   # not determined: whether a locked account has a state of its own

Write yours like that, without the "> " at the start of each line.

Done when the result states one built chart per flow this region drives, each named "{region} / <flow>", and none of them has a problem.
Check: \`tdmcli chart --check\``;

/** One region to chart: its name in the app chart (no slash), and the folder it covers. */
export type SeedRegion = { name: string; path: string };

/** The longest body a seeding ticket may have: the brief, filled in. */
export const SEED_BODY_MAX = 6000;

const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "docs", "doc", "test", "tests", "scripts", "vendor", "tmp", "bin", "target", "assets", "public", "static", "examples", "fixtures"]);

/** A region's name from a folder's: no slash (the app chart splits a machine's address at the first one). */
const regionName = (s: string) => docLine(s).replace(/\//g, "-").replace(/[:[\]]/g, " ").replace(/\s+/g, " ").trim();

const dirsIn = (dir: string): string[] => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
};

/** Whether `dir` is in a git checkout: a `.git` in it or above it. */
export function inRepo(dir: string): boolean {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/**
 * The regions a repo suggests: its top-level units, each directory under
 * `apps/` and `packages/`; else its top-level source folders (not docs, tests,
 * build output or dependencies). A name two units share gets its parent's in
 * front (`packages-shared`). Outside a repo: none.
 */
export function repoRegions(dir: string): SeedRegion[] {
  if (!inRepo(dir)) return [];
  const units = ["apps", "packages"].flatMap((top) => dirsIn(path.join(dir, top)).map((d) => ({ parent: top, dir: d, path: `${top}/${d}` })));
  const picked = units.length ? units : dirsIn(dir).filter((d) => !SKIP.has(d)).map((d) => ({ parent: "", dir: d, path: d }));
  const count = new Map<string, number>();
  for (const u of picked) count.set(u.dir, (count.get(u.dir) ?? 0) + 1);
  return picked.map((u) => ({ name: regionName((count.get(u.dir) ?? 0) > 1 && u.parent ? `${u.parent}-${u.dir}` : u.dir), path: u.path }));
}

/** The regions as the owner edits them: one per line, `name: folder`, after a few comment lines. */
export function regionsText(regions: SeedRegion[]): string {
  return [
    "# The regions of the app chart to start, one per line: a name, a colon, the folder it covers.",
    "# Each becomes one task for agents. Lines starting with # are left out; an empty list adds nothing.",
    ...regions.map((r) => `${r.name}: ${r.path}`),
    "",
  ].join("\n");
}

/** The regions from the owner's text: one per line, `name: folder` or a name alone (its folder is its name). Each name once. */
export function regionsOfText(text: string): SeedRegion[] {
  const out: SeedRegion[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf(":");
    const name = regionName(at < 0 ? line : line.slice(0, at));
    const where = docLine(at < 0 ? "" : line.slice(at + 1)) || name;
    if (name && !out.some((r) => r.name.toLowerCase() === name.toLowerCase())) out.push({ name, path: where });
  }
  return out;
}

/** The task one region becomes. */
export function seedDraft(r: SeedRegion): { title: string; body: string } {
  return { title: `Chart what is built: ${r.name}`, body: APP_CHART_SEED_BRIEF.replaceAll("{region}", r.name).replaceAll("{path}", r.path) };
}

/** What `y` will add, said before it is pressed. */
export function seedAct(regions: SeedRegion[]): string {
  return `Add ${plural(regions.length, "task")} for agents, one per region: ${regions.map((r) => r.name).join(", ")}`;
}

/** Add one task per region through the pane's add-a-task path (compose.ts), one after the other. Never throws. */
export async function seedAppChart(regions: SeedRegion[], opts: ApproveOptions, create: typeof createTaskFromPane = createTaskFromPane): Promise<ComposeOutcome[]> {
  const out: ComposeOutcome[] = [];
  for (const r of regions) {
    const o = await create(seedDraft(r), "agent", opts, { bodyMax: SEED_BODY_MAX, keepLines: true });
    out.push(o);
    // The first refusal (the terminal check, the server) would refuse the rest the same way.
    if (!o.created) break;
  }
  return out;
}

/** The footer after `y`. */
export function describeSeeded(regions: SeedRegion[], outs: ComposeOutcome[]): string {
  const made = outs.filter((o) => o.created);
  const refused = outs.find((o) => !o.created);
  const refs = made.map((o) => o.ref ?? `"${o.draft.title}"`).join(", ");
  const added = made.length ? `Added ${refs} for agents, one per region: each asks for that region's built charts.` : "";
  const why = refused ? `${made.length ? " Then stopped" : "Not added"}: ${refused.refused ?? "the server did not say why"}.${regions.length - made.length - 1 > 0 ? ` ${plural(regions.length - made.length - 1, "region")} not tried.` : ""}` : "";
  return `${added}${why}`.trim();
}
