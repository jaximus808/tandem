/**
 * Moving a ticket or an epic from the pane, as the owner, in local mode only.
 *
 * Three doors on the server, each with its own matrix of moves per state, and
 * the pane offers exactly what each allows:
 *
 * - `POST /api/canvas/actions/{id}/move` with `{"to", "note"}`, a ticket's
 *   board moves (apps/api/internal/api/task_move.go `MoveAction`,
 *   `humanMoveTargets`): start it, mark it done or failed, release a claim,
 *   re-queue a failure, reopen finished work to the queue, re-propose a
 *   rejected ticket.
 * - `POST /api/canvas/tasks/{id}/move` with `{"to", "reason"}`, a ticket's
 *   gate moves (task_owner_move.go `MoveTask`, `taskGateMoveTargets`): send an
 *   approved ticket back to proposed, reopen a done one to proposed. Its third
 *   row (rejected to proposed) is the board's re-propose, offered once, as the
 *   web does (`taskOwnerMovesFor`).
 * - `POST /api/canvas/epics/{id}/move` with `{"to", "reason"}`, an epic's moves
 *   (epic_move.go `MoveEpic`, `epicMoveTargets`): send an approved epic back to
 *   proposed, reopen a done one, retire a done one as rejected, re-propose a
 *   rejected one. Every one also sends back to proposed the epic's tickets
 *   that were approved with it and that nobody has started; the answer counts
 *   them (`unapprovedCount`).
 *
 * A proposed ticket or epic has no move: it leaves only through approve or
 * reject. The note or reason is optional on every door.
 *
 * Most moves are sent the moment they are picked. Three kinds wait for a `y`
 * first (`moveAsks`): a move on a ticket an agent holds, since it takes the
 * work from it; a move on a done ticket, since it discards the result; and
 * every epic move, since it moves the epic's tickets too.
 *
 * The pane takes reject's steps (`ownerPost` in pane/approve.ts): the terminal
 * check it is handed, a fresh `/api/config` that must say `local: true`, the
 * canvas token, then one read of the ticket or epic that refuses unless it is
 * still in the state the owner saw (and, while executing, still held by the
 * same holder), the board page for the owner cookie, and the POST without the
 * agent header. A step that refuses makes no later request. When the read or
 * the server's refusal says what state it is in now, the outcome carries it,
 * so the screen can offer that state's moves again.
 *
 * What each move does, read from the server's code: start claims the ticket
 * as "human" (atomic, so an agent that took it first wins and the server says
 * so); done and failed finish it through the same path as an agent's
 * completion, the note becoming its result or its error; release, re-queue and
 * reopen put it back in the ready queue (approved), clearing the claim, the
 * error or the result, the note kept only on its audit trail; re-propose sends
 * a rejected ticket back to proposed, or to approved when it was rejected
 * after its approval (the server puts it back where it was). The gate moves
 * put it back to proposed, behind the owner's approval, the reason kept on its
 * audit trail.
 */
import { answeredState, ownerPost, plain, request, serverReason, type ApproveOptions } from "./approve.js";

/** Which server endpoint a move goes through (file comment). */
export type MoveDoor = "board" | "gate" | "epic";

/** One move the server allows a person to make in a given state. */
export type MoveOption = {
  /** The state it moves into: the `to` the server takes. */
  to: string;
  /** What it is called, lower case, an imperative: "release", "mark done". */
  label: string;
  /** The label of the note prompt: what the note is for. */
  notePrompt: string;
  door: MoveDoor;
};

const board = (to: string, label: string, notePrompt: string): MoveOption => ({ to, label, notePrompt, door: "board" });
const gate = (to: string, label: string, notePrompt: string): MoveOption => ({ to, label, notePrompt, door: "gate" });
const epic = (to: string, label: string, notePrompt: string): MoveOption => ({ to, label, notePrompt, door: "epic" });

const START = board("executing", "start", "Note (optional)");
const COMPLETE = board("done", "mark done", "What you did (optional)");
const GIVE_UP = board("failed", "mark failed", "What blocked it (optional)");
const RELEASE = board("approved", "release", "Note (optional)");
const REQUEUE = board("approved", "re-queue", "Why it deserves another go (optional)");
const REOPEN = board("approved", "reopen to the queue", "What is still missing (optional)");
const REPROPOSE = board("proposed", "re-propose", "What changed your mind (optional)");
const TASK_UNAPPROVE = gate("proposed", "send back to proposed", "Why it is not ready (optional)");
const TASK_REOPEN = gate("proposed", "reopen to proposed", "What is still missing (optional)");
const EPIC_UNAPPROVE = epic("proposed", "send back to proposed", "Why it is not ready (optional)");
const EPIC_REOPEN = epic("proposed", "reopen", "What is still missing (optional)");
const EPIC_RETIRE = epic("rejected", "retire", "Why it should not have run (optional)");
const EPIC_REPROPOSE = epic("proposed", "re-propose", "What changed your mind (optional)");

/**
 * A ticket's moves out of each state, primary first: the server's
 * `humanMoveTargets`, then its `taskGateMoveTargets` less the one row both
 * have (rejected to proposed). `proposed` is absent on purpose.
 */
export const TICKET_MOVES: Readonly<Record<string, readonly MoveOption[]>> = {
  approved: [START, TASK_UNAPPROVE],
  executing: [COMPLETE, GIVE_UP, RELEASE],
  failed: [REQUEUE],
  done: [REOPEN, TASK_REOPEN],
  rejected: [REPROPOSE],
};

/** An epic's moves out of each state: the server's `epicMoveTargets`. `proposed` is absent on purpose. */
export const EPIC_MOVES: Readonly<Record<string, readonly MoveOption[]>> = {
  approved: [EPIC_UNAPPROVE],
  done: [EPIC_REOPEN, EPIC_RETIRE],
  rejected: [EPIC_REPROPOSE],
};

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

/** Every move the server allows on a ticket in `state`; none for proposed, or a state it does not know. */
export function ticketMovesFor(state: string): readonly MoveOption[] {
  return own(TICKET_MOVES, state) ?? [];
}

/** Every move the server allows on an epic in `state`; none for proposed, or a state it does not know. */
export function epicMovesFor(state: string): readonly MoveOption[] {
  return own(EPIC_MOVES, state) ?? [];
}

/** What `M` acts on: a ticket or an epic, as the board read last showed it. */
export type MoveTarget = {
  kind: "ticket" | "epic";
  id: string;
  /** A ticket's ref; an epic has none. */
  ref?: string;
  title: string;
  /** Its state when the owner pressed `M`: the server must still have it. */
  state: string;
  /** While executing: who holds it, for how many minutes, and whether the claim is live or outlived its lease (unknown: absent). */
  holder?: string;
  minutesHeld?: number;
  lease?: "live" | "stalled";
  /** An epic's tickets that are approved and so unclaimed: at most this many go back to proposed with it. */
  approved?: number;
};

/** The moves for `t` in its state. */
export function movesFor(t: Pick<MoveTarget, "kind" | "state">): readonly MoveOption[] {
  return t.kind === "epic" ? epicMovesFor(t.state) : ticketMovesFor(t.state);
}

/** Who holds a ticket the owner started: the name the server's `start` claims it under. */
export const OWNER_HOLDER = "human";

/**
 * Whether the pane asks (a `y`) before it sends this move. It does where the
 * move cannot be put back with one more move: it takes an executing ticket
 * from an agent (any holder but the owner, or one the board did not name), it
 * clears a done ticket's result, or it is an epic's and moves tickets with it.
 * Every other move is sent when it is picked.
 */
export function moveAsks(t: MoveTarget, m: MoveOption): boolean {
  if (t.kind === "epic" || m.door === "epic") return true;
  if (t.state === "done") return true;
  return t.state === "executing" && t.holder !== OWNER_HOLDER;
}

/** The longest note the pane sends (and the note prompt takes). */
export const MOVE_NOTE_MAX = 500;

export type MoveOutcome = {
  target: MoveTarget;
  move: MoveOption;
  /** The note as it was sent (or would have been); empty for none. */
  note: string;
  /** The server answered the move with it moved. */
  moved: boolean;
  /** The state the server answered with, when it moved it. */
  state?: string;
  /** For an epic: the tickets the server sent back to proposed with it, by ref (or id). */
  unapproved?: string[];
  /** Why it was not moved, in plain words; absent when it was. */
  refused?: string;
  /** Not moved, and it is in this state now (the fresh read, or the server's refusal said so): its moves can be offered again. */
  now?: { state: string; holder?: string };
};

const ON_THE_WEB = "move it on the web page";

/** The note as the pane sends it: control characters become a space, then trimmed. */
export function moveNote(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

const oneLine = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

export const moveTargetLabel = (t: MoveTarget) =>
  t.kind === "epic" ? `epic "${oneLine(t.title) || t.id}"` : `${t.ref ?? t.id.slice(0, 8)}${t.title ? ` "${oneLine(t.title)}"` : ""}`;

/** "12m", "3h 5m". */
function heldFor(minutes: number | undefined): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) return "";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

type Said = { text: string; state?: string };

/** The server's answer to a refused move, in its own words, and the state it says the thing is in; a lost start names who won it. */
async function moveRefusal(res: Response): Promise<Said> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown; claimedBy?: unknown; state?: unknown };
    const state = typeof body.state === "string" && body.state ? body.state : undefined;
    if (body.error === "already_claimed" && typeof body.claimedBy === "string") return { text: `${plain(body.claimedBy)} claimed it first`, state: "executing" };
    const said = typeof body.message === "string" && body.message ? body.message : typeof body.error === "string" ? body.error : "";
    if (said) return { text: plain(said), ...(state ? { state } : {}) };
  } catch {
    /* not JSON */
  }
  return { text: text.trim() && !text.trimStart().startsWith("<") ? plain(text) : `HTTP ${res.status}` };
}

/** The path and body a move posts. */
export function movePost(target: MoveTarget, move: MoveOption, note: string): { path: string; body: Record<string, string> } {
  const id = encodeURIComponent(target.id);
  const field = move.door === "board" ? "note" : "reason";
  const path = move.door === "epic" ? `/api/canvas/epics/${id}/move` : move.door === "gate" ? `/api/canvas/tasks/${id}/move` : `/api/canvas/actions/${id}/move`;
  return { path, body: note ? { to: move.to, [field]: note } : { to: move.to } };
}

/** The refs (or ids) of the tickets an epic move sent back to proposed, from its answer. */
function unapprovedOf(body: unknown): string[] | undefined {
  const b = body as { unapproved?: unknown; unapprovedCount?: unknown } | null;
  if (!b || typeof b !== "object") return undefined;
  const list = Array.isArray(b.unapproved) ? b.unapproved : [];
  const refs = list.map((x) => {
    const t = x as { ticketId?: unknown; id?: unknown };
    return typeof t.ticketId === "string" && t.ticketId ? plain(t.ticketId) : typeof t.id === "string" ? plain(t.id).slice(0, 8) : "";
  }).filter(Boolean);
  const n = typeof b.unapprovedCount === "number" ? b.unapprovedCount : refs.length;
  // The count is the truth; refs fill it as far as the list goes.
  return refs.length >= n ? refs : [...refs, ...Array(Math.max(0, n - refs.length)).fill("?")];
}

/**
 * Make one move, with an optional note (the reason, on the gate and epic
 * doors). Never throws: every way it does not move comes back as `refused`,
 * and a step that refuses makes no later request. A move the matrix does not
 * allow from the state the owner saw makes no request at all.
 */
export async function moveFromPane(target: MoveTarget, move: MoveOption, noteText: string, opts: ApproveOptions): Promise<MoveOutcome> {
  const note = moveNote(noteText);
  const refuse = (refused: string, now?: MoveOutcome["now"]): MoveOutcome => ({ target, move, note, moved: false, refused, ...(now ? { now } : {}) });
  if (!movesFor(target).some((m) => m.to === move.to && m.label === move.label && m.door === move.door)) {
    return refuse(`${target.kind === "epic" ? "an epic" : "a ticket"} that is ${target.state} cannot be moved that way`);
  }
  if (note.length > MOVE_NOTE_MAX) return refuse(`the note is over ${MOVE_NOTE_MAX} characters`);

  const id = encodeURIComponent(target.id);
  let now: MoveOutcome["now"];
  const { path, body } = movePost(target, move, note);
  const call = await ownerPost(path, body, {
    ...opts,
    onTheWeb: ON_THE_WEB,
    // Still as the owner saw it, read now: a ticket or epic that moved, or changed hands, is not moved.
    before: async (base, token, timeoutMs) => {
      const res = await request(`${base}/api/canvas/actions/${id}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, timeoutMs);
      if (!res.ok) return `the server said: ${await serverReason(res)}`;
      let action: { state?: unknown; claimedBy?: unknown } | undefined;
      try {
        action = ((await res.json()) as { action?: { state?: unknown; claimedBy?: unknown } }).action;
      } catch {
        action = undefined;
      }
      const state = typeof action?.state === "string" ? action.state : "";
      const holder = typeof action?.claimedBy === "string" ? action.claimedBy : "";
      if (state !== target.state) {
        if (state) now = { state, ...(holder ? { holder } : {}) };
        return `it is ${state ? `"${plain(state)}"` : "in another state"} now, not "${target.state}": nothing was moved`;
      }
      if (target.state === "executing" && target.holder && holder && holder !== target.holder) {
        now = { state, holder };
        return `${plain(holder)} holds it now, not ${plain(target.holder)}: nothing was moved`;
      }
      return undefined;
    },
  });
  if (!call.ok) return refuse(call.refused, now);
  const res = call.res;
  if (!res.ok) {
    const said = await moveRefusal(res);
    return refuse(`the server said: ${said.text}`, said.state && said.state !== target.state ? { state: said.state } : undefined);
  }
  let answer: unknown;
  try {
    answer = await res.clone().json();
  } catch {
    answer = undefined;
  }
  const state = await answeredState(res);
  // Re-propose lands in approved when the ticket was rejected after its approval.
  const landed = state === move.to || (move.label === REPROPOSE.label && move.door === "board" && state === "approved");
  if (!landed) return refuse(`the server answered ${state ? `"${plain(state)}"` : "without it"}`);
  const unapproved = move.door === "epic" ? unapprovedOf(answer) : undefined;
  return { target, move, note, moved: true, state, ...(unapproved ? { unapproved } : {}) };
}

/** Who holds it, in words, for the moves that take it from an agent: "" when nobody does. */
export function holderSentence(t: MoveTarget): string {
  if (t.kind !== "ticket" || t.state !== "executing" || !t.holder) return "";
  const held = heldFor(t.minutesHeld);
  const who = `${oneLine(t.holder)} has held it${held ? ` for ${held}` : ""}`;
  if (t.lease === "stalled") return `${who} and is stalled: no heartbeat within its lease.`;
  if (t.lease === "live") return `Still live: ${who} and reported within its lease. It may be working on it right now.`;
  return `${oneLine(t.holder)} holds it.`;
}

/** The confirm question: what will be moved, and where. */
export function moveQuestion(t: MoveTarget, m: MoveOption): string {
  // The verb, what is moved, then the rest of the label: "Send TDM-9 back to proposed?", "Mark TDM-9 done?".
  const [verb, ...rest] = m.label.split(" ");
  return `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${moveTargetLabel(t)}${rest.length ? ` ${rest.join(" ")}` : ""}?`;
}

/** What an epic move does to the epic's tickets: those approved with it and not started go back with it. */
function cascadeSentence(t: MoveTarget): string {
  const n = t.approved ?? 0;
  if (!n) return "No ticket of it is waiting in the queue, so none moves with it.";
  const these = n === 1 ? "Its 1 approved ticket nobody has started goes" : `Its ${n} approved tickets nobody has started go`;
  return `${these} back to proposed with it, except one you approved on its own. Executing and finished tickets are not touched.`;
}

/** What the move does, in plain words, from the server code (see the file comment). Who holds it is `holderSentence`. */
export function moveConsequence(t: MoveTarget, m: MoveOption): string {
  if (m.door === "epic") {
    const what =
      m.label === "send back to proposed"
        ? "The epic goes back to proposed, to be approved again."
        : m.label === "reopen"
          ? "The epic is not finished after all: it goes back to proposed, to be approved and run again."
          : m.label === "retire"
            ? "The epic drained and should not have run: it is archived as rejected. It can be re-proposed later."
            : "The epic goes back to proposed, to be approved or rejected again.";
    return `${what} ${cascadeSentence(t)}`;
  }
  switch (`${m.door}:${m.label}`) {
    case "board:start":
      return "You claim it: it moves to executing, held by human, and no agent can take it while you hold it.";
    case "board:mark done":
      return "It moves to done, with any note you gave as its result, and the claim ends.";
    case "board:mark failed":
      return "It moves to failed, with any note you gave as the reason, and the claim ends.";
    case "board:release":
      return "The claim is cleared and it goes back to the ready queue (approved) for any agent to take.";
    case "board:re-queue":
      return "The error is cleared and it goes back to the ready queue (approved) for another attempt.";
    case "board:reopen to the queue":
      return "Its result is cleared and it goes back to the ready queue (approved), as it is: the plan was fine, the work was short.";
    case "board:re-propose":
      return "It goes back to proposed, to be approved or rejected again. If it was rejected after its approval, the server puts it back to approved.";
    case "gate:send back to proposed":
      return "It leaves the ready queue and waits on you at the gate (proposed), so nobody starts it until it is approved again.";
    case "gate:reopen to proposed":
      return "Its result and claim are cleared and it goes back to proposed, to be approved again before anyone works it.";
  }
  return `It moves to ${m.to}.`;
}

/** Where the note goes, for the line over its prompt. */
export function notePromptLine(t: MoveTarget, m: MoveOption): string {
  const where =
    m.to === "done"
      ? "it becomes the ticket's result, word for word"
      : m.to === "failed"
        ? "it becomes the reason it failed, word for word"
        : m.door === "board"
          ? "it is kept word for word on the ticket's history"
          : `it is kept word for word on the ${t.kind === "epic" ? "epic's" : "ticket's"} history, where the next worker reads it`;
  return `${moveQuestion(t, m).replace(/\?$/, "")}. ${m.door === "board" ? "A note" : "A reason"} is optional: ${where}. ${moveAsks(t, m) ? "Enter with none goes on." : "Enter moves it, with or without one."}`;
}

/** The pick footer's first line: what `M` acts on, and its state. */
export function movePickLine(t: MoveTarget): string {
  return `Move ${moveTargetLabel(t)}, now ${t.state}:`;
}

/** What `M` says when there is no move (proposed, or a state the server has no move from). */
export function noMoveSentence(t: MoveTarget): string {
  const name = t.kind === "epic" ? moveTargetLabel(t) : (t.ref ?? moveTargetLabel(t));
  if (t.state !== "proposed") return `${name} is ${t.state}: the server has no move from there.`;
  return t.kind === "epic"
    ? `${name} is proposed: no move takes it out. Approve it (A, in its plan) or reject it (X).`
    : `${name} is proposed: no move takes it out. Approve it (A, under Waiting on you or in its plan) or reject it (X).`;
}

/** "TDM-1", "TDM-1 and TDM-2", "TDM-1, TDM-2 and 3 more". */
function refList(refs: string[]): string {
  const shown = refs.slice(0, 6);
  const rest = refs.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/** The footer after a move: what the server did, or why nothing was moved. */
export function describeMove(o: MoveOutcome): string {
  if (!o.moved) return `Not moved: ${o.refused ?? "unknown"}.${o.now && movesFor({ kind: o.target.kind, state: o.now.state }).length ? " Its moves now are below." : ""}`;
  const label = moveTargetLabel(o.target);
  const said = o.note ? ` Your ${o.move.door === "board" ? "note" : "reason"}: "${plain(o.note)}"` : "";
  if (o.move.door === "epic") {
    const head =
      o.move.label === "retire"
        ? `Retired ${label}: archived as rejected.`
        : o.move.label === "reopen"
          ? `Reopened ${label}: it waits on you again.`
          : o.move.label === "re-propose"
            ? `Re-proposed ${label}: it waits on you again.`
            : `Sent ${label} back to proposed.`;
    const n = o.unapproved?.length ?? 0;
    const left = n ? ` ${n} ${n === 1 ? "ticket" : "tickets"} left the ready queue: ${refList(o.unapproved!)}.` : " No ticket left the ready queue.";
    return `${head}${left}${said}`;
  }
  switch (`${o.move.door}:${o.move.label}`) {
    case "board:start":
      return `Started ${label}: you hold it now.${said}`;
    case "board:mark done":
      return `Marked ${label} done.${said}`;
    case "board:mark failed":
      return `Marked ${label} failed.${said}`;
    case "board:release":
      return `Released ${label}: back in the ready queue.${said}`;
    case "board:re-queue":
      return `Re-queued ${label}: back in the ready queue.${said}`;
    case "board:reopen to the queue":
      return `Reopened ${label}: back in the ready queue.${said}`;
    case "board:re-propose":
      return o.state === "approved"
        ? `Restored ${label} to approved: it was rejected after its approval.${said}`
        : `Re-proposed ${label}: it waits on you again.${said}`;
    case "gate:send back to proposed":
      return `Sent ${label} back to proposed: it waits on you again.${said}`;
    case "gate:reopen to proposed":
      return `Reopened ${label} to proposed: it waits on you again.${said}`;
  }
  return `Moved ${label} to ${o.state ?? o.move.to}.${said}`;
}
