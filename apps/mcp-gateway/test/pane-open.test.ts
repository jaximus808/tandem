/**
 * `tandem-mcp pane --open`: every command goes through a recording `exec`, so
 * no tmux pane or Ghostty split is ever opened by these tests.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";

import { paneHelp, parsePaneArgs, PaneUsageError } from "../src/pane/index.js";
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
    { cmd: "tmux", args: ["list-panes", "-t", "%3", "-F", "#{pane_id}\t#{pane_start_command}"] },
    {
      cmd: "tmux",
      args: ["split-window", "-h", "-d", "-l", "38%", "-t", "%3", "-c", OPEN_DIR, `${OPEN_CMD} # ${TMUX_PANE_MARKER}`],
    },
  ]);
  assert.deepEqual(errs, [], "nothing printed on success");
});

test("tmux: no second split when a pane --open started is already in the window", async () => {
  const listed = `%3\t-zsh\n%4\t"/usr/local/bin/node '/opt/tandem mcp/dist/index.js' pane # ${TMUX_PANE_MARKER}"\n`;
  const { calls, errs, deps } = openRig(TMUX_ENV, "darwin", () => ({ code: 0, stdout: listed, stderr: "" }));
  assert.equal(await runPaneOpen(OPEN_PASS, deps), 0);
  assert.deepEqual(calls.map((c) => c.args[0]), ["list-panes"]);
  assert.deepEqual(errs, []);

  // Some other node program in the window is not the pane.
  const other = openRig(TMUX_ENV, "darwin", () => ({ code: 0, stdout: "%3\t-zsh\n%4\tnode server.js pane\n", stderr: "" }));
  await runPaneOpen(OPEN_PASS, other.deps);
  assert.deepEqual(other.calls.map((c) => c.args[0]), ["list-panes", "split-window"]);

  // A pane started by hand in the window (a live pane on one of its pane ids) is not doubled either.
  const hand = openRig(TMUX_ENV, "darwin", () => ({ code: 0, stdout: "%3\t-zsh\n%4\tnode /x/index.js pane\n", stderr: "" }));
  await runPaneOpen(OPEN_PASS, { ...hand.deps, panes: [{ pid: 4141, terminal: { kind: "tmux", id: "%4" } }] });
  assert.deepEqual(hand.calls.map((c) => c.args[0]), ["list-panes"]);
});

test("--open tells the pane which terminal it was opened beside; the line for the owner to run names none", async () => {
  const { calls, deps } = openRig(TMUX_ENV, "darwin");
  await runPaneOpen(OPEN_PASS, { ...deps, beside: "tmux:%3" });
  assert.equal(calls[1].args.at(-1), `${OPEN_CMD} --beside tmux:%3 # ${TMUX_PANE_MARKER}`);
  assert.equal(parsePaneArgs(["--beside", "tmux:%3"]).beside, "tmux:%3");
  assert.equal(parsePaneArgs(["--beside=ghostty:0x3f0c", "--code", "AB12CD34"]).beside, "ghostty:0x3f0c");
  assert.ok(!paneHelp().includes("--beside"), "the opener sets it: it is not in --help");

  const plain = openRig({ TERM_PROGRAM: "Apple_Terminal" }, "darwin");
  await runPaneOpen(OPEN_PASS, { ...plain.deps, beside: "x:1" });
  assert.ok(plain.errs[0].endsWith(`&& ${OPEN_CMD}`), plain.errs[0]);
});

/** `ps -o tty=,ppid=` for a process on ttys004. */
const PS_ON_TTY = (c: Call): OpenRan | null => (c.cmd === "ps" ? { code: 0, stdout: "ttys004   4242\n", stderr: "" } : null);

test("Ghostty on macOS: finds the agent's own terminal by its tty, splits it right, starts in the cwd and types the command", async () => {
  const { calls, errs, deps } = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", (c) => PS_ON_TTY(c) ?? { code: 0, stdout: "", stderr: "" });
  assert.equal(await runPaneOpen({ code: "AB CD", quiet: true, interval: 5 }, deps), 0);
  assert.deepEqual(calls.map((c) => c.cmd), ["ps", "osascript"]);
  assert.deepEqual(calls[0].args, ["-o", "tty=,ppid=", "-p", String(process.pid)]);
  assert.equal(calls[1].args[0], "-e");
  const script = calls[1].args[1];
  const typed = `cd '/Users/jaxon/my "odd" proj'\\''ect' && exec ${OPEN_CMD} --code 'AB CD' --quiet --interval 5`;
  const apple = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  assert.ok(script.includes(`set initial working directory of cfg to "/Users/jaxon/my \\"odd\\" proj'ect"`), script);
  assert.ok(script.includes(`set initial input of cfg to ${apple(typed)} & linefeed`), script);
  assert.ok(script.includes(`if ttysHere contains "/dev/ttys004" then`), "the agent's terminal is the one on its tty");
  assert.ok(script.includes(`set agentTerm to terminal id agentId`), script);
  assert.ok(script.includes(`split agentTerm direction right with configuration cfg`));
  assert.ok(!/focused terminal of tabNow|set agentTerm to focused terminal/.test(script), "never the terminal that happens to be in front");
  assert.ok(script.includes(`if (item j of namesHere) is "tandem pane" then return "already open " & ttyJ`), "a second --open in the agent's tab does nothing");
  assert.ok(script.includes(`if agentId is "" then return "no terminal"`), script);
  assert.ok(
    script.trim().endsWith(`focus agentTerm\n  if frontId is not "" and frontId is not agentId then focus (terminal id frontId)\nend tell`),
    "focus goes back to the agent in its tab, then to where the owner was"
  );
  assert.deepEqual(errs, []);
});

test("Ghostty: the tty is taken from a parent when this process has none", async () => {
  const { calls, deps } = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", (c) => {
    if (c.cmd !== "ps") return { code: 0, stdout: "", stderr: "" };
    return c.args[3] === String(process.pid) ? { code: 0, stdout: "??        777\n", stderr: "" } : { code: 0, stdout: "ttys012     1\n", stderr: "" };
  });
  assert.equal(await runPaneOpen(OPEN_PASS, deps), 0);
  assert.deepEqual(calls.map((c) => `${c.cmd} ${c.cmd === "ps" ? c.args[3] : ""}`.trim()), [`ps ${process.pid}`, "ps 777", "osascript"]);
  assert.ok(calls[2].args[1].includes(`if ttysHere contains "/dev/ttys012" then`));
});

test("Ghostty: no tty anywhere, or no terminal on it: nothing is split, and the line says why", async () => {
  const none = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", () => ({ code: 0, stdout: "??          1\n", stderr: "" }));
  assert.equal(await runPaneOpen(OPEN_PASS, none.deps), 0);
  assert.deepEqual(none.calls.map((c) => c.cmd), ["ps"], "the terminal in front is never split as a fallback");
  assert.equal(none.errs.length, 1);
  assert.match(none.errs[0], /could not tell which Ghostty terminal this session runs in.*&& \/usr\/local\/bin\/node/);

  const gone = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", (c) => PS_ON_TTY(c) ?? { code: 0, stdout: "no terminal\n", stderr: "" });
  assert.equal(await runPaneOpen(OPEN_PASS, gone.deps), 0);
  assert.equal(gone.errs.length, 1);
  assert.match(gone.errs[0], /no Ghostty terminal is on \/dev\/ttys004/);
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

  const refused = openRig({ TERM_PROGRAM: "ghostty" }, "darwin", (c) => PS_ON_TTY(c) ?? { code: 1, stdout: "", stderr: "execution error: Not authorized (-1743)\n" });
  assert.equal(await runPaneOpen(OPEN_PASS, refused.deps), 0);
  assert.equal(refused.errs.length, 1);
  assert.match(refused.errs[0], /osascript.*Not authorized.*&& \/usr\/local\/bin\/node/);
});

test("--open with --once or --line is a usage error", () => {
  assert.equal(parsePaneArgs(["--open", "--quiet"]).open, true);
  assert.throws(() => parsePaneArgs(["--open", "--once"]), PaneUsageError);
  assert.throws(() => parsePaneArgs(["--line", "--open"]), PaneUsageError);
});
