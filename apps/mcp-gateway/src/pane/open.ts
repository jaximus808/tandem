/**
 * `tandem-mcp pane --open`: put the pane beside the agent's session.
 *
 *   inside tmux ($TMUX set)        tmux split-window to the right, focus stays put
 *   inside Zellij ($ZELLIJ set)    zellij run --direction right --no-focus
 *   WezTerm ($WEZTERM_PANE)        wezterm cli split-pane --right, then focus back
 *   kitty ($KITTY_WINDOW_ID)       kitty @ launch --location=vsplit --keep-focus (remote control on)
 *   iTerm2 on macOS                osascript: split the session vertically, select it again
 *   Ghostty on macOS               osascript: split the terminal on the agent's tty to the right
 *   anywhere else                  one line on stderr with the command to run
 *
 * A multiplexer wins over the emulator it runs in (tmux inside Ghostty).
 * detectTerminal says which applies; openBeside drives it. The pane's
 * automatic open on an agent's connect (auto.ts) uses the same two. It is meant for a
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
  /** The terminal `--open` ran in (auto.ts besideKey): the opened pane records it. */
  beside?: string;
  /** The panes running now (auto.ts allLivePanes), so one started by hand in this tab or window is found. */
  panes?: LivePane[];
};

export type OpenPassThrough = {
  code?: string;
  quiet: boolean;
  interval: number;
  /** The terminal the pane is opened beside (auto.ts besideKey), written to its presence file. */
  beside?: string;
};

/** A live pane, as far as the duplicate check needs it: its process and the terminal it said it runs in. */
export type LivePane = { pid: number; terminal: { kind: string; id: string | null } };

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
/** `ps` on one pid answers in a few ms. */
const PS_TIMEOUT_MS = 400;
/** WezTerm, kitty and Zellij answer over a local socket. */
const OTHER_TIMEOUT_MS = 1500;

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

/** The pane command line, `--code`, `--quiet` and `--interval` carried over, and `--beside` when the opener's terminal is known. */
export function paneCommand(self: string[], pass: OpenPassThrough): string {
  const words = [...self, "pane"];
  if (pass.code) words.push("--code", pass.code);
  if (pass.quiet) words.push("--quiet");
  if (pass.interval !== 2) words.push("--interval", String(pass.interval));
  if (pass.beside) words.push("--beside", pass.beside);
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

/** Every pane of the agent's window: its id, a tab, and the command it was started with. */
export function tmuxListArgs(env: Env): string[] {
  const target = env.TMUX_PANE?.trim() ? ["-t", env.TMUX_PANE.trim()] : [];
  return ["list-panes", ...target, "-F", "#{pane_id}\t#{pane_start_command}"];
}

/**
 * The Tandem pane in the agent's tmux window, from `list-panes`: one `--open`
 * started (its command carries the marker), or a live pane whose presence
 * file names one of the window's pane ids. Null when there is none.
 */
export function tmuxPaneThere(listed: string, panes: LivePane[] = []): { pid?: number } | null {
  for (const line of listed.split("\n")) {
    const tab = line.indexOf("\t");
    const id = tab > 0 ? line.slice(0, tab).trim() : "";
    const live = id ? panes.find((p) => p.terminal.kind === "tmux" && p.terminal.id === id) : undefined;
    if (live) return { pid: live.pid };
    if (line.includes(TMUX_PANE_MARKER)) return {};
  }
  return null;
}

/**
 * The terminal device each of these processes runs on (`/dev/ttys016`), by
 * pid, from one `ps`. A process that is gone, or has no terminal, is left out.
 */
export async function ttysOf(exec: OpenExec, cwd: string, pids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  const ran = await exec("ps", ["-o", "pid=,tty=", "-p", pids.join(",")], { cwd, timeoutMs: PS_TIMEOUT_MS });
  // ps exits 1 when some pid is gone and still prints the others.
  for (const line of ran.stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(tty\w+|pts\/\d+)$/);
    if (m) out.set(Number(m[1]), `/dev/${m[2]}`);
  }
  return out;
}

/**
 * The terminal device the agent's session runs on (`/dev/ttys004`), or null.
 * A gateway or a hook is started by the agent's CLI with pipes for stdio and
 * may have no terminal of its own, so `ps` is asked about this process and
 * then about each parent in turn, a few steps up.
 */
export async function sessionTty(exec: OpenExec, cwd: string, pid: number = process.pid): Promise<string | null> {
  let at = pid;
  for (let hop = 0; hop < 8 && at > 1; hop++) {
    const ran = await exec("ps", ["-o", "tty=,ppid=", "-p", String(at)], { cwd, timeoutMs: PS_TIMEOUT_MS });
    if (ran.code !== 0) return null;
    const m = ran.stdout.trim().match(/^(\S+)\s+(\d+)$/);
    if (!m) return null;
    if (/^(tty\w+|pts\/\d+)$/.test(m[1])) return `/dev/${m[1]}`;
    at = Number(m[2]);
  }
  return null;
}

/** What the Ghostty script answers when no terminal is on the agent's tty. */
export const GHOSTTY_NO_TERMINAL = "no terminal";

/**
 * The Ghostty script (its 1.3+ AppleScript dictionary, a preview API). It
 * splits the terminal the agent runs in, found by its tty, and never the
 * terminal that happens to be in front: the owner may be looking at another
 * tab or another session when an agent connects. A pane already in the agent's
 * tab is left alone, and the script answers "already open" and that
 * terminal's tty: a split titled GHOSTTY_PANE_TITLE, or a terminal on one of
 * `paneTtys` (the ttys of the panes running now, so one started by hand
 * counts). A pane in any other tab does not count. Otherwise it splits the
 * agent's terminal to the right, starts the split in `cwd`, types the command
 * (exec'd, so the split closes with the pane) and titles it. Focus inside the
 * agent's tab goes back to the agent, and when the owner was somewhere else,
 * back to there.
 *
 * Each window is asked for its tabs' terminals in one request (a list per
 * tab), because one request per tab or a `whose` filter takes over a second
 * with a few dozen terminals open.
 */
export function ghosttyScript(cwd: string, command: string, tty: string, paneTtys: string[] = []): string {
  const typed = `cd ${shellQuote(cwd)} && exec ${command}`;
  const agentTty = appleString(tty);
  const others = paneTtys.filter((t) => t !== tty);
  return [
    `tell application "Ghostty"`,
    `  set agentId to ""`,
    `  repeat with w in windows`,
    `    set ttyLists to tty of terminals of tabs of w`,
    `    repeat with i from 1 to count of ttyLists`,
    `      set ttysHere to item i of ttyLists`,
    `      if ttysHere contains ${agentTty} then`,
    `        set nameLists to name override of terminals of tabs of w`,
    `        set namesHere to item i of nameLists`,
    `        repeat with j from 1 to count of ttysHere`,
    `          set ttyJ to item j of ttysHere`,
    `          if (item j of namesHere) is ${appleString(GHOSTTY_PANE_TITLE)} then return "already open " & ttyJ`,
    ...(others.length ? [`          if {${others.map(appleString).join(", ")}} contains ttyJ then return "already open " & ttyJ`] : []),
    `        end repeat`,
    `        set idLists to id of terminals of tabs of w`,
    `        set idsHere to item i of idLists`,
    `        repeat with j from 1 to count of ttysHere`,
    `          if item j of ttysHere is ${agentTty} then set agentId to item j of idsHere`,
    `        end repeat`,
    `      end if`,
    `    end repeat`,
    `    if agentId is not "" then exit repeat`,
    `  end repeat`,
    `  if agentId is "" then return ${appleString(GHOSTTY_NO_TERMINAL)}`,
    `  set agentTerm to terminal id agentId`,
    `  set frontId to ""`,
    `  try`,
    `    set frontId to id of focused terminal of selected tab of front window`,
    `  end try`,
    `  set cfg to new surface configuration`,
    `  set initial working directory of cfg to ${appleString(cwd)}`,
    `  set initial input of cfg to ${appleString(typed)} & linefeed`,
    `  set paneTerm to split agentTerm direction right with configuration cfg`,
    `  set name override of paneTerm to ${appleString(GHOSTTY_PANE_TITLE)}`,
    `  focus agentTerm`,
    `  if frontId is not "" and frontId is not agentId then focus (terminal id frontId)`,
    `end tell`,
  ].join("\n");
}

const why = (r: OpenRan) => (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).replace(/\s+/g, " ");

// ── the terminals ────────────────────────────────────────────────────────────

/** The terminals a pane can be opened beside, in the order they are looked for. */
export type TerminalKind = "tmux" | "zellij" | "wezterm" | "kitty" | "iterm" | "ghostty";

export type Detected = { kind: TerminalKind } | { kind: null; reason: string };

const NO_TERMINAL = "no terminal a split can be opened in (tmux, Zellij, WezTerm, kitty, iTerm2, or Ghostty on macOS)";

/**
 * Which terminal this process runs in, from its environment alone. A
 * multiplexer comes first (tmux, then Zellij), so tmux inside Ghostty splits
 * the tmux window; then the terminal emulator. Over SSH only a multiplexer
 * counts: an emulator's split would open on the machine the owner sits at,
 * not this one. The reason says why not, in a few words.
 */
export function detectTerminal(env: Env, platform: NodeJS.Platform): Detected {
  if (env.TMUX?.trim()) return { kind: "tmux" };
  if (env.ZELLIJ !== undefined || env.ZELLIJ_SESSION_NAME?.trim()) return { kind: "zellij" };
  if (env.SSH_CONNECTION?.trim() || env.SSH_TTY?.trim() || env.SSH_CLIENT?.trim()) {
    return { kind: null, reason: "over SSH without tmux or Zellij, so there is no terminal here to split" };
  }
  if (env.WEZTERM_PANE?.trim()) return { kind: "wezterm" };
  if (env.KITTY_WINDOW_ID?.trim()) return { kind: "kitty" };
  const program = env.TERM_PROGRAM?.trim().toLowerCase();
  if (program === "iterm.app") return platform === "darwin" ? { kind: "iterm" } : { kind: null, reason: NO_TERMINAL };
  if (program === "ghostty") {
    return platform === "darwin" ? { kind: "ghostty" } : { kind: null, reason: "Ghostty can be split from a program only on macOS" };
  }
  if (program === "vscode") {
    return { kind: null, reason: "a VS Code or Cursor terminal cannot be split from a program; open a terminal split there and run tdm" };
  }
  if (program === "apple_terminal") return { kind: null, reason: "Apple Terminal has no splits" };
  return { kind: null, reason: NO_TERMINAL };
}

/** What opening the pane beside the terminal came to. */
export type OpenOutcome =
  | { opened: true; terminal: TerminalKind }
  /** `pid`: the pane found there, when it is one of the live panes the caller listed. */
  | { opened: false; already: true; terminal: TerminalKind; pid?: number }
  | { opened: false; reason: string; terminal?: TerminalKind };

/** The pane runs as `sh -c 'exec <command>'` where a terminal takes a program and its arguments. */
const shArgs = (command: string) => ["/bin/sh", "-c", `exec ${command}`];

/**
 * WezTerm (written from its documentation; not installed here, so untested):
 * split the agent's pane (`$WEZTERM_PANE`) to the right, 38% wide, in `cwd`.
 * `split-pane` prints the new pane's id; focus goes back with activateArgs.
 */
export function weztermSplitArgs(env: Env, cwd: string, command: string): string[] {
  const target = env.WEZTERM_PANE?.trim() ? ["--pane-id", env.WEZTERM_PANE.trim()] : [];
  return ["cli", "split-pane", "--right", "--percent", "38", ...target, "--cwd", cwd, "--", ...shArgs(command)];
}

/** WezTerm: give focus back to the agent's pane. */
export function weztermActivateArgs(env: Env): string[] | null {
  return env.WEZTERM_PANE?.trim() ? ["cli", "activate-pane", "--pane-id", env.WEZTERM_PANE.trim()] : null;
}

/**
 * kitty (flags checked against `kitty @ launch --help` of kitty 0.49.1; never
 * run here): a window in a vertical split next to the agent's, focus kept.
 * Talks to kitty over `$KITTY_LISTEN_ON` only, never over the terminal the
 * agent's CLI is drawing on. `vsplit` takes effect in kitty's splits layout;
 * other layouts place the window their own way.
 */
export function kittyLaunchArgs(env: Env, cwd: string, command: string): string[] {
  const win = env.KITTY_WINDOW_ID?.trim();
  return [
    "@",
    "--to",
    env.KITTY_LISTEN_ON?.trim() ?? "",
    "launch",
    "--type=window",
    "--location=vsplit",
    "--keep-focus",
    "--bias=38",
    ...(win ? ["--match", `window_id:${win}`, "--next-to", `id:${win}`] : []),
    "--cwd",
    cwd,
    "--title",
    GHOSTTY_PANE_TITLE,
    ...shArgs(command),
  ];
}

/** Why kitty cannot be driven, and how to turn its remote control on. */
export const KITTY_REMOTE_OFF =
  "kitty remote control is off: add `allow_remote_control yes` and `listen_on unix:/tmp/kitty` to kitty.conf and restart kitty";

/**
 * Zellij (written from its documentation; not installed here, so untested): a
 * pane to the right of the one the command came from, named, closed with the
 * pane, without taking focus (`--no-focus`, a recent flag).
 */
export function zellijRunArgs(cwd: string, command: string): string[] {
  return ["run", "--direction", "right", "--cwd", cwd, "--name", GHOSTTY_PANE_TITLE, "--close-on-exit", "--near-current-pane", "--no-focus", "--", ...shArgs(command)];
}

/** Zellij before `--no-focus`: the same pane, then focus moved back left. */
export function zellijRunArgsLegacy(cwd: string, command: string): string[] {
  return ["run", "--direction", "right", "--cwd", cwd, "--name", GHOSTTY_PANE_TITLE, "--close-on-exit", "--", ...shArgs(command)];
}
export const ZELLIJ_FOCUS_BACK = ["action", "move-focus", "left"];

/**
 * iTerm2 on macOS (written from its AppleScript documentation; not installed
 * here, so untested): find the agent's session by the id in
 * `$ITERM_SESSION_ID` (else the current session), split it vertically, type
 * the command into the new session, and select the agent's session again.
 */
export function itermScript(env: Env, cwd: string, command: string): string {
  const id = env.ITERM_SESSION_ID?.trim().split(":").pop() ?? "";
  const typed = `cd ${shellQuote(cwd)} && exec ${command}`;
  return [
    `tell application "iTerm2"`,
    `  set agentSession to missing value`,
    ...(id
      ? [
          `  repeat with w in windows`,
          `    repeat with t in tabs of w`,
          `      repeat with s in sessions of t`,
          `        if unique ID of s is ${appleString(id)} then set agentSession to s`,
          `      end repeat`,
          `    end repeat`,
          `  end repeat`,
        ]
      : []),
    `  if agentSession is missing value then set agentSession to current session of current window`,
    `  tell agentSession`,
    `    set paneSession to (split vertically with default profile)`,
    `  end tell`,
    `  tell paneSession`,
    `    set name to ${appleString(GHOSTTY_PANE_TITLE)}`,
    `    write text ${appleString(typed)}`,
    `  end tell`,
    `  tell agentSession to select`,
    `end tell`,
  ].join("\n");
}

/**
 * Open the pane beside the terminal `kind`, focus left with the agent. Never
 * throws and never waits on the pane itself: each command has a short
 * timeout. In tmux and Ghostty a pane already in the agent's window or tab is
 * found and left alone (`already`): one an earlier open started, or one of
 * `panes` (the live panes, so one started by hand there counts). A pane in
 * another window or tab is never counted. Elsewhere the caller's presence
 * check is all.
 */
export async function openBeside(
  kind: TerminalKind,
  ctx: {
    env: Env;
    cwd: string;
    command: string;
    exec: OpenExec;
    /** The process whose terminal is the agent's. Default: this one. */
    pid?: number;
    /** The panes running now, in any folder. */
    panes?: LivePane[];
  }
): Promise<OpenOutcome> {
  const { env, cwd, command, exec } = ctx;
  const failed = (step: string, detail: string): OpenOutcome => ({ opened: false, terminal: kind, reason: `${step} failed (${detail})` });
  const run = (cmd: string, args: string[], timeoutMs: number) => exec(cmd, args, { cwd, timeoutMs });
  try {
    switch (kind) {
      case "tmux": {
        const deadline = Date.now() + TMUX_BUDGET_MS;
        const left = () => Math.max(100, deadline - Date.now());
        const listed = await run("tmux", tmuxListArgs(env), left());
        if (listed.code !== 0) return failed("tmux list-panes", why(listed));
        const there = tmuxPaneThere(listed.stdout, ctx.panes);
        if (there) return { opened: false, already: true, terminal: kind, ...(there.pid !== undefined ? { pid: there.pid } : {}) };
        const split = await run("tmux", tmuxSplitArgs(env, cwd, command), left());
        return split.code === 0 ? { opened: true, terminal: kind } : failed("tmux split-window", why(split));
      }
      case "ghostty": {
        // Split the agent's own terminal, never the one in front: without a tty there is no telling which that is.
        const tty = await sessionTty(exec, cwd, ctx.pid);
        if (!tty) return { opened: false, terminal: kind, reason: "could not tell which Ghostty terminal this session runs in (this process and its parents have no tty)" };
        // Where the live panes sit, so one already in the agent's tab is found whoever started it.
        const paneTtys = await ttysOf(exec, cwd, (ctx.panes ?? []).map((p) => p.pid));
        const ran = await run("osascript", ["-e", ghosttyScript(cwd, command, tty, [...new Set(paneTtys.values())])], GHOSTTY_TIMEOUT_MS);
        if (ran.code !== 0) return failed("Ghostty split (osascript)", why(ran));
        if (ran.stdout.includes(GHOSTTY_NO_TERMINAL)) return { opened: false, terminal: kind, reason: `no Ghostty terminal is on ${tty}, so there is none of this session's to split` };
        const found = ran.stdout.match(/already open(?:[ \t]+(\S+))?/);
        if (!found) return { opened: true, terminal: kind };
        const pid = found[1] ? [...paneTtys].find(([, t]) => t === found[1])?.[0] : undefined;
        return { opened: false, already: true, terminal: kind, ...(pid !== undefined ? { pid } : {}) };
      }
      case "iterm": {
        const ran = await run("osascript", ["-e", itermScript(env, cwd, command)], GHOSTTY_TIMEOUT_MS);
        return ran.code === 0 ? { opened: true, terminal: kind } : failed("iTerm2 split (osascript)", why(ran));
      }
      case "wezterm": {
        const split = await run("wezterm", weztermSplitArgs(env, cwd, command), OTHER_TIMEOUT_MS);
        if (split.code !== 0) return failed("wezterm cli split-pane", why(split));
        const back = weztermActivateArgs(env);
        if (back) await run("wezterm", back, OTHER_TIMEOUT_MS);
        return { opened: true, terminal: kind };
      }
      case "kitty": {
        if (!env.KITTY_LISTEN_ON?.trim()) return { opened: false, terminal: kind, reason: KITTY_REMOTE_OFF };
        const ran = await run("kitty", kittyLaunchArgs(env, cwd, command), OTHER_TIMEOUT_MS);
        if (ran.code === 0) return { opened: true, terminal: kind };
        return /remote control|allow_remote_control|not allowed|disabled/i.test(why(ran))
          ? { opened: false, terminal: kind, reason: KITTY_REMOTE_OFF }
          : failed("kitty @ launch", why(ran));
      }
      case "zellij": {
        const ran = await run("zellij", zellijRunArgs(cwd, command), OTHER_TIMEOUT_MS);
        if (ran.code === 0) return { opened: true, terminal: kind };
        // A Zellij older than --no-focus: open it the old way and move focus back.
        if (!/no-focus|near-current-pane|unexpected argument|wasn't expected|Found argument/i.test(why(ran))) return failed("zellij run", why(ran));
        const legacy = await run("zellij", zellijRunArgsLegacy(cwd, command), OTHER_TIMEOUT_MS);
        if (legacy.code !== 0) return failed("zellij run", why(legacy));
        await run("zellij", ZELLIJ_FOCUS_BACK, OTHER_TIMEOUT_MS);
        return { opened: true, terminal: kind };
      }
    }
  } catch (e) {
    return failed("opening the pane", e instanceof Error ? e.message : String(e));
  }
}

/** `pane --open`. Always 0. */
export async function runPaneOpen(pass: OpenPassThrough, deps: OpenDeps): Promise<number> {
  const { env, cwd, exec } = deps;
  const command = paneCommand(deps.self, { ...pass, ...(deps.beside ? { beside: deps.beside } : {}) });
  // The line for the owner to run himself names no terminal: he runs it where he likes.
  const hint = openHint(cwd, paneCommand(deps.self, pass));
  const found = detectTerminal(env, deps.platform);
  if (!found.kind) {
    deps.stderr(hint);
    return 0;
  }
  const outcome = await openBeside(found.kind, { env, cwd, command, exec, ...(deps.panes ? { panes: deps.panes } : {}) });
  if (!outcome.opened && "reason" in outcome) deps.stderr(`tandem pane --open: ${outcome.reason}; ${hint.replace(/^tandem pane: /, "")}`);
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
