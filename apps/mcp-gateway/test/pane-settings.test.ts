/**
 * The board's settings in the pane (pane/settings.ts): the reads against a fake
 * server and a fake gateway, the `s` keys, and the view drawn. No real server,
 * nothing under ~/.tandem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withSettings, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { loadSettings, type SettingsRead } from "../src/pane/settings.js";
import { visibleWidth } from "../src/pane/theme.js";
import type { PaneState } from "../src/pane/state.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pane-settings-"));

const CODE = "SETCODE1";
const COOKIE = "sess-set-0123456789";
const NOW = Date.parse("2026-11-30T12:00:00Z");

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const json = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function fakeServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
      const reply = routes[`${req.method} ${req.url}`] ?? json({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return { apiUrl: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const CAVEAT = "This is a diagnostic, not a target. Do not try to move this number.";
const tally = (o: object) => ({ decided: 0, pending: 0, rejected: 0, amended: 0, intervened: 0, ratePct: 0, hasRate: false, ungatedAuto: 0, rejectionsUndone: 0, postWorkBounces: 0, ...o });
const GATE = {
  type: "gate.metrics",
  windowDays: 30,
  window: tally({ decided: 17, intervened: 4, rejected: 3, amended: 2, ratePct: 23.5, hasRate: true }),
  allTime: tally({ decided: 50, intervened: 9, rejected: 6, amended: 3, ratePct: 18, hasRate: true }),
  caveat: CAVEAT,
  definition: ["Rate: rejected-or-amended tasks divided by decided tasks."],
};

const ROUTES: Record<string, Reply> = {
  [`GET /api/canvases/${CODE}`]: json({ code: CODE, name: "Shop", approvalPolicy: "strict" }),
  "GET /api/config": json({ auth: "none", local: true, version: "0.0.0" }),
  [`GET /c/${CODE}`]: { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } },
  [`GET /api/canvases/${CODE}/webhooks`]: json({ webhooks: [{ id: "w1" }, { id: "w2" }], knownEvents: [], maxWebhooks: 10 }),
  [`GET /api/canvases/${CODE}/webhooks/deliveries?status=dead&limit=50`]: json({ deliveries: [{ id: "d1" }] }),
};

/** A fake gateway `get`, with the canvas token: answers by path, records each path asked. */
function fakeGet(answers: Record<string, unknown>) {
  const paths: string[] = [];
  const get = async (p: string) => {
    paths.push(p);
    const a = answers[p];
    if (a === undefined) throw new Error(`GET ${p} failed: 500 {"error":"boom"}`);
    return a;
  };
  return { get, paths };
}

function state(): PaneState {
  return {
    canvas: { name: "Shop", code: CODE, url: "" },
    code: CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 0, proposedTasks: 0 },
    working: [],
    epics: [],
    tickets: { epics: [], loose: [] },
    fires: [],
    rules: { rules: [], active: [], retired: [] } as unknown as PaneState["rules"],
    problems: [],
    readAt: new Date(NOW).toISOString(),
  };
}

const press = (ui: PaneUi, name: string, sequence = name): { ui: PaneUi; intent?: unknown } => reduceKey(ui, { name, sequence } as PaneKey);
const frame = (ui: PaneUi, width = 80, height = 40) => renderFrame(state(), ui, { width, height, color: false, frames: true, now: NOW });

test("the reads: the policy with no credential, the gate record through the gateway, the webhooks as the owner with the cookie alone", async () => {
  const srv = await fakeServer(ROUTES);
  const gw = fakeGet({ "/api/canvas/gate?days=30": GATE });
  try {
    const read = await loadSettings({ apiUrl: srv.apiUrl, code: CODE, get: gw.get });
    assert.deepEqual(read.policy, { ok: true, policy: "strict" });
    assert.equal(read.gate.ok && read.gate.caveat, CAVEAT);
    assert.deepEqual(read.webhooks, { ok: true, webhooks: 2, dead: 1 });
    assert.deepEqual(gw.paths, ["/api/canvas/gate?days=30"]);
    const meta = srv.seen.find((s) => s.path === `/api/canvases/${CODE}`)!;
    assert.equal(meta.headers.cookie, undefined);
    assert.equal(meta.headers.authorization, undefined);
    for (const p of [`/api/canvases/${CODE}/webhooks`, `/api/canvases/${CODE}/webhooks/deliveries?status=dead&limit=50`]) {
      const s = srv.seen.find((x) => x.path === p)!;
      assert.equal(s.headers.cookie, `tandem_session=${COOKIE}`, p);
      assert.equal(s.headers.authorization, undefined, "the webhook routes take the cookie and nothing else");
      assert.equal(s.headers["x-tandem-agent"], undefined);
    }
    // Nothing is written.
    assert.ok(srv.seen.every((s) => s.method === "GET"));
  } finally {
    await srv.close();
  }
});

test("s opens the view and asks for one read; the caveat and definition print whenever the figure does; esc closes", () => {
  let ui = withState(initialUi(), state());
  const opened = press(ui, "s");
  assert.deepEqual(opened.intent, { type: "settings" });
  ui = opened.ui;
  assert.match(frame(ui).join("\n"), /reading the settings…/);
  const read: SettingsRead = {
    policy: { ok: true, policy: "epic" },
    gate: { ok: true, windowDays: 30, window: GATE.window, allTime: GATE.allTime, caveat: CAVEAT, definition: GATE.definition },
    webhooks: { ok: true, webhooks: 2, dead: 50 },
  };
  ui = withSettings(ui, read);
  for (const [w, h] of [
    [80, 24],
    [140, 40],
  ]) {
    const lines = frame(ui, w, h);
    for (const l of lines) assert.ok(visibleWidth(l) <= w, `fits ${w}: ${l}`);
    const text = lines.join("\n");
    assert.match(text, /Approval policy {2}epic/);
    assert.match(text, /Approve an epic once; its tasks flow without per-task approval\./);
    if (h === 40) {
      assert.match(text, /23\.5%: 4 of 17 decided tickets were rejected or rewritten before an agent built them\./);
      assert.match(text, /This is a diagnostic, not a target\./);
      assert.match(text, /How this is counted:/);
      assert.match(text, /2 webhooks · 50 or more failed deliveries/);
    }
  }
  // Scrolled to the end on a short screen: the policy stays on screen above what scrolls.
  let short = ui;
  for (let i = 0; i < 30; i++) short = press(short, "j").ui;
  const end = frame(short, 80, 16).join("\n");
  assert.match(end, /Approval policy {2}epic/);
  assert.match(end, /2 webhooks/);
  assert.equal(press(ui, "escape").ui.settings, undefined);
  assert.equal(press(ui, "s").ui.settings, undefined);
  // An answer for a view already closed changes nothing.
  assert.equal(withSettings(press(ui, "escape").ui, read).settings, undefined);
});

test("a failed read says so on its own line and leaves the rest; a gate answer without its caveat shows no figure", async () => {
  const srv = await fakeServer({ ...ROUTES, [`GET /api/canvases/${CODE}/webhooks`]: json({ error: "only the canvas owner can manage webhooks" }, 403) });
  const noCaveat = fakeGet({ "/api/canvas/gate?days=30": { ...GATE, caveat: "" } });
  try {
    const read = await loadSettings({ apiUrl: srv.apiUrl, code: CODE, get: fakeGet({ "/api/canvas/gate?days=30": GATE }).get });
    assert.equal(read.webhooks.ok, false);
    const ui = withSettings(press(withState(initialUi(), state()), "s").ui, read);
    const text = frame(ui, 140).join("\n");
    assert.match(text, /Could not read the webhooks: the server said: only the canvas owner can manage webhooks\./);
    assert.match(text, /Approval policy {2}strict/);
    assert.match(text, /Every agent-proposed task waits for your approval\./);
    assert.match(text, /23\.5%: 4 of 17/);
    assert.match(text, /This is a diagnostic, not a target\./);

    const bare = await loadSettings({ apiUrl: srv.apiUrl, code: CODE, get: noCaveat.get });
    const bareText = frame(withSettings(press(withState(initialUi(), state()), "s").ui, bare), 140).join("\n");
    assert.doesNotMatch(bareText, /23\.5%/);
    assert.match(bareText, /Could not read the gate record: the server sent the figure without its caveat, so it is not shown\./);
  } finally {
    await srv.close();
  }
});
