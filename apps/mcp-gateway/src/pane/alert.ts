/**
 * The pane going off: what changed between two reads that the owner should
 * hear about, and the bytes that tell him while he is looking at another pane.
 *
 * Six things are an alert: an open question that was not there before (an
 * agent's landing or a `tdmcli check` parked with it), a rule fire with
 * verdict `deny` that was not there before (one of his rules refused a landing,
 * or a check: a commit, uncommitted work, a range), a claim that has just
 * gone stalled, a plan (an epic) that has just been proposed, a ticket outside
 * a proposed epic that has just been proposed, and a ticket that has just
 * failed. The first read of a run (or of a board just switched to) is none of
 * them, and nothing the owner does himself is one: answering a question only
 * removes it from the list, and approving or rejecting moves nothing to
 * proposed or failed.
 *
 * Everything here is pure. The live screen (index.ts) calls `alertsFor` on each
 * reload, writes `alertBytes` (one bell, and one OSC 9 notification per ticket)
 * unless `--quiet`, and keeps `PaneMarks` for the "new" marks on screen.
 * `--once` and `--line` never come here.
 */
import { cardKey, cardWants, fit, questionCards } from "./render.js";
import { boardChanges, sameBoardRead } from "./live.js";
import { fireKey, type PaneState, type PaneTicketRow, type PaneWorkingRow } from "./state.js";
import { checkSubject, fromWords, gateSubject, type DecisionQuestion, type RuleFire } from "../vcs.js";

type Env = Record<string, string | undefined>;

/**
 * One thing that happened between two reads. `ref` is the ticket ("TDM-7", else
 * the task id's start), or for a check the repo and branch ("shop on main").
 * `taskId` is what alerts are grouped and marked by: a card's key (cardKey).
 */
export type PaneAlert =
  | { kind: "question"; taskId: string; ref: string; question: DecisionQuestion }
  | { kind: "refused"; taskId: string; ref: string; fire: RuleFire }
  | { kind: "stalled"; taskId: string; ref: string; row: PaneWorkingRow }
  /** A plan waiting on the owner: `taskId` is the epic's id, `ref` its title. */
  | { kind: "plan"; taskId: string; ref: string; tickets: number }
  /** A ticket outside a proposed epic waiting on the owner's approval. */
  | { kind: "proposed"; taskId: string; ref: string; title: string }
  | { kind: "failed"; taskId: string; ref: string; title: string };

/** The ticket, else (a ticketless check) the branch. */
const refOf = (t: { taskId?: string; ticketId?: string; branch?: string }) => gateSubject(t);

/**
 * What is new in `next` since `previous`. `previous` null (the first read) is
 * nothing. Fires are told apart by `fireKey` against the previous read's set,
 * since the list is capped and its length says nothing. When the previous read
 * had no board (offline, or no canvas), the board's claims are a first read
 * too, so a board coming back does not replay its stalled claims. The same
 * for a board the pane just switched to (`reading`): its first read is a first
 * read, and rings nothing. Questions and fires are local files and count
 * either way: a switch leaves them as they were, so it rings nothing either.
 */
export function alertsFor(previous: PaneState | null, next: PaneState): PaneAlert[] {
  if (!previous) return [];
  const out: PaneAlert[] = [];

  const asked = new Set(previous.waitingOnYou.questions.map((q) => q.id));
  for (const q of next.waitingOnYou.questions) {
    if (asked.has(q.id)) continue;
    // Keyed as questionCards keys its cards, so a mark finds its card.
    const taskId = cardKey(q);
    out.push({ kind: "question", taskId, ref: q.ticket ? refOf({ taskId: q.ticket.taskId, ticketId: q.ticket.ticketId }) : checkSubject(q.repo, q.branch), question: q });
  }

  const fired = new Set(previous.fires.map(fireKey));
  for (const f of next.fires) {
    if (f.verdict !== "deny" || fired.has(fireKey(f))) continue;
    // A refused check: one per repo, branch and what it checked, named by the repo and branch.
    const key = f.taskId ?? `check:${f.repo}|${f.branch ?? ""}|${f.from ?? ""}|${f.range ?? ""}`;
    out.push({ kind: "refused", taskId: key, ref: f.taskId ? refOf(f) : checkSubject(f.repo ?? "", f.branch ?? ""), fire: f });
  }

  const hadBoard = !previous.offline && previous.canvas !== null && !previous.reading;
  if (hadBoard && !next.offline) {
    const wasStalled = new Map(previous.working.map((r) => [r.taskId, r.stalled]));
    for (const r of next.working) {
      if (r.stalled && wasStalled.get(r.taskId) !== true) out.push({ kind: "stalled", taskId: r.taskId, ref: refOf(r), row: r });
    }
  }

  out.push(...boardAlerts(previous, next));
  return out;
}

/**
 * What changed on the board that waits on the owner or went wrong: a plan that
 * was not proposed on the previous read, a ticket outside a proposed epic that
 * was not (`boardChanges` marks it `proposed`), and a ticket that moved to
 * failed. A ticket under a proposed epic rings with its epic, never on its own.
 * Only between two reads of the same board (`sameBoardRead`).
 */
function boardAlerts(previous: PaneState, next: PaneState): PaneAlert[] {
  if (!sameBoardRead(previous, next)) return [];
  const out: PaneAlert[] = [];
  const wasProposed = new Set(previous.tickets.epics.filter((e) => e.state === "proposed").map((e) => e.id));
  const planIds = new Set<string>();
  for (const e of next.tickets.epics) {
    if (e.state !== "proposed") continue;
    planIds.add(e.id);
    if (!wasProposed.has(e.id)) out.push({ kind: "plan", taskId: e.id, ref: e.title || e.id.slice(0, 8), tickets: e.tickets.length });
  }
  const rows = new Map<string, { row: PaneTicketRow; inPlan: boolean }>();
  for (const e of next.tickets.epics) for (const t of e.tickets) rows.set(t.id, { row: t, inPlan: planIds.has(e.id) });
  for (const t of next.tickets.loose) rows.set(t.id, { row: t, inPlan: false });
  for (const c of boardChanges(previous, next)) {
    const hit = rows.get(c.taskId);
    if (!hit) continue;
    const ref = refOf({ taskId: c.taskId, ticketId: c.ticketId });
    if (c.marker === "proposed" && !hit.inPlan) out.push({ kind: "proposed", taskId: c.taskId, ref, title: hit.row.title });
    if (c.marker === "failed") out.push({ kind: "failed", taskId: c.taskId, ref, title: hit.row.title });
  }
  return out;
}

// ── the notification text ───────────────────────────────────────────────────

/** The longest notification text, in characters. */
export const NOTIFY_MAX = 120;
/** The most notifications one reload sends; the rest are counted in the last. */
export const NOTIFY_MAX_COUNT = 3;

/**
 * Text that goes inside an OSC sequence. Every control character goes (C0, DEL
 * and C1: ESC, BEL, ST, newlines), since any of them could end the sequence
 * early and let the rest of an agent's text reach the terminal as escape codes;
 * then it is one line, cut to NOTIFY_MAX.
 */
export function notificationText(s: string): string {
  return fit(s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim(), NOTIFY_MAX);
}

const listJoin = (parts: string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
const repoName = (repo: string) => repo.split("/").filter(Boolean).pop() ?? "";

/**
 * One line per ticket, for the desktop notification: a ticket's new questions
 * are one line that says what its card says ("TDM-7 File attachments wants 2
 * new secrets."), its refused landings another, a stalled claim another.
 * Each starts "Tandem: ", which says where it is from and keeps an agent's text
 * from being read as an OSC 9 sub-command ("4;..."). Sanitized and cut.
 */
export function notifications(alerts: PaneAlert[]): string[] {
  const lines: string[] = [];

  const asked = alerts.flatMap((a) => (a.kind === "question" ? [a.question] : []));
  for (const card of questionCards(asked)) {
    const wants = cardWants(card)[0] ?? `${card.ref} has a new question.`;
    lines.push(card.title ? `${card.ref} ${wants}` : wants);
  }

  const refused = new Map<string, RuleFire[]>();
  for (const a of alerts) if (a.kind === "refused") refused.set(a.taskId, [...(refused.get(a.taskId) ?? []), a.fire]);
  for (const fires of refused.values()) {
    const rules = [...new Set(fires.map((f) => f.ruleId))];
    const f = fires[0];
    const repo = repoName(f.repo ?? "");
    const by = `refused by ${rules.length === 1 ? "rule" : "rules"} ${listJoin(rules)}`;
    // A landing names its ticket; a check its repo and branch, and what it refused: a commit, uncommitted work, a range.
    if (f.taskId) lines.push(`${refOf(f)} landing ${by}${repo ? ` in ${repo}` : ""}.`);
    else lines.push(`${checkSubject(f.repo ?? "", f.branch ?? "")}: ${fromWords({ kind: f.from, range: f.range }, false)} ${by}.`);
  }

  for (const a of alerts) {
    if (a.kind === "plan") lines.push(`plan "${a.ref}" waits for approval${a.tickets ? `, ${a.tickets} ${a.tickets === 1 ? "ticket" : "tickets"}` : ""}.`);
  }

  // Several loose proposals at once are one line, so a burst of task_propose does not drown the rest.
  const proposed = alerts.flatMap((a) => (a.kind === "proposed" ? [a] : []));
  if (proposed.length === 1) lines.push(`${proposed[0].ref}${proposed[0].title ? ` "${proposed[0].title}"` : ""} waits for approval.`);
  else if (proposed.length > 1) lines.push(`${proposed.length} tickets wait for approval: ${listJoin(proposed.map((a) => a.ref))}.`);

  for (const a of alerts) {
    if (a.kind === "stalled") lines.push(`${a.ref} ${a.row.title ? `${a.row.title} ` : ""}stalled: no report from ${a.row.holder}.`);
  }

  const failed = alerts.flatMap((a) => (a.kind === "failed" ? [a.ref] : []));
  if (failed.length) lines.push(`${listJoin(failed)} failed.`);

  const kept = lines.length > NOTIFY_MAX_COUNT ? [...lines.slice(0, NOTIFY_MAX_COUNT - 1), `${lines.length - NOTIFY_MAX_COUNT + 1} more alerts in the pane.`] : lines;
  return kept.map((l) => notificationText(`Tandem: ${l}`));
}

// ── the bytes ───────────────────────────────────────────────────────────────

export const BELL = "\x07";

/** OSC 9, the desktop notification Ghostty, iTerm2, WezTerm and kitty show. */
export const osc9 = (text: string) => `\x1b]9;${notificationText(text)}${BELL}`;

/**
 * tmux keeps OSC 9 to itself unless it is wrapped in a DCS passthrough, every
 * ESC inside doubled. It still only gets through with `allow-passthrough on`.
 */
export const tmuxPassthrough = (seq: string) => `\x1bPtmux;${seq.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;

export type AlertOutputOptions = {
  /** `--quiet`: no bell and no notification. */
  quiet: boolean;
  /** Where `TMUX` is read from. */
  env: Env;
};

/**
 * What the live screen writes for one reload's alerts: one bell however many
 * there are (inside tmux it marks the window too), then one notification per
 * line of `notifications`. "" with nothing new or with `quiet`.
 */
/**
 * What the live screen writes for the epics that started on one reload
 * (keys.ts startedEpics): one bell, and a notification per epic. "" with none
 * or with `quiet`.
 */
export function startedBytes(titles: string[], opts: AlertOutputOptions): string {
  if (opts.quiet || !titles.length) return "";
  const inTmux = Boolean(opts.env.TMUX);
  return BELL + titles.map((t) => `New epic started: ${t}`).map((t) => (inTmux ? tmuxPassthrough(osc9(t)) : osc9(t))).join("");
}

export function alertBytes(alerts: PaneAlert[], opts: AlertOutputOptions): string {
  if (opts.quiet || !alerts.length) return "";
  const inTmux = Boolean(opts.env.TMUX);
  return BELL + notifications(alerts).map((t) => (inTmux ? tmuxPassthrough(osc9(t)) : osc9(t))).join("");
}

// ── the marks on screen ─────────────────────────────────────────────────────

/**
 * What the screen marks "new": cards by ticket, working rows by task, fires by
 * `fireKey`, and board rows (a plan's row and a proposed ticket's row under
 * Waiting, a proposed or failed ticket's row on the Board) by epic or
 * ticket id.
 */
export type PaneMarks = { cards: string[]; working: string[]; fires: string[]; board: string[] };

export const NO_MARKS: PaneMarks = { cards: [], working: [], fires: [], board: [] };

const add = (xs: string[], more: string[]) => [...new Set([...xs, ...more])];

/** The marks with this reload's alerts added. */
export function markAlerts(marks: PaneMarks, alerts: PaneAlert[]): PaneMarks {
  if (!alerts.length) return marks;
  return {
    cards: add(marks.cards, alerts.flatMap((a) => (a.kind === "question" ? [a.taskId] : []))),
    working: add(marks.working, alerts.flatMap((a) => (a.kind === "stalled" ? [a.taskId] : []))),
    fires: add(marks.fires, alerts.flatMap((a) => (a.kind === "refused" ? [fireKey(a.fire)] : []))),
    board: add(marks.board, alerts.flatMap((a) => (a.kind === "plan" || a.kind === "proposed" || a.kind === "failed" ? [a.taskId] : []))),
  };
}

/**
 * A key was pressed, so the owner is at the pane: the rows' marks are seen,
 * and so is the card that was on screen (`cardOnScreen`, its ticket). Other
 * new cards keep their mark until he has had them on screen.
 */
export function seenOnKey(marks: PaneMarks, cardOnScreen: string | undefined): PaneMarks {
  if (!marks.cards.length && !marks.working.length && !marks.fires.length && !marks.board.length) return marks;
  return { cards: marks.cards.filter((c) => c !== cardOnScreen), working: [], fires: [], board: [] };
}
