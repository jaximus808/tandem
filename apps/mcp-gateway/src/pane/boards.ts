/**
 * Managing boards from the board list (`b`): making one (`N`).
 *
 * Every call here is an owner write through approve.ts (`ownerPost`), with
 * `cookieOnly`: the terminal check (inside a Claude Code session it refuses and
 * sends nothing), a fresh `/api/config` that must say local mode, a page for
 * the owner cookie, then the one request with that cookie and no canvas token.
 *
 * MAKING ONE: `POST /api/canvases` with `{"name": ...}`, the web's
 * CanvasLauncher body. The cookie makes the board the owner's. The pane then
 * switches to it through the `switch` intent, the path Enter on a row takes,
 * and records it in folders.json against this folder, as the gateway does for
 * a board an agent makes (folders.ts `recordBoardUse`).
 */
import { recordBoardUse } from "../folders.js";
import { ownerPost, plain, serverReason, type ApproveOptions } from "./approve.js";

type Env = Record<string, string | undefined>;

/** The longest board name the pane takes (the server takes 120). */
export const BOARD_NAME_MAX = 100;

/** What the owner path needs for a board call: no canvas, so no token. */
export type BoardCallOptions = Pick<ApproveOptions, "check" | "apiUrl" | "timeoutMs">;

const CREATE_ON_THE_WEB = "make it on the web page";

/** The question before the `y`: what will be made, and what happens next. */
export function createBoardQuestion(name: string): string {
  return `Create a board named "${plain(name)}"? It starts empty, on the epic approval policy, and is yours. The pane switches to it and records it as a board used from this folder.`;
}

export type CreateBoardOutcome = { name: string; created: boolean; code?: string; refused?: string };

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
  let body: { code?: unknown; name?: unknown } = {};
  try {
    body = (await call.res.json()) as typeof body;
  } catch {
    /* no body */
  }
  const code = typeof body.code === "string" ? plain(body.code) : "";
  if (!code) return refuse("the server answered without the new board's code");
  return { name: typeof body.name === "string" && body.name ? plain(body.name) : clean, created: true, code };
}

/** The footer after `y`: refused, or what was made (the switch says the rest). */
export function describeCreatedBoard(o: CreateBoardOutcome): string {
  return o.created ? `Created ${o.name} (${o.code}).` : `Not created: ${o.refused ?? "unknown"}.`;
}

/** What the screen does once a board is made: switch to it, as Enter on its row would. */
export const switchToCreated = (o: CreateBoardOutcome): { type: "switch"; code: string; name: string } | undefined =>
  o.created && o.code ? { type: "switch", code: o.code, name: o.name } : undefined;

/**
 * Record the new board against `cwd` in folders.json, as the gateway records a
 * board an agent makes. A note, never a failure: errors are swallowed.
 */
export async function recordCreatedBoard(code: string, name: string, cwd: string, env: Env): Promise<void> {
  try {
    await recordBoardUse({ code, name, dir: cwd }, env);
  } catch {
    /* a note, never a failure */
  }
}
