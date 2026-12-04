/**
 * The pane opens by itself beside the agent's session.
 *
 * When an agent session connects to a board (canvas_connect or canvas_create
 * through the stdio gateway its CLI started), the gateway opens `tandem-mcp
 * pane --code CODE` beside the terminal that session runs in, the same as
 * `tdm --code CODE --open` typed there. Rules, checked in this order:
 *
 *   a worker's connect (it carries parentAgentId)   never: the session's own connect opens it
 *   TANDEM_PANE_AUTO=0 (false, off, no)              never
 *   CI set                                           never
 *   already decided in this gateway process          never again: once per process, so a
 *                                                    pane the owner closed stays closed
 *   no terminal a split can be opened in             none, with the reason (open.ts detectTerminal)
 *   no controlling terminal (/dev/tty)               none: the agent is not in a terminal session
 *   a live pane beside this session                  none: it is already there
 *
 * "Beside this session" means in the session's own terminal tab or window,
 * never "somewhere for this folder": the owner may run several sessions in
 * one folder, each in its own tab, and each gets its pane. It is known two
 * ways. A pane an opener started carries `--beside KEY`, the opener's
 * terminal (besideKey), and writes it to its presence file, so a session
 * finds its own pane by its own key. And in tmux and Ghostty the terminal is
 * asked what is in the agent's window or tab (open.ts), which also finds a
 * pane the owner started there by hand.
 *
 * Only the stdio gateway wires this (index.ts passes a PaneHost to its
 * Gateway); the hosted HTTP sidecar never does. Under the node test runner the
 * real opener is off unless a test injects its own `exec`.
 *
 * Presence: a live pane writes `<data dir>/panes/<folder key>-<pid>.json`
 * when its screen starts and removes it when it exits:
 *   { "pid": 123, "folder": "/abs/main/checkout", "cwd": "/abs/cwd",
 *     "code": "ABCD1234" | null, "terminal": { "kind": "tmux", "id": "%5" },
 *     "beside": "tmux:%3", "startedAt": "<ISO time>" }
 * `beside` is absent on a pane started by hand.
 * The folder key is the first 12 hex of sha1(folder), the folder being the one
 * folders.ts records a board use for (the repo's main checkout, else the cwd).
 * A file whose pid is gone is stale: ignored and removed. While a gateway is
 * opening a pane it holds `<key>-opening.json` ({ pid, at }) for at most
 * OPENING_MS, the key being the first 12 hex of sha1 of its terminal's key
 * (of the folder, when the terminal has none), so two MCP servers in one
 * terminal connecting at once open one pane.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { folderRootSync } from "../folders.js";
import { defaultDataDir } from "../up.js";
import { detectTerminal, openBeside, paneCommand, spawnExec, type LivePane, type OpenExec, type TerminalKind } from "./open.js";

type Env = Record<string, string | undefined>;

export const PANE_AUTO_ENV = "TANDEM_PANE_AUTO";

/** How long an opening claim keeps another gateway from opening a second pane. */
export const OPENING_MS = 15_000;

/** What the connect answer says about the pane, as its `pane` field. */
export type PaneStatus = { opened: true; terminal: TerminalKind } | { opened: false; already: true } | { opened: false; reason: string };

/** `TANDEM_PANE_AUTO`: on unless 0, false, off or no. */
export function paneAutoEnabled(env: Env): boolean {
  const v = (env[PANE_AUTO_ENV] ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v);
}

const ciSet = (env: Env) => {
  const v = (env.CI ?? "").trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false";
};

/** Does this process have a controlling terminal? Opens /dev/tty and closes it, reads nothing. */
export function hasControllingTty(platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  try {
    fs.closeSync(fs.openSync("/dev/tty", fs.constants.O_RDONLY | (fs.constants.O_NOCTTY ?? 0)));
    return true;
  } catch {
    return false;
  }
}

/** Is `pid` running? A process we may not signal is still running. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ── presence ─────────────────────────────────────────────────────────────────

export type PanePresence = {
  pid: number;
  folder: string;
  cwd: string;
  code: string | null;
  terminal: { kind: string; id: string | null };
  /** The terminal this pane was opened beside (besideKey of the opener). Absent on one started by hand. */
  beside?: string;
  startedAt: string;
};

export const panesDir = (env: Env) => path.join(defaultDataDir(env as NodeJS.ProcessEnv), "panes");
export const folderKey = (folder: string) => createHash("sha1").update(folder).digest("hex").slice(0, 12);

/** Under the test runner nothing is read or written unless TANDEM_DATA_DIR points somewhere. */
const offInTests = (env: Env) => !!env.NODE_TEST_CONTEXT && !env.TANDEM_DATA_DIR?.trim();

/** The terminal a process runs in, as the presence file records it. */
export function terminalIdentity(env: Env): PanePresence["terminal"] {
  const pick = (kind: string, id: string | undefined) => ({ kind, id: id?.trim() || null });
  if (env.TMUX?.trim()) return pick("tmux", env.TMUX_PANE);
  if (env.ZELLIJ !== undefined) return pick("zellij", env.ZELLIJ_PANE_ID);
  if (env.WEZTERM_PANE?.trim()) return pick("wezterm", env.WEZTERM_PANE);
  if (env.KITTY_WINDOW_ID?.trim()) return pick("kitty", env.KITTY_WINDOW_ID);
  if (env.ITERM_SESSION_ID?.trim()) return pick("iterm", env.ITERM_SESSION_ID);
  if (env.TERM_PROGRAM?.trim().toLowerCase() === "ghostty") return pick("ghostty", env.GHOSTTY_SURFACE_ID);
  return pick(env.TERM_PROGRAM?.trim() || "terminal", undefined);
}

/**
 * The key of the terminal a process runs in (`ghostty:0x3f0c…`, `tmux:%3`),
 * from its environment alone, or null when the terminal gives it no id. An
 * agent's MCP server and a command typed in a terminal inherit that
 * terminal's environment, so this names the terminal the session is in.
 */
export function besideKey(env: Env): string | null {
  const t = terminalIdentity(env);
  return t.id ? `${t.kind}:${t.id}` : null;
}

/** What an opening claim is held on: the opener's terminal, else the folder. */
const claimOn = (beside: string | null | undefined, folder: string) => (beside ? `beside:${beside}` : folder);

/**
 * Announce a live pane for `folder`. Returns the function that removes the
 * file again (idempotent); a no-op when it could not be written.
 */
export function announcePane(p: { folder: string; cwd: string; code?: string; beside?: string; env: Env; pid?: number; now?: Date }): () => void {
  if (offInTests(p.env)) return () => {};
  const pid = p.pid ?? process.pid;
  const file = path.join(panesDir(p.env), `${folderKey(p.folder)}-${pid}.json`);
  const body: PanePresence = {
    pid,
    folder: p.folder,
    cwd: p.cwd,
    code: p.code?.trim() ? p.code.trim().toUpperCase() : null,
    terminal: terminalIdentity(p.env),
    ...(p.beside?.trim() ? { beside: p.beside.trim() } : {}),
    startedAt: (p.now ?? new Date()).toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    return () => {};
  }
  // The pane a gateway was opening is here now: its claim has done its job.
  dropOpening(claimOn(p.beside?.trim(), p.folder), p.env);
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* the data dir went away */
    }
  };
}

/**
 * The live panes for `folder`: presence files whose pid still runs. Stale
 * files are removed on the way. Never throws.
 */
export function livePanes(folder: string, env: Env, alive: (pid: number) => boolean = pidAlive): PanePresence[] {
  if (offInTests(env)) return [];
  const dir = panesDir(env);
  const prefix = `${folderKey(folder)}-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: PanePresence[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json") || name.endsWith("-opening.json")) continue;
    const file = path.join(dir, name);
    try {
      const p = JSON.parse(fs.readFileSync(file, "utf8")) as PanePresence;
      if (typeof p.pid === "number" && p.folder === folder && alive(p.pid)) out.push(p);
      else if (typeof p.pid === "number" && !alive(p.pid)) fs.rmSync(file, { force: true });
    } catch {
      /* half-written or unreadable: not a live pane */
    }
  }
  return out;
}

/**
 * Every live pane, whatever its folder: presence files whose pid still runs.
 * Stale files are removed on the way. Never throws.
 */
export function allLivePanes(env: Env, alive: (pid: number) => boolean = pidAlive): PanePresence[] {
  if (offInTests(env)) return [];
  const dir = panesDir(env);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: PanePresence[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith("-opening.json")) continue;
    const file = path.join(dir, name);
    try {
      const p = JSON.parse(fs.readFileSync(file, "utf8")) as PanePresence;
      if (typeof p.pid !== "number") continue;
      if (alive(p.pid)) out.push(p);
      else fs.rmSync(file, { force: true });
    } catch {
      /* half-written or unreadable: not a live pane */
    }
  }
  return out;
}

/** The live panes that were opened beside the terminal `key` names. */
export function panesBeside(key: string, env: Env, alive: (pid: number) => boolean = pidAlive): PanePresence[] {
  return allLivePanes(env, alive).filter((p) => p.beside === key);
}

/** Live panes as the terminal's duplicate check takes them (open.ts). */
const asLive = (panes: PanePresence[]): LivePane[] =>
  panes.filter((p) => p.terminal && typeof p.terminal.kind === "string").map((p) => ({ pid: p.pid, terminal: { kind: p.terminal.kind, id: p.terminal.id ?? null } }));

const openingFile = (folder: string, env: Env) => path.join(panesDir(env), `${folderKey(folder)}-opening.json`);

/** Another gateway is opening a pane for `folder` right now. */
function openingNow(folder: string, env: Env, now: number): boolean {
  if (offInTests(env)) return false;
  try {
    const c = JSON.parse(fs.readFileSync(openingFile(folder, env), "utf8")) as { at?: number };
    return typeof c.at === "number" && now - c.at < OPENING_MS;
  } catch {
    return false;
  }
}

/** Take the opening claim for `folder`; false when a fresh one is held. Writes nothing in tests without a data dir. */
function claimOpening(folder: string, env: Env, now: number): boolean {
  if (offInTests(env)) return true;
  const file = openingFile(folder, env);
  const body = JSON.stringify({ pid: process.pid, at: now });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { flag: "wx" });
    return true;
  } catch {
    if (openingNow(folder, env, now)) return false;
    try {
      fs.writeFileSync(file, body);
      return true;
    } catch {
      return true; // no data dir to coordinate through: open anyway
    }
  }
}

function dropOpening(folder: string, env: Env): void {
  if (offInTests(env)) return;
  try {
    fs.rmSync(openingFile(folder, env), { force: true });
  } catch {
    /* gone already */
  }
}

/** A pane opened beside the terminal `key` names is showing, or one is being opened there. */
export function paneBeside(key: string, env: Env, now = Date.now(), alive: (pid: number) => boolean = pidAlive): boolean {
  return panesBeside(key, env, alive).length > 0 || openingNow(claimOn(key, ""), env, now);
}

// ── the decision ─────────────────────────────────────────────────────────────

export type DecisionInput = {
  env: Env;
  platform: NodeJS.Platform;
  /** The connect carries parentAgentId: a subagent registering under a planner. */
  worker: boolean;
  /** What this gateway process decided before, if it did. */
  before?: { status: PaneStatus };
  /** A live pane beside this session (or one being opened there). A pane in another tab does not count. */
  showing: () => boolean;
  /** This process has a controlling terminal. */
  tty: () => boolean;
};

export type Decision = { open: TerminalKind } | { status: PaneStatus; final: boolean };

const WORKER = "a worker's connect; the pane opens on the session's own first connect";
const CLOSED = "the pane opened for this session was closed; /tdm (the skill init --pane writes) or tdm in a split opens it again";

/**
 * Whether to open the pane, from the rules in this file's header. `final`
 * marks a decision that uses up the one try of this process.
 */
export function decidePaneOpen(d: DecisionInput): Decision {
  if (d.worker) return { status: { opened: false, reason: WORKER }, final: false };
  if (!paneAutoEnabled(d.env)) return { status: { opened: false, reason: `${PANE_AUTO_ENV} is off` }, final: true };
  if (ciSet(d.env)) return { status: { opened: false, reason: "CI is set" }, final: true };
  if (d.before) {
    if (d.showing()) return { status: { opened: false, already: true }, final: true };
    return { status: d.before.status.opened || "already" in d.before.status ? { opened: false, reason: CLOSED } : d.before.status, final: true };
  }
  const found = detectTerminal(d.env, d.platform);
  if (!found.kind) return { status: { opened: false, reason: found.reason }, final: true };
  if (!d.tty()) return { status: { opened: false, reason: "the agent is not running in a terminal session (no controlling terminal)" }, final: true };
  if (d.showing()) return { status: { opened: false, already: true }, final: true };
  return { open: found.kind };
}

// ── the gateway's side ───────────────────────────────────────────────────────

/** What the gateway holds: the stdio entrypoint wires one; nothing else does. */
export interface PaneHost {
  /**
   * An agent connected to `code`. Returns at once: `status` is what the answer
   * says now; `done` settles when the terminal has answered (or timed out),
   * with what happened. Never throws, `done` never rejects.
   */
  onConnect(c: { code: string; worker: boolean }): { status: PaneStatus; done: Promise<PaneStatus> };
  /** A pane is showing beside this session (or is being opened there). */
  showing(): boolean;
}

export type PaneHostDeps = {
  env: Env;
  platform: NodeJS.Platform;
  /** The launch folder: TANDEM_VCS_REPO, else the gateway's cwd. */
  cwd: string;
  /** How to start this program again (open.ts selfCommand). */
  self: string[];
  /** Runs the terminal's commands. Absent: the real one, except under the test runner, where nothing opens. */
  exec?: OpenExec;
  tty?: () => boolean;
  alive?: (pid: number) => boolean;
  /** The launch folder's folder key source (folders.ts folderRootSync), injectable for tests. */
  folderOf?: (dir: string) => string;
  now?: () => number;
  /** A line for the gateway's stderr log. */
  log?: (line: string) => void;
};

export function createPaneHost(deps: PaneHostDeps): PaneHost {
  const { env, platform, cwd, self } = deps;
  const exec = deps.exec ?? (env.NODE_TEST_CONTEXT ? undefined : spawnExec);
  const now = deps.now ?? Date.now;
  const alive = deps.alive ?? pidAlive;
  let folder: string | undefined;
  const folderNow = () => (folder ??= (deps.folderOf ?? folderRootSync)(cwd));
  let before: { status: PaneStatus } | undefined;
  /** This session's terminal. Null: the terminal gives its processes no id. */
  const key = besideKey(env);
  const claim = () => claimOn(key, folderNow());
  /** A pane the terminal found in this session's tab or window that carries no `beside` (started by hand, or by an older version). */
  let seenPid: number | undefined;
  /** The terminal answered that a pane is there, or that it opened one. */
  let there = false;

  const showing = () => {
    try {
      if (seenPid !== undefined && alive(seenPid)) return true;
      if (key) return paneBeside(key, env, now(), alive);
      // No id for this terminal: after the terminal said a pane is here, a live pane for the folder is taken to be it.
      return openingNow(claim(), env, now()) || (there && livePanes(folderNow(), env, alive).length > 0);
    } catch {
      return false;
    }
  };

  return {
    showing,
    onConnect({ code, worker }) {
      let decision: Decision;
      try {
        decision = decidePaneOpen({ env, platform, worker, before, showing, tty: deps.tty ?? (() => hasControllingTty(platform)) });
      } catch (e) {
        decision = { status: { opened: false, reason: e instanceof Error ? e.message : String(e) }, final: true };
      }
      if ("status" in decision) {
        if (decision.final && !before) before = { status: decision.status };
        return { status: decision.status, done: Promise.resolve(decision.status) };
      }
      const kind = decision.open;
      if (!exec) {
        const status: PaneStatus = { opened: false, reason: "not opened under the test runner" };
        before = { status };
        return { status, done: Promise.resolve(status) };
      }
      const where = claim();
      if (!claimOpening(where, env, now())) {
        const status: PaneStatus = { opened: false, already: true };
        before = { status };
        return { status, done: Promise.resolve(status) };
      }
      const status: PaneStatus = { opened: true, terminal: kind };
      before = { status };
      const command = paneCommand(self, { code, quiet: false, interval: 2, ...(key ? { beside: key } : {}) });
      const done = openBeside(kind, { env, cwd, command, exec, panes: asLive(allLivePanes(env, alive)) })
        .then((o): PaneStatus => {
          if (o.opened) return { opened: true, terminal: kind };
          if (!("already" in o)) return { opened: false, reason: o.reason };
          seenPid = o.pid;
          return { opened: false, already: true };
        })
        .catch((e): PaneStatus => ({ opened: false, reason: e instanceof Error ? e.message : String(e) }))
        .then((final) => {
          before = { status: final };
          there = final.opened || "already" in final;
          if (!final.opened) {
            dropOpening(where, env);
            if ("reason" in final) deps.log?.(`[tandem] the pane did not open beside this session: ${final.reason}`);
          }
          return final;
        });
      return { status, done };
    },
  };
}

/**
 * The connect answer's `pane` and `_surface_url_now`, given what the host
 * said. With no host (the HTTP sidecar) neither changes.
 */
export async function paneForAnswer(started: { status: PaneStatus; done: Promise<PaneStatus> } | undefined): Promise<PaneStatus | undefined> {
  if (!started) return undefined;
  // `done` if it has settled already (tmux answers in milliseconds), else what was known at the start.
  return Promise.race([started.done, Promise.resolve(started.status)]);
}

// ── the commands' side (`up`, `open`, `setup`) ───────────────────────────────

/**
 * Open the pane beside the terminal a command was typed in, for `up`, `open`
 * and `setup`. Waits for the terminal (a second or so at most). The same rules
 * as an agent's connect, minus the once-per-process one, plus: both stdin and
 * stdout must be a terminal. "Already" means a pane beside that terminal.
 */
export async function openPaneFromCli(p: {
  code?: string;
  env: Env;
  platform: NodeJS.Platform;
  cwd: string;
  self: string[];
  interactive: boolean;
  exec?: OpenExec;
  folderOf?: (dir: string) => string;
  alive?: (pid: number) => boolean;
}): Promise<{ opened: true } | { opened: false; already: true } | { opened: false; reason: string }> {
  const exec = p.exec ?? (p.env.NODE_TEST_CONTEXT ? undefined : spawnExec);
  if (!p.interactive) return { opened: false, reason: "not run from a terminal" };
  let folder: string;
  try {
    folder = (p.folderOf ?? folderRootSync)(p.cwd);
  } catch {
    folder = p.cwd;
  }
  const alive = p.alive ?? pidAlive;
  const key = besideKey(p.env);
  const d = decidePaneOpen({
    env: p.env,
    platform: p.platform,
    worker: false,
    // A pane opened beside this terminal. Without an id for the terminal, the terminal itself is asked (openBeside).
    showing: () => (key ? paneBeside(key, p.env, Date.now(), alive) : openingNow(folder, p.env, Date.now())),
    tty: () => true,
  });
  if ("status" in d) return "already" in d.status ? { opened: false, already: true } : d.status.opened ? { opened: true } : { opened: false, reason: d.status.reason };
  if (!exec) return { opened: false, reason: "not opened under the test runner" };
  const command = paneCommand(p.self, { code: p.code, quiet: false, interval: 2, ...(key ? { beside: key } : {}) });
  const o = await openBeside(d.open, { env: p.env, cwd: p.cwd, command, exec, panes: asLive(allLivePanes(p.env, alive)) });
  return o.opened ? { opened: true } : "already" in o ? { opened: false, already: true } : { opened: false, reason: o.reason };
}
