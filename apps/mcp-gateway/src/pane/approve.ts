/**
 * Approving a proposed epic or ticket from the pane, in local mode only.
 *
 * In local mode (no TANDEM_AUTH=google) the server has no sign-in: it treats
 * whoever holds its session cookie as the owner, and it hands that cookie to
 * anyone who loads the board page (apps/api/internal/api/local.go). Approving
 * is `POST /api/canvas/actions/{id}/approve`, which needs the canvas token AND
 * that cookie, and refuses a caller that names itself an agent
 * (X-Tandem-Agent). So the pane does what the browser does, in this order:
 *
 *   1. the terminal check it is handed (the pane hands it `answerRefusals`,
 *      the check `decisions answer` makes). A refusal makes no request at all.
 *   2. `GET /api/config`. Anything but a clear `local: true`, or a failed
 *      read, refuses and makes no other request.
 *   3. `GET /c/{code}`, the board page, for the owner cookie it sets.
 *   4. `POST /api/canvas/actions/{id}/approve` with the canvas token and that
 *      cookie, and without the agent header the Gateway sends on every call.
 *
 * The check is a required argument: there is no default that skips it and no
 * flag or env var that turns it off. The cookie lives in a local variable for
 * the length of one approval: it is never stored, written, printed, logged or
 * put in a message.
 *
 * Several proposed tickets picked under Waiting on you are approved in one
 * request, `POST /api/canvas/actions/approve-batch` with `{"ids": [...],
 * "approvedBy": "human"}` (the web board's body; the server takes the
 * approver from the caller), after a fresh read of each that refuses the whole
 * call when any is no longer proposed (`approveBatchFromPane`). Rejecting
 * several is reject.ts `rejectBatchFromPane`, the same way.
 *
 * `ownerPatch` and `ownerDelete` take the same steps and end in a PATCH or a
 * DELETE (a note saved from the pane, docs.ts `saveNoteFromPane`).
 *
 * A route under `/api/canvases/{code}/...` (a board's approval policy, its
 * name, deleting it, and `POST /api/canvases` to make one) sits behind the
 * server's RequireUser, which reads the session cookie and nothing else: those
 * calls pass `cookieOnly`, and send the cookie with no canvas token at all.
 *
 * Reject (pane/reject.ts) takes the same steps through `ownerPost`. The board
 * list (state.ts `loadBoardList`) reads through `ownerGet`: the config and
 * cookie steps alone, for one GET.
 */
import type { AnswerCheck } from "./answer.js";
import type { ApprovalRow } from "./render.js";

/** What `A` can approve: a proposed epic or a proposed ticket. */
export type ApproveTarget = Exclude<ApprovalRow, { kind: "count" }>;

/** The server's session cookie (apps/api/internal/api/auth_handler.go `sessionCookieName`). */
export const OWNER_COOKIE = "tandem_session";

export type ApproveOptions = {
  /** Why this process may not approve; empty for a human at a terminal. Required. */
  check: AnswerCheck;
  /** The server, e.g. http://127.0.0.1:7891. No trailing slash. */
  apiUrl: string;
  /** The canvas code: the board page loaded for the cookie is /c/{code}. */
  code: string;
  /** The canvas token (the Gateway's JWT for this canvas). */
  canvasToken: () => Promise<string>;
  /** Per request. Default 5000. */
  timeoutMs?: number;
};

export type ApproveOutcome = {
  target: ApproveTarget;
  /** The server answered the approve call with the action approved. */
  approved: boolean;
  /** Why it was not approved, in plain words; absent when it was. */
  refused?: string;
};

const ON_THE_WEB = "approve it on the web page";

/** Text from the server, safe for one footer line: control characters out, cut to 200. */
export function plain(s: string): string {
  const t = s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

export async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The owner cookie's value from a response's Set-Cookie headers, or undefined. */
function ownerCookie(res: Response): string | undefined {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
  for (const line of all) {
    const m = new RegExp(`(?:^|,\\s*)${OWNER_COOKIE}=([^;,\\s]+)`).exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** The server's reason, from its error body ({error} or {error, message}). */
export async function serverReason(res: Response): Promise<string> {
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as { message?: unknown; error?: unknown };
      const said = typeof body.message === "string" && body.message ? body.message : typeof body.error === "string" ? body.error : "";
      if (said) return plain(said);
    } catch {
      /* not JSON: use the text */
    }
    if (text.trim() && !text.trimStart().startsWith("<")) return plain(text);
  } catch {
    /* no body */
  }
  return `HTTP ${res.status}`;
}

/** What the shared owner steps came to: the server's answer to the POST, or why no POST was made (or answered). */
export type OwnerCall = { ok: true; res: Response } | { ok: false; refused: string };

/** Why `/api/config`, read now, does not allow acting as the owner: absent when it says `local: true`. */
async function localModeRefusal(base: string, timeoutMs: number, onTheWeb: string): Promise<{ refused: string } | undefined> {
  let config: { local?: unknown } | null = null;
  try {
    const res = await request(`${base}/api/config`, { headers: { Accept: "application/json" } }, timeoutMs);
    if (res.ok) config = (await res.json()) as { local?: unknown } | null;
  } catch {
    config = null;
  }
  if (!config || typeof config !== "object") return { refused: `the server's config could not be read: ${onTheWeb}` };
  if (config.local !== true) return { refused: `the server is not in local mode: ${onTheWeb}` };
  return undefined;
}

/** Load `page` for the owner cookie the server sets on it; undefined when it sets none. The page's body is not read. */
async function pageCookie(base: string, page: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await request(`${base}${page}`, { headers: { Accept: "text/html" }, redirect: "manual" }, timeoutMs);
    const cookie = ownerCookie(res);
    await res.body?.cancel().catch(() => undefined);
    return cookie;
  } catch {
    return undefined;
  }
}

/** What every owner write takes beyond ApproveOptions. */
export type OwnerWriteOptions = ApproveOptions & {
  /** Where to go instead, in the refusals: "approve it on the web page". */
  onTheWeb: string;
  /** After the token, before the cookie: a reason not to go on, or nothing. With `cookieOnly` it is handed no token (""). */
  before?: (base: string, token: string, timeoutMs: number) => Promise<string | undefined>;
  /** The route takes the session cookie alone (RequireUser): no canvas token is fetched or sent. */
  cookieOnly?: boolean;
  /** The page loaded for the cookie. Default: the board's, `/c/{code}`. */
  page?: string;
};

/**
 * The owner steps approve and reject share, in order: the terminal check, a
 * fresh `/api/config` that must say `local: true`, the canvas token (not with
 * `cookieOnly`), `before` (a last read that may refuse), the board page (or
 * `page`) for the owner cookie, then `POST {path}` with the token, the cookie
 * and `body` (JSON), and without the agent header. A step that refuses makes no later request. Never throws. The
 * cookie lives in a local variable for this one call and is dropped after it.
 */
export function ownerPost(path: string, body: unknown, opts: OwnerWriteOptions): Promise<OwnerCall> {
  return ownerSend("POST", path, body, opts);
}

/** `ownerPost`'s steps, ending in `PATCH {path}` (a note's body, a board's name). */
export function ownerPatch(path: string, body: unknown, opts: OwnerWriteOptions): Promise<OwnerCall> {
  return ownerSend("PATCH", path, body, opts);
}

/** `ownerPost`'s steps, ending in `DELETE {path}`, with no body. */
export function ownerDelete(path: string, opts: OwnerWriteOptions): Promise<OwnerCall> {
  return ownerSend("DELETE", path, undefined, opts);
}

/** The owner steps, ending in one request of `method`. The one place an owner write is sent from. */
async function ownerSend(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown, opts: OwnerWriteOptions): Promise<OwnerCall> {
  const refuse = (refused: string): OwnerCall => ({ ok: false, refused });
  const why = opts.check();
  if (why.length) return refuse(why.join(", and "));

  const base = opts.apiUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 5000;

  // Local mode, asked now: a server restarted with sign-in on must not be acted on through a cookie.
  const notLocal = await localModeRefusal(base, timeoutMs, opts.onTheWeb);
  if (notLocal) return refuse(notLocal.refused);

  let token = "";
  if (!opts.cookieOnly) {
    try {
      token = await opts.canvasToken();
    } catch {
      return refuse(`the canvas could not be reached: ${opts.onTheWeb}`);
    }
  }

  if (opts.before) {
    const stop = await opts.before(base, token, timeoutMs).catch(() => `the server did not answer: ${opts.onTheWeb}`);
    if (stop) return refuse(stop);
  }

  let cookie = await pageCookie(base, opts.page ?? `/c/${encodeURIComponent(opts.code)}`, timeoutMs);
  if (!cookie) return refuse(`the board page gave no owner cookie: ${opts.onTheWeb}`);

  try {
    const headers: Record<string, string> = { Accept: "application/json", Cookie: `${OWNER_COOKIE}=${cookie}` };
    if (!opts.cookieOnly) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    // No X-Tandem-Agent: the server would take the caller for that agent, not the owner.
    const res = await request(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, timeoutMs);
    return { ok: true, res };
  } catch {
    // A timeout is client-side: the call may still have landed. The reload shows which.
    return refuse(`the server did not answer; the board below shows whether it landed`);
  } finally {
    cookie = undefined;
  }
}

/**
 * What `ownerGet` came to: the server's answer, or why no GET was made (or
 * answered). `onTheWeb`: the config did not say local mode, or the page gave
 * no owner cookie, so the thing is to be done on the web page.
 */
export type OwnerRead = { ok: true; res: Response } | { ok: false; refused: string; onTheWeb: boolean };

/**
 * A read as the local owner, with the same steps as `ownerPost` minus what a
 * read does not need: a fresh `/api/config` that must say `local: true`, then
 * `page` (the dashboard, `/`) for the owner cookie, then `GET {path}` with that
 * cookie alone: no canvas token, no agent header. No terminal check: it writes
 * nothing. A step that refuses makes no later request. Never throws. The cookie
 * lives in a local variable for this one call and is dropped after it.
 */
export async function ownerGet(path: string, opts: { apiUrl: string; page: string; onTheWeb: string; timeoutMs?: number }): Promise<OwnerRead> {
  const base = opts.apiUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 5000;
  const notLocal = await localModeRefusal(base, timeoutMs, opts.onTheWeb);
  if (notLocal) return { ok: false, refused: notLocal.refused, onTheWeb: true };
  let cookie = await pageCookie(base, opts.page, timeoutMs);
  if (!cookie) return { ok: false, refused: `the page gave no owner cookie: ${opts.onTheWeb}`, onTheWeb: true };
  try {
    const res = await request(`${base}${path}`, { headers: { Accept: "application/json", Cookie: `${OWNER_COOKIE}=${cookie}` } }, timeoutMs);
    return { ok: true, res };
  } catch {
    return { ok: false, refused: "the server did not answer", onTheWeb: false };
  } finally {
    cookie = undefined;
  }
}

/** The action's state from a `{ action: { state } }` answer; "" when it has none. */
export async function answeredState(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { action?: { state?: unknown } };
    return typeof body.action?.state === "string" ? body.action.state : "";
  } catch {
    return "";
  }
}

/**
 * Approve one proposed epic or ticket. Never throws: every way it does not
 * approve comes back as `refused`, and a step that refuses makes no later
 * request.
 */
export async function approveFromPane(target: ApproveTarget, opts: ApproveOptions): Promise<ApproveOutcome> {
  const refuse = (refused: string): ApproveOutcome => ({ target, approved: false, refused });
  const call = await ownerPost(`/api/canvas/actions/${encodeURIComponent(target.id)}/approve`, undefined, { ...opts, onTheWeb: ON_THE_WEB });
  if (!call.ok) return refuse(call.refused);
  const res = call.res;
  if (!res.ok) return refuse(`the server said: ${await serverReason(res)}`);
  const state = await answeredState(res);
  if (state !== "approved") return refuse(`the server answered ${state ? `"${plain(state)}"` : "without the action"}`);
  return { target, approved: true };
}

export const targetLabel = (t: ApproveTarget) => (t.kind === "epic" ? `epic "${t.title || t.id}"` : `${t.ref}${t.title ? ` "${t.title}"` : ""}`);

/** The confirm question for `A`: what will be approved, before the `y`. */
export function approveQuestion(t: ApproveTarget): string {
  if (t.kind === "ticket") return `Approve ${targetLabel(t)}?`;
  const n = t.proposed;
  const named = t.refs?.length ? `: ${t.refs.slice(0, 8).join(", ")}${t.refs.length > 8 ? ` and ${t.refs.length - 8} more` : ""}` : "";
  const under = n ? ` It releases its ${n} proposed ${n === 1 ? "ticket" : "tickets"}${named}.` : " It has no proposed tickets.";
  return `Approve ${targetLabel(t)}?${under}`;
}

/** One line for the footer after an approval: what the server did, or why nothing was approved. */
export function describeApproval(o: ApproveOutcome): string {
  if (!o.approved) return `Not approved: ${o.refused ?? "unknown"}.`;
  if (o.target.kind === "ticket") return `Approved ${targetLabel(o.target)}.`;
  return `Approved ${targetLabel(o.target)}. The board below is what the server now shows. A ticket of it still proposed means the server is older than this pane: approve it in the plan (i, then A on the ticket).`;
}

// ── several at once ──

/** A proposed ticket picked under Waiting on you, as a batch call names it. */
export type BatchTicket = { id: string; ref: string; title: string };

/** What a batch approve or reject came to. */
export type BatchOutcome = {
  verb: "approve" | "reject";
  tickets: BatchTicket[];
  /** The reason sent with a reject. */
  reason?: string;
  /** The request was made (the marks clear). */
  sent: boolean;
  /** The ones the server approved or rejected. */
  done: BatchTicket[];
  /** The ones it did not, each with why. */
  refused: { ticket: BatchTicket; why: string }[];
  /** Why nothing was sent, or why the answer could not be read. */
  refusedAll?: string;
};

/**
 * The fresh read before a batch call: each ticket again, at once. Any that is
 * no longer proposed refuses the whole call, naming each and its state now.
 */
export function stillProposed(tickets: BatchTicket[]): (base: string, token: string, timeoutMs: number) => Promise<string | undefined> {
  return async (base, token, timeoutMs) => {
    const states = await Promise.all(
      tickets.map(async (t) => {
        const res = await request(`${base}/api/canvas/actions/${encodeURIComponent(t.id)}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, timeoutMs);
        return res.ok ? await answeredState(res) : `unreadable (${await serverReason(res)})`;
      })
    );
    const moved = tickets.map((t, i) => ({ t, state: states[i] })).filter((x) => x.state !== "proposed");
    if (!moved.length) return undefined;
    const list = moved.map((x) => `${x.t.ref} is ${x.state ? `"${plain(x.state)}"` : "not proposed"}`).join(", ");
    return `${list} now: nothing was sent, and the rest are still picked`;
  };
}

/**
 * Approve several proposed tickets in one request. Never throws: every way it
 * does not approve comes back as `refusedAll` or `refused`, and a step that
 * refuses makes no later request.
 */
export async function approveBatchFromPane(tickets: BatchTicket[], opts: ApproveOptions): Promise<BatchOutcome> {
  const out: BatchOutcome = { verb: "approve", tickets, sent: false, done: [], refused: [] };
  if (!tickets.length) return { ...out, refusedAll: "no ticket is picked" };
  const call = await ownerPost("/api/canvas/actions/approve-batch", { ids: tickets.map((t) => t.id), approvedBy: "human" }, { ...opts, onTheWeb: ON_THE_WEB, before: stillProposed(tickets) });
  if (!call.ok) return { ...out, refusedAll: call.refused, sent: call.refused.startsWith("the server did not answer") };
  const res = call.res;
  if (!res.ok) return { ...out, sent: true, refusedAll: `the server said: ${await serverReason(res)}` };
  let body: { approved?: unknown } = {};
  try {
    body = (await res.json()) as { approved?: unknown };
  } catch {
    return { ...out, sent: true, refusedAll: "the server's answer could not be read; the board below shows what landed" };
  }
  const approved = new Set(Array.isArray(body.approved) ? body.approved.filter((x): x is string => typeof x === "string") : []);
  return {
    ...out,
    sent: true,
    done: tickets.filter((t) => approved.has(t.id)),
    refused: tickets.filter((t) => !approved.has(t.id)).map((ticket) => ({ ticket, why: "the server skipped it; it was no longer proposed" })),
  };
}

/** "TDM-1", "TDM-1 and TDM-2", "TDM-1, TDM-2 and TDM-3". */
export function refsInWords(tickets: BatchTicket[]): string {
  const refs = tickets.map((t) => t.ref);
  return refs.length > 1 ? `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}` : (refs[0] ?? "");
}

/** The footer after a batch: what the server approved or rejected, each it refused and why, or why nothing was sent. Lines split on "\n". */
export function describeBatch(o: BatchOutcome): string {
  const Not = o.verb === "approve" ? "Not approved" : "Not rejected";
  if (o.refusedAll) return `${Not}: ${o.refusedAll}.`;
  const Did = o.verb === "approve" ? "Approved" : "Rejected";
  const lines: string[] = [];
  if (o.done.length) lines.push(`${Did} ${o.done.length}: ${refsInWords(o.done)}.${o.verb === "reject" && o.reason ? ` Your reason: "${plain(o.reason)}"` : ""}`);
  for (const r of o.refused) {
    const why = plain(r.why);
    lines.push(`${Not}: ${r.ticket.ref}. ${why.charAt(0).toUpperCase()}${why.slice(1)}.`);
  }
  return lines.join("\n") || `${Not}: the server named none of them.`;
}
