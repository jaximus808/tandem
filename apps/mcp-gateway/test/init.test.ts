/**
 * TDM-33 — `tdmcli init`. Everything here is pure or runs against injected
 * fs/network deps: no disk, no HTTP. What's pinned is the contract that makes
 * the command safe to run twice — the .mcp.json merge never eats another
 * server, and a second run is a no-op.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_DOC_FILES,
  CANVAS_CODE_ENV,
  InitUsageError,
  MCP_SERVER_KEY,
  SNIPPET_MARKER,
  agentSnippet,
  appendSnippet,
  claudePaneHookCommand,
  commitLine,
  initErrLine,
  initHelp,
  initNetDeps,
  planTdmSkill,
  tdmSkill,
  TDM_SKILL_MARKER,
  decideInit,
  gateStopCommand,
  isGateStopCommand,
  defaultCanvasName,
  mergeMcpConfig,
  parseInitArgs,
  parseMcpConfig,
  readExistingCode,
  guardedCommand,
  isPaneHookCommand,
  runInit,
  serializeMcpConfig,
  WORKER_AGENT_NAME,
  workerAgent,
  workerAgentPath,
  type CanvasHandle,
  type InitDeps,
  type InitOptions,
  type McpConfig,
} from "../src/init.js";
import { readQuestions } from "../src/vcs.js";
import { withConfiguredCanvasCode } from "../src/server.js";

// ── Args ─────────────────────────────────────────────────────────────────────

test("parseInitArgs: flags, = form, and defaults", () => {
  const bare = parseInitArgs([], "/proj");
  assert.equal(bare.dir, "/proj");
  assert.equal(bare.write, false);
  assert.equal(bare.force, false);
  assert.equal(bare.name, undefined);

  const full = parseInitArgs(
    ["--name", "My Board", "--code", "abcd1234", "--write", "--force"],
    "/proj"
  );
  assert.equal(full.name, "My Board");
  assert.equal(full.code, "ABCD1234", "codes are normalized to upper case");
  assert.equal(full.write, true);
  assert.equal(full.force, true);

  assert.equal(parseInitArgs(["--name=Inline Name"], "/proj").name, "Inline Name");
  assert.equal(parseInitArgs(["--dir", "sub"], "/proj").dir, "/proj/sub");
  assert.equal(parseInitArgs(["--help"], "/proj").help, true);
  assert.equal(bare.pane, false);
  assert.equal(parseInitArgs(["--pane"], "/proj").pane, true);
  assert.deepEqual([bare.gate, bare.remove], [false, false]);
  const gate = parseInitArgs(["--gate", "--remove", "--dir", "sub"], "/proj");
  assert.deepEqual([gate.gate, gate.remove, gate.dir], [true, true, "/proj/sub"]);
});

test("parseInitArgs: --remove needs --gate alone, --gate takes no canvas flag, and goes with --pane", () => {
  assert.throws(() => parseInitArgs(["--remove"], "/p"), /--remove goes with --gate/);
  assert.throws(() => parseInitArgs(["--pane", "--gate", "--remove"], "/p"), /--remove goes with --gate alone/);
  for (const other of [["--write"], ["--force"], ["--code", "ABCD1234"], ["--name", "x"]]) {
    assert.throws(() => parseInitArgs(["--gate", ...other], "/p"), /--gate only installs hooks, with no board/, other.join(" "));
  }
  const both = parseInitArgs(["--pane", "--gate"], "/p");
  assert.deepEqual([both.pane, both.gate, both.remove], [true, true, false]);
});

test("parseInitArgs: unknown flags and missing values are usage errors", () => {
  assert.throws(() => parseInitArgs(["--nope"], "/p"), InitUsageError);
  assert.throws(() => parseInitArgs(["--name"], "/p"), InitUsageError);
  assert.throws(() => parseInitArgs(["--name", "--write"], "/p"), InitUsageError);
});

test("defaultCanvasName is the folder name", () => {
  assert.equal(defaultCanvasName("/home/me/my-project"), "my-project");
  assert.equal(defaultCanvasName("/home/me/my-project/"), "my-project");
  assert.equal(defaultCanvasName("/"), "Untitled board");
});

// ── .mcp.json merge ──────────────────────────────────────────────────────────

test("mergeMcpConfig writes the npx stdio entry with the canvas code", () => {
  const merged = mergeMcpConfig(null, { code: "K3P9TQXR" });
  const entry = merged.mcpServers![MCP_SERVER_KEY];
  assert.equal(entry.command, "npx");
  assert.deepEqual(entry.args, ["-y", "tdmcli"]);
  assert.equal(entry.env![CANVAS_CODE_ENV], "K3P9TQXR");
  assert.equal(entry.env!.API_URL, undefined, "hosted default is never pinned");
  assert.equal(mergeMcpConfig(null, { code: "X", apiUrl: "http://localhost:7891" })
    .mcpServers![MCP_SERVER_KEY].env!.API_URL, "http://localhost:7891");
});

test("mergeMcpConfig never clobbers other servers or unknown top-level keys", () => {
  const existing: McpConfig = {
    $schema: "https://example.com/mcp.json",
    mcpServers: {
      postgres: { command: "npx", args: ["-y", "@some/pg"], env: { PGHOST: "db" } },
      linear: { command: "linear-mcp" },
    },
  };
  const merged = mergeMcpConfig(existing, { code: "AAAA1111" });

  assert.equal(merged.$schema, "https://example.com/mcp.json");
  assert.deepEqual(merged.mcpServers!.postgres, existing.mcpServers!.postgres);
  assert.deepEqual(merged.mcpServers!.linear, existing.mcpServers!.linear);
  assert.equal(merged.mcpServers![MCP_SERVER_KEY].env![CANVAS_CODE_ENV], "AAAA1111");
  // Input is not mutated.
  assert.equal(existing.mcpServers![MCP_SERVER_KEY], undefined);
});

test("mergeMcpConfig preserves a hand-rolled tandem entry, changing only the code", () => {
  const existing: McpConfig = {
    mcpServers: {
      [MCP_SERVER_KEY]: {
        command: "node",
        args: ["/src/tandem/apps/mcp-gateway/dist/index.js", "--full-tools"],
        env: { API_URL: "http://localhost:7891", TANDEM_TOKEN: "secret" },
        disabled: false,
      },
    },
  };
  const entry = mergeMcpConfig(existing, { code: "NEWCODE1" }).mcpServers![MCP_SERVER_KEY];
  assert.equal(entry.command, "node", "local-dev command survives");
  assert.deepEqual(entry.args, ["/src/tandem/apps/mcp-gateway/dist/index.js", "--full-tools"]);
  assert.equal(entry.env!.TANDEM_TOKEN, "secret", "other env survives");
  assert.equal(entry.env!.API_URL, "http://localhost:7891");
  assert.equal(entry.disabled, false, "unknown keys survive");
  assert.equal(entry.env![CANVAS_CODE_ENV], "NEWCODE1");
});

test("serialize / parse round-trips", () => {
  const cfg = mergeMcpConfig(null, { code: "ROUND123" });
  const text = serializeMcpConfig(cfg);
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(parseMcpConfig(text, ".mcp.json"), cfg);
  assert.deepEqual(parseMcpConfig("   ", ".mcp.json"), {}, "empty file is an empty config");
  assert.throws(() => parseMcpConfig("{nope", ".mcp.json"), /not valid JSON/);
  assert.throws(() => parseMcpConfig("[]", ".mcp.json"), /JSON object/);
});

// ── Idempotency decision ─────────────────────────────────────────────────────

test("readExistingCode finds the pinned code, ignoring blanks", () => {
  assert.equal(readExistingCode(null), undefined);
  assert.equal(readExistingCode({}), undefined);
  assert.equal(readExistingCode({ mcpServers: { [MCP_SERVER_KEY]: {} } }), undefined);
  assert.equal(
    readExistingCode({ mcpServers: { [MCP_SERVER_KEY]: { env: { [CANVAS_CODE_ENV]: "  " } } } }),
    undefined
  );
  assert.equal(
    readExistingCode({ mcpServers: { [MCP_SERVER_KEY]: { env: { [CANVAS_CODE_ENV]: "CODE1234" } } } }),
    "CODE1234"
  );
});

test("decideInit: configured project re-runs as a no-op, --force overrides", () => {
  const configured = mergeMcpConfig(null, { code: "CODE1234" });

  assert.equal(decideInit(null, {}).action, "configure");
  assert.equal(decideInit({ mcpServers: { other: {} } }, {}).action, "configure");
  assert.equal(decideInit(configured, {}).action, "reuse");
  assert.equal(decideInit(configured, {}).existingCode, "CODE1234");
  assert.equal(decideInit(configured, { force: true }).action, "configure");
  // Same code passed explicitly is still a no-op; a different one repoints.
  assert.equal(decideInit(configured, { code: "CODE1234" }).action, "reuse");
  assert.equal(decideInit(configured, { code: "OTHER999" }).action, "configure");
});

// ── Agent snippet ────────────────────────────────────────────────────────────

test("agentSnippet teaches the facade queue loop with this canvas's code", () => {
  const snippet = agentSnippet({ code: "K3P9TQXR", url: "https://tandemcanvas.com/c/K3P9TQXR", canvasName: "my-project" });
  assert.ok(snippet.startsWith(SNIPPET_MARKER));
  assert.match(snippet, /my-project/);
  assert.match(snippet, /https:\/\/tandemcanvas\.com\/c\/K3P9TQXR/);
  // The facade names (TDM-32), in workflow order — not the CRUD ones.
  const order = ["canvas_connect", "queue_next", "task_get", "task_claim", "task_progress", "task_complete", "task_propose"];
  let cursor = -1;
  for (const name of order) {
    const at = snippet.indexOf(name);
    assert.ok(at > cursor, `${name} must appear, after the previous step`);
    cursor = at;
  }
  assert.doesNotMatch(snippet, /canvas_task_list|canvas_task_start/, "no legacy CRUD names");
  assert.match(snippet, /call `rule_propose`/, "a rule the owner describes is proposed, not typed");
  // New work, as the README's agent instructions say it (TDM-127): auto, the default, starts it at once.
  assert.match(snippet, /`epic_propose` \(an epic and its tickets in one call\) or `task_propose`; on an `auto` board it starts at once\./);
  assert.match(snippet, /A ticket the answer lists under `held` waits for the owner: relay the answer's `tellHuman` line, then call `queue_wait`\./);
  assert.doesNotMatch(snippet, /lands as `proposed`/);
  assert.ok(snippet.split("\n").filter((l) => l.trim()).length <= 14, "stays short");
});

test("appendSnippet is idempotent and preserves existing content", () => {
  const snippet = agentSnippet({ code: "K3P9TQXR", url: "https://x/c/K3P9TQXR" });
  const doc = "# My project\n\nSome rules.\n";

  const once = appendSnippet(doc, snippet, "K3P9TQXR")!;
  assert.ok(once.startsWith("# My project"), "existing content is kept");
  assert.ok(once.includes(SNIPPET_MARKER));
  assert.equal(appendSnippet(once, snippet, "K3P9TQXR"), null, "second append is a no-op");
  // Hand-pasted (marker-less) mention of the code also counts as present.
  assert.equal(appendSnippet("we use canvas K3P9TQXR", snippet, "K3P9TQXR"), null);
  assert.equal(appendSnippet("", snippet, "K3P9TQXR"), snippet);
});

// ── Flow (fake fs + fake network) ────────────────────────────────────────────

function harness(files: Record<string, string> = {}) {
  const out: string[] = [];
  const writes: string[] = [];
  const dirs: string[] = [];
  const created: string[] = [];
  const connected: string[] = [];
  const deps: InitDeps = {
    webUrl: "https://tandemcanvas.com",
    createCanvas: async (name): Promise<CanvasHandle> => {
      created.push(name);
      return {
        code: "K3P9TQXR",
        name,
        url: "https://tandemcanvas.com/c/K3P9TQXR",
        claimUrl: "https://tandemcanvas.com/c/K3P9TQXR?claim=tok",
      };
    },
    connectCanvas: async (code): Promise<CanvasHandle> => {
      connected.push(code);
      return { code, name: "Existing", url: `https://tandemcanvas.com/c/${code}` };
    },
    readFile: (p) => files[p] ?? null,
    writeFile: (p, c) => {
      writes.push(p);
      files[p] = c;
    },
    removeFile: (p) => {
      writes.push(`rm ${p}`);
      delete files[p];
    },
    exists: (p) => p in files,
    makeDir: (p) => dirs.push(p),
    self: PANE_SELF,
    out: (l) => out.push(l),
  };
  return { deps, files, out, writes, dirs, created, connected, text: () => out.join("\n") };
}

/** The program the pane tests' hooks start: a fixed node and script, never this process. */
const PANE_SELF = ["/opt/node/bin/node", "/opt/tandem/dist/index.js"];

const opts = (over: Partial<InitOptions> = {}): InitOptions => ({
  dir: "/proj/my-app",
  write: false,
  force: false,
  pane: false,
  gate: false,
  remove: false,
  // The worker agent has its own tests below; the others pin what init wrote before it.
  worker: false,
  help: false,
  ...over,
});

test("runInit: fresh project creates a canvas, writes .mcp.json, prints code + URL", async () => {
  const h = harness();
  assert.equal(await runInit(opts(), h.deps), 0);

  assert.deepEqual(h.created, ["my-app"], "canvas is named after the folder");
  const written = parseMcpConfig(h.files["/proj/my-app/.mcp.json"], ".mcp.json");
  assert.equal(written.mcpServers![MCP_SERVER_KEY].env![CANVAS_CODE_ENV], "K3P9TQXR");

  const text = h.text();
  assert.match(text, /K3P9TQXR/);
  assert.match(text, /https:\/\/tandemcanvas\.com\/c\/K3P9TQXR/);
  assert.match(text, /claim=tok/, "the private claim link is surfaced");
  assert.match(text, /AGENTS\.md/, "snippet is printed with a paste hint");
  assert.match(text, /queue_next/);
});

test("runInit: re-run is a no-op — no canvas created, no file written", async () => {
  const h = harness({
    "/proj/my-app/.mcp.json": serializeMcpConfig(mergeMcpConfig(null, { code: "K3P9TQXR" })),
  });
  const before = h.files["/proj/my-app/.mcp.json"];

  assert.equal(await runInit(opts(), h.deps), 0, "exit 0 on a no-op");
  assert.deepEqual(h.created, [], "no second canvas");
  assert.equal(h.files["/proj/my-app/.mcp.json"], before, "file untouched");
  assert.match(h.text(), /already set up/);
  assert.match(h.text(), /K3P9TQXR/);
  assert.match(h.text(), /--force/);
});

test("runInit --force re-creates and repoints, keeping other servers", async () => {
  const existing = mergeMcpConfig({ mcpServers: { linear: { command: "linear-mcp" } } }, { code: "OLDCODE1" });
  const h = harness({ "/proj/my-app/.mcp.json": serializeMcpConfig(existing) });

  assert.equal(await runInit(opts({ force: true, name: "Renamed" }), h.deps), 0);
  assert.deepEqual(h.created, ["Renamed"]);
  const written = parseMcpConfig(h.files["/proj/my-app/.mcp.json"], ".mcp.json");
  assert.equal(written.mcpServers![MCP_SERVER_KEY].env![CANVAS_CODE_ENV], "K3P9TQXR");
  assert.equal(written.mcpServers!.linear.command, "linear-mcp");
});

test("runInit --code attaches an existing canvas instead of creating one", async () => {
  const h = harness();
  assert.equal(await runInit(opts({ code: "TEGLQFXR" }), h.deps), 0);
  assert.deepEqual(h.created, []);
  assert.deepEqual(h.connected, ["TEGLQFXR"]);
  const written = parseMcpConfig(h.files["/proj/my-app/.mcp.json"], ".mcp.json");
  assert.equal(written.mcpServers![MCP_SERVER_KEY].env![CANVAS_CODE_ENV], "TEGLQFXR");
});

test("runInit --write appends to the agent docs that exist, twice safely", async () => {
  const h = harness({ "/proj/my-app/CLAUDE.md": "# Rules\n" });
  await runInit(opts({ write: true }), h.deps);

  assert.match(h.files["/proj/my-app/CLAUDE.md"], /# Rules/);
  assert.match(h.files["/proj/my-app/CLAUDE.md"], /queue_next/);
  assert.equal(h.files["/proj/my-app/AGENTS.md"], undefined, "does not invent a second doc");

  // Second pass (forced, so it reaches the write step) must not duplicate.
  const h2 = harness({
    "/proj/my-app/CLAUDE.md": h.files["/proj/my-app/CLAUDE.md"],
    "/proj/my-app/.mcp.json": h.files["/proj/my-app/.mcp.json"],
  });
  await runInit(opts({ write: true, force: true }), h2.deps);
  const occurrences = h2.files["/proj/my-app/CLAUDE.md"].split(SNIPPET_MARKER).length - 1;
  assert.equal(occurrences, 1, "snippet appears exactly once");
  assert.match(h2.text(), /already mentions this board/);
});

test("runInit --write with no agent doc starts AGENTS.md", async () => {
  const h = harness();
  await runInit(opts({ write: true }), h.deps);
  assert.match(h.files[`/proj/my-app/${AGENT_DOC_FILES[0]}`], /Tandem task queue/);
});

test("runInit surfaces a corrupt .mcp.json instead of overwriting it", async () => {
  const h = harness({ "/proj/my-app/.mcp.json": "{ oops" });
  await assert.rejects(() => runInit(opts(), h.deps), /not valid JSON/);
  assert.equal(h.files["/proj/my-app/.mcp.json"], "{ oops", "left exactly as it was");
});

// ── --pane: the session-start hook ───────────────────────────────────────────

const SETTINGS = "/proj/my-app/.claude/settings.json";
const SKILL = "/proj/my-app/.claude/skills/tdm/SKILL.md";
const sessionStart = (text: string) => (JSON.parse(text) as { hooks: { SessionStart: { matcher?: string; hooks: { command: string }[] }[] } }).hooks.SessionStart;
const paneHooks = (text: string) => sessionStart(text).flatMap((g) => g.hooks).filter((h) => isPaneHookCommand(h.command));

test("init --pane adds the hook once, to the project's .claude/settings.json, and the /tdm skill beside it", async () => {
  const h = harness();
  assert.equal(await runInit(opts({ pane: true }), h.deps), 0);

  assert.deepEqual(Object.keys(h.files).sort(), ["/proj/my-app/.claude/settings.json", SKILL, "/proj/my-app/.mcp.json"]);
  assert.deepEqual(h.dirs, ["/proj/my-app/.claude", "/proj/my-app/.claude/skills/tdm"], ".claude/ and the skill's folder are created");
  const groups = sessionStart(h.files[SETTINGS]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].matcher, "startup|resume");
  assert.equal(groups[0].hooks[0].command, claudePaneHookCommand(PANE_SELF));
  assert.match(groups[0].hooks[0].command, /'?\/opt\/node\/bin\/node'? '?\/opt\/tandem\/dist\/index\.js'? pane --open$/, "runs the program that ran init");
  // The Codex block and the status line are printed, never written.
  assert.match(h.text(), /\.codex\/hooks\.json/);
  assert.match(h.text(), /"SessionStart"/);
  assert.match(h.text(), /"statusLine"/);
  assert.match(h.text(), /pane --line/);
  assert.doesNotMatch(h.files[SETTINGS], /statusLine/);
});

test("init --pane writes the /tdm skill: one allowed command, run before the model reads it", async () => {
  const h = harness();
  await runInit(opts({ pane: true }), h.deps);
  const skill = h.files[SKILL];
  assert.equal(skill, tdmSkill(PANE_SELF));
  const command = "/opt/node/bin/node /opt/tandem/dist/index.js pane --open";
  assert.ok(skill.startsWith("---\nname: tdm\ndescription: "), "frontmatter is the first line");
  assert.ok(skill.includes(`\nallowed-tools: Bash(${command})\n---\n`), "exactly the command it runs is allowed, and nothing wider");
  assert.ok(skill.includes(`\n!\`${command}\`\n`), "the command is run by Claude Code, on a line of its own");
  assert.ok(skill.includes(TDM_SKILL_MARKER));
  assert.match(h.text(), /Wrote \/proj\/my-app\/\.claude\/skills\/tdm\/SKILL\.md: type \/tdm in Claude Code/);
});

test("init --pane updates its own /tdm skill when the program moved, and keeps a tdm skill the owner wrote", async () => {
  const stale = tdmSkill(["/old/node", "/old/index.js"]);
  assert.deepEqual(planTdmSkill("/proj/my-app", PANE_SELF, stale).change, "updated");
  const h = harness({ [SKILL]: stale });
  await runInit(opts({ pane: true }), h.deps);
  assert.equal(h.files[SKILL], tdmSkill(PANE_SELF));
  assert.match(h.text(), /Updated .*SKILL\.md \(\/tdm\) to run \/opt\/node\/bin\/node/);

  const mine = "---\nname: tdm\ndescription: my own\n---\nDo my thing.\n";
  const kept = harness({ [SKILL]: mine });
  await runInit(opts({ pane: true }), kept.deps);
  assert.equal(kept.files[SKILL], mine);
  assert.ok(!kept.writes.includes(SKILL));
  assert.match(kept.text(), /SKILL\.md is your own skill, so \/tdm was not written/);
});

test("init --pane a second time leaves the file byte-identical, even reformatted", async () => {
  const h = harness();
  await runInit(opts({ pane: true }), h.deps);
  const once = h.files[SETTINGS];

  // The second run takes the "already set up" path; it must still not touch the hook file.
  const h2 = harness({ ...h.files });
  assert.equal(await runInit(opts({ pane: true }), h2.deps), 0);
  assert.deepEqual(h2.writes, [], "nothing written at all");
  assert.equal(h2.files[SETTINGS], once);
  assert.match(h2.text(), /already opens the pane/);

  const squashed = JSON.stringify(JSON.parse(once));
  const h3 = harness({ ...h.files, [SETTINGS]: squashed });
  await runInit(opts({ pane: true }), h3.deps);
  assert.deepEqual(h3.writes, []);
  assert.equal(h3.files[SETTINGS], squashed, "recognized by its parsed command, not its text");
});

test("init --pane keeps every existing key and hook, and updates its own in place", async () => {
  const theirs = {
    permissions: { allow: ["Bash(npm test)"] },
    statusLine: { type: "command", command: "my-status" },
    hooks: {
      SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo hello" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
    },
  };
  const h = harness({ [SETTINGS]: JSON.stringify(theirs, null, 4) });
  await runInit(opts({ pane: true }), h.deps);
  const merged = JSON.parse(h.files[SETTINGS]);
  assert.deepEqual(merged.permissions, theirs.permissions);
  assert.deepEqual(merged.statusLine, theirs.statusLine, "their status line is left alone");
  assert.deepEqual(merged.hooks.PreToolUse, theirs.hooks.PreToolUse);
  assert.deepEqual(merged.hooks.SessionStart[0], theirs.hooks.SessionStart[0], "the other SessionStart hook survives");
  assert.equal(paneHooks(h.files[SETTINGS]).length, 1);

  // A hook written from another program path (Node upgraded) is replaced, not doubled.
  const h2 = harness({ ...h.files, "/proj/my-app/.mcp.json": h.files["/proj/my-app/.mcp.json"] });
  h2.deps.self = ["/new/node", "/opt/tandem/dist/index.js"];
  await runInit(opts({ pane: true }), h2.deps);
  const hooks = paneHooks(h2.files[SETTINGS]);
  assert.equal(hooks.length, 1);
  assert.match(hooks[0].command, /\/new\/node/);
  assert.deepEqual(JSON.parse(h2.files[SETTINGS]).hooks.SessionStart[0], theirs.hooks.SessionStart[0]);
});

test("init --pane with a settings.json that is not JSON changes nothing, not even .mcp.json", async () => {
  const h = harness({ [SETTINGS]: "{ oops" });
  await assert.rejects(() => runInit(opts({ pane: true }), h.deps), /settings\.json is not valid JSON/);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.created, [], "no canvas created");
  assert.equal(h.files[SETTINGS], "{ oops");
});

test("init without --pane writes and prints exactly what it did before", async () => {
  for (const over of [{}, { write: true }]) {
    const plain = harness({ "/proj/my-app/CLAUDE.md": "# Rules\n" });
    const withPane = harness({ "/proj/my-app/CLAUDE.md": "# Rules\n" });
    await runInit(opts(over), plain.deps);
    await runInit(opts({ ...over, pane: true }), withPane.deps);

    assert.deepEqual(plain.dirs, []);
    assert.ok(!plain.writes.some((p) => p.includes(".claude")), "no .claude file");
    // The policy line (TDM-98) names the pane's P as the way to switch; nothing else names the pane.
    assert.doesNotMatch(plain.text().replace(/^ {2}Policy .*$/m, ""), /\.claude|pane|Codex|statusLine/);
    // --pane only adds its own file and its own lines after the usual output, before
    // the last line, which names the files to commit (TDM-141) and is the same in both.
    const plainBody = plain.out.slice(0, -1).join("\n");
    assert.equal(withPane.text().slice(0, plainBody.length), plainBody);
    assert.equal(withPane.out[withPane.out.length - 1], plain.out[plain.out.length - 1]);
    assert.match(plain.out[plain.out.length - 1], /^ {2}Commit \.mcp\.json/);
    for (const [p, c] of Object.entries(plain.files)) assert.equal(withPane.files[p], c);
  }
});

// ── --gate: the git pre-commit hook (the commits themselves: gate-hook.test.ts) ──

/** A throwaway git repo, for the steps that read where its hooks live. */
function tempRepo(): { dir: string; hooks: string; done: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tandem-init-repo-")));
  execFileSync("git", ["init", "-q", dir]);
  return { dir, hooks: join(dir, ".git", "hooks"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("init --gate installs only its hooks: no canvas, no .mcp.json, with or without one; --remove only removes", async () => {
  const repo = tempRepo();
  try {
    for (const files of [{}, { [`${repo.dir}/.mcp.json`]: serializeMcpConfig(mergeMcpConfig(null, { code: "K3P9TQXR" })) }]) {
      const h = harness({ ...files });
      h.deps.createCanvas = h.deps.connectCanvas = async () => assert.fail("no canvas for --gate");
      assert.equal(await runInit(opts({ dir: repo.dir, gate: true }), h.deps), 0);
      assert.deepEqual(h.writes, [`${repo.dir}/.claude/settings.json`], "init's own files are not touched: only the turn-end hook's");
      assert.ok(existsSync(join(repo.hooks, "pre-commit")));
      assert.match(h.text(), /pre-commit.*before every commit in this repo/);
      assert.doesNotMatch(h.text(), /^ {2}(Canvas|Code|Board) /m, "no canvas lines");
    }
    const h = harness();
    assert.equal(await runInit(opts({ dir: repo.dir, gate: true, remove: true }), h.deps), 0);
    assert.match(h.text(), /Removed \.git\/hooks\/pre-commit/);
    const before = readdirSync(repo.hooks).sort();
    const again = harness();
    await runInit(opts({ dir: repo.dir, gate: true, remove: true }), again.deps);
    assert.match(again.text(), /Nothing changed/);
    assert.deepEqual(readdirSync(repo.hooks).sort(), before, "a second --remove creates nothing");
  } finally {
    repo.done();
  }
});

test("init without --gate puts no hook in the repo", async () => {
  const repo = tempRepo();
  try {
    const before = readdirSync(repo.hooks).sort();
    const h = harness();
    await runInit(opts({ dir: repo.dir }), h.deps);
    assert.deepEqual(readdirSync(repo.hooks).sort(), before);
    assert.deepEqual(h.writes, [`${repo.dir}/.mcp.json`]);
    assert.doesNotMatch(h.text(), /pre-commit|decision gate/);
  } finally {
    repo.done();
  }
});

test("the hook command: a missing program is one line on stderr, not a shell error", () => {
  const gone = spawnSync("sh", ["-c", claudePaneHookCommand(["/nonexistent-tdm19/node", "/nonexistent-tdm19/index.js"])], { encoding: "utf8" });
  assert.equal(gone.status, 2, "Claude Code shows exit-2 stderr to the user and the session goes on");
  assert.equal(gone.stdout, "", "nothing reaches the agent's context");
  assert.equal(gone.stderr.trim().split("\n").length, 1);
  assert.match(gone.stderr, /is not there any more; run init --pane/);
  assert.equal(spawnSync("sh", ["-c", guardedCommand(["/nonexistent-tdm19/tool"], ["pane", "--open"], 0)]).status, 0);

  // A program that is there runs with its arguments, through quoting a space in the path.
  const dir = mkdtempSync(join(tmpdir(), "tandem init pane "));
  try {
    const script = join(dir, "echo args.js");
    writeFileSync(script, "process.stdout.write(process.argv.slice(2).join(' '))");
    const ran = spawnSync("sh", ["-c", claudePaneHookCommand([process.execPath, script])], { encoding: "utf8" });
    assert.equal(ran.status, 0);
    assert.equal(ran.stdout, "pane --open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── --gate: the turn-end hook (its output: check-cli.test.ts) ─────────────────

type HookList = { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[];
const hooksOf = (text: string, event: string) => (JSON.parse(text) as { hooks: Record<string, HookList> }).hooks[event];

test("init --gate writes the turn-end hook once, keeps every existing hook, a second run changes nothing, and --remove takes out only it", async () => {
  const repo = tempRepo();
  try {
    const settings = `${repo.dir}/.claude/settings.json`;
    const theirs = {
      permissions: { allow: ["Bash(npm test)"] },
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
      },
    };
    const h = harness({ [settings]: JSON.stringify(theirs, null, 4) });
    assert.equal(await runInit(opts({ dir: repo.dir, gate: true }), h.deps), 0);
    const stop = hooksOf(h.files[settings], "Stop");
    assert.deepEqual(stop[0], theirs.hooks.Stop[0], "their Stop hook is kept, first");
    assert.deepEqual(stop[1], { hooks: [{ type: "command", command: gateStopCommand(PANE_SELF, "claude"), timeout: 30 }] });
    assert.match(stop[1].hooks[0].command, /index\.js'? check --worktree --hook claude$/);
    assert.deepEqual(JSON.parse(h.files[settings]).permissions, theirs.permissions);
    assert.deepEqual(hooksOf(h.files[settings], "PreToolUse"), theirs.hooks.PreToolUse);
    assert.match(h.text(), /Wrote \.claude\/settings\.json \(hooks\.Stop\): when a Claude Code turn ends/);
    assert.match(h.text(), /Codex: add this to \.codex\/hooks\.json yourself/);
    assert.match(h.text(), /check --worktree --hook codex/);
    assert.ok(existsSync(join(repo.hooks, "pre-commit")), "and the git hook");

    const h2 = harness({ ...h.files });
    await runInit(opts({ dir: repo.dir, gate: true }), h2.deps);
    assert.deepEqual(h2.writes, [], "a second run writes nothing");
    assert.match(h2.text(), /already runs the decision gate when a Claude Code turn ends\. Nothing changed\./);

    const h3 = harness({ ...h.files });
    await runInit(opts({ dir: repo.dir, gate: true, remove: true }), h3.deps);
    assert.deepEqual(JSON.parse(h3.files[settings]), theirs, "the rest of the file is as it was");
    assert.equal(existsSync(join(repo.hooks, "pre-commit")), false, "the git hook is out too");
    assert.match(h3.text(), /Took the turn-end hook out of \.claude\/settings\.json/);

    // A file that held only our hook goes with it.
    const h4 = harness();
    await runInit(opts({ dir: repo.dir, gate: true }), h4.deps);
    await runInit(opts({ dir: repo.dir, gate: true, remove: true }), h4.deps);
    assert.equal(h4.files[settings], undefined);
    assert.ok(h4.writes.includes(`rm ${settings}`));
  } finally {
    repo.done();
  }
});

test("init --pane --gate sets up the pane hook, the turn-end hook and the git hook in one run, with no canvas", async () => {
  const repo = tempRepo();
  try {
    const h = harness();
    h.deps.createCanvas = h.deps.connectCanvas = async () => assert.fail("no canvas for --gate");
    assert.equal(await runInit(opts({ dir: repo.dir, pane: true, gate: true }), h.deps), 0);
    const settings = `${repo.dir}/.claude/settings.json`;
    assert.deepEqual(h.writes, [settings, `${repo.dir}/.claude/skills/tdm/SKILL.md`], "the settings and the /tdm skill, no .mcp.json");
    assert.equal(hooksOf(h.files[settings], "SessionStart")[0].hooks[0].command, claudePaneHookCommand(PANE_SELF));
    assert.ok(isGateStopCommand(hooksOf(h.files[settings], "Stop")[0].hooks[0].command));
    assert.ok(existsSync(join(repo.hooks, "pre-commit")));
    const codex = h.text().slice(h.text().indexOf("Codex: add this"));
    assert.match(codex, /"SessionStart"[\s\S]*pane --open[\s\S]*"Stop"[\s\S]*--hook codex/);

    const again = harness({ ...h.files });
    await runInit(opts({ dir: repo.dir, pane: true, gate: true }), again.deps);
    assert.deepEqual(again.writes, []);
  } finally {
    repo.done();
  }
});

test("init --gate refuses with one line and changes nothing: not a git repo, or a folder whose settings are your user settings", async () => {
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "tandem-init-plain-")));
  const repo = tempRepo();
  try {
    const h = harness();
    await assert.rejects(() => runInit(opts({ dir: plain, gate: true }), h.deps), /^Error: \S+ is not in a git working tree, so there is no commit to put a hook before\.$/);
    const home = harness();
    home.deps.home = repo.dir;
    await assert.rejects(() => runInit(opts({ dir: repo.dir, gate: true }), home.deps), /is your home folder: .*does not write it/);
    assert.deepEqual([...h.writes, ...home.writes], []);
    assert.equal(existsSync(join(repo.hooks, "pre-commit")), false, "no git hook either");
  } finally {
    rmSync(plain, { recursive: true, force: true });
    repo.done();
  }
});

test("the turn-end hook command, run by sh with the Stop input on stdin: blocks a denied dependency; a missing program is one JSON line and exit 0", () => {
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const self = [join(pkg, "node_modules", ".bin", "tsx"), join(pkg, "src", "index.ts")];
  const repo = tempRepo();
  try {
    const decisions = join(repo.dir, "..", `${repo.dir.split("/").pop()}-tandem`, "decisions.json");
    mkdirSync(dirname(decisions), { recursive: true });
    writeFileSync(decisions, JSON.stringify({ rules: [{ id: "no-left-pad", say: "No left-pad.", verdict: "deny", match: { deps: ["left-pad"] }, example: '"left-pad": "^1.0.0"' }] }));
    writeFileSync(join(repo.dir, "package.json"), JSON.stringify({ name: "app", dependencies: { "left-pad": "^1.3.0" } }, null, 2));
    const input = JSON.stringify({ hook_event_name: "Stop", cwd: repo.dir, stop_hook_active: false });
    const env = { ...process.env, TANDEM_DECISIONS: decisions };
    // Started from elsewhere: the input's cwd is where it checks.
    const ran = spawnSync("sh", ["-c", gateStopCommand(self, "claude")], { cwd: tmpdir(), env, input, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(ran.stdout).decision, "block");
    assert.match(JSON.parse(ran.stdout).reason, /No left-pad\./);
    assert.deepEqual(readQuestions(env).questions, []);
    rmSync(dirname(decisions), { recursive: true, force: true });

    const gone = spawnSync("sh", ["-c", gateStopCommand(["/nonexistent-tdm30/node", "/nonexistent-tdm30/index.js"], "claude")], { input, encoding: "utf8" });
    assert.deepEqual([gone.status, gone.stderr], [0, ""]);
    assert.match(JSON.parse(gone.stdout).systemMessage, /^tandem gate: \/nonexistent-tdm30\/node \/nonexistent-tdm30\/index\.js is not there any more, so this turn was not checked; run init --gate in this project again\.$/);
  } finally {
    repo.done();
  }
});

// ── Manifest side of the env binding ─────────────────────────────────────────

test("withConfiguredCanvasCode tells the model which canvas this project is", () => {
  const tools = [
    { name: "canvas_connect", description: "STEP 1 …" },
    { name: "queue_next", description: "the queue" },
  ];
  assert.deepEqual(withConfiguredCanvasCode(tools, undefined), tools, "no env, no change");
  assert.deepEqual(withConfiguredCanvasCode(tools, "  "), tools);

  const pinned = withConfiguredCanvasCode(tools, "K3P9TQXR");
  assert.match(pinned[0].description, /`K3P9TQXR`/);
  assert.match(pinned[0].description, /STEP 1/, "original description is kept");
  assert.equal(pinned[1].description, "the queue", "other tools untouched");
  assert.equal(tools[0].description, "STEP 1 …", "input not mutated");
});

// ── The worker agent (TDM-38) ────────────────────────────────────────────────

const WORKER = "/proj/my-app/.claude/agents/tandem-worker.md";

test("init writes the worker agent: a Claude Code agent with the file tools and the five Tandem tools a ticket takes", async () => {
  const h = harness();
  assert.equal(await runInit(opts({ worker: undefined }), h.deps), 0);
  assert.equal(workerAgentPath("/proj/my-app"), WORKER);
  assert.deepEqual(h.writes, ["/proj/my-app/.mcp.json", WORKER]);
  assert.deepEqual(h.dirs, ["/proj/my-app/.claude/agents"]);
  const file = h.files[WORKER];
  assert.equal(file, workerAgent());
  // The frontmatter Claude Code reads: name, description, and the tools that set what the agent starts with.
  const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(file)!;
  const field = (k: string) => new RegExp(`^${k}: (.*)$`, "m").exec(front)?.[1];
  assert.equal(field("name"), WORKER_AGENT_NAME);
  assert.ok(field("description")!.length > 20);
  assert.deepEqual(field("tools")!.split(", "), [
    "Read",
    "Edit",
    "Write",
    "Bash",
    "Grep",
    "Glob",
    "mcp__tandem__canvas_connect",
    "mcp__tandem__task_claim",
    "mcp__tandem__task_get",
    "mcp__tandem__task_progress",
    "mcp__tandem__task_complete",
  ]);
  assert.deepEqual(front.split("\n").map((l) => l.split(":")[0]), ["name", "description", "tools"]);
  // The body is the agent's whole prompt: ten lines at most, in the order a ticket is worked, and no push.
  const lines = body.split("\n").filter((l) => l.trim());
  assert.ok(lines.length <= 10, `${lines.length} lines`);
  let at = -1;
  for (const step of ["canvas_connect", "task_claim", "task_get", "task_progress", "task_complete"]) {
    const i = body.indexOf(`\`${step}\``);
    assert.ok(i > at, step);
    at = i;
  }
  assert.match(body, /Never push/);
  assert.match(h.text(), /Wrote \/proj\/my-app\/\.claude\/agents\/tandem-worker\.md/);
});

test("a worker agent file that is there is never overwritten; --no-worker writes none; a rerun writes it only with --worker", async () => {
  const mine = "---\nname: tandem-worker\ndescription: mine\n---\nMy own worker.\n";
  const kept = harness({ [WORKER]: mine });
  await runInit(opts({ worker: undefined }), kept.deps);
  assert.equal(kept.files[WORKER], mine);
  assert.deepEqual(kept.writes, ["/proj/my-app/.mcp.json"]);
  assert.match(kept.text(), /tandem-worker\.md is there already: left as it is/);

  const none = harness();
  await runInit(opts({ worker: false }), none.deps);
  assert.equal(none.files[WORKER], undefined);
  assert.doesNotMatch(none.text(), /tandem-worker/);

  // A project already set up: a rerun changes nothing, as before; --worker adds the agent and nothing else.
  const set = { "/proj/my-app/.mcp.json": serializeMcpConfig(mergeMcpConfig(null, { code: "K3P9TQXR" })) };
  const rerun = harness({ ...set });
  await runInit(opts({ worker: undefined }), rerun.deps);
  assert.deepEqual(rerun.writes, []);
  const asked = harness({ ...set });
  await runInit(opts({ worker: true }), asked.deps);
  assert.deepEqual(asked.writes, [WORKER]);
  assert.deepEqual(asked.created, [], "no new canvas");

  assert.equal(parseInitArgs(["--worker"], "/proj/my-app").worker, true);
  assert.equal(parseInitArgs(["--no-worker"], "/proj/my-app").worker, false);
  assert.equal(parseInitArgs([], "/proj/my-app").worker, undefined);
  assert.throws(() => parseInitArgs(["--gate", "--worker"], "/proj/my-app"), InitUsageError);
});

// ── TDM-141: init and --help say board, and keep the request lines to themselves ──

/** runInit over the fake fs, with the real network deps against a faked fetch; what went to stderr is kept apart. */
async function tdm141Init(env: NodeJS.ProcessEnv, over: Partial<InitOptions> = {}) {
  const h = harness();
  const err: string[] = [];
  const realFetch = globalThis.fetch;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    if (method === "POST" && url.pathname === "/api/canvases") return json(201, { code: "QUIETONE" });
    if (method === "POST" && url.pathname === "/api/mcp/auth") return json(200, { token: "jwt", canvasId: "c-1", canvasName: "repo", canvasCode: "QUIETONE" });
    if (url.pathname === "/api/canvases/QUIETONE") return json(200, { approvalPolicy: "auto" });
    return json(404, { error: "not found" });
  }) as typeof fetch;
  try {
    const code = await runInit(opts({ dir: "/proj/repo", write: true, worker: undefined, ...over }), {
      ...h.deps,
      ...initNetDeps({ API_URL: "http://127.0.0.1:7891", ...env }, { err: (line) => void err.push(line) }),
    });
    assert.equal(code, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  return { out: h.out, err, text: h.text() };
}

test("init prints no [tandem] request line and no Canvas label; MCP_TRACE=1 puts the request lines on stderr", async () => {
  const quiet = await tdm141Init({});
  for (const line of [...quiet.out, ...quiet.err]) assert.doesNotMatch(line, /^\s*\[tandem\]/, line);
  assert.deepEqual(quiet.err, [], "nothing on stderr");
  assert.doesNotMatch(quiet.text, /Canvas/);
  assert.match(quiet.text, /^ {2}Name {4}repo$/m);
  assert.match(quiet.text, /^ {2}Board {3}http:\/\/127\.0\.0\.1:7891\/c\/QUIETONE$/m);

  const traced = await tdm141Init({ MCP_TRACE: "1" });
  assert.ok(traced.err.some((l) => /^\[tandem\] POST \/api\/canvases -> 201 \(\d+ms\)$/.test(l)), traced.err.join("\n"));
  for (const line of traced.out) assert.doesNotMatch(line, /^\s*\[tandem\]/, line);
  assert.equal(initErrLine("[tandem] started the local Tandem server (pid 7) at http://127.0.0.1:7891"), "  started the local Tandem server (pid 7) at http://127.0.0.1:7891");
});

test("init --write ends with one line naming the files it wrote, to commit for ticket worktrees", async () => {
  const { out } = await tdm141Init({});
  assert.equal(
    out[out.length - 1],
    "  Commit .mcp.json, AGENTS.md, CLAUDE.md and .claude/agents/tandem-worker.md: ticket worktrees start from HEAD, so workers see only committed files."
  );
  // With --pane the hook and the /tdm skill are written too, after the rest; they name this machine's program, so the line leaves them out and still comes last.
  const pane = await tdm141Init({}, { pane: true });
  assert.match(pane.out[pane.out.length - 1], /^ {2}Commit \.mcp\.json, AGENTS\.md, CLAUDE\.md and \.claude\/agents\/tandem-worker\.md: /);
  assert.equal(commitLine("/p", ["/p/.claude/settings.json", "/p/.claude/skills/tdm/SKILL.md"]), null);

  // A rerun that writes nothing says nothing about committing; --worker on a rerun names the one file.
  const set = { "/proj/my-app/.mcp.json": serializeMcpConfig(mergeMcpConfig(null, { code: "K3P9TQXR" })) };
  const rerun = harness({ ...set });
  await runInit(opts({ worker: undefined }), rerun.deps);
  assert.doesNotMatch(rerun.text(), /Commit/);
  const asked = harness({ ...set });
  await runInit(opts({ worker: true }), asked.deps);
  assert.match(asked.out[asked.out.length - 1], /^ {2}Commit \.claude\/agents\/tandem-worker\.md: /);
});

test("tdmcli --help says board, not canvas, outside tool and variable names, and its columns line up", () => {
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const ran = spawnSync(join(pkg, "node_modules", ".bin", "tsx"), ["src/index.ts", "--help"], { cwd: pkg, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  const help = ran.stdout;
  assert.match(help, /create a board/);
  // canvas_connect (a tool) and TANDEM_CANVAS_CODE (a variable) keep their names.
  assert.doesNotMatch(help.replace(/\b[a-z]+_[a-z_]+\b/g, "").replace(/\b[A-Z][A-Z_]+\b/g, ""), /canvas/i);
  assert.doesNotMatch(help, /launches your/);
  for (const line of help.split("\n")) {
    const row = /^ {2}\S(?:.*?\S)? {2,}(?=\S)/.exec(line);
    if (row) assert.equal(row[0].length, 29, `description column: ${line}`);
    const more = /^( {3,})\S/.exec(line);
    if (more) assert.equal(more[1].length, 29, `continuation indent: ${line}`);
  }
  // And `init --help` says board too.
  assert.doesNotMatch(initHelp().replace(/\b[A-Z][A-Z_]+\b/g, ""), /canvas/i);
});
