/**
 * The board's settings in the pane (pane/settings.ts): the reads against a fake
 * server and a fake gateway, the `s` keys, and the view drawn. No real server,
 * nothing under ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { renderFrame } from "../src/pane/index.js";
import { createBoardWithPolicy, describeCreatedBoard } from "../src/pane/boards.js";
import { initialUi, reduceKey, withOffer, withSettings, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { describePolicyChange, dismissOffer, loadSettings, offerFor, setPolicyFromPane, type SettingsRead } from "../src/pane/settings.js";
import { visibleWidth } from "../src/pane/theme.js";
import type { PaneState } from "../src/pane/state.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pane-settings-"));

const CODE = "SETCODE1";
const COOKIE = "sess-set-0123456789";
const NOW = Date.parse("2026-11-30T12:00:00Z");

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const json = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function fakeServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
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
    assert.match(text, /Approval policy {2}plan/);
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
  assert.match(end, /Approval policy {2}plan/);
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
    assert.match(text, /Every agent-proposed task waits for approval\./);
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

test("changing the policy: one PATCH with the cookie and no canvas token, after the policy is read again; nothing sent when a check refuses", async () => {
  const srv = await fakeServer({ ...ROUTES, [`PATCH /api/canvases/${CODE}/approval-policy`]: json({ approvalPolicy: "auto", requireCrossModelReview: false }) });
  let tokens = 0;
  const opts = (check: () => string[] = () => []) => ({ check, apiUrl: srv.apiUrl, code: CODE, canvasToken: async () => (tokens++, "jwt-set") });
  try {
    const out = await setPolicyFromPane("strict", "auto", opts());
    assert.equal(out.changed, true);
    assert.deepEqual(srv.seen.map((x) => `${x.method} ${x.path}`), ["GET /api/config", `GET /api/canvases/${CODE}`, `GET /c/${CODE}`, `PATCH /api/canvases/${CODE}/approval-policy`]);
    const patch = srv.seen.at(-1)!;
    assert.deepEqual(JSON.parse(patch.body), { approvalPolicy: "auto" });
    assert.equal(patch.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(patch.headers.authorization, undefined, "the route takes the cookie and nothing else");
    assert.equal(patch.headers["x-tandem-agent"], undefined);
    assert.equal(tokens, 0, "no canvas token is even fetched");
    assert.match(describePolicyChange(out), /^Approval policy changed from strict to auto\. Agents start at once\. A ticket waits only when it trips a rule or names something new\.$/);

    // The policy moved on the server since the view was read: nothing is sent.
    srv.seen.length = 0;
    const moved = await setPolicyFromPane("epic", "auto", opts());
    assert.equal(moved.changed, false);
    assert.equal(srv.seen.some((x) => x.method === "PATCH"), false);
    assert.match(describePolicyChange(moved), /the policy is strict on the server now, not epic: nothing was sent/);

    // The terminal check refuses: no request at all.
    srv.seen.length = 0;
    const refused = await setPolicyFromPane("strict", "auto", opts(() => ["this process runs inside a Claude Code session"]));
    assert.equal(refused.changed, false);
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }

  // Not local mode: the config is read, and nothing else.
  const signed = await fakeServer({ ...ROUTES, "GET /api/config": json({ auth: "google", local: false, version: "0.0.0" }) });
  try {
    const out = await setPolicyFromPane("strict", "epic", { check: () => [], apiUrl: signed.apiUrl, code: CODE, canvasToken: async () => "jwt-set" });
    assert.equal(out.changed, false);
    assert.deepEqual(signed.seen.map((x) => `${x.method} ${x.path}`), ["GET /api/config"]);
    assert.match(describePolicyChange(out), /not in local mode: change it on the web page/);
  } finally {
    await signed.close();
  }
});

test("P lists auto (default) and plan first, then strict and peer; plan and strict take a y, auto and peer their name typed out", () => {
  const readOn = (policy: "epic" | "strict"): SettingsRead => ({ policy: { ok: true, policy }, gate: { ok: false, why: "x" }, webhooks: { ok: false, why: "x" } });
  const open = (policy: "epic" | "strict") => press(withSettings(press(withState(initialUi(), state()), "s").ui, readOn(policy)), "p", "P").ui;

  // The order: auto (default) with its sentence, plan with the epic sentence, then strict and peer.
  const onStrict = open("strict");
  assert.equal(onStrict.mode, "policy");
  const listed = frame(onStrict, 240).join("\n");
  const at = ["1 auto (default): Agents start at once. A ticket waits only when it trips a rule or names something new.", "2 plan: Approve an epic once; its tasks flow without per-task approval.", "3 strict (now)", "4 peer"].map((p) => {
    const i = listed.indexOf(p);
    assert.ok(i >= 0, `listed: ${p}`);
    return i;
  });
  assert.deepEqual([...at].sort((a, b) => a - b), at, "auto, plan, strict, peer, in that order");
  assert.doesNotMatch(listed, /\bepic \(now\)|\d epic\b/, "the epic policy is named plan");

  // plan: a y sends it, as `epic` on the wire.
  const plan = press(onStrict, "2").ui;
  assert.match(frame(plan, 240).join("\n"), /Change the approval policy from strict to plan\. No ticket on the board moves\.\ny change · any key cancels$/);
  assert.deepEqual(press(plan, "y").intent, { type: "policy", from: "strict", to: "epic" });
  assert.equal(press(plan, "n").intent, undefined);
  // The one in force picks nothing.
  assert.equal(press(onStrict, "3").ui.mode, "browse");

  // On plan: the policy in force is named plan, and strict takes a y.
  const onPlan = open("epic");
  assert.match(frame(onPlan).join("\n"), /Approval policy {2}plan/, "the policy in force stays on screen");
  assert.match(frame(onPlan, 240).join("\n"), /2 plan \(now\)/);
  const strict = press(onPlan, "3").ui;
  assert.match(frame(strict, 240).join("\n"), /Change the approval policy from plan to strict\. No ticket on the board moves\./);
  assert.deepEqual(press(strict, "y").intent, { type: "policy", from: "epic", to: "strict" });

  // auto: y does nothing; the name typed out does, and anything else is refused.
  const auto = press(onPlan, "1").ui;
  assert.equal(auto.mode, "prompt");
  assert.match(frame(auto, 240).join("\n"), /work can reach an agent before the owner has seen it/);
  assert.equal(press(auto, "y").intent, undefined);
  const typed = (u: PaneUi, text: string) => [...text].reduce((acc, ch) => press(acc, ch).ui, u);
  assert.deepEqual(press(typed(auto, "Auto"), "return").intent, { type: "policy", from: "epic", to: "auto" });
  assert.deepEqual(press(typed(auto, "yes"), "return").intent, { type: "policyMismatch", typed: "yes", to: "auto" });
  const peer = press(onPlan, "4").ui;
  assert.deepEqual(press(typed(peer, "peer"), "return").intent, { type: "policy", from: "epic", to: "peer" });
  // Before the policy is read there is nothing to change from.
  assert.equal(press(press(withState(initialUi(), state()), "s").ui, "p", "P").ui.mode, "browse");
});

test("approve by exception: offered on an epic board, not on an auto one; P asks for the name typed out; x hides it for good", () => {
  const env = { TANDEM_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "pane-offer-")) };
  assert.deepEqual(offerFor(CODE, "epic", env), { code: CODE, from: "epic" });
  assert.deepEqual(offerFor(CODE, "strict", env), { code: CODE, from: "strict" });
  assert.equal(offerFor(CODE, "auto", env), undefined);
  assert.equal(offerFor(CODE, "peer", env), undefined);

  const offered = withOffer(withState(initialUi(), state()), offerFor(CODE, "epic", env));
  for (const w of [80, 140]) {
    const lines = frame(offered, w, 24);
    for (const l of lines) assert.ok(visibleWidth(l) <= w, `fits ${w}: ${l}`);
    assert.match(lines.join(" "), /Approve by exception: agents start at once/);
    assert.match(lines.join("\n"), /P switches to it, after auto is typed · x hides this/);
  }
  assert.doesNotMatch(frame(withOffer(withState(initialUi(), state()), offerFor(CODE, "auto", env))).join("\n"), /Approve by exception/);

  // P: nothing is sent until the policy's name is typed and Enter pressed; the confirmation says what is not covered.
  const asked = press(offered, "p", "P");
  assert.equal(asked.intent, undefined);
  assert.equal(asked.ui.mode, "prompt");
  const confirm = frame(asked.ui, 80, 24).join(" ");
  assert.match(confirm, /from plan to auto\?/);
  assert.match(confirm, /Not covered: a ticket proposed through a gateway without that check/);
  const typed = (u: PaneUi, text: string) => [...text].reduce((acc, ch) => press(acc, ch).ui, u);
  assert.equal(press(asked.ui, "y").intent, undefined, "y only types");
  assert.deepEqual(press(typed(asked.ui, "auto"), "return").intent, { type: "policy", from: "epic", to: "auto" });
  assert.deepEqual(press(typed(asked.ui, "yes"), "return").intent, { type: "policyMismatch", typed: "yes", to: "auto" });
  // Elsewhere P does nothing.
  assert.equal(press(press(offered, "tab").ui, "p", "P").ui.mode, "browse");

  // x: hidden at once, and the screen writes it down under TANDEM_DATA_DIR; the next start does not offer it.
  const hid = press(offered, "x");
  assert.deepEqual(hid.intent, { type: "dismissOffer", code: CODE });
  assert.doesNotMatch(frame(hid.ui).join("\n"), /Approve by exception/);
  const file = dismissOffer(CODE, env);
  assert.ok(file.startsWith(env.TANDEM_DATA_DIR), file);
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).dismissed[CODE]);
  assert.equal(offerFor(CODE, "epic", env), undefined);
  assert.deepEqual(offerFor("OTHER123", "epic", env), { code: "OTHER123", from: "epic" }, "per board");
});

test("a board made from the pane starts on auto, the server's answer: plan PATCHes from auto, auto sends one write; a failed PATCH says it is still on auto", async () => {
  const NEW = "NEWB0001";
  const routes = (patch: Reply, made: Record<string, unknown> = { approvalPolicy: "auto" }, now = "auto"): Record<string, Reply> => ({
    "GET /api/config": ROUTES["GET /api/config"],
    "GET /": { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } },
    [`GET /c/${NEW}`]: { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } },
    "POST /api/canvases": json({ id: "c-9", code: NEW, name: "Kitchen", ...made }, 201),
    [`GET /api/canvases/${NEW}`]: json({ code: NEW, name: "Kitchen", approvalPolicy: now }),
    [`PATCH /api/canvases/${NEW}/approval-policy`]: patch,
  });
  const srv = await fakeServer(routes(json({ approvalPolicy: "epic" })));
  try {
    const out = await createBoardWithPolicy("Kitchen", "epic", { check: () => [], apiUrl: srv.apiUrl });
    assert.equal(out.created, true);
    const writes = srv.seen.filter((x) => x.method !== "GET");
    assert.deepEqual(writes.map((x) => `${x.method} ${x.path}`), ["POST /api/canvases", `PATCH /api/canvases/${NEW}/approval-policy`]);
    assert.deepEqual(JSON.parse(writes[1].body), { approvalPolicy: "epic" });
    for (const w of writes) assert.equal(w.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(describeCreatedBoard(out), `Created Kitchen (${NEW}) on plan.`);
  } finally {
    await srv.close();
  }
  const failing = await fakeServer(routes(json({ error: "boom" }, 500)));
  try {
    const out = await createBoardWithPolicy("Kitchen", "epic", { check: () => [], apiUrl: failing.apiUrl });
    assert.equal(out.created, true, "the board is kept");
    assert.match(describeCreatedBoard(out), /^Created Kitchen \(NEWB0001\)\. It is still on auto: its policy was not changed to plan \(the server said: boom\)\./);
    assert.doesNotMatch(describeCreatedBoard(out), /on epic/);
  } finally {
    await failing.close();
  }
  // Auto is what a new board starts on: one write only, and an answer without the policy is read as auto.
  for (const made of [{ approvalPolicy: "auto" }, {}]) {
    const plain = await fakeServer(routes(json({ approvalPolicy: "auto" }), made));
    try {
      const out = await createBoardWithPolicy("Kitchen", "auto", { check: () => [], apiUrl: plain.apiUrl });
      assert.deepEqual(plain.seen.filter((x) => x.method !== "GET").map((x) => x.method), ["POST"]);
      assert.equal(describeCreatedBoard(out), `Created Kitchen (${NEW}) on auto.`);
    } finally {
      await plain.close();
    }
  }
  // An older server makes the board on epic: auto then takes the PATCH from epic.
  const older = await fakeServer(routes(json({ approvalPolicy: "auto" }), { approvalPolicy: "epic" }, "epic"));
  try {
    const out = await createBoardWithPolicy("Kitchen", "auto", { check: () => [], apiUrl: older.apiUrl });
    assert.deepEqual(older.seen.filter((x) => x.method !== "GET").map((x) => x.method), ["POST", "PATCH"]);
    assert.equal(describeCreatedBoard(out), `Created Kitchen (${NEW}) on auto.`);
  } finally {
    await older.close();
  }
});
