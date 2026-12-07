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
 * A position (`After: 1, 2`) on a ticket of an epic names that epic's k-th
 * ticket in creation order (ticket number ascending, 1-based), so one
 * epic_propose call can order its own tickets. It is resolved here, at every
 * read, never written back: the board keeps the body as written. A position
 * past the epic's last ticket names nothing, like an unknown ref. On a ticket
 * with no epic a position names nothing either: the queue ignores it, and the
 * propose answer warns.
 *
 * This is the gateway's view. A session on a gateway without it sees every
 * ready ticket. Pure: no IO.
 */

export type AfterLine = {
  /** Ticket refs, upper-cased: "TDM-41", or "#41". */
  refs: string[];
  /** 1-based positions in the ticket's epic, by ticket number. Ignored on a ticket with no epic. */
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

/** A task as the order check needs it. `body` holds the `After:` line; `epicId` is what its positions count in. */
export type OrderTask = { id: string; ticketId?: string; state: string; title?: string; body?: unknown; epicId?: string };

/**
 * One predecessor and where it stands. `state` "missing": the ref names
 * nothing on the board, or the position is past the epic's last ticket
 * (`reason` then says how many it has).
 */
export type Predecessor = { ref: string; state: string; id?: string; title?: string; reason?: string };

/** The `After:` lines of `t` name something the queue resolves: a ref, or a position on a ticket of an epic. */
export function declaresOrder(t: { body?: unknown; epicId?: string }): boolean {
  const after = parseAfter(t.body);
  return !!after && (after.refs.length > 0 || (!!t.epicId && after.positions.length > 0));
}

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

/** Board lookups: a task by ref, and an epic's tickets in creation order. */
type BoardIndex = {
  /** "TDM-41" by its ticket id, "#41" by its number. */
  ref: (ref: string) => OrderTask | undefined;
  /** The epic's tickets, by ticket number ascending; one with no number after, in board order. */
  epic: (epicId: string) => OrderTask[];
};

const numberOf = (t: OrderTask): number => {
  const n = /-(\d+)$/.exec(t.ticketId ?? "")?.[1];
  return n ? Number(n) : Number.POSITIVE_INFINITY;
};

/** Index `board`. A task listed twice counts once, as its last copy. */
function indexBoard(board: OrderTask[]): BoardIndex {
  const byRef = new Map<string, OrderTask>();
  const byNumber = new Map<string, OrderTask>();
  const byId = new Map<string, OrderTask>();
  for (const t of board) {
    byId.set(t.id, t);
    if (!t.ticketId) continue;
    byRef.set(t.ticketId.toUpperCase(), t);
    const n = /-(\d+)$/.exec(t.ticketId)?.[1];
    if (n) byNumber.set(n, t);
  }
  const epics = new Map<string, OrderTask[]>();
  for (const t of byId.values()) if (t.epicId) epics.set(t.epicId, [...(epics.get(t.epicId) ?? []), t]);
  // Stable: tickets with no number keep board order, after the numbered ones.
  for (const list of epics.values()) {
    list.sort((a, b) => {
      const na = numberOf(a);
      const nb = numberOf(b);
      return na === nb ? 0 : na < nb ? -1 : 1;
    });
  }
  return {
    ref: (ref) => (ref.startsWith("#") ? byNumber.get(ref.slice(1)) : byRef.get(ref)),
    epic: (epicId) => epics.get(epicId) ?? [],
  };
}

const found = (p: OrderTask, ref: string): Predecessor => ({ ref: p.ticketId ?? ref, state: p.state, id: p.id, ...(p.title ? { title: p.title } : {}) });

/** What `t`'s `After:` lines name, refs first, then positions in its epic. A ticket named twice counts once. */
function predecessorsOf(t: OrderTask, find: BoardIndex): Predecessor[] {
  const after = parseAfter(t.body);
  if (!after) return [];
  const out: Predecessor[] = [];
  const seen = new Set<string>();
  const add = (p: Predecessor) => {
    const key = p.id ?? `missing:${p.ref}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const ref of after.refs) {
    const p = find.ref(ref);
    add(p ? found(p, ref) : { ref, state: "missing" });
  }
  if (t.epicId && after.positions.length) {
    const tickets = find.epic(t.epicId);
    for (const k of after.positions) {
      const p = k >= 1 ? tickets[k - 1] : undefined;
      add(
        p
          ? found(p, `position ${k}`)
          : {
              ref: `position ${k}`,
              state: "missing",
              reason: k < 1 ? "positions count from 1" : `its epic has ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`,
            }
      );
    }
  }
  return out;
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

/** A proposed ticket, for the warnings at proposal. `epicId`: the epic its positions count in. */
export type ProposedOrder = { ticketId?: string; id?: string; title: string; body?: unknown; epicId?: string };

/**
 * Warnings for `After:` lines in proposed tickets: a ref that names nothing on
 * the board, a position past its epic's last ticket, a position on a ticket
 * with no epic (which the queue ignores), and a cycle through the new tickets.
 * One plain line each, naming the tickets.
 */
export function orderWarnings(proposed: ProposedOrder[], board: OrderTask[]): string[] {
  const out: string[] = [];
  const who = (p: ProposedOrder) => p.ticketId ?? `"${p.title}"`;
  const fresh: OrderTask[] = proposed.map((p, i) => {
    const id = p.id ?? `new-${i}`;
    const epicId = p.epicId ?? board.find((b) => b.id === id)?.epicId;
    return {
      id,
      ...(p.ticketId ? { ticketId: p.ticketId } : {}),
      state: "proposed",
      title: p.title,
      body: p.body,
      ...(epicId ? { epicId } : {}),
    };
  });
  const all = [...board.filter((b) => !fresh.some((f) => f.id === b.id)), ...fresh];
  const find = indexBoard(all);
  proposed.forEach((p, i) => {
    const after = parseAfter(p.body);
    if (!after) return;
    const missing = after.refs.filter((r) => !find.ref(r));
    if (missing.length) {
      out.push(`${who(p)} says After: ${missing.join(", ")}, which names nothing on this board. The queue reports it as blocked until the line is fixed.`);
    }
    if (!after.positions.length) return;
    if (!fresh[i].epicId) {
      out.push(
        `${who(p)} says After: ${after.positions.join(", ")} by position, but is in no epic, so the queue ignores them. ` +
          `Name the tickets by ref (After: TDM-12), or propose it under an epic.`
      );
      return;
    }
    const past = predecessorsOf(fresh[i], find).filter((x) => x.reason);
    if (past.length) {
      out.push(
        `${who(p)} says After: ${past.map((x) => x.ref.replace("position ", "")).join(", ")} by position, which names nothing: ` +
          `${[...new Set(past.map((x) => x.reason))].join("; ")}. The queue reports it as blocked until the line is fixed.`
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
