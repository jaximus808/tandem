/**
 * What a ticket waits on: one `After:` line in its body, like `Check:`.
 *
 *   After: TDM-41, TDM-42
 *
 * Unless TANDEM_VCS=0, the gateway reads these lines and keeps a ready ticket out
 * of `queue_next` / `queue_wait` until every ticket it names is done, so an
 * orchestrator dispatches a wave at a time without being told the order. A
 * ticket whose predecessor failed, was rejected, names nothing, or sits in a
 * cycle can never become ready by waiting: it is reported as blocked.
 *
 * Positions (`After: 1, 2`, meaning the first and second ticket of the same
 * propose call) are parsed but not kept. The board stores the body as written,
 * and the gateway cannot rewrite it to refs afterwards: under `auto` the ticket
 * is born approved, and an agent's edit to an approved ticket's text sends it
 * back to `proposed` (the server's content gate). So a position is reported as
 * a warning at proposal and ignored by the queue. Name predecessors by ref.
 *
 * This is the gateway's view. A session on a gateway without it sees every
 * ready ticket. Pure: no IO.
 */

export type AfterLine = {
  /** Ticket refs, upper-cased: "TDM-41", or "#41". */
  refs: string[];
  /** 1-based positions in the propose call. Parsed, never used to hold a ticket. */
  positions: number[];
};

const AFTER_LINE = /^[\s>*_-]*after\s*:\s*(.+)$/gim;

/** The `After:` lines of a body, merged. Undefined when there are none. */
export function parseAfter(body: unknown): AfterLine | undefined {
  if (typeof body !== "string") return undefined;
  const refs: string[] = [];
  const positions: number[] = [];
  let any = false;
  for (const m of body.matchAll(AFTER_LINE)) {
    for (const raw of m[1].replace(/[`*_]/g, "").split(/\s*(?:,|;|\band\b|\s)\s*/i)) {
      const item = raw.trim().replace(/[.)]+$/, "");
      if (!item) continue;
      const ref = /^([A-Za-z][A-Za-z0-9]*-\d+|#\d+)$/.exec(item);
      if (ref) {
        any = true;
        const r = ref[1].toUpperCase();
        if (!refs.includes(r)) refs.push(r);
        continue;
      }
      if (/^\d+$/.test(item)) {
        any = true;
        const n = Number(item);
        if (!positions.includes(n)) positions.push(n);
      }
    }
  }
  return any ? { refs, positions } : undefined;
}

/** A task as the order check needs it. `body` holds the `After:` line. */
export type OrderTask = { id: string; ticketId?: string; state: string; title?: string; body?: unknown };

/** One predecessor and where it stands. `state` "missing": the ref names nothing on the board. */
export type Predecessor = { ref: string; state: string; id?: string; title?: string };

export type HeldTask<T> = { task: T; waitsOn: Predecessor[] };
export type BlockedTask<T> = { task: T; blockedBy: Predecessor[]; cycle?: true };

export type OrderGate<T> = {
  /** Every predecessor is done, or there is no `After:` line. */
  ready: T[];
  /** Waiting on a predecessor that can still finish. */
  held: HeldTask<T>[];
  /** Waiting on one that never will: failed, rejected, missing, in a cycle, or behind one that is. */
  blocked: BlockedTask<T>[];
};

const DEAD = new Set(["failed", "rejected", "missing"]);

/** Find a board task by ref: "TDM-41" by its ticket id, "#41" by its number. */
function indexBoard(board: OrderTask[]): (ref: string) => OrderTask | undefined {
  const byRef = new Map<string, OrderTask>();
  const byNumber = new Map<string, OrderTask>();
  for (const t of board) {
    if (!t.ticketId) continue;
    byRef.set(t.ticketId.toUpperCase(), t);
    const n = /-(\d+)$/.exec(t.ticketId)?.[1];
    if (n) byNumber.set(n, t);
  }
  return (ref) => (ref.startsWith("#") ? byNumber.get(ref.slice(1)) : byRef.get(ref));
}

function predecessorsOf(t: OrderTask, find: (ref: string) => OrderTask | undefined): Predecessor[] {
  const after = parseAfter(t.body);
  if (!after) return [];
  return after.refs.map((ref) => {
    const p = find(ref);
    return p
      ? { ref: p.ticketId ?? ref, state: p.state, id: p.id, ...(p.title ? { title: p.title } : {}) }
      : { ref, state: "missing" };
  });
}

/**
 * Every ticket `t` names in its `After:` lines, looked up on `board` (any
 * state): done ones too, and a ref that names nothing as state "missing".
 */
export function predecessors(t: OrderTask, board: OrderTask[]): Predecessor[] {
  return predecessorsOf(t, indexBoard([...board, t]));
}

/**
 * Split ready candidates by what they wait on. `board` is every task on the
 * board (any state, any assignee), for looking predecessors up; the
 * candidates are usually its approved agent tasks.
 */
export function orderGate<T extends OrderTask>(candidates: T[], board: OrderTask[]): OrderGate<T> {
  const find = indexBoard([...board, ...candidates]);
  const byId = new Map<string, OrderTask>();
  for (const t of [...board, ...candidates]) byId.set(t.id, t);

  // A task is doomed when it can never be done by waiting: dead itself, in a
  // cycle, or behind a doomed task. Depth-first with an on-stack mark.
  const doomed = new Map<string, boolean>();
  const inCycle = new Set<string>();
  const stack: string[] = [];
  const visit = (t: OrderTask): boolean => {
    const known = doomed.get(t.id);
    if (known !== undefined) return known;
    if (stack.includes(t.id)) {
      for (const id of stack.slice(stack.indexOf(t.id))) inCycle.add(id);
      return true;
    }
    if (t.state === "done") {
      doomed.set(t.id, false);
      return false;
    }
    if (DEAD.has(t.state)) {
      doomed.set(t.id, true);
      return true;
    }
    stack.push(t.id);
    let bad = false;
    for (const p of predecessorsOf(t, find)) {
      const pt = p.id ? byId.get(p.id) : undefined;
      if (!pt || visit(pt)) bad = true;
    }
    stack.pop();
    bad ||= inCycle.has(t.id);
    doomed.set(t.id, bad);
    return bad;
  };

  const gate: OrderGate<T> = { ready: [], held: [], blocked: [] };
  for (const t of candidates) {
    const preds = predecessorsOf(t, find);
    const open = preds.filter((p) => p.state !== "done");
    if (!open.length) {
      gate.ready.push(t);
      continue;
    }
    visit(t);
    const dead = open.filter((p) => DEAD.has(p.state) || (p.id !== undefined && doomed.get(p.id) === true));
    if (dead.length || inCycle.has(t.id)) {
      gate.blocked.push({ task: t, blockedBy: dead.length ? dead : open, ...(inCycle.has(t.id) ? { cycle: true as const } : {}) });
    } else {
      gate.held.push({ task: t, waitsOn: open });
    }
  }
  return gate;
}

/** A proposed ticket, for the warnings at proposal. */
export type ProposedOrder = { ticketId?: string; id?: string; title: string; body?: unknown };

/**
 * Warnings for `After:` lines in proposed tickets: a ref that names nothing on
 * the board, a cycle through the new tickets, and a position (which is not
 * kept). One plain line each, naming the tickets.
 */
export function orderWarnings(proposed: ProposedOrder[], board: OrderTask[]): string[] {
  const out: string[] = [];
  const who = (p: ProposedOrder) => p.ticketId ?? `"${p.title}"`;
  const fresh: OrderTask[] = proposed.map((p, i) => ({
    id: p.id ?? `new-${i}`,
    ...(p.ticketId ? { ticketId: p.ticketId } : {}),
    state: "proposed",
    title: p.title,
    body: p.body,
  }));
  const all = [...board.filter((b) => !fresh.some((f) => f.id === b.id)), ...fresh];
  const find = indexBoard(all);
  proposed.forEach((p) => {
    const after = parseAfter(p.body);
    if (!after) return;
    const missing = after.refs.filter((r) => !find(r));
    if (missing.length) {
      out.push(`${who(p)} says After: ${missing.join(", ")}, which names nothing on this board. The queue reports it as blocked until the line is fixed.`);
    }
    if (after.positions.length) {
      out.push(
        `${who(p)} says After: ${after.positions.join(", ")} by position. Positions are not kept: the queue ignores them. ` +
          `Name the tickets by ref (After: TDM-12), proposing the earlier ones first if they do not exist yet.`
      );
    }
  });
  // A cycle through a new ticket: every ticket in it waits on itself.
  const gate = orderGate(fresh, all);
  const cyclic = gate.blocked.filter((b) => b.cycle).map((b) => proposed[fresh.indexOf(b.task)]);
  if (cyclic.length === 1) {
    out.push(`${who(cyclic[0])} waits on itself through its After: line, so it can never start.`);
  } else if (cyclic.length) {
    out.push(`${cyclic.map(who).join(", ")} wait on each other in a cycle (After: lines), so none of them can start.`);
  }
  return out;
}
