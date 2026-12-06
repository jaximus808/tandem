/**
 * The board's settings, over the whole screen (`s`): the approval policy, the
 * gate record and how many webhooks the board has.
 *
 * THE READS. Made once, when the view opens, and never on a board read:
 *
 *   - `GET /api/canvases/{code}`: the board's meta, for its approval policy.
 *     The route takes no credential (a local board is public); none is sent.
 *   - `GET /api/canvas/gate?days=30` through the gateway, with the canvas
 *     token: the gate record and the server's caveat and definition, which
 *     ship with the numbers.
 *   - as the owner (approve.ts `ownerGet`: a fresh `/api/config` that must say
 *     local mode, the board page for the cookie, then the read with the cookie
 *     alone): `GET /api/canvases/{code}/webhooks` and
 *     `GET /api/canvases/{code}/webhooks/deliveries?status=dead&limit=50`.
 *     Those routes take the session cookie and nothing else.
 *
 * A read that fails says so on its own line; the others still show.
 *
 * THE GATE RECORD is a diagnostic, never a target (apps/web GateRecord.tsx):
 * the figure is drawn plain, no colour and no bar, and never without the
 * server's caveat and definition. A gate answer that carries no caveat is not
 * shown at all.
 *
 * CHANGING THE POLICY (`P` in the view, `setPolicyFromPane`) is an owner write:
 * `PATCH /api/canvases/{code}/approval-policy` with `{"approvalPolicy": ...}`,
 * the web's ShareDialog body, through approve.ts `ownerPatch` with
 * `cookieOnly` (the route takes the session cookie and nothing else). Moving to
 * `auto` or `peer` takes the policy's name typed out, not a `y`: both let work
 * reach an agent without the owner seeing it first.
 */
import fs from "node:fs";
import path from "node:path";

import { decisionsPath } from "../decisions.js";
import { defaultDataDir } from "../up.js";
import { vcsEnabled } from "../vcs.js";
import { ownerGet, ownerPatch, plain, request, serverReason, type ApproveOptions } from "./approve.js";
import { docLine, wrapText } from "./docs.js";
import { heading, plural, screenHead } from "./render.js";
import type { PaneState } from "./state.js";
import { fit, painter, type Color, type Paint } from "./theme.js";

/**
 * The four approval policies, as the server stores them, in the order `P`
 * lists them and the web's picker offers them (apps/web provenance.ts
 * APPROVAL_POLICY_CHOICES): auto, the default for a new board, then plan
 * (`epic` on the wire), then strict and peer.
 */
export const POLICIES = ["auto", "epic", "strict", "peer"] as const;
export type ApprovalPolicy = (typeof POLICIES)[number];

export const isPolicy = (s: unknown): s is ApprovalPolicy => typeof s === "string" && (POLICIES as readonly string[]).includes(s);

/**
 * Plan mode: what the pane and the web call the `epic` policy. Every write
 * sends `epic`: the server stores `epic` and, once it takes `plan` as an alias
 * for it (TDM-95), stores `epic` for that too, so `epic` works on either.
 */
export const PLAN = "plan";

/** The policy's name as a person reads it: `epic` is plan, the others their own word. */
export const policyName = (p: ApprovalPolicy): string => (p === "epic" ? PLAN : p);

/**
 * What the pane calls `auto`: what it does. The server's policy births every
 * agent ticket approved, and a ticket proposed with `requiresApproval` still
 * waits; the gateway's proposal check (decisions.ts proposalReasons) sets that
 * on a ticket that trips one of the owner's rules or names something new.
 */
export const EXCEPTION_NAME = "approve by exception";
export const EXCEPTION_SENTENCE = "Agents start at once. A ticket waits only when it trips a rule or names something new.";
/** What approve by exception does not cover, said in its confirmation and in PANE.md. */
export const EXCEPTION_LIMIT =
  "Not covered: a ticket proposed through a gateway without that check (an older gateway, or one with TANDEM_VCS=0) is not held back, so work can reach an agent before the owner has seen it; the landing gate still checks its diff.";

/**
 * The policy in one sentence, as the web's Settings says it
 * (apps/web/src/lib/provenance.ts approvalPolicySentence), except `auto`,
 * which the pane names by what it does with the proposal check in front of it.
 */
export function policySentence(p: ApprovalPolicy): string {
  switch (p) {
    case "strict":
      return "Every agent-proposed task waits for approval.";
    case "auto":
      return EXCEPTION_SENTENCE;
    case "peer":
      return "Agent tasks wait for approval, and another agent can give it, not only the owner.";
    case "epic":
      return "Approve an epic once; its tasks flow without per-task approval.";
  }
}

export type PolicyRead = { ok: true; policy: ApprovalPolicy } | { ok: false; why: string };

/** One population's counts, as `GET /api/canvas/gate` sends them. */
export type GateTally = {
  decided: number;
  pending: number;
  rejected: number;
  amended: number;
  intervened: number;
  ratePct: number;
  hasRate: boolean;
  ungatedAuto: number;
  rejectionsUndone: number;
  postWorkBounces: number;
};

export type GateRead = { ok: true; windowDays: number; window: GateTally; allTime: GateTally; caveat: string; definition: string[] } | { ok: false; why: string };

/** How many webhooks the board has, and how many deliveries the server gave up on (`dead`), at most DEAD_LIMIT counted. */
export type WebhooksRead = { ok: true; webhooks: number; dead: number } | { ok: false; why: string };

export type SettingsRead = {
  policy: PolicyRead;
  gate: GateRead;
  webhooks: WebhooksRead;
  /** The decision gate is on for this machine (`gateOnHere`). */
  gateOn?: boolean;
};

/** The settings as the live screen holds them (keys.ts `ui.settings`). */
export type SettingsView = {
  /** What reading them returned; absent while they are being read. */
  read?: SettingsRead;
  /** The first line of the body shown. */
  scroll: number;
  /** Why nothing was read (no board on screen). */
  none?: string;
};

/** The gate record's window, in days: the web's. */
export const GATE_DAYS = 30;
/** The most failed deliveries counted: the web's page. At this many, the count says "or more". */
export const DEAD_LIMIT = 50;

type Obj = Record<string, unknown>;
type Env = Record<string, string | undefined>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Why a gateway read failed, in the server's words. */
function whyOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^GET \S+ failed: (\d+) (.*)$/s.exec(raw);
  if (!m) return plain(raw);
  let said = m[2];
  try {
    const body = obj(JSON.parse(m[2]));
    said = typeof body.error === "string" ? body.error : said;
  } catch {
    /* not JSON */
  }
  return plain(`${m[1]} ${said}`);
}

/**
 * The board's approval policy, read now: `GET /api/canvases/{code}`, with no
 * credential. A board with no policy stored is on `epic`, the server's default.
 */
export async function readPolicy(apiUrl: string, code: string, timeoutMs = 5000): Promise<PolicyRead> {
  const base = apiUrl.replace(/\/$/, "");
  let res: Response;
  try {
    res = await request(`${base}/api/canvases/${encodeURIComponent(code)}`, { headers: { Accept: "application/json" } }, timeoutMs);
  } catch {
    return { ok: false, why: "the server did not answer" };
  }
  if (!res.ok) return { ok: false, why: `the server said: ${await serverReason(res)}` };
  let body: Obj;
  try {
    body = obj(await res.json());
  } catch {
    return { ok: false, why: "the server's answer was not the board" };
  }
  const p = body.approvalPolicy;
  if (p === undefined || p === "" || p === PLAN) return { ok: true, policy: "epic" };
  return isPolicy(p) ? { ok: true, policy: p } : { ok: false, why: `the server named a policy the pane does not know ("${plain(String(p))}")` };
}

const tally = (v: unknown): GateTally => {
  const t = obj(v);
  return {
    decided: num(t.decided),
    pending: num(t.pending),
    rejected: num(t.rejected),
    amended: num(t.amended),
    intervened: num(t.intervened),
    ratePct: num(t.ratePct),
    hasRate: t.hasRate === true,
    ungatedAuto: num(t.ungatedAuto),
    rejectionsUndone: num(t.rejectionsUndone),
    postWorkBounces: num(t.postWorkBounces),
  };
};

/** `GET /api/canvas/gate?days=30` through the gateway. An answer without the caveat is refused: the figure never shows without it. */
export async function readGate(get: (path: string) => Promise<unknown>): Promise<GateRead> {
  let got: Obj;
  try {
    got = obj(await get(`/api/canvas/gate?days=${GATE_DAYS}`));
  } catch (err) {
    return { ok: false, why: whyOf(err) };
  }
  const caveat = typeof got.caveat === "string" ? docLine(got.caveat) : "";
  if (!caveat) return { ok: false, why: "the server sent the figure without its caveat, so it is not shown" };
  const definition = (Array.isArray(got.definition) ? got.definition : []).filter((d): d is string => typeof d === "string").map(docLine).filter(Boolean);
  return { ok: true, windowDays: num(got.windowDays) || GATE_DAYS, window: tally(got.window), allTime: tally(got.allTime), caveat, definition };
}

const WEBHOOKS_ON_THE_WEB = "webhooks are on the web page";

/** The webhooks and the dead deliveries, as the owner, in parallel. */
export async function readWebhooks(apiUrl: string, code: string, timeoutMs?: number): Promise<WebhooksRead> {
  const c = encodeURIComponent(code);
  const opts = { apiUrl, page: `/c/${c}`, onTheWeb: WEBHOOKS_ON_THE_WEB, ...(timeoutMs ? { timeoutMs } : {}) };
  const list = async (path: string, key: string): Promise<{ ok: true; n: number } | { ok: false; why: string }> => {
    const call = await ownerGet(path, opts);
    if (!call.ok) return { ok: false, why: call.refused };
    if (!call.res.ok) return { ok: false, why: `the server said: ${await serverReason(call.res)}` };
    try {
      const rows = obj(await call.res.json())[key];
      return Array.isArray(rows) ? { ok: true, n: rows.length } : { ok: false, why: "the server's answer was not a list" };
    } catch {
      return { ok: false, why: "the server's answer was not a list" };
    }
  };
  const [hooks, dead] = await Promise.all([list(`/api/canvases/${c}/webhooks`, "webhooks"), list(`/api/canvases/${c}/webhooks/deliveries?status=dead&limit=${DEAD_LIMIT}`, "deliveries")]);
  if (!hooks.ok) return { ok: false, why: hooks.why };
  if (!dead.ok) return { ok: false, why: dead.why };
  return { ok: true, webhooks: hooks.n, dead: dead.n };
}

/** Every read the view makes, at once. Never throws. */
export async function loadSettings(opts: { apiUrl: string; code: string; get: (path: string) => Promise<unknown>; timeoutMs?: number; env?: Env }): Promise<SettingsRead> {
  const [policy, gate, webhooks] = await Promise.all([
    readPolicy(opts.apiUrl, opts.code, opts.timeoutMs).catch((): PolicyRead => ({ ok: false, why: "the server did not answer" })),
    readGate(opts.get).catch((): GateRead => ({ ok: false, why: "the server did not answer" })),
    readWebhooks(opts.apiUrl, opts.code, opts.timeoutMs).catch((): WebhooksRead => ({ ok: false, why: "the server did not answer" })),
  ]);
  return { policy, gate, webhooks, ...(opts.env && gateOnHere(opts.env) ? { gateOn: true } : {}) };
}

// ── the view ────────────────────────────────────────────────────────────────

/** "23.5", "20": the server's one decimal, without a trailing ".0". */
const pct = (n: number) => `${Math.round(n * 10) / 10}`;

/** The gate record as lines of plain words: the figure, the all-time line, the caveat, the definition. Never the figure alone. */
export function gateLines(g: Extract<GateRead, { ok: true }>, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  const W = g.window;
  if (W.hasRate) {
    out.push(...wrapText(`${pct(W.ratePct)}%: ${W.intervened} of ${plural(W.decided, "decided ticket")} ${W.decided === 1 ? "was" : "were"} rejected or rewritten before an agent built ${W.intervened === 1 ? "it" : "them"}.`, w));
  } else {
    const waiting = W.pending ? ` ${plural(W.pending, "ticket is", "tickets are")} still in the gate.` : "";
    out.push(...wrapText(`Nothing decided in the last ${g.windowDays} days: no rate to report yet.${waiting}`, w));
  }
  const A = g.allTime;
  if (A.hasRate) {
    const more = [
      A.rejectionsUndone ? plural(A.rejectionsUndone, "rejection") + " undone" : "",
      A.postWorkBounces ? `${A.postWorkBounces} sent back after the work` : "",
      A.ungatedAuto ? `${A.ungatedAuto} ungated` : "",
    ].filter(Boolean);
    out.push(...wrapText(["all time " + `${pct(A.ratePct)}%`, `${A.rejected} rejected`, `${A.amended} amended`, `${A.decided} decided`, ...more].join(" · "), w));
  }
  out.push("", ...wrapText(g.caveat, w));
  if (g.definition.length) {
    out.push("", "How this is counted:");
    for (const d of g.definition) out.push(...wrapText(d, Math.max(1, w - 2)).map((l, i) => `${i ? "  " : "- "}${l}`));
  }
  return out;
}

/** "2 webhooks · 1 failed delivery". */
export function webhooksLine(r: Extract<WebhooksRead, { ok: true }>): string {
  const dead = r.dead >= DEAD_LIMIT ? `${DEAD_LIMIT} or more failed deliveries` : plural(r.dead, "failed delivery", "failed deliveries");
  return `${plural(r.webhooks, "webhook")} · ${dead}`;
}

const failed = (what: string, why: string) => `Could not read ${what}: ${why || "the server did not answer"}.`;

/**
 * The view's lines at `width`: `pinned`, the approval policy, stays on screen
 * however far the rest is scrolled; `body` is the gate record and the webhooks.
 */
export function settingsBody(view: SettingsView, width: number, paint: Paint): { pinned: string[]; body: string[] } {
  const inner = Math.max(1, width - 2);
  const pinned: string[] = [];
  const out: string[] = [];
  let into = pinned;
  const said = (lines: string[]) => into.push(...lines.map((l) => fit(l ? `  ${l}` : "", width)));
  const label = (title: string, detail = "") => said([`${paint("bold", title)}${detail ? `  ${detail}` : ""}`]);
  if (view.none) {
    said(wrapText(view.none, inner).map((l) => paint("dim", l)));
    return { pinned, body: out };
  }
  const read = view.read;
  if (!read) {
    said([paint("dim", "reading the settings…")]);
    return { pinned, body: out };
  }
  const p = read.policy;
  label("Approval policy", p.ok ? policyName(p.policy) : "");
  said(p.ok ? wrapText(policySentence(p.policy), inner) : wrapText(failed("the approval policy", p.why), inner).map((l) => paint("yellow", l)));
  said([""]);
  into = out;
  const g = read.gate;
  label("Gate record", g.ok ? `last ${g.windowDays} days` : "");
  // Plain: no colour, no bar, the caveat and the definition with the figure.
  said(g.ok ? gateLines(g, inner) : wrapText(failed("the gate record", g.why), inner).map((l) => paint("yellow", l)));
  said([""]);
  const h = read.webhooks;
  label("Webhooks", h.ok ? webhooksLine(h) : "");
  said(
    h.ok
      ? wrapText("A failed delivery is one the server gave up on after its retries. Webhooks are added and fixed on the web page.", inner).map((l) => paint("dim", l))
      : wrapText(failed("the webhooks", h.why), inner).map((l) => paint("yellow", l))
  );
  return { pinned, body: out };
}

export type SettingsOptions = {
  width: number;
  /** Rows for the whole screen above the footer. Absent: as many as it needs. */
  height?: number;
  color?: Color;
  feed?: "live" | "polling";
  /** The live screen's header bar. */
  frames?: boolean;
  /** Filled in with the largest scroll that still moves the view. */
  layout?: { settingsScrollMax?: number };
};

/** The settings over the whole screen above the footer: the header, the heading (the board, and where the view is when it scrolls), the body from `scroll`. */
export function renderSettings(state: PaneState | null, view: SettingsView, opts: SettingsOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  const paint = painter(opts.color);
  const { pinned, body } = settingsBody(view, width, paint);
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const room = h === undefined ? body.length : Math.max(1, h - 3 - pinned.length);
  const max = Math.max(0, body.length - room);
  const scroll = Math.max(0, Math.min(max, Math.floor(view.scroll)));
  if (opts.layout) opts.layout.settingsScrollMax = max;
  const name = docLine(state?.canvas?.name);
  const code = docLine(state?.canvas?.code ?? state?.code ?? "");
  const where = max > 0 ? `line ${scroll + 1} of ${body.length}` : "";
  const detail = [name, code, where].filter(Boolean).join(" · ");
  const top = [screenHead(state, opts), "", fit(heading("Settings", detail, true, paint), width)];
  return [...top, ...pinned, ...body.slice(scroll, scroll + room)].slice(0, h ?? Infinity);
}

/** The key hint under the view. `q quit` goes first on a narrow screen. */
export function settingsHint(view: SettingsView, width = Infinity): string {
  const parts = [...(view.read ? ["j/k scroll"] : []), ...(view.read?.policy.ok ? ["P change policy"] : []), "esc back", "q quit"];
  const hint = parts.join(" · ");
  return hint.length > width ? parts.filter((p) => p !== "q quit").join(" · ") : hint;
}

// ── changing the policy ─────────────────────────────────────────────────────

/** Moving to these lets work reach an agent without the owner seeing it first: confirmed by typing the policy's name. */
export const typedToConfirm = (p: ApprovalPolicy): boolean => p === "auto" || p === "peer";

/** The first line of the `y` confirmation: the change, and that the PATCH touches no ticket. Each policy's sentence is in the list picked from. */
export const policyAct = (from: ApprovalPolicy, to: ApprovalPolicy) => `Change the approval policy from ${policyName(from)} to ${policyName(to)}. No ticket on the board moves.`;

/** The question before the confirmation. */
export const policyQuestion = (from: ApprovalPolicy, to: ApprovalPolicy) => `Change this board's approval policy from ${policyName(from)} to ${policyName(to)}?`;

/**
 * What changes, in plain words, for work proposed from now on (the server's
 * create and approve handlers: action_handler.go policyApproval and
 * policyCascadesToEpicTasks), and that nothing on the board moves (the PATCH
 * stores the policy and touches no ticket).
 */
export function policyConsequence(to: ApprovalPolicy): string {
  const kept = "Tickets already on the board keep the state they are in now.";
  switch (to) {
    case "strict":
      return `From now on every ticket an agent proposes waits for approval, and approving an epic no longer releases its tickets. ${kept}`;
    case "epic":
      return `From now on a ticket an agent proposes under an approved epic is born approved, and approving an epic releases its proposed tickets; anything else waits for approval. ${kept}`;
    case "auto":
      return `From now on agents start at once: each ticket an agent proposes is born approved, unless the proposal check holds it back for tripping a rule or naming a new dependency, datastore or secret. ${EXCEPTION_LIMIT} ${kept}`;
    case "peer":
      return `From now on tickets agents propose wait for approval, and a reviewer agent other than the proposer can give it: work can reach an agent before the owner has seen it. Epics and rejecting stay with the owner, and approving an epic no longer releases its tickets. ${kept}`;
  }
}

export type PolicyOutcome = { from: ApprovalPolicy; to: ApprovalPolicy; changed: boolean; refused?: string };

const POLICY_ON_THE_WEB = "change it on the web page";

/**
 * Change the board's approval policy as the owner. In order: the terminal
 * check, a fresh `/api/config` that must say local mode, the policy read again
 * (`GET /api/canvases/{code}`; anything but `from` refuses, so a policy that
 * moved since the view was read is never overwritten blind), the board page
 * for the cookie, then `PATCH /api/canvases/{code}/approval-policy` with
 * `{"approvalPolicy": to}`, the cookie and no canvas token. A step that refuses
 * makes no later request. Never throws.
 */
export async function setPolicyFromPane(from: ApprovalPolicy, to: ApprovalPolicy, opts: ApproveOptions): Promise<PolicyOutcome> {
  const refuse = (refused: string): PolicyOutcome => ({ from, to, changed: false, refused });
  if (from === to) return refuse(`the policy is already ${to}`);
  const call = await ownerPatch(`/api/canvases/${encodeURIComponent(opts.code)}/approval-policy`, { approvalPolicy: to }, {
    ...opts,
    onTheWeb: POLICY_ON_THE_WEB,
    cookieOnly: true,
    before: async (base, _token, timeoutMs) => {
      const now = await readPolicy(base, opts.code, timeoutMs);
      if (!now.ok) return `the policy could not be read again first: ${now.why}`;
      return now.policy === from ? undefined : `the policy is ${now.policy} on the server now, not ${from}: nothing was sent`;
    },
  });
  if (!call.ok) return refuse(call.refused);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`);
  let said: unknown;
  try {
    said = obj(await call.res.json()).approvalPolicy;
  } catch {
    said = undefined;
  }
  if (said !== to) return refuse(`the server answered ${isPolicy(said) ? `"${said}"` : "without the policy"}; the view below shows the policy it has`);
  return { from, to, changed: true };
}

/** The footer after the change. */
export function describePolicyChange(o: PolicyOutcome): string {
  if (!o.changed) return `Not changed: ${o.refused ?? "unknown"}.`;
  return `Approval policy changed from ${policyName(o.from)} to ${policyName(o.to)}. ${policySentence(o.to)}`;
}

// ── approve by exception: the gate on this machine, and the offer ───────────

/**
 * The decision gate is on for this machine: the gate is on in the pane's
 * environment (the default, vcs.ts `vcsEnabled`) or a rules file exists
 * (decisions.ts `decisionsPath`) though TANDEM_VCS=0 is set here. Then
 * approve by exception is the policy the pane recommends. Reads one path.
 */
export function gateOnHere(env: Env = process.env): boolean {
  if (vcsEnabled(env)) return true;
  try {
    return fs.existsSync(decisionsPath(env));
  } catch {
    return false;
  }
}

/** The policy's name as `P` lists it: `auto (default)`, the policy a new board starts on, then `plan`, `strict`, `peer`. */
export const policyLabel = (p: ApprovalPolicy): string => (p === "auto" ? "auto (default)" : policyName(p));

/** The policy as a few words of who decides, for a line about a board (the board list): `auto` is EXCEPTION_NAME. */
export const POLICY_WORDS: Readonly<Record<ApprovalPolicy, string>> = {
  auto: EXCEPTION_NAME,
  epic: "each plan needs approval",
  strict: "each ticket needs approval",
  peer: "agents review",
};

/** Where the boards the owner said no to the offer for are kept: the pane's own note in the Tandem data dir. */
export function offersPath(env: Env = process.env): string {
  return path.join(defaultDataDir(env as NodeJS.ProcessEnv), "pane-offers.json");
}

type OffersFile = { dismissed: Record<string, string> };

function readOffers(env: Env): OffersFile {
  try {
    const doc = obj(JSON.parse(fs.readFileSync(offersPath(env), "utf8")));
    const d = obj(doc.dismissed);
    return { dismissed: Object.fromEntries(Object.entries(d).filter(([, v]) => typeof v === "string")) as Record<string, string> };
  } catch {
    return { dismissed: {} };
  }
}

/** The offer was hidden for this board (`x` on it). A missing or unreadable file hides nothing. */
export function offerDismissed(code: string, env: Env = process.env): boolean {
  return !!readOffers(env).dismissed[code.toUpperCase()];
}

/** Hide the offer for this board from now on: written to `pane-offers.json` (temp file and rename). Returns the path. Throws when it cannot be written. */
export function dismissOffer(code: string, env: Env = process.env, now: Date = new Date()): string {
  const file = offersPath(env);
  const doc = readOffers(env);
  doc.dismissed[code.toUpperCase()] = now.toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

/** The offer under Waiting on you: shown for a board on `strict` or `epic` the owner has not hidden it for. */
export type PolicyOffer = { code: string; from: ApprovalPolicy };

export function offerFor(code: string | undefined, policy: ApprovalPolicy | undefined, env: Env = process.env): PolicyOffer | undefined {
  if (!code || (policy !== "strict" && policy !== "epic")) return undefined;
  return offerDismissed(code, env) ? undefined : { code: code.toUpperCase(), from: policy };
}
