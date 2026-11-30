/**
 * `tandem-mcp pane --open`: put the pane beside the agent's session.
 *
 *   inside tmux ($TMUX set)        tmux split-window to the right, focus stays put
 *   Ghostty on macOS               osascript: split the focused terminal to the right
 *   anywhere else                  one line on stderr with the command to run
 *
 * tmux wins when both apply (tmux inside Ghostty). It is meant for a
 * session-start hook, so it decides from the environment alone (a hook has no
 * TTY), never waits on the pane it opens, gives every command a short timeout,
 * prints nothing when it worked and one line on stderr when it did not, and
 * always returns 0. Usage errors are caught earlier, by parsePaneArgs.
 *
 * Every command goes through the injected `exec`, so the tests record what
 * would run instead of running it. The opened pane's environment is left alone:
 * tmux gives a new pane the tmux server's environment and Ghostty gives a new
 * split its own, neither the agent's.
 */
import { spawn } from "node:child_process";

type Env = Record<string, string | undefined>;

export type OpenRan = { code: number; stdout: string; stderr: string };
export type OpenExec = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => Promise<OpenRan>;

export type OpenDeps = {
  env: Env;
  /** The directory the pane starts in: where `--open` ran, so it finds the same .mcp.json. */
  cwd: string;
  platform: NodeJS.Platform;
  exec: OpenExec;
  /** How to start this program again: [process.execPath, process.argv[1]], or ["tandem-mcp"]. */
  self: string[];
  stderr: (line: string) => void;
};

export type OpenPassThrough = { code?: string; quiet: boolean; interval: number };

/**
 * In tmux the pane command ends with this shell comment, so `tmux list-panes`
 * can tell a pane `--open` started from any other node process, however tmux
 * quotes the start command back.
 */
export const TMUX_PANE_MARKER = "tandem-pane-open";
/** In Ghostty the opened split is titled this, which the next `--open` looks for. */
export const GHOSTTY_PANE_TITLE = "tandem pane";

const TMUX_BUDGET_MS = 1000;
/** osascript takes a few hundred ms to start and load the dictionary on its own. */
const GHOSTTY_TIMEOUT_MS = 1500;

/** One word for a POSIX shell: bare when that is safe, else single-quoted. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The shell test that `self` is still there: node and its script, or a command on PATH. */
export function programThere(self: string[]): string {
  return self.length >= 2
    ? `[ -x ${shellQuote(self[0])} ] && [ -f ${shellQuote(self[1])} ]`
    : `command -v ${shellQuote(self[0])} >/dev/null 2>&1`;
}

/** `self` and `args` as one shell command line. */
export const shellLine = (self: string[], args: string[]) => [...self, ...args].map(shellQuote).join(" ");

/** An AppleScript string literal. */
export function appleString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The pane command line, `--code`, `--quiet` and `--interval` carried over. */
export function paneCommand(self: string[], pass: OpenPassThrough): string {
  const words = [...self, "pane"];
  if (pass.code) words.push("--code", pass.code);
  if (pass.quiet) words.push("--quiet");
  if (pass.interval !== 2) words.push("--interval", String(pass.interval));
  return words.map(shellQuote).join(" ");
}

/** What the owner runs himself, when nothing could be opened. */
export const openHint = (cwd: string, command: string) =>
  `tandem pane: run this in a terminal beside the agent: cd ${shellQuote(cwd)} && ${command}`;

/** The tmux split: right of the agent's pane, 38% wide, focus left where it was. */
export function tmuxSplitArgs(env: Env, cwd: string, command: string): string[] {
  const target = env.TMUX_PANE?.trim() ? ["-t", env.TMUX_PANE.trim()] : [];
  // `-l 38%` needs tmux 3.1 or later; older tmux only knew `-p 38`.
  return ["split-window", "-h", "-d", "-l", "38%", ...target, "-c", cwd, `${command} # ${TMUX_PANE_MARKER}`];
}

/** Every pane of the agent's window, by the command it was started with. */
export function tmuxListArgs(env: Env): string[] {
  const target = env.TMUX_PANE?.trim() ? ["-t", env.TMUX_PANE.trim()] : [];
  return ["list-panes", ...target, "-F", "#{pane_start_command}"];
}

/**
 * The Ghostty script (its 1.3+ AppleScript dictionary, a preview API): unless
 * a split titled GHOSTTY_PANE_TITLE is already in this tab, split the focused
 * terminal to the right, start it in `cwd`, type the command (exec'd, so the
 * split closes with the pane), title it, and give focus back to the agent.
 */
export function ghosttyScript(cwd: string, command: string): string {
  const typed = `cd ${shellQuote(cwd)} && exec ${command}`;
  return [
    `tell application "Ghostty"`,
    `  set tabNow to selected tab of front window`,
    `  repeat with x in terminals of tabNow`,
    `    if name override of x is ${appleString(GHOSTTY_PANE_TITLE)} then return "already open"`,
    `  end repeat`,
    `  set agentTerm to focused terminal of tabNow`,
    `  set cfg to new surface configuration`,
    `  set initial working directory of cfg to ${appleString(cwd)}`,
    `  set initial input of cfg to ${appleString(typed)} & linefeed`,
    `  set paneTerm to split agentTerm direction right with configuration cfg`,
    `  set name override of paneTerm to ${appleString(GHOSTTY_PANE_TITLE)}`,
    `  focus agentTerm`,
    `end tell`,
  ].join("\n");
}

const why = (r: OpenRan) => (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).replace(/\s+/g, " ");

/** `pane --open`. Always 0. */
export async function runPaneOpen(pass: OpenPassThrough, deps: OpenDeps): Promise<number> {
  const { env, cwd, exec } = deps;
  const command = paneCommand(deps.self, pass);
  const hint = openHint(cwd, command);
  const fail = (step: string, detail: string) => deps.stderr(`tandem pane --open: ${step} failed (${detail}); ${hint.replace(/^tandem pane: /, "")}`);

  try {
    if (env.TMUX?.trim()) {
      const deadline = Date.now() + TMUX_BUDGET_MS;
      const left = () => Math.max(100, deadline - Date.now());
      const listed = await exec("tmux", tmuxListArgs(env), { cwd, timeoutMs: left() });
      if (listed.code !== 0) fail("tmux list-panes", why(listed));
      else if (!listed.stdout.includes(TMUX_PANE_MARKER)) {
        const split = await exec("tmux", tmuxSplitArgs(env, cwd, command), { cwd, timeoutMs: left() });
        if (split.code !== 0) fail("tmux split-window", why(split));
      }
      return 0;
    }
    if (deps.platform === "darwin" && env.TERM_PROGRAM?.trim().toLowerCase() === "ghostty") {
      const ran = await exec("osascript", ["-e", ghosttyScript(cwd, command)], { cwd, timeoutMs: GHOSTTY_TIMEOUT_MS });
      if (ran.code !== 0) fail("Ghostty split (osascript)", why(ran));
      return 0;
    }
    deps.stderr(hint);
  } catch (e) {
    fail("opening the pane", e instanceof Error ? e.message : String(e));
  }
  return 0;
}

/** The real exec: no shell, no stdin, killed at the timeout. Never throws. */
export const spawnExec: OpenExec = (cmd, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: 127, stdout, stderr: String(e) });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? 1), stdout, stderr: timedOut ? `${stderr} (timed out after ${opts.timeoutMs}ms)` : stderr });
    });
  });

/** How this process was started, to start the pane the same way. */
export function selfCommand(execPath: string = process.execPath, script: string | undefined = process.argv[1]): string[] {
  return script ? [execPath, script] : ["tandem-mcp"];
}
