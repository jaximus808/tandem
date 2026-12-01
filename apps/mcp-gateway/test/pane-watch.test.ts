/**
 * Watching one agent's session from its Fleet card (pane/watch.ts): the
 * requests against a fake `get`, the loop on a fake timer, the `w` keys, and
 * the frame. No server, no network, nothing under ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { fleetOf } from "../src/pane/fleet.js";
import type { PaneState } from "../src/pane/state.js";
import { startWatch, WATCH_MAX_EVENTS, WATCH_NOT_FOUND_MS, WATCH_POLL_MS, type WatchData, type WatchTimers } from "../src/pane/watch.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pane-watch-"));

const AGENT = { name: "worker-receipts", id: "a-1", model: "claude-sonnet-5-5" };
const BASE = "/api/canvas/agents/a-1/transcript";

/** A timer that runs only when the test says: each `set` is queued with its delay. */
function fakeTimers() {
  const queue: { fn: () => void; ms: number; id: number }[] = [];
  let n = 0;
  const timers: WatchTimers = {
    set: (fn, ms) => {
      queue.push({ fn, ms, id: ++n });
      return n;
    },
    clear: (id) => {
      const i = queue.findIndex((t) => t.id === id);
      if (i >= 0) queue.splice(i, 1);
    },
  };
  return { timers, queue, fire: () => queue.shift()?.fn() };
}

/** A fake `get`: answers each path from `answers` in order (a function may throw), records the paths. */
function fakeGet(answers: ((path: string) => unknown)[]) {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    const next = answers.shift();
    if (!next) throw new Error("no answer queued");
    return next(path);
  };
  return { get, paths };
}

const flush = () => new Promise((r) => setImmediate(r));
const ev = (offset: number, kind: string, extra: Record<string, unknown> = {}) => ({ id: `e${offset}`, offset, kind, ...extra });
const page = (events: unknown[], next: number, extra: Record<string, unknown> = {}) => ({
  type: "agent.transcript",
  agentId: "a-1",
  found: true,
  transcript: { id: "file-1", kind: "session", project: "shop" },
  events,
  next,
  size: next,
  more: false,
  reset: false,
  ...extra,
});

test("opens on a tail of 100, then follows from `next` every 1.5 s, one request at a time", async () => {
  const t = fakeTimers();
  const g = fakeGet([() => page([ev(10, "text", { text: "Reading the ticket." }), ev(20, "tool_use", { tool: "Read", input: "src/mail.ts" })], 30), () => page([ev(30, "tool_result", { text: "export function send() {}\n" })], 40)]);
  const changes: number[] = [];
  const w = startWatch({ agent: AGENT, get: g.get, onChange: (n) => changes.push(n), timers: t.timers });
  await flush();
  assert.deepEqual(g.paths, [`${BASE}?tail=100`]);
  assert.equal(w.data().phase, "live");
  assert.equal(w.data().events.length, 2);
  assert.equal(w.data().dropped, true, "a tail that starts past byte 0 says earlier activity is not shown");
  assert.deepEqual(t.queue.map((x) => x.ms), [WATCH_POLL_MS], "the next read waits for the answer, then 1.5 s");
  t.fire();
  await flush();
  assert.deepEqual(g.paths, [`${BASE}?tail=100`, `${BASE}?after=30&transcript=file-1`]);
  assert.equal(w.data().events.length, 3);
  assert.deepEqual(changes, [0, 1], "the follow reports how many events it added");
  w.stop();
});

test("stops for good: no request after close, and an answer on its way is dropped", async () => {
  const t = fakeTimers();
  const g = fakeGet([() => page([ev(0, "text", { text: "hi" })], 10)]);
  const w = startWatch({ agent: AGENT, get: g.get, onChange: () => {}, timers: t.timers });
  await flush();
  assert.equal(t.queue.length, 1);
  w.stop();
  assert.equal(t.queue.length, 0, "the timer is cleared");
  assert.equal(g.paths.length, 1);

  // Closed while a read is on its way: its answer changes nothing and starts no timer.
  let release!: (v: unknown) => void;
  const slow = async () => new Promise((r) => (release = r));
  let changed = 0;
  const t2 = fakeTimers();
  const w2 = startWatch({ agent: AGENT, get: slow, onChange: () => changed++, timers: t2.timers });
  w2.stop();
  release(page([ev(0, "text", { text: "late" })], 10));
  await flush();
  assert.equal(changed, 0);
  assert.equal(t2.queue.length, 0);
  assert.equal(w2.data().events.length, 0);
});

test("a refusal no polling changes says why and stops; a network error retries; not found looks again", async () => {
  for (const code of ["transcripts_disabled", "transcripts_local_only", "agent_not_found"]) {
    const t = fakeTimers();
    const g = fakeGet([
      (p) => {
        throw new Error(`GET ${p} failed: 404 {"error":"${code}","message":"nope"}`);
      },
    ]);
    const w = startWatch({ agent: AGENT, get: g.get, onChange: () => {}, timers: t.timers });
    await flush();
    assert.equal(w.data().phase, "fatal", code);
    assert.equal(w.data().fatal?.code, code);
    assert.equal(t.queue.length, 0, `${code}: no next read`);
  }
  const t = fakeTimers();
  const g = fakeGet([
    () => {
      throw new Error("Could not reach Tandem API");
    },
    () => ({ type: "agent.transcript", agentId: "a-1", found: false, events: [], next: 0, size: 0, more: false, reset: false }),
  ]);
  const w = startWatch({ agent: AGENT, get: g.get, onChange: () => {}, timers: t.timers });
  await flush();
  assert.equal(w.data().error, "Could not reach Tandem API");
  assert.equal(t.queue.length, 1);
  t.fire();
  await flush();
  assert.equal(w.data().phase, "not_found");
  assert.equal(w.data().error, undefined);
  assert.deepEqual(t.queue.map((x) => x.ms), [WATCH_NOT_FOUND_MS]);
  w.stop();

  // An agent the roster does not list has no id: no request at all.
  const none = fakeGet([]);
  const u = startWatch({ agent: { name: "ghost" }, get: none.get, onChange: () => {}, timers: fakeTimers().timers });
  await flush();
  assert.equal(u.data().phase, "unregistered");
  assert.deepEqual(none.paths, []);
});

test("a reset answer opens again on the new file with a fresh tail; the list keeps at most 2000", async () => {
  const t = fakeTimers();
  const many = Array.from({ length: WATCH_MAX_EVENTS }, (_, i) => ev(i, "text", { text: `step ${i}` }));
  const g = fakeGet([
    () => page(many, 5000),
    () => page([ev(5000, "text", { text: "one more" })], 5010),
    () => page([], 0, { reset: true, transcript: { id: "file-2" } }),
    () => page([ev(0, "text", { text: "new file" })], 10, { transcript: { id: "file-2" } }),
  ]);
  const w = startWatch({ agent: AGENT, get: g.get, onChange: () => {}, timers: t.timers });
  await flush();
  t.fire();
  await flush();
  assert.equal(w.data().events.length, WATCH_MAX_EVENTS);
  assert.equal(w.data().events.at(-1)?.text, "one more");
  assert.equal(w.data().dropped, true);
  t.fire();
  await flush();
  assert.equal(t.queue[0].ms, 0, "a reset reads again at once");
  t.fire();
  await flush();
  assert.deepEqual(g.paths.slice(2), [`${BASE}?after=5010&transcript=file-1`, `${BASE}?tail=100`]);
  assert.deepEqual(
    w.data().events.map((e) => e.text),
    ["new file"]
  );
  w.stop();
});

// ── the keys and the frame ──

const NOW = Date.parse("2026-11-29T12:00:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();

function fleetState(): PaneState {
  const roster = {
    agents: [
      { id: "a-0", name: "orchestrator", role: "planner", model: "claude-opus-5-5", registeredAt: ago(40), lastActivityAt: ago(1) },
      { id: "a-1", name: "worker-receipts", role: "executor", model: "claude-sonnet-5-5", parentAgentId: "a-0", registeredAt: ago(30), lastActivityAt: ago(1) },
    ],
  };
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: [{ taskId: "t-13", ticketId: "TDM-13", title: "Receipts", holder: "worker-receipts", minutesHeld: 12, stalled: false }],
    epics: [],
    tickets: { epics: [], loose: [] },
    fires: [],
    rules: { rules: [], active: [], retired: [] } as unknown as PaneState["rules"],
    problems: [],
    readAt: new Date(NOW).toISOString(),
    fleet: fleetOf(roster, [], []),
  };
}

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? (/^[A-Z]$/.test(k) ? { name: k.toLowerCase(), sequence: k, shift: true } : { name: k, sequence: k }) : k), { ui });

test("w on a Fleet card opens that agent's session; j/k scroll, G follows, esc goes back on the same card", () => {
  const state = fleetState();
  const onFleet = press(withState(initialUi(), state), "tab", "tab").ui;
  assert.equal(onFleet.section, "working");
  const card = onFleet.fleet.findIndex((c) => c.name === "worker-receipts");
  const at = press(onFleet, ...Array(card).fill("j")).ui;
  const opened = press(at, "w");
  assert.deepEqual(opened.intent, { type: "watch", agent: AGENT });
  assert.equal(opened.ui.watch?.scroll, 0);
  // Only the watch's keys act: A, M, y, tab do nothing here.
  for (const k of ["A", "M", "y", "tab", "i"]) assert.equal(press(opened.ui, k).ui.watch?.scroll, 0, k);
  assert.equal(press(opened.ui, "tab").ui.section, "working");
  assert.equal(press(opened.ui, "k", "k", "k").ui.watch?.scroll, 3);
  assert.equal(press(opened.ui, "k", "k", "j").ui.watch?.scroll, 1);
  assert.equal(press(opened.ui, "k", "k", "G").ui.watch?.scroll, 0);
  const back = press(opened.ui, "k", "escape").ui;
  assert.equal(back.watch, undefined);
  assert.equal(back.fleetKey, "worker-receipts");
  assert.equal(back.selected, card);
  // w anywhere else does nothing.
  assert.equal(press(withState(initialUi(), state), "w").intent, undefined);
});

test("the frame: one line per event, control characters stripped, nothing wider than the screen", () => {
  const state = fleetState();
  const ui0 = press(withState(initialUi(), state), "tab", "tab").ui;
  const ui = press(ui0, ...Array(ui0.fleet.findIndex((c) => c.name === "worker-receipts")).fill("j"), "w").ui;
  const events = Array.from({ length: 60 }, (_, i) =>
    i % 3 === 0
      ? { id: `e${i}`, offset: i, kind: "tool_use", tool: "Bash", input: `pnpm test --filter shop \x1b[31mred\x1b[0m ${"x".repeat(200)}` }
      : i % 3 === 1
        ? { id: `e${i}`, offset: i, kind: "tool_result", text: "line one\nline two\x07\n" }
        : { id: `e${i}`, offset: i, kind: "text", text: `Step ${i}: wrote the mailer.\nSecond line.` }
  );
  const data: WatchData = { agent: AGENT, phase: "live", info: { kind: "session", project: "shop" }, events, dropped: true };
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  for (const [width, height] of [
    [80, 24],
    [140, 40],
  ]) {
    for (const color of [false, "truecolor"] as const) {
      const lines = renderFrame(state, ui, { width, height, color, frames: true, now: NOW, watch: data });
      assert.equal(lines.length, height);
      for (const l of lines) assert.ok([...strip(l)].length <= width, `${width}: ${strip(l)}`);
      const text = lines.map(strip).join("\n");
      assert.match(text, /Session +worker-receipts · following/);
      assert.match(text, /shop red x/, "a whole escape sequence goes, not just its first byte");
      assert.match(text, /Step 59: wrote the mailer\. Second line\./, "the newest event is at the bottom, on one line");
      assert.match(text, /└ result · 3 lines {2}line one/);
      assert.doesNotMatch(text.replace(/\x1b\[[0-9;]*m/g, ""), /[\x00-\x08\x0b-\x1f\x7f]/, "no control character reaches the terminal");
      assert.match(text, /k\/j[ ·]+scroll[ ·]+G[ ·]+latest[ ·]+esc[ ·]+back/);
    }
  }
  // Scrolled back: the newest line is gone and the way back says how far.
  const back = renderFrame(state, { ...ui, watch: { ...ui.watch!, scroll: 5 } }, { width: 80, height: 24, color: false, frames: true, now: NOW, watch: data }).join("\n");
  assert.doesNotMatch(back, /Step 59/);
  assert.match(back, /↓ 5 newer lines · G jumps to the latest/);
  assert.match(back, /scrolled back/);
  // No session: said plainly, not an empty box.
  const none = renderFrame(state, ui, { width: 80, height: 24, color: false, frames: true, now: NOW, watch: { agent: AGENT, phase: "not_found", events: [], dropped: false } }).join("\n");
  assert.match(none, /No Claude Code session on this machine names worker-receipts/);
});
