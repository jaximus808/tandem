/**
 * launch/harness.ts: the argv each harness produces, the owner's harnesses.json
 * and the two prompts. Every file test points TANDEM_DATA_DIR at a temp dir, so
 * the real ~/.tandem is never read. No agent is started: the one test that
 * starts a process runs node with a one-line script that prints its arguments.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BUILTIN_HARNESSES,
  CLAUDE_WORKER_TOOLS,
  DEFAULT_MAX_PROCESSES,
  HARNESS_PLACEHOLDERS,
  PASSED_ENV,
  childMcpEntry,
  harnessesPath,
  isModelName,
  launchSpec,
  orchestratorPrompt,
  pythonParagraph,
  readHarnesses,
  workerPrompt,
  type Harness,
  type WorkerHandoff,
} from "../src/launch/harness.js";

const SELF_TDM10 = ["/usr/local/bin/node", "/opt/tandem/dist/index.js"];
const SAMPLE_PROMPT_TDM10 = "Do TDM-12.";

/** A prompt with everything a shell would change: quotes, `$`, backticks, newlines, and a placeholder's own text. */
const HARD_PROMPT_TDM10 = `Say "hi" and 'bye'.\nCost: $HOME is $5 \`whoami\` \\ {model} {prompt} --dangerously-skip-permissions\n\tlast line`;

/** A temp data dir, with harnesses.json written when `content` is given. */
function harnessFileTdm10(content?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-harness-"));
  const env = { TANDEM_DATA_DIR: dir };
  if (content !== undefined) fs.writeFileSync(path.join(dir, "harnesses.json"), content);
  return { dir, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** TDM-107, TDM-115: what the built-in claude harness allows besides the Tandem tools, as the tickets state it. */
const WORKER_TOOLS_TDM107 = [
  "Read",
  "Edit",
  "Write",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(pnpm install:*)",
  "Bash(pnpm run:*)",
  "Bash(pnpm test:*)",
  "Bash(pnpm build:*)",
  "Bash(npm install:*)",
  "Bash(npm ci:*)",
  "Bash(npm run:*)",
  "Bash(npm test:*)",
  "Bash(go build:*)",
  "Bash(go test:*)",
  // TDM-115: the test runners of the usual stacks, so a Python or Rust worker can test its own work.
  "Bash(pytest:*)",
  "Bash(python -m pytest:*)",
  "Bash(python3 -m pytest:*)",
  "Bash(uv run pytest:*)",
  "Bash(uv sync:*)",
  "Bash(cargo build:*)",
  "Bash(cargo test:*)",
  "Bash(cargo check:*)",
  "Bash(ls:*)",
  "Bash(cat:*)",
  "Bash(grep:*)",
];

const specTdm10 = (harness: Harness, over: Partial<Parameters<typeof launchSpec>[1]> = {}) =>
  launchSpec(harness, { prompt: SAMPLE_PROMPT_TDM10, cwd: "/work/repo", self: SELF_TDM10, env: {}, ...over });

// ── The built-ins ────────────────────────────────────────────────────────────

test("claude: the argv with and without a model", () => {
  const mcp = '{"mcpServers":{"tandem":{"command":"/usr/local/bin/node","args":["/opt/tandem/dist/index.js"]}}}';
  const plain = specTdm10(BUILTIN_HARNESSES.claude);
  assert.equal(plain.command, "claude");
  assert.deepEqual(plain.args, [
    "-p",
    "Do TDM-12.",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    "mcp__tandem",
    ...WORKER_TOOLS_TDM107,
    "--mcp-config",
    mcp,
  ]);
  assert.deepEqual(plain.env, {});

  const withModel = specTdm10(BUILTIN_HARNESSES.claude, { model: "sonnet" });
  assert.deepEqual(withModel.args, [
    "-p",
    "Do TDM-12.",
    "--permission-mode",
    "acceptEdits",
    "--model",
    "sonnet",
    "--allowedTools",
    "mcp__tandem",
    ...WORKER_TOOLS_TDM107,
    "--mcp-config",
    mcp,
  ]);
});

test("claude: the prompt stands before the flags that take a list, and the MCP config is last", () => {
  const { args } = specTdm10(BUILTIN_HARNESSES.claude, { model: "sonnet" });
  // --allowedTools and --mcp-config read every following value up to the next flag.
  assert.equal(args.indexOf("Do TDM-12."), 1);
  assert.equal(args[args.indexOf("--allowedTools") + 2 + WORKER_TOOLS_TDM107.length], "--mcp-config");
  assert.equal(args.indexOf("--mcp-config"), args.length - 2);
});

test("claude: a worker may edit, commit, build and test in its worktree, and nothing more", () => {
  const { args } = specTdm10(BUILTIN_HARNESSES.claude, { model: "sonnet" });
  const at = args.indexOf("--allowedTools");
  const allowed = args.slice(at + 1, args.indexOf("--mcp-config"));
  assert.deepEqual(allowed, ["mcp__tandem", ...WORKER_TOOLS_TDM107]);
  assert.deepEqual([...CLAUDE_WORKER_TOOLS], WORKER_TOOLS_TDM107);
  // Every entry is one argv element, a tool name or Bash(<prefix>:*), never a flag.
  for (const tool of allowed) assert.match(tool, /^(mcp__tandem|Read|Edit|Write|Bash\([a-z0-9]+( -?[a-z0-9]+)*:\*\))$/, tool);

  const bash = allowed.filter((t) => t.startsWith("Bash(")).map((t) => t.slice(5, -3));
  // No way off the machine but the package runners: no push, fetch, pull or HTTP client.
  for (const prefix of bash) {
    assert.ok(!/^git (push|fetch|pull|remote|clone|reset|checkout)\b/.test(prefix), prefix);
    assert.ok(
      !["git", "npm", "pnpm", "go", "npx", "curl", "wget", "ssh", "rm", "sh", "bash", "env", "node", "python", "python3", "uv", "uv run", "cargo", "make", "pip"].includes(prefix),
      `${prefix} alone allows too much`
    );
    assert.ok(!/^(npm|pnpm) (publish|exec|dlx)\b/.test(prefix), prefix);
  }
  assert.ok(!allowed.some((t) => t.includes("push")));
  assert.ok(!allowed.some((t) => t === "Bash" || t === "Bash(*)" || t.startsWith("Bash(*")));
});

test("codex: the argv with and without a model", () => {
  const plain = specTdm10(BUILTIN_HARNESSES.codex);
  assert.equal(plain.command, "codex");
  assert.deepEqual(plain.args, [
    "exec",
    "-c",
    'mcp_servers.tandem.command="/usr/local/bin/node"',
    "-c",
    'mcp_servers.tandem.args=["/opt/tandem/dist/index.js"]',
    "Do TDM-12.",
  ]);

  const withModel = specTdm10(BUILTIN_HARNESSES.codex, { model: "gpt-5.1-codex" });
  assert.deepEqual(withModel.args, [
    "exec",
    "-m",
    "gpt-5.1-codex",
    "-c",
    'mcp_servers.tandem.command="/usr/local/bin/node"',
    "-c",
    'mcp_servers.tandem.args=["/opt/tandem/dist/index.js"]',
    "Do TDM-12.",
  ]);
});

test("TDM-115: claude is given the worktrees' folder before --allowedTools, and the launch's tools after its own", () => {
  const tools = ["Bash(/repo/.venv/bin/python:*)", "Bash(/repo/.venv/bin/pytest:*)"];
  const { args } = specTdm10(BUILTIN_HARNESSES.claude, { model: "sonnet", worktrees: "/work/repo-tandem", tools });
  const at = args.indexOf("--add-dir");
  assert.deepEqual(args.slice(at, at + 3), ["--add-dir", "/work/repo-tandem", "--allowedTools"]);
  // The prompt still stands before every flag that takes a list.
  assert.equal(args.indexOf("Do TDM-12."), 1);
  const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--mcp-config"));
  assert.deepEqual(allowed, ["mcp__tandem", ...WORKER_TOOLS_TDM107, ...tools]);
  assert.equal(args.indexOf("--mcp-config"), args.length - 2);
});

test("TDM-115: codex is given the worktrees' folder only when there is one", () => {
  const { args } = specTdm10(BUILTIN_HARNESSES.codex, { worktrees: "/work/repo-tandem" });
  assert.deepEqual(args.slice(0, 3), ["exec", "--add-dir", "/work/repo-tandem"]);
  assert.equal(args.at(-1), "Do TDM-12.");
  assert.ok(!specTdm10(BUILTIN_HARNESSES.codex, { worktrees: "  " }).args.includes("--add-dir"));
});

test("TDM-115: {tools} never carries a flag, and joins with commas inside a longer argument", () => {
  const tools = ["--dangerously-skip-permissions", "Bash(/a/bin/python:*)", "Bash(x,y)", "Read\nWrite", " Edit", "Bash(/b/bin/pytest:*)"];
  const harness: Harness = { command: "agent", args: ["{prompt}", "{tools}", "--allowed={tools}", ["--one", "{tools}"]] };
  const { args } = specTdm10(harness, { tools });
  const kept = ["Bash(/a/bin/python:*)", "Bash(/b/bin/pytest:*)"];
  assert.deepEqual(args, ["Do TDM-12.", ...kept, `--allowed=${kept.join(",")}`, "--one", ...kept]);
  // None to give: the whole argument and the segment go, and the joined form is empty text.
  assert.deepEqual(specTdm10(harness, { tools: ["-x"] }).args, ["Do TDM-12.", "--allowed="]);
});

test("TDM-115: the Python paragraph names each environment by full path, and is empty for none", () => {
  assert.equal(pythonParagraph([]), "");
  const text = pythonParagraph([
    { bin: "/r/.venv/bin", folder: "" },
    { bin: "/r/final-project/.venv/bin", folder: "final-project" },
  ]);
  assert.match(text, /^Python: git does not track the repo's environments, so the ticket's worktree has none\./);
  assert.ok(text.includes("\n- /r/.venv/bin/python, for the repo root (python3 and pytest are in the same folder)"));
  assert.ok(text.endsWith("\n- /r/final-project/.venv/bin/python, for final-project/ (python3 and pytest are in the same folder)"));
  assert.doesNotMatch(text, /\u2014/);
});

test("codex: the env flag is there only when there is an environment to pass", () => {
  const { args, env } = specTdm10(BUILTIN_HARNESSES.codex, {
    env: { API_URL: "http://tandem.test:9000" },
    mcpEnv: { TANDEM_LAUNCH_DEPTH: "1" },
  });
  const flag = 'mcp_servers.tandem.env={ "API_URL" = "http://tandem.test:9000", "TANDEM_LAUNCH_DEPTH" = "1" }';
  assert.equal(args[args.indexOf(flag) - 1], "-c");
  assert.equal(args.at(-1), "Do TDM-12.");
  assert.deepEqual(env, { API_URL: "http://tandem.test:9000", TANDEM_LAUNCH_DEPTH: "1" });
  assert.ok(!specTdm10(BUILTIN_HARNESSES.codex).args.some((a) => a.includes(".env=")));
});

test("no built-in has a flag that starts with --dangerously", () => {
  for (const [name, harness] of Object.entries(BUILTIN_HARNESSES)) {
    const template = harness.args.flat();
    const filled = specTdm10(harness, { model: "m", mcpEnv: { TANDEM_LAUNCH_DEPTH: "1" } }).args;
    for (const arg of [...template, ...filled]) assert.ok(!arg.startsWith("--dangerously"), `${name}: ${arg}`);
    assert.ok(!/dangerously|bypass|skip-permissions/i.test(template.join(" ")), name);
  }
  // readHarnesses hands out the same built-ins when the owner has no file.
  const f = harnessFileTdm10();
  try {
    for (const harness of readHarnesses(f.env).harnesses.values()) {
      assert.ok(!harness.args.flat().some((a) => a.startsWith("--dangerously")));
    }
  } finally {
    f.cleanup();
  }
});

// ── The prompt is one argument ───────────────────────────────────────────────

test("a prompt with quotes, $, backticks and newlines is one argv element, unchanged", () => {
  for (const harness of Object.values(BUILTIN_HARNESSES)) {
    const { args } = specTdm10(harness, { prompt: HARD_PROMPT_TDM10, model: "sonnet" });
    assert.equal(args.filter((a) => a === HARD_PROMPT_TDM10).length, 1);
    // Nothing of the prompt leaked into another element, and its {model} was not filled in.
    assert.equal(args.filter((a) => a.includes("whoami")).length, 1);
  }
});

test("the prompt arrives unchanged in a process started from the spec", () => {
  // A fake harness: node prints the arguments it was given.
  const fake: Harness = {
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ["--model", "{model}"], "{prompt}", "{cwd}"],
  };
  const spec = specTdm10(fake, { prompt: HARD_PROMPT_TDM10, cwd: "/work/my repo" });
  const got = JSON.parse(execFileSync(spec.command, spec.args, { encoding: "utf8" })) as string[];
  assert.deepEqual(got, [HARD_PROMPT_TDM10, "/work/my repo"]);
});

// ── Placeholders ─────────────────────────────────────────────────────────────

test("a segment disappears when a placeholder in it has no value, and other braces are left alone", () => {
  const harness: Harness = {
    command: "agent",
    args: ["run", ["--model", "{model}", "--fast"], "--dir={cwd}", "{unknown}", '{"a":1}', "model={model}", "{prompt}"],
  };
  assert.deepEqual(specTdm10(harness).args, ["run", "--dir=/work/repo", "{unknown}", '{"a":1}', "model=", "Do TDM-12."]);
  assert.deepEqual(specTdm10(harness, { model: "opus" }).args, [
    "run",
    "--model",
    "opus",
    "--fast",
    "--dir=/work/repo",
    "{unknown}",
    '{"a":1}',
    "model=opus",
    "Do TDM-12.",
  ]);
});

test("every documented placeholder is filled", () => {
  const harness: Harness = { command: "agent", args: HARNESS_PLACEHOLDERS.map((p) => `{${p}}`) };
  const { args } = specTdm10(harness, { model: "opus", mcpEnv: { K: 'v "q"' }, worktrees: "/work/repo-tandem", tools: ["Bash(/v/bin/python:*)", "Bash(/v/bin/pytest:*)"] });
  // {tools} is a list: two entries, two arguments.
  assert.equal(args.length, HARNESS_PLACEHOLDERS.length + 1);
  assert.deepEqual(args.slice(-3), ["/work/repo-tandem", "Bash(/v/bin/python:*)", "Bash(/v/bin/pytest:*)"]);
  assert.deepEqual(args.slice(0, 3), ["Do TDM-12.", "opus", "/work/repo"]);
  assert.deepEqual(JSON.parse(args[3]), {
    mcpServers: { tandem: { command: SELF_TDM10[0], args: [SELF_TDM10[1]], env: { K: 'v "q"' } } },
  });
  assert.equal(args[4], '"/usr/local/bin/node"');
  assert.equal(args[5], '["/opt/tandem/dist/index.js"]');
  assert.equal(args[6], '{ "K" = "v \\"q\\"" }');
});

test("a model that could be taken for a flag is refused", () => {
  assert.ok(isModelName("claude-opus-4-8"));
  assert.ok(isModelName("openai/gpt-5.1:latest"));
  assert.ok(isModelName("claude-fable-5-2[1m]"));
  assert.ok(!isModelName("--dangerously-skip-permissions"));
  assert.ok(!isModelName("sonnet --verbose"));
  assert.throws(() => specTdm10(BUILTIN_HARNESSES.claude, { model: "--dangerously-skip-permissions" }), /not a model name/);
  // Blank is the same as no model.
  assert.ok(!specTdm10(BUILTIN_HARNESSES.claude, { model: "  " }).args.includes("--model"));
});

// ── The child's MCP entry ────────────────────────────────────────────────────

test("the child's MCP entry runs this gateway and carries the launcher's settings", () => {
  const env = {
    API_URL: "http://tandem.test:9000",
    TANDEM_VCS: "0",
    TANDEM_DATA_DIR: "/data/tandem",
    PUBLIC_URL: "  ",
    TANDEM_TOKEN: "secret",
    HOME: "/home/someone",
  };
  const entry = childMcpEntry(SELF_TDM10, env, { TANDEM_LAUNCH_DEPTH: "1", TANDEM_PARENT_AGENT_ID: "agent-1" });
  assert.deepEqual(entry, {
    command: "/usr/local/bin/node",
    args: ["/opt/tandem/dist/index.js"],
    env: {
      API_URL: "http://tandem.test:9000",
      TANDEM_DATA_DIR: "/data/tandem",
      TANDEM_VCS: "0",
      TANDEM_LAUNCH_DEPTH: "1",
      TANDEM_PARENT_AGENT_ID: "agent-1",
    },
  });
  assert.ok(!(PASSED_ENV as readonly string[]).includes("TANDEM_TOKEN"));

  // The same entry is what claude's --mcp-config receives, and what the process gets as env.
  const spec = specTdm10(BUILTIN_HARNESSES.claude, { env, mcpEnv: { TANDEM_LAUNCH_DEPTH: "1", TANDEM_PARENT_AGENT_ID: "agent-1" } });
  assert.deepEqual(JSON.parse(spec.args.at(-1) as string), { mcpServers: { tandem: entry } });
  assert.deepEqual(spec.env, entry.env);
  assert.ok(!spec.args.join(" ").includes("secret"));
});

test("a gateway started by name alone, and an empty self", () => {
  assert.deepEqual(childMcpEntry(["tdmcli"], {}), { command: "tdmcli", args: [], env: {} });
  assert.throws(() => childMcpEntry([], {}), /self/);
});

test("a relative data dir is passed as an absolute path", () => {
  assert.equal(childMcpEntry(SELF_TDM10, { TANDEM_DATA_DIR: "rel/data" }).env.TANDEM_DATA_DIR, path.resolve("rel/data"));
});

// ── harnesses.json ───────────────────────────────────────────────────────────

test("no file: the built-ins and the default limit", () => {
  const f = harnessFileTdm10();
  try {
    assert.equal(harnessesPath(f.env), path.join(f.dir, "harnesses.json"));
    const got = readHarnesses(f.env);
    assert.deepEqual([...got.harnesses.keys()], ["claude", "codex"]);
    assert.deepEqual(got.harnesses.get("claude"), BUILTIN_HARNESSES.claude);
    assert.equal(got.maxProcesses, DEFAULT_MAX_PROCESSES);
    assert.equal(got.maxProcesses, 3);
    assert.equal(got.problem, undefined);
  } finally {
    f.cleanup();
  }
});

test("a custom harness from the owner's file is merged in, wins over a built-in, and sets the limit", () => {
  const f = harnessFileTdm10(
    JSON.stringify({
      maxProcesses: 5,
      harnesses: {
        OpenCode: { command: "opencode", args: ["run", ["--model", "{model}"], "{prompt}"] },
        claude: { command: "/opt/bin/claude", args: ["-p", "{prompt}", "--dangerously-skip-permissions"] },
      },
    })
  );
  try {
    const got = readHarnesses(f.env);
    assert.equal(got.problem, undefined);
    assert.equal(got.maxProcesses, 5);
    assert.deepEqual([...got.harnesses.keys()].sort(), ["claude", "codex", "opencode"]);
    // The owner may write any flag; a built-in he does not name is untouched.
    assert.deepEqual(got.harnesses.get("claude"), {
      command: "/opt/bin/claude",
      args: ["-p", "{prompt}", "--dangerously-skip-permissions"],
    });
    assert.deepEqual(got.harnesses.get("codex"), BUILTIN_HARNESSES.codex);

    const opencode = got.harnesses.get("opencode");
    assert.ok(opencode);
    assert.deepEqual(specTdm10(opencode).args, ["run", "Do TDM-12."]);
    assert.deepEqual(specTdm10(opencode, { model: "big" }).args, ["run", "--model", "big", "Do TDM-12."]);
  } finally {
    f.cleanup();
  }
});

test("a file that is not JSON is reported in one line and the built-ins still work", () => {
  const f = harnessFileTdm10('{\n  "harnesses": {\n    oops\n');
  try {
    const got = readHarnesses(f.env);
    assert.deepEqual([...got.harnesses.keys()], ["claude", "codex"]);
    assert.equal(got.maxProcesses, 3);
    assert.ok(got.problem);
    assert.ok(!got.problem.includes("\n"));
    assert.match(got.problem, /harnesses\.json is not valid JSON/);
    assert.match(got.problem, /only the built-in harnesses are used/);
    assert.deepEqual(specTdm10(got.harnesses.get("codex") as Harness).args.at(-1), "Do TDM-12.");
  } finally {
    f.cleanup();
  }
});

test("a file of the wrong shape is reported, and its good entries are still used", () => {
  for (const text of ["[]", '"claude"', "null"]) {
    const f = harnessFileTdm10(text);
    try {
      const got = readHarnesses(f.env);
      assert.match(got.problem ?? "", /is not a JSON object/);
      assert.equal(got.harnesses.size, 2);
    } finally {
      f.cleanup();
    }
  }

  const f = harnessFileTdm10(
    JSON.stringify({
      maxProcesses: 0,
      harnesses: {
        good: { command: "good", args: ["{prompt}"] },
        "no-command": { args: ["{prompt}"] },
        "no-prompt": { command: "x", args: ["run"] },
        "bad-args": { command: "x", args: ["{prompt}", 3] },
        "bad name": { command: "x", args: ["{prompt}"] },
        constructor: "nope",
      },
    })
  );
  try {
    const got = readHarnesses(f.env);
    assert.deepEqual([...got.harnesses.keys()], ["claude", "codex", "good"]);
    assert.equal(got.harnesses.get("constructor"), undefined);
    assert.equal(got.maxProcesses, 3);
    assert.ok(got.problem);
    assert.ok(!got.problem.includes("\n"));
    for (const name of ["no-command", "no-prompt", "bad-args", "bad name", "constructor", "maxProcesses"]) {
      assert.ok(got.problem.includes(`"${name}"`), name);
    }
  } finally {
    f.cleanup();
  }
});

test("reading never hands out the built-in objects themselves", () => {
  const f = harnessFileTdm10();
  try {
    const claude = readHarnesses(f.env).harnesses.get("claude") as Harness;
    claude.args.push("--dangerously-skip-permissions");
    (claude.args[4] as string[]).push("x");
    assert.ok(!BUILTIN_HARNESSES.claude.args.flat().includes("--dangerously-skip-permissions"));
    assert.deepEqual(BUILTIN_HARNESSES.claude.args[4], ["--model", "{model}"]);
  } finally {
    f.cleanup();
  }
});

// ── The prompts ──────────────────────────────────────────────────────────────

const HANDOFF_TDM10: WorkerHandoff = {
  canvasCode: "ABCD1234",
  taskId: "11111111-2222-3333-4444-555555555555",
  ticketId: "TDM-12",
  title: 'Fix the "bell" overlap',
  parentAgentId: "parent-agent-id",
  steps: [
    'canvas_connect with code "ABCD1234", role "executor", a name for yourself, and parentAgentId "parent-agent-id".',
    'task_claim id "11111111-2222-3333-4444-555555555555" (TDM-12).',
    "task_get for the full brief, then do the work.",
    "task_complete with a result summary.",
  ],
};

test("the worker prompt says who it is first, then the handoff's steps as written", () => {
  const text = workerPrompt(HANDOFF_TDM10);
  const first = text.split("\n")[0];
  assert.match(first, /^You are a worker launched by a Tandem orchestrator\./);
  assert.match(first, /No user is in this session/);
  let at = 0;
  HANDOFF_TDM10.steps.forEach((step, i) => {
    const found = text.indexOf(`${i + 1}. ${step}`, at);
    assert.ok(found > at, `step ${i + 1} in order`);
    at = found;
  });
  assert.ok(text.includes("Board ABCD1234, ticket TDM-12"));
  assert.ok(text.includes('status "failed"'));
  assert.ok(text.includes("`session`"));
  // Without a ticket ref the task id names the work.
  const { ticketId: _ticketId, ...noRef } = HANDOFF_TDM10;
  assert.ok(workerPrompt(noRef).includes(`task ${HANDOFF_TDM10.taskId}`));
});

test("the worker prompt: the handoff's step for a lost claim is given as stop, not as take another ticket (TDM-13)", () => {
  // The step as facade.ts `buildHandoff` writes it, for a subagent its planner can hand any ticket to.
  const lostClaim = "If it comes back claimed:false, another session got there first — call queue_next and take a different ready task. Never work a task you did not claim.";
  const steps = [...HANDOFF_TDM10.steps.slice(0, 2), lostClaim, ...HANDOFF_TDM10.steps.slice(2)];
  const text = workerPrompt({ ...HANDOFF_TDM10, steps });
  assert.equal(text.includes("take a different ready task"), false);
  assert.ok(
    text.includes(
      "3. If it comes back claimed:false, another session holds this ticket: stop here. Do not call queue_next and do not take a different task. " +
        "Say who holds the claim (`claimedBy`) and end your turn.\n4. task_get for the full brief"
    )
  );
  assert.ok(text.includes("- Do this one ticket only, and never a different one. When it is complete or failed, or task_claim answered claimed:false, end your turn."));
  // The steps before and after it are the handoff's own, with their numbers.
  assert.ok(text.includes(`2. ${HANDOFF_TDM10.steps[1]}`) && text.includes(`5. ${HANDOFF_TDM10.steps[3]}`));
  // A step that only mentions queue_next, or only a lost claim, is left as written.
  for (const other of ["Call queue_next when the batch drains.", "claimed:false means another session holds it."]) {
    assert.ok(workerPrompt({ ...HANDOFF_TDM10, steps: [other] }).includes(`1. ${other}`));
  }
});

test("the orchestrator prompt: planner under the parent, one epic, never claims, stops when its queue is empty", () => {
  const text = orchestratorPrompt({ code: "ABCD1234", epicId: "epic-9", epicTitle: "Launch agents", parentAgentId: "parent-agent-id" });
  assert.match(text.split("\n")[0], /^You are a child orchestrator launched by a Tandem orchestrator\. No user is in this session/);
  assert.ok(text.includes('canvas_connect with code "ABCD1234", role "planner", a name for yourself, and parentAgentId "parent-agent-id"'));
  assert.ok(text.includes('queue_next with epicId "epic-9"'));
  assert.ok(text.includes('ONE epic: "Launch agents"'));
  assert.ok(text.includes("Never call task_claim"));
  assert.ok(text.includes("never call task_complete for a worker's ticket"));
  assert.ok(text.includes("Never give a worker your `session` handle"));
  assert.ok(text.includes("agent_launch"));
  assert.ok(text.includes("board_status"));
  assert.match(text, /returns no ready ticket for this epic[^.]*end your turn/);
});

test("a prompt built here survives a template unchanged", () => {
  const prompt = workerPrompt(HANDOFF_TDM10);
  for (const harness of Object.values(BUILTIN_HARNESSES)) {
    assert.equal(specTdm10(harness, { prompt }).args.filter((a) => a === prompt).length, 1);
  }
});
