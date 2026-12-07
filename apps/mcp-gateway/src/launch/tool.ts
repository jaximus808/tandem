/**
 * agent_launch: the tool an orchestrator calls to start one agent process, as a
 * worker on one ready ticket (`task`) or as a child orchestrator on one
 * approved epic (`epic`).
 *
 * This file is the tool's logic and its manifest entry. facade.ts holds only
 * the wiring: the name in FACADE_NAMES, the entry in the advertised list and a
 * dispatch case that calls `agentLaunch` with the things it borrows from the
 * facade (`LaunchDeps`). They are passed in, not imported, because the facade
 * imports this file.
 *
 * Launching is dispatching. The caller claims nothing and completes nothing.
 * A worker's prompt is the ticket's handoff, the same block queue_next
 * attaches to a ready ticket: the board code, the ticket and the caller's
 * agent id as `parentAgentId`. A child orchestrator's prompt is harness.ts
 * `orchestratorPrompt`: the board code, the epic's id and title and the
 * caller's agent id, under which it connects as a planner. The caller's
 * `session` handle is in neither. Nothing here reads the handle: the prompt is
 * built from the handoff or the epic, the child's Tandem MCP entry from
 * harness.ts `PASSED_ENV`, and the child's environment from this gateway's
 * own, which never holds a handle.
 *
 * A call goes through these checks in order, and each one that fails answers
 * `{ launched: false, refusal, reason, _next }` (data, never a throw):
 *   launch_off       TANDEM_LAUNCH=0, or the HTTP gateway without TANDEM_LAUNCH=1
 *   too_deep         this gateway belongs to a launched worker, or it belongs to a
 *                    child orchestrator and the call is the `epic` form (spawn.ts `canStart`)
 *   bad_target       both `task` and `epic` were given, or neither
 *   not_registered   the caller has no agent id on this board
 * then for `task`:
 *   task_not_found   `task` names no task here
 *   human_ticket     the ticket is assigned to a human, or its `Agent:` line says `human`
 *   outside_epic     this gateway is a child orchestrator's and the ticket is not of its
 *                    epic (spawn.ts `canStart`)
 *   not_ready        the ticket is proposed, finished, approved but claimed, or held by an
 *                    `After:` line, or it is executing and its claim is still inside the lease
 *   bad_agent_line   the call names no `harness` and the ticket's `Agent:` line is not a
 *                    harness name and an optional model
 *   bad_model        the call names no `harness` and no `model`, and the model on the
 *                    ticket's `Agent:` line is not a model name
 * and for `epic`:
 *   epic_not_found     `epic` names no epic here, or more than one
 *   epic_not_approved  the epic is proposed or rejected
 *   nothing_ready      the epic has no ticket queue_next would hand to an agent now
 * then for both:
 *   unknown_harness  no harness has that name, whether the call or the ticket's `Agent:` line gave it
 * then, for `task` only, the owner's model rules (decisions.ts `matchModel`, `modelHold`):
 *   model_denied     a deny model rule catches the launch's `model`
 *   model_unknown    the launch passes no `model` and a deny model rule exists
 *   model_parked     an ask model rule catches it: a question waits for the owner
 * then for both, when the facade passes `LaunchDeps.room` (keep/room.ts `roomNow`) and TANDEM_ROOM is not 0:
 *   no_room          the machine has no room for one more process of that harness: free
 *                    memory after its expected size is under harnesses.json `room.minFreeMb`,
 *                    or the 1-minute load per core is past `room.maxLoadPerCore`. The
 *                    answer carries the numbers (`room`)
 * and for both:
 *   and what spawn.ts `startProcess` refuses with (`LaunchRefusal`), unchanged:
 *   already_launched, epic_already_launched, at_limit, bad_model,
 *   bad_board_code, state_unavailable, spawn_failed (and too_deep, outside_epic).
 *   `epic_already_launched` answers the `epic` form when a live orchestrator
 *   holds that epic, and the `task` form when the ticket's epic has a live
 *   orchestrator that is not the caller: one dispatcher per epic.
 * Anything else that goes wrong (the API is down, the token expired) throws
 * like in every other tool.
 *
 * The `keep` form (`agentKeep`) starts no agent. It starts the board's keeper,
 * the `tdmcli keep` process (keep/run.ts), detached (keep/start.ts), so the
 * run goes on after the session that asked has ended. With `epic` the keeper
 * keeps that epic's tickets only, and no child orchestrator is started. The
 * answer is `{ kept: true, pid, log, scope, _next }`. Its refusals have the
 * shape above, in this order:
 *   launch_off       as above
 *   too_deep         this gateway belongs to a launched process: a keeper runs at depth 0,
 *                    so only the main orchestrator starts one
 *   keep_unavailable this gateway's own command has no `keep` subcommand: it is the HTTP
 *                    gateway (keep/start.ts `canRunKeep`). Answered before the board is read
 *   keep_with_task   `keep` together with `task`
 *   bad_keep_args    `keep` together with `harness` or `model`, or a `for` or `maxStarts` the
 *                    command's own parser refuses (keep/args.ts). Also answered to a call
 *                    without `keep` that has `for` or `maxStarts`
 *   not_registered   as above
 *   epic_not_found   as above
 *   already_kept     a live keeper is on this board (keep.json)
 *   keep_failed      the keeper could not be started, or it ended before it wrote keep.json
 * The caller's `session` handle and agent id are not given to the keeper: it
 * connects and registers by itself.
 *
 * Where a process starts is launch/board-folder.ts `boardFolder` (TDM-126):
 * the launch folder when it is wired to the board, else the one other folder
 * whose `.mcp.json` names the board (the answer's `folder`), else the launch
 * folder with a `warning`. The keeper is started by the same choice.
 *
 * Which harness a worker runs in is `harnessForTicket`: the call's `harness`,
 * else the ticket's `Agent:` line (launch/agent-line.ts), else the `agent`
 * setting of the repo the worker works in (reposettings.ts, TDM-130,
 * `repoAgentFor`), else DEFAULT_HARNESS. A ticket with no such line in a repo
 * with no such setting is answered exactly as before either existed.
 *
 * A ticket left `executing` (a takeover). The server has no sweeper: a ticket
 * whose worker died stays `executing` under the dead worker's claim, and
 * nothing returns it to the queue. What the server does do is let another
 * agent's task_claim take the claim over once it has had no heartbeat for the
 * lease (CLAIM_TTL_MINUTES, 15 by default). So an executing ticket is launched
 * when its claim is past the lease, by the one test board_status marks
 * `staleClaim` with (`LaunchDeps.claimLease`), and the worker's own task_claim
 * takes it over. Before that the answer is `not_ready`, with the minutes that
 * remain. A live launched process for the ticket refuses as for any ticket
 * (`already_launched`). This gateway cannot read the server's lease: on a
 * server with a longer one the worker's claim is refused, and the worker stops
 * as its prompt says for a lost claim.
 */
import { isModelRule, loadRules, matchModel, modelRefusalReason, type Rule } from "../decisions.js";
import type { Gateway } from "../gateway.js";
import { folderRoot } from "../folders.js";
import { loadRepoSettings, repoAgentOf, settingsFor } from "../reposettings.js";
import { ticketRepos } from "../ticket-repos.js";
import { findRepo, parkModelQuestion } from "../vcs.js";
import { DEFAULT_MAX_STARTS, KeepUsageError, parseKeepArgs } from "../keep/args.js";
import { canRunKeep, keepArgv, startKeeper } from "../keep/start.js";
import { keeperAlive, readKeep, type KeepFile } from "../keep/state.js";
import type { RoomCheck, RoomNumbers } from "../keep/room.js";
import { keepLogPath } from "../keep/status.js";
import { selfCommand } from "../pane/open.js";
import type { RawTaskAction, RawTool } from "../tools.js";
import { launchDir, workspaceRepos } from "../workspace.js";
import { parseAgentLine, type AgentLine } from "./agent-line.js";
import { boardFolder, movedLine, type BoardFolder } from "./board-folder.js";
import { harnessesPath, isModelName, limitsFor, orchestratorPrompt, pythonParagraph, readHarnesses, workerPrompt, type Harness, type WorkerHandoff, type WorkerLimits } from "./harness.js";
import { canStart, launchDepth, launchEpic, launchLogPath, readLaunches, startProcess, type LaunchFor, type LaunchRefusal } from "./spawn.js";
import type { LimitStop } from "./usage.js";
import { launchWorkdirs, pythonTools } from "./workdirs.js";

type Env = Record<string, string | undefined>;
type Args = Record<string, unknown>;

/** The harness a launched agent runs in when neither the call nor the ticket's `Agent:` line names one. */
export const DEFAULT_HARNESS = "claude";

/**
 * What TANDEM_LAUNCH holds on the HTTP gateway when the owner set nothing
 * (launch/http-surface.ts writes it before the facade is imported). It counts
 * as off: an HTTP gateway serves clients on other machines, and a launch would
 * start a process on the gateway's own host.
 */
const HTTP_SURFACE = "http";

/** Why launching is off on this gateway, or undefined when it is on. */
function launchOffReason(env: Env): string | undefined {
  const flag = (env.TANDEM_LAUNCH ?? "").trim().toLowerCase();
  if (flag === HTTP_SURFACE) {
    return "Launching runs only from a local stdio gateway, and this is the HTTP gateway: a launch would start a process on its host. The host's owner turns it on with TANDEM_LAUNCH=1.";
  }
  return ["0", "false", "off", "no"].includes(flag) ? "Launching is turned off on this gateway (TANDEM_LAUNCH=0)." : undefined;
}

/**
 * On unless TANDEM_LAUNCH is 0, false, off or no, like vcs.ts `vcsEnabled`. On
 * the HTTP gateway it is on only when TANDEM_LAUNCH is set to something else
 * (`HTTP_SURFACE`). Off: not advertised, and a call answers `launch_off`.
 */
export function launchEnabled(env: Env = process.env): boolean {
  return launchOffReason(env) === undefined;
}

/**
 * The manifest entry. Kept short on purpose: every session pays for these
 * words whether or not it ever launches anything.
 */
export const AGENT_LAUNCH_TOOL: RawTool = {
  name: "agent_launch",
  description:
    "Start one agent process: pass `task` for a worker on ONE ready ticket, or `epic` for a child orchestrator " +
    "that dispatches ONE approved epic's tickets. It connects under you. A worker claims the ticket and " +
    "completes it itself, so never claim or complete it for the worker, and leave a launched epic's tickets to " +
    "its orchestrator; board_status shows where it stands. `keep: true` starts a keeper instead: it launches " +
    "ready tickets, so your turn can end. You need a registered `session` (canvas_connect with " +
    "a `role`), and the handle never reaches the process. A refusal comes back as data, " +
    "{ launched: false, refusal, reason, _next }, not as an error.",
  inputSchema: {
    type: "object" as const,
    // No `required`: exactly one of `task` and `epic`, or `keep`, which a call checks (`bad_target`, `keep_with_task`).
    properties: {
      task: {
        type: "string",
        description:
          "For a worker, the ticket: its ref ('TDM-12', '#12', '12') or uuid. It must be one queue_next lists as ready, or one left executing whose claim board_status marks `staleClaim`.",
      },
      epic: { type: "string", description: "For a child orchestrator, the epic: its id, or enough of its title to name it alone. Not together with `task`." },
      harness: { type: "string", description: "The agent CLI to run it in: 'claude', 'codex', or a name the owner defined. Left out: the ticket's `Agent:` line, else 'claude'. A name, never a command." },
      model: { type: "string", description: "Optional model name for that harness." },
      keep: {
        type: "boolean",
        description:
          "true: start this board's keeper, a process with no model that starts a worker for every ready ticket and again for one a dead worker left, until nothing is ready or in flight. With `epic`: that epic's tickets only. Not with `task`, `harness` or `model`.",
      },
      for: { type: "string", description: "With `keep`: stop the keeper after this long, like '8h' or '90m'. Left out: no limit." },
      maxStarts: { type: "integer", description: `With \`keep\`: workers started per ticket at most, the first included. Left out: ${DEFAULT_MAX_STARTS}.` },
    },
  },
};

// ── What the facade lends ────────────────────────────────────────────────────

/** A task as `GET /api/canvas/actions/{id}` returns it. */
export type LaunchTicket = RawTaskAction & {
  /** `task` or `epic`. */
  type?: string;
  /** When its claim was taken or last had a heartbeat (task_progress). Only while it is executing. */
  claimedAt?: string;
  /** What it failed with. Only on a failed ticket. */
  error?: string;
  payload?: RawTaskAction["payload"] & { body?: unknown };
};

/**
 * Where a claim stands against the lease. `stale` is the flag board_status
 * puts on an in-flight row as `staleClaim`: no heartbeat for `leaseMinutes` or
 * more. `ageMinutes` is absent when the claim's time is not known, and such a
 * claim is never stale.
 */
export type ClaimLease = { leaseMinutes: number; ageMinutes?: number; stale: boolean };

/** An epic as the board lists it. */
export type LaunchEpic = { id: string; title: string; state: string };

/** What agent_launch borrows from facade.ts, so neither file copies the other's rules. */
export type LaunchDeps = {
  /** A ticket ref as written ("TDM-21", "tdm-21", "#21", "21") in its one form, or undefined when the text is not a ref (facade.ts `asTicketRef`). */
  ticketRef(text: string): string | undefined;
  /** The parent check queue_next makes before it writes a handoff (facade.ts `verifyParentAgentId`): no `parentAgentId` means the session's agent id names nobody on this board. */
  verifyParent(): Promise<{ parentAgentId?: string }>;
  /** Why the queue keeps this approved ticket out of queue_next (facade.ts `orderQueue`), or undefined when it does not. `blocked`: waiting will not change it. */
  heldBack(ticket: LaunchTicket): Promise<{ line: string; blocked: boolean } | undefined>;
  /**
   * Whether an executing ticket's claim has outlived the lease, by the test
   * board_status marks `staleClaim` with (facade.ts `claimLeaseOf`). One test
   * and one number for it, the facade's.
   */
  claimLease(ticket: LaunchTicket): ClaimLease;
  /** The handoff queue_next attaches to this ticket (facade.ts `buildHandoff`), with `parentAgentId` as its parent. */
  handoff(ticket: LaunchTicket, parentAgentId: string): WorkerHandoff;
  /**
   * The board's epics matched against `ref` the way board_status matches its
   * `epic` (facade.ts `pickEpic`): the id, else the whole title, else a piece
   * of a title only one epic has. `several` is the epics a piece of title
   * matched when it matched more than one, and `all` is every epic here.
   */
  findEpic(ref: string): Promise<{ epic?: LaunchEpic; several: LaunchEpic[]; all: LaunchEpic[] }>;
  /**
   * What queue_next with this `epicId` lists now: the epic's approved tickets
   * for an agent that no `After:` line keeps out. `held` and `blocked` are the
   * lines for the ones kept out (facade.ts `orderQueue`), when there are any.
   */
  epicQueue(epicId: string): Promise<{ ready: LaunchTicket[]; held?: string; blocked?: string }>;
  /** Every ticket of the epic, in any state and for any assignee. Read only to say why nothing is ready. */
  epicTickets(epicId: string): Promise<LaunchTicket[]>;
  /**
   * Whether the machine has room for one more process of this harness
   * (keep/room.ts `roomNow`). Left out, or undefined (TANDEM_ROOM=0): no
   * machine check, only the counts.
   */
  room?(harness: string, env: Env): RoomCheck | undefined;
};

// ── Answers ──────────────────────────────────────────────────────────────────

/** Every `refusal` agent_launch answers with. Stable: an orchestrator may branch on them. */
export type AgentLaunchRefusal =
  | "launch_off"
  | "bad_target"
  | "not_registered"
  | "task_not_found"
  | "human_ticket"
  | "not_ready"
  | "bad_agent_line"
  | "epic_not_found"
  | "epic_not_approved"
  | "nothing_ready"
  | "unknown_harness"
  | "keep_unavailable"
  | "keep_with_task"
  | "bad_keep_args"
  | "already_kept"
  | "keep_failed"
  | "model_denied"
  | "model_unknown"
  | "model_parked"
  | "no_room"
  | LaunchRefusal;

export type AgentLaunchRefused = {
  launched: false;
  refusal: AgentLaunchRefusal;
  /** One or two plain sentences: what is in the way. */
  reason: string;
  /** What the caller does now. */
  _next: string;
  /** Only for `no_room`: the numbers the machine was found short with, in MB and load per core. */
  room?: RoomNumbers & { short: "memory" | "load" };
};

export type AgentLaunchStarted = {
  launched: true;
  /** The launch's name on this board, also its log file's name. */
  name: string;
  harness: string;
  model?: string;
  /** Only for a ticket that has an `Agent:` line, or whose repo's `agent` setting was used: who picked the harness and model (`ChosenBy`). */
  chosenBy?: ChosenBy;
  pid: number | null;
  /** The file the process's stdout and stderr are appended to. */
  log: string;
  /** For a worker. */
  ticketId?: string;
  /** Only for a task that has no ticket id. */
  taskId?: string;
  /**
   * Only when the ticket was `executing` under a claim past its lease: who
   * holds that claim. The worker's own task_claim takes it over.
   */
  takesOverFrom?: string;
  /** With `takesOverFrom`, when a launched process for this ticket ended before: the newest such process's name. */
  relaunchOf?: string;
  /** For a child orchestrator: the epic it dispatches, as `epic` was resolved. */
  epicId?: string;
  epicTitle?: string;
  /** Only when the process starts in the board's own repo and not in the launch folder (launch/board-folder.ts). */
  folder?: string;
  /** Only when no folder, or several, is wired to the board and the process starts in the launch folder. */
  warning?: string;
  _next: string;
};

export type AgentLaunchAnswer = AgentLaunchStarted | AgentLaunchRefused;

/** The answer to the `keep` form when the keeper was started. */
export type AgentLaunchKept = {
  kept: true;
  /** The keeper process. */
  pid: number;
  /** The file the keeper's own lines are appended to (`launches/<CODE>/keep.log`). */
  log: string;
  /** What the keeper keeps, as keep.json has it: one epic's tickets, or with no `epicId` the whole board. */
  scope: { epicId?: string };
  /** As on a launch: the board's own repo, when the keeper starts there and not in the launch folder. */
  folder?: string;
  /** As on a launch: no folder, or several, is wired to the board. */
  warning?: string;
  _next: string;
};

export type AgentKeepAnswer = AgentLaunchKept | AgentLaunchRefused;

const refuse = (refusal: AgentLaunchRefusal, reason: string, next: string): AgentLaunchRefused => ({ launched: false, refusal, reason, _next: next });

const OWN_SUBAGENTS = "your harness's own subagents (give each one a ticket's `handoff` from queue_next)";

const LAUNCH_OFF_NEXT = `Do not retry. Dispatch with ${OWN_SUBAGENTS}, or tell the user that launching is off here.`;

/** What to do about each thing `startProcess` refuses with. A new code in spawn.ts does not compile until it has a line here. */
const START_NEXT: Record<LaunchRefusal, string> = {
  too_deep: `Do not retry: nothing changes this process's depth. Do the work you were launched for, or dispatch with ${OWN_SUBAGENTS}.`,
  outside_epic:
    "Do not retry, and do not dispatch or claim that ticket another way: you were launched for one epic. " +
    "queue_next with your epic's `epicId` lists the tickets that are yours to launch. Name this ticket in your report, for the orchestrator that launched you.",
  already_launched: "Do not launch this ticket again while that process is alive. board_status shows where the ticket stands.",
  epic_already_launched:
    "That orchestrator dispatches this epic's tickets. While it is alive, do not launch the epic again and do not launch, claim or work its tickets. " +
    "board_status shows where they stand.",
  at_limit:
    "Wait for a launched worker to finish its ticket (board_status shows them move), then call agent_launch again. " +
    "The limit is the owner's (`maxProcesses` in harnesses.json): do not work around it.",
  bad_board_code: "Call canvas_connect with the board's code again, then retry with the new `session`.",
  bad_model: "Pass a model name without spaces (for example 'sonnet'), or leave `model` out for the harness's default.",
  state_unavailable: `Tell the user: that file is the owner's to fix or move away. Until then dispatch with ${OWN_SUBAGENTS}.`,
  spawn_failed: `Tell the user the command could not be started (is that CLI installed and on PATH?). Try another \`harness\`, or dispatch with ${OWN_SUBAGENTS}.`,
};

// ── The harness ──────────────────────────────────────────────────────────────

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A name from the server, safe for one line of an answer. */
const oneLine = (v: unknown) => text(v).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Who picked a worker's harness and model, said only for a ticket that has an
 * `Agent:` line:
 *   ticket           the line picked both
 *   argument         the call's `harness` did, and the line was not used
 *   ticket+argument  the line picked the harness, the call's `model` the model
 *   repo             the repo's `agent` setting picked both (TDM-130)
 *   repo+argument    the setting picked the harness, the call's `model` the model
 */
export type ChosenBy = "ticket" | "argument" | "ticket+argument" | "repo" | "repo+argument";

/** A repo's `agent` setting (reposettings.ts), as it was read for one launch: the repo by its folder name, and the value as written. */
export type RepoAgent = { harness: string; model?: string; repo: string; value: string };

export type TicketHarness = { harness: string; model?: string; chosenBy?: ChosenBy; line?: AgentLine; repoAgent?: RepoAgent };

const labelOf = (ticket: LaunchTicket) => ticket.ticketId || `task ${ticket.id}`;

/**
 * Which harness and model a ticket's worker runs in. In this order:
 *   1. the call's `harness`, with the call's `model` or none. The ticket's
 *      line is then not used at all: its model was written for its own harness.
 *   2. the ticket's `Agent:` line (`Agent: codex`, `Agent: claude sonnet`), with
 *      the call's `model` in place of the line's when the call has one.
 *   3. `repoAgent`, the `agent` setting of the repo the worker works in
 *      (`repoAgentFor`), with the call's `model` in place of its own when the
 *      call has one.
 *   4. DEFAULT_HARNESS, with the call's `model` or none.
 *
 * A ticket with no line and no `repoAgent` gets exactly the answer it got
 * before either existed (no `chosenBy`). A line that says `human` refuses
 * whatever the call names. A line that is not a harness name and an optional
 * model refuses when it would be used, which is when the call names no
 * `harness`. Whether the harness exists is `findHarness`'s to say.
 */
export function harnessForTicket(args: Args, ticket: LaunchTicket, repoAgent?: RepoAgent): TicketHarness | AgentLaunchRefused {
  const harness = text(args.harness).toLowerCase();
  const model = text(args.model);
  const line = parseAgentLine(ticket.payload?.body);
  if (!line && !harness && repoAgent) {
    const chosen = model || repoAgent.model;
    return { harness: repoAgent.harness, ...(chosen ? { model: chosen } : {}), chosenBy: model ? "repo+argument" : "repo", repoAgent };
  }
  if (!line) return { harness: harness || DEFAULT_HARNESS, ...(model ? { model } : {}) };

  const label = labelOf(ticket);
  const quoted = JSON.stringify(line.line);
  if (line.kind === "human") {
    return refuse(
      "human_ticket",
      `${label} says ${quoted}: it is meant for a human, and a human's ticket is never launched.`,
      'Leave it to the human, and tell the user: a human\'s ticket is marked on the board with assignee "human", not with an Agent: line. Launch a ticket queue_next lists instead.'
    );
  }
  if (harness) return { harness, ...(model ? { model } : {}), chosenBy: "argument", line };
  if (line.kind === "invalid") {
    return refuse(
      "bad_agent_line",
      `${label} has an Agent: line that is not a harness name and an optional model: ${quoted} (${line.problem}). Nothing was guessed from it.`,
      "Call agent_launch again with `harness` (and `model` if you want one) to choose yourself: an argument wins over the line. " +
        "Tell the user the line needs fixing: it reads `Agent: <harness>` or `Agent: <harness> <model>`."
    );
  }
  if (!model && line.model !== undefined && !isModelName(line.model)) {
    return refuse(
      "bad_model",
      `${JSON.stringify(line.model)} is not a model name. It is from ${label}'s Agent: line (${quoted}), not from this call.`,
      "Call agent_launch again with `model` to replace the line's model, or with `harness` to choose yourself. Tell the user the line needs fixing."
    );
  }
  const chosen = model || line.model;
  return { harness: line.harness, ...(chosen ? { model: chosen } : {}), chosenBy: model ? "ticket+argument" : "ticket", line };
}

/** The harness and model a child orchestrator runs in: the call's, else DEFAULT_HARNESS. An `Agent:` line is a ticket's, so no body is read for an epic. */
function harnessForEpic(args: Args): { harness: string; model?: string } {
  const model = text(args.model);
  return { harness: text(args.harness).toLowerCase() || DEFAULT_HARNESS, ...(model ? { model } : {}) };
}

type FoundHarness = { name: string; harness: Harness; maxProcesses: number; limits: WorkerLimits };

/**
 * The named harness, from the built-ins and the owner's file only, or the
 * `unknown_harness` refusal that names the ones that exist. `from` is set when
 * the name was read from a ticket's `Agent:` line and not given on the call;
 * `repo` when it was read from a repo's `agent` setting.
 */
function findHarness(name: string, env: Env, from?: { label: string; line: string }, repo?: RepoAgent): FoundHarness | AgentLaunchRefused {
  const read = readHarnesses(env);
  const { harnesses, maxProcesses, problem } = read;
  const harness = harnesses.get(name);
  if (harness) return { name, harness, maxProcesses, limits: limitsFor(read, name) };
  const exist = `The harnesses here: ${[...harnesses.keys()].sort().join(", ")}.${problem ? ` ${problem}` : ""}`;
  const owner = `A new harness is the owner's to define in ${harnessesPath(env)}: an agent names a harness and never supplies a command.`;
  if (repo) {
    return refuse(
      "unknown_harness",
      `No harness is named ${JSON.stringify(name)}: the name is from the agent setting of repo ${repo.repo} (${JSON.stringify(repo.value)}), not from this call. ${exist}`,
      `Call agent_launch again with one of those names as \`harness\`: an argument wins over the setting. Tell the user the repo's agent setting names no harness here (\`tdmcli repos show\`). ${owner}`
    );
  }
  if (from) {
    return refuse(
      "unknown_harness",
      `No harness is named ${JSON.stringify(name)}: the name is from ${from.label}'s Agent: line (${JSON.stringify(from.line)}), not from this call. ${exist}`,
      `Call agent_launch again with one of those names as \`harness\`: an argument wins over the line. Tell the user the line names no harness here. ${owner}`
    );
  }
  return refuse("unknown_harness", `No harness is named ${JSON.stringify(name)}. ${exist}`, `Call agent_launch again with one of those names as \`harness\`, or with none for ${DEFAULT_HARNESS}. ${owner}`);
}

// ── The two plans ────────────────────────────────────────────────────────────

/** Everything `startProcess` needs that depends on what is launched, and the words of the success answer. */
type LaunchPlan = {
  target: LaunchFor;
  prompt: string;
  found: FoundHarness;
  model?: string;
  /** For a worker whose ticket has an `Agent:` line. */
  chosenBy?: ChosenBy;
  /** For a worker `ticketId`, or `taskId` for a task without one. For a child orchestrator its epic. */
  ids: { ticketId: string } | { taskId: string } | { epicId: string; epicTitle: string };
  /** For a worker on a ticket left `executing`: what the success answer says about the claim it takes over. */
  takeover?: { takesOverFrom?: string; relaunchOf?: string };
  /** For a worker: its ticket, for a question an `ask` model rule parks. */
  ticket?: { taskId: string; ticketId?: string; title: string };
  /** The success answer's `_next`. */
  next: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_FOUND_NEXT = "queue_next lists the tickets that are ready here, each with its `ticketId`. task_find looks one up by title.";

const minutes = (n: number) => `${n} minute${n === 1 ? "" : "s"}`;

/** Said wherever the lease is named: the number is this gateway's, and the server's can differ. */
const leaseCaveat = (lease: ClaimLease) =>
  `The lease is ${minutes(lease.leaseMinutes)} unless the server's owner set another (CLAIM_TTL_MINUTES), which this gateway cannot see.`;

/**
 * Why this ticket cannot be handed to a worker now, with what to do, or
 * undefined when it can: queue_next would list it, or it is executing and
 * `lease` (its claim against the lease) says the claim went stale.
 */
async function notReady(ticket: LaunchTicket, label: string, deps: LaunchDeps, lease?: ClaimLease): Promise<AgentLaunchRefused | undefined> {
  const holder = text(ticket.claimedBy);
  const by = holder ? `, claimed by ${JSON.stringify(holder)}` : "";
  if (ticket.state === "proposed") {
    return refuse("not_ready", `${label} is proposed, not approved.`, "A human approves it on the board first. queue_wait returns when it is approved: launch it then.");
  }
  if (ticket.state === "executing") {
    // Past the lease with no heartbeat: the worker's own task_claim takes the claim over, so the ticket can be launched.
    if (lease?.stale) return undefined;
    const age = lease?.ageMinutes;
    const left = !lease || age === undefined ? undefined : Math.max(1, lease.leaseMinutes - age);
    return refuse(
      "not_ready",
      !lease || age === undefined || left === undefined
        ? `${label} is already executing${by}. When its claim last had a heartbeat is not known, so nothing says its holder has gone quiet.`
        : `${label} is already executing${by}. Its claim was taken or last had a heartbeat ${minutes(age)} ago, so its lease has about ${minutes(left)} left. ${leaseCaveat(lease)}`,
      "Somebody may be working it, so do not launch it now. board_status shows who holds it and their last progress. " +
        "The ticket stays executing whatever happens to its holder: nothing returns it to the queue. " +
        (left === undefined
          ? "Once board_status marks it `staleClaim`, "
          : `After about ${minutes(left)} more with no heartbeat (task_progress), `) +
        "call agent_launch on it again: the worker it starts takes the claim over with its own task_claim. " +
        "The owner can release the ticket sooner on the board."
    );
  }
  if (ticket.state === "approved" && holder) {
    return refuse(
      "not_ready",
      `${label} is approved but already held${by}.`,
      "Somebody is working it, so do not launch it. board_status shows who holds it and their last progress."
    );
  }
  if (ticket.state !== "approved") {
    return refuse("not_ready", `${label} is ${ticket.state}, not approved.`, "There is nothing to launch for it. queue_next lists what is ready.");
  }
  const held = await deps.heldBack(ticket);
  if (!held) return undefined;
  return held.blocked
    ? refuse(
        "not_ready",
        `${label} is blocked by its After: line: ${held.line}.`,
        "Waiting will not change that. Report which ticket it is stuck on: the predecessor or the After: line is the owner's to fix."
      )
    : refuse(
        "not_ready",
        `${label} is held back by its After: line: ${held.line}.`,
        "queue_next lists it once what it waits on is done, and queue_wait returns then. Launch it then, not before."
      );
}

/**
 * The plan for a worker on one ticket: resolve `task`, check the ticket is one
 * queue_next would hand out, pick the harness and build the prompt from the
 * ticket's handoff.
 */
async function workerPlan(gateway: Gateway, args: Args, code: string, parentAgentId: string, deps: LaunchDeps, env: Env, place: () => Promise<Placed>): Promise<LaunchPlan | AgentLaunchRefused> {
  const given = text(args.task);
  // The API resolves a ticket ref on this route, as it does for task_get. Text
  // that is neither a ref nor a uuid can name nothing, so it is not sent.
  const ref = deps.ticketRef(given) ?? (UUID.test(given) ? given : undefined);
  const hit = ref ? await gateway.getIfAvailable<{ action?: LaunchTicket }>(`/api/canvas/actions/${encodeURIComponent(ref)}`) : null;
  const ticket = hit?.action;
  if (!ticket?.id) {
    return refuse(
      "task_not_found",
      ref
        ? `No task ${ref} on this board. Either the ref is wrong or you are connected to a different board than the one it belongs to.`
        : `${JSON.stringify(given)} is not a ticket ref (like 'TDM-21') or a task's uuid.`,
      NOT_FOUND_NEXT
    );
  }
  const label = labelOf(ticket);
  if (ticket.type && ticket.type !== "task") {
    return refuse("task_not_found", `${JSON.stringify(given)} names ${ticket.type === "epic" ? "an epic" : `a ${ticket.type}`}, not a ticket. \`task\` takes one ticket.`, NOT_FOUND_NEXT);
  }
  // The ticket's epic goes with the target: spawn.ts `canStart` reads it for the two epic rules.
  const epicId = text(ticket.payload?.epicId);
  const target: LaunchFor = { kind: "task", taskId: ticket.id, ...(ticket.ticketId ? { ticketId: ticket.ticketId } : {}), ...(epicId ? { epicId } : {}) };
  // A child orchestrator is told a ticket is outside its epic before anything else about the ticket. spawn.ts keeps the
  // one comparison: with no launches and room for one, the caller's depth and its epic are all this `canStart` can refuse for.
  const scope = canStart([], target, { maxProcesses: 1, depth: launchDepth(env), orchestrates: launchEpic(env) });
  if (!scope.ok && scope.refusal === "outside_epic") return refuse(scope.refusal, scope.reason, START_NEXT[scope.refusal]);
  if (ticket.payload?.assignee === "human") {
    return refuse("human_ticket", `${label} is assigned to a human, and a human's ticket is never launched.`, "Leave it to the human. Launch a ticket queue_next lists instead.");
  }
  // Pure, so it is decided here: a line that says `human` is answered like a human's ticket, before `not_ready`.
  const choice = harnessForTicket(args, ticket);
  if ("launched" in choice && choice.refusal === "human_ticket") return choice;
  // Only an executing ticket's claim is held against the lease.
  const lease = ticket.state === "executing" ? deps.claimLease(ticket) : undefined;
  const blocked = await notReady(ticket, label, deps, lease);
  if (blocked) return blocked;
  if ("launched" in choice) return choice;

  // Neither the call nor the ticket's line names a harness: the repo's `agent` setting, when it has one (TDM-130).
  let picked = choice;
  if (!text(args.harness) && !choice.line) {
    const { where } = await place();
    const repoAgent = repoAgentFor(where.cwd, ticket.payload?.body, childEnv(env, where));
    const withRepo = repoAgent ? harnessForTicket(args, ticket, repoAgent) : undefined;
    if (withRepo && !("launched" in withRepo)) picked = withRepo;
  }

  const fromLine = picked.line && picked.chosenBy !== "argument" ? { label, line: picked.line.line } : undefined;
  const found = findHarness(picked.harness, env, fromLine, picked.repoAgent);
  if ("launched" in found) return found;

  const plan = {
    target,
    found,
    ...(picked.model ? { model: picked.model } : {}),
    ...(picked.chosenBy ? { chosenBy: picked.chosenBy } : {}),
    ids: ticket.ticketId ? { ticketId: ticket.ticketId } : { taskId: ticket.id },
    ticket: { taskId: ticket.id, ...(ticket.ticketId ? { ticketId: ticket.ticketId } : {}), title: text(ticket.payload?.title) },
  };
  if (!lease) {
    return {
      ...plan,
      prompt: workerPrompt(deps.handoff(ticket, parentAgentId)),
      next:
        `The worker runs on its own: it connects under you, claims ${label} and completes it itself. ` +
        `Do NOT claim or complete ${label} for it. board_status shows where the ticket stands, and the process's output is in \`log\`. ` +
        "If the ticket stays approved and unclaimed, the process ended early: read `log` before you launch it again.",
    };
  }

  // Executing, and its claim is past the lease (`notReady` let it through): a takeover. The rows are read only here, so
  // a launch of a ready ticket reads what it read before. A live process for the ticket is `startProcess`'s to refuse.
  const holder = oneLine(ticket.claimedBy);
  const before = readLaunches(code, env).find((l) => !l.alive && l.for.kind === "task" && l.for.taskId === ticket.id);
  const quiet = lease.ageMinutes === undefined ? "" : ` for about ${minutes(lease.ageMinutes)}`;
  const held = holder ? `a claim held by ${JSON.stringify(holder)}` : "a claim";
  return {
    ...plan,
    prompt: workerPrompt(deps.handoff(ticket, parentAgentId), { ...(holder ? { holder } : {}), ...(lease.ageMinutes === undefined ? {} : { quietMinutes: lease.ageMinutes }) }),
    takeover: { ...(holder ? { takesOverFrom: holder } : {}), ...(before ? { relaunchOf: before.name } : {}) },
    next:
      `${before ? `This is a relaunch: the launched process ${before.name} ended and ${label} was left executing` : `${label} was left executing`}, ` +
      `under ${held} that has had no heartbeat${quiet}. ` +
      `The worker runs on its own: it connects under you, takes that claim over with its own task_claim, reads the ticket's progress notes and the files already changed, and completes ${label} itself. ` +
      `Do NOT claim or complete ${label} for it. board_status shows where the ticket stands, and the process's output is in \`log\`. ` +
      `The server decides the takeover, not this gateway. ${leaseCaveat(lease)} ` +
      `If the server refuses the claim (a longer lease, or a heartbeat in between), the worker stops without working and the ticket keeps its holder: read \`log\`, and launch it again only when board_status still marks it \`staleClaim\`.`,
  };
}

const EPICS_LISTED = 8;

const epicNames = (epics: LaunchEpic[]) =>
  epics
    .slice(0, EPICS_LISTED)
    .map((e) => `${JSON.stringify(e.title)} (${e.id})`)
    .join(", ") + (epics.length > EPICS_LISTED ? `, and ${epics.length - EPICS_LISTED} more` : "");

const TERMINAL = ["done", "failed", "rejected"];

/**
 * The `nothing_ready` refusal for an epic whose queue is empty: what its
 * tickets are waiting on, counted, and what the caller does about each kind.
 */
async function nothingReady(epic: LaunchEpic, queue: { held?: string; blocked?: string }, deps: LaunchDeps): Promise<AgentLaunchRefused> {
  const label = `Epic ${JSON.stringify(epic.title)}`;
  const tickets = await deps.epicTickets(epic.id);
  if (tickets.length === 0) {
    return refuse("nothing_ready", `${label} has no tickets.`, "There is nothing to dispatch. task_propose with this `epicId` adds tickets to it, and a human approves them.");
  }
  // Each ticket is counted once, by the first of these that fits it.
  const open = tickets.filter((t) => !TERMINAL.includes(t.state));
  const human = open.filter((t) => t.payload?.assignee === "human");
  const agent = open.filter((t) => t.payload?.assignee !== "human");
  const proposed = agent.filter((t) => t.state === "proposed");
  const executing = agent.filter((t) => t.state === "executing");
  const claimed = agent.filter((t) => t.state === "approved" && text(t.claimedBy));
  const counted = [
    ...TERMINAL.map((state) => [tickets.filter((t) => t.state === state).length, state] as const),
    [executing.length, "executing"] as const,
    [claimed.length, "approved but already claimed"] as const,
    [proposed.length, "proposed"] as const,
    [human.length, "assigned to a human"] as const,
  ]
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}`);
  if (queue.held) counted.push(`held back by an After: line: ${queue.held}`);
  if (queue.blocked) counted.push(`blocked by an After: line: ${queue.blocked}`);

  const next: string[] = [];
  if (executing.length || claimed.length || proposed.length || queue.held) {
    next.push(`queue_wait with epicId "${epic.id}" returns when one of its tickets is ready. Launch the epic then, not before.`);
  }
  if (proposed.length) next.push("A proposed ticket waits for a human to approve it on the board.");
  if (human.length) next.push("Leave a human's ticket to the human.");
  if (queue.blocked) next.push("Waiting will not change a blocked ticket: report which ticket it is stuck on.");
  if (!next.length) next.push("Every ticket of this epic is finished, so there is nothing to launch.");
  const all = `${tickets.length} ticket${tickets.length === 1 ? "" : "s"}`;
  return refuse("nothing_ready", `${label} has no ticket an agent can start now. Of its ${all}: ${counted.join("; ")}.`, next.join(" "));
}

/** The `epic_not_found` refusal: `given` names no epic of the board, or `several`. */
function epicNotFound(given: string, several: LaunchEpic[], all: LaunchEpic[], deps: LaunchDeps): AgentLaunchRefused {
  const ticket = deps.ticketRef(given);
  return refuse(
    "epic_not_found",
    several.length > 1
      ? `${JSON.stringify(given)} matches ${several.length} epics here: ${epicNames(several)}.`
      : all.length === 0
        ? "This board has no epics."
        : `No epic here matches ${JSON.stringify(given)}. The epics on this board: ${epicNames(all)}.`,
    "Call agent_launch again with one epic's id as `epic`, or enough of its title to name it alone." +
      (ticket ? ` ${ticket} reads like a ticket: one ticket is launched with \`task\`.` : "")
  );
}

/**
 * The plan for a child orchestrator on one epic: resolve `epic`, check that it
 * is approved and that queue_next would hand out at least one of its tickets,
 * pick the harness and build the prompt. The orchestrator reads the queue
 * itself, so no ticket is named in its prompt.
 */
async function orchestratorPlan(args: Args, code: string, parentAgentId: string, deps: LaunchDeps, env: Env): Promise<LaunchPlan | AgentLaunchRefused> {
  const given = text(args.epic);
  const { epic, several, all } = await deps.findEpic(given);
  if (!epic) return epicNotFound(given, several, all, deps);
  const label = `Epic ${JSON.stringify(epic.title)}`;
  if (epic.state !== "approved") {
    return refuse(
      "epic_not_approved",
      `${label} is ${epic.state}, not approved.`,
      epic.state === "proposed"
        ? "A human approves an epic on the board: tell the user it is waiting on them. " +
            `queue_wait with epicId "${epic.id}" returns when its tickets are ready: launch it then.`
        : "Only an approved epic is launched, and approving an epic is a human's call on the board. Do not launch its tickets either."
    );
  }
  const queue = await deps.epicQueue(epic.id);
  // A ticket somebody already holds is in the list, and is not one a new worker can take.
  if (!queue.ready.some((t) => !text(t.claimedBy))) return nothingReady(epic, queue, deps);

  const choice = harnessForEpic(args);
  const found = findHarness(choice.harness, env);
  if ("launched" in found) return found;

  return {
    target: { kind: "epic", epicId: epic.id, ...(epic.title ? { title: epic.title } : {}) },
    prompt: orchestratorPrompt({ code, epicId: epic.id, epicTitle: epic.title, parentAgentId }),
    found,
    ...(choice.model ? { model: choice.model } : {}),
    ids: { epicId: epic.id, epicTitle: epic.title },
    next:
      `The child orchestrator runs on its own: it connects under you as a planner and dispatches the ready tickets of ${label} itself, ` +
      "until the epic has nothing ready and nothing in flight. " +
      "While it is alive, do NOT launch, claim or work tickets of this epic: agent_launch refuses them with `epic_already_launched`. " +
      "board_status shows the epic's tickets move, and the process's output is in `log`. " +
      "If the tickets stay approved and unclaimed, the process ended early: read `log` before you launch it again.",
  };
}

// ── The owner's model rules ──────────────────────────────────────────────────

/**
 * The owner's model rules over a worker's launch (decisions.ts `matchModel`),
 * read for the model the launch passes its harness: a deny refuses it
 * (`model_denied`, or `model_unknown` when no model is passed and a deny model
 * rule exists, since the harness's default is not known here); an ask parks a
 * question for the owner (`model_parked`). A child orchestrator writes no code
 * and is not read: the rules are for who writes. Rules scoped to repos are read
 * for the repo the process starts in. A rules file that cannot be used stops
 * nothing here; the landing refuses on it.
 */
async function modelHold(plan: LaunchPlan, cwd: string, env: Env): Promise<AgentLaunchRefused | undefined> {
  if (plan.target.kind !== "task") return undefined;
  let rules: Rule[];
  try {
    rules = loadRules(env).rules.filter(isModelRule);
  } catch {
    return undefined;
  }
  if (!rules.length) return undefined;
  const repo = (await findRepo(cwd))?.mainRoot ?? cwd;
  const c = matchModel(rules, plan.model, repo);
  if (!c || c.verdict === "allow") return undefined;
  const label = plan.ticket?.ticketId ?? "this ticket";
  if (c.verdict === "deny") {
    return c.refusal === "model_unknown"
      ? refuse(
          "model_unknown",
          modelRefusalReason(c, "this launch"),
          `Call agent_launch again with \`model\` set to a model the rule allows: with no \`model\` the harness runs its default, which nothing here can check. Nothing was started for ${label}.`
        )
      : refuse(
          "model_denied",
          modelRefusalReason(c, "this launch"),
          `Call agent_launch again with a \`model\` the rule allows, or leave ${label} for the owner. Do not dispatch it another way on the refused model.`
        );
  }
  const ticket = plan.ticket ?? { taskId: (plan.target as { taskId: string }).taskId, title: "" };
  try {
    const q = parkModelQuestion(env, { repo, branch: "", ticket }, c, "launch");
    return refuse(
      "model_parked",
      `The owner's rule ${c.rule.id} asks before a worker runs on model ${c.model}: "${c.rule.say}" Question ${q.id} is waiting for the owner.`,
      `Tell the human question ${q.id} waits on them (\`tdmcli decisions\`, or the pane). Once it is answered, call agent_launch again and the answer decides. Nothing was started for ${label}.`
    );
  } catch (err) {
    return refuse(
      "model_parked",
      `The owner's rule ${c.rule.id} asks before a worker runs on model ${c.model}: "${c.rule.say}" The question could not be written: ${err instanceof Error ? err.message : String(err)}.`,
      `Tell the human: the questions file is theirs to fix. Nothing was started for ${label}.`
    );
  }
}

// ── The call ─────────────────────────────────────────────────────────────────

const REGISTER = 'Call canvas_connect with the board\'s code, role "planner" and a name, then call agent_launch again with the `session` it returns.';

/**
 * The board this session is connected to and the caller's agent id, checked on
 * the board, or the `not_registered` refusal. Every form asks it: an agent
 * that is on no board's fleet starts nothing.
 */
async function registeredCaller(gateway: Gateway, deps: LaunchDeps): Promise<{ code: string; parentAgentId: string } | AgentLaunchRefused> {
  if (!gateway.isConnected()) return refuse("not_registered", "This session is not connected to a board.", REGISTER);
  const session = gateway.getSession();
  if (!session.agentId) {
    return refuse("not_registered", "This session has no agent id, so a launched agent would have no agent to register under.", REGISTER);
  }
  const { parentAgentId } = await deps.verifyParent();
  if (!parentAgentId) {
    return refuse(
      "not_registered",
      `This session's agent id (${session.agentId}) is not a registered agent on this board. The usual cause is a \`session\` handle that was cut or changed on the way.`,
      REGISTER
    );
  }
  return { code: session.canvasCode, parentAgentId };
}

/** An argument that was given: not left out, not null and not empty text. */
const isGiven = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");

/**
 * One agent_launch call. Never throws for a refusal (see the list at the top of
 * this file). `env` is this gateway's environment: the flag, the depth, the
 * data dir and the launch folder are read from it, and the child inherits it.
 */
export async function agentLaunch(gateway: Gateway, args: Args, deps: LaunchDeps, env: Env = process.env): Promise<AgentLaunchAnswer> {
  const off = launchOffReason(env);
  if (off) return refuse("launch_off", off, LAUNCH_OFF_NEXT);

  // A process that is too deep is told before any read: a launched worker
  // launches nothing whatever the target, and a child orchestrator launches no
  // orchestrator. spawn.ts keeps the one depth comparison: with no launches and
  // room for one, the depth is all this `canStart` can refuse for.
  const wantsTask = text(args.task) !== "";
  const wantsEpic = text(args.epic) !== "";
  const depth = launchDepth(env);
  const worker: LaunchFor = { kind: "task", taskId: "" };
  const deep = canStart([], wantsEpic && !wantsTask ? { kind: "epic", epicId: "" } : worker, { maxProcesses: 1, depth });
  if (!deep.ok) {
    // Refused as an orchestrator's launcher and not as a worker's: this is a child orchestrator.
    const workersOnly = wantsEpic && !wantsTask && canStart([], worker, { maxProcesses: 1, depth }).ok;
    return refuse(
      deep.refusal,
      deep.reason,
      workersOnly
        ? `Do not retry with \`epic\`: nothing changes this process's depth, and a child orchestrator launches workers only. Launch your own epic's ready tickets one at a time with \`task\`, or dispatch with ${OWN_SUBAGENTS}.`
        : START_NEXT[deep.refusal]
    );
  }

  // A keeper's limits on a call that starts no keeper would be dropped without a word.
  if (isGiven(args.for) || isGiven(args.maxStarts)) {
    return refuse(
      "bad_keep_args",
      "`for` and `maxStarts` are a keeper's limits, and this call has no `keep`: they limit no worker and no child orchestrator.",
      "Call agent_launch again without them, or with `keep: true` and no `task` to start the board's keeper."
    );
  }

  if (wantsTask === wantsEpic) {
    return refuse(
      "bad_target",
      wantsTask
        ? "Both `task` and `epic` were given. One call starts one process: a worker on one ticket, or a child orchestrator on one epic."
        : "Neither `task` nor `epic` was given, so there is nothing to launch.",
      "Call agent_launch again with exactly one of them: `task` (a ready ticket's ref, e.g. \"TDM-21\", or its uuid) for a worker, " +
        "or `epic` (an approved epic's id or title) for a child orchestrator."
    );
  }

  const caller = await registeredCaller(gateway, deps);
  if ("launched" in caller) return caller;
  const { code, parentAgentId } = caller;

  // The board's own repo when another folder is wired to it, else the folder this board is used from (TDM-126).
  // Found once, when first asked: by the worker's plan for its repo's `agent` setting (TDM-130), else here.
  let placed: Promise<Placed> | undefined;
  const place = () =>
    (placed ??= (async () => {
      const launchFolder = await folderRoot(launchDir(env));
      return { launchFolder, where: await boardFolder(code, launchFolder, env, launchDir(env)) };
    })());

  const plan = wantsEpic ? await orchestratorPlan(args, code, parentAgentId, deps, env) : await workerPlan(gateway, args, code, parentAgentId, deps, env, place);
  if ("launched" in plan) return plan;

  const { launchFolder, where } = await place();
  const { cwd } = where;
  const byModel = await modelHold(plan, cwd, env);
  if (byModel) return byModel;

  const fit = deps.room?.(plan.found.name, env);
  if (fit && !fit.ok) {
    return {
      ...refuse(
        "no_room",
        `The machine has no room for one more ${plan.found.name} process: ${fit.reason.replace(/^waiting for room: /, "")}`,
        "Wait for a launched worker to finish, or for the machine to free up, then call agent_launch again. " +
          "The room is the owner's (`room` in harnesses.json): do not work around it."
      ),
      room: { ...fit.numbers, short: fit.short },
    };
  }

  // The worktrees' folder and the repo's Python environments, for the harness and a worker's prompt (TDM-115).
  const workdirs = await launchWorkdirs(cwd, env);
  const python = plan.target.kind === "task" ? pythonParagraph(workdirs.pythons) : "";

  const started = await startProcess({
    code,
    target: plan.target,
    harnessName: plan.found.name,
    harness: plan.found.harness,
    prompt: python ? `${plan.prompt}\n\n${python}` : plan.prompt,
    ...(plan.model ? { model: plan.model } : {}),
    cwd,
    ...(workdirs.worktrees ? { worktrees: workdirs.worktrees } : {}),
    tools: pythonTools(workdirs.pythons),
    self: selfCommand(),
    parentAgentId,
    depth,
    maxProcesses: plan.found.maxProcesses,
    // Set when this gateway is itself a child orchestrator's: it alone launches its epic's tickets.
    orchestrates: launchEpic(env),
    // A copy: the process's exit is recorded later, in the data dir this launch was started with.
    env: childEnv(env, where),
    // A worker past one of these is stopped by this gateway's sampler, and its ticket gets the line (TDM-101).
    limits: plan.found.limits,
    ...(plan.target.kind === "task" ? { onLimit: limitReporter(gateway, code, plan.target.taskId) } : {}),
  });
  if (!started.started) {
    const holderLog = started.holder ? launchLogPath(code, started.holder.name, env) : undefined;
    // A live process on a ticket whose claim went quiet. Ending a process is the owner's, never a tool's.
    const stalled =
      plan.takeover && started.refusal === "already_launched"
        ? " The ticket's claim is past its lease all the same: that process holds it and went quiet, or it has not claimed yet. " +
          "If board_status keeps showing both, tell the user: stopping a process is the owner's, in the pane, and once its row says `exited` the ticket can be launched again."
        : "";
    return refuse(started.refusal, started.reason, `${START_NEXT[started.refusal]}${stalled}${holderLog ? ` Its output is in ${holderLog}.` : ""}`);
  }

  const { launch, log } = started;
  return {
    launched: true,
    name: launch.name,
    harness: launch.harness,
    ...(launch.model ? { model: launch.model } : {}),
    ...(plan.chosenBy ? { chosenBy: plan.chosenBy } : {}),
    pid: launch.pid,
    log,
    ...plan.ids,
    ...(plan.takeover ?? {}),
    ...folderFields(where),
    _next: where.folder ? `${movedLine("The process", code, where.folder, launchFolder)} ${plan.next}` : plan.next,
  };
}

/** Where a launch starts: the root of the folder this gateway runs in, and the folder the process starts in (launch/board-folder.ts). */
type Placed = { launchFolder: string; where: BoardFolder };

/**
 * The `agent` setting (reposettings.ts, TDM-130) of the repo a worker started
 * in `cwd` works in: the workspace's repos as the worker's own gateway sees
 * them (`env` is the child's, so TANDEM_VCS_REPO counts), narrowed to the
 * ticket's (ticket-repos.ts), and the first of those that has the setting.
 * Undefined when none has one. Also undefined when repos.json cannot be read:
 * the launch is not stopped for it, and the worker's claim says what is wrong
 * with the file. No repo is looked for unless some repo has the setting.
 * Never throws.
 */
export function repoAgentFor(cwd: string, body: unknown, env: Env): RepoAgent | undefined {
  try {
    if (!Object.values(loadRepoSettings(env).repos).some((s) => repoAgentOf(s))) return undefined;
    const mine = ticketRepos(body, workspaceRepos(cwd, env));
    if (mine.problems.length) return undefined;
    for (const { repo } of mine.repos) {
      const settings = settingsFor(repo.mainRoot, env);
      const agent = repoAgentOf(settings);
      if (agent) return { ...agent, repo: repo.name, value: settings!.agent! };
    }
  } catch {
    // repos.json, or a repo, could not be read: no setting
  }
  return undefined;
}

/**
 * The environment a process started in `where` gets: this gateway's, copied.
 * Started in the board's own repo, it is told that folder as TANDEM_VCS_REPO,
 * so neither its claims nor its own launches go back to the launch folder.
 */
function childEnv(env: Env, where: BoardFolder): Env {
  return where.folder ? { ...env, TANDEM_VCS_REPO: where.folder } : { ...env };
}

/** The answer's `folder` and `warning`, each only when there is one. */
const folderFields = (where: BoardFolder) => ({ ...(where.folder ? { folder: where.folder } : {}), ...(where.warning ? { warning: where.warning } : {}) });

// ── A worker stopped over a limit (TDM-101) ─────────────────────────────────

/**
 * What tells the ticket that its worker was stopped over a limit: one
 * progress line, `stopped: memory 4.2 GB over the 4 GB limit`, posted under
 * the name that holds the ticket's claim (the server takes progress from the
 * holder only). The worker that held it is gone, so the line is the last thing
 * on that claim, and like every progress line it renews the claim: a keeper
 * starts the ticket again one lease after the stop. A ticket nobody holds yet
 * (the worker was stopped before it claimed) gets no line; the launch's log,
 * its row and usage.jsonl still say why. Never throws.
 */
export function limitReporter(gateway: Gateway, code: string, taskId: string): (stop: LimitStop) => void {
  return (stop) => {
    void (async () => {
      const hit = await gateway.getIfAvailable<{ action?: LaunchTicket }>(`/api/canvas/actions/${encodeURIComponent(taskId)}`);
      const ticket = hit?.action;
      const holder = text(ticket?.claimedBy);
      if (!ticket || ticket.state !== "executing" || !holder) return;
      await gateway.postWithConflict(`/api/canvas/${encodeURIComponent(code)}/tasks/${encodeURIComponent(taskId)}/status`, {
        state: "progress",
        agent: holder,
        summary: stop.line,
      });
    })().catch(() => {
      // the log, the row and usage.jsonl still have it
    });
  };
}

// ── The `keep` form ──────────────────────────────────────────────────────────

/** Whether a call is the `keep` form: `keep` is true, or the text "true" from a client that sends text. */
export function keepAsked(args: Args): boolean {
  return args.keep === true || text(args.keep).toLowerCase() === "true";
}

/** What starting a keeper touches outside this file. Each has the real thing as its default, and a test passes its own. */
export type KeepStartDeps = {
  /** How this gateway was started (pane/open.ts `selfCommand`): the keeper is that command with `keep`. */
  self?: string[];
  /** How long to wait for the keeper to write keep.json, in ms (keep/start.ts `KEEP_START_WAIT_MS`). */
  waitMs?: number;
};

/** `for` or `maxStarts` as the text the keeper's command line gets, or undefined when it was not given or is neither text nor a number. */
const keepValue = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? String(v) : text(v) || undefined);

const keeperText = (keep: KeepFile) =>
  `pid ${keep.pid}, started ${keep.startedAt}, for ${keep.scope.epicId ? `epic ${keep.scope.epicId}` : "the whole board"}, last tick ${keep.lastTickAt}`;

const KEEP_RULES = "Do NOT launch, claim or complete the tickets it keeps: its workers claim and complete their own.";

/**
 * One agent_launch call with `keep`: start the board's keeper, or with `epic`
 * a keeper for that epic's tickets. Never throws for a refusal (see the list
 * at the top of this file). The keeper is started only by a process at depth
 * 0: it runs at depth 0 itself, so a launched process that started one would
 * get around its own depth.
 */
export async function agentKeep(gateway: Gateway, args: Args, deps: LaunchDeps, env: Env = process.env, start: KeepStartDeps = {}): Promise<AgentKeepAnswer> {
  const off = launchOffReason(env);
  if (off) return refuse("launch_off", off, LAUNCH_OFF_NEXT);

  const depth = launchDepth(env);
  if (depth > 0) {
    return refuse(
      "too_deep",
      `This process is at launch depth ${depth}, and a keeper is started from depth 0 only: it runs at depth 0 and starts workers for a whole board or epic.`,
      START_NEXT.too_deep
    );
  }

  // Before anything is read: the HTTP gateway's command has no `keep`, so a keeper cannot be started from it.
  const self = start.self ?? selfCommand();
  if (!canRunKeep(self)) {
    return refuse(
      "keep_unavailable",
      "This is the HTTP gateway, and its command has no `keep` subcommand, so it cannot start a keeper. A keeper is started on the machine that runs the agents, with `tdm keep`.",
      "Do not retry: no argument changes it. Tell the user to run `tdm keep` on the machine that runs the agents, in the folder this board is used from " +
        `(\`tdm keep --epic <name>\` for one epic's tickets). Until a keeper runs there, launch ready tickets yourself with \`task\`, or dispatch with ${OWN_SUBAGENTS}.`
    );
  }

  if (text(args.task) !== "") {
    return refuse(
      "keep_with_task",
      "`keep` was given together with `task`. A keeper starts a worker for every ready ticket of the board, or of one epic: it is not started for one ticket.",
      "Call agent_launch again with `keep` alone for the whole board, or with `keep` and `epic` for one epic's tickets. For a worker on one ticket, pass `task` and no `keep`."
    );
  }
  if (text(args.harness) !== "" || text(args.model) !== "") {
    return refuse(
      "bad_keep_args",
      "`harness` and `model` do not go with `keep`: a keeper starts each worker in the harness its ticket's `Agent:` line names, else the repo's `agent` setting, else claude.",
      "Call agent_launch again with `keep` and without them. A ticket's harness is chosen by an `Agent: <harness>` line in its body, or for a whole repo by its `agent` setting."
    );
  }
  const limits = { for: keepValue(args.for), maxStarts: keepValue(args.maxStarts) };
  for (const name of ["for", "maxStarts"] as const) {
    if (isGiven(args[name]) && limits[name] === undefined) {
      return refuse("bad_keep_args", `\`${name}\` is neither text nor a number.`, "Call agent_launch again with `for` as a duration like \"8h\" and `maxStarts` as a whole number of 1 or more, or without them.");
    }
  }
  // The command's own parser reads the values, so what is accepted here is what the keeper accepts. It takes the flags after `keep`.
  try {
    parseKeepArgs(keepArgv({ code: "CODE", ...limits }).slice(1));
  } catch (err) {
    if (!(err instanceof KeepUsageError)) throw err;
    return refuse(
      "bad_keep_args",
      `The keeper's command refuses these limits: ${err.message}.`,
      "Call agent_launch again with `for` as a duration like \"8h\" or \"90m\" and `maxStarts` as a whole number of 1 or more, or without them."
    );
  }

  const caller = await registeredCaller(gateway, deps);
  if ("launched" in caller) return caller;
  const { code } = caller;

  let epic: LaunchEpic | undefined;
  const given = text(args.epic);
  if (given) {
    const found = await deps.findEpic(given);
    if (!found.epic) return epicNotFound(given, found.several, found.all, deps);
    epic = found.epic;
  }

  const log = keepLogPath(code, env);
  const alreadyKept = (holder: KeepFile) =>
    refuse(
      "already_kept",
      `Board ${code} already has a live keeper (${keeperText(holder)}). One keeper per board.`,
      "Do not start another. That keeper goes on with no agent session, so you may end your turn: board_status shows the run" +
        `${log ? `, and its own lines are in ${log}` : ""}. ${KEEP_RULES} Stopping a keeper is the owner's.`
    );
  const holder = readKeep(code, env);
  if (holder && keeperAlive(holder)) return alreadyKept(holder);

  // The folder a worker would start in (TDM-126): the keeper's workers start in its repo.
  const launchFolder = await folderRoot(launchDir(env));
  const where = await boardFolder(code, launchFolder, env, launchDir(env));
  const started = await startKeeper({
    code,
    argv: keepArgv({ code, ...(epic ? { epicId: epic.id } : {}), ...limits }),
    cwd: where.cwd,
    self,
    // A copy: the keeper outlives this call.
    env: childEnv(env, where),
    ...(start.waitMs === undefined ? {} : { waitMs: start.waitMs }),
  });
  if (!started.started) {
    if (started.why === "kept" && started.holder) return alreadyKept(started.holder);
    const last = started.tail.length ? ` Its last lines: ${started.tail.map((line) => JSON.stringify(line)).join(" | ")}` : "";
    return refuse(
      "keep_failed",
      `${started.reason}${last}`,
      `No keeper is running. ${started.log ? `Its output is in ${started.log}. ` : ""}Tell the user what it says, and until it is fixed launch ready tickets yourself with \`task\`, or dispatch with ${OWN_SUBAGENTS}.`
    );
  }

  const what = epic ? `each ready ticket of epic ${JSON.stringify(oneLine(epic.title))}` : "each ready ticket of this board";
  const stopped = started.keep?.stopped;
  const runs =
    `It starts a worker for ${what} while there is room, and starts one again for a ticket a dead worker left executing, ` +
    `at most ${limits.maxStarts ?? DEFAULT_MAX_STARTS} times per ticket. It stops by itself when nothing is ready and nothing is in flight` +
    `${limits.for ? `, or after ${limits.for}` : ""}, and it does not wait for an approval: start it again when more tickets are ready.`;
  const next = stopped
    ? `The keeper started and has already stopped (${stopped.reason}): nothing is being kept now. ` +
      (stopped.reason === "drained" ? "Nothing was ready and nothing was in flight. " : "") +
      "Call agent_launch with `keep` again when tickets are ready (queue_wait returns then). Its own lines are in `log`."
    : `${started.keep ? "The keeper runs on its own, with no agent session." : "The keeper process is running, but had not written keep.json yet when this answer was made: if board_status does not show it, read `log`."} ` +
      `${runs} You may end your turn: the run goes on without you. board_status shows the run, and the keeper's own lines are in \`log\`. ${KEEP_RULES}`;
  return {
    kept: true,
    pid: started.pid,
    log: started.log,
    scope: epic ? { epicId: epic.id } : {},
    ...folderFields(where),
    _next: where.folder ? `${movedLine("The keeper", code, where.folder, launchFolder)} ${next}` : next,
  };
}
