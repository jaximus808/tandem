/**
 * `tandem-mcp pane`: the live feed (pane/live.ts). Every watcher, socket and
 * timer is a fake driven by hand: no real sleeps, no server, nothing on
 * :7891. The tests that write files point TANDEM_DECISIONS or TANDEM_DATA_DIR
 * at a temp dir.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { alertsFor } from "../src/pane/alert.js";
import { applyAnswer } from "../src/pane/answer.js";
import { paneHelp, renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type PaneUi } from "../src/pane/keys.js";
import {
  boardChanged,
  boardChanges,
  createBoardFlashes,
  createPaneFeed,
  folderFollower,
  followFolderBoards,
  paneSocketUrl,
  runtimeSocket,
  withoutQuestions,
  type PaneFeedOptions,
  type PaneSocket,
  type PaneTimers,
} from "../src/pane/live.js";
import { loadPaneLocal, mergePaneState, switchedBoard, type PaneBoard, type PaneLocal, type PaneState, type PaneTicketRow } from "../src/pane/state.js";
import { fleetEventOfMessage } from "../src/pane/fleet.js";
import { writeQuestions, type DecisionQuestion } from "../src/vcs.js";

/** Virtual time: timers run only when `advance` reaches them, in order. */
function liveClock() {
  let now = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: PaneTimers = {
    setTimeout: (fn, ms) => {
      due.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (h) => void due.delete(h as number),
  };
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return {
    timers,
    settle,
    pending: () => due.size,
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

type FakeSocket = PaneSocket & { url: string; closed: boolean; sent: unknown[]; open(): void; say(data: string): void; drop(): void };

function liveSockets() {
  const made: FakeSocket[] = [];
  const factory = (url: string): PaneSocket => {
    const s: FakeSocket = {
      url,
      closed: false,
      sent: [],
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close() {
        s.closed = true;
      },
      open: () => s.onopen?.({}),
      say: (data) => s.onmessage?.({ data }),
      drop: () => s.onclose?.({}),
    };
    // A real WebSocket has send; the pane must never call it.
    (s as unknown as { send: (d: unknown) => void }).send = (d) => s.sent.push(d);
    made.push(s);
    return s;
  };
  return { made, factory };
}

function liveWatch(opts: { failFirst?: boolean } = {}) {
  let calls = 0;
  const w = {
    calls: () => calls,
    closed: false,
    emit: (_file: string | null) => {},
    factory: (_dir: string, onChange: (f: string | null) => void) => {
      calls++;
      if (opts.failFirst && calls === 1) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      w.emit = onChange;
      return { close: () => void (w.closed = true) };
    },
  };
  return w;
}

const liveLocal = (questions: DecisionQuestion[] = []): PaneLocal => ({
  questions,
  fires: [],
  rules: { file: "/x/decisions.json", active: [], retired: [], rules: [] },
  problems: [],
  readAt: "2026-11-29T12:00:00.000Z",
});

const liveBoard = (): PaneBoard => ({
  canvas: { name: "Live board", code: "LIVE1234", url: "" },
  code: "LIVE1234",
  codeSource: { kind: "arg" },
  offline: false,
  working: [],
  epics: [],
  proposedEpics: 0,
  proposedTasks: 0,
  problems: [],
  readAt: "2026-11-29T12:00:00.000Z",
});

function liveFeed(over: Partial<PaneFeedOptions> = {}) {
  const clock = liveClock();
  const counts = { local: 0, board: 0 };
  const states: PaneState[] = [];
  const words: string[] = [];
  const feed = createPaneFeed({
    readLocal: () => (counts.local++, liveLocal()),
    readBoard: async () => (counts.board++, liveBoard()),
    onState: (s) => states.push(s),
    onFeed: (w) => words.push(w),
    watchDir: "/x",
    watchFiles: ["decisions.json", "decision-questions.json", "decision-fires.jsonl"],
    socketUrl: (code) => paneSocketUrl("http://127.0.0.1:9", code),
    timers: clock.timers,
    random: () => 0,
    intervalMs: 2000,
    ...over,
  });
  return { clock, counts, states, words, feed };
}

test("a change in the watched folder reloads the local files once within the debounce; a burst of ten is still one", async () => {
  const watch = liveWatch();
  const { clock, counts, states, feed } = liveFeed({ watch: watch.factory, socket: null });
  feed.start();
  await clock.settle();
  assert.deepEqual(counts, { local: 1, board: 1 });
  assert.equal(states.length, 1, "one state once both halves were read");
  assert.equal(feed.watching(), true);

  watch.emit("decision-questions.json");
  await clock.advance(99);
  assert.equal(counts.local, 1, "not before the debounce");
  await clock.advance(1);
  assert.equal(counts.local, 2, "one read at the debounce");
  assert.equal(states.length, 2);

  for (let i = 0; i < 10; i++) watch.emit(i % 3 === 0 ? null : i % 2 ? "decision-fires.jsonl" : "decision-questions.json");
  await clock.advance(100);
  assert.equal(counts.local, 3, "ten events in a burst: one read");
  assert.equal(states.length, 3, "and one applied state");

  watch.emit("decision-questions.json.tmp-1234");
  await clock.advance(200);
  assert.equal(counts.local, 3, "another file's name in the folder is not a change");
  assert.equal(counts.board, 1, "a local change never reads the board");
  feed.stop();
});

test("a folder that cannot be watched falls back to the --interval timer, then watches when it can", async () => {
  const watch = liveWatch({ failFirst: true });
  const { clock, counts, feed } = liveFeed({ watch: watch.factory, socket: null, intervalMs: 3000 });
  feed.start();
  await clock.settle();
  assert.equal(feed.watching(), false);
  await clock.advance(3000);
  assert.equal(counts.local, 2, "read on the timer");
  assert.equal(feed.watching(), true, "and watching on the second try");
  feed.stop();
});

test("a websocket message reloads the board once; the read pulse does not; the pane sends nothing", async () => {
  const sockets = liveSockets();
  const { clock, counts, words, feed } = liveFeed({ socket: sockets.factory, watch: null });
  feed.start();
  await clock.settle();
  assert.equal(sockets.made.length, 1, "connects once the board named a canvas");
  const s = sockets.made[0];
  assert.equal(s.url, "ws://127.0.0.1:9/ws?code=LIVE1234");
  assert.equal(feed.feed(), "polling");
  s.open();
  assert.equal(feed.feed(), "live");
  assert.deepEqual(words, ["live"]);
  await clock.advance(100);
  assert.equal(counts.board, 2, "one catch-up read on open");
  const local = counts.local;

  // The server sends this on every agent read, the pane's own included: reloading on it would loop.
  s.say('{"type":"activity","action":"read","actor":"agent"}');
  s.say('{"type":"fleet.waiting","waiting":1,"at":"x"}');
  await clock.advance(500);
  assert.equal(counts.board, 2, "a read pulse is not a change");

  s.say('{"type":"state","canvas":{"id":"c"},"state":{"version":9}}');
  s.say('{"type":"activity","action":"claimed","actionId":"a-1","at":"x"}');
  await clock.advance(100);
  assert.equal(counts.board, 3, "a state push and its lifecycle fact: one board read");
  assert.equal(counts.local, local, "a board message never re-reads the local files");

  await clock.advance(14999);
  assert.equal(counts.board, 3);
  await clock.advance(1);
  assert.equal(counts.board, 4, "while connected, a safety read every 15 seconds");
  assert.deepEqual(s.sent, [], "the pane never sends");
  feed.stop();
});

test("a lifecycle fact is handed to the Fleet as it comes, before the read it causes; a state push and the read pulse are not", async () => {
  const sockets = liveSockets();
  const facts: string[] = [];
  const { clock, counts, feed } = liveFeed({ socket: sockets.factory, watch: null, onActivity: (d) => facts.push(d) });
  feed.start();
  await clock.settle();
  const s = sockets.made[0];
  s.open();
  await clock.advance(100);
  const reads = counts.board;
  const claimed = '{"type":"activity","action":"claimed","actor":"w-1","actionId":"a-1","at":"2026-11-29T12:00:00Z"}';
  s.say('{"type":"activity","action":"read","actor":"agent"}');
  s.say('{"type":"state","canvas":{"id":"c"},"state":{"version":9}}');
  s.say(claimed);
  assert.deepEqual(facts, [claimed], "at once, with no timer");
  assert.equal(counts.board, reads, "the read comes after it");
  await clock.advance(100);
  assert.equal(counts.board, reads + 1);
  feed.stop();
});

test("with no WebSocket in the runtime it polls the board on --interval and says polling", async () => {
  assert.equal(runtimeSocket({}), null, "no WebSocket: no socket");
  assert.equal(typeof runtimeSocket({ WebSocket: class {} }), "function");
  const { clock, counts, words, feed } = liveFeed({ socket: null, watch: null, intervalMs: 5000 });
  feed.start();
  await clock.settle();
  await clock.advance(4999);
  assert.equal(counts.board, 1);
  await clock.advance(1);
  assert.equal(counts.board, 2);
  await clock.advance(5000);
  assert.equal(counts.board, 3);
  assert.equal(feed.feed(), "polling");
  assert.deepEqual(words, [], "never live");
  feed.stop();
});

test("a closed socket polls every 2 seconds and reconnects with a longer delay each time", async () => {
  const sockets = liveSockets();
  const { clock, counts, feed } = liveFeed({ socket: sockets.factory, watch: null, intervalMs: 9000 });
  feed.start();
  await clock.settle();
  sockets.made[0].open();
  await clock.advance(100);
  sockets.made[0].drop();
  assert.equal(feed.feed(), "polling");
  assert.equal(sockets.made[0].closed, true);

  // Each reconnect fails before opening; the gap doubles: 1 s, 2 s, 4 s.
  const gaps: number[] = [];
  for (let n = 1; n <= 3; n++) {
    const before = sockets.made.length;
    let waited = 0;
    while (sockets.made.length === before) {
      await clock.advance(100);
      waited += 100;
    }
    gaps.push(waited);
    sockets.made[sockets.made.length - 1].drop();
  }
  assert.deepEqual(gaps, [1000, 2000, 4000]);

  const board = counts.board;
  await clock.advance(4000);
  assert.equal(counts.board, board + 2, "while down: a board read every 2 seconds, not on --interval");

  const last = sockets.made[sockets.made.length - 1];
  await clock.advance(4000);
  const back = sockets.made[sockets.made.length - 1];
  assert.notEqual(back, last, "it keeps trying");
  back.open();
  assert.equal(feed.feed(), "live");
  feed.stop();
});

test("stop closes the socket and the watcher and clears every timer", async () => {
  const sockets = liveSockets();
  const watch = liveWatch();
  const { clock, counts, feed } = liveFeed({ socket: sockets.factory, watch: watch.factory, onTick: () => {} });
  feed.start();
  await clock.settle();
  sockets.made[0].open();
  watch.emit("decisions.json");
  feed.stop();
  assert.equal(sockets.made[0].closed, true);
  assert.equal(watch.closed, true);
  assert.equal(clock.pending(), 0, "no timer left to keep the process up");
  const before = { ...counts };
  await clock.advance(60000);
  assert.deepEqual(counts, before);
});

test("boardChanged: a state push or a lifecycle fact, nothing else", () => {
  assert.equal(boardChanged('{"type":"state","canvas":{}}'), true);
  assert.equal(boardChanged('{"type":"activity","action":"approved","actionId":"t-1"}'), true);
  assert.equal(boardChanged('{"type":"activity","action":"read","actor":"agent"}'), false);
  assert.equal(boardChanged('{"type":"activity","action":"claim_expired"}'), false);
  assert.equal(boardChanged('{"type":"access","role":"read"}'), false);
  assert.equal(boardChanged("not json"), false);
  assert.equal(boardChanged(new Uint8Array([1, 2])), false);
  assert.equal(paneSocketUrl("https://tandem.example/", "ab cd"), "wss://tandem.example/ws?code=ab%20cd");
});

const liveQuestion = (id: string): DecisionQuestion => ({
  id,
  key: `k-${id}`,
  status: "open",
  question: `TDM-8 "File attachments": new secret-shaped env var AWS_SECRET_ACCESS_KEY in .env.example (.env.example:11). Allow it?`,
  reason: "Wired it up.",
  repo: "/work/notes-23",
  branch: "tandem/notes-23",
  ticket: { taskId: "task-TDM-8", ticketId: "TDM-8", title: "File attachments" },
  about: { source: "detector", kind: "env", name: "AWS_SECRET_ACCESS_KEY", file: ".env.example", line: 11, text: "AWS_SECRET_ACCESS_KEY=" },
  askedAt: "2026-11-29T11:00:00Z",
});

const liveFrame = (state: PaneState, ui: PaneUi = withState(initialUi(), state)) =>
  renderFrame(state, ui, { width: 100, height: 50, color: false, feed: "live" }).join("\n");

test("an answered card is gone from the very next frame, and the watcher's report of the answer does not ring", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-live-")));
  const env = { TANDEM_DECISIONS: path.join(root, "tandem", "decisions.json") };
  writeQuestions({ questions: [liveQuestion("q-live0001")] }, env);
  const watch = liveWatch();
  const { clock, counts, states, feed } = liveFeed({
    readLocal: () => (counts.local++, loadPaneLocal(env)),
    watch: watch.factory,
    socket: null,
  });
  feed.start();
  await clock.settle();
  assert.match(liveFrame(states.at(-1)!), /DECISION 1 of 1/);

  // Refused: nothing was written, so the card stays.
  const refused = applyAnswer(["q-live0001"], { verdict: "allow" }, { check: () => ["stdin is not a terminal"], env });
  feed.patchLocal((l) => withoutQuestions(l, refused.closed));
  assert.match(liveFrame(states.at(-1)!), /DECISION 1 of 1/, "a refused answer leaves the card on screen");

  const reads = counts.local;
  const out = applyAnswer(["q-live0001"], { verdict: "allow" }, { check: () => [], env });
  assert.deepEqual(out.closed, ["q-live0001"]);
  feed.patchLocal((l) => withoutQuestions(l, out.closed));
  const answered = states.at(-1)!;
  assert.doesNotMatch(liveFrame(answered), /DECISION/, "gone from the next frame");
  assert.equal(counts.local, reads, "before any read");

  // The write itself shows up as a change in the folder: one read, and no alert.
  watch.emit("decision-questions.json");
  watch.emit("decisions.json");
  await clock.advance(100);
  assert.equal(counts.local, reads + 1);
  const confirmed = states.at(-1)!;
  assert.deepEqual(alertsFor(answered, confirmed), [], "his own answer does not ring");
  assert.doesNotMatch(liveFrame(confirmed), /DECISION/);
  assert.equal(confirmed.rules.active.length, 1, "the rule the answer wrote is on screen");
  feed.stop();
});

test("no frame and no help says reload, and the header names the feed", () => {
  const state: PaneState = {
    canvas: { name: "Live board", code: "LIVE1234", url: "" },
    code: "LIVE1234",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [liveQuestion("q-live0002")], proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [],
    fires: [],
    rules: liveLocal().rules,
    problems: [],
    readAt: "2026-11-29T12:00:00.000Z",
  };
  const ui = withState(initialUi(), state);
  const uis = [
    ui,
    reduceKey(ui, { name: "i" }).ui,
    reduceKey(ui, { name: "tab" }).ui,
    reduceKey(reduceKey(ui, { name: "tab", shift: true }).ui, { name: "/", sequence: "/" }).ui,
    reduceKey(ui, { name: "return" }).ui,
  ];
  for (const u of uis) assert.doesNotMatch(liveFrame(state, u), /reload/i);
  assert.doesNotMatch(paneHelp(), /reload/i);
  const head = (feed: "live" | "polling") => renderFrame(state, ui, { width: 100, height: 30, color: false, feed })[0];
  assert.equal(head("live"), "Tandem  Live board · LIVE1234  live");
  assert.equal(head("polling"), "Tandem  Live board · LIVE1234  polling");
});

// ── a board made for this folder while the pane runs (folders.json) ──

/** A temp data dir and project folder; `record` rewrites folders.json the way the gateway does (by rename). */
function liveFolders() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pane-follow-")));
  const cwd = path.join(root, "project");
  const env = { TANDEM_DATA_DIR: path.join(root, "data") };
  fs.mkdirSync(env.TANDEM_DATA_DIR, { recursive: true });
  fs.mkdirSync(cwd);
  const record = (boards: { root: string; code: string; name: string; lastUsed: string }[]) => {
    const file = path.join(env.TANDEM_DATA_DIR, "folders.json");
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ boards }));
    fs.renameSync(`${file}.tmp`, file);
  };
  return { root, cwd, env, record };
}

test("a board recorded for this folder switches a pane with no board; a rewrite with nothing new for this folder reads nothing and draws nothing", async () => {
  const { root, cwd, env, record } = liveFolders();
  const watch = liveWatch();
  let code: string | null = null;
  const switched: string[] = [];
  const follower = folderFollower({ cwd, env, known: [] });
  const { clock, counts, states, feed } = liveFeed({
    watch: watch.factory,
    socket: null,
    readBoard: async () => (counts.board++, code ? switchedBoard({ name: "Made here", code, url: "" }) : { ...liveBoard(), canvas: null, code: null, codeSource: { kind: "none" } }),
    foldersFile: "folders.json",
    onFolders: followFolderBoards({
      check: follower.check,
      following: () => code === null,
      current: () => code ?? undefined,
      switchTo: (b) => {
        switched.push(b.code);
        code = b.code;
        feed.switchBoard(switchedBoard({ name: b.name, code: b.code, url: "" }));
      },
      note: () => assert.fail("a pane with no board switches, it is not told"),
    }),
  });
  feed.start();
  await clock.settle();
  const before = { ...counts, states: states.length };

  // Another folder's board, then a lastUsed bump: nothing for this folder.
  record([{ root: path.join(root, "elsewhere"), code: "ELSE0000", name: "Elsewhere", lastUsed: "2026-11-30T12:00:00Z" }]);
  watch.emit("folders.json");
  await clock.advance(100);
  record([{ root: path.join(root, "elsewhere"), code: "ELSE0000", name: "Elsewhere", lastUsed: "2026-11-30T12:05:00Z" }]);
  watch.emit("folders.json");
  await clock.advance(100);
  assert.deepEqual(switched, []);
  assert.deepEqual({ ...counts, states: states.length }, before, "no local read, no board read, no new state");

  // The agent beside the pane creates a board here.
  record([
    { root: cwd, code: "MADE0001", name: "Made here", lastUsed: "2026-11-30T12:06:00Z" },
    { root: path.join(root, "elsewhere"), code: "ELSE0000", name: "Elsewhere", lastUsed: "2026-11-30T12:05:00Z" },
  ]);
  watch.emit("folders.json");
  await clock.advance(100);
  assert.deepEqual(switched, ["MADE0001"]);
  assert.equal(states.at(-1)?.canvas?.code, "MADE0001", "the pane is on the new board");
  assert.equal(counts.local, before.local, "the local files are not read again");

  // Every later connect bumps lastUsed: no new board for this folder, so nothing is read and nothing drawn.
  const after = { ...counts, states: states.length };
  record([{ root: cwd, code: "MADE0001", name: "Made here", lastUsed: "2026-11-30T12:09:00Z" }]);
  watch.emit("folders.json");
  await clock.advance(100);
  assert.deepEqual(switched, ["MADE0001"]);
  assert.deepEqual({ ...counts, states: states.length }, after);
  feed.stop();
});

test("a pane on a board the owner chose is not moved: it gets a one-line note naming the new board and b", async () => {
  const { cwd, env, record } = liveFolders();
  const watch = liveWatch();
  const notes: string[] = [];
  const follower = folderFollower({ cwd, env, known: [] });
  const { clock, states, feed } = liveFeed({
    watch: watch.factory,
    socket: null,
    foldersFile: "folders.json",
    onFolders: followFolderBoards({
      check: follower.check,
      following: () => false,
      current: () => "LIVE1234",
      switchTo: () => assert.fail("a chosen board is never moved"),
      note: (text) => notes.push(text),
    }),
  });
  feed.start();
  await clock.settle();
  // The board on screen recorded for this folder is not news; a new one is.
  record([{ root: cwd, code: "LIVE1234", name: "Live board", lastUsed: "2026-11-30T12:00:00Z" }]);
  watch.emit("folders.json");
  await clock.advance(100);
  assert.deepEqual(notes, []);
  record([
    { root: cwd, code: "MADE0001", name: "Made\x1b here", lastUsed: "2026-11-30T12:01:00Z" },
    { root: cwd, code: "LIVE1234", name: "Live board", lastUsed: "2026-11-30T12:00:00Z" },
  ]);
  watch.emit("folders.json");
  await clock.advance(100);
  assert.deepEqual(notes, ["New board for this folder: Made here (MADE0001). b opens it."]);
  assert.equal(states.at(-1)?.canvas?.code, "LIVE1234");
  const ui = withState(initialUi(), states.at(-1)!);
  const lines = renderFrame(states.at(-1)!, ui, { width: 80, height: 24, color: false, notice: notes[0] });
  assert.ok(lines.includes("New board for this folder: Made here (MADE0001). b opens it."), "the note is one footer line at 80 columns");
  feed.stop();
});

// ── what changed on the board ──

/** A read of the board with these tickets (id: state) under one epic, and these open questions. */
function liveRead(states: Record<string, string>, questions: DecisionQuestion[] = [], over: Partial<PaneBoard> = {}): PaneState {
  const tickets: PaneTicketRow[] = Object.entries(states).map(([id, state]) => ({ id, ticketId: `TDM-${id.slice(2)}`, title: `Ticket ${id}`, state, epicId: "e-1", hasCheck: true }));
  return mergePaneState(liveLocal(questions), { ...liveBoard(), tickets: { epics: [{ id: "e-1", title: "Epic", state: "approved", tickets }], loose: [] }, ...over } as PaneBoard);
}

test("two reads: exactly the tickets whose state changed, each with its marker; a first read, a switch or a read back from offline marks none", () => {
  const before = liveRead({ "t-1": "approved", "t-2": "executing", "t-3": "executing", "t-4": "proposed", "t-5": "proposed", "t-6": "done", "t-7": "executing", "t-8": "proposed" });
  const after = liveRead(
    { "t-1": "executing", "t-2": "done", "t-3": "approved", "t-4": "approved", "t-5": "rejected", "t-6": "approved", "t-7": "failed", "t-8": "proposed", "t-9": "proposed" },
    [{ ...liveQuestion("q-park0001"), ticket: { taskId: "t-8", ticketId: "TDM-8", title: "Ticket t-8" } }]
  );
  assert.deepEqual(
    boardChanges(before, after).map((c) => [c.taskId, c.marker]),
    [
      ["t-1", "claimed"],
      ["t-2", "landed"],
      ["t-3", "released"],
      ["t-4", "approved"],
      ["t-5", "refused"],
      ["t-6", "sent back"],
      ["t-7", "failed"],
      ["t-9", "proposed"],
      ["t-8", "parked"],
    ]
  );
  assert.deepEqual(boardChanges(after, after), [], "the same read again: nothing");
  assert.deepEqual(boardChanges(null, after), [], "the first read");
  // The board just switched to is being read; another board; a read back from offline: first reads for the board
  // (the question is local, and new, either way).
  assert.deepEqual(boardChanges({ ...before, reading: true }, after).filter((c) => c.marker !== "parked"), []);
  assert.deepEqual(boardChanges(liveRead({ "t-2": "executing" }, [], { code: "OTHER123", canvas: { name: "Other", code: "OTHER123", url: "" } }), after).filter((c) => c.marker !== "parked"), []);
  assert.deepEqual(boardChanges({ ...before, offline: true }, after).filter((c) => c.marker !== "parked"), []);
});

test("a socket fact marks its row at once; the read it causes does not mark it again; nothing before the first read", () => {
  const flashes = createBoardFlashes(1500);
  const fact = fleetEventOfMessage(JSON.stringify({ type: "activity", action: "completed", actor: "w", at: "2026-11-29T12:00:00Z", actionId: "t-2", actionType: "task", ticketId: "TDM-2", state: "done", result: "abc1234" }))!;
  assert.equal(flashes.live(fact, 1000), false, "before the first read");
  flashes.read([], 1000);
  assert.equal(flashes.live(fact, 2000), true);
  assert.deepEqual(flashes.current(2100).get("t-2"), { marker: "landed", state: "done", at: 2000 });
  flashes.read([{ taskId: "t-2", marker: "landed", state: "done" }], 2100);
  assert.equal(flashes.current(2100).get("t-2")?.at, 2000, "the read confirms it: it keeps the moment it arrived");
  assert.equal(flashes.current(3500).size, 0, "settled after 1.5 s");
});
