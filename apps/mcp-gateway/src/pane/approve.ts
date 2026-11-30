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
 * put in a message. Reject is not offered, nor approving several at once.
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
function plain(s: string): string {
  const t = s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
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
async function serverReason(res: Response): Promise<string> {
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

/**
 * Approve one proposed epic or ticket. Never throws: every way it does not
 * approve comes back as `refused`, and a step that refuses makes no later
 * request.
 */
export async function approveFromPane(target: ApproveTarget, opts: ApproveOptions): Promise<ApproveOutcome> {
  const refuse = (refused: string): ApproveOutcome => ({ target, approved: false, refused });
  const why = opts.check();
  if (why.length) return refuse(why.join(", and "));

  const base = opts.apiUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 5000;

  // Local mode, asked now: a server restarted with sign-in on must not be approved through a cookie.
  let config: { local?: unknown } | null = null;
  try {
    const res = await request(`${base}/api/config`, { headers: { Accept: "application/json" } }, timeoutMs);
    if (res.ok) config = (await res.json()) as { local?: unknown } | null;
  } catch {
    config = null;
  }
  if (!config || typeof config !== "object") return refuse(`the server's config could not be read: ${ON_THE_WEB}`);
  if (config.local !== true) return refuse(`the server is not in local mode: ${ON_THE_WEB}`);

  let token: string;
  try {
    token = await opts.canvasToken();
  } catch {
    return refuse(`the canvas could not be reached: ${ON_THE_WEB}`);
  }

  let cookie: string | undefined;
  try {
    const res = await request(`${base}/c/${encodeURIComponent(opts.code)}`, { headers: { Accept: "text/html" }, redirect: "manual" }, timeoutMs);
    cookie = ownerCookie(res);
    await res.body?.cancel().catch(() => undefined);
  } catch {
    cookie = undefined;
  }
  if (!cookie) return refuse(`the board page gave no owner cookie: ${ON_THE_WEB}`);

  let res: Response;
  try {
    res = await request(
      `${base}/api/canvas/actions/${encodeURIComponent(target.id)}/approve`,
      // No X-Tandem-Agent: the server would take the caller for that agent, not the owner.
      { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${token}`, Cookie: `${OWNER_COOKIE}=${cookie}` } },
      timeoutMs
    );
  } catch {
    // A timeout is client-side: the approval may still have landed. The reload shows which.
    return refuse(`the server did not answer; the board below shows whether it landed`);
  } finally {
    cookie = undefined;
  }
  if (!res.ok) return refuse(`the server said: ${await serverReason(res)}`);
  let state = "";
  try {
    const body = (await res.json()) as { action?: { state?: unknown } };
    state = typeof body.action?.state === "string" ? body.action.state : "";
  } catch {
    /* unreadable answer */
  }
  if (state !== "approved") return refuse(`the server answered ${state ? `"${plain(state)}"` : "without the action"}`);
  return { target, approved: true };
}

const label = (t: ApproveTarget) => (t.kind === "epic" ? `epic "${t.title || t.id}"` : `${t.ref}${t.title ? ` "${t.title}"` : ""}`);

/** The confirm question for `A`: what will be approved, before the `y`. */
export function approveQuestion(t: ApproveTarget): string {
  if (t.kind === "ticket") return `Approve ${label(t)}?`;
  const n = t.proposed;
  const under = n ? ` It has ${n} proposed ${n === 1 ? "ticket" : "tickets"}; the server releases ${n === 1 ? "it" : "them"} unless one needs its own approval.` : " It has no proposed tickets.";
  return `Approve ${label(t)}?${under}`;
}

/** One line for the footer after an approval: what the server did, or why nothing was approved. */
export function describeApproval(o: ApproveOutcome): string {
  if (!o.approved) return `Not approved: ${o.refused ?? "unknown"}.`;
  if (o.target.kind === "ticket") return `Approved ${label(o.target)}.`;
  return `Approved ${label(o.target)}. The board below is what the server now shows; a ticket that needs its own approval still waits here.`;
}
