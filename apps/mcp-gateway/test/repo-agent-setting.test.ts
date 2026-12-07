/**
 * TDM-130: the repo setting `agent` (reposettings.ts) names the harness and
 * model a repo's workers run on when a ticket has no `Agent:` line and the
 * launch names no harness.
 *
 * Set and read back through `tdmcli repos` (repos-cli.ts), refused at set when
 * it names no harness here, used by agent_launch (launch/tool.ts) after the
 * call's own harness and the ticket's line, and shown and edited on the pane's
 * repo rows (pane/repos.ts).
 *
 * A real throwaway git repo under the system temp dir is the folder the
 * gateway runs in, and the temp TANDEM_DATA_DIR holds repos.json and a
 * harnesses.json that makes `claude` and `codex` the fake harness of
 * test/fixtures/launch-fake-harness.mjs, each printing its own name and model.
 * No network: fetch is a fake API serving a small board. No real agent starts.
 */
import "./vcs-default.js"; // TANDEM_VCS unset, as by default
import "./launch-on.js"; // TANDEM_LAUNCH unset, this process at depth 0
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Gateway } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { settleBoardNotes } from "../src/folders.js";
import { harnessesPath } from "../src/launch/harness.js";
import { readLaunches } from "../src/launch/spawn.js";
import { harnessForTicket, repoAgentFor, type LaunchTicket } from "../src/launch/tool.js";
import { enterRepos, renderRepos, reposStepKey, reposStepLines, ROW_KEYS, saveRepoSetting, type ReposView } from "../src/pane/repos.js";
import { runReposCli } from "../src/repos-cli.js";
import { applySettingWords, parseRepoSettings, repoSettingsPath, settingsFor, settingsProblems, writeRepoSettings } from "../src/reposettings.js";
import { handleTool } from "../src/tools.js";
import { repoAt } from "../src/workspace.js";

const FAKE_TDM130 = fileURLToPath(new URL("./fixtures/launch-fake-harness.mjs", import.meta.url));
const CODE_TDM130 = "AGNT130X";
const PLANNER_TDM130 = "0e0e0e0e-1300-4222-8333-444444444444";

const GIT_ENV_TDM130 = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const gitTdm130 = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV_TDM130, stdio: ["pipe", "pipe", "pipe"] }).trim();

type DirsTdm130 = { data: string; repo: string; env: Record<string, string | undefined> };

const ENV_TDM130 = ["TANDEM_DATA_DIR", "TANDEM_VCS_REPO", "TANDEM_DECISIONS"] as const;

const killTdm130 = (pid: number) => {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};

/**
 * A temp data dir whose harnesses.json makes `claude` and `codex` the fake
 * harness, and a git repo with a commit, wired to the board, that the gateway
 * "runs in". Set in this process's environment for the test and put back after
 * it; every launched process still alive is killed.
 */
function dirsTdm130(t: TestContext): DirsTdm130 {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-repo-agent-")));
  const data = path.join(top, "data");
  const repo = path.join(top, "larp");
  fs.mkdirSync(data);
  fs.mkdirSync(repo);
  gitTdm130(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  gitTdm130(repo, "add", "-A");
  gitTdm130(repo, "commit", "-q", "-m", "first");
  // TDM-126: the folder is wired to the board, as `tdmcli init` does, so a launch starts in it with no warning.
  fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: CODE_TDM130 } } } }));
  const env = { TANDEM_DATA_DIR: data, TANDEM_VCS_REPO: repo, TANDEM_DECISIONS: path.join(data, "decisions.json") };
  const fake = (name: string) => ({
    command: process.execPath,
    args: [FAKE_TDM130, "{prompt}", "--print", `harness=${name}`, ["--print", "model={model}"], "--print", "ready", "--sleep", "60000"],
  });
  fs.writeFileSync(harnessesPath(env), JSON.stringify({ maxProcesses: 30, harnesses: { claude: fake("claude"), codex: fake("codex") } }));

  const before = Object.fromEntries(ENV_TDM130.map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(async () => {
    const killed: string[] = [];
    for (const launch of readLaunches(CODE_TDM130, env)) {
      if (!launch.alive || !launch.pid) continue;
      killTdm130(launch.pid);
      killed.push(launch.name);
    }
    const recorded = () => readLaunches(CODE_TDM130, env).every((l) => !killed.includes(l.name) || l.signal !== undefined || l.exitCode !== null);
    for (const end = Date.now() + 3000; !recorded() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 10));
    await settleBoardNotes();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(top, { recursive: true, force: true });
  });
  return { data, repo, env };
}

/** `tdmcli repos ...` as the owner at a terminal who answers `y`: its exit code and what it printed. */
async function reposTdm130(env: DirsTdm130["env"], ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runReposCli(args, env, { refusals: () => [], confirm: async () => true, out: (s) => void (out += s), err: (s) => void (err += s) });
  return { code, out, err };
}

// ── Set and read back ────────────────────────────────────────────────────────

test("repos set agent= and repos show: written like an Agent: line, read back, and put back to the default with agent=", async (t) => {
  const dirs = dirsTdm130(t);
  const file = repoSettingsPath(dirs.env);

  // Typed without quotes, the model arrives as a word of its own and is joined back on.
  const set = await reposTdm130(dirs.env, "set", dirs.repo, "agent=Codex", "gpt-5");
  assert.equal(set.code, 0, set.err);
  assert.match(set.out, /agent: \(default\) -> codex gpt-5/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).repos[dirs.repo], { agent: "codex gpt-5" });
  assert.equal(settingsFor(dirs.repo, dirs.env)?.agent, "codex gpt-5");

  const show = await reposTdm130(dirs.env, "show", dirs.repo);
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /^ {2}agent {9}codex gpt-5$/m, "set: the value, with no (default)");

  // Quoted, as one word, and a harness alone.
  assert.equal((await reposTdm130(dirs.env, "set", dirs.repo, "agent=claude opus")).code, 0);
  assert.equal(settingsFor(dirs.repo, dirs.env)?.agent, "claude opus");
  assert.equal((await reposTdm130(dirs.env, "set", dirs.repo, "agent=codex")).code, 0);
  assert.equal(settingsFor(dirs.repo, dirs.env)?.agent, "codex");

  // agent= is the default again: no setting, and show says what the default does.
  assert.equal((await reposTdm130(dirs.env, "set", dirs.repo, "agent=")).code, 0);
  assert.equal(settingsFor(dirs.repo, dirs.env), undefined);
  assert.match((await reposTdm130(dirs.env, "show", dirs.repo)).out, /^ {2}agent {9}none, a ticket's Agent: line, else claude {2}\(default\)$/m);
  assert.match((await reposTdm130(dirs.env, "help")).out, /agent=<harness> \[model\]/);
});

test("repos set refuses an agent that names no harness here, with the names that exist, and writes nothing", async (t) => {
  const dirs = dirsTdm130(t);
  const file = repoSettingsPath(dirs.env);
  assert.equal((await reposTdm130(dirs.env, "set", dirs.repo, "land=ticket")).code, 0);
  const before = fs.readFileSync(file, "utf8");

  const unknown = await reposTdm130(dirs.env, "set", dirs.repo, "agent=cursor sonnet");
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /not saved:\n {2}agent: no harness "cursor" here\. The harnesses: claude, codex\. A new one is defined in /);
  assert.equal(fs.readFileSync(file, "utf8"), before);

  // Not a harness and an optional model: refused by its form, before the harnesses are looked at.
  for (const [value, why] of [
    ["codex gpt-5 fast", /has 3 words/],
    ["/bin/sh", /"\/bin\/sh" is not a harness name/],
    ["codex --yolo", /"--yolo" is not a model name/],
    ["human", /"human" is not a harness/],
  ] as const) {
    const bad = await reposTdm130(dirs.env, "set", dirs.repo, `agent=${value}`);
    assert.equal(bad.code, 1, value);
    assert.match(bad.err, /"agent" must be a harness and an optional model, like "claude opus"/, value);
    assert.match(bad.err, why, value);
    assert.match(bad.err, /Nothing was written\./, value);
  }
  assert.equal(fs.readFileSync(file, "utf8"), before);

  // The same check for every caller of settingsProblems, and an owner's harness counts once it is defined.
  assert.deepEqual(settingsProblems(dirs.repo, { agent: "codex" }, dirs.env), []);
  assert.equal(settingsProblems(dirs.repo, { agent: "opencode" }, dirs.env).length, 1);
  const owned = JSON.parse(fs.readFileSync(harnessesPath(dirs.env), "utf8"));
  owned.harnesses.opencode = { command: process.execPath, args: [FAKE_TDM130, "{prompt}"] };
  fs.writeFileSync(harnessesPath(dirs.env), JSON.stringify(owned));
  assert.deepEqual(settingsProblems(dirs.repo, { agent: "opencode anthropic/claude-sonnet-4.5" }, dirs.env), []);

  // The file is checked for the form only: a harness removed later does not make repos.json unreadable.
  assert.deepEqual(parseRepoSettings(JSON.stringify({ repos: { [dirs.repo]: { agent: "gone" } } })), { [dirs.repo]: { agent: "gone" } });
  assert.throws(() => parseRepoSettings(JSON.stringify({ repos: { [dirs.repo]: { agent: "codex a b" } } })), /"agent" must be a harness/);
});

// ── The launch ───────────────────────────────────────────────────────────────

const uuidTdm130 = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-130130130130`;

const ticketTdm130 = (n: number, line?: string): LaunchTicket & { kind: string; type: string } => ({
  id: uuidTdm130(n),
  kind: "action",
  type: "task",
  state: "approved",
  ticketId: `TDM-${n}`,
  proposedBy: "agent:planner",
  createdAt: "2026-12-07T00:00:00Z",
  payload: { title: `Ticket number ${n}`, assignee: "agent", body: [`Surface: file-${n}.ts`, ...(line ? [line] : []), "", "Done when: it works."].join("\n") },
});

/** Each ticket is launched at most once, so no test waits for a process to end. */
const BOARD_TDM130 = [ticketTdm130(1), ticketTdm130(2, "Agent: claude sonnet"), ticketTdm130(3), ticketTdm130(4), ticketTdm130(5), ticketTdm130(6), ticketTdm130(7)];

const jsonTdm130 = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake API: the auth handshake, one registered planner and the board above. Every write throws. */
async function withApiTdm130<T>(run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/mcp/auth") return jsonTdm130({ token: "jwt-TDM130", canvasId: "canvas-tdm130", canvasName: "Repo agent board", canvasCode: CODE_TDM130 });
    if (url.pathname === "/api/canvas/agents" && method === "POST") return jsonTdm130({ agentId: PLANNER_TDM130, name: "main-orchestrator" }, 201);
    if (method !== "GET") throw new Error(`unexpected write: ${method} ${url.pathname}`);
    if (url.pathname === "/api/canvas/state") {
      return jsonTdm130({ type: "state", canvas: { approvalPolicy: "epic" }, state: { agents: { [PLANNER_TDM130]: { id: PLANNER_TDM130, kind: "agent", name: "main-orchestrator", role: "planner" } } } });
    }
    if (url.pathname === "/api/canvas/actions") return jsonTdm130({ actions: url.searchParams.get("type") === "epic" ? [] : BOARD_TDM130 });
    const one = /^\/api\/canvas\/actions\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const ref = decodeURIComponent(one[1]);
      const hit = BOARD_TDM130.find((x) => x.id === ref || x.ticketId === ref);
      return hit ? jsonTdm130({ action: hit }) : jsonTdm130({ error: "task_not_found" }, 404);
    }
    return jsonTdm130({ error: "not_found" }, 404);
  }) as typeof globalThis.fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

type AnswerTdm130 = { launched: boolean; refusal?: string; reason?: string; _next?: string; name?: string; harness?: string; model?: string; chosenBy?: string; log?: string };

async function plannerTdm130(): Promise<{ gw: Gateway; handle: string }> {
  const gw = new Gateway({ apiUrl: "http://api.test" });
  const res = (await handleTool(gw, "canvas_connect", { code: CODE_TDM130, role: "planner", name: "main-orchestrator" })) as { session: string; agentId: string };
  assert.equal(res.agentId, PLANNER_TDM130);
  return { gw, handle: res.session };
}

const launchTdm130 = (gw: Gateway, handle: string, args: Record<string, unknown>) => handleFacadeTool(gw, "agent_launch", { ...args, session: handle }) as Promise<AnswerTdm130>;

/** What the fake agent printed once it was up: which harness it is, and the model it was given. */
async function ranTdm130(answer: AnswerTdm130): Promise<{ harness?: string; model?: string }> {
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

/** A launch that started: the answer's choice, checked against what the process itself printed. */
async function startedTdm130(answer: AnswerTdm130, want: { harness: string; model?: string; chosenBy?: string }) {
  assert.equal(answer.launched, true, JSON.stringify(answer));
  assert.deepEqual(
    { harness: answer.harness, ...(answer.model !== undefined ? { model: answer.model } : {}), ...(answer.chosenBy !== undefined ? { chosenBy: answer.chosenBy } : {}) },
    want,
    JSON.stringify(answer)
  );
  assert.deepEqual(await ranTdm130(answer), { harness: want.harness, ...(want.model ? { model: want.model } : {}) }, "what the process was started as");
}

test("agent_launch: a ticket with no Agent: line runs on the repo's agent setting; the line and the call's own harness each come first", async (t) => {
  const dirs = dirsTdm130(t);
  assert.equal((await reposTdm130(dirs.env, "set", dirs.repo, "agent=codex gpt-5")).code, 0);
  await withApiTdm130(async () => {
    const { gw, handle } = await plannerTdm130();

    // No line, nothing on the call: the setting's harness and model.
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-1" }), { harness: "codex", model: "gpt-5", chosenBy: "repo" });
    // The ticket's Agent: line comes before the setting.
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-2" }), { harness: "claude", model: "sonnet", chosenBy: "ticket" });
    // The call's own harness comes before it, and the setting's model does not travel to another harness.
    const named = await launchTdm130(gw, handle, { task: "TDM-3", harness: "claude" });
    await startedTdm130(named, { harness: "claude" });
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-4", harness: "claude", model: "opus" }), { harness: "claude", model: "opus" });
    // The call's `model` alone keeps the setting's harness and replaces its model.
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-5", model: "o3" }), { harness: "codex", model: "o3", chosenBy: "repo+argument" });

    // A harness the setting names that is gone by launch time is refused, and the answer says the setting is where it came from.
    writeRepoSettings(dirs.repo, { agent: "cursor" }, dirs.env);
    const gone = await launchTdm130(gw, handle, { task: "TDM-6" });
    assert.equal(gone.launched, false);
    assert.equal(gone.refusal, "unknown_harness");
    assert.equal(gone.reason, 'No harness is named "cursor": the name is from the agent setting of repo larp ("cursor"), not from this call. The harnesses here: claude, codex.');
    assert.match(gone._next ?? "", /an argument wins over the setting/);
    // And the argument does win over it.
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-6", harness: "codex" }), { harness: "codex" });

    // With the setting gone, a ticket with no line runs on claude as it always did, with no `chosenBy`.
    writeRepoSettings(dirs.repo, {}, dirs.env);
    await startedTdm130(await launchTdm130(gw, handle, { task: "TDM-7" }), { harness: "claude" });
  });
});

test("harnessForTicket and repoAgentFor: the order, and the repo the worker works in", (t) => {
  const dirs = dirsTdm130(t);
  const repoAgent = { harness: "codex", model: "gpt-5", repo: "larp", value: "codex gpt-5" };
  const picked = (args: Record<string, unknown>, line?: string) => {
    const choice = harnessForTicket(args, ticketTdm130(1, line), repoAgent);
    if ("launched" in choice) return choice.refusal;
    const { line: _line, repoAgent: _repo, ...rest } = choice;
    return rest;
  };
  assert.deepEqual(picked({}), { harness: "codex", model: "gpt-5", chosenBy: "repo" });
  assert.deepEqual(picked({ model: "o3" }), { harness: "codex", model: "o3", chosenBy: "repo+argument" });
  assert.deepEqual(picked({ harness: "claude" }), { harness: "claude" });
  assert.deepEqual(picked({}, "Agent: claude sonnet"), { harness: "claude", model: "sonnet", chosenBy: "ticket" });
  assert.equal(picked({}, "Agent: human"), "human_ticket");
  assert.equal(picked({}, "Agent: codex a b"), "bad_agent_line");

  // The repo is the one the worker's gateway would claim in: the repo itself, by any folder inside it.
  assert.equal(repoAgentFor(dirs.repo, "", dirs.env), undefined, "no setting");
  writeRepoSettings(dirs.repo, applySettingWords(dirs.repo, undefined, ["agent=codex gpt-5"]), dirs.env);
  assert.deepEqual(repoAgentFor(dirs.repo, "", dirs.env), { harness: "codex", model: "gpt-5", repo: "larp", value: "codex gpt-5" });
  // A repos.json that cannot be read stops no launch: no setting.
  fs.writeFileSync(repoSettingsPath(dirs.env), "{ not json");
  assert.equal(repoAgentFor(dirs.repo, "", dirs.env), undefined);
});

// ── The pane ─────────────────────────────────────────────────────────────────

const plainTdm130 = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).join("\n");

test("the pane's repo rows show agent, and change it like check: a numbered list, a typed value, a confirmation, the command's checks", (t) => {
  const dirs = dirsTdm130(t);
  const repo = repoAt(dirs.repo)!;
  const row = ROW_KEYS.indexOf("agent");
  assert.ok(row >= 0, "agent is a row");
  const view = (settings?: { agent?: string }): ReposView => ({
    focus: "settings",
    row,
    scroll: 0,
    selected: repo.mainRoot,
    data: { root: path.dirname(dirs.repo), entries: [{ repo, ...(settings ? { settings } : {}) }], file: repoSettingsPath(dirs.env) },
  });

  // At its default: `none`, dim and marked default, and what it means under the selected row.
  // Wide enough that the meaning under the row is on one line.
  const unset = plainTdm130(renderRepos(null, view(), { width: 240, color: false, env: dirs.env }));
  assert.match(unset, /› agent +none +default/);
  assert.match(unset, /Workers on a ticket with no Agent: line run in claude, on its default model\./);
  // Set: the value, plain.
  const set = plainTdm130(renderRepos(null, view({ agent: "codex gpt-5" }), { width: 240, color: false, env: dirs.env }));
  assert.match(set, /› agent +codex gpt-5\n/);
  assert.match(set, /Workers on a ticket with no Agent: line run in codex on model gpt-5\. An Agent: line, or a harness named at launch, comes first\./);

  // Enter: none, the harnesses here, a typed one.
  let v = enterRepos(view(), dirs.env).view;
  assert.deepEqual(v.step, { kind: "list", root: repo.mainRoot, key: "agent", harnesses: ["claude", "codex"] });
  const list = plainTdm130(reposStepLines(v, 140, false, dirs.env));
  assert.match(list, /^larp · agent now: none \(default\)\. Change it to:$/m);
  assert.match(list, /^1 none \(default\): workers on a ticket with no Agent: line run in claude/m);
  assert.match(list, /^3 codex: workers on a ticket with no Agent: line run in codex, on its default model\./m);
  assert.match(list, /^4 a typed harness and model: a harness and a model, typed like an Agent: line \(claude opus\)\./m);

  // 3 picks codex: the confirmation.
  const picked = reposStepKey(v, "3", "3").view;
  assert.deepEqual(picked.step && { kind: picked.step.kind, word: "word" in picked.step ? picked.step.word : undefined }, { kind: "confirm", word: "agent=codex" });

  // 4 opens the typed value; Enter asks to confirm it, as `repos set` reads it.
  v = reposStepKey(v, "4", "4").view;
  assert.deepEqual(v.step, { kind: "type", root: repo.mainRoot, key: "agent", text: "" });
  for (const ch of "Codex gpt-5") v = reposStepKey(v, ch === " " ? "space" : ch, ch).view;
  assert.match(plainTdm130(reposStepLines(v, 140, false, dirs.env)), /agent: a harness and an optional model, like claude opus\./);
  v = reposStepKey(v, "return", undefined).view;
  assert.equal(v.step?.kind, "confirm");
  assert.match(plainTdm130(reposStepLines(v, 140, false, dirs.env)), /^larp · agent: \(default\) -> codex gpt-5, for tickets claimed from now on$/m);

  // A harness that does not exist is refused before the confirmation, with the names that do.
  let typed = reposStepKey(enterRepos(view(), dirs.env).view, "4", "4").view;
  for (const ch of "cursor") typed = reposStepKey(typed, ch, ch).view;
  typed = reposStepKey(typed, "return", undefined).view;
  assert.equal(typed.step, undefined);
  assert.match(typed.said ?? "", /^Not changed: agent: no harness "cursor" here\. The harnesses: claude, codex\./);

  // The save goes through the command's checks, like every setting.
  const saved = saveRepoSetting({ repo, key: "agent", word: "agent=codex gpt-5", from: "(default)", cwd: path.dirname(dirs.repo), check: () => [], env: dirs.env });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(settingsFor(dirs.repo, dirs.env)?.agent, "codex gpt-5");
  const refused = saveRepoSetting({ repo, key: "agent", word: "agent=cursor", from: "codex gpt-5", cwd: path.dirname(dirs.repo), check: () => [], env: dirs.env });
  assert.equal(refused.ok, false);
  assert.equal(settingsFor(dirs.repo, dirs.env)?.agent, "codex gpt-5");
});
