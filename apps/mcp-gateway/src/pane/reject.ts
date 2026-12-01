/**
 * Rejecting a proposed epic or ticket from the pane, with the owner's reason,
 * in local mode only.
 *
 * Rejecting is `POST /api/canvas/actions/{id}/reject` with `{"reason": "..."}`
 * (apps/api/internal/api/action_handler.go `RejectAction`). Like approving, the
 * server takes it only from a caller it sees as a signed-in human, so the pane
 * takes approve's steps (`ownerPost` in pane/approve.ts): the terminal check it
 * is handed, a fresh `/api/config` that must say `local: true`, the canvas
 * token, the board page for the owner cookie, and the POST without the agent
 * header. One step is added before the cookie: the action is read again, and
 * anything but `proposed` refuses, because the server would also reject an
 * approved ticket nobody has claimed, and the pane rejects proposals only.
 *
 * The reason is required here (the server would take none): it is what the
 * proposing agent reads and answers. It is sent as typed: trimmed, control
 * characters replaced by a space, at most REJECT_REASON_MAX characters (a
 * longer one refuses rather than being cut).
 *
 * What the server does, read from its code: the action moves proposed →
 * rejected and the reason is stored on it and on its audit trail. A rejected
 * ticket wakes the agents waiting on the canvas's queue with the reason, and
 * its author can amend it and send it back (`/resubmit`). Rejecting an epic
 * moves the epic alone: none of its tickets is touched, so its proposed
 * tickets stay proposed and each waits on its own. `M` on it later
 * re-proposes it (pane/move.ts).
 */
import {
  answeredState,
  ownerPost,
  plain,
  request,
  serverReason,
  stillProposed,
  targetLabel,
  type ApproveOptions,
  type ApproveTarget,
  type BatchOutcome,
  type BatchTicket,
} from "./approve.js";

/** What `X` can reject: a proposed epic or a proposed ticket, the same shape `A` approves. */
export type RejectTarget = ApproveTarget;

/** The longest reason the pane sends (and the reason prompt takes). */
export const REJECT_REASON_MAX = 500;

export type RejectOutcome = {
  target: RejectTarget;
  /** The reason as it was sent (or would have been). */
  reason: string;
  /** The server answered the reject call with the action rejected. */
  rejected: boolean;
  /** Why it was not rejected, in plain words; absent when it was. */
  refused?: string;
};

const ON_THE_WEB = "reject it on the web page";

/** The reason as the pane sends it: control characters become a space, then trimmed. Nothing else changes. */
export function rejectReason(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

/**
 * Reject one proposed epic or ticket with `reason`. Never throws: every way it
 * does not reject comes back as `refused`, and a step that refuses makes no
 * later request. An empty reason makes no request at all.
 */
export async function rejectFromPane(target: RejectTarget, reasonText: string, opts: ApproveOptions): Promise<RejectOutcome> {
  const reason = rejectReason(reasonText);
  const refuse = (refused: string): RejectOutcome => ({ target, reason, rejected: false, refused });
  if (!reason) return refuse("a reason is required");
  if (reason.length > REJECT_REASON_MAX) return refuse(`the reason is over ${REJECT_REASON_MAX} characters`);

  const id = encodeURIComponent(target.id);
  const call = await ownerPost(`/api/canvas/actions/${id}/reject`, { reason }, {
    ...opts,
    onTheWeb: ON_THE_WEB,
    // Still proposed, read now: the server would also reject an approved ticket nobody has claimed.
    before: async (base, token, timeoutMs) => {
      const res = await request(`${base}/api/canvas/actions/${id}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, timeoutMs);
      if (!res.ok) return `the server said: ${await serverReason(res)}`;
      const state = await answeredState(res);
      if (state !== "proposed") return `it is ${state ? `"${plain(state)}"` : "not proposed"} now: the pane rejects only proposed work`;
      return undefined;
    },
  });
  if (!call.ok) return refuse(call.refused);
  const res = call.res;
  if (!res.ok) return refuse(`the server said: ${await serverReason(res)}`);
  const state = await answeredState(res);
  if (state !== "rejected") return refuse(`the server answered ${state ? `"${plain(state)}"` : "without the action"}`);
  return { target, reason, rejected: true };
}

/** What rejecting does, in plain words, from the server code (see the file comment). */
export function rejectConsequence(t: RejectTarget): string {
  const undo = "M on it later can re-propose it.";
  if (t.kind === "ticket") return `The agent that proposed it gets it back with your reason, and can change it and send it again. ${undo}`;
  const n = t.proposed;
  const stay = n ? ` Its ${n} proposed ${n === 1 ? "ticket stays" : "tickets stay"} proposed and each waits on you on its own.` : "";
  return `Only the epic is rejected: none of its tickets is touched.${stay} ${undo}`;
}

/** The confirm question for `X`: what will be rejected, before the reason and the `y`. */
export function rejectQuestion(t: RejectTarget): string {
  return `Reject ${targetLabel(t)}?`;
}

/** The line over the reason prompt: what is being rejected and who reads the reason. */
export function reasonPromptLine(t: RejectTarget): string {
  return t.kind === "ticket"
    ? `Rejecting ${targetLabel(t)}. Type why: the agent that proposed it reads this, word for word.`
    : `Rejecting ${targetLabel(t)}. Type why: it is kept with the rejection, word for word.`;
}

/**
 * The footer after a rejection: what the server rejected and the reason again
 * (cut to 200 characters), or why nothing was rejected. Lines split on "\n".
 */
export function describeRejection(o: RejectOutcome): string {
  if (!o.rejected) return `Not rejected: ${o.refused ?? "unknown"}.`;
  const said = `Rejected ${targetLabel(o.target)}. Your reason: "${plain(o.reason)}"`;
  return o.target.kind === "ticket" ? said : `${said}\nIts tickets were not touched; the board is what the server now shows.`;
}

/**
 * Reject several proposed tickets in one request, with one reason:
 * `POST /api/canvas/actions/reject-batch` with `{"ids": [...], "reason": "..."}`
 * (task_reject.go `RejectActionsBatch`), after a fresh read of each that
 * refuses the whole call when any is no longer proposed (the server would also
 * reject approved work nobody has claimed). The server answers per ticket; one
 * it refused is named with its words. Never throws; an empty reason makes no
 * request.
 */
export async function rejectBatchFromPane(tickets: BatchTicket[], reasonText: string, opts: ApproveOptions): Promise<BatchOutcome> {
  const reason = rejectReason(reasonText);
  const out: BatchOutcome = { verb: "reject", tickets, reason, sent: false, done: [], refused: [] };
  if (!tickets.length) return { ...out, refusedAll: "no ticket is picked" };
  if (!reason) return { ...out, refusedAll: "a reason is required" };
  if (reason.length > REJECT_REASON_MAX) return { ...out, refusedAll: `the reason is over ${REJECT_REASON_MAX} characters` };
  const call = await ownerPost("/api/canvas/actions/reject-batch", { ids: tickets.map((t) => t.id), reason }, { ...opts, onTheWeb: ON_THE_WEB, before: stillProposed(tickets) });
  if (!call.ok) return { ...out, refusedAll: call.refused, sent: call.refused.startsWith("the server did not answer") };
  const res = call.res;
  if (!res.ok) return { ...out, sent: true, refusedAll: `the server said: ${await serverReason(res)}` };
  let body: { rejected?: unknown; results?: unknown } = {};
  try {
    body = (await res.json()) as { rejected?: unknown; results?: unknown };
  } catch {
    return { ...out, sent: true, refusedAll: "the server's answer could not be read; the board below shows what landed" };
  }
  const rejected = new Set(Array.isArray(body.rejected) ? body.rejected.filter((x): x is string => typeof x === "string") : []);
  const results = Array.isArray(body.results) ? (body.results as { id?: unknown; message?: unknown; error?: unknown; outcome?: unknown }[]) : [];
  const why = (id: string) => {
    const r = results.find((x) => x?.id === id);
    const said = typeof r?.message === "string" && r.message ? r.message : typeof r?.error === "string" && r.error ? r.error : typeof r?.outcome === "string" ? r.outcome : "";
    return said ? `the server said: ${said}` : "the server did not reject it";
  };
  return {
    ...out,
    sent: true,
    done: tickets.filter((t) => rejected.has(t.id)),
    refused: tickets.filter((t) => !rejected.has(t.id)).map((ticket) => ({ ticket, why: why(ticket.id) })),
  };
}
