/**
 * `tdmcli bench tokens` (TDM-90): what Tandem costs an agent, as one number.
 *
 * A fixed harness over frozen fixtures (test/fixtures/token-bench/). Nothing
 * here talks to a network: global fetch is swapped for a small, stateful
 * in-memory API (the FakeApi pattern of test/edge-claim.test.ts) for the length
 * of a run, and every call goes through the same dispatch the MCP server uses
 * (server.ts: the facade when the name is a facade tool, else the CRUD surface),
 * serialized the way the server serializes it.
 *
 * Three measurements:
 *   - fixed: SERVER_INSTRUCTIONS plus the tool list as sent (JSON of
 *     FACADE_TOOLS, which is decorateTools(FACADE_RAW_TOOLS)). Every session
 *     pays it once, before its first call.
 *   - worker, per ticket fixture (small, typical, heavy): canvas_connect as an
 *     executor under a planner, queue_next, task_get, task_claim, 3 x
 *     task_progress, task_complete. Requests plus answers.
 *   - orchestrator: canvas_connect as a planner, epic_propose of 3 tickets, the
 *     human approves, queue_wait (ready), board_status.
 *
 * `total` is what one orchestrator and the three workers pay together:
 * 4 x fixed (four sessions) + the three worker loops + the orchestrator loop.
 *
 * Tokens: no tokenizer is in the dependency tree and the bench may not reach a
 * network, so tokens are ESTIMATED as ceil(chars / 4) and labelled "est".
 * Characters are the exact measure; compare those when it matters.
 *
 * Runs with TANDEM_VCS=0 for the calls (no worktrees, no landing, no git), so
 * task_claim / task_complete answers carry no `workspace`, `_decisions` or
 * landing blocks. The tool list is measured as imported, so a default install's
 * task_claim schema (with `workspace`) is what `fixed` counts.
 */
import { Gateway } from "../gateway.js";
import { handleFacadeTool, isFacadeTool, resetTellHumanLedger } from "../facade.js";
import { handleTool } from "../tools.js";
import { resetLossLedger } from "../tapout.js";
import { FACADE_TOOLS, SERVER_INSTRUCTIONS, VERSION } from "../server.js";

import smallFixture from "../../test/fixtures/token-bench/small.json";
import typicalFixture from "../../test/fixtures/token-bench/typical.json";
import heavyFixture from "../../test/fixtures/token-bench/heavy.json";
import orchestratorFixture from "../../test/fixtures/token-bench/orchestrator.json";

// ── fixtures ────────────────────────────────────────────────────────────────

export type LinkedFixture = { kind: string; title?: string; body: string; status?: string };

export type TicketFixture = {
  name: string;
  ticket: { title: string; body: string; linked: LinkedFixture[] };
  epic: { title: string; body: string; linked: LinkedFixture[] } | null;
  progress: string[];
  result: string;
  links: string[];
};

export type OrchestratorFixture = {
  name: string;
  epic: { title: string; body: string; tasks: Array<{ title: string; body: string }> };
};

export type BenchFixtures = {
  tickets: TicketFixture[];
  orchestrator: OrchestratorFixture;
};

/** The frozen scenarios. A round of the token loop never edits these. */
export const DEFAULT_FIXTURES: BenchFixtures = {
  tickets: [smallFixture, typicalFixture, heavyFixture] as TicketFixture[],
  orchestrator: orchestratorFixture as OrchestratorFixture,
};

// ── measurement ─────────────────────────────────────────────────────────────

export const TOKENIZER = "chars/4 (est)";

/** Estimated tokens: no local tokenizer is available, see the header. */
export function estTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export type CallRow = {
  call: string;
  requestChars: number;
  answerChars: number;
  chars: number;
  tokens: number;
  /** The answer was the server's error payload (dispatch threw). */
  error?: boolean;
};

export type LoopResult = { name: string; calls: CallRow[]; chars: number; tokens: number };

export type BenchResult = {
  bench: "tokens";
  version: string;
  tokenizer: string;
  vcs: "off";
  fixed: {
    instructionsChars: number;
    toolsChars: number;
    tools: number;
    chars: number;
    tokens: number;
  };
  worker: LoopResult[];
  orchestrator: LoopResult;
  total: { chars: number; tokens: number; formula: string };
  /** Requests the fake API could not answer: a harness gap, never expected. */
  unexpected: string[];
};

function sumLoop(name: string, calls: CallRow[]): LoopResult {
  const chars = calls.reduce((n, c) => n + c.chars, 0);
  return { name, calls, chars, tokens: estTokens(chars) };
}

// ── the fake API ────────────────────────────────────────────────────────────

const CODE = "BENCH000";
const CANVAS_ID = uuid(9000);
const AT = "2026-12-06T12:00:00Z";

/** A uuid-shaped id, deterministic, the real length (36). */
function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

type Action = {
  id: string;
  kind: "action";
  type: string;
  state: string;
  payload: Record<string, unknown>;
  proposedBy: string;
  claimedBy?: string;
  claimedAt?: string;
  result?: string;
  ticket?: number;
  ticketId?: string;
  authoredBy?: string;
  createdAt: string;
  updatedAt: string;
};

type Linked = { id: string; kind: string; title?: string; body: string; status?: string };

class BenchApi {
  actions = new Map<string, Action>();
  linked = new Map<string, Linked>();
  agents: Array<{ id: string; name?: string; role?: string; parentAgentId?: string }> = [];
  unexpected: string[] = [];
  private nextId = 1;
  private nextTicket = 1;
  private nextAgent = 1;

  id(): string {
    return uuid(this.nextId++);
  }

  addLinked(items: LinkedFixture[]): string[] {
    return items.map((l) => {
      const id = this.id();
      this.linked.set(id, { id, kind: l.kind, ...(l.title ? { title: l.title } : {}), body: l.body, ...(l.status ? { status: l.status } : {}) });
      return id;
    });
  }

  addAction(type: string, state: string, payload: Record<string, unknown>, by = "planner"): Action {
    const id = this.id();
    const ticket = type === "task" ? this.nextTicket++ : undefined;
    const a: Action = {
      id,
      kind: "action",
      type,
      state,
      payload,
      proposedBy: by,
      ...(ticket ? { ticket, ticketId: `TDM-${ticket}` } : {}),
      authoredBy: `agent:${by}`,
      createdAt: AT,
      updatedAt: AT,
    };
    this.actions.set(id, a);
    return a;
  }

  addAgent(body: Record<string, unknown>): string {
    const id = uuid(5000 + this.nextAgent++);
    this.agents.push({ id, ...(body as object) });
    return id;
  }

  private find(ref: string): Action | undefined {
    const direct = this.actions.get(ref);
    if (direct) return direct;
    const n = Number(ref.replace(/^(tdm-|#)/i, ""));
    return [...this.actions.values()].find((a) => a.ticket === n);
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  private rollup(epic: Action): Record<string, unknown> {
    const mine = [...this.actions.values()].filter((t) => t.type === "task" && t.payload.epicId === epic.id);
    const byState: Record<string, number> = {};
    for (const t of mine) byState[t.state] = (byState[t.state] ?? 0) + 1;
    const terminal = mine.filter((t) => ["done", "failed", "rejected"].includes(t.state));
    const drained = mine.length > 0 && terminal.length === mine.length;
    return {
      id: epic.id,
      title: epic.payload.title,
      state: epic.state,
      tasks: { total: mine.length, byState },
      firstActivity: AT,
      lastActivity: AT,
      done: terminal.map((t) => ({ id: t.id, ticketId: t.ticketId, title: t.payload.title, state: t.state, ...(t.result ? { result: t.result } : {}) })),
      drained,
      summaryNeeded: drained && !epic.payload.summary,
    };
  }

  private hydrate(ids: unknown): Linked[] {
    return (Array.isArray(ids) ? ids : []).map((id) => this.linked.get(String(id))).filter((l): l is Linked => !!l);
  }

  private readOne(a: Action): Response {
    const resp: Record<string, unknown> = { action: a };
    if (a.type === "task") {
      const own = Array.isArray(a.payload.linkedIds) ? (a.payload.linkedIds as string[]) : [];
      resp.linked = this.hydrate(own);
      const epic = typeof a.payload.epicId === "string" ? this.actions.get(a.payload.epicId) : undefined;
      if (epic && epic.type === "epic") {
        const epicLinked = (Array.isArray(epic.payload.linkedIds) ? (epic.payload.linkedIds as string[]) : []).filter((id) => !own.includes(id));
        resp.epic = {
          id: epic.id,
          title: epic.payload.title,
          state: epic.state,
          body: typeof epic.payload.body === "string" ? epic.payload.body : "",
          hasLinkedContext: Array.isArray(epic.payload.linkedIds) && epic.payload.linkedIds.length > 0,
          linked: this.hydrate(epicLinked),
        };
      }
    }
    return this.json(resp);
  }

  private list(url: URL): Action[] {
    const type = url.searchParams.get("type");
    const state = url.searchParams.get("state");
    const assignee = url.searchParams.get("assignee");
    return [...this.actions.values()].filter(
      (a) =>
        (!type || a.type === type) &&
        (!state || a.state === state) &&
        (!assignee || (a.payload.assignee ?? "agent") === assignee)
    );
  }

  handle(url: URL, method: string, body: any): Response {
    const path = url.pathname;
    if (path === "/api/mcp/auth" && method === "POST") {
      return this.json({ token: "jwt.bench.token", canvasId: CANVAS_ID, canvasName: "Bench", canvasCode: CODE });
    }
    if (path === "/api/canvas/agents" && method === "POST") {
      const agentId = this.addAgent(body ?? {});
      return this.json({ agentId, ...(body?.parentAgentId ? { parentAgentId: body.parentAgentId } : {}) }, 201);
    }
    if (path === "/api/canvas/state" && method === "GET") {
      return this.json({
        canvas: { id: CANVAS_ID, name: "Bench", code: CODE, approvalPolicy: "epic" },
        agents: this.agents,
      });
    }
    if (path === "/api/canvas/epics" && method === "GET") {
      return this.json({ epics: this.list(new URL("http://x/?type=epic")).map((e) => this.rollup(e)) });
    }
    if (path === "/api/canvas/queue/wait" && method === "GET") {
      const epicId = url.searchParams.get("epicId");
      const ready = this.list(new URL("http://x/?type=task&state=approved&assignee=agent")).filter(
        (a) => !epicId || a.payload.epicId === epicId
      );
      return this.json({
        type: "queue",
        status: ready.length ? "ready" : "timeout",
        actions: ready,
        count: ready.length,
        waitedMs: 0,
        timeoutSeconds: Number(url.searchParams.get("timeout") ?? 30),
      });
    }
    if (path === "/api/canvas/actions" && method === "GET") {
      return this.json({ actions: this.list(url) });
    }
    if (path === "/api/canvas/actions" && method === "POST") {
      const a = this.addAction(String(body?.type ?? "task"), "proposed", body?.payload ?? {});
      return this.json(a, 201);
    }
    if (path === "/api/canvas/actions/batch" && method === "POST") {
      const made = ((body?.actions ?? []) as any[]).map((x) => this.addAction(String(x.type ?? "task"), "proposed", x.payload ?? {}));
      return this.json({ actions: made }, 201);
    }
    const one = path.match(/^\/api\/canvas\/actions\/([^/]+)$/);
    if (one) {
      const a = this.find(decodeURIComponent(one[1]));
      if (!a) return this.json({ error: "task_not_found" }, 404);
      if (method === "GET") return this.readOne(a);
      if (method === "PATCH") {
        const to = String(body?.state ?? "");
        const agentName = String(body?.agentName ?? "");
        if (to === "executing") {
          if (a.state === "executing" && a.claimedBy && a.claimedBy !== agentName) {
            return this.json({ error: "already_claimed", claimedBy: a.claimedBy }, 409);
          }
          if (a.state !== "approved" && a.state !== "executing") return this.json({ error: "illegal transition" }, 400);
          a.state = "executing";
          a.claimedBy = agentName;
          a.claimedAt = AT;
          return this.json({ action: a });
        }
        if (to) a.state = to;
        if (typeof body?.result === "string") a.result = body.result;
        if (Array.isArray(body?.links)) a.payload = { ...a.payload, links: body.links };
        return this.json({ action: a });
      }
    }
    const status = path.match(/^\/api\/canvas\/[^/]+\/tasks\/([^/]+)\/status$/);
    if (status && method === "POST") {
      const a = this.find(decodeURIComponent(status[1]));
      if (!a) return this.json({ error: "task_not_found" }, 404);
      return this.json({ ok: true });
    }
    // The server-built briefing does not exist here: answered as an older API would.
    if (path === "/api/canvas/context") return this.json({ error: "not found" }, 404);
    this.unexpected.push(`${method} ${path}${url.search}`);
    return this.json({ error: "not found" }, 404);
  }

  /** Install as global fetch for the duration of `run`. */
  async run<T>(run: () => Promise<T>): Promise<T> {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return this.handle(url, method, body);
    }) as typeof globalThis.fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = real;
    }
  }
}

// ── the client side ─────────────────────────────────────────────────────────

/**
 * One MCP session: carries the `session` handle as a model would, and measures
 * each call as request (the tool_use the model emits) plus answer (the text the
 * server returns, serialized as server.ts serializes it).
 */
class BenchSession {
  gw = new Gateway({ apiUrl: "http://bench.invalid", shortHandles: true, log: () => {} });
  session?: string;
  rows: CallRow[] = [];

  async call(name: string, args: Record<string, unknown>, label = name): Promise<any> {
    const sent = { ...args, ...(this.session ? { session: this.session } : {}) };
    const request = JSON.stringify({ name, arguments: sent });
    let text: string;
    let result: any;
    let error = false;
    try {
      result = isFacadeTool(name) ? await handleFacadeTool(this.gw, name, sent) : await handleTool(this.gw, name, sent);
      text = JSON.stringify(result);
    } catch (err) {
      error = true;
      text = JSON.stringify({ error: String(err) });
    }
    // A later handle (task_claim's carries the claim's fencing token) replaces the earlier one.
    if (result && typeof result === "object" && typeof result.session === "string") this.session = result.session;
    const chars = request.length + text.length;
    this.rows.push({
      call: label,
      requestChars: request.length,
      answerChars: text.length,
      chars,
      tokens: estTokens(chars),
      ...(error ? { error: true } : {}),
    });
    return result;
  }
}

async function workerLoop(api: BenchApi, fx: TicketFixture, plannerAgentId: string): Promise<LoopResult> {
  const epic = fx.epic
    ? api.addAction("epic", "approved", {
        title: fx.epic.title,
        body: fx.epic.body,
        ...(fx.epic.linked.length ? { linkedIds: api.addLinked(fx.epic.linked) } : {}),
      })
    : undefined;
  const linkedIds = api.addLinked(fx.ticket.linked);
  const task = api.addAction("task", "approved", {
    title: fx.ticket.title,
    body: fx.ticket.body,
    assignee: "agent",
    ...(linkedIds.length ? { linkedIds } : {}),
    ...(epic ? { epicId: epic.id } : {}),
  });

  const s = new BenchSession();
  await s.call("canvas_connect", { code: CODE, role: "executor", name: `worker-${fx.name}`, parentAgentId: plannerAgentId });
  await s.call("queue_next", {});
  await s.call("task_get", { id: task.ticketId });
  await s.call("task_claim", { id: task.ticketId });
  for (const [i, note] of fx.progress.slice(0, 3).entries()) {
    await s.call("task_progress", { id: task.ticketId, note }, `task_progress #${i + 1}`);
  }
  await s.call("task_complete", { id: task.ticketId, result: fx.result, links: fx.links });
  return sumLoop(fx.name, s.rows);
}

async function orchestratorLoop(api: BenchApi, fx: OrchestratorFixture): Promise<LoopResult> {
  const s = new BenchSession();
  await s.call("canvas_connect", { code: CODE, role: "planner", name: "orchestrator" });
  const proposed = await s.call("epic_propose", {
    title: fx.epic.title,
    body: fx.epic.body,
    tasks: fx.epic.tasks.map((t) => ({ title: t.title, body: t.body })),
  });
  // The human approves the batch on the board: the epic and every ticket under it.
  const epicId = typeof proposed?.epicId === "string" ? proposed.epicId : "";
  for (const a of api.actions.values()) {
    if (a.id === epicId || a.payload.epicId === epicId) a.state = "approved";
  }
  await s.call("queue_wait", { ...(epicId ? { epicId } : {}) });
  await s.call("board_status", {});
  return sumLoop(fx.name, s.rows);
}

/** Run the whole matrix once. Same fixtures in, same numbers out. */
export async function runTokenBench(fixtures: BenchFixtures = DEFAULT_FIXTURES): Promise<BenchResult> {
  const instructionsChars = SERVER_INSTRUCTIONS.length;
  const toolsChars = JSON.stringify(FACADE_TOOLS).length;
  const fixedChars = instructionsChars + toolsChars;

  // Process-global ledgers would otherwise make a second run in one process
  // answer differently from the first (a tellHuman already said, a loss remembered).
  resetTellHumanLedger();
  resetLossLedger();

  const saved = { vcs: process.env.TANDEM_VCS, full: process.env.TANDEM_FULL_TOOLS, code: process.env.TANDEM_CANVAS_CODE };
  process.env.TANDEM_VCS = "0";
  delete process.env.TANDEM_FULL_TOOLS;
  delete process.env.TANDEM_CANVAS_CODE;
  try {
    const worker: LoopResult[] = [];
    const unexpected: string[] = [];
    for (const fx of fixtures.tickets) {
      // One board per ticket, so a heavy ticket's neighbours never leak into the small one's answers.
      const api = new BenchApi();
      const planner = api.addAgent({ name: "planner", role: "planner" });
      worker.push(await api.run(() => workerLoop(api, fx, planner)));
      unexpected.push(...api.unexpected);
    }
    const api = new BenchApi();
    const orchestrator = await api.run(() => orchestratorLoop(api, fixtures.orchestrator));
    unexpected.push(...api.unexpected);

    const totalChars = 4 * fixedChars + worker.reduce((n, w) => n + w.chars, 0) + orchestrator.chars;
    return {
      bench: "tokens",
      version: VERSION,
      tokenizer: TOKENIZER,
      vcs: "off",
      fixed: {
        instructionsChars,
        toolsChars,
        tools: FACADE_TOOLS.length,
        chars: fixedChars,
        tokens: estTokens(fixedChars),
      },
      worker,
      orchestrator,
      total: {
        chars: totalChars,
        tokens: estTokens(totalChars),
        formula: `${1 + worker.length} x fixed + ${worker.map((w) => w.name).join(" + ")} + ${orchestrator.name}`,
      },
      unexpected: [...new Set(unexpected)],
    };
  } finally {
    for (const [k, v] of [["TANDEM_VCS", saved.vcs], ["TANDEM_FULL_TOOLS", saved.full], ["TANDEM_CANVAS_CODE", saved.code]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ── output ──────────────────────────────────────────────────────────────────

function pad(s: string | number, n: number, right = false): string {
  const t = String(s);
  return right ? t.padStart(n) : t.padEnd(n);
}

/** The table: one row per call, a subtotal per loop, then the totals. */
export function formatTable(r: BenchResult): string {
  const W = [14, 22, 9, 9, 9, 10];
  const row = (cells: Array<string | number>) =>
    cells.map((c, i) => pad(c, W[i], i >= 2)).join("  ").trimEnd();
  const lines: string[] = [];
  lines.push(`tdmcli ${r.version} token bench (tokens: ${r.tokenizer}, TANDEM_VCS=0 for the calls)`);
  lines.push("");
  lines.push(row(["loop", "call", "request", "answer", "chars", "tokens est"]));
  lines.push(row(["fixed", "instructions", "", "", r.fixed.instructionsChars, estTokens(r.fixed.instructionsChars)]));
  lines.push(row(["fixed", `tool list (${r.fixed.tools})`, "", "", r.fixed.toolsChars, estTokens(r.fixed.toolsChars)]));
  for (const loop of [...r.worker.map((w) => ({ ...w, label: `worker:${w.name}` })), { ...r.orchestrator, label: r.orchestrator.name }]) {
    for (const c of loop.calls) {
      lines.push(row([loop.label, c.call + (c.error ? " (error)" : ""), c.requestChars, c.answerChars, c.chars, c.tokens]));
    }
  }
  lines.push("");
  lines.push(row(["totals", "", "", "", "chars", "tokens est"]));
  lines.push(row(["fixed", "per session", "", "", r.fixed.chars, r.fixed.tokens]));
  for (const w of r.worker) lines.push(row(["per ticket", w.name, "", "", w.chars, w.tokens]));
  lines.push(row(["orchestrator", "", "", "", r.orchestrator.chars, r.orchestrator.tokens]));
  lines.push(row(["total", "", "", "", r.total.chars, r.total.tokens]));
  lines.push(`total = ${r.total.formula}`);
  if (r.unexpected.length) lines.push(`warning: the fake API could not answer: ${r.unexpected.join(", ")}`);
  return lines.join("\n") + "\n";
}

export function benchHelp(): string {
  return (
    "Usage: tdmcli bench tokens [--json]\n" +
    "\n" +
    "What Tandem costs an agent, measured over frozen fixtures with no network:\n" +
    "the fixed cost (instructions + tool list), a worker's loop per ticket\n" +
    "(small, typical, heavy) and an orchestrator's loop, in characters and in\n" +
    "tokens estimated as chars/4.\n" +
    "\n" +
    "  --json   Print the result as one line of JSON instead of the table.\n"
  );
}

/** `tdmcli bench ...`: returns the exit code. */
export async function runBenchCli(args: string[], out: (s: string) => void = (s) => process.stdout.write(s)): Promise<number> {
  const [what, ...rest] = args;
  if (!what || what === "--help" || what === "-h" || rest.includes("--help") || rest.includes("-h")) {
    out(benchHelp());
    return what ? 0 : 2;
  }
  if (what !== "tokens") {
    out(`tdmcli bench: unknown bench "${what}"\n\n${benchHelp()}`);
    return 2;
  }
  const result = await runTokenBench();
  out(rest.includes("--json") ? JSON.stringify(result) + "\n" : formatTable(result));
  return result.unexpected.length || [...result.worker, result.orchestrator].some((l) => l.calls.some((c) => c.error)) ? 1 : 0;
}
