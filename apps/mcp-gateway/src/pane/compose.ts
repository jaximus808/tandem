/**
 * Adding a task from the pane, as the owner, in local mode only.
 *
 * The request is the web's (TaskComposer, `createTask` in apps/web/src/lib/api.ts):
 * `POST /api/canvas/actions` with
 * `{"type": "task", "state": "approved", "proposedBy": "human", "payload": {"title", "body"?, "assignee", "epicId"?}}`.
 * The server (action_handler.go `ProposeAction`) takes `state: "approved"`
 * only from a caller it sees as a signed-in human: through the owner cookie
 * the task is BORN APPROVED, its approver stamped from the caller, and it gets
 * the next ticket number. So an agent task is in the ready queue at once (an
 * agent waiting on the queue can take it the moment it lands); a human task is
 * the owner's own todo, which no agent takes. The same call with the canvas
 * token alone is refused (403), which is why it goes through `ownerPost`: the
 * terminal check, a fresh `/api/config` that must say `local: true`, the
 * canvas token, the board page for the owner cookie, and the POST without the
 * agent header. A step that refuses makes no later request.
 *
 * The title and body are sent as typed: control characters replaced by a
 * space, trimmed. An empty body is left out, as the web leaves it out.
 */
import { ownerPost, plain, serverReason, type ApproveOptions } from "./approve.js";

/** The longest title the prompt takes, as the web's composer. */
export const TASK_TITLE_MAX = 200;
/** The longest body the one-line prompt takes. */
export const TASK_BODY_MAX = 500;

/** Who a new task is for: agents (the ready queue) or the owner himself (his todo). */
export type TaskAssignee = "agent" | "human";

/** What `N` is about to add: typed, not yet sent. The epic is the approved one the Board's selection was on or inside. */
export type TaskDraft = { title: string; body: string; epic?: { id: string; title: string } };

export type ComposeOutcome = {
  draft: TaskDraft;
  assignee: TaskAssignee;
  /** The server answered with the task created. */
  created: boolean;
  /** Its ticket ref ("TDM-61"), when the answer has one. */
  ref?: string;
  /** The state the server gave it. */
  state?: string;
  /** Why it was not created, in plain words; absent when it was. */
  refused?: string;
};

const ON_THE_WEB = "add it on the web page";

/** Typed text as the pane sends it: control characters become a space, then trimmed. */
export const draftText = (s: string): string => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** A body the pane wrote itself (a brief of many lines): control characters but the newline become a space, then trimmed. */
export const draftLines = (s: string): string => s.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]+/g, " ").trim();

/**
 * Limits for a body the pane wrote itself rather than one typed on one line:
 * a longer one, its lines kept (appview.ts `seedDraft`).
 */
export type BodyLimits = { bodyMax?: number; keepLines?: boolean };

/** The request body, exactly as the web's composer sends it. */
export function newTaskBody(draft: TaskDraft, assignee: TaskAssignee, limits: BodyLimits = {}): { type: "task"; state: "approved"; proposedBy: "human"; payload: Record<string, string> } {
  const body = limits.keepLines ? draftLines(draft.body) : draftText(draft.body);
  return {
    type: "task",
    state: "approved",
    proposedBy: "human",
    payload: { title: draftText(draft.title), ...(body ? { body } : {}), assignee, ...(draft.epic ? { epicId: draft.epic.id } : {}) },
  };
}

/** Add the task. Never throws: every way it is not created comes back as `refused`, and a step that refuses makes no later request. */
export async function createTaskFromPane(draft: TaskDraft, assignee: TaskAssignee, opts: ApproveOptions, limits: BodyLimits = {}): Promise<ComposeOutcome> {
  const refuse = (refused: string): ComposeOutcome => ({ draft, assignee, created: false, refused });
  const title = draftText(draft.title);
  const bodyMax = limits.bodyMax ?? TASK_BODY_MAX;
  if (!title) return refuse("a title is required");
  if (title.length > TASK_TITLE_MAX) return refuse(`the title is over ${TASK_TITLE_MAX} characters`);
  if ((limits.keepLines ? draftLines(draft.body) : draftText(draft.body)).length > bodyMax) return refuse(`the body is over ${bodyMax} characters`);
  const call = await ownerPost("/api/canvas/actions", newTaskBody(draft, assignee, limits), { ...opts, onTheWeb: ON_THE_WEB });
  if (!call.ok) return refuse(call.refused);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`);
  let action: { state?: unknown; ticketId?: unknown } = {};
  try {
    action = ((await call.res.json()) as typeof action) ?? {};
  } catch {
    /* created, with no readable answer */
  }
  const ref = typeof action.ticketId === "string" && action.ticketId ? plain(action.ticketId) : undefined;
  const state = typeof action.state === "string" && action.state ? plain(action.state) : undefined;
  return { draft, assignee, created: true, ...(ref ? { ref } : {}), ...(state ? { state } : {}) };
}

/** The line over the title and body prompts: what is being added, and where. */
export function composePromptLine(draft: { epic?: TaskDraft["epic"] }, step: "title" | "body"): string {
  const where = draft.epic ? `under the epic "${draft.epic.title}"` : "outside an epic";
  return step === "title"
    ? `New task, ${where}. Its title, then Enter; Esc cancels and adds nothing.`
    : `Its body, on one line (${TASK_BODY_MAX} characters at most). Enter with none adds it without a body; Esc cancels.`;
}

/** The question before the key: what will be created, where, and what each key makes of it. */
export function composeQuestion(draft: TaskDraft): string[] {
  const body = draftText(draft.body);
  return [
    `Add "${draftText(draft.title)}"${draft.epic ? ` under the epic "${draft.epic.title}"` : ""}?`,
    ...(body ? [`Body: "${body}"`] : ["No body."]),
    "It is born approved. y: for agents, in the ready queue now, so an agent waiting on the queue takes it at once. h: your own todo, under Your todos on the Board, which no agent takes.",
  ];
}

/** The footer after it: what was added, its ref, and who takes it; or why not. */
export function describeCreated(o: ComposeOutcome): string {
  const title = `"${draftText(o.draft.title)}"`;
  if (!o.created) return `Not added: ${title}. ${o.refused ? `${o.refused.charAt(0).toUpperCase()}${o.refused.slice(1)}` : "The server did not say why"}.`;
  const what = o.ref ? `${o.ref} ${title}` : title;
  const where = o.draft.epic ? ` under "${o.draft.epic.title}"` : "";
  const state = o.state && o.state !== "approved" ? ` The server made it ${o.state}, not approved.` : "";
  return o.assignee === "human"
    ? `Added your todo ${what}${where}, under Your todos on the Board. No agent takes it.${state}`
    : `Added ${what}${where} for agents: it is in the ready queue now.${state}`;
}
