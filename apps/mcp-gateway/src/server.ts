/**
 * Shared MCP server wiring.
 *
 * Both entrypoints build their server from here so the tool surface stays
 * single-sourced:
 *   - index.ts  → stdio transport (the published `tdmcli` CLI)
 *   - http.ts   → Streamable HTTP transport (the hosted sidecar)
 *
 * The only per-transport difference is how the Server is connected, so this
 * factory takes a Gateway (which holds the canvas binding) and returns a
 * fully-wired, not-yet-connected Server.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Gateway } from "./gateway.js";
import { TOOLS, decorateTools, handleTool } from "./tools.js";
import { FACADE_RAW_TOOLS, handleFacadeTool, isFacadeTool } from "./facade.js";
import { tracer } from "./trace.js";

export const SERVER_NAME = "tandem";

/**
 * The server-level briefing surfaced to the model at `initialize`
 * (InitializeResult.instructions, TDM-131). A cold client — or any client
 * without CLAUDE.md — is otherwise taught ONLY by the tool descriptions, and the
 * one rule that failed in the field (an orchestrator dispatching subagents BEFORE
 * the work existed, approved, on the board) lived in none of them. This is the
 * standard channel every MCP client sees; keep it compact and load-bearing.
 *
 * It carries the five things a session must not get wrong:
 *   1. connect first, then carry the `session` handle on EVERY later call;
 *   2. the executor loop (queue_next → task_claim → task_progress → task_complete);
 *   3. proposing (TDM-99): on 'auto', the default, a plan is born approved and is
 *      worked at once; only tickets the answer lists under `held` wait. On a
 *      'plan' board everything waits for a human. Never approve your own;
 *   4. orchestrator SEQUENCING — dispatch only board handoffs; pass the CODE,
 *      never the session handle; on 'plan', or for `held` tickets, WAIT for the
 *      human's approval and only then dispatch.
 *   5. rules (TDM-78): the owner describes a rule and the agent proposes it with
 *      `rule_propose`. It never hands the owner a `tdmcli rule` command to type
 *      and never writes the rules file.
 *
 * A test caps the string under 1,600 characters. Why the handle is carried is
 * left to the tool descriptions, which all say it.
 */
export const SERVER_INSTRUCTIONS =
  "Tandem checks agent commits by script before they land. " +
  "START with canvas_connect and the canvas code; it returns a `session` handle: pass it " +
  "back as `session` on EVERY later call. " +
  "EXECUTOR loop: queue_next (the ready queue) → task_claim ONE task (claimed:false: " +
  "another session won it, take another; never work a task you did not claim) → do " +
  "the work, task_progress as you go (it also heartbeats your claim) → task_complete. task_get " +
  "reads a task's full brief. " +
  "PROPOSING (task_propose / epic_propose): on an 'auto' board (the default) a plan is born " +
  "approved: work it now. Only tickets the answer lists under `held` (a rule tripped) wait: " +
  "relay `tellHuman`, then call queue_wait, never end your turn ('timeout': call again). On a " +
  "'plan' board it lands 'proposed' till a HUMAN approves it on the board. Never work unapproved " +
  "work; never approve your own. One exception, off by default: a 'peer' canvas lets a REVIEWER " +
  "agent task_review a DIFFERENT agent's work: 'pass' approves a proposed task, " +
  "'changes_requested' sends finished work back with a reason. Epics and rejection stay " +
  "human-only. " +
  "RULES: when the owner describes a rule, or corrects the same thing twice, call rule_propose " +
  "and relay its `tellHuman`. Never ask the owner to type `tdmcli rule` or write decisions.json. " +
  "ORCHESTRATOR (dispatching subagents): dispatch ONLY tasks queue_next returns with a " +
  "`handoff` block, one subagent per task, and pass the canvas CODE, never your `session` " +
  "handle. You claim nothing; workers claim their own. On 'plan', or for `held` tickets, " +
  "WAIT for the human's approval before dispatching.";

// Keep in sync with package.json `version`. Surfaced via `--version` and the
// MCP server's self-identification over both transports.
export const VERSION = "0.5.10";

// The LOCAL Tandem server — Tandem is a locally run tool (`tdmcli up`
// starts it; the stdio server auto-starts it on first use, see up.ts). Override
// with the API_URL env var to point at a self-hosted instance instead.
export const DEFAULT_API_URL = "http://127.0.0.1:7891";

// Public origin used to build canvas / claim links handed to users. Override
// with the PUBLIC_URL env var when the API is reached through a different
// address than the one humans open in a browser (a self-hosted sidecar behind
// a domain, say). Locally the two are the same.
export const DEFAULT_WEB_URL = "http://127.0.0.1:7891";

// The intent facade (facade.ts), decorated exactly like the CRUD surface.
export const FACADE_TOOLS = decorateTools(FACADE_RAW_TOOLS);

/**
 * Is the full ~80-tool CRUD surface opted in? Default is FACADE ONLY: the
 * facade is the product's agent UX, and the CRUD manifest costs a large slice
 * of the context window before a session does anything.
 *
 * Opt in with TANDEM_FULL_TOOLS=1 (also accepts true/yes), or `tdmcli
 * --full-tools`, which index.ts passes through as an explicit override.
 */
export function fullToolsEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  const v = (process.env.TANDEM_FULL_TOOLS ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * The advertised manifest. When the full surface is opted in it is ADDITIVE:
 * facade first, then every CRUD tool the facade doesn't already own by name
 * (only canvas_connect overlaps, and the facade's version wins because its
 * description teaches the queue-first workflow). Additive rather than
 * either/or because the facade covers the queue but not the raw document/note/
 * roadmap CRUD — a session that opts in usually wants both.
 */
export function manifestFor(fullTools: boolean) {
  if (!fullTools) return FACADE_TOOLS;
  const owned = new Set(FACADE_TOOLS.map((t) => t.name));
  return [...FACADE_TOOLS, ...TOOLS.filter((t) => !owned.has(t.name))];
}

/**
 * When the MCP config pins a canvas code (env TANDEM_CANVAS_CODE, written by
 * `tdmcli init`), say so IN the canvas_connect description: the model reads
 * the manifest, not the process env, so this is the only way it learns which
 * canvas this project belongs to without the human repeating the code. Pure and
 * non-mutating — returns a new array; every other tool passes through.
 */
export function withConfiguredCanvasCode<T extends { name: string; description: string }>(
  tools: T[],
  code?: string
): T[] {
  const pinned = code?.trim();
  if (!pinned) return tools;
  return tools.map((tool) =>
    tool.name === "canvas_connect"
      ? {
          ...tool,
          description:
            `THIS PROJECT'S CANVAS IS \`${pinned}\` — call this with that code, first thing. ` +
            tool.description,
        }
      : tool
  );
}

/**
 * Build an MCP Server bound to `gateway`. One Gateway (and therefore one
 * Server) per session — for stdio that's the whole process; for HTTP it's one
 * per connected client.
 *
 * `options.fullTools` overrides the TANDEM_FULL_TOOLS env check (the stdio
 * entrypoint passes it for the --full-tools CLI flag).
 */
export function createTandemServer(
  gateway: Gateway,
  version: string,
  options?: { fullTools?: boolean }
): Server {
  const server = new Server(
    { name: SERVER_NAME, version },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS }
  );

  const fullTools = fullToolsEnabled(options?.fullTools);
  const tools = withConfiguredCanvasCode(
    manifestFor(fullTools),
    process.env.TANDEM_CANVAS_CODE
  );
  process.stderr.write(
    `[tandem] tool manifest: ${fullTools ? "facade + full CRUD" : "intent facade"} (${tools.length} tools)\n`
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // Normalize legacy dotted tool names (canvas.connect) to the underscore
    // form we now advertise (canvas_connect) — see handleTool for why.
    const name = request.params.name.replace(/\./g, "_");
    const a = (request.params.arguments ?? {}) as Record<string, unknown>;

    // Per-call trace (MCP_TRACE, see trace.ts): duration, the API time inside
    // it, and ok/error. A pass-through when tracing is off. `isError` on the
    // dispatch result is the tool-level failure signal — dispatch catches
    // throws and turns them into an error payload.
    // The whole dispatch — the tool AND the canvas_state_read decoration that
    // reads the session after it — runs in one call-scoped binding (TDM-178),
    // so concurrent callers on a shared Gateway can't be answered with each
    // other's canvas or identity. handleTool/handleFacadeTool wrap too; the
    // inner scope is a pass-through.
    return tracer.call(
      name,
      () => gateway.runInCallScope(() => dispatch(gateway, name, a)),
      (result) => !(result as { isError?: boolean }).isError
    );
  });

  async function dispatch(gateway: Gateway, name: string, a: Record<string, unknown>) {
    try {
      // Routing is by NAME, not by manifest: the CRUD tools stay CALLABLE even
      // when they aren't advertised, so saved prompts, older clients, and agents
      // told to "use canvas_task_list" keep working after the manifest shrank.
      // Gating the manifest is a context-window decision, not an access control.
      const result = isFacadeTool(name)
        ? await handleFacadeTool(gateway, name, a)
        : await handleTool(gateway, name, a);

      // For state.read, decorate with the active canvas so the agent always knows where it is.
      if (name === "canvas_state_read" && gateway.isConnected()) {
        const session = gateway.getSession();
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              activeCanvasId: session.canvasId,
              activeCanvasName: session.canvasName,
              activeCanvasCode: session.canvasCode,
              _note: "All tools in this session operate on this canvas. Never pass a canvas ID.",
              ...(result as object),
            }),
          }],
        };
      }

      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: String(err) }) }],
        isError: true,
      };
    }
  }

  return server;
}
