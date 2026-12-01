/**
 * `tandem-mcp pane --open`: every command goes through a recording `exec`, so
 * no tmux pane or Ghostty split is ever opened by these tests.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";

import { parsePaneArgs, PaneUsageError } from "../src/pane/index.js";
import { runPaneOpen, TMUX_PANE_MARKER, type OpenDeps, type OpenRan } from "../src/pane/open.js";

/** A directory with a space, a single quote and a double quote in it. */
const OPEN_DIR = `/Users/jaxon/my "odd" proj'ect`;
const OPEN_SELF = ["/usr/local/bin/node", "/opt/tandem mcp/dist/index.js"];
const OPEN_PASS = { quiet: false, interval: 2 };
/** OPEN_SELF + pane, shell-quoted. */
const OPEN_CMD = `/usr/local/bin/node '/opt/tandem mcp/dist/index.js' pane`;

type Call = { cmd: string; args: string[] };

function openRig(env: Record<string, string>, platform: NodeJS.Platform, reply: (c: Call) => OpenRan | Error = () => ({ code: 0, stdout: "", stderr: "" })) {
  const calls: Call[] = [];
  const errs: string[] = [];
  const deps: OpenDeps = {
    env,
    cwd: OPEN_DIR,
    platform,
    self: OPEN_SELF,
    stderr: (l) => errs.push(l),
    exec: async (cmd, args, opts) => {
      assert.equal(opts.cwd, OPEN_DIR);
      assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= 1500, "every command has a short timeout");
      calls.push({ cmd, args });
      const r = reply({ cmd, args });
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { calls, errs, deps };
}

const TMUX_ENV = { TMUX: "/private/tmp/tmux-501/default,4242,0", TMUX_PANE: "%3", TERM_PROGRAM: "ghostty" };

test("tmux: splits the agent's pane to the right, in the cwd, focus kept, and wins over Ghostty", async () => {
  const { calls, errs, deps } = openRig(TMUX_ENV, "darwin");
  assert.equal(await runPaneOpen(OPEN_PASS, deps), 0);
  assert.deepEqual(calls, [
    { cmd: "tmux", args: ["list-panes", "-t", "%3", "-F", "#{pane_start_command}"] },
    {
      cmd: "tmux",
      args: ["split-window", "-h", "-d", "-l", "38%", "-t", "%3", "-c", OPEN_DIR, `${OPEN_CMD} # ${TMUX_PANE_MARKER}`],
    },
  ]);
  assert.deepEqual(errs, [], "nothing printed on success");
});

test("tmux: no second split when a pane --open started is already in the window", async () => {
  const listed = `-zsh\n"/usr/local/bin/node '/opt/tandem mcp/dist/index.js' pane # ${TMUX_PANE_MARKER}"\n`;
  const { calls, errs, deps } = openRig(TMUX_ENV, "darwin", () => ({ code: 0, stdout: listed, stderr: "" }));
  assert.equal(await runPaneOpen(OPEN_PASS, deps), 0);
  assert.deepEqual(calls.map((c) => c.args[0]), ["list-panes"]);
  assert.deepEqual(errs, []);

  // Some other node program in the window is not the pane.
  const other = openRig(TMUX_ENV, "darwin", () => ({ code: 0, stdout: "node server.js pane\n", stderr: "" }));
  await runPaneOpen(OPEN_PASS, other.deps);
  assert.deepEqual(other.calls.map((c) => c.args[0]), ["list-panes", "split-window"]);
});

test("Ghostty on macOS: one osascript that splits right, starts in the cwd and types the command", async () => {
  const { calls, errs, deps } = openRig({ TERM_PROGRAM: "ghostty" }, "darwin");
  assert.equal(await runPaneOpen({ code: "AB CD", quiet: true, interval: 5 }, deps), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "osascript");
  assert.equal(calls[0].args[0], "-e");
  const script = calls[0].args[1];
  const typed = `cd '/Users/jaxon/my "odd" proj'\\''ect' && exec ${OPEN_CMD} --code 'AB CD' --quiet --interval 5`;
  const apple = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  assert.ok(script.includes(`set initial working directory of cfg to "/Users/jaxon/my \\"odd\\" proj'ect"`), script);
  assert.ok(script.includes(`set initial input of cfg to ${apple(typed)} & linefeed`), script);
  assert.ok(script.includes(`split agentTerm direction right with configuration cfg`));
  assert.ok(script.includes(`if name override of x is "tandem pane" then return "already open"`), "a second --open in the tab does nothing");
  assert.ok(script.trim().endsWith(`focus agentTerm\nend tell`), "focus goes back to the agent");
  assert.deepEqual(errs, []);
});

test("a plain terminal (or Ghostty off macOS): no command run, one hint line", async () => {
  for (const [env, platform] of [[{ TERM_PROGRAM: "Apple_Terminal" }, "darwin"], [{ TERM_PROGRAM: "ghostty" }, "linux"]] as const) {
    const { calls, errs, deps } = openRig(env, platform);
    assert.equal(await runPaneOpen(OPEN_PASS, deps), 0);
    assert.deepEqual(calls, []);
    assert.deepEqual(errs, [`tandem pane: run this in a terminal beside the agent: cd '/Users/jaxon/my "odd" proj'\\''ect' && ${OPEN_CMD}`]);
  }
});

test("exec throwing or a command failing: exit 0 and one stderr line carrying the hint", async () => {
  const thrown = openRig(TMUX_ENV, "darwin", () => new Error("spawn tmux ENOENT"));
  assert.equal(await runPaneOpen(OPEN_PASS, thrown.deps), 0);
  assert.equal(thrown.errs.length, 1);
  assert.match(thrown.errs[0], /spawn tmux ENOENT/);
  assert.ok(thrown.errs[0].endsWith(`&& ${OPEN_CMD}`), thrown.errs[0]);

  const refused = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", () => ({ code: 1, stdout: "", stderr: "execution error: Not authorized (-1743)\n" }));
  assert.equal(await runPaneOpen(OPEN_PASS, refused.deps), 0);
  assert.equal(refused.errs.length, 1);
  assert.match(refused.errs[0], /osascript.*Not authorized.*&& \/usr\/local\/bin\/node/);
});

test("--open with --once or --line is a usage error", () => {
  assert.equal(parsePaneArgs(["--open", "--quiet"]).open, true);
  assert.throws(() => parsePaneArgs(["--open", "--once"]), PaneUsageError);
  assert.throws(() => parsePaneArgs(["--line", "--open"]), PaneUsageError);
});
