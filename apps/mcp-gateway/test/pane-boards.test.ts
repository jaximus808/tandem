/**
 * Switching boards from the pane: the board list (`b`) read from a throwaway
 * HTTP server this test starts on a random free port on 127.0.0.1 (never the
 * live one on 7891), its keys, and a switch through the live feed with fake
 * timers and sockets; and which board the pane starts on with no code passed,
 * from folders.json in a temp TANDEM_DATA_DIR. Nothing here reads or writes
 * ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { alertsFor } from "../src/pane/alert.js";
import { Gateway } from "../src/gateway.js";
import { paneHelp, renderFrame, runPane } from "../src/pane/index.js";
import { askDeleteBoard, BOARD_LIST_KEYS, deletedBoardUi, HOME_KEYS, initialUi, reduceKey, startAtHome, startInBoardList, switchedUi, withBoardList, withBoardStats, withHomeBoards, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane, visibleWidth } from "../src/pane/render.js";
import { createPaneFeed, folderFollower, followFolderBoards, paneSocketUrl, type PaneSocket, type PaneTimers } from "../src/pane/live.js";
import { connectForSwitch, loadBoardList, mergePaneState, resolvePaneStart, type PaneBoard, type PaneBoardList, type PaneLocal, type PaneStart, type PaneState } from "../src/pane/state.js";
import type { DecisionQuestion } from "../src/vcs.js";
import {
  createBoardFromPane,
  deleteBoardFromPane,
  describeCreatedBoard,
  describeDeletedBoard,
  describeRenamed,
  executingRefusal,
  forgetDeletedBoard,
  boardsToCount,
  loadBoardContents,
  loadBoardStats,
  recordCreatedBoard,
  recordOpenedBoard,
  describeForgotten,
  renameBoardFromPane,
  switchToCreated,
} from "../src/pane/boards.js";
import { boardsForFolder, recordBoardUse } from "../src/folders.js";

const COOKIE = "sess-boards-0123456789";

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const json = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** A fake Tandem on a random port: `route` answers each request, every request is recorded. */
async function fakeServer(route: (s: Seen) => Reply | undefined) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const s = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
      seen.push(s);
      const reply = route(s) ?? json({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    seen,
    paths: () => seen.map((s) => `${s.method} ${s.path}`),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const BOARDS = [
  { id: "c-1", code: "GARD1234", name: "Garden planner", updatedAt: "2026-11-28T12:00:00Z", mode: "board" },
  { id: "c-2", code: "BIRD5678", name: "Bird\x07survey\x1b", updatedAt: "2026-11-29T09:00:00Z", mode: "board" },
];

/** A local server: the config says local, `/` hands out the owner cookie, the list wants it. */
const localRoutes = (config: unknown = { auth: "none", local: true, version: "0.0.0" }) => (s: Seen): Reply | undefined => {
  if (s.path === "/api/config") return json(config);
  if (s.method === "GET" && s.path === "/") return { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } };
  if (s.method === "GET" && s.path === "/api/me/canvases") return s.headers.cookie === `tandem_session=${COOKIE}` ? json(BOARDS) : json({ error: "not signed in" }, 401);
  return undefined;
};

const k = (name: string, sequence = name): PaneKey => ({ name, sequence });
const press = (ui: PaneUi, ...keys: PaneKey[]) => keys.reduce((u, key) => reduceKey(u, key).ui, ui);

const question: DecisionQuestion = {
  id: "q-boards01",
  key: "k-q-boards01",
  status: "open",
  question: 'TDM-8 "File attachments": new secret-shaped env var AWS_SECRET_ACCESS_KEY in .env.example (.env.example:11). Allow it?',
  reason: "Wired it up.",
  repo: "/work/notes-23",
  branch: "tandem/notes-23",
  ticket: { taskId: "task-TDM-8", ticketId: "TDM-8", title: "File attachments" },
  about: { source: "detector", kind: "env", name: "AWS_SECRET_ACCESS_KEY", file: ".env.example", line: 11, text: "AWS_SECRET_ACCESS_KEY=" },
  askedAt: "2026-11-29T11:00:00Z",
};
const local: PaneLocal = { questions: [question], fires: [], rules: { file: "/x/decisions.json", active: [], retired: [], rules: [] }, problems: [], readAt: "2026-11-29T12:00:00.000Z" };

const board = (code: string, name: string, over: Partial<PaneBoard> = {}): PaneBoard => ({
  canvas: { name, code, url: "" },
  code,
  codeSource: { kind: "arg" },
  offline: false,
  working: [],
  epics: [{ id: "e-1", title: "Plan", state: "proposed", counts: { proposed: 1 }, drained: false } as PaneBoard["epics"][number]],
  tickets: { epics: [{ id: "e-1", title: "Plan", state: "proposed", tickets: [{ id: "t-1", ticketId: "TDM-1", title: "Seed list", state: "proposed" }] } as PaneBoard["tickets"]["epics"][number]], loose: [] },
  proposedEpics: 1,
  proposedTasks: 1,
  problems: [],
  readAt: "2026-11-29T12:00:00.000Z",
  ...over,
});

const frame = (state: PaneState | null, ui: PaneUi, width = 62) => renderFrame(state, ui, { width, height: 24, color: false, feed: "live", now: Date.parse("2026-11-29T12:00:00Z") });

test("b reads the board list as the local owner and renders each board's name and code, made safe", async () => {
  const srv = await fakeServer(localRoutes());
  try {
    const read = await loadBoardList({ apiUrl: srv.apiUrl });
    assert.equal(read.ok, true);
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /", "GET /api/me/canvases"]);
    const [config, page, list] = srv.seen;
    assert.equal(list.headers.cookie, `tandem_session=${COOKIE}`);
    for (const r of srv.seen) {
      assert.equal(r.headers.authorization, undefined, `${r.path} carries no canvas token`);
      assert.equal(r.headers["x-tandem-agent"], undefined, `${r.path} carries no agent header`);
    }
    for (const r of [config, page]) assert.equal(r.headers.cookie, undefined);
    assert.ok(!JSON.stringify(read).includes(COOKIE), "the cookie is not kept");

    const state = mergePaneState(local, board("GARD1234", "Garden planner"));
    const opened = reduceKey(withState(initialUi(), state), k("b"));
    assert.deepEqual(opened.intent, { type: "boards" });
    assert.match(frame(state, opened.ui).join("\n"), /reading the boards…/);
    const ui = withBoardList(opened.ui, read, { current: "GARD1234", folder: "GARD1234" });
    for (const width of [62, 100, 50]) {
      const lines = frame(state, ui, width);
      const text = lines.join("\n");
      // Two lines a board: its name and code, then when it changed; the .mcp.json board under This folder, the one on screen marked.
      assert.match(text, /Garden planner {2}on screen +GARD1234\n +│ changed \S+/);
      assert.match(text, /Bird survey +BIRD5678\n +changed \S+/);
      assert.match(text, /── This folder {2}1 board ─/);
      assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(text), "no control character from a board name reaches the terminal");
      assert.ok(lines.every((l) => [...l].length <= width), `no line over ${width}`);
      // The board on screen first, though the other changed more recently.
      assert.ok(text.indexOf("GARD1234", text.indexOf("Boards")) < text.indexOf("BIRD5678"));
    }
    // The filter narrows by name or code as it is typed.
    const typed = press(ui, k("/", "/"), k("b"), k("i"), k("r"));
    // The header (line 0) names the board on screen; the list under it does not.
    assert.doesNotMatch(frame(state, typed).slice(1).join("\n"), /GARD1234\n/);
    assert.match(frame(state, typed).join("\n"), /1 of 2 match "bir"/);
  } finally {
    await srv.close();
  }
});

test("a config without local: true shows the one-line message and makes no list request", async () => {
  for (const config of [{ auth: "google", local: false }, { auth: "none" }]) {
    const srv = await fakeServer(localRoutes(config));
    try {
      const read = await loadBoardList({ apiUrl: srv.apiUrl });
      assert.deepEqual(srv.paths(), ["GET /api/config"]);
      const state = mergePaneState(local, board("GARD1234", "Garden planner"));
      const ui = withBoardList(reduceKey(withState(initialUi(), state), k("b")).ui, read);
      const text = frame(state, ui, 100).join("\n");
      assert.match(text, /The server is not in local mode: boards are listed on the web page\./);
      assert.doesNotMatch(text, /Switching saves nothing/);
      // Nothing to pick, nothing to filter.
      assert.equal(reduceKey(ui, k("return")).intent, undefined);
      assert.equal(reduceKey(ui, k("/", "/")).ui.mode, "browse");
    } finally {
      await srv.close();
    }
  }
});

test("Esc closes the list and leaves everything as it was; y, n, A and X do nothing while it is open", () => {
  const state = mergePaneState(local, board("GARD1234", "Garden planner"));
  // A card on screen and a proposed epic row selected (the only row: a j there would go on to the Board): every answer key would act here.
  let before = withState(initialUi(), state);
  assert.equal(reduceKey(before, k("n")).intent?.type, "answer");
  assert.equal(reduceKey(before, k("y")).ui.mode, "approve", "y on a landing card asks first (TDM-86)");
  assert.equal(reduceKey(before, { name: "a", sequence: "A", shift: true }).ui.mode, "approve");
  const read: PaneBoardList = { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }, { code: "BIRD5678", name: "Bird survey" }] };
  const open = withBoardList(reduceKey(before, k("b")).ui, read, { current: "GARD1234" });
  for (const key of [k("y"), k("n"), { name: "a", sequence: "A", shift: true }, { name: "x", sequence: "X", shift: true }, k("u"), k("1"), k("i"), k("tab")]) {
    const out = reduceKey(open, key);
    assert.equal(out.intent, undefined, `${key.sequence} sends nothing`);
    assert.deepEqual(out.ui, open, `${key.sequence} changes nothing`);
  }
  assert.ok(!("y" in BOARD_LIST_KEYS) && !("A" in BOARD_LIST_KEYS) && !("X" in BOARD_LIST_KEYS) && !("n" in BOARD_LIST_KEYS));
  const closed = reduceKey(press(open, k("j")), k("escape"));
  assert.equal(closed.intent, undefined);
  assert.deepEqual(closed.ui, before);
  // Enter on the board already on screen only closes the list.
  before = closed.ui;
  const same = reduceKey(open, k("return"));
  assert.equal(same.intent, undefined);
  assert.deepEqual(same.ui, before);
});

/** Virtual time for the feed: timers run only when `advance` reaches them. */
function clock() {
  let now = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: PaneTimers = {
    setTimeout: (fn, ms) => (due.set(++seq, { at: now + ms, fn }), seq),
    clearTimeout: (h) => void due.delete(h as number),
  };
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return {
    timers,
    settle,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        due.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

test("Enter on the second board switches: the next read uses its code, the header names it, the socket follows, the questions stay and nothing rings", async () => {
  const srv = await fakeServer((s) => {
    if (s.path !== "/api/mcp/auth") return undefined;
    const { code } = JSON.parse(s.body) as { code: string };
    if (code === "GONE0000") return json({ error: "canvas not found" }, 404);
    const name = code === "BIRD5678" ? "Bird survey" : "Garden planner";
    return json({ token: `jwt-${code}`, canvasId: `id-${code}`, canvasName: name, canvasCode: code });
  });
  try {
    const gateway = new Gateway({ apiUrl: srv.apiUrl, log: () => {} });
    await gateway.connectWithCode("GARD1234");

    // The feed, reading whichever board `code` names, as the live screen's does.
    let code = "GARD1234";
    const reads: string[] = [];
    let release: (() => void) | undefined;
    const c = clock();
    const sockets: (PaneSocket & { url: string; closed: boolean })[] = [];
    const states: PaneState[] = [];
    let localReads = 0;
    const feed = createPaneFeed({
      readLocal: () => (localReads++, local),
      readBoard: async () => {
        const at = code;
        reads.push(at);
        if (at === "GARD1234" && reads.length > 1) await new Promise<void>((r) => (release = r));
        // A stalled claim on the new board: its first read must not ring.
        return at === "GARD1234" ? board(at, "Garden planner") : board(at, "Bird survey", { working: [{ taskId: "t-9", ticketId: "TDM-9", title: "Count", holder: "w", stalled: true } as PaneBoard["working"][number]] });
      },
      onState: (s) => states.push(s),
      watchDir: "/x",
      watchFiles: [],
      socket: (url) => {
        const s = { url, closed: false, onopen: null, onmessage: null, onclose: null, onerror: null, close: () => void (s.closed = true) } as PaneSocket & { url: string; closed: boolean };
        sockets.push(s);
        return s;
      },
      socketUrl: (x) => paneSocketUrl(srv.apiUrl, x),
      intervalMs: 2000,
      timers: c.timers,
    });
    feed.start();
    await c.settle();
    const before = states.at(-1)!;
    assert.equal(before.canvas?.code, "GARD1234");
    // A read of the old board is on its way when the switch lands.
    feed.reloadBoard();
    await c.advance(200);
    assert.ok(release, "the old board's read is in flight");

    let ui = withState(initialUi(), before);
    // Enter switches, asking nothing.
    ui = withBoardList(reduceKey(ui, k("b")).ui, { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }, { code: "BIRD5678", name: "Bird survey" }] }, { current: "GARD1234", folderCodes: ["GARD1234"] });
    // j reaches the next group's heading (folded: the other board changed long ago), Enter opens it, j the board.
    const enter = reduceKey(press(ui, k("j"), k("return"), k("j")), k("return"));
    assert.deepEqual(enter.intent, { type: "switch", code: "BIRD5678", name: "Bird survey" });

    // A board that is gone: nothing changes, and the footer says why.
    const gone = await connectForSwitch(gateway, "GONE0000");
    assert.deepEqual(gone, { ok: false, why: "the server has no board with that code" });
    assert.equal(gateway.getSession().canvasCode, "GARD1234", "a failed switch leaves the gateway where it was");

    const out = await connectForSwitch(gateway, enter.intent!.type === "switch" ? enter.intent!.code : "");
    assert.equal(out.ok, true);
    if (!out.ok) return;
    assert.equal(gateway.getSession().canvasCode, "BIRD5678");
    code = "BIRD5678";
    ui = switchedUi(enter.ui);
    const n = states.length;
    feed.switchBoard(out.board);
    const placeholder = states[n];
    assert.equal(placeholder.reading, true);
    assert.equal(placeholder.tickets.epics.length, 0, "none of the old board's tickets under the new name");
    ui = withState(ui, placeholder);
    const head = frame(placeholder, ui)[0];
    assert.match(head, /^Tandem {2}Bird survey · BIRD5678 {2}picked {2}reading…$/);
    assert.equal(reads.at(-1), "BIRD5678", "the next read is of the new board");
    assert.ok(sockets[0].closed, "the old board's socket is closed");
    assert.equal(sockets.at(-1)!.url, paneSocketUrl(srv.apiUrl, "BIRD5678"));

    // The old read lands late: it is dropped, not shown under the new name.
    release!();
    await c.advance(500);
    // Whatever applies next (here the local half, unchanged) still has the new board.
    feed.patchLocal((l) => l);
    const after = states.at(-1)!;
    assert.equal(after.canvas?.name, "Bird survey");
    assert.ok(states.slice(n).every((s) => s.canvas?.code === "BIRD5678"));
    assert.match(frame(after, withState(ui, after))[0], /^Tandem {2}Bird survey · BIRD5678/);

    // The local half: the same questions, not read again, nothing to ring.
    assert.deepEqual(after.waitingOnYou.questions, before.waitingOnYou.questions);
    assert.equal(localReads, 1);
    assert.deepEqual(alertsFor(before, placeholder), []);
    assert.deepEqual(alertsFor(placeholder, after), []);
    assert.deepEqual(withState(ui, after).cards, withState(initialUi(), before).cards);
    feed.stop();
  } finally {
    await srv.close();
  }
});

// ── which board the pane starts on, with no code passed (folders.json) ──

/** A temp data dir with folders.json recording `codes` (newest first) against a temp project folder. */
function folderStartEnv(codes: string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-start-")));
  const cwd = path.join(root, "project");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(cwd);
  const env = { TANDEM_DATA_DIR: path.join(root, "data") };
  const boards = codes.map((code, i) => ({ root: cwd, code, name: `Board ${code}`, lastUsed: new Date(Date.UTC(2026, 10, 30, 12 - i)).toISOString() }));
  // Another folder's board: never this folder's.
  boards.push({ root: path.join(root, "elsewhere"), code: "ELSE0000", name: "Elsewhere", lastUsed: "2026-11-30T13:00:00.000Z" });
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR, "folders.json"), JSON.stringify({ boards }));
  return { cwd, env };
}

const SERVER_BOARDS: PaneBoardList = {
  ok: true,
  boards: [
    { code: "AAAA1111", name: "Board AAAA1111", updatedAt: "2026-11-30T09:00:00Z" },
    { code: "BBBB2222", name: "Board BBBB2222", updatedAt: "2026-11-30T11:00:00Z" },
    { code: "CCCC3333", name: "Other board", updatedAt: "2026-11-30T12:00:00Z" },
  ],
};
const DOWN: PaneBoardList = { ok: false, onTheWeb: false, why: "the server did not answer" };

test("with no code the pane starts on this folder's one board, a list of its several, or every board; the local screen only when no list can be read", async () => {
  const connected: string[] = [];
  const start = (codes: string[], list: PaneBoardList, connect: (code: string) => Promise<unknown> = async (c) => connected.push(c)) => {
    const { cwd, env } = folderStartEnv(codes);
    return resolvePaneStart({ cwd, env, connect, listBoards: async () => list });
  };

  // One: it opens, from this folder, once the server says it has it.
  assert.deepEqual(pick(await start(["AAAA1111"], SERVER_BOARDS)), { kind: "board", code: "AAAA1111", codeSource: { kind: "folder", of: 1 } });
  assert.deepEqual(connected, ["AAAA1111"]);

  // Several: this folder's boards only, newest used first; `a` widens to every board.
  const several = await start(["BBBB2222", "AAAA1111"], SERVER_BOARDS);
  assert.equal(several.kind, "list");
  if (several.kind !== "list") return;
  assert.equal(several.scope, "folder");
  let ui = startInBoardList(initialUi(), several.read, { folderCodes: several.folderBoards.map((b) => b.code), scope: several.scope });
  const state = mergePaneState({ ...local, questions: [] }, { ...board("X", "X"), canvas: null, code: null, codeSource: { kind: "none" }, epics: [], tickets: { epics: [], loose: [] }, proposedEpics: 0, proposedTasks: 0 });
  let text = frame(state, ui, 80).join("\n");
  assert.match(text, /Boards {2}2 boards for this folder/);
  assert.ok(text.indexOf("BBBB2222") < text.indexOf("AAAA1111"), "the most recently used first");
  assert.doesNotMatch(text, /CCCC3333/);
  assert.match(text, /a all boards/);
  ui = press(ui, k("a"));
  text = frame(state, ui, 80).join("\n");
  assert.match(text, /3 boards on this server/);
  assert.match(text, /CCCC3333/);
  assert.match(text, /a this folder only/);
  // The selection stays on the same board across the widen; Enter picks it, the same switch as `b`.
  assert.deepEqual(reduceKey(ui, k("return")).intent, { type: "switch", code: "BBBB2222", name: "Board BBBB2222" });

  // Several, the list unreadable: the newest opens, as --once does.
  assert.deepEqual(pick(await start(["BBBB2222", "AAAA1111"], DOWN)), { kind: "board", code: "BBBB2222", codeSource: { kind: "folder", of: 2 } });

  // None: every board on the server.
  const none = await start([], SERVER_BOARDS);
  assert.equal(none.kind === "list" && none.scope, "all");
  // None, and the server cannot list: the local-only screen, whose hint names b and --code.
  assert.deepEqual(pick(await start([], DOWN)), { kind: "none" });
  const bare = renderPane(state, { width: 80, color: false });
  assert.match(bare[0], /no canvas for this folder/);
  assert.match(bare.join("\n"), /b lists the boards, or start with --code CODE/);
  assert.doesNotMatch(bare.join("\n"), /tdmcli init/);

  // One that the server no longer has: the list of every board, with why.
  const gone = await start(["DEAD0000"], SERVER_BOARDS, async () => {
    throw new Error("Auth failed (404): canvas not found");
  });
  assert.equal(gone.kind, "list");
  assert.equal(gone.kind === "list" && gone.why, "Not opened Board DEAD0000, this folder's board: the server has no board with that code.");
  // One, the server down: it opens and reads as offline until the server is back.
  const down = await start(["AAAA1111"], DOWN, async () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(pick(down), { kind: "board", code: "AAAA1111", codeSource: { kind: "folder", of: 1 } });

  // --code and .mcp.json still win, with no server read.
  const { cwd, env } = folderStartEnv(["AAAA1111"]);
  const noRead = async (): Promise<never> => assert.fail("no server read");
  assert.deepEqual(pick(await resolvePaneStart({ code: "gard1234", cwd, env, connect: noRead, listBoards: noRead })), { kind: "board", code: "GARD1234", codeSource: { kind: "arg" } });
  fs.writeFileSync(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { tandem: { env: { TANDEM_CANVAS_CODE: "MCPJ0000" } } } }));
  assert.equal(pick(await resolvePaneStart({ cwd, env, connect: noRead, listBoards: noRead })).code, "MCPJ0000");
});

/** The start without the folder boards it carries. */
const pick = (s: PaneStart) => {
  const { folderBoards: _f, ...rest } = s;
  return rest as Record<string, unknown>;
};

test("--once with no code and one board used from this folder prints that board, marked as this folder's", async () => {
  const { cwd, env } = folderStartEnv(["AAAA1111"]);
  const realFetch = globalThis.fetch;
  const realWrite = process.stdout.write;
  let out = "";
  const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") return reply({ token: "t", canvasId: "c-a", canvasName: "Board AAAA1111", canvasCode: "AAAA1111" });
    if (url.pathname === "/api/canvas/epics") return reply({ epics: [] });
    if (url.pathname === "/api/canvas/actions") return reply({ actions: [] });
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
  try {
    assert.equal(await runPane(["--once"], { ...env, API_URL: "http://api.test", COLUMNS: "80" }, cwd), 0);
  } finally {
    process.stdout.write = realWrite;
    globalThis.fetch = realFetch;
  }
  const first = out.split("\n")[0];
  assert.equal(first, "Tandem  Board AAAA1111 · AAAA1111  this folder");
  assert.doesNotMatch(out, /no canvas for this folder/);
});

test("--dir runs the pane as if started there; a path that is not a folder says so in one line and exits 1", async () => {
  const { cwd, env } = folderStartEnv(["AAAA1111"]);
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-elsewhere-"));
  const realFetch = globalThis.fetch;
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  let out = "";
  let err = "";
  const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/mcp/auth") return reply({ token: "t", canvasId: "c-a", canvasName: "Board AAAA1111", canvasCode: "AAAA1111" });
    if (url.pathname === "/api/canvas/epics") return reply({ epics: [] });
    if (url.pathname === "/api/canvas/actions") return reply({ actions: [] });
    throw new Error(`unexpected request: ${url.pathname}`);
  }) as typeof globalThis.fetch;
  process.stdout.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => ((err += chunk), true)) as typeof process.stderr.write;
  try {
    const run = (argv: string[]) => runPane(argv, { ...env, API_URL: "http://api.test", COLUMNS: "80" }, elsewhere);
    assert.equal(await run(["--once", "--dir", path.relative(elsewhere, cwd)]), 0);
    assert.equal(out.split("\n")[0], "Tandem  Board AAAA1111 · AAAA1111  this folder", "the folder named, not the one it ran in");
    out = "";
    assert.equal(await run(["--line", "--dir", path.join(cwd, "missing")]), 1);
    assert.equal(await run(["--dir", path.join(cwd, "..", "data", "folders.json")]), 1);
    assert.equal(out, "", "no screen, no snapshot");
    assert.deepEqual(err.trim().split("\n"), [`tandem pane: no such folder: ${path.join(cwd, "missing")}`, `tandem pane: not a folder: ${path.join(cwd, "..", "data", "folders.json")}`]);
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    globalThis.fetch = realFetch;
  }
});

test("Enter opens a board and asks nothing, even in a folder with none; F forgets the selected board for the folder it is listed under, after a y; L does nothing", () => {
  const state = mergePaneState(local, board("GARD1234", "Garden planner"));
  const read: PaneBoardList = { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }, { code: "BIRD5678", name: "Bird survey" }, { code: "WORK0001", name: "Robot arm" }] };
  const F = { name: "f", sequence: "F", shift: true };
  const L = { name: "l", sequence: "L", shift: true };
  // Nothing used here: Enter on another board switches at once, with no question.
  const bare = withBoardList(reduceKey(withState(initialUi(), state), k("b")).ui, read, { current: "GARD1234", folderName: "~/code/shop" });
  const onBird = { ...bare, boards: { ...bare.boards!, selected: "BIRD5678" } };
  const opened = reduceKey(onBird, k("return"));
  assert.deepEqual(opened.intent, { type: "switch", code: "BIRD5678", name: "Bird survey" });
  assert.equal(opened.ui.mode, "browse");
  assert.equal(opened.ui.boards, undefined, "the list closes, as a switch closes it");
  // A board used from no folder (listed by age): F does nothing. L does nothing anywhere.
  assert.deepEqual(reduceKey(onBird, F), { ui: onBird });
  assert.deepEqual(reduceKey(onBird, L), { ui: onBird });
  assert.ok(!("L" in BOARD_LIST_KEYS) && !("l" in BOARD_LIST_KEYS) && !("f" in BOARD_LIST_KEYS) && "F" in BOARD_LIST_KEYS);

  // Bird used from this folder, the robot arm board from the workspace above it.
  const links = [
    { folder: "~/code/shop", code: "BIRD5678", lastUsed: "2026-11-30T12:00:00Z" },
    { folder: "~/code", code: "WORK0001", lastUsed: "2026-11-30T11:00:00Z" },
  ];
  const used = withBoardList(reduceKey(withState(initialUi(), state), k("b")).ui, read, { current: "GARD1234", folderCodes: ["BIRD5678"], folderName: "~/code/shop", nearby: ["~/code"], links });
  const forgetting = reduceKey({ ...used, boards: { ...used.boards!, selected: "BIRD5678" } }, F).ui;
  assert.equal(forgetting.mode, "board");
  for (const width of [80, 140]) {
    const lines = frame(state, forgetting, width);
    for (const l of lines) assert.ok(visibleWidth(l) <= width, l);
    assert.match(lines.join("\n"), /Forget Bird survey \(BIRD5678\) for ~\/code\/shop\ntdm there stops listing it\. The board itself is not touched\.\ny forget · any key cancels/);
  }
  assert.deepEqual(reduceKey(forgetting, k("y")).intent, { type: "forgetBoard", code: "BIRD5678", name: "Bird survey", folder: "~/code/shop" });
  assert.equal(reduceKey(forgetting, k("n")).intent, undefined, "any other key sends nothing");
  assert.ok(reduceKey(forgetting, k("n")).ui.boards, "and the list stays open");
  // Under Used from ~/code: forgotten for that folder.
  const fromWs = reduceKey({ ...used, boards: { ...used.boards!, selected: "WORK0001" } }, F).ui;
  assert.deepEqual(reduceKey(fromWs, k("y")).intent, { type: "forgetBoard", code: "WORK0001", name: "Robot arm", folder: "~/code" });
  assert.equal(describeForgotten("Bird survey", "~/code/shop", 1), "Forgot Bird survey for ~/code/shop. The board itself is untouched.");
});

test("opening a board in a folder records it there, asking nothing; opening it again only refreshes when", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pane-boards-open-")));
  const env = { TANDEM_DATA_DIR: path.join(root, "data") };
  try {
    assert.deepEqual(boardsForFolder(root, env), []);
    assert.equal(await recordOpenedBoard("BIRD5678", "Bird survey", root, env), true);
    const first = boardsForFolder(root, env);
    assert.deepEqual(first.map((b) => [b.root, b.code, b.name]), [[root, "BIRD5678", "Bird survey"]]);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(await recordOpenedBoard("BIRD5678", "Bird survey", root, env), true);
    const again = JSON.parse(fs.readFileSync(path.join(env.TANDEM_DATA_DIR, "folders.json"), "utf8")).boards;
    assert.equal(again.length, 1, "one entry per folder and board");
    assert.ok(again[0].lastUsed > first[0].lastUsed, "lastUsed refreshed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("home with no board used from this folder says so and leads with all boards and a new board; no link anywhere", () => {
  const home = startAtHome(initialUi(), []);
  for (const width of [80, 140]) {
    const lines = renderFrame(null, home, { width, height: width === 80 ? 24 : 40, color: false, home: { info: { version: "3.2.0", host: "127.0.0.1:7891", server: "live", folder: "~/code/shop/apps/web", boardFolder: "~/code/shop" } } });
    for (const l of lines) assert.ok(visibleWidth(l) <= width, l);
    const text = lines.join("\n");
    assert.match(text, /No board has been used from ~\/code\/shop yet\./);
    assert.match(text, /All boards +b\n+ +New board +n\n\n +Rules +r\n+ +Repos +v\n+ +Quit +q/);
    assert.doesNotMatch(text, /link/i);
  }
  assert.deepEqual(reduceKey(home, k("return")).intent, { type: "boards" }, "Enter on the first row lists every board");
  assert.deepEqual(reduceKey(home, k("n")).ui.prompt?.purpose, { kind: "boardName" });
  assert.equal(reduceKey(home, k("l")).intent, undefined, "l does nothing");
  // The board list, its hints and --help say nothing of linking.
  const list = withBoardList(reduceKey(initialUi(), k("b")).ui, { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }] }, { folderCodes: ["GARD1234"], folderName: "~/code/shop" });
  for (const width of [80, 140]) assert.doesNotMatch(renderFrame(null, list, { width, height: 24, color: false, folder: "~/code/shop" }).join("\n"), /link/i);
  assert.doesNotMatch(paneHelp(), /\blink|unlink|linked to/i);
});

test("a pane with no board follows a board an agent makes from the workspace folder above it, home included; the owner's own open is not news", async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pane-boards-ws-")));
  const env = { TANDEM_DATA_DIR: path.join(base, "data") };
  const ws = path.join(base, "northstar");
  const repo = path.join(ws, "VRTeleop");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "init", "-q"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, stdio: "ignore" });
  try {
    const follower = folderFollower({ cwd: repo, env, known: [] });
    assert.deepEqual(follower.check(), []);
    // The owner opens a board in the pane: recorded here, and not news.
    follower.know("MINE0001");
    await recordOpenedBoard("MINE0001", "Mine", repo, env);
    assert.deepEqual(follower.check(), []);
    // An agent launched from the workspace folder makes a board.
    let ui = startAtHome(initialUi(), []);
    const switched: string[] = [];
    const notes: string[] = [];
    const onFolders = followFolderBoards({
      check: follower.check,
      following: () => !!ui.home && switched.length === 0,
      current: () => undefined,
      switchTo: (b) => switched.push(b.code),
      note: (t) => notes.push(t),
    });
    await recordBoardUse({ code: "ROBO0001", name: "Robot arm", dir: ws }, env);
    onFolders();
    assert.deepEqual(switched, ["ROBO0001"], "home switches to it");
    assert.deepEqual(notes, []);
    // Another unrelated folder's board is not this folder's.
    await recordBoardUse({ code: "ELSE0001", name: "Elsewhere", dir: base }, env);
    onFolders();
    assert.deepEqual(switched, ["ROBO0001"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the list reads as groups: this folder, each other folder (newest used first), then the rest by age with Older folded; i or Enter folds a heading, / and a narrow it", () => {
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const at = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
  const read: PaneBoardList = {
    ok: true,
    boards: [
      { code: "SHOP0001", name: "Shop", updatedAt: at(0.1) },
      { code: "TEST0001", name: "test board", updatedAt: at(0.01) },
      { code: "TAND0001", name: "tandem planning", updatedAt: at(0.5) },
      { code: "GARD0001", name: "Garden planner", updatedAt: at(3) },
      { code: "KITC0001", name: "Kitchen remodel", updatedAt: at(12) },
      { code: "OLDB0001", name: "hackathon", updatedAt: at(60) },
    ],
  };
  const links = [
    { folder: "~/garden", code: "GARD0001", lastUsed: at(3) },
    { folder: "~/coding-project/agentcanvas", code: "TAND0001", lastUsed: at(0.5) },
    { folder: "~/code/shop", code: "SHOP0001", lastUsed: at(0.1) },
  ];
  const ui = withBoardList(reduceKey(initialUi(), k("b")).ui, read, { folderCodes: ["SHOP0001"], folderName: "~/code/shop", links, readAt: NOW });
  const text = (u: PaneUi, width = 100) => renderFrame(null, u, { width, height: 40, color: false, now: NOW, folder: "~/code/shop" }).join("\n");
  const shown = text(ui);
  const order = ["This folder  ~/code/shop  1 board", "Used from ~/coding-project/agentcanvas  1 board", "Used from ~/garden  1 board", "This week  1 board", "This month  1 board", "Older  1 board"].map((h) => shown.indexOf(`── ${h} `));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `groups in order:\n${shown}`);
  assert.match(shown, /^Tandem {2}~\/code\/shop {2}no board open$/m, "the header names the folder when no board is open");
  assert.match(shown, /── Older {2}1 board ─+ folded ──/);
  assert.doesNotMatch(shown, /hackathon/, "Older starts folded");
  assert.equal(ui.boards?.selected, "SHOP0001", "the selection starts on this folder's board");

  // j moves over headings and boards as one list; Enter (or i) on a heading opens or folds it.
  const keys = (u: PaneUi, n: number) => press(u, ...Array.from({ length: n }, () => k("j")));
  const onOlder = keys(ui, 20);
  assert.equal(onOlder.boards?.selected, "group:older");
  assert.match(text(reduceKey(onOlder, k("return")).ui), /hackathon +OLDB0001\n +changed 60d/);
  assert.match(text(reduceKey(onOlder, k("i")).ui), /hackathon/);
  assert.equal(reduceKey(onOlder, k("return")).intent, undefined, "a heading is not a board to switch to");
  const folded = reduceKey(press(ui, k("k")), k("i")).ui;
  assert.equal(folded.boards?.selected, "group:here");
  assert.doesNotMatch(text(folded), /Shop +SHOP0001/, "This folder folded");

  // / narrows every group by name, code or folder, hides the empty ones, and opens Older.
  const filtered = press(ui, k("/", "/"), ..."agentc".split("").map((c) => k(c)));
  assert.match(text(filtered), /1 of 6 match "agentc"/);
  assert.match(text(filtered), /tandem planning/);
  assert.doesNotMatch(text(filtered), /This folder|Older|Shop/);
  assert.match(text(press(ui, k("/", "/"), ..."hack".split("").map((c) => k(c)))), /── Older {2}1 board ─+\n\n.*hackathon/);
  // a: this folder's group alone.
  const only = text(press(ui, k("a")));
  assert.match(only, /1 board for this folder/);
  assert.doesNotMatch(only, /tandem planning|~\/garden|This week/);

  // A folder above this one (its workspace): its group comes right after This folder, and `a` keeps it.
  const withWs = withBoardList(reduceKey(initialUi(), k("b")).ui, read, { folderCodes: ["SHOP0001"], folderName: "~/code/shop", nearby: ["~/garden"], links, readAt: NOW });
  const wsShown = text(withWs);
  const wsOrder = ["This folder  ~/code/shop", "Used from ~/garden", "Used from ~/coding-project/agentcanvas", "This week"].map((h) => wsShown.indexOf(`── ${h} `));
  assert.ok(wsOrder.every((i, n) => i > 0 && (n === 0 || i > wsOrder[n - 1])), `the workspace's group second:\n${wsShown}`);
  const wsOnly = text(press(withWs, k("a")));
  assert.match(wsOnly, /2 boards for this folder/);
  assert.match(wsOnly, /Used from ~\/garden/);
  assert.doesNotMatch(wsOnly, /tandem planning|This week/);
});

test("each board is two lines: its name and code, then its facts in order; spaced on a tall screen, the selection whole at the end of a long list, j board to board", () => {
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  const at = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
  const long = "Factory Ops rebuild: data requests, site visits and the weekly ops review";
  const read: PaneBoardList = {
    ok: true,
    boards: [
      { code: "SHOP0001", name: "Shop", updatedAt: at(0.1), createdAt: at(3), approvalPolicy: "auto" },
      { code: "TAND0001", name: "tandem planning", updatedAt: at(0.2), createdAt: "2026-11-10T12:00:00Z", approvalPolicy: "" },
      { code: "GATE0001", name: "gate test", updatedAt: at(0.3), createdAt: at(0), approvalPolicy: "strict" },
      { code: "GATE0002", name: "gate test", updatedAt: at(0.4), createdAt: at(2), approvalPolicy: "peer" },
      { code: "LONG0001", name: long, updatedAt: at(0.5) },
      ...Array.from({ length: 20 }, (_, i) => ({ code: `MORE${String(i).padStart(4, "0")}`, name: `board ${i}`, updatedAt: at(1 + i) })),
    ],
  };
  const links = [
    { folder: "~/code/shop", code: "SHOP0001", lastUsed: at(0.1) },
    { folder: "~/elsewhere", code: "SHOP0001", lastUsed: at(5) },
  ];
  let ui = withBoardList(reduceKey(initialUi(), k("b")).ui, read, { folderCodes: ["SHOP0001"], folderName: "~/code/shop", links, readAt: NOW });
  ui = withBoardStats(ui, { SHOP0001: { ok: true, total: 5, done: 4, states: { done: 4, executing: 1 }, waiting: 2, working: 1 } });
  const lines = (u: PaneUi, width: number, height: number) => renderFrame(null, u, { width, height, color: false, now: NOW, folder: "~/code/shop" });
  const text = (u: PaneUi, width = 120, height = 40) => lines(u, width, height).join("\n");

  // Line 2: the counts first (bar, done of total, waiting, working), then changed, the other folder, made, the policy.
  assert.match(text(ui, 140), /› Shop +SHOP0001\n {2}│ [█▓]{10} 4\/5 done · 2 waiting · 1 working · changed 2h · used from ~\/elsewhere · made 3d ago · approve by exception\n/);
  // Uncounted: the facts alone; an empty policy is epic; the two "gate test" told apart by their second lines.
  assert.match(text(ui), / {4}tandem planning +TAND0001\n {4}changed 4h · made Nov 10 · each epic needs approval\n/);
  assert.match(text(ui), / {4}gate test +GATE0001\n {4}changed 7h · made today · each ticket needs approval\n/);
  assert.match(text(ui), / {4}gate test +GATE0002\n {4}changed 9h · made 2d ago · agents review\n/);
  // The name is not cut while the screen has room for it.
  assert.match(text(ui), new RegExp(`${long} +LONG0001`));
  // Narrow: the policy goes first, then the made date; the counts and changed stay.
  assert.match(text(ui, 48), / {4}changed 4h · made Nov 10\n/);
  assert.match(text(ui, 26), / {4}changed 4h\n/);

  // A blank row between boards at 40 rows, none at 24; the blank rows around a heading either way.
  assert.match(text(ui, 120, 40), /TAND0001\n.*\n\n {4}gate test/);
  assert.match(text(ui, 120, 24), /TAND0001\n.*\n {4}gate test/);
  assert.match(text(ui, 120, 24), /\n\n── This week {2}10 boards ─+\n\n {4}tandem planning/);

  // j moves board to board; at the last board of a long list both its lines show, and ↑ counts the boards above.
  assert.equal(press(ui, k("j")).boards?.selected, "group:week");
  assert.equal(press(ui, k("j"), k("j"), k("j")).boards?.selected, "GATE0001");
  const last = press(ui, k("G"));
  assert.equal(last.boards?.selected, "MORE0019");
  for (const [w, h] of [[80, 24], [120, 40], [50, 16]] as const) {
    const shown = lines(last, w, h);
    const i = shown.findIndex((l) => /› board 19 +MORE0019$/.test(l));
    assert.ok(i > 0 && /│ changed 20d$/.test(shown[i + 1]), `the last board whole at ${w}x${h}:\n${shown.join("\n")}`);
    assert.match(shown.join("\n"), /↑ \d+ more/);
    assert.ok(shown.every((l) => visibleWidth(l) <= w));
  }
  const small = lines(last, 80, 24).join("\n");
  const shownBoards = (small.match(/ (SHOP|TAND|GATE|LONG|MORE)\d{4}$/gm) ?? []).length;
  assert.ok(shownBoards >= 6);
  assert.match(small, new RegExp(`↑ ${25 - shownBoards} more\n`), "the boards above, not the rows");
});

test("the counts of a board linked to a folder: one read after its handshake, 8 boards at most, a quiet placeholder until they answer", async () => {
  // Which boards: those linked to a folder, in the list's order, 8 at most, none counted twice; never one linked to no folder.
  const many: PaneBoardList = { ok: true, boards: Array.from({ length: 12 }, (_, i) => ({ code: `LINK000${i}`.slice(-8), name: `b${i}` })) };
  const linksOf = many.ok ? many.boards.slice(0, 10).map((b, i) => ({ folder: i < 2 ? "~/code/shop" : "~/elsewhere", code: b.code, lastUsed: "2026-11-30T00:00:00Z" })) : [];
  const view = { read: many, folderCodes: ["LINK0000", "LINK0001"], folderName: "~/code/shop", links: linksOf };
  assert.deepEqual(boardsToCount(view), ["LINK0000", "LINK0001", "LINK0002", "LINK0003", "LINK0004", "LINK0005", "LINK0006", "LINK0007"]);
  assert.deepEqual(boardsToCount({ ...view, stats: { LINK0000: { reading: true }, LINK0001: { ok: false } } }).slice(0, 2), ["LINK0001", "LINK0002"]);

  const srv = await fakeServer((s) => {
    if (s.method === "GET" && s.path === "/api/canvas/actions?type=task&assignee=agent" && s.headers.authorization === "Bearer jwt-shop")
      return json({ actions: [
        { id: "t1", state: "done" }, { id: "t2", state: "done" }, { id: "t3", state: "executing", claimedBy: "agent-a" },
        { id: "t4", state: "executing", claimedBy: "agent-a" }, { id: "t5", state: "executing", claimedBy: "agent-b" }, { id: "t6", state: "proposed" },
      ] });
    return undefined;
  });
  try {
    const token = async (code: string) => (code === "SHOP0001" ? "jwt-shop" : Promise.reject(new Error("Auth failed (403)")));
    const stats = await loadBoardStats("SHOP0001", { apiUrl: srv.apiUrl, token });
    assert.deepEqual(stats, { ok: true, total: 6, done: 2, states: { done: 2, executing: 3, proposed: 1 }, waiting: 1, working: 2 });
    assert.deepEqual(srv.paths(), ["GET /api/canvas/actions?type=task&assignee=agent"], "the one read after the handshake");
    assert.deepEqual(await loadBoardStats("PRIV0001", { apiUrl: srv.apiUrl, token }), { ok: false });

    const read: PaneBoardList = { ok: true, boards: [{ code: "SHOP0001", name: "Shop" }, { code: "TEST0001", name: "test board", updatedAt: "2026-11-30T12:00:00Z" }] };
    let ui = withBoardList(reduceKey(initialUi(), k("b")).ui, read, { folderCodes: ["SHOP0001"], folderName: "~/code/shop", readAt: Date.parse("2026-12-01T12:00:00Z") });
    const text = () => renderFrame(null, ui, { width: 100, height: 20, color: false, now: Date.parse("2026-12-01T12:00:00Z") }).join("\n");
    ui = withBoardStats(ui, { SHOP0001: { reading: true } });
    assert.match(text(), /Shop +SHOP0001\n +│ ·{10}\n/);
    ui = withBoardStats(ui, { SHOP0001: stats });
    assert.match(text(), /Shop +SHOP0001\n +│ [█▓▒░]{10} 2\/6 done · 1 waiting · 2 working\n/);
    assert.match(text(), /test board +TEST0001\n {4}changed 1d\n/, "a board linked to no folder shows no counts");
  } finally {
    await srv.close();
  }
});

test("N in the list makes a board as the owner: POST /api/canvases with the name and the cookie, then the switch to the code it returns", async () => {
  const srv = await fakeServer((s) => {
    if (s.method === "POST" && s.path === "/api/canvases") return json({ id: "c-9", code: "NEWB0001", name: JSON.parse(s.body).name }, 201);
    return localRoutes()(s);
  });
  try {
    const out = await createBoardFromPane("  Kitchen\x07 remodel ", { check: () => [], apiUrl: srv.apiUrl });
    assert.deepEqual([out.created, out.code, out.name], [true, "NEWB0001", "Kitchen remodel"]);
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /", "POST /api/canvases"]);
    const post = srv.seen.at(-1)!;
    assert.deepEqual(JSON.parse(post.body), { name: "Kitchen remodel" });
    assert.equal(post.headers.cookie, `tandem_session=${COOKIE}`, "the cookie makes it the owner's");
    assert.equal(post.headers.authorization, undefined, "no canvas token");
    assert.equal(post.headers["x-tandem-agent"], undefined);
    // The pane goes to it the way Enter on its row does.
    assert.deepEqual(switchToCreated(out), { type: "switch", code: "NEWB0001", name: "Kitchen remodel" });
    assert.equal(describeCreatedBoard(out), "Created Kitchen remodel (NEWB0001).");

    // The terminal check refuses: no request at all, and nothing to switch to.
    srv.seen.length = 0;
    const refused = await createBoardFromPane("x", { check: () => ["this process runs inside a Claude Code session"], apiUrl: srv.apiUrl });
    assert.equal(refused.created, false);
    assert.equal(srv.seen.length, 0);
    assert.equal(switchToCreated(refused), undefined);
    assert.match(describeCreatedBoard(refused), /^Not created: this process runs inside a Claude Code session\.$/);
  } finally {
    await srv.close();
  }

  // Recorded for this folder, as a board an agent makes is.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pane-boards-new-"));
  const env = { TANDEM_DATA_DIR: path.join(root, "data") };
  await recordCreatedBoard("NEWB0001", "Kitchen remodel", root, env);
  assert.deepEqual(boardsForFolder(root, env).map((b) => [b.code, b.name]), [["NEWB0001", "Kitchen remodel"]]);
});

test("N asks for a name, Enter shows what will be made, y sends it and any other key does not; the list stays open", () => {
  const state = mergePaneState(local, board("GARD1234", "Garden planner"));
  const read: PaneBoardList = { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }] };
  const open = withBoardList(reduceKey(withState(initialUi(), state), k("b")).ui, read, { current: "GARD1234" });
  const naming = reduceKey(open, { name: "n", sequence: "N", shift: true }).ui;
  assert.equal(naming.mode, "prompt");
  const typed = press(naming, ..."Kitchen".split("").map((c) => k(c)));
  const asking = reduceKey(typed, k("return")).ui;
  assert.equal(asking.mode, "board");
  for (const width of [80, 140]) {
    const lines = renderFrame(state, asking, { width, height: 24, color: false, frames: true });
    for (const l of lines) assert.ok(visibleWidth(l) <= width, l);
    assert.match(lines.join("\n"), /Create the board "Kitchen"\ny create on auto · e create on plan · any key cancels/);
    assert.match(lines.join("\n"), /Garden planner/, "the list stays drawn behind the question");
  }
  // y: auto, the policy a new board starts on; e: plan (`epic` on the wire). Never "on epic".
  const createLine = renderFrame(state, asking, { width: 80, height: 24, color: false, frames: true }).join(" ");
  assert.match(createLine, /y create on auto · /);
  assert.match(createLine, /e create on plan/);
  assert.doesNotMatch(createLine, /on epic/);
  assert.deepEqual(reduceKey(asking, k("y")).intent, { type: "createBoard", name: "Kitchen", policy: "auto" });
  assert.deepEqual(reduceKey(asking, k("e")).intent, { type: "createBoard", name: "Kitchen", policy: "epic" });
  const no = reduceKey(asking, k("n"));
  assert.equal(no.intent, undefined);
  assert.equal(no.ui.mode, "browse");
  assert.ok(no.ui.boards, "the list stays open");
  // Esc in the prompt sends nothing; an empty name submits nothing.
  assert.equal(reduceKey(naming, k("escape")).ui.mode, "browse");
  assert.equal(reduceKey(naming, k("return")).ui.mode, "prompt");
});

/** A local server holding board SHOP0001: its tickets (one executing when `busy`), epics and documents, and the owner routes. */
function boardRoutes(busy: { now: boolean }) {
  return (s: Seen): Reply | undefined => {
    const bearer = s.headers.authorization === "Bearer jwt-shop";
    if (s.method === "GET" && s.path === "/c/SHOP0001") return { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } };
    if (s.method === "GET" && s.path === "/api/canvas/actions?type=task" && bearer)
      return json({ actions: [
        { id: "t1", ticketId: "TDM-1", state: busy.now ? "executing" : "done", claimedBy: "agent-a", payload: { title: "One" } },
        { id: "t2", ticketId: "TDM-2", state: "approved", payload: { title: "Two" } },
      ] });
    if (s.method === "GET" && s.path === "/api/canvas/actions?type=epic" && bearer) return json({ actions: [{ id: "e1", state: "approved" }] });
    if (s.method === "GET" && s.path === "/api/canvas/documents" && bearer) return json({ documents: [{ id: "f", type: "folder" }, { id: "d1", type: "notes" }, { id: "d2", type: "notes" }, { id: "d3", type: "roadmap" }] });
    if (s.method === "PATCH" && s.path === "/api/canvases/SHOP0001/name") return json({ name: JSON.parse(s.body).name });
    if (s.method === "DELETE" && s.path === "/api/canvases/SHOP0001") return json({ ok: "true" });
    return localRoutes()(s);
  };
}

test("R renames and D deletes as the owner: the cookie and no canvas token, the delete only after a fresh read finds nothing executing", async () => {
  const busy = { now: false };
  const srv = await fakeServer(boardRoutes(busy));
  const token = async (code: string) => (code === "SHOP0001" ? "jwt-shop" : Promise.reject(new Error("no such board")));
  const refusing = () => ["this process runs inside a Claude Code session"];
  try {
    const renamed = await renameBoardFromPane("SHOP0001", "Shop", " Shop 2 ", { check: () => [], apiUrl: srv.apiUrl });
    assert.equal(renamed.renamed, true);
    assert.deepEqual(srv.paths(), ["GET /api/config", "GET /c/SHOP0001", "PATCH /api/canvases/SHOP0001/name"]);
    const patch = srv.seen.at(-1)!;
    assert.deepEqual(JSON.parse(patch.body), { name: "Shop 2" });
    assert.equal(patch.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(patch.headers.authorization, undefined);
    assert.equal(describeRenamed(renamed), "Renamed Shop to Shop 2.");

    // What it holds: folders are not documents; the executing ticket names its holder.
    busy.now = true;
    const held = await loadBoardContents("SHOP0001", { apiUrl: srv.apiUrl, token });
    assert.ok(held.ok);
    assert.deepEqual([held.tickets, held.epics, held.documents], [2, 1, 3]);
    assert.match(executingRefusal(held)!, /^1 ticket on it is being worked \(TDM-1 held by agent-a\)/);

    // Executing at the moment of the delete: nothing is sent.
    srv.seen.length = 0;
    const stopped = await deleteBoardFromPane("SHOP0001", "Shop", { check: () => [], apiUrl: srv.apiUrl, token });
    assert.equal(stopped.deleted, false);
    assert.equal(srv.seen.some((x) => x.method === "DELETE"), false);
    assert.match(describeDeletedBoard(stopped), /^Not deleted: 1 ticket on it is being worked \(TDM-1 held by agent-a\)/);

    busy.now = false;
    srv.seen.length = 0;
    const gone = await deleteBoardFromPane("SHOP0001", "Shop", { check: () => [], apiUrl: srv.apiUrl, token });
    assert.equal(gone.deleted, true);
    assert.deepEqual(srv.paths(), [
      "GET /api/config",
      "GET /api/canvas/actions?type=task",
      "GET /api/canvas/actions?type=epic",
      "GET /api/canvas/documents",
      "GET /c/SHOP0001",
      "DELETE /api/canvases/SHOP0001",
    ]);
    const del = srv.seen.at(-1)!;
    assert.equal(del.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(del.headers.authorization, undefined, "the route takes the cookie and nothing else");
    assert.equal(del.headers["x-tandem-agent"], undefined);
    assert.equal(describeDeletedBoard(gone), "Deleted Shop (SHOP0001) with its 2 tickets, 1 epic and 3 documents.");

    // The terminal check refuses: no request at all, for either.
    srv.seen.length = 0;
    assert.equal((await renameBoardFromPane("SHOP0001", "Shop", "x", { check: refusing, apiUrl: srv.apiUrl })).renamed, false);
    assert.equal((await deleteBoardFromPane("SHOP0001", "Shop", { check: refusing, apiUrl: srv.apiUrl, token })).deleted, false);
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }

  // A deleted board leaves folders.json, in every folder; the others stay.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pane-boards-del-"));
  const env = { TANDEM_DATA_DIR: path.join(root, "data") };
  fs.mkdirSync(env.TANDEM_DATA_DIR, { recursive: true });
  const at = "2026-11-29T12:00:00.000Z";
  fs.writeFileSync(path.join(env.TANDEM_DATA_DIR, "folders.json"), JSON.stringify({ boards: [
    { root, code: "SHOP0001", name: "Shop", lastUsed: at },
    { root: "/elsewhere", code: "SHOP0001", name: "Shop", lastUsed: at },
    { root, code: "GARD1234", name: "Garden planner", lastUsed: at },
  ] }));
  forgetDeletedBoard("shop0001", env);
  const left = JSON.parse(fs.readFileSync(path.join(env.TANDEM_DATA_DIR, "folders.json"), "utf8")).boards.map((b: { code: string }) => b.code);
  assert.deepEqual(left, ["GARD1234"]);
});

test("R and D in the list: R asks for the name, and Enter renames; D asks for the code typed out; nothing is sent on any other answer; the list after the board on screen goes", () => {
  const state = mergePaneState(local, board("SHOP0001", "Shop"));
  const read: PaneBoardList = { ok: true, boards: [{ code: "SHOP0001", name: "Shop" }, { code: "GARD1234", name: "Garden planner" }] };
  const open = withBoardList(reduceKey(withState(initialUi(), state), k("b")).ui, read, { current: "SHOP0001" });
  const R = { name: "r", sequence: "R", shift: true };
  const D = { name: "d", sequence: "D", shift: true };

  // Rename: the prompt holds the name it has; Enter sends it, with no y after; Esc does not.
  const naming = reduceKey(open, R).ui;
  assert.equal(naming.prompt?.text, "Shop");
  const renamed = reduceKey(press(naming, k("2")), k("return"));
  assert.deepEqual([renamed.ui.mode, renamed.intent], ["browse", { type: "renameBoard", code: "SHOP0001", from: "Shop", to: "Shop2" }]);
  assert.equal(reduceKey(press(naming, k("2")), k("escape")).intent, undefined);
  // The same name sends nothing.
  assert.deepEqual([reduceKey(naming, k("return")).ui.mode, reduceKey(naming, k("return")).intent], ["browse", undefined]);

  // Delete: D only asks for the read; the code typed out sends it; y, or the wrong code, does not.
  assert.deepEqual(reduceKey(open, D).intent, { type: "deleteCheck", code: "SHOP0001", name: "Shop" });
  const typing = askDeleteBoard(open, "SHOP0001", "Shop", { tickets: 12, epics: 3, documents: 4, executing: [] });
  for (const width of [80, 140]) {
    const lines = frame(state, typing, width);
    for (const l of lines) assert.ok(visibleWidth(l) <= width, l);
    const text = lines.join(" ");
    assert.match(text, /Delete "Shop" \(SHOP0001\) and everything on it\? This cannot be undone\./);
    assert.match(text, /12 tickets, 3 epics and 4 documents/);
  }
  assert.equal(reduceKey(typing, k("y")).intent, undefined, "y types, it does not delete");
  assert.deepEqual(reduceKey(press(typing, ..."GARD1234".split("").map((c) => k(c))), k("return")).intent, { type: "deleteMismatch", typed: "GARD1234", code: "SHOP0001" });
  assert.deepEqual(reduceKey(press(typing, ..."shop0001".split("").map((c) => k(c))), k("return")).intent, { type: "deleteBoard", code: "SHOP0001", name: "Shop" });
  assert.equal(reduceKey(typing, k("escape")).intent, undefined);

  // After the board on screen is deleted: the list open (to be read again), nothing of the old board left, and once read nothing marked on screen.
  const after = deletedBoardUi({ ...open, mode: "browse", prompt: undefined });
  assert.deepEqual(after.boards, {});
  assert.deepEqual([after.board.epics.length, after.boardKey, after.plan], [0, undefined, undefined]);
  const empty = mergePaneState(local, { ...board("", ""), code: null, canvas: null, epics: [], tickets: { epics: [], loose: [] }, proposedEpics: 0, proposedTasks: 0 });
  const relisted = withBoardList(after, { ok: true, boards: [{ code: "GARD1234", name: "Garden planner" }] }, {});
  const text = frame(empty, relisted, 80).join("\n");
  assert.match(text, /Garden planner/);
  assert.doesNotMatch(text, /SHOP0001|on screen/);
});

test("home: its keys are the only ones while it is open; a number or Enter switches to that board, b lists every board, n names a new one, r opens Rules, Esc and H close it", () => {
  const state = mergePaneState(local, board("GARD1234", "Garden planner"));
  const boards = [
    { code: "GARD1234", name: "Garden planner" },
    { code: "BIRD5678", name: "Bird survey" },
  ];
  // A card on screen and a proposed epic row: the answer, approve, reject and move keys would all act without home.
  const under = withState(initialUi(), state);
  assert.equal(reduceKey(under, k("n")).intent?.type, "answer");
  const home = startAtHome(under, boards);
  for (const key of [k("y"), { name: "a", sequence: "A", shift: true }, { name: "x", sequence: "X", shift: true }, { name: "m", sequence: "M", shift: true }, k("space", " "), k("i"), k("tab"), k("u"), k("6"), k("d"), k("s")]) {
    const out = reduceKey(home, key);
    assert.equal(out.intent, undefined, `${key.sequence ?? key.name} sends nothing`);
    assert.deepEqual(out.ui, home, `${key.sequence ?? key.name} changes nothing`);
  }
  assert.ok(!("y" in HOME_KEYS) && !("A" in HOME_KEYS) && !("X" in HOME_KEYS) && !("M" in HOME_KEYS) && !("tab" in HOME_KEYS));

  // Up and down over the rows, stopping at both ends; Enter does the selected row's action.
  assert.equal(press(home, k("k")).home?.selected, 0);
  assert.equal(press(home, k("down"), k("down"), k("down"), k("down"), k("down"), k("down"), k("down"), k("down")).home?.selected, 6, "2 boards and 5 actions");
  assert.deepEqual(reduceKey(press(home, k("j")), k("return")).intent, { type: "switch", code: "BIRD5678", name: "Bird survey" });
  assert.deepEqual(reduceKey(home, k("2")).intent, { type: "switch", code: "BIRD5678", name: "Bird survey" });
  assert.ok(reduceKey(home, k("2")).ui.home, "home stays until the switch is in, so a refusal shows on it");
  assert.equal(reduceKey(home, k("3")).intent, undefined, "no third board");

  const list = reduceKey(home, k("b"));
  assert.deepEqual([list.intent, !!list.ui.boards, !!list.ui.home], [{ type: "boards" }, true, true], "the board list opens over home");
  assert.deepEqual(reduceKey(list.ui, k("escape")).ui.boards, undefined, "and Esc there is back on home");
  const named = reduceKey(home, k("n")).ui;
  assert.deepEqual([named.mode, named.prompt?.purpose], ["prompt", { kind: "boardName" }], "n: the board list's create, its name first");
  const rules = reduceKey(home, k("r")).ui;
  assert.deepEqual([rules.home, rules.section], [undefined, "rules"]);
  assert.deepEqual(reduceKey(home, k("q")).intent, { type: "quit" });
  const closed = { ...under, homeBoards: boards };
  assert.deepEqual(reduceKey(home, k("escape")).ui, closed, "Esc closes it: everything under it as it was");
  const H = { name: "h", sequence: "H", shift: true };
  assert.deepEqual(reduceKey(home, H).ui, closed);

  // H opens it from the board; a plain h still flips cards.
  const opened = reduceKey(under, H).ui;
  assert.deepEqual(opened.home, { selected: 0 });
  assert.equal(reduceKey(under, k("h")).ui.home, undefined);
  // A board recorded for this folder while home is open goes on its list, the selection kept on its row; a switch closes home.
  const more = withHomeBoards(press(home, k("j")), [{ code: "NEWB0000", name: "New one" }, ...boards]);
  assert.deepEqual([more.homeBoards?.[0].code, more.home?.selected], ["NEWB0000", 2]);
  assert.equal(switchedUi(more).home, undefined);
});
