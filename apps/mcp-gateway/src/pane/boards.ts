/**
 * Managing boards from the board list (`b`): making one (`N`), renaming one
 * (`R`) and deleting one (`D`).
 *
 * Every call here is an owner write through approve.ts (`ownerPost`,
 * `ownerPatch`, `ownerDelete`), with
 * `cookieOnly`: the terminal check (inside a Claude Code session it refuses and
 * sends nothing), a fresh `/api/config` that must say local mode, a page for
 * the owner cookie, then the one request with that cookie and no canvas token.
 *
 * MAKING ONE: `POST /api/canvases` with `{"name": ...}`, the web's
 * CanvasLauncher body. The cookie makes the board the owner's. The pane then
 * switches to it through the `switch` intent, the path Enter on a row takes,
 * and records it for this folder in folders.json, as the gateway does for a
 * board an agent makes (folders.ts `recordBoardUse`).
 *
 * FORGETTING (`F`): a local note in folders.json, no request (below).
 *
 * RENAMING: `PATCH /api/canvases/{code}/name` with `{"name": ...}`, after a `y`.
 *
 * DELETING: `DELETE /api/canvases/{code}`. The server deletes the board row and
 * the database cascades every row that names it: its tickets and epics (with
 * their progress, results and audit), its documents and their notes, roadmap
 * items, registered agents, access grants and notifications, webhooks and their
 * deliveries, pending edits (apps/api store/sqlite schema.sql, every
 * `REFERENCES canvases(id) ON DELETE CASCADE`). Nothing of it is kept on the
 * server. What lives outside the server is not touched: git commits and
 * branches, files, Claude Code transcripts, a `.mcp.json` that names the code.
 * Before it asks, the pane reads what the board holds (`loadBoardContents`,
 * with a canvas token of that board's own), refuses while any ticket on it is
 * executing, and asks for the board's code typed out. The same read runs again
 * just before the DELETE. After it, the board's entries in folders.json are
 * dropped (`forgetBoardUse`): `--once`, `--line` and the next start must not
 * open a board that is gone.
 */
import { forgetBoardUse, recordBoardUse } from "../folders.js";
import { ownerDelete, ownerPatch, ownerPost, plain, request, serverReason, type ApproveOptions } from "./approve.js";
import { boardListGroups, plural, type BoardListView, type BoardStatsRead } from "./render.js";
import { isPolicy, policyName, setPolicyFromPane, type ApprovalPolicy } from "./settings.js";

type Env = Record<string, string | undefined>;

/** The longest board name the pane takes (the server takes 120). */
export const BOARD_NAME_MAX = 100;

/** What the owner path needs for a board call: no canvas, so no token. */
export type BoardCallOptions = Pick<ApproveOptions, "check" | "apiUrl" | "timeoutMs">;

const CREATE_ON_THE_WEB = "make it on the web page";

/**
 * The two policies a board made from the pane can start on, each with the key
 * that picks it and the words beside that key in the confirm: auto first, the
 * policy a new board starts on (server v0.2.5), then plan (`epic` on the wire).
 */
export const CREATE_POLICIES: readonly { key: string; policy: ApprovalPolicy; words: string }[] = [
  { key: "y", policy: "auto", words: `create on ${policyName("auto")}` },
  { key: "e", policy: "epic", words: `create on ${policyName("epic")}` },
];

/** The policy a new board starts on when the server's answer does not name one: auto, since server v0.2.5. */
export const NEW_BOARD_POLICY: ApprovalPolicy = "auto";

export type CreateBoardOutcome = {
  name: string;
  created: boolean;
  code?: string;
  refused?: string;
  /** The policy asked for. */
  policy?: ApprovalPolicy;
  /** The policy the server made the board on: its answer's `approvalPolicy`, else NEW_BOARD_POLICY. */
  startedOn?: ApprovalPolicy;
  /** The board was made but its policy could not be set: the reason. It is still on `startedOn`. */
  policyRefused?: string;
};

/**
 * Make a board as the owner: `POST /api/canvases` with `{"name": name}`, the
 * cookie from the dashboard page (`/`), and no canvas token. Never throws.
 */
export async function createBoardFromPane(name: string, opts: BoardCallOptions): Promise<CreateBoardOutcome> {
  const clean = plain(name).slice(0, BOARD_NAME_MAX);
  const refuse = (refused: string): CreateBoardOutcome => ({ name: clean, created: false, refused });
  if (!clean) return refuse("the name is empty");
  const call = await ownerPost("/api/canvases", { name: clean }, {
    ...opts,
    code: "",
    canvasToken: () => Promise.reject(new Error("no canvas")),
    onTheWeb: CREATE_ON_THE_WEB,
    cookieOnly: true,
    page: "/",
  });
  if (!call.ok) return refuse(call.refused);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`);
  let body: { code?: unknown; name?: unknown; approvalPolicy?: unknown } = {};
  try {
    body = (await call.res.json()) as typeof body;
  } catch {
    /* no body */
  }
  const code = typeof body.code === "string" ? plain(body.code) : "";
  if (!code) return refuse("the server answered without the new board's code");
  const startedOn = isPolicy(body.approvalPolicy) ? body.approvalPolicy : NEW_BOARD_POLICY;
  return { name: typeof body.name === "string" && body.name ? plain(body.name) : clean, created: true, code, startedOn };
}

/**
 * Make a board, then put it on `policy` through the same owner path as `P` in
 * the settings (settings.ts `setPolicyFromPane`: a fresh read of the policy,
 * the board page for the cookie, the PATCH). A board starts on the policy the
 * server answers with (auto on server v0.2.5 and later; an older server says
 * `epic`), so asking for that one needs no second call. When the second call
 * fails the board is kept, and the outcome gives the reason it is still on the first.
 * Never throws.
 */
export async function createBoardWithPolicy(name: string, policy: ApprovalPolicy, opts: BoardCallOptions): Promise<CreateBoardOutcome> {
  const made = await createBoardFromPane(name, opts);
  const from = made.startedOn ?? NEW_BOARD_POLICY;
  if (!made.created || !made.code || policy === from) return { ...made, policy };
  const set = await setPolicyFromPane(from, policy, {
    ...opts,
    code: made.code,
    canvasToken: () => Promise.reject(new Error("no canvas token is sent")),
  }).catch((): { changed: false; refused: string } => ({ changed: false, refused: "the server did not answer" }));
  return set.changed ? { ...made, policy } : { ...made, policy, policyRefused: set.refused ?? "unknown" };
}


/** The footer after `y` or `e`: refused, or what was made and on which policy (the switch says the rest). */
export function describeCreatedBoard(o: CreateBoardOutcome): string {
  if (!o.created) return `Not created: ${o.refused ?? "unknown"}.`;
  if (o.policyRefused) return `Created ${o.name} (${o.code}). It is still on ${policyName(o.startedOn ?? NEW_BOARD_POLICY)}: its policy was not changed to ${policyName(o.policy ?? NEW_BOARD_POLICY)} (${o.policyRefused}). s then P changes it.`;
  return o.policy ? `Created ${o.name} (${o.code}) on ${policyName(o.policy)}.` : `Created ${o.name} (${o.code}).`;
}

/** What the screen does once a board is made: switch to it, as Enter on its row would. */
export const switchToCreated = (o: CreateBoardOutcome): { type: "switch"; code: string; name: string } | undefined =>
  o.created && o.code ? { type: "switch", code: o.code, name: o.name } : undefined;

/**
 * Record the new board against `cwd` in folders.json, as the gateway records a
 * board an agent makes. A note, never a failure: errors are swallowed.
 */
export async function recordCreatedBoard(code: string, name: string, cwd: string, env: Env): Promise<void> {
  await recordOpenedBoard(code, name, cwd, env);
}

/**
 * Record a board the owner opened in the pane against `cwd` in folders.json:
 * the entry an agent's connect writes, `lastUsed` now (opening it again only
 * refreshes that). True when written; a malformed file is left as it is.
 * Asks nothing; never throws.
 */
export async function recordOpenedBoard(code: string, name: string, cwd: string, env: Env): Promise<boolean> {
  try {
    return !!(await recordBoardUse({ code, name, dir: cwd }, env));
  } catch {
    return false;
  }
}

// ── forgetting ──────────────────────────────────────────────────────────────
//
// A board is a folder's when it was used from there: an agent connected to it
// or made it from that folder, or the owner opened it in the pane there. Each
// use is an entry in folders.json (root, code, name, when). `F` in the board
// list drops the entry for the selected board in the folder it is listed
// under (forgetBoardInFolder), and nothing else. Nothing is sent to the server.

const named = (name: string, code: string) => `${plain(name) || code} (${code})`;

/** The first line of the confirm before the `y` that forgets a board for a folder. */
export const forgetBoardAct = (code: string, name: string, folder: string) => `Forget ${named(name, code)} for ${folder}`;
/** Its second line: the part of a forget that is left alone. */
export const FORGET_BOARD_KEEPS = "tdm there stops listing it. The board itself is not touched.";

/** The footer after a forget. `gone`: how many entries went. */
export const describeForgotten = (name: string, folder: string, gone: number) =>
  gone
    ? `Forgot ${plain(name)} for ${folder}. The board itself is untouched.`
    : `${plain(name)} was not used from ${folder}: nothing to forget. The board itself is untouched.`;

// ── renaming ────────────────────────────────────────────────────────────────


export type RenameBoardOutcome = { code: string; from: string; to: string; renamed: boolean; refused?: string };

/** Rename a board as the owner: `PATCH /api/canvases/{code}/name` with `{"name": to}`, the cookie and no canvas token. Never throws. */
export async function renameBoardFromPane(code: string, from: string, to: string, opts: BoardCallOptions): Promise<RenameBoardOutcome> {
  const name = plain(to).slice(0, BOARD_NAME_MAX);
  const refuse = (refused: string): RenameBoardOutcome => ({ code, from, to: name, renamed: false, refused });
  if (!name) return refuse("the name is empty");
  const call = await ownerPatch(`/api/canvases/${encodeURIComponent(code)}/name`, { name }, {
    ...opts,
    code,
    canvasToken: () => Promise.reject(new Error("no canvas token is sent")),
    onTheWeb: "rename it on the web page",
    cookieOnly: true,
  });
  if (!call.ok) return refuse(call.refused);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`);
  return { code, from, to: name, renamed: true };
}

export function describeRenamed(o: RenameBoardOutcome): string {
  return o.renamed ? `Renamed ${plain(o.from) || o.code} to ${o.to}.` : `Not renamed: ${o.refused ?? "unknown"}.`;
}

// ── deleting ────────────────────────────────────────────────────────────────

/** What a board holds, read just before asking to delete it. */
export type BoardContents = { tickets: number; epics: number; documents: number; executing: { ref: string; title: string; holder: string }[] };
export type BoardContentsRead = ({ ok: true } & BoardContents) | { ok: false; why: string };

/** A canvas token for `code` (a handshake of its own: the board on screen is not touched). */
export type BoardToken = (code: string) => Promise<string>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * What the board holds, read now with a token of its own: its tickets
 * (`GET /api/canvas/actions?type=task`), its epics (`?type=epic`) and its
 * document tabs, folders not counted (`GET /api/canvas/documents`); and every
 * ticket executing, with who holds it. Never throws.
 */
export async function loadBoardContents(code: string, deps: { apiUrl: string; token: BoardToken; timeoutMs?: number }): Promise<BoardContentsRead> {
  const base = deps.apiUrl.replace(/\/$/, "");
  const timeoutMs = deps.timeoutMs ?? 5000;
  let token: string;
  try {
    token = await deps.token(code);
  } catch (err) {
    return { ok: false, why: `the board could not be reached (${plain(err instanceof Error ? err.message : String(err)).slice(0, 120)})` };
  }
  const get = async (path: string, key: string): Promise<Obj[]> => {
    const res = await request(`${base}${path}`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, timeoutMs);
    if (!res.ok) throw new Error(`${path}: ${await serverReason(res)}`);
    const rows = obj(await res.json())[key];
    if (!Array.isArray(rows)) throw new Error(`${path}: not a list`);
    return rows.map(obj);
  };
  try {
    const [tasks, epics, docs] = await Promise.all([get("/api/canvas/actions?type=task", "actions"), get("/api/canvas/actions?type=epic", "actions"), get("/api/canvas/documents", "documents")]);
    const executing = tasks
      .filter((t) => t.state === "executing")
      .map((t) => {
        const ticket = typeof t.ticket === "number" ? `#${t.ticket}` : "";
        return { ref: plain(str(t.ticketId)) || ticket || plain(str(t.id)).slice(0, 8), title: plain(str(obj(t.payload).title)), holder: plain(str(t.claimedBy)) || "someone" };
      });
    return { ok: true, tickets: tasks.length, epics: epics.length, documents: docs.filter((d) => d.type !== "folder").length, executing };
  } catch (err) {
    return { ok: false, why: plain(err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * A board's agent tickets counted for the board list, read now with a token of
 * its own (no switch): one `POST /api/mcp/auth` and one
 * `GET /api/canvas/actions?type=task&assignee=agent`, the list board_status
 * counts. Per state, done, waiting on the owner (proposed) and the agents
 * working (distinct holders of executing tickets). Never throws: a board that
 * cannot be read is `{ ok: false }`.
 */
export async function loadBoardStats(code: string, deps: { apiUrl: string; token: BoardToken; timeoutMs?: number }): Promise<BoardStatsRead> {
  const base = deps.apiUrl.replace(/\/$/, "");
  try {
    const token = await deps.token(code);
    const res = await request(`${base}/api/canvas/actions?type=task&assignee=agent`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, deps.timeoutMs ?? 5000);
    if (!res.ok) return { ok: false };
    const rows = obj(await res.json()).actions;
    if (!Array.isArray(rows)) return { ok: false };
    const states: Record<string, number> = {};
    const holders = new Set<string>();
    for (const raw of rows.map(obj)) {
      const state = str(raw.state) || "?";
      states[state] = (states[state] ?? 0) + 1;
      if (state === "executing") holders.add(plain(str(raw.claimedBy)) || str(raw.id));
    }
    return { ok: true, total: rows.length, done: states.done ?? 0, states, waiting: states.proposed ?? 0, working: holders.size };
  } catch {
    return { ok: false };
  }
}

/** At most this many boards get their counts read when the list opens. */
export const BOARD_STATS_MAX = 8;

/**
 * The boards whose counts the list reads when it opens: those used from a
 * folder (This folder, then the Used from groups, in the list's order,
 * whatever the filter or `a`), not counted already while it was open (a
 * failed one is tried again), BOARD_STATS_MAX at most. The boards used from no
 * folder are never counted.
 */
export function boardsToCount(view: BoardListView): string[] {
  if (!view.read?.ok) return [];
  return boardListGroups({ ...view, filter: undefined, scope: "all" })
    .filter((g) => g.kind !== "age")
    .flatMap((g) => g.rows.map((r) => r.entry.code.toUpperCase()))
    .filter((c) => {
      const had = view.stats?.[c];
      return !had || ("ok" in had && !had.ok);
    })
    .slice(0, BOARD_STATS_MAX);
}

/** "12 tickets, 3 epics and 4 documents". */
export const contentsInWords = (c: BoardContents) => `${plural(c.tickets, "ticket")}, ${plural(c.epics, "epic")} and ${plural(c.documents, "document")}`;

/** Why a board with work in flight is not deleted: who holds what. Undefined when nothing is executing. */
export function executingRefusal(c: BoardContents): string | undefined {
  if (!c.executing.length) return undefined;
  const held = c.executing.map((x) => `${x.ref} held by ${x.holder}`).join(", ");
  return `${plural(c.executing.length, "ticket")} on it ${c.executing.length === 1 ? "is" : "are"} being worked (${held}): release ${c.executing.length === 1 ? "it" : "them"} with M on the Board, or let ${c.executing.length === 1 ? "it" : "them"} finish`;
}

/** The question before the code is typed: what goes, with the counts read just now, and what does not. */
export function deleteBoardQuestion(code: string, name: string, c: BoardContents): string {
  return (
    `Delete "${plain(name) || code}" (${code}) and everything on it? This cannot be undone. ` +
    `The server deletes the board with its ${contentsInWords(c)}, and with them every note, progress line, result, registered agent and webhook on it: nothing of it is kept. ` +
    `Git commits and files are not touched.`
  );
}

export type DeleteBoardOutcome = { code: string; name: string; deleted: boolean; contents?: BoardContents; refused?: string };

/**
 * Delete a board as the owner. In order: the terminal check, a fresh
 * `/api/config` that must say local mode, what the board holds read again
 * (anything executing now refuses, naming who holds what), the board page for
 * the cookie, then `DELETE /api/canvases/{code}` with that cookie and no canvas
 * token. A step that refuses makes no later request. Never throws.
 */
export async function deleteBoardFromPane(code: string, name: string, opts: BoardCallOptions & { token: BoardToken }): Promise<DeleteBoardOutcome> {
  const refuse = (refused: string, contents?: BoardContents): DeleteBoardOutcome => ({ code, name, deleted: false, refused, ...(contents ? { contents } : {}) });
  let contents: BoardContents | undefined;
  const call = await ownerDelete(`/api/canvases/${encodeURIComponent(code)}`, {
    check: opts.check,
    apiUrl: opts.apiUrl,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    code,
    canvasToken: () => Promise.reject(new Error("no canvas token is sent")),
    onTheWeb: "delete it on the web page",
    cookieOnly: true,
    before: async (base, _token, timeoutMs) => {
      const now = await loadBoardContents(code, { apiUrl: base, token: opts.token, timeoutMs });
      if (!now.ok) return `its contents could not be read again first: ${now.why}`;
      contents = { tickets: now.tickets, epics: now.epics, documents: now.documents, executing: now.executing };
      return executingRefusal(contents);
    },
  });
  if (!call.ok) return refuse(call.refused, contents);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`, contents);
  return { code, name, deleted: true, ...(contents ? { contents } : {}) };
}

/** The footer after the delete. */
export function describeDeletedBoard(o: DeleteBoardOutcome): string {
  if (!o.deleted) return `Not deleted: ${o.refused ?? "unknown"}.`;
  return `Deleted ${plain(o.name) || o.code} (${o.code})${o.contents ? ` with its ${contentsInWords(o.contents)}` : ""}.`;
}

/** Drop the deleted board from folders.json. A note, never a failure. */
export function forgetDeletedBoard(code: string, env: Env): void {
  try {
    forgetBoardUse(code, env);
  } catch {
    /* a note, never a failure */
  }
}
