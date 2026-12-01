/**
 * Moving a ticket from the pane, as the owner, in local mode only: start it,
 * mark it done or failed, release a claim, re-queue a failure, reopen finished
 * work, re-propose a rejected ticket.
 *
 * Moving is `POST /api/canvas/actions/{id}/move` with `{"to": "...", "note":
 * "..."}` (apps/api/internal/api/task_move.go `MoveAction`), the call the web
 * board's move buttons make. The moves offered from each state are the
 * server's matrix (`humanMoveTargets`), in its order: a proposed ticket has
 * none, because it leaves only through approve or reject.
 *
 * The pane takes reject's steps (`ownerPost` in pane/approve.ts): the terminal
 * check it is handed, a fresh `/api/config` that must say `local: true`, the
 * canvas token, then one read of the ticket that refuses unless it is still in
 * the state the owner saw (and, while executing, still held by the same
 * holder), the board page for the owner cookie, and the POST without the agent
 * header. A step that refuses makes no later request.
 *
 * What each move does, read from the server's code: start claims the ticket
 * as "human" (atomic, so an agent that took it first wins and the server says
 * so); done and failed finish it through the same path as an agent's
 * completion, the note becoming its result or its error; release, re-queue and
 * reopen put it back in the ready queue (approved), clearing the claim, the
 * error or the result, the note kept only on its audit trail; re-propose sends
 * a rejected ticket back to proposed, or to approved when it was rejected
 * after its approval (the server puts it back where it was).
 */
import { answeredState, ownerPost, plain, request, serverReason, type ApproveOptions } from "./approve.js";

/** One move the server allows a person to make on a ticket in a given state. */
export type MoveOption = {
  /** The state it moves the ticket into: the `to` the server takes. */
  to: string;
  /** What it is called, lower case, an imperative: "release", "mark done". */
  label: string;
  /** The label of the note prompt: what the note is for. */
  notePrompt: string;
};

const START: MoveOption = { to: "executing", label: "start", notePrompt: "Note (optional)" };
const COMPLETE: MoveOption = { to: "done", label: "mark done", notePrompt: "What you did (optional)" };
const GIVE_UP: MoveOption = { to: "failed", label: "mark failed", notePrompt: "What blocked it (optional)" };
const RELEASE: MoveOption = { to: "approved", label: "release", notePrompt: "Note (optional)" };
const REQUEUE: MoveOption = { to: "approved", label: "re-queue", notePrompt: "Why it deserves another go (optional)" };
const REOPEN: MoveOption = { to: "approved", label: "reopen", notePrompt: "What is still missing (optional)" };
const REPROPOSE: MoveOption = { to: "proposed", label: "re-propose", notePrompt: "What changed your mind (optional)" };

/**
 * The moves out of each state, primary first: the server's `humanMoveTargets`
 * (and the web's `HUMAN_MOVES`). `proposed` is absent on purpose.
 */
export const TICKET_MOVES: Readonly<Record<string, readonly MoveOption[]>> = {
  approved: [START],
  executing: [COMPLETE, GIVE_UP, RELEASE],
  failed: [REQUEUE],
  done: [REOPEN],
  rejected: [REPROPOSE],
};

/** Every move the server allows on a ticket in `state`; none for proposed, or a state it does not know. */
export function ticketMovesFor(state: string): readonly MoveOption[] {
  return Object.prototype.hasOwnProperty.call(TICKET_MOVES, state) ? TICKET_MOVES[state] : [];
}

/** What `M` acts on: one ticket, as the board read last showed it. */
export type MoveTarget = {
  kind: "ticket";
  id: string;
  ref: string;
  title: string;
  /** Its state when the owner pressed `M`: the server must still have it. */
  state: string;
  /** While executing: who holds it, for how many minutes, and whether the claim outlived its lease. */
  holder?: string;
  minutesHeld?: number;
  stalled?: boolean;
};

/** The longest note the pane sends (and the note prompt takes). */
export const MOVE_NOTE_MAX = 500;

export type MoveOutcome = {
  target: MoveTarget;
  move: MoveOption;
  /** The note as it was sent (or would have been); empty for none. */
  note: string;
  /** The server answered the move with the ticket moved. */
  moved: boolean;
  /** The state the server answered with, when it moved it. */
  state?: string;
  /** Why it was not moved, in plain words; absent when it was. */
  refused?: string;
};

const ON_THE_WEB = "move it on the web page";

/** The note as the pane sends it: control characters become a space, then trimmed. */
export function moveNote(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

const oneLine = (s: string | undefined) => (s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

export const moveTargetLabel = (t: MoveTarget) => `${t.ref}${t.title ? ` "${oneLine(t.title)}"` : ""}`;

/** "12m", "3h 5m". */
function heldFor(minutes: number | undefined): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) return "";
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** The server's answer to a refused move, in its own words; a lost start names who won it. */
async function moveRefusal(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown; claimedBy?: unknown };
    if (body.error === "already_claimed" && typeof body.claimedBy === "string") return `${plain(body.claimedBy)} claimed it first`;
    const said = typeof body.message === "string" && body.message ? body.message : typeof body.error === "string" ? body.error : "";
    if (said) return plain(said);
  } catch {
    /* not JSON */
  }
  return text.trim() && !text.trimStart().startsWith("<") ? plain(text) : `HTTP ${res.status}`;
}

/**
 * Make one move on one ticket, with an optional note. Never throws: every way
 * it does not move comes back as `refused`, and a step that refuses makes no
 * later request. A move the matrix does not allow from the ticket's state
 * makes no request at all.
 */
export async function moveFromPane(target: MoveTarget, move: MoveOption, noteText: string, opts: ApproveOptions): Promise<MoveOutcome> {
  const note = moveNote(noteText);
  const refuse = (refused: string): MoveOutcome => ({ target, move, note, moved: false, refused });
  if (!ticketMovesFor(target.state).some((m) => m.to === move.to && m.label === move.label)) return refuse(`a ${target.state} ticket cannot be moved that way`);
  if (note.length > MOVE_NOTE_MAX) return refuse(`the note is over ${MOVE_NOTE_MAX} characters`);

  const id = encodeURIComponent(target.id);
  const call = await ownerPost(`/api/canvas/actions/${id}/move`, note ? { to: move.to, note } : { to: move.to }, {
    ...opts,
    onTheWeb: ON_THE_WEB,
    // Still as the owner saw it, read now: a ticket that moved, or changed hands, is not moved.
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
      if (state !== target.state) return `it is ${state ? `"${plain(state)}"` : "in another state"} now, not "${target.state}": nothing was moved`;
      const holder = typeof action?.claimedBy === "string" ? action.claimedBy : "";
      if (target.state === "executing" && target.holder && holder && holder !== target.holder) return `${plain(holder)} holds it now, not ${plain(target.holder)}: nothing was moved`;
      return undefined;
    },
  });
  if (!call.ok) return refuse(call.refused);
  const res = call.res;
  if (!res.ok) return refuse(`the server said: ${await moveRefusal(res)}`);
  const state = await answeredState(res);
  // Re-propose lands in approved when the ticket was rejected after its approval.
  const landed = state === move.to || (move.label === REPROPOSE.label && state === "approved");
  if (!landed) return refuse(`the server answered ${state ? `"${plain(state)}"` : "without the ticket"}`);
  return { target, move, note, moved: true, state };
}

/** Who holds it, in words, for the moves that take it from an agent: "" when nobody does. */
export function holderSentence(t: MoveTarget): string {
  if (t.state !== "executing" || !t.holder) return "";
  const held = heldFor(t.minutesHeld);
  const who = `${oneLine(t.holder)} has held it${held ? ` for ${held}` : ""}`;
  return t.stalled
    ? `${who} and is stalled: no heartbeat within its lease.`
    : `Still live: ${who} and reported within its lease. It may be working on it right now.`;
}

/** The confirm question: what will be moved, and where. */
export function moveQuestion(t: MoveTarget, m: MoveOption): string {
  const verb = m.label.charAt(0).toUpperCase() + m.label.slice(1);
  return `${verb} ${moveTargetLabel(t)}?`;
}

/** What the move does, in plain words, from the server code (see the file comment). Who holds it is `holderSentence`. */
export function moveConsequence(_t: MoveTarget, m: MoveOption): string {
  switch (m.label) {
    case "start":
      return "You claim it: it moves to executing, held by human, and no agent can take it while you hold it.";
    case "mark done":
      return `It moves to done, with any note you gave as its result, and the claim ends.`;
    case "mark failed":
      return `It moves to failed, with any note you gave as the reason, and the claim ends.`;
    case "release":
      return `The claim is cleared and it goes back to the ready queue (approved) for any agent to take.`;
    case "re-queue":
      return "The error is cleared and it goes back to the ready queue (approved) for another attempt.";
    case "reopen":
      return "Its result is cleared and it goes back to the ready queue (approved): it was not really finished.";
    case "re-propose":
      return "It goes back to proposed, to be approved or rejected again. If it was rejected after its approval, the server puts it back to approved.";
  }
  return `It moves to ${m.to}.`;
}

/** Where the note goes, for the line over its prompt. */
export function notePromptLine(t: MoveTarget, m: MoveOption): string {
  const where =
    m.to === "done" ? "it becomes the ticket's result" : m.to === "failed" ? "it becomes the reason it failed" : "it is kept on the ticket's history";
  return `${moveQuestion(t, m).replace(/\?$/, "")}. A note is optional: ${where}, word for word. Enter with none goes on.`;
}

/** The pick footer's first line: what `M` acts on, and its state. */
export function movePickLine(t: MoveTarget): string {
  return `Move ${moveTargetLabel(t)}, now ${t.state}:`;
}

/** What `M` says on a ticket with no move (proposed, or a state the server has no move from). */
export function noMoveSentence(t: MoveTarget): string {
  return t.state === "proposed"
    ? `${t.ref} is proposed: no move takes it out. Approve it (A, under Waiting on you or in its plan) or reject it (X).`
    : `${t.ref} is ${t.state}: the server has no move from there.`;
}

/** The footer after a move: what the server did, or why nothing was moved. */
export function describeMove(o: MoveOutcome): string {
  if (!o.moved) return `Not moved: ${o.refused ?? "unknown"}.`;
  const label = moveTargetLabel(o.target);
  const said = o.note ? ` Your note: "${plain(o.note)}"` : "";
  switch (o.move.label) {
    case "start":
      return `Started ${label}: you hold it now.${said}`;
    case "mark done":
      return `Marked ${label} done.${said}`;
    case "mark failed":
      return `Marked ${label} failed.${said}`;
    case "release":
      return `Released ${label}: back in the ready queue.${said}`;
    case "re-queue":
      return `Re-queued ${label}: back in the ready queue.${said}`;
    case "reopen":
      return `Reopened ${label}: back in the ready queue.${said}`;
    case "re-propose":
      return o.state === "approved"
        ? `Restored ${label} to approved: it was rejected after its approval.${said}`
        : `Re-proposed ${label}: it waits on you again.${said}`;
  }
  return `Moved ${label} to ${o.state ?? o.move.to}.${said}`;
}
