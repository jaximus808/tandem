/**
 * When the live pane reads again what it has open in full: a ticket, or a
 * plan (its epic and every ticket of it).
 *
 * The board half of the state is read again on every server event and, as a
 * safety, every PANE_SAFETY_MS (15 s) while nothing happens. Reading the open
 * ticket again on each of those reads asked the server for the same finished
 * ticket every 15 seconds for as long as the pane ran, and went on doing so
 * after the canvas token ran out (a 401 every 15 seconds). So the board decides:
 * every row carries the time the server last wrote its ticket (`updatedAt`),
 * and a ticket is read again only when its row changed between two board
 * reads. A finished ticket's row no longer changes; a board that cannot be
 * read gives no new row; a ticket that is gone has no row. None of them is
 * read again.
 *
 * Pure but for the timer, which the caller can replace (tests do).
 */
import type { PaneState, PaneTicketRow } from "./state.js";

const SEP = "\u0000";

const rowsOf = (state: PaneState | null | undefined): PaneTicketRow[] =>
  state?.tickets ? [...state.tickets.epics.flatMap((e) => e.tickets), ...state.tickets.loose, ...(state.todos ?? [])] : [];

const stampOf = (t: PaneTicketRow) => [t.id, t.state, t.updatedAt ?? "", t.holder ?? "", t.title, t.resultLine ?? ""].join(SEP);

/**
 * What the board says of one ticket (by id or ticket ref), as one string: it
 * differs between two board reads exactly when the server wrote the ticket
 * between them (a claim, a progress note, an edit, a completion, a bounce).
 * Undefined when the board has no such row: not read yet, read with an error,
 * another board, or the ticket is gone.
 */
export function ticketStamp(state: PaneState | null | undefined, id: string): string | undefined {
  const t = rowsOf(state).find((x) => x.id === id || x.ticketId === id);
  return t ? stampOf(t) : undefined;
}

/** The same for a plan: its epic's state and title and every ticket row under it. Undefined when the board has no such epic. */
export function planStamp(state: PaneState | null | undefined, epicId: string): string | undefined {
  const e = state?.tickets?.epics.find((x) => x.id === epicId);
  return e ? [e.id, e.state, e.title, ...e.tickets.map(stampOf)].join(SEP + SEP) : undefined;
}

/**
 * Whether a board read means reading again: the board has the row now, and it
 * is not what the last board read had. A row that just appeared counts (the
 * first read of a board, a ticket that came back).
 */
export const rereadWanted = (was: string | undefined, now: string | undefined): boolean => now !== undefined && was !== now;

export type RereadTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const REAL_TIMERS: RereadTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type Reread = {
  /**
   * `id` was just opened and read: `stamp` is what the board says of it now,
   * so the next board read saying the same does not read it a second time.
   */
  prime(id: string, stamp: string | undefined): void;
  /**
   * A board read landed with `id` open, and says `now` of it. Schedules one
   * read after `delayMs` when that is not what the last read of this ticket
   * was made for (a later change within that time replaces it); else nothing.
   * A row that goes and comes back saying the same is not read again: nothing
   * was written. `retry` reads again though nothing changed (the last read
   * failed for a reason that may have passed). Returns whether a read was
   * scheduled.
   */
  refresh(id: string, now: string | undefined, retry?: boolean): boolean;
  /** Drop the read not yet made. */
  stop(): void;
};

/** One debounced re-read of the ticket open in full. `read` is called with the id; it decides whether that is still what is open. */
export function createReread(o: { read: (id: string) => void; delayMs: number; timers?: RereadTimers }): Reread {
  const t = o.timers ?? REAL_TIMERS;
  let timer: unknown;
  /** The ticket followed, and the stamp its last read was made for. */
  let seen: { id: string; stamp: string | undefined } | undefined;
  const stop = () => {
    if (timer !== undefined) t.clearTimeout(timer);
    timer = undefined;
  };
  return {
    prime(id, stamp) {
      stop();
      seen = { id, stamp };
    },
    refresh(id, now, retry = false) {
      if (now === undefined) return false;
      const was = seen?.id === id ? seen.stamp : undefined;
      if (!retry && !rereadWanted(was, now)) return false;
      seen = { id, stamp: now };
      stop();
      timer = t.setTimeout(() => {
        timer = undefined;
        o.read(id);
      }, o.delayMs);
      return true;
    },
    stop,
  };
}
