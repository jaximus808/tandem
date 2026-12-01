/**
 * The app chart: what has been built, as state machines grouped in regions,
 * kept on the board as a document tab so every agent and the pane read the
 * same one. docs/STATECHART.md "The app chart" is the reference.
 *
 * The tab is named `App chart`. It holds one note per region:
 *
 *   ## checkout
 *
 *   ### payment
 *
 *   Last changed by TDM-7, TDM-3.
 *
 *   ```text
 *   Statechart: checkout / payment
 *   start: idle
 *   idle -> paying : pay  # TDM-3 added
 *   paying -> idle : declined  # TDM-3 added; TDM-7 changed (was -> failed)
 *   paid [final]
 *   ```
 *
 * The format is statechart.ts's; the `  # ...` at the end of a line is the
 * transition's provenance. What is written parses back to the same machines.
 *
 * Board access goes through an `AppChartIO` (the same scoped read doc_read
 * uses, the same note write doc_write uses), so everything else here is
 * testable without a server.
 */
import {
  applyChange,
  composeApp,
  machineAddress,
  pairStatecharts,
  parseStatecharts,
  toMachine,
  type AppliedChange,
  type AppMachine,
  type AppTransition,
  type ChartCollision,
  type ProvenanceMark,
  type Statechart,
  type StatechartLevel,
  type StatechartProblemCode,
  type TicketChange,
} from "./statechart.js";

/** The document tab the app chart lives in. */
export const APP_CHART_TAB = "App chart";

/** Refs a machine's "Last changed by" line keeps, newest first. */
const CHANGED_BY_KEPT = 5;

/** Marks a stored transition keeps, newest last. */
const MARKS_KEPT = 3;

// ── the stored model ────────────────────────────────────────────────────────

export interface StoredMachine {
  /** Marks come from the stored provenance; their `line` is 0. */
  machine: AppMachine;
  /** The tickets that last changed it, newest first. */
  changedBy: string[];
}

export interface StoredRegion {
  /** As first written. */
  region: string;
  /** Folded. */
  key: string;
  /** The note that holds the region; absent until it is written. */
  noteId?: string;
  machines: StoredMachine[];
}

export interface StoredProblem {
  region: string;
  noteId?: string;
  /** The machine's label, or empty for a problem with the note itself. */
  machine: string;
  /** Line in the note. */
  line: number;
  level: StatechartLevel;
  code: StatechartProblemCode | "duplicate_region" | "duplicate_machine";
  message: string;
}

export interface StoredAppChart {
  /** In the tab's order. */
  regions: StoredRegion[];
  /** What the notes themselves get wrong, by note line. */
  problems: StoredProblem[];
  /** The tab exists on the board. */
  exists: boolean;
}

export interface StoredNote {
  noteId: string;
  body: string;
}

/** Every machine of a stored chart, regions in order. */
export const storedMachines = (app: StoredAppChart): AppMachine[] => app.regions.flatMap((r) => r.machines.map((m) => m.machine));

// ── writing a region's note ─────────────────────────────────────────────────

const transitionLine = (t: { from: string; to: string; event: string; guard?: string }) =>
  `${t.from} -> ${t.to} : ${t.event}${t.guard ? ` [${t.guard}]` : ""}`;

const markText = (m: ProvenanceMark) => `${m.ref} ${m.kind}${m.was ? ` (was ${m.was})` : ""}`;

/** A machine as the lines of its `Statechart:` block, provenance on each transition. */
export function machineBlock(m: AppMachine): string[] {
  const lines = [`Statechart: ${m.name}`];
  if (m.start !== undefined) lines.push(`start: ${m.start}`);
  for (const t of m.transitions) {
    const marks = t.marks.slice(-MARKS_KEPT);
    lines.push(`${transitionLine(t)}${marks.length ? `  # ${marks.map(markText).join("; ")}` : ""}`);
  }
  for (const s of m.final) lines.push(`${s} [final]`);
  return lines;
}

/** One region's note: a heading, then per machine a heading, its provenance line and its block in a fence. */
export function renderRegionNote(region: Pick<StoredRegion, "region" | "machines">): string {
  const out = [`## ${region.region}`, ""];
  if (!region.machines.length) out.push("No machines in this region.", "");
  for (const { machine, changedBy } of region.machines) {
    out.push(`### ${machine.machine || "(unnamed)"}`, "");
    if (changedBy.length) out.push(`Last changed by ${changedBy.join(", ")}.`, "");
    out.push("```text", ...machineBlock(machine), "```", "");
  }
  return out.join("\n").replace(/\n+$/, "\n");
}

// ── reading the tab ─────────────────────────────────────────────────────────

const PROVENANCE = /^(.*\S)\s{2,}#\s+(.*)$/;
const MARK = /^(\S+)\s+(added|changed|renamed|removed)(?:\s+\(was (.*)\))?$/;
const CHANGED_BY = /^\s*Last changed by\s+(.+?)\.?\s*$/i;
const REGION_HEADING = /^##\s+(.+?)\s*$/;
const FENCE = /^\s*(?:`{3,}|~{3,})/;

const fold = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The stored app chart from the tab's notes, in order. A note's region is its
 * first machine's (else its `## ` heading). A second note for a region, or a
 * second block for a machine, is a warning and the first one counts.
 */
export function parseAppChartNotes(notes: StoredNote[] | undefined): StoredAppChart {
  const app: StoredAppChart = { regions: [], problems: [], exists: notes !== undefined };
  for (const note of notes ?? []) {
    const lines = note.body.split(/\r?\n/);
    const marksAt = new Map<number, ProvenanceMark[]>();
    const changedByAt: { line: number; refs: string[] }[] = [];
    let inFence = false;
    let heading: string | undefined;
    const stripped = lines.map((raw, i) => {
      if (FENCE.test(raw)) {
        inFence = !inFence;
        return raw;
      }
      if (!inFence) {
        const h = REGION_HEADING.exec(raw);
        if (h && heading === undefined) heading = h[1];
        const c = CHANGED_BY.exec(raw);
        if (c) changedByAt.push({ line: i + 1, refs: c[1].split(",").map((s) => s.trim()).filter(Boolean) });
        return raw;
      }
      const p = PROVENANCE.exec(raw);
      if (!p || !/->|→/.test(p[1])) return raw;
      const marks = p[2]
        .split(";")
        .map((s) => MARK.exec(s.trim()))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ ref: m[1], kind: m[2] as ProvenanceMark["kind"], line: 0, ...(m[3] ? { was: m[3] } : {}) }));
      marksAt.set(i + 1, marks);
      return p[1];
    });
    const charts = parseStatecharts(stripped.join("\n"));
    const first = charts[0] ? machineAddress(charts[0].name) : undefined;
    const regionName = first?.region ?? heading?.trim() ?? "";
    if (!regionName) continue;
    const key = fold(regionName);
    let region = app.regions.find((r) => r.key === key);
    if (region) {
      app.problems.push({
        region: region.region,
        noteId: note.noteId,
        machine: "",
        line: 1,
        level: "warning",
        code: "duplicate_region",
        message: `a second note for region "${region.region}"; its machines are read, the first note is the one written`,
      });
    } else {
      region = { region: regionName, key, noteId: note.noteId, machines: [] };
      app.regions.push(region);
    }
    for (const [i, chart] of charts.entries()) {
      for (const p of chart.problems) {
        app.problems.push({ region: region.region, noteId: note.noteId, machine: chart.name, line: p.line, level: p.level, code: p.code, message: p.message });
      }
      const m = toMachine(chart);
      for (const t of m.transitions as AppTransition[]) t.marks = marksAt.get(t.line) ?? [];
      const prev = charts[i - 1]?.line ?? 0;
      const by = [...changedByAt].reverse().find((c) => c.line < chart.line && c.line > prev);
      const where = app.regions.find((r) => r.key === fold(m.region)) ?? region;
      if (where.machines.some((x) => x.machine.key === m.key)) {
        app.problems.push({
          region: where.region,
          noteId: note.noteId,
          machine: m.name,
          line: chart.line,
          level: "warning",
          code: "duplicate_machine",
          message: `"${m.name}" is written twice; the first one counts`,
        });
        continue;
      }
      where.machines.push({ machine: m, changedBy: by?.refs ?? [] });
    }
  }
  return app;
}

// ── board access ────────────────────────────────────────────────────────────

/** The board, as the app chart needs it. */
export interface AppChartIO {
  /**
   * The tab's notes in board order, or undefined when there is no such tab.
   * `cheap`: one scoped read only; an API without the scoped endpoint then
   * reads as having no tab.
   */
  read(opts?: { cheap?: boolean }): Promise<StoredNote[] | undefined>;
  /** Replace a note's body. */
  update(noteId: string, body: string): Promise<void>;
  /** Add a note to the tab, creating the tab when it does not exist. */
  create(body: string): Promise<{ noteId: string }>;
}

/** Just what a gateway offers that the reads need (gateway.ts). */
export interface AppChartGateway {
  getIfAvailable<T>(path: string): Promise<T | null>;
  get(path: string): Promise<unknown>;
  patch(path: string, body: unknown): Promise<unknown>;
}

type NotesResponse = { document?: { id: string; name: string }; notes?: Array<{ id?: string; body?: string }> };

/**
 * Reads through the scoped endpoint doc_read uses (one call), falling back to
 * the documents list (and, on an API without the scoped endpoint, the notes
 * state) only when that answers nothing. Updates are the PATCH doc_write makes;
 * creating a note is handed in (the facade passes doc_write itself), and is
 * refused when there is none.
 */
export function gatewayAppChartIO(gateway: AppChartGateway, create?: (body: string) => Promise<{ noteId: string }>): AppChartIO {
  return {
    async read(opts) {
      const served = await gateway.getIfAvailable<NotesResponse>(`/api/canvas/documents/${encodeURIComponent(APP_CHART_TAB)}/notes`);
      if (served?.document) return (served.notes ?? []).map((n) => ({ noteId: String(n.id ?? ""), body: n.body ?? "" }));
      if (opts?.cheap) return undefined;
      const { documents = [] } = (await gateway.get("/api/canvas/documents")) as { documents?: Array<{ id: string; name: string }> };
      const hit = documents.find((d) => fold(d.name) === fold(APP_CHART_TAB));
      if (!hit) return undefined;
      const state = (await gateway.get("/api/canvas/state?fields=notes")) as {
        state?: { notes?: Record<string, { id?: string; body?: string; documentId?: string; sortOrder?: number }> };
      };
      return Object.values(state.state?.notes ?? {})
        .filter((n) => n.documentId === hit.id)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.id).localeCompare(String(b.id)))
        .map((n) => ({ noteId: String(n.id ?? ""), body: n.body ?? "" }));
    },
    async update(noteId, body) {
      await gateway.patch(`/api/canvas/notes/${encodeURIComponent(noteId)}`, { body });
    },
    async create(body) {
      if (!create) throw new Error("this reader cannot write the app chart");
      return create(body);
    },
  };
}

export async function readAppChart(io: AppChartIO, opts?: { cheap?: boolean }): Promise<StoredAppChart> {
  return parseAppChartNotes(await io.read(opts));
}

// ── a finished ticket updates it ────────────────────────────────────────────

export interface AppChartUpdate {
  updated: boolean;
  /** Why nothing was written, when `updated` is false. */
  reason?: string;
  /** Per machine the result states: what the change did. */
  machines?: Array<{ machine: string; summary: string; created?: true; problems?: string[] }>;
  /** Per region note written (or not). */
  notes?: Array<{ region: string; noteId?: string; created?: true; error?: string }>;
  /** Charts in the result that were not applied, and why. */
  skipped?: Array<{ chart: string; reason: string }>;
}

const hasChart = (s: unknown): s is string => typeof s === "string" && /state[\s-]?chart/i.test(s);

/**
 * Apply a ticket's built charts to the stored app chart and write back the
 * regions they touch. Reads the tab, applies, reads it again just before
 * writing and starts over once from that read when a touched region changed
 * underneath, then writes each region's note in place (or creates it).
 * Throws only when the reads fail; a failed write is reported per note.
 */
export async function updateAppChart(io: AppChartIO, ref: string, charts: Statechart[]): Promise<AppChartUpdate> {
  const plan = (notes: StoredNote[] | undefined) => {
    const app = parseAppChartNotes(notes);
    const applied: AppliedChange[] = [];
    const touched = new Set<string>();
    for (const chart of charts) {
      const address = machineAddress(chart.name);
      let region = app.regions.find((r) => r.key === fold(address.region));
      const stored = region?.machines.find((m) => m.machine.key === address.key);
      const r = applyChange(stored?.machine, chart, ref);
      applied.push(r);
      if (r.skipped) continue;
      if (!region) {
        region = { region: address.region, key: fold(address.region), machines: [] };
        app.regions.push(region);
      }
      touched.add(region.key);
      if (r.emptied) region.machines = region.machines.filter((m) => m !== stored);
      else if (stored) {
        stored.machine = r.machine;
        stored.changedBy = [ref, ...stored.changedBy.filter((x) => x !== ref)].slice(0, CHANGED_BY_KEPT);
      } else region.machines.push({ machine: r.machine, changedBy: [ref] });
    }
    return { app, applied, touched };
  };
  const bodies = (notes: StoredNote[] | undefined) => JSON.stringify(notes ?? null);

  const first = await io.read();
  let p = plan(first);
  const machines = () =>
    p.applied.map((r) => ({
      machine: r.address.label,
      summary: r.summary,
      ...(r.created ? { created: true as const } : {}),
      ...(r.problems.length ? { problems: r.problems.map((q) => `line ${q.line} (${q.level}): ${q.message}`) } : {}),
    }));
  if (!p.touched.size) return { updated: false, reason: "no change could be applied", machines: machines() };

  // Narrow the race with another completion: read again right before writing.
  const again = await io.read();
  if (bodies(again) !== bodies(first)) p = plan(again);

  const notes: NonNullable<AppChartUpdate["notes"]> = [];
  for (const region of p.app.regions) {
    if (!p.touched.has(region.key)) continue;
    const text = renderRegionNote(region);
    try {
      if (region.noteId) {
        await io.update(region.noteId, text);
        notes.push({ region: region.region, noteId: region.noteId });
      } else {
        const { noteId } = await io.create(text);
        notes.push({ region: region.region, noteId, created: true });
      }
    } catch (err) {
      notes.push({ region: region.region, ...(region.noteId ? { noteId: region.noteId } : {}), error: err instanceof Error ? err.message : String(err) });
    }
  }
  const written = notes.some((n) => !n.error);
  return { updated: written, ...(written ? {} : { reason: "the note write failed" }), machines: machines(), notes };
}

/** What a ticket says: the charts its body plans and its result states, built ones addressed. */
export function ticketCharts(body: unknown, result: unknown): { planned: Statechart[]; built: Statechart[] } {
  const planned = hasChart(body) ? parseStatecharts(body) : [];
  const built = hasChart(result) ? parseStatecharts(result) : [];
  // An unnamed built chart that pairs with a planned one changes the planned one's machine.
  const { pairs } = pairStatecharts(planned, built);
  for (const pair of pairs) if (pair.built && !pair.built.name && pair.planned.name) pair.built.name = pair.planned.name;
  return { planned, built };
}

/**
 * The completion answer's `appChart` field, or nothing when the ticket names
 * no chart at all. Never throws: the completion already happened, and a
 * failure here is reported as a field, never as a failed completion.
 */
export async function appChartOnComplete(
  io: AppChartIO,
  ticket: { ref: string; body?: unknown; result?: unknown }
): Promise<{ appChart?: AppChartUpdate & { error?: string; note?: string } }> {
  const { planned, built } = ticketCharts(ticket.body, ticket.result);
  if (!planned.length && !built.length) return {};
  if (!built.length) {
    const names = planned.map((c) => `"${c.name || "(unnamed)"}"`).join(", ");
    return {
      appChart: {
        updated: false,
        reason:
          `The ticket plans ${names} and the result states no chart, so the app chart was not changed. ` +
          `A Statechart: block in the result, stating what was built, is what updates it.`,
      },
    };
  }
  const skipped: NonNullable<AppChartUpdate["skipped"]> = [];
  const usable = built.filter((c) => {
    const bad = c.problems.find((p) => p.level === "error");
    if (bad) skipped.push({ chart: c.name || "(unnamed)", reason: `line ${bad.line} of the result: ${bad.message}` });
    return !bad;
  });
  if (!usable.length) return { appChart: { updated: false, reason: "every chart in the result has an error, so none was applied", skipped } };
  try {
    const r = await updateAppChart(io, ticket.ref, usable);
    return { appChart: { ...r, ...(skipped.length ? { skipped } : {}) } };
  } catch (err) {
    return {
      appChart: {
        updated: false,
        error: err instanceof Error ? err.message : String(err),
        note: "The task completed; only the app chart update failed.",
        ...(skipped.length ? { skipped } : {}),
      },
    };
  }
}

// ── task_get: what the ticket would change ──────────────────────────────────

/**
 * For a ticket whose body carries charts: each chart's machine as the app
 * chart holds it now, as `Statechart:` text, or that there is none yet.
 * Nothing (and no read) when the body carries no chart.
 */
export async function storedMachinesFor(io: AppChartIO, body: unknown): Promise<Record<string, unknown>> {
  if (!hasChart(body)) return {};
  const charts = parseStatecharts(body);
  if (!charts.length) return {};
  const app = await readAppChart(io);
  const all = app.regions.flatMap((r) => r.machines);
  const seen = new Set<string>();
  const machines: Array<Record<string, unknown>> = [];
  for (const c of charts) {
    const a = machineAddress(c.name);
    if (seen.has(a.key)) continue;
    seen.add(a.key);
    const hit = all.find((m) => m.machine.key === a.key);
    machines.push(
      hit
        ? { machine: hit.machine.name, stored: true, chart: machineBlock(hit.machine).join("\n"), ...(hit.changedBy.length ? { changedBy: hit.changedBy } : {}) }
        : { machine: a.label, stored: false }
    );
  }
  return {
    appChart: { machines },
    _appChart:
      "Your chart is a change to the machine the app chart holds (shown here as built). Plain lines add or keep a " +
      "transition, `remove: from -> to : event` takes one out, `rename: old -> new` renames a state. State the chart " +
      "you built in your task_complete result and the app chart is updated from it.",
  };
}

// ── the view later tickets draw ─────────────────────────────────────────────

/** A ticket as the board has it. */
export interface BoardTicket {
  ref: string;
  state: string;
  title?: string;
  body?: string;
  result?: string;
}

const OPEN_STATES = new Set(["proposed", "approved", "executing"]);

export const isOpenTicket = (state: string) => OPEN_STATES.has(state);

/** One ticket on one machine. */
export interface TicketOnMachine {
  ref: string;
  state: string;
  title?: string;
  /** Proposed, approved or executing. */
  open: boolean;
  /** The ticket's chart for this machine in its body. */
  planned?: Statechart;
  /** The chart for this machine its result states (a finished ticket), when stated. */
  built?: Statechart;
  /** An open ticket's planned change applied on top of the built machine and the open tickets before it. */
  change?: AppliedChange;
}

/** One machine of the app, with what is built and what the board's tickets do to it. */
export interface MachineView {
  key: string;
  region: string;
  /** `region / machine`. */
  label: string;
  /** As the app chart holds it; marks are the stored provenance (finished tickets). Absent when only open tickets name it. */
  built?: AppMachine;
  /** The built machine with every open ticket's planned change applied in order; marks name the open tickets too. */
  composed: AppMachine;
  changedBy: string[];
  /** Open tickets in the order applied, then finished ones in the order given. */
  tickets: TicketOnMachine[];
}

export interface AppView {
  regions: Array<{ region: string; key: string; machines: MachineView[] }>;
  /** Between open tickets' planned changes. */
  collisions: ChartCollision[];
}

/**
 * The app chart with the board's tickets on it: for each machine its built
 * form, each open ticket's planned change composed on top (in the order given),
 * each finished ticket's planned and built charts, and the collisions between
 * open tickets. Pure. Pass tickets oldest first; finished tickets are kept to
 * the last `recent` (default 5) per machine.
 */
export function appView(stored: StoredAppChart, tickets: BoardTicket[], opts: { recent?: number } = {}): AppView {
  const recent = opts.recent ?? 5;
  const changes: TicketChange[] = [];
  const perMachine = new Map<string, TicketOnMachine[]>();
  const add = (key: string, t: TicketOnMachine) => perMachine.set(key, [...(perMachine.get(key) ?? []), t]);

  for (const t of tickets) {
    const open = isOpenTicket(t.state);
    const { planned, built } = ticketCharts(t.body, open ? undefined : t.result);
    const keys = new Set<string>();
    for (const c of [...planned, ...built]) keys.add(machineAddress(c.name).key);
    for (const key of keys) {
      const p = planned.find((c) => machineAddress(c.name).key === key);
      const b = built.find((c) => machineAddress(c.name).key === key);
      add(key, { ref: t.ref, state: t.state, ...(t.title ? { title: t.title } : {}), open, ...(p ? { planned: p } : {}), ...(b ? { built: b } : {}) });
      if (open && p && !p.problems.some((q) => q.level === "error")) changes.push({ ref: t.ref, chart: p });
    }
  }

  const composition = composeApp(storedMachines(stored), changes);
  for (const r of composition.applied) {
    const entry = perMachine.get(r.address.key)?.find((x) => x.ref === r.ref && x.open);
    if (entry) entry.change = r;
  }

  const byKey = new Map(stored.regions.flatMap((r) => r.machines.map((m) => [m.machine.key, m] as const)));
  const regions: AppView["regions"] = [];
  for (const m of composition.machines) {
    const s = byKey.get(m.key);
    const all = perMachine.get(m.key) ?? [];
    const finished = all.filter((t) => !t.open).slice(-recent);
    const view: MachineView = {
      key: m.key,
      region: m.region,
      label: m.name,
      ...(s ? { built: s.machine } : {}),
      composed: m,
      changedBy: s?.changedBy ?? [],
      tickets: [...all.filter((t) => t.open), ...finished],
    };
    let region = regions.find((r) => r.key === fold(m.region));
    if (!region) {
      region = { region: m.region, key: fold(m.region), machines: [] };
      regions.push(region);
    }
    region.machines.push(view);
  }
  return { regions, collisions: composition.collisions };
}

// ── a proposal: how it changes the app ───────────────────────────────────────

/** What a propose answer says about one ticket of the call and one machine. */
export interface ProposalTicketChart {
  ticket: string;
  machine: string;
  /** `adds 2 states and 3 transitions to checkout / payment; changes ...` */
  summary: string;
  /** What the change leaves in the composed machine, at lines of the ticket's body. */
  problems?: string[];
}

export interface ProposalAppChart {
  tickets: ProposalTicketChart[];
  /** Collisions with at least one side in the call. */
  collisions: Array<{ machine: string; from: string; event: string; a: string; b: string; message: string }>;
  /** Tickets with no chart whose prose names a machine or region the app chart has: one line each at most. */
  prose: string[];
  /** The collisions between two tickets of the call, as one sentence for the owner; absent when none. */
  sentence?: string;
}

const NAME_MIN = 3;

/**
 * The app chart's view of a proposal. Each call ticket's charts are composed
 * on top of the stored chart together with the open board tickets that change
 * the same machines (board first, then the call, in order). Pure: the caller
 * reads the tab and the board once. Tickets are named by `ref`.
 */
export function proposalAppChart(stored: StoredAppChart, board: BoardTicket[], call: BoardTicket[]): ProposalAppChart {
  const callRefs = new Set(call.map((t) => t.ref));
  const callKeys = new Set(call.flatMap((t) => ticketCharts(t.body, undefined).planned.map((c) => machineAddress(c.name).key)));
  const relevant = board.filter(
    (t) => isOpenTicket(t.state) && !callRefs.has(t.ref) && ticketCharts(t.body, undefined).planned.some((c) => callKeys.has(machineAddress(c.name).key))
  );
  const view = appView(stored, [...relevant, ...call.map((t) => ({ ...t, state: "proposed" }))]);

  const tickets: ProposalTicketChart[] = [];
  for (const t of call) {
    for (const region of view.regions) {
      for (const m of region.machines) {
        const on = m.tickets.find((x) => x.ref === t.ref && x.open);
        if (!on?.planned) continue;
        if (!on.change) {
          const bad = on.planned.problems.find((p) => p.level === "error");
          tickets.push({ ticket: t.ref, machine: m.label, summary: `not composed: line ${bad?.line ?? on.planned.line} of the body has an error` });
          continue;
        }
        // A machine the ticket creates has only its own chart's problems, which statechartWarnings already says.
        const problems = on.change.created && on.change.problems.every((p) => p.code !== "too_large")
          ? []
          : on.change.problems.map((p) => `line ${p.line} of the body (${p.level}): ${p.message}`);
        tickets.push({ ticket: t.ref, machine: m.label, summary: on.change.summary, ...(problems.length ? { problems } : {}) });
      }
    }
  }

  const collisions = view.collisions
    .filter((c) => callRefs.has(c.a.ref) || callRefs.has(c.b.ref))
    .map((c) => ({ machine: c.machine, from: c.from, event: c.event, a: c.a.ref, b: c.b.ref, message: c.message }));
  const inCall = collisions.filter((c) => callRefs.has(c.a) && callRefs.has(c.b));
  const sentence = inCall.length
    ? `Two tickets in this plan disagree about the app chart: ${inCall[0].message}` +
      `${inCall.length > 1 ? ` (and ${inCall.length - 1} more)` : ""}; you decide which is right.`
    : undefined;

  // Prose that names a machine or a region the app chart has, in a ticket with no chart.
  const names: Array<{ word: string; label: string }> = [];
  for (const r of stored.regions) {
    if (fold(r.region) !== DEFAULT_REGION_KEY && r.region.length >= NAME_MIN) names.push({ word: r.region, label: r.region });
    for (const { machine } of r.machines) if (machine.machine.length >= NAME_MIN) names.push({ word: machine.machine, label: machine.name });
  }
  const prose: string[] = [];
  for (const t of call) {
    if (ticketCharts(t.body, undefined).planned.length) continue;
    const text = `${t.title ?? ""}\n${t.body ?? ""}`;
    const hit = names.find((n) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(n.word)}($|[^\\p{L}\\p{N}])`, "iu").test(text));
    if (hit) {
      prose.push(
        `${t.ref} names "${hit.word}" (${hit.label} in the app chart) and carries no chart; a Statechart: block ` +
          `saying what it changes there lets the owner see it`
      );
    }
  }
  return { tickets, collisions, prose, ...(sentence ? { sentence } : {}) };
}

const DEFAULT_REGION_KEY = "app";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── as text, for `tandem-mcp chart` ─────────────────────────────────────────

/** The stored app chart as plain text: regions in order, each machine's block and provenance line. */
export function appChartText(app: StoredAppChart): string[] {
  if (!app.exists) return [`No "${APP_CHART_TAB}" tab on this board yet. A finished ticket whose result states a Statechart: block creates it.`];
  if (!app.regions.length) return [`The "${APP_CHART_TAB}" tab holds no machines.`];
  const out: string[] = [];
  for (const r of app.regions) {
    out.push(`${r.region}`);
    if (!r.machines.length) out.push("  (no machines)");
    for (const { machine, changedBy } of r.machines) {
      out.push("");
      for (const line of machineBlock(machine)) out.push(`  ${line}`);
      if (changedBy.length) out.push(`  Last changed by ${changedBy.join(", ")}.`);
    }
    out.push("");
  }
  return out;
}

/** The problems lines for `chart --check`: the notes' own, by note line. */
export function appChartProblemLines(app: StoredAppChart): string[] {
  return app.problems.map(
    (p) => `${p.region}${p.machine ? `, "${p.machine}"` : ""}, line ${p.line} of the note (${p.level}): ${p.message}`
  );
}
