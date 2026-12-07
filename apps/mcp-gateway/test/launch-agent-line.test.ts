/**
 * The `Agent:` line on a ticket (launch/agent-line.ts), and what reads it:
 * agent_launch's harness choice (launch/tool.ts `harnessForTicket`), the
 * warnings on a proposal and the `agent` on a queue row (facade.ts).
 *
 * No network: fetch is a fake API that serves a board of tickets. No agent is
 * started: the temp TANDEM_DATA_DIR's `harnesses.json` defines `claude` and
 * `codex` as TDM-11's test/fixtures/launch-fake-harness.mjs, each printing its
 * own name. An owner's entry replaces the built-in of the same name, so the
 * default (`claude`) and a ticket's `Agent: codex` are both seen here without
 * either real CLI. `dirsTdm14` checks that before any test launches. Every test
 * ends the processes it started, also when an assertion fails.
 */
import "./vcs-default.js"; // TANDEM_VCS unset, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { agentLineWarnings, agentOf, parseAgentLine } from "../src/launch/agent-line.js";
import { harnessesPath, readHarnesses } from "../src/launch/harness.js";
import { MAX_LAUNCH_DEPTH, readLaunches } from "../src/launch/spawn.js";
import { AGENT_LAUNCH_TOOL, harnessForTicket, type LaunchTicket } from "../src/launch/tool.js";
import { FACADE_TOOLS } from "../src/server.js";
import { handleTool } from "../src/tools.js";

// ── The parser ───────────────────────────────────────────────────────────────

/** The harness and model of a body's line, or its kind when it names none. */
const readTdm14 = (body: string) => {
  const line = parseAgentLine(body);
  if (!line) return undefined;
  return line.kind === "agent" ? [line.harness, ...(line.model ? [line.model] : [])].join(" ") : line.kind;
};

test("the line is a harness, or a harness and a model", () => {
  assert.deepEqual(parseAgentLine("Agent: codex"), { kind: "agent", harness: "codex", line: "Agent: codex", lineNo: 1, later: 0 });
  assert.deepEqual(parseAgentLine("Surface: a.ts\n\nAgent: claude sonnet\n\nDone when: it works."), {
    kind: "agent",
    harness: "claude",
    model: "sonnet",
    line: "Agent: claude sonnet",
    lineNo: 3,
    later: 0,
  });
  // A harness name's whole alphabet, and a model's.
  assert.equal(readTdm14("Agent: my_harness-2.x claude-opus-4-8[1m]"), "my_harness-2.x claude-opus-4-8[1m]");
  assert.equal(readTdm14("Agent: opencode anthropic/claude-sonnet-4.5:beta@latest"), "opencode anthropic/claude-sonnet-4.5:beta@latest");
});

test("case and whitespace: the word in any case, the harness lower-cased, the model as written", () => {
  assert.equal(readTdm14("agent: codex"), "codex");
  assert.equal(readTdm14("AGENT: CODEX GPT-5"), "codex GPT-5");
  assert.equal(readTdm14("Agent:codex"), "codex");
  assert.equal(readTdm14("Agent :  codex    sonnet   "), "codex sonnet");
  assert.equal(readTdm14("   \tAgent: codex"), "codex");
  assert.equal(readTdm14("Surface: a.ts\r\nAgent: codex sonnet\r\nDone when: x"), "codex sonnet");
});

test("in bold, in a list, in a quote, in emphasis and in backticks, like the other ticket lines", () => {
  for (const line of [
    "- Agent: codex sonnet",
    "* Agent: codex sonnet",
    "  - **Agent:** codex sonnet",
    "**Agent**: codex sonnet",
    "**Agent: codex sonnet**",
    "> Agent: codex sonnet",
    "_Agent: codex sonnet_",
    "__Agent:__ codex sonnet",
    "Agent: `codex` `sonnet`",
    "Agent: `codex sonnet`",
    "Agent: _codex_ *sonnet*",
  ]) {
    assert.equal(readTdm14(line), "codex sonnet", line);
  }
  // An underscore inside a name is the name's.
  assert.equal(readTdm14("- **Agent:** my_harness gpt_5"), "my_harness gpt_5");
});

test("what is not the line: prose about it, another word, no colon, nothing after the colon", () => {
  for (const body of [
    "`Agent: codex` or `Agent: claude sonnet` in a ticket body: harness, then an optional model.",
    "- `Agent: codex` picks the harness.",
    "The agent: codex",
    "Agents: codex",
    "Sub-agent: codex",
    "Agent codex",
    "Agent line: codex",
    "Agent:",
    "**Agent:**",
    "Agent: ` `",
    "| Agent: codex |",
    "Surface: src/agent.ts\n\nDone when: the agent connects.",
    "",
  ]) {
    assert.equal(parseAgentLine(body), undefined, body);
  }
  for (const body of [undefined, null, 7, { body: "Agent: codex" }]) assert.equal(parseAgentLine(body), undefined);
});

test("a line inside a fenced block does not count", () => {
  assert.equal(parseAgentLine("Document the line:\n\n```\nAgent: codex\n```\n\nDone when: the docs show it."), undefined);
  assert.equal(parseAgentLine("~~~text\nAgent: codex\n~~~"), undefined);
  assert.equal(parseAgentLine("  ```md\n  Agent: codex\n  ```"), undefined);
  // Outside the block it counts, before it or after it.
  const after = parseAgentLine("```\nAgent: codex\n```\nAgent: claude opus");
  assert.deepEqual([after?.kind, after?.line, after?.lineNo, after?.later], ["agent", "Agent: claude opus", 4, 0]);
  assert.equal(readTdm14("Agent: claude\n```\nAgent: codex\n```"), "claude");
  // A fence that never closes hides the rest of the body.
  assert.equal(parseAgentLine("```\nexample\nAgent: codex"), undefined);
});

test("two lines: the first is the ticket's line, valid or not, and the others are counted", () => {
  const two = parseAgentLine("Agent: codex\nSurface: a.ts\nAgent: claude sonnet\nagent: claude");
  assert.deepEqual(two, { kind: "agent", harness: "codex", line: "Agent: codex", lineNo: 1, later: 2 });
  // An invalid first line is not skipped for a valid second one.
  const bad = parseAgentLine("Agent: codex should do this one\nAgent: codex");
  assert.equal(bad?.kind, "invalid");
  assert.equal(bad?.later, 1);
  // A heading with nothing after the colon is not a line, so it is not the first one.
  assert.deepEqual(parseAgentLine("Agent:\nAgent: codex"), { kind: "agent", harness: "codex", line: "Agent: codex", lineNo: 2, later: 0 });
});

test("an invalid line is said to be invalid, never read as something else", () => {
  const invalid = (body: string) => {
    const line = parseAgentLine(body);
    assert.equal(line?.kind, "invalid", body);
    return line?.kind === "invalid" ? line.problem : "";
  };
  // More than a harness and a model.
  assert.match(invalid("Agent: codex sonnet fast"), /it has 3 words/);
  assert.match(invalid("Agent: codex with the fast model please"), /it has 6 words/);
  assert.match(invalid("Agent: claude --model sonnet"), /it has 3 words/);
  // Not a harness name: a path, a flag, a shell expression, punctuation.
  assert.match(invalid("Agent: /bin/sh"), /"\/bin\/sh" is not a harness name/);
  assert.match(invalid("Agent: ./run-agent.sh"), /is not a harness name/);
  assert.match(invalid("Agent: --dangerously-skip-permissions"), /is not a harness name/);
  assert.match(invalid("Agent: $(id)"), /is not a harness name/);
  assert.match(invalid("Agent: codex;id"), /is not a harness name/);
  assert.match(invalid("Agent: codex, sonnet"), /"codex," is not a harness name/);
  assert.match(invalid("Agent: codex/sonnet"), /is not a harness name/);
  assert.match(invalid('Agent: "codex"'), /is not a harness name/);
  // The line is quoted as written, and a long one is cut.
  assert.equal(parseAgentLine("  - Agent: codex sonnet fast  ")?.line, "- Agent: codex sonnet fast");
  assert.equal(parseAgentLine(`Agent: ${"x ".repeat(200)}`)?.line.length, 120);

  // Nothing is trimmed to make a name fit: this names the harness "codex.", which nobody has.
  assert.equal(readTdm14("Agent: codex."), "codex.");
  // The model is kept as written. Whether it is a model name is checked where it is used.
  assert.equal(readTdm14("Agent: codex --dangerously-bypass-approvals-and-sandbox"), "codex --dangerously-bypass-approvals-and-sandbox");
});

test("`Agent: human` is recognised and is not a harness", () => {
  assert.deepEqual(parseAgentLine("Agent: human"), { kind: "human", line: "Agent: human", lineNo: 1, later: 0 });
  assert.equal(readTdm14("- **Agent:** Human"), "human");
  assert.equal(readTdm14("Agent: human, to review the cut by eye"), "invalid", "`human,` is not the word");
  assert.equal(readTdm14("Agent: human reviews the cut by eye"), "human");
  assert.equal(readTdm14("Agent: humans"), "humans", "another word is a harness name like any other");
});

test("agentOf: what a queue row shows, only for a line that could be launched as written", () => {
  assert.deepEqual(agentOf("Agent: codex"), { harness: "codex" });
  assert.deepEqual(agentOf("- **Agent:** Claude sonnet"), { harness: "claude", model: "sonnet" });
  assert.deepEqual(agentOf("Agent: cursor"), { harness: "cursor" }, "whether the harness exists is agent_launch's to say");
  for (const body of ["Surface: a.ts", "Agent: human", "Agent: codex sonnet fast", "Agent: /bin/sh", "Agent: codex --flag", "```\nAgent: codex\n```", undefined]) {
    assert.equal(agentOf(body), undefined, String(body));
  }
});

test("agentLineWarnings: one line per problem, naming the ticket, and none for a line that is fine", () => {
  const harnesses = ["codex", "claude", "opencode"];
  assert.deepEqual(
    agentLineWarnings(
      [
        { ticketId: "TDM-1", title: "No line", body: "Surface: a.ts" },
        { ticketId: "TDM-2", title: "Fine", body: "Agent: codex" },
        { ticketId: "TDM-3", title: "Fine with a model", body: "Agent: opencode anthropic/claude-sonnet-4.5" },
        { title: "No body" },
      ],
      harnesses
    ),
    []
  );
  const warnings = agentLineWarnings(
    [
      { ticketId: "TDM-4", title: "Unknown", body: "Agent: cursor" },
      { title: "Invalid", body: "Agent: codex with the fast model" },
      { ticketId: "TDM-6", title: "Human", body: "Agent: human" },
      { ticketId: "TDM-7", title: "Bad model", body: "Agent: codex --yolo" },
      { ticketId: "TDM-8", title: "Two", body: "Agent: codex\nAgent: claude" },
      { ticketId: "TDM-9", title: "Two, first unknown", body: "Agent: gemini\nAgent: claude" },
    ],
    harnesses
  );
  assert.deepEqual(warnings, [
    'TDM-4 says "Agent: cursor", and no harness here is named "cursor". The harnesses: claude, codex, opencode. agent_launch refuses the ticket unless the call names one.',
    '"Invalid" has an Agent: line that is not a harness name and an optional model: "Agent: codex with the fast model" (it has 5 words, and the line takes a harness name and at most a model). agent_launch refuses the ticket unless the call names a harness.',
    'TDM-6 says "Agent: human". "human" is not a harness, and agent_launch refuses the ticket. A human\'s ticket is marked with assignee "human", not with this line.',
    'TDM-7 says "Agent: codex --yolo", and "--yolo" is not a model name. agent_launch refuses the ticket unless the call names a model.',
    'TDM-8 has 2 Agent: lines. Only the first is read: "Agent: codex".',
    'TDM-9 says "Agent: gemini", and no harness here is named "gemini". The harnesses: claude, codex, opencode. agent_launch refuses the ticket unless the call names one.',
    'TDM-9 has 2 Agent: lines. Only the first is read: "Agent: gemini".',
  ]);
});

// ── The choice (pure) ────────────────────────────────────────────────────────

const uuidTdm14 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-eeeeeeeeeeee`;

type TicketTdm14 = LaunchTicket & { kind: string; type: string };

const EPIC_TDM14 = { id: uuidTdm14(900), kind: "action", type: "epic", state: "approved", proposedBy: "agent:planner", createdAt: "2026-12-02T00:00:00Z", payload: { title: "Cut the reel" } };

const ticketTdm14 = (n: number, line: string | undefined, over: { state?: string; epicId?: string } = {}): TicketTdm14 => ({
  id: uuidTdm14(n),
  kind: "action",
  type: "task",
  state: over.state ?? "approved",
  ticketId: `TDM-${n}`,
  proposedBy: "agent:planner",
  createdAt: "2026-12-02T00:00:00Z",
  payload: {
    title: `Ticket number ${n}`,
    assignee: "agent",
    ...(over.epicId ? { epicId: over.epicId } : {}),
    body: [`Surface: file-${n}.ts`, ...(line === undefined ? [] : [line]), "", "Done when: it works."].join("\n"),
  },
});

/** What `harnessForTicket` picked, without the parsed line it carries along. */
const pickedTdm14 = (args: Record<string, unknown>, line: string | undefined) => {
  const choice = harnessForTicket(args, ticketTdm14(1, line));
  if ("launched" in choice) return choice.refusal;
  const { line: _parsed, ...picked } = choice;
  return picked;
};

test("precedence: the call's `harness`, then the ticket's line, then claude; an argument replaces only its own half", () => {
  // No line: exactly what the call names, else claude. No `chosenBy`.
  assert.deepEqual(pickedTdm14({}, undefined), { harness: "claude" });
  assert.deepEqual(pickedTdm14({ model: "opus" }, undefined), { harness: "claude", model: "opus" });
  assert.deepEqual(pickedTdm14({ harness: "codex" }, undefined), { harness: "codex" });
  assert.deepEqual(pickedTdm14({ harness: "Codex", model: "gpt-5" }, undefined), { harness: "codex", model: "gpt-5" });

  // The line, when the call names no harness.
  assert.deepEqual(pickedTdm14({}, "Agent: codex"), { harness: "codex", chosenBy: "ticket" });
  assert.deepEqual(pickedTdm14({}, "Agent: claude sonnet"), { harness: "claude", model: "sonnet", chosenBy: "ticket" });
  assert.deepEqual(pickedTdm14({ harness: " ", model: "" }, "Agent: claude sonnet"), { harness: "claude", model: "sonnet", chosenBy: "ticket" });

  // `model` alone keeps the line's harness and replaces its model.
  assert.deepEqual(pickedTdm14({ model: "opus" }, "Agent: claude sonnet"), { harness: "claude", model: "opus", chosenBy: "ticket+argument" });
  assert.deepEqual(pickedTdm14({ model: "gpt-5" }, "Agent: codex"), { harness: "codex", model: "gpt-5", chosenBy: "ticket+argument" });

  // `harness` wins over the line, and the line's model does not travel to another harness.
  assert.deepEqual(pickedTdm14({ harness: "codex" }, "Agent: claude sonnet"), { harness: "codex", chosenBy: "argument" });
  assert.deepEqual(pickedTdm14({ harness: "codex", model: "gpt-5" }, "Agent: claude sonnet"), { harness: "codex", model: "gpt-5", chosenBy: "argument" });
  // Also when it names the line's own harness: with `harness` the line is not used at all.
  assert.deepEqual(pickedTdm14({ harness: "claude" }, "Agent: claude sonnet"), { harness: "claude", chosenBy: "argument" });

  // A line that cannot be used refuses only when it would be used.
  assert.equal(pickedTdm14({}, "Agent: codex sonnet fast"), "bad_agent_line");
  assert.equal(pickedTdm14({ model: "opus" }, "Agent: codex sonnet fast"), "bad_agent_line");
  assert.deepEqual(pickedTdm14({ harness: "codex" }, "Agent: codex sonnet fast"), { harness: "codex", chosenBy: "argument" });
  assert.equal(pickedTdm14({}, "Agent: codex --yolo"), "bad_model");
  assert.deepEqual(pickedTdm14({ model: "gpt-5" }, "Agent: codex --yolo"), { harness: "codex", model: "gpt-5", chosenBy: "ticket+argument" });
  assert.deepEqual(pickedTdm14({ harness: "claude" }, "Agent: codex --yolo"), { harness: "claude", chosenBy: "argument" });

  // `human` refuses whatever the call names.
  for (const args of [{}, { harness: "codex" }, { model: "opus" }, { harness: "codex", model: "gpt-5" }]) {
    assert.equal(pickedTdm14(args, "Agent: human"), "human_ticket", JSON.stringify(args));
  }
  // A line in a fenced block is no line.
  assert.deepEqual(pickedTdm14({}, "```\nAgent: codex\n```"), { harness: "claude" });
});

// ── The tool, the queue and the proposal, through the facade ─────────────────

const FAKE_TDM14 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const CODE_TDM14 = "LNCH14AB";
const TOKEN_TDM14 = "jwt-TDM14-token";
const PLANNER_TDM14 = "0e0e0e0e-1111-4222-8333-444444444444";

const BAD_MODEL_TDM14 = "--dangerously-bypass-approvals-and-sandbox";

/** The board the fake API serves. Each ticket is launched at most once, so no test waits for a process to end. */
const BOARD_TDM14: TicketTdm14[] = [
  ticketTdm14(1, undefined),
  ticketTdm14(2, "Agent: codex"),
  ticketTdm14(3, "Agent: claude sonnet"),
  ticketTdm14(4, "Agent: codex gpt-5"),
  ticketTdm14(5, "Agent: codex gpt-5"),
  ticketTdm14(6, "Agent: codex gpt-5"),
  ticketTdm14(7, "Agent: cursor"),
  ticketTdm14(8, `Agent: codex ${BAD_MODEL_TDM14}`),
  ticketTdm14(9, "Agent: codex and use the fast model"),
  ticketTdm14(10, "Agent: /bin/sh"),
  ticketTdm14(11, "Agent: human"),
  ticketTdm14(12, "Agent: human", { state: "proposed" }),
  ticketTdm14(13, "Agent: cursor", { state: "proposed" }),
  ticketTdm14(14, "Agent: codex sonnet", { epicId: EPIC_TDM14.id }),
  ticketTdm14(15, "```\nAgent: codex\n```"),
  ticketTdm14(16, undefined),
  ticketTdm14(17, "- **Agent:** Codex"),
];

type CallTdm14 = { method: string; path: string; body?: any };

const jsonTdm14 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * A fake API: the auth handshake, one registered planner and the board above.
 * It refuses every write, so a launch that wrote to the board would throw,
 * unless `writes` is set: then it also takes the proposals of task_propose and
 * epic_propose and answers them as `proposed`.
 */
async function withApiTdm14<T>(run: (calls: CallTdm14[]) => Promise<T>, opts: { writes?: boolean } = {}): Promise<T> {
  const real = globalThis.fetch;
  const calls: CallTdm14[] = [];
  let made = 100;
  const proposed = (payload: Record<string, unknown>, type: string) => {
    made += 1;
    return { id: uuidTdm14(made), kind: "action", type, state: "proposed", ...(type === "task" ? { ticketId: `TDM-${made}` } : {}), payload };
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, ...(body ? { body } : {}) });
    if (url.pathname === "/api/mcp/auth") return jsonTdm14({ token: TOKEN_TDM14, canvasId: "canvas-tdm14", canvasName: "Agent line board", canvasCode: CODE_TDM14 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm14({ agentId: PLANNER_TDM14, name: "main-orchestrator" }, 201);
    if (method === "POST" && opts.writes) {
      if (url.pathname === "/api/canvas/actions/batch") return jsonTdm14({ actions: (body.actions as any[]).map((a) => proposed(a.payload, "task")) }, 201);
      if (url.pathname === "/api/canvas/actions") return jsonTdm14(proposed(body.payload, body.type), 201);
    }
    if (method !== "GET") throw new Error(`unexpected write: ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") {
      return jsonTdm14({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: { [PLANNER_TDM14]: { id: PLANNER_TDM14, kind: "agent", name: "main-orchestrator", role: "planner" } } } });
    }
    const ready = BOARD_TDM14.filter((t) => t.state === "approved");
    if (url.pathname === "/api/canvas/queue/wait") return jsonTdm14({ status: "ready", actions: ready, waitedMs: 0, timeoutSeconds: 1 });
    if (url.pathname === "/api/canvas/actions") {
      if (url.searchParams.get("type") === "epic") return jsonTdm14({ actions: [EPIC_TDM14] });
      const state = url.searchParams.get("state");
      return jsonTdm14({ actions: BOARD_TDM14.filter((t) => !state || t.state === state) });
    }
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = BOARD_TDM14.find((t) => t.id === ref || t.ticketId === ref);
      return hit ? jsonTdm14({ action: hit }) : jsonTdm14({ error: "task_not_found", message: `no task ${ref} on this canvas` }, 404);
    }
    // Reads a proposal makes for its other warnings (the app chart's tab): nothing there.
    return jsonTdm14({ error: "not_found" }, 404);
  }) as typeof globalThis.fetch;
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

const killTdm14 = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

const ENV_TDM14 = ["TANDEM_DATA_DIR", "TANDEM_VCS_REPO", "TANDEM_DECISIONS"] as const;

type DirsTdm14 = { data: string; work: string; env: Record<string, string | undefined> };

/**
 * A temp data dir whose harnesses.json makes `claude` and `codex` the fake
 * harness, and a temp folder the gateway "runs in". Set in this process's
 * environment for the test and put back after it. When the test ends, every
 * process still alive in the board's state.json is killed.
 */
function dirsTdm14(t: TestContext): DirsTdm14 {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-agent-line-data-")));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-agent-line-work-")));
  const env = { TANDEM_DATA_DIR: data };
  const fake = (name: string) => ({
    command: process.execPath,
    args: [FAKE_TDM14, "{prompt}", "--print", `harness=${name}`, ["--print", "model={model}"], "--print", "ready", "--sleep", "60000"],
  });
  fs.writeFileSync(harnessesPath(env), JSON.stringify({ maxProcesses: 30, harnesses: { claude: fake("claude"), codex: fake("codex") } }));
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so a launch starts in it with no warning.
  fs.writeFileSync(path.join(work, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: CODE_TDM14 } } } }));
  // No real agent CLI can start from here: both names are the node script, and the file was read whole.
  const read = readHarnesses(env);
  assert.equal(read.problem, undefined);
  assert.deepEqual([...read.harnesses.keys()].sort(), ["claude", "codex"]);
  for (const h of read.harnesses.values()) assert.deepEqual([h.command, h.args[0]], [process.execPath, FAKE_TDM14]);

  const before = Object.fromEntries(ENV_TDM14.map((name) => [name, process.env[name]]));
  process.env.TANDEM_DATA_DIR = data;
  process.env.TANDEM_VCS_REPO = work;
  process.env.TANDEM_DECISIONS = path.join(data, "decisions.json");
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(CODE_TDM14, env)) {
      if (!launch.alive || !launch.pid) continue;
      killTdm14(launch.pid);
      killed.push(launch.name);
    }
    // This process started them, so it records each one's end. Wait for that write before the dir goes.
    const recorded = () => readLaunches(CODE_TDM14, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
    for (const end = Date.now() + 3000; !recorded() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    await settleBoardNotes(); // the connect's note of this folder, before its dir goes
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const dir of [data, work]) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { data, work, env };
}

/** Set environment values for the rest of one test. */
function setEnvTdm14(t: TestContext, values: Record<string, string>) {
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** A gateway connected and registered as an orchestrator, and its session handle. */
async function plannerTdm14(): Promise<{ gw: Gateway; handle: string }> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM14, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, PLANNER_TDM14);
  return { gw, handle: res.session };
}

type AnswerTdm14 = {
  launched: boolean;
  refusal?: string;
  reason?: string;
  _next?: string;
  name?: string;
  harness?: string;
  model?: string;
  chosenBy?: string;
  pid?: number;
  log?: string;
  ticketId?: string;
};

const launchTdm14 = (gw: Gateway, handle: string, args: Record<string, unknown>) => handleFacadeTool(gw, "agent_launch", { ...args, session: handle }) as Promise<AnswerTdm14>;

function refusedTdm14(answer: AnswerTdm14, refusal: string): AnswerTdm14 {
  assert.equal(answer.launched, false, JSON.stringify(answer));
  assert.equal(answer.refusal, refusal, JSON.stringify(answer));
  assert.deepEqual(Object.keys(answer).sort(), ["_next", "launched", "reason", "refusal"]);
  assert.ok(answer.reason && answer._next);
  return answer;
}

/** What the fake agent printed once it was up: which harness it is, and the model it was given. */
async function ranTdm14(answer: AnswerTdm14): Promise<{ harness?: string; model?: string }> {
  const end = Date.now() + 8000;
  for (;;) {
    const lines = fs.readFileSync(answer.log as string, "utf8").split("\n");
    if (lines.includes("ready")) {
      const value = (key: string) => lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
      const model = value("model");
      return { harness: value("harness"), ...(model !== undefined ? { model } : {}) };
    }
    if (Date.now() > end) assert.fail(`timed out waiting for ${answer.name} to print`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A launch that started: its answer's choice, checked against what the process itself printed and the state row. */
async function startedTdm14(dirs: DirsTdm14, answer: AnswerTdm14, want: { harness: string; model?: string; chosenBy?: string }) {
  assert.equal(answer.launched, true, JSON.stringify(answer));
  assert.deepEqual(
    { harness: answer.harness, ...(answer.model !== undefined ? { model: answer.model } : {}), ...(answer.chosenBy !== undefined ? { chosenBy: answer.chosenBy } : {}) },
    want,
    JSON.stringify(answer)
  );
  assert.deepEqual(await ranTdm14(answer), { harness: want.harness, ...(want.model ? { model: want.model } : {}) }, "what the process was started as");
  const row = readLaunches(CODE_TDM14, dirs.env).find((l) => l.name === answer.name);
  assert.equal(row?.harness, want.harness);
  assert.equal(row?.model, want.model);
}

const liveTdm14 = (dirs: DirsTdm14) => readLaunches(CODE_TDM14, dirs.env).length;

test("agent_launch: a ticket without the line is answered exactly as before the line existed", async (t) => {
  const dirs = dirsTdm14(t);
  await withApiTdm14(async () => {
    const { gw, handle } = await plannerTdm14();

    // The call's harness: no `chosenBy`, the same keys as ever.
    const named = await launchTdm14(gw, handle, { task: "TDM-1", harness: "codex", model: "gpt-5" });
    await startedTdm14(dirs, named, { harness: "codex", model: "gpt-5" });
    assert.deepEqual(Object.keys(named).sort(), ["_next", "harness", "launched", "log", "model", "name", "pid", "ticketId"]);

    // Neither: claude, with no model.
    const plain = await launchTdm14(gw, handle, { task: "TDM-16" });
    await startedTdm14(dirs, plain, { harness: "claude" });
    assert.deepEqual(Object.keys(plain).sort(), ["_next", "harness", "launched", "log", "name", "pid", "ticketId"]);
    assert.equal(
      plain._next,
      "The worker runs on its own: it connects under you, claims TDM-16 and completes it itself. " +
        "Do NOT claim or complete TDM-16 for it. board_status shows where the ticket stands, and the process's output is in `log`. " +
        "If the ticket stays approved and unclaimed, the process ended early: read `log` before you launch it again."
    );

    // A line in a fenced block is not a line.
    const fenced = await launchTdm14(gw, handle, { task: "TDM-15" });
    await startedTdm14(dirs, fenced, { harness: "claude" });
    assert.equal("chosenBy" in fenced, false);

    // An unknown harness on the call reads as it did: no word about a line.
    const live = liveTdm14(dirs);
    const unknown = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-1", harness: "cursor" }), "unknown_harness");
    assert.equal(unknown.reason, 'No harness is named "cursor". The harnesses here: claude, codex.');
    assert.equal(
      unknown._next,
      "Call agent_launch again with one of those names as `harness`, or with none for claude. " +
        `A new harness is the owner's to define in ${harnessesPath(dirs.env)}: an agent names a harness and never supplies a command.`
    );
    assert.equal(liveTdm14(dirs), live);
  });
});

test("agent_launch: the ticket's line picks the harness and model, an argument replaces its own half, and the answer says who chose", async (t) => {
  const dirs = dirsTdm14(t);
  await withApiTdm14(async (calls) => {
    const { gw, handle } = await plannerTdm14();
    calls.length = 0;

    // The line, with nothing on the call.
    const codex = await launchTdm14(gw, handle, { task: "TDM-2" });
    await startedTdm14(dirs, codex, { harness: "codex", chosenBy: "ticket" });
    assert.deepEqual(Object.keys(codex).sort(), ["_next", "chosenBy", "harness", "launched", "log", "name", "pid", "ticketId"]);
    assert.match(codex.name ?? "", /^tdm-2-codex-[0-9a-f]{4}$/);
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-3" }), { harness: "claude", model: "sonnet", chosenBy: "ticket" });
    // In bold, in a list, in another case.
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-17" }), { harness: "codex", chosenBy: "ticket" });

    // `harness` on the call wins, and the line's model stays behind with its harness.
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-4", harness: "claude" }), { harness: "claude", chosenBy: "argument" });
    // `model` alone keeps the line's harness.
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-5", model: "o3" }), { harness: "codex", model: "o3", chosenBy: "ticket+argument" });
    // Both on the call.
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-6", harness: "CLAUDE", model: "opus" }), { harness: "claude", model: "opus", chosenBy: "argument" });

    // Reading the line cost no request and no write: the body came with the ticket.
    assert.ok(calls.every((c) => c.method === "GET"), JSON.stringify(calls));
    assert.equal(calls.filter((c) => c.path === "/api/canvas/actions/TDM-2").length, 1);
    assert.equal(liveTdm14(dirs), 6);
  });
});

test("agent_launch: each refusal a line can cause says the line is where it came from, and starts nothing", async (t) => {
  const dirs = dirsTdm14(t);
  await withApiTdm14(async () => {
    const { gw, handle } = await plannerTdm14();

    // unknown_harness: a name is looked up, never run.
    const unknown = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-7" }), "unknown_harness");
    assert.equal(unknown.reason, 'No harness is named "cursor": the name is from TDM-7\'s Agent: line ("Agent: cursor"), not from this call. The harnesses here: claude, codex.');
    assert.match(unknown._next ?? "", /with one of those names as `harness`: an argument wins over the line/);
    assert.match(unknown._next ?? "", /never supplies a command/);
    refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-7", model: "opus" }), "unknown_harness");

    // bad_model: a flag where the model goes.
    const model = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-8" }), "bad_model");
    assert.equal(model.reason, `"${BAD_MODEL_TDM14}" is not a model name. It is from TDM-8's Agent: line ("Agent: codex ${BAD_MODEL_TDM14}"), not from this call.`);
    assert.match(model._next ?? "", /with `model` to replace the line's model, or with `harness`/);

    // bad_agent_line: more than a harness and a model, and something that is not a name. The line is quoted.
    const words = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-9" }), "bad_agent_line");
    assert.equal(
      words.reason,
      'TDM-9 has an Agent: line that is not a harness name and an optional model: "Agent: codex and use the fast model" ' +
        "(it has 6 words, and the line takes a harness name and at most a model). Nothing was guessed from it."
    );
    assert.match(words._next ?? "", /with `harness` .* an argument wins over the line/);
    assert.match(words._next ?? "", /`Agent: <harness>` or `Agent: <harness> <model>`/);
    // `model` alone still needs the line's harness.
    refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-9", model: "opus" }), "bad_agent_line");
    const command = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-10" }), "bad_agent_line");
    assert.match(command.reason ?? "", /"Agent: \/bin\/sh" \("\/bin\/sh" is not a harness name/);

    // human_ticket: the line is not how a human's ticket is marked, and it is still never launched.
    const human = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-11" }), "human_ticket");
    assert.equal(human.reason, 'TDM-11 says "Agent: human": it is meant for a human, and a human\'s ticket is never launched.');
    assert.match(human._next ?? "", /marked on the board with assignee "human", not with an Agent: line/);
    refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-11", harness: "codex", model: "gpt-5" }), "human_ticket");
    // Like a human's ticket, it is said before the ticket's state. Any other line waits its turn behind `not_ready`.
    refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-12" }), "human_ticket");
    assert.match(refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-13" }), "not_ready").reason ?? "", /TDM-13 is proposed/);

    assert.deepEqual(readLaunches(CODE_TDM14, dirs.env), [], "no refusal started or recorded anything");

    // What each `_next` says to do works: an argument takes the place of the part of the line that was refused.
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-7", harness: "codex" }), { harness: "codex", chosenBy: "argument" });
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-8", model: "o3" }), { harness: "codex", model: "o3", chosenBy: "ticket+argument" });
    await startedTdm14(dirs, await launchTdm14(gw, handle, { task: "TDM-9", harness: "claude", model: "opus" }), { harness: "claude", model: "opus", chosenBy: "argument" });
    // And the call's own model is still checked where it always was.
    const own = refusedTdm14(await launchTdm14(gw, handle, { task: "TDM-10", harness: "codex", model: "--yolo" }), "bad_model");
    assert.equal(/Agent: line/.test(own.reason ?? ""), false);
  });
});

test("a child orchestrator needs nothing new: its `task` launch at depth 1 reads the ticket's line", async (t) => {
  const dirs = dirsTdm14(t);
  // The environment spawn.ts gives the gateway of a child orchestrator launched on this epic.
  setEnvTdm14(t, { TANDEM_LAUNCH_DEPTH: "1", TANDEM_LAUNCH_EPIC: EPIC_TDM14.id, TANDEM_PARENT_AGENT_ID: PLANNER_TDM14 });
  await withApiTdm14(async () => {
    const { gw, handle } = await plannerTdm14();
    const answer = await launchTdm14(gw, handle, { task: "TDM-14" });
    await startedTdm14(dirs, answer, { harness: "codex", model: "sonnet", chosenBy: "ticket" });
    const row = readLaunches(CODE_TDM14, dirs.env).find((l) => l.name === answer.name);
    assert.deepEqual(row?.for, { kind: "task", taskId: uuidTdm14(14), ticketId: "TDM-14", epicId: EPIC_TDM14.id });
    assert.equal(row?.depth, MAX_LAUNCH_DEPTH, "its worker is at depth 2");
    // The child still launches no orchestrator, whatever a ticket says.
    refusedTdm14(await launchTdm14(gw, handle, { epic: EPIC_TDM14.id }), "too_deep");
  });
});

// ── queue_next and queue_wait ────────────────────────────────────────────────

type RowTdm14 = Record<string, unknown> & { ticketId: string; agent?: { harness: string; model?: string } };

const agentsTdm14 = (rows: RowTdm14[]) => Object.fromEntries(rows.filter((r) => "agent" in r).map((r) => [r.ticketId, r.agent]));

/** The `agent` of every ready ticket on the board that has one. */
const QUEUE_AGENTS_TDM14 = {
  "TDM-2": { harness: "codex" },
  "TDM-3": { harness: "claude", model: "sonnet" },
  "TDM-4": { harness: "codex", model: "gpt-5" },
  "TDM-5": { harness: "codex", model: "gpt-5" },
  "TDM-6": { harness: "codex", model: "gpt-5" },
  // As the ticket says it. That no harness has the name is agent_launch's answer, and the proposal's warning.
  "TDM-7": { harness: "cursor" },
  "TDM-14": { harness: "codex", model: "sonnet" },
  "TDM-17": { harness: "codex" },
};

test("queue rows carry `agent` only for a ticket that has the line, and not a byte more for one that has none", async (t) => {
  dirsTdm14(t);
  await withApiTdm14(async (calls) => {
    const { gw, handle } = await plannerTdm14();
    const next = (await handleFacadeTool(gw, "queue_next", { session: handle, limit: 50 })) as { tasks: RowTdm14[] };
    assert.equal(next.tasks.length, BOARD_TDM14.filter((b) => b.state === "approved").length);
    assert.deepEqual(agentsTdm14(next.tasks), QUEUE_AGENTS_TDM14);

    // No line (1, 16), a fenced one (15), and lines agent_launch refuses as written (8 to 11): the row as it always was.
    for (const ref of ["TDM-1", "TDM-8", "TDM-9", "TDM-10", "TDM-11", "TDM-15", "TDM-16"]) {
      const row = next.tasks.find((r) => r.ticketId === ref);
      assert.deepEqual(Object.keys(row ?? {}).sort(), ["assignee", "createdAt", "handoff", "id", "proposedBy", "state", "ticketId", "title"], ref);
    }
    // The line is on the row, not in the handoff a worker is given, and nothing else in the answer changed.
    const withLine = next.tasks.find((r) => r.ticketId === "TDM-3");
    assert.deepEqual(Object.keys(withLine ?? {}).sort(), ["agent", "assignee", "createdAt", "handoff", "id", "proposedBy", "state", "ticketId", "title"]);
    assert.equal(JSON.stringify(withLine?.handoff).includes("sonnet"), false);
    assert.deepEqual(Object.keys(next).sort(), ["_dispatch", "tasks"]);

    // queue_wait hands out the same rows.
    const waited = (await handleFacadeTool(gw, "queue_wait", { session: handle, limit: 50, timeoutSeconds: 1 })) as { status: string; tasks: RowTdm14[] };
    assert.equal(waited.status, "ready");
    assert.deepEqual(agentsTdm14(waited.tasks), QUEUE_AGENTS_TDM14);
    assert.deepEqual(waited.tasks, next.tasks);

    // With TANDEM_VCS=0 the queue is read without the After: order. Same rows, same one read of the queue.
    setEnvTdm14(t, { TANDEM_VCS: "0" });
    calls.length = 0;
    const plain = (await handleFacadeTool(gw, "queue_next", { session: handle, limit: 50 })) as { tasks: RowTdm14[] };
    assert.deepEqual(agentsTdm14(plain.tasks), QUEUE_AGENTS_TDM14);
    assert.deepEqual(plain.tasks.map((r) => r.ticketId), next.tasks.map((r) => r.ticketId));
    assert.equal(calls.filter((c) => c.path === "/api/canvas/actions?type=task&assignee=agent&state=approved").length, 1);
    assert.equal(calls.filter((c) => c.path.startsWith("/api/canvas/actions?type=task")).length, 1);

    // Where agent_launch is off, nobody here can act on the line: no row carries it.
    setEnvTdm14(t, { TANDEM_LAUNCH: "0" });
    for (const vcs of ["0", "1"]) {
      process.env.TANDEM_VCS = vcs;
      const off = (await handleFacadeTool(gw, "queue_next", { session: handle, limit: 50 })) as { tasks: RowTdm14[] };
      assert.deepEqual(agentsTdm14(off.tasks), {}, `TANDEM_VCS=${vcs}`);
      assert.equal(off.tasks.length, next.tasks.length);
    }
  });
});

// ── The warning at proposal ──────────────────────────────────────────────────

const proposalTdm14 = (title: string, line?: string) => ({
  title,
  body: [`Surface: \`src/${title.toLowerCase().replace(/\W+/g, "-")}.ts\`.`, ...(line ? [line] : []), "", "Done when: `pnpm test` passes."].join("\n"),
});

test("task_propose and epic_propose warn about a line agent_launch would refuse, name the harnesses that exist, and refuse nothing", async (t) => {
  dirsTdm14(t);
  await withApiTdm14(
    async (calls) => {
      const { gw, handle } = await plannerTdm14();

      // A batch: one warning per ticket that has a problem, by the ticket's new ref.
      const batch = (await handleFacadeTool(gw, "task_propose", {
        session: handle,
        tasks: [
          proposalTdm14("Trim the intro"),
          proposalTdm14("Grade the footage", "Agent: codex gpt-5"),
          proposalTdm14("Mix the audio", "Agent: cursor"),
          proposalTdm14("Cut the outro", "Agent: codex with the fast model"),
          proposalTdm14("Watch the cut", "Agent: human"),
        ],
      })) as Record<string, any>;
      assert.equal(batch.tasks.length, 5, "every ticket was written");
      assert.ok(batch.tasks.every((a: { state: string }) => a.state === "proposed"));
      const refs = batch.tasks.map((a: { ticketId: string }) => a.ticketId) as string[];
      assert.deepEqual(batch.agentWarnings, [
        `${refs[2]} says "Agent: cursor", and no harness here is named "cursor". The harnesses: claude, codex. agent_launch refuses the ticket unless the call names one.`,
        `${refs[3]} has an Agent: line that is not a harness name and an optional model: "Agent: codex with the fast model" (it has 5 words, and the line takes a harness name and at most a model). agent_launch refuses the ticket unless the call names a harness.`,
        `${refs[4]} says "Agent: human". "human" is not a harness, and agent_launch refuses the ticket. A human's ticket is marked with assignee "human", not with this line.`,
      ]);
      assert.match(batch._agentWarnings, /Nothing was refused\. .*task_amend/);

      // One ticket.
      const one = (await handleFacadeTool(gw, "task_propose", { session: handle, ...proposalTdm14("Render the reel", "**Agent:** gemini pro") })) as Record<string, any>;
      assert.equal(one.state, "proposed");
      assert.deepEqual(one.agentWarnings, [
        `${one.ticketId} says "**Agent:** gemini pro", and no harness here is named "gemini". The harnesses: claude, codex. agent_launch refuses the ticket unless the call names one.`,
      ]);

      // An epic with its tickets.
      const epic = (await handleFacadeTool(gw, "epic_propose", {
        session: handle,
        title: "Cut the trailer",
        body: "Two cuts of the trailer, one per aspect ratio.",
        tasks: [proposalTdm14("Cut the wide trailer", "Agent: codex"), proposalTdm14("Cut the tall trailer", "Agent: opencode")],
      })) as Record<string, any>;
      assert.equal(epic.created, true);
      assert.equal(epic.tasks.length, 2);
      assert.deepEqual(epic.agentWarnings, [
        `${epic.tasks[1].ticketId} says "Agent: opencode", and no harness here is named "opencode". The harnesses: claude, codex. agent_launch refuses the ticket unless the call names one.`,
      ]);

      // Lines that are fine, and tickets without one: not a key more.
      const fine = (await handleFacadeTool(gw, "task_propose", {
        session: handle,
        tasks: [proposalTdm14("Sync the captions", "Agent: claude sonnet"), proposalTdm14("Export the stills")],
      })) as Record<string, any>;
      assert.equal(fine.tasks.length, 2);
      assert.equal("agentWarnings" in fine, false);
      assert.equal("_agentWarnings" in fine, false);
      const none = (await handleFacadeTool(gw, "task_propose", { session: handle, ...proposalTdm14("Archive the project") })) as Record<string, any>;
      assert.equal("agentWarnings" in none, false);

      // Where agent_launch is off, the line is nobody's to act on here: no warning.
      setEnvTdm14(t, { TANDEM_LAUNCH: "0" });
      const off = (await handleFacadeTool(gw, "task_propose", { session: handle, ...proposalTdm14("Mix the audio again", "Agent: cursor") })) as Record<string, any>;
      assert.equal(off.state, "proposed");
      assert.equal("agentWarnings" in off, false);

      assert.equal(calls.filter((c) => c.method === "POST" && c.path.startsWith("/api/canvas/actions")).length, 7, "one write per propose call, and the epic's own");
    },
    { writes: true }
  );
});

// ── The cost when unused ─────────────────────────────────────────────────────

test("the manifest: the tool's description did not grow, and `harness` says what happens when it is left out", () => {
  const tool = FACADE_TOOLS.find((f) => f.name === "agent_launch");
  assert.ok(tool);
  assert.equal(tool.description, AGENT_LAUNCH_TOOL.description);
  // 562 before the line existed and with it. The 87 more are the one sentence on `keep` (TDM-49).
  assert.equal(tool.description.length, 562 + 87, "the Agent: line added nothing to it");
  assert.deepEqual(FACADE_TOOLS.filter((f) => f.description.length < tool.description.length).map((f) => f.name), ["context_get"], "one facade description is shorter, and no other");
  const harness = (tool.inputSchema.properties as Record<string, { description: string }>).harness.description;
  assert.equal(harness, "The agent CLI to run it in: 'claude', 'codex', or a name the owner defined. Left out: the ticket's `Agent:` line, else 'claude'. A name, never a command.");
});
