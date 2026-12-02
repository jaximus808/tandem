/**
 * The pane opening by itself beside the agent's session (pane/auto.ts), the
 * terminals it can drive (pane/open.ts), the connect answer that tells the
 * agent which happened, and `up` / `open` / `setup` opening the pane instead
 * of the browser. Every terminal command goes through a recording `exec`:
 * nothing here opens a real split.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Presence files go to a throwaway data dir, never the real ~/.tandem.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-auto-"));
process.env.TANDEM_DATA_DIR = DATA;

import {
  announcePane,
  createPaneHost,
  decidePaneOpen,
  folderKey,
  livePanes,
  openPaneFromCli,
  paneAutoEnabled,
  panesDir,
  type DecisionInput,
  type PaneHost,
} from "../src/pane/auto.js";
import {
  detectTerminal,
  itermScript,
  KITTY_REMOTE_OFF,
  kittyLaunchArgs,
  openBeside,
  weztermSplitArgs,
  zellijRunArgs,
  zellijRunArgsLegacy,
  type OpenRan,
} from "../src/pane/open.js";
import { Gateway } from "../src/gateway.js";
import { handleTool, SURFACE_TDM_HINT } from "../src/tools.js";
import { parseUpArgs, runUp, type UpDeps } from "../src/up.js";

const SELF = ["/usr/local/bin/node", "/opt/tandem/dist/index.js"];
const CMD = "/usr/local/bin/node /opt/tandem/dist/index.js pane --code AB12CD34";
const GHOSTTY = { TERM_PROGRAM: "ghostty" };

type Call = { cmd: string; args: string[] };
function recorder(reply: (c: Call) => OpenRan = () => ({ code: 0, stdout: "", stderr: "" })) {
  const calls: Call[] = [];
  return {
    calls,
    exec: async (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => {
      assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 1500, "every command has a short timeout");
      calls.push({ cmd, args });
      return reply({ cmd, args });
    },
  };
}

// ── the decision ─────────────────────────────────────────────────────────────

const base = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  env: GHOSTTY,
  platform: "darwin",
  worker: false,
  showing: () => false,
  tty: () => true,
  ...over,
});

test("decide: opens in a supported terminal with a controlling terminal, and each rule says why not", () => {
  assert.deepEqual(decidePaneOpen(base()), { open: "ghostty" });

  const why = (over: Partial<DecisionInput>) => {
    const d = decidePaneOpen(base(over));
    assert.ok("status" in d, JSON.stringify(d));
    return d.status;
  };
  assert.match((why({ worker: true }) as { reason: string }).reason, /worker/);
  for (const off of ["0", "false", "off", "NO"]) {
    assert.equal(paneAutoEnabled({ TANDEM_PANE_AUTO: off }), false, off);
    assert.match((why({ env: { ...GHOSTTY, TANDEM_PANE_AUTO: off } }) as { reason: string }).reason, /TANDEM_PANE_AUTO is off/);
  }
  assert.equal(paneAutoEnabled({ TANDEM_PANE_AUTO: "1" }), true);
  assert.match((why({ env: { ...GHOSTTY, CI: "true" } }) as { reason: string }).reason, /CI is set/);
  assert.deepEqual(why({ showing: () => true }), { opened: false, already: true });
  assert.match((why({ env: { ...GHOSTTY, SSH_CONNECTION: "1.2.3.4 5 6.7.8.9 22" } }) as { reason: string }).reason, /SSH/);
  assert.match((why({ tty: () => false }) as { reason: string }).reason, /not running in a terminal/);
  assert.match((why({ env: { TERM_PROGRAM: "vscode" } }) as { reason: string }).reason, /VS Code or Cursor/);
  assert.match((why({ env: { TERM_PROGRAM: "Apple_Terminal" } }) as { reason: string }).reason, /no splits/);

  // Once per process: after an open, a pane that is gone is not reopened.
  const closed = why({ before: { status: { opened: true, terminal: "ghostty" } } }) as { reason: string };
  assert.match(closed.reason, /was closed; \/tdm .* or tdm in a split opens it again/);
  assert.deepEqual(why({ before: { status: { opened: true, terminal: "ghostty" } }, showing: () => true }), { opened: false, already: true });
});

test("detect: tmux first (even inside Ghostty), then Zellij, then the emulator; SSH needs a multiplexer", () => {
  assert.deepEqual(detectTerminal({ TMUX: "/t,1,0", ZELLIJ: "0", TERM_PROGRAM: "ghostty" }, "darwin"), { kind: "tmux" });
  assert.deepEqual(detectTerminal({ ZELLIJ: "0", WEZTERM_PANE: "3" }, "linux"), { kind: "zellij" });
  assert.deepEqual(detectTerminal({ WEZTERM_PANE: "3", TERM_PROGRAM: "WezTerm" }, "linux"), { kind: "wezterm" });
  assert.deepEqual(detectTerminal({ KITTY_WINDOW_ID: "2" }, "linux"), { kind: "kitty" });
  assert.deepEqual(detectTerminal({ TERM_PROGRAM: "iTerm.app" }, "darwin"), { kind: "iterm" });
  assert.equal(detectTerminal({ TERM_PROGRAM: "ghostty" }, "linux").kind, null);
  assert.deepEqual(detectTerminal({ TMUX: "/t,1,0", SSH_TTY: "/dev/ttys1" }, "linux"), { kind: "tmux" });
  assert.equal(detectTerminal({ TERM_PROGRAM: "ghostty", SSH_TTY: "/dev/ttys1" }, "darwin").kind, null);
});

// ── the terminals' commands ──────────────────────────────────────────────────

test("WezTerm: split the agent's pane right in the cwd, then activate the agent's pane again", async () => {
  const env = { WEZTERM_PANE: "7" };
  assert.deepEqual(weztermSplitArgs(env, "/w", CMD), ["cli", "split-pane", "--right", "--percent", "38", "--pane-id", "7", "--cwd", "/w", "--", "/bin/sh", "-c", `exec ${CMD}`]);
  const r = recorder();
  assert.deepEqual(await openBeside("wezterm", { env, cwd: "/w", command: CMD, exec: r.exec }), { opened: true, terminal: "wezterm" });
  assert.deepEqual(r.calls.map((c) => c.args.slice(0, 2).join(" ")), ["cli split-pane", "cli activate-pane"]);
  assert.deepEqual(r.calls[1].args, ["cli", "activate-pane", "--pane-id", "7"]);
});

test("kitty: launch over $KITTY_LISTEN_ON in a vsplit next to the agent's window, focus kept; off says how to turn it on", async () => {
  const env = { KITTY_WINDOW_ID: "4", KITTY_LISTEN_ON: "unix:/tmp/kitty-123" };
  assert.deepEqual(kittyLaunchArgs(env, "/w", CMD), [
    "@", "--to", "unix:/tmp/kitty-123", "launch", "--type=window", "--location=vsplit", "--keep-focus", "--bias=38",
    "--match", "window_id:4", "--next-to", "id:4", "--cwd", "/w", "--title", "tandem pane", "/bin/sh", "-c", `exec ${CMD}`,
  ]);
  const off = recorder();
  assert.deepEqual(await openBeside("kitty", { env: { KITTY_WINDOW_ID: "4" }, cwd: "/w", command: CMD, exec: off.exec }), { opened: false, terminal: "kitty", reason: KITTY_REMOTE_OFF });
  assert.equal(off.calls.length, 0, "never talks to kitty over the agent's terminal");
  const refused = recorder(() => ({ code: 1, stdout: "", stderr: "Error: Remote control is disabled" }));
  const out = await openBeside("kitty", { env, cwd: "/w", command: CMD, exec: refused.exec });
  assert.ok(!out.opened && "reason" in out && out.reason === KITTY_REMOTE_OFF);
});

test("Zellij: run right of the current pane without focus; an older Zellij gets the old flags and focus moved back", async () => {
  assert.deepEqual(zellijRunArgs("/w", CMD), ["run", "--direction", "right", "--cwd", "/w", "--name", "tandem pane", "--close-on-exit", "--near-current-pane", "--no-focus", "--", "/bin/sh", "-c", `exec ${CMD}`]);
  const old = recorder((c) => (c.args.includes("--no-focus") ? { code: 2, stdout: "", stderr: "error: unexpected argument '--no-focus' found" } : { code: 0, stdout: "", stderr: "" }));
  assert.deepEqual(await openBeside("zellij", { env: { ZELLIJ: "0" }, cwd: "/w", command: CMD, exec: old.exec }), { opened: true, terminal: "zellij" });
  assert.deepEqual(old.calls.map((c) => c.args), [zellijRunArgs("/w", CMD), zellijRunArgsLegacy("/w", CMD), ["action", "move-focus", "left"]]);
});

test("iTerm2: split the agent's own session (from ITERM_SESSION_ID), type the command, select the agent again", () => {
  const script = itermScript({ ITERM_SESSION_ID: "w0t1p0:ABC-123" }, "/my dir", CMD);
  assert.ok(script.includes(`if unique ID of s is "ABC-123" then set agentSession to s`), script);
  assert.ok(script.includes(`set paneSession to (split vertically with default profile)`));
  assert.ok(script.includes(`write text "cd '/my dir' && exec ${CMD}"`), script);
  assert.ok(script.trim().endsWith(`tell agentSession to select\nend tell`), "focus goes back to the agent");
});

test("Ghostty: a split already titled in the agent's tab is reported as already open", async () => {
  const r = recorder((c) => (c.cmd === "ps" ? { code: 0, stdout: "ttys004  4242\n", stderr: "" } : { code: 0, stdout: "already open\n", stderr: "" }));
  assert.deepEqual(await openBeside("ghostty", { env: GHOSTTY, cwd: "/w", command: CMD, exec: r.exec }), { opened: false, already: true, terminal: "ghostty" });
  assert.deepEqual(r.calls.map((c) => c.cmd), ["ps", "osascript"]);
});

// ── presence ─────────────────────────────────────────────────────────────────

test("presence: a live pane's file has its folder, board and terminal; it goes on leave, and a dead pid's file is stale", () => {
  const folder = "/work/presence-one";
  const leave = announcePane({ folder, cwd: folder, code: "ab12cd34", env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: "%9" } });
  const file = path.join(panesDir(process.env), `${folderKey(folder)}-${process.pid}.json`);
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(written.pid, process.pid);
  assert.equal(written.folder, folder);
  assert.equal(written.code, "AB12CD34");
  assert.deepEqual(written.terminal, { kind: "tmux", id: "%9" });
  assert.equal(livePanes(folder, process.env).length, 1);
  assert.equal(livePanes("/work/elsewhere", process.env).length, 0, "another folder's pane does not count");
  leave();
  assert.equal(fs.existsSync(file), false);

  const stale = path.join(panesDir(process.env), `${folderKey(folder)}-999999.json`);
  fs.writeFileSync(stale, JSON.stringify({ pid: 999999, folder, cwd: folder, code: null, terminal: { kind: "ghostty", id: null }, startedAt: "" }));
  assert.equal(livePanes(folder, process.env, () => false).length, 0);
  assert.equal(fs.existsSync(stale), false, "the stale file is removed");
});

// ── the host: once, already there, two sessions ──────────────────────────────

function host(folder: string, r = recorder(), over: Partial<Parameters<typeof createPaneHost>[0]> = {}) {
  const h = createPaneHost({
    env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: "%3", TANDEM_PANE_AUTO: undefined, CI: undefined, SSH_CONNECTION: undefined, SSH_TTY: undefined, SSH_CLIENT: undefined },
    platform: "darwin",
    cwd: folder,
    self: SELF,
    exec: r.exec,
    tty: () => true,
    folderOf: (d) => d,
    ...over,
  });
  return { h, r };
}

test("host: the first connect opens the pane with the board's code, once per process; a worker's connect opens nothing", async () => {
  const { h, r } = host("/work/once");
  const worker = h.onConnect({ code: "AB12CD34", worker: true });
  assert.equal(worker.status.opened, false);
  assert.equal(r.calls.length, 0);

  const first = h.onConnect({ code: "AB12CD34", worker: false });
  assert.deepEqual(first.status, { opened: true, terminal: "tmux" });
  assert.deepEqual(await first.done, { opened: true, terminal: "tmux" });
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["list-panes", "split-window"]);
  assert.ok(r.calls[1].args.at(-1)!.startsWith(`${CMD} #`), r.calls[1].args.at(-1));

  // The pane starts (its presence replaces the opening claim), then the owner closes it:
  // the next connect does not reopen it.
  announcePane({ folder: "/work/once", cwd: "/work/once", env: process.env })();
  const again = h.onConnect({ code: "AB12CD34", worker: false });
  assert.match((again.status as { reason: string }).reason, /was closed/);
  assert.equal(r.calls.length, 2);
});

test("host: a pane already showing for the folder means none is opened, and two sessions in one folder open one", async () => {
  const folder = "/work/shared";
  const leave = announcePane({ folder, cwd: folder, env: process.env });
  const { h, r } = host(folder);
  assert.deepEqual(h.onConnect({ code: "AB12CD34", worker: false }).status, { opened: false, already: true });
  assert.equal(r.calls.length, 0);
  assert.equal(h.showing(), true);
  leave();

  const a = host("/work/two");
  const b = host("/work/two");
  const one = a.h.onConnect({ code: "AB12CD34", worker: false });
  const two = b.h.onConnect({ code: "AB12CD34", worker: false });
  assert.equal(one.status.opened, true);
  assert.deepEqual(two.status, { opened: false, already: true }, "the second session sees the first one opening");
  await one.done;
  assert.equal(b.r.calls.length, 0);
});

test("host: a failed open is reported on done, logged, and frees the folder", async () => {
  const lines: string[] = [];
  const { h } = host("/work/fails", recorder(() => ({ code: 1, stdout: "", stderr: "no server running" })), { log: (l) => lines.push(l) });
  const s = h.onConnect({ code: "AB12CD34", worker: false });
  assert.match(((await s.done) as { reason: string }).reason, /tmux list-panes failed \(no server running\)/);
  assert.match(lines[0], /did not open/);
  assert.equal(h.showing(), false);
});

test("host: under the test runner, with no exec injected, nothing is opened", () => {
  // CI and the pane switch are set here, not inherited: a CI runner sets CI, and that answers first.
  const h = createPaneHost({ env: { ...process.env, TMUX: "/t,1,0", CI: "", TANDEM_PANE_AUTO: "1" }, platform: "darwin", cwd: "/work/guard", self: SELF, tty: () => true, folderOf: (d) => d });
  assert.deepEqual(h.onConnect({ code: "AB12CD34", worker: false }).status, { opened: false, reason: "not opened under the test runner" });
});

// ── the connect answer ───────────────────────────────────────────────────────

function withFakeApi(run: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") {
      return new Response(JSON.stringify({ token: "jwt", canvasId: "c1", canvasName: "Test", canvasCode: "AB12CD34" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/api/canvases") {
      return new Response(JSON.stringify({ code: "AB12CD34" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${url.pathname}`);
  }) as typeof globalThis.fetch;
  return run().finally(() => {
    globalThis.fetch = real;
  });
}

const fixedHost = (status: { opened: boolean; [k: string]: unknown }): PaneHost => ({
  onConnect: () => ({ status: status as never, done: Promise.resolve(status as never) }),
  showing: () => status.opened || "already" in status,
});

test("connect answer: opened says the board is beside them and keeps the url as the alternative", async () => {
  await withFakeApi(async () => {
    const gw = new Gateway({ apiUrl: "http://api.test", pane: fixedHost({ opened: true, terminal: "ghostty" }) });
    const res = (await handleTool(gw, "canvas_connect", { code: "AB12CD34" })) as Record<string, string>;
    assert.deepEqual(res.pane, { opened: true, terminal: "ghostty" });
    assert.match(res.url, /\/c\/AB12CD34$/);
    assert.match(res._surface_url_now, /^FIRST, before any research or edits: tell the user in ONE line that the board is open in the Tandem pane beside this session/);
    assert.match(res._surface_url_now, /give this `url` only as the alternative, for the browser/);

    const made = (await handleTool(gw, "canvas_create", { name: "New" })) as Record<string, string>;
    assert.match(made._surface_url_now, /^STOP — your NEXT output is TEXT to the user, not another tool call: tell the user in ONE line that the board is open in the Tandem pane/);

    // A worker's connect carries no line about telling the user: its planner did that.
    const worker = (await handleTool(gw, "canvas_connect", { code: "AB12CD34", parentAgentId: "443a3a4a-63e5-47c6-959d-0018b9cf7ce0" })) as Record<string, string>;
    assert.equal("_surface_url_now" in worker, false);
    // Nor the url, the pane's status or the canvas's ids (TDM-37): a worker shows nobody anything.
    assert.deepEqual(Object.keys(worker).filter((k) => k !== "agent"), ["connected", "session"]);

    const there = new Gateway({ apiUrl: "http://api.test", pane: fixedHost({ opened: false, already: true }) });
    const seen = (await handleTool(there, "canvas_connect", { code: "AB12CD34" })) as Record<string, string>;
    assert.match(seen._surface_url_now, /the Tandem pane already open beside this session shows the board live \(if it is on another board, b there switches\)/);
  });
});

test("connect answer: not opened says why, gives the url as before and mentions tdm; no opener (the sidecar) changes nothing", async () => {
  await withFakeApi(async () => {
    const gw = new Gateway({ apiUrl: "http://api.test", pane: fixedHost({ opened: false, reason: "Apple Terminal has no splits" }) });
    const res = (await handleTool(gw, "canvas_connect", { code: "AB12CD34" })) as Record<string, string>;
    assert.deepEqual(res.pane, { opened: false, reason: "Apple Terminal has no splits" });
    assert.match(res._surface_url_now, /^FIRST, before any research or edits: tell the user the canvas is connected and give them this `url`/);
    assert.ok(res._surface_url_now.endsWith(SURFACE_TDM_HINT));

    const sidecar = (await handleTool(new Gateway({ apiUrl: "http://api.test" }), "canvas_connect", { code: "AB12CD34" })) as Record<string, string>;
    assert.equal("pane" in sidecar, false);
    assert.ok(!sidecar._surface_url_now.includes("tdm"), "the hosted path says nothing about a terminal");
  });
});

// ── up / open / setup ────────────────────────────────────────────────────────

function upDeps(pane: Awaited<ReturnType<NonNullable<UpDeps["openPane"]>>> | null) {
  const opened: string[] = [];
  const panes: (string | undefined)[] = [];
  const out: string[] = [];
  const deps = {
    env: {},
    platform: "darwin",
    arch: "arm64",
    version: "latest",
    exists: () => true,
    mkdirp: () => {},
    readFile: () => null,
    writeFile: () => {},
    removeFile: () => {},
    which: () => "/usr/local/bin/tandem",
    fetch: async () => {
      throw new Error("no network");
    },
    health: async () => ({ ok: true, version: "0.2.0" }),
    spawnDetached: () => 1,
    spawnForeground: async () => 0,
    openBrowser: (url: string) => void opened.push(url),
    ...(pane ? { openPane: async (code: string | undefined) => (panes.push(code), pane) } : {}),
    alive: () => false,
    kill: () => false,
    sleep: async () => {},
    out: (l: string) => void out.push(l),
    err: (l: string) => void out.push(l),
  } as UpDeps;
  return { deps, opened, panes, out };
}

test("up and open: the pane instead of the browser, one line saying so; --web and a pane that cannot open use the browser", async () => {
  const ok = upDeps({ opened: true });
  await runUp(parseUpArgs(["--code", "ab12cd34"], {}, "open", "/h"), ok.deps);
  assert.deepEqual(ok.opened, []);
  assert.deepEqual(ok.panes, ["AB12CD34"]);
  assert.ok(ok.out.includes("  Pane    opened beside this terminal; `tandem-mcp open --web AB12CD34` opens the web page"), ok.out.join("\n"));
  assert.ok(ok.out.some((l) => /Board {3}http:\/\/127\.0\.0\.1:7891\/c\/AB12CD34/.test(l)), "the board URL is still printed");

  const web = upDeps({ opened: true });
  await runUp(parseUpArgs(["--web"], {}, "up", "/h"), web.deps);
  assert.deepEqual(web.panes, []);
  assert.deepEqual(web.opened, ["http://127.0.0.1:7891/"]);

  const cannot = upDeps({ opened: false, reason: "Apple Terminal has no splits" });
  await runUp(parseUpArgs([], {}, "up", "/h"), cannot.deps);
  assert.deepEqual(cannot.opened, ["http://127.0.0.1:7891/"]);
  assert.ok(!cannot.out.some((l) => l.includes("Pane")));

  const none = upDeps({ opened: true });
  await runUp(parseUpArgs(["--no-open"], {}, "up", "/h"), none.deps);
  assert.deepEqual([none.panes, none.opened], [[], []]);
});

test("openPaneFromCli: not from a terminal, or with the off switch, opens nothing", async () => {
  const r = recorder();
  const common = { platform: "darwin" as const, cwd: "/work/cli", self: SELF, exec: r.exec, folderOf: (d: string) => d };
  assert.deepEqual(await openPaneFromCli({ ...common, env: GHOSTTY, interactive: false }), { opened: false, reason: "not run from a terminal" });
  assert.match(((await openPaneFromCli({ ...common, env: { ...GHOSTTY, TANDEM_PANE_AUTO: "0" }, interactive: true })) as { reason: string }).reason, /off/);
  assert.equal(r.calls.length, 0);
  assert.deepEqual(await openPaneFromCli({ ...common, env: { TMUX: "/t,1,0" }, interactive: true }), { opened: true });
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["list-panes", "split-window"]);
  assert.ok(r.calls[1].args.at(-1)!.includes(" pane # "), "no --code: the folder's board or home");
});
