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
  allLivePanes,
  announcePane,
  besideKey,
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
  ghosttyScript,
  openBeside,
  tmuxPaneThere,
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
  const r = recorder((c) => (c.cmd === "ps" ? { code: 0, stdout: "ttys004  4242\n", stderr: "" } : { code: 0, stdout: "already open /dev/ttys009\n", stderr: "" }));
  assert.deepEqual(await openBeside("ghostty", { env: GHOSTTY, cwd: "/w", command: CMD, exec: r.exec }), { opened: false, already: true, terminal: "ghostty" });
  assert.deepEqual(r.calls.map((c) => c.cmd), ["ps", "osascript"]);
});

test("Ghostty: only the agent's own tab is looked in; a live pane on one of its terminals counts, whoever started it, and is named by pid", async () => {
  // The script: within the tab that holds the agent's tty, a titled split or a terminal on a live pane's tty.
  const script = ghosttyScript("/w", CMD, "/dev/ttys035", ["/dev/ttys016", "/dev/ttys013"]);
  const tab = script.slice(script.indexOf(`if ttysHere contains "/dev/ttys035" then`), script.indexOf(`set idLists`));
  assert.ok(tab.includes(`if (item j of namesHere) is "tandem pane" then return "already open " & ttyJ`), script);
  assert.ok(tab.includes(`if {"/dev/ttys016", "/dev/ttys013"} contains ttyJ then return "already open " & ttyJ`), "both checks sit inside the agent's tab");
  assert.ok(!ghosttyScript("/w", CMD, "/dev/ttys035").includes("} contains ttyJ"), "no live panes: only the title is looked for");

  // Two live panes, on ttys016 and ttys013. The terminal answers that ttys013 is in the agent's tab.
  const panes = [
    { pid: 22962, terminal: { kind: "ghostty", id: "0x79" } },
    { pid: 48388, terminal: { kind: "ghostty", id: "0xcd" } },
  ];
  const r = recorder((c) => {
    if (c.cmd === "osascript") return { code: 0, stdout: "already open /dev/ttys013\n", stderr: "" };
    return c.args[1] === "pid=,tty=" ? { code: 1, stdout: "22962 ttys016\n48388 ttys013 \n", stderr: "" } : { code: 0, stdout: "ttys035  4242\n", stderr: "" };
  });
  assert.deepEqual(await openBeside("ghostty", { env: GHOSTTY, cwd: "/w", command: CMD, exec: r.exec, panes }), { opened: false, already: true, terminal: "ghostty", pid: 48388 });
  assert.deepEqual(r.calls.map((c) => c.cmd), ["ps", "ps", "osascript"]);
  assert.deepEqual(r.calls[1].args, ["-o", "pid=,tty=", "-p", "22962,48388"]);
  assert.ok(r.calls[2].args[1].includes(`if {"/dev/ttys016", "/dev/ttys013"} contains ttyJ`));

  // Panes in other tabs only: the terminal finds none in the agent's tab, so it splits.
  const other = recorder((c) => (c.cmd === "osascript" ? { code: 0, stdout: "", stderr: "" } : c.args[1] === "pid=,tty=" ? { code: 0, stdout: "22962 ttys016\n", stderr: "" } : { code: 0, stdout: "ttys035  4242\n", stderr: "" }));
  assert.deepEqual(await openBeside("ghostty", { env: GHOSTTY, cwd: "/w", command: CMD, exec: other.exec, panes: [panes[0]] }), { opened: true, terminal: "ghostty" });
});

test("tmux: a pane in the agent's window is one --open started, or a live pane on one of the window's pane ids", () => {
  const live = [{ pid: 77, terminal: { kind: "tmux", id: "%9" } }, { pid: 78, terminal: { kind: "ghostty", id: "%4" } }];
  assert.equal(tmuxPaneThere("%3\t-zsh\n%4\tnode server.js pane\n", live), null, "another terminal's id is not a tmux pane");
  assert.deepEqual(tmuxPaneThere("%3\t-zsh\n%9\tnode /x/index.js pane\n", live), { pid: 77 });
  assert.deepEqual(tmuxPaneThere(`%3\t-zsh\n%5\t"node /x/index.js pane # tandem-pane-open"\n`, live), {});
  assert.equal(tmuxPaneThere("%3\t-zsh\n", []), null);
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
  assert.equal("beside" in written, false, "a pane started by hand names no terminal it was opened beside");
  assert.ok(allLivePanes(process.env).some((p) => p.folder === folder), "every live pane is listed, whatever its folder");
  leave();
  assert.equal(fs.existsSync(file), false);

  const stale = path.join(panesDir(process.env), `${folderKey(folder)}-999999.json`);
  fs.writeFileSync(stale, JSON.stringify({ pid: 999999, folder, cwd: folder, code: null, terminal: { kind: "ghostty", id: null }, startedAt: "" }));
  assert.equal(livePanes(folder, process.env, () => false).length, 0);
  assert.equal(fs.existsSync(stale), false, "the stale file is removed");
});

// ── the host: once, already there, two sessions ──────────────────────────────

/** A host whose session runs in the tmux pane `pane`: its terminal's key is `tmux:<pane>`. */
function host(folder: string, r = recorder(), over: Partial<Parameters<typeof createPaneHost>[0]> = {}, pane = "%3") {
  const h = createPaneHost({
    env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: pane, TANDEM_PANE_AUTO: undefined, CI: undefined, SSH_CONNECTION: undefined, SSH_TTY: undefined, SSH_CLIENT: undefined },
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
  // The pane is told which terminal it was opened beside: the session's own.
  assert.ok(r.calls[1].args.at(-1)!.startsWith(`${CMD} --beside tmux:%3 #`), r.calls[1].args.at(-1));
  assert.equal(h.showing(), true, "being opened");

  // The pane starts (its presence replaces the opening claim): it is the one beside this session.
  const leave = announcePane({ folder: "/work/once", cwd: "/work/once", beside: "tmux:%3", env: process.env });
  assert.equal(h.showing(), true);
  assert.deepEqual(h.onConnect({ code: "AB12CD34", worker: false }).status, { opened: false, already: true });
  // Then the owner closes it: the next connect does not reopen it.
  leave();
  assert.equal(h.showing(), false);
  const again = h.onConnect({ code: "AB12CD34", worker: false });
  assert.match((again.status as { reason: string }).reason, /was closed/);
  assert.equal(r.calls.length, 2);
});

test("host: a pane for the same folder in another tab does not count; each session's terminal gets its own pane", async () => {
  const folder = "/work/shared";
  // Two panes are live for this folder already: one started by hand somewhere, one opened beside another session.
  const byHand = announcePane({ folder, cwd: folder, env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: "%40" }, pid: process.pid });
  const others = announcePane({ folder, cwd: folder, beside: "tmux:%41", env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: "%42" }, pid: process.ppid });
  assert.equal(livePanes(folder, process.env).length, 2);

  // This session's window (list-panes) holds neither: it is not told a pane is beside it, and one is opened.
  const { h, r } = host(folder, recorder((c) => (c.args[0] === "list-panes" ? { code: 0, stdout: "%50\t-zsh\n", stderr: "" } : { code: 0, stdout: "", stderr: "" })), {}, "%50");
  assert.equal(h.showing(), false, "a pane in another tab is not beside this session");
  const s = h.onConnect({ code: "AB12CD34", worker: false });
  assert.deepEqual(s.status, { opened: true, terminal: "tmux" });
  assert.deepEqual(await s.done, { opened: true, terminal: "tmux" });
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["list-panes", "split-window"]);
  assert.ok(r.calls[1].args.at(-1)!.includes("--beside tmux:%50 #"));

  // Two sessions in one folder, each in its own terminal, at the same moment: two panes.
  const a = host("/work/two", recorder(), {}, "%60");
  const b = host("/work/two", recorder(), {}, "%61");
  const one = a.h.onConnect({ code: "AB12CD34", worker: false });
  const two = b.h.onConnect({ code: "AB12CD34", worker: false });
  assert.deepEqual([one.status.opened, two.status.opened], [true, true]);
  await Promise.all([one.done, two.done]);
  assert.ok(a.r.calls[1].args.at(-1)!.includes("--beside tmux:%60 #") && b.r.calls[1].args.at(-1)!.includes("--beside tmux:%61 #"));
  byHand();
  others();
});

test("host: a pane beside this session means none is opened: one opened there before, one being opened, or one found in its window", async () => {
  // Opened beside this terminal by an earlier session (the agent CLI was restarted in the same tab).
  const mine = announcePane({ folder: "/work/any", cwd: "/work/any", beside: "tmux:%70", env: process.env });
  const kept = host("/work/kept", recorder(), {}, "%70");
  assert.deepEqual(kept.h.onConnect({ code: "AB12CD34", worker: false }).status, { opened: false, already: true });
  assert.equal(kept.r.calls.length, 0);
  assert.equal(kept.h.showing(), true);
  mine();
  assert.equal(kept.h.showing(), false);

  // Two MCP servers in one terminal connecting at once open one pane.
  const a = host("/work/pair", recorder(), {}, "%71");
  const b = host("/work/pair-b", recorder(), {}, "%71");
  const one = a.h.onConnect({ code: "AB12CD34", worker: false });
  const two = b.h.onConnect({ code: "AB12CD34", worker: false });
  assert.equal(one.status.opened, true);
  assert.deepEqual(two.status, { opened: false, already: true }, "the second sees the first one opening beside the same terminal");
  await one.done;
  assert.equal(b.r.calls.length, 0);

  // A pane the owner started by hand in this session's window: the terminal finds it by its pane id, and it counts while it runs.
  const hand = announcePane({ folder: "/work/else", cwd: "/work/else", env: { ...process.env, TMUX: "/t,1,0", TMUX_PANE: "%81" } });
  const seen = host("/work/hand", recorder((c) => (c.args[0] === "list-panes" ? { code: 0, stdout: "%80\t-zsh\n%81\tnode /x/index.js pane\n", stderr: "" } : { code: 0, stdout: "", stderr: "" })), {}, "%80");
  const s = seen.h.onConnect({ code: "AB12CD34", worker: false });
  assert.deepEqual(await s.done, { opened: false, already: true });
  assert.deepEqual(seen.r.calls.map((c) => c.args[0]), ["list-panes"], "no second pane in the window");
  assert.equal(seen.h.showing(), true);
  assert.deepEqual(seen.h.onConnect({ code: "AB12CD34", worker: false }).status, { opened: false, already: true });
  hand();
});

test("besideKey: the terminal a process runs in, from its environment; null when the terminal gives no id", () => {
  assert.equal(besideKey({ TMUX: "/t,1,0", TMUX_PANE: "%3", TERM_PROGRAM: "ghostty", GHOSTTY_SURFACE_ID: "0x3f0c" }), "tmux:%3");
  assert.equal(besideKey({ TERM_PROGRAM: "ghostty", GHOSTTY_SURFACE_ID: "0x3f0c" }), "ghostty:0x3f0c");
  assert.equal(besideKey({ WEZTERM_PANE: "7" }), "wezterm:7");
  assert.equal(besideKey({ TERM_PROGRAM: "ghostty" }), null);
  assert.equal(besideKey({ TERM_PROGRAM: "Apple_Terminal" }), null);
});

test("host: a failed open is reported on done, logged, and frees the folder", async () => {
  const lines: string[] = [];
  const { h } = host("/work/fails", recorder(() => ({ code: 1, stdout: "", stderr: "no server running" })), { log: (l) => lines.push(l) }, "%90");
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
  const there = upDeps({ opened: false, already: true });
  await runUp(parseUpArgs(["--code", "ab12cd34"], {}, "open", "/h"), there.deps);
  assert.ok(there.out.includes("  Pane    already open beside this terminal; `tandem-mcp open --web AB12CD34` opens the web page"), there.out.join("\n"));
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

  // A pane for this folder in another terminal does not stop it; one beside this terminal does.
  const env = { TANDEM_DATA_DIR: DATA, TMUX: "/t,1,0", TMUX_PANE: "%95" };
  const elsewhere = announcePane({ folder: "/work/cli", cwd: "/work/cli", beside: "tmux:%96", env: process.env });
  const again = recorder();
  assert.deepEqual(await openPaneFromCli({ ...common, exec: again.exec, env, interactive: true }), { opened: true });
  assert.ok(again.calls[1].args.at(-1)!.includes(" pane --beside tmux:%95 # "), again.calls[1].args.at(-1));
  const here = announcePane({ folder: "/work/other", cwd: "/work/other", beside: "tmux:%95", env: process.env });
  const none = recorder();
  assert.deepEqual(await openPaneFromCli({ ...common, exec: none.exec, env, interactive: true }), { opened: false, already: true });
  assert.equal(none.calls.length, 0);
  elsewhere();
  here();
});
