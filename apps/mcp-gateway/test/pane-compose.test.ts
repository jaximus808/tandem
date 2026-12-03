/**
 * Adding a task from the pane: pane/compose.ts against a throwaway HTTP server
 * this test starts on a random free port on 127.0.0.1 (never the live one on
 * 7891), and the `N`, title, body, `y` / `h` keys that lead to it. Nothing here
 * reads or writes ~/.tandem, and nothing is added anywhere real.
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
import { initialUi, reduceKey, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { createTaskFromPane, describeCreated, type TaskDraft } from "../src/pane/compose.js";
import type { PaneState, PaneTicketRow } from "../src/pane/state.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pane-compose-"));

const CODE = "ADDCODE1";
const COOKIE = "sess-add-0123456789";

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const jsonReply = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function fakeServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const reply = routes[`${req.method} ${req.url}`] ?? jsonReply({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers ?? {});
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return { apiUrl: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const ROUTES: Record<string, Reply> = {
  "GET /api/config": jsonReply({ auth: "none", local: true, version: "0.0.0" }),
  [`GET /c/${CODE}`]: { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } },
  "POST /api/canvas/actions": jsonReply({ id: "t-61", type: "task", state: "approved", ticketId: "TDM-61", approvedBy: "human" }, 201),
};
const opts = (apiUrl: string, check: () => string[] = () => []) => ({ check, apiUrl, code: CODE, canvasToken: async () => "jwt-add" });

test("an agent task, a todo of your own and a task under an epic: the web composer's body, as the owner", async () => {
  const srv = await fakeServer(ROUTES);
  try {
    const cases: [TaskDraft, "agent" | "human", unknown][] = [
      [{ title: "  Send receipts ", body: "After payment.\x07" }, "agent", { title: "Send receipts", body: "After payment.", assignee: "agent" }],
      [{ title: "Call the bank", body: "" }, "human", { title: "Call the bank", assignee: "human" }],
      [{ title: "Refunds", body: "From the admin page", epic: { id: "e-1", title: "Billing" } }, "agent", { title: "Refunds", body: "From the admin page", assignee: "agent", epicId: "e-1" }],
    ];
    for (const [draft, who, payload] of cases) {
      srv.seen.length = 0;
      const out = await createTaskFromPane(draft, who, opts(srv.apiUrl));
      assert.deepEqual([out.created, out.ref, out.state], [true, "TDM-61", "approved"]);
      const post = srv.seen.find((s) => s.method === "POST")!;
      assert.deepEqual(srv.seen.map((s) => `${s.method} ${s.path}`), ["GET /api/config", `GET /c/${CODE}`, "POST /api/canvas/actions"]);
      assert.deepEqual(JSON.parse(post.body), { type: "task", state: "approved", proposedBy: "human", payload });
      assert.equal(post.headers.authorization, "Bearer jwt-add");
      assert.equal(post.headers.cookie, `tandem_session=${COOKIE}`);
      assert.equal(post.headers["x-tandem-agent"], undefined, "no agent marker: the server must see the owner");
    }
    const done = await createTaskFromPane({ title: "Call the bank", body: "" }, "human", opts(srv.apiUrl));
    assert.match(describeCreated(done), /^Added your todo TDM-61 "Call the bank", under Your todos on the Board\. No agent takes it\.$/);
    const agent = await createTaskFromPane({ title: "Refunds", body: "", epic: { id: "e-1", title: "Billing" } }, "agent", opts(srv.apiUrl));
    assert.match(describeCreated(agent), /^Added TDM-61 "Refunds" under "Billing" for agents: it is in the ready queue now\.$/);

    // The terminal check refuses: no request at all.
    srv.seen.length = 0;
    const refused = await createTaskFromPane({ title: "x", body: "" }, "agent", opts(srv.apiUrl, () => ["this process runs inside a Claude Code session"]));
    assert.equal(refused.created, false);
    assert.deepEqual(srv.seen, []);
    assert.match(describeCreated(refused), /^Not added: "x"\. This process runs inside a Claude Code session\.$/);
  } finally {
    await srv.close();
  }
});

// ── the keys ──

function boardState(): PaneState {
  const row = (n: number, state: string, epicId?: string): PaneTicketRow => ({ id: `t-${n}`, ticketId: `TDM-${n}`, title: `Ticket ${n}`, state, ...(epicId ? { epicId } : {}), hasCheck: false });
  return {
    canvas: { name: "Shop", code: CODE, url: "" },
    code: CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: { questions: [], proposedEpics: 1, proposedTasks: 0 },
    working: [],
    epics: [
      { id: "e-1", title: "Billing", state: "approved", counts: { approved: 1 }, drained: false },
      { id: "e-2", title: "Search", state: "proposed", counts: { proposed: 1 }, drained: false },
    ],
    tickets: {
      epics: [
        { id: "e-1", title: "Billing", state: "approved", tickets: [row(13, "approved", "e-1")] },
        { id: "e-2", title: "Search", state: "proposed", tickets: [row(21, "proposed", "e-2")] },
      ],
      loose: [row(30, "approved")],
    },
    fires: [],
    rules: { rules: [], active: [], retired: [] } as unknown as PaneState["rules"],
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

const k = (c: string): PaneKey => (c.length === 1 ? { name: c.toLowerCase(), sequence: c, ...(c !== c.toLowerCase() ? { shift: true } : {}) } : { name: c });
const press = (ui: PaneUi, ...keys: string[]) => keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, key) => reduceKey(r.ui, k(key)), { ui });
const typed = (s: string) => s.split("");

test("N on the Board asks for a title, a body, then y for agents or h for a todo; the epic comes from the selection", () => {
  const board = press(withState(initialUi(), boardState()), "tab").ui;
  // Rows: Search (proposed, so first), TDM-21, Billing, TDM-13, TDM-30. On TDM-13, inside the approved Billing.
  const inBilling = press(board, "j", "j", "j");
  const title = press(inBilling.ui, "N");
  assert.equal(title.ui.mode, "prompt");
  assert.deepEqual(title.ui.prompt?.purpose, { kind: "title", epic: { id: "e-1", title: "Billing" } });
  assert.equal(press(title.ui, "return").ui.prompt?.purpose.kind, "title", "an empty title submits nothing");
  const body = press(title.ui, ...typed("Refunds"), "return");
  assert.equal(body.ui.prompt?.purpose.kind, "body");
  const asked = press(body.ui, "return");
  assert.deepEqual([asked.ui.mode, asked.intent], ["compose", undefined], "an empty body goes on, and nothing is sent yet");
  const frame = (u: PaneUi, w: number) => renderFrame(boardState(), u, { width: w, height: 30, color: false, frames: true }).join("\n");
  for (const w of [80, 140]) for (const l of frame(asked.ui, w).split("\n")) assert.ok([...l].length <= w, l);
  assert.match(frame(asked.ui, 80), /Add "Refunds" under the epic "Billing"\?\nNo body\.\nIt is born approved\./);
  assert.match(frame(asked.ui, 80), /y for agents · h your todo {2}· any other key cancels$/);
  assert.deepEqual(press(asked.ui, "y").intent, { type: "create", draft: { title: "Refunds", body: "", epic: { id: "e-1", title: "Billing" } }, assignee: "agent" });
  assert.deepEqual(press(asked.ui, "h").intent, { type: "create", draft: { title: "Refunds", body: "", epic: { id: "e-1", title: "Billing" } }, assignee: "human" });

  // A proposed epic, or a loose ticket: no epic.
  assert.deepEqual(press(board, "j", "N").ui.prompt?.purpose, { kind: "title" });
  assert.deepEqual(press(board, "j", "j", "j", "j", "N").ui.prompt?.purpose, { kind: "title" });
  const loose = press(board, "j", "j", "j", "j", "N", ...typed("Call the bank"), "return", ...typed("before noon"), "return", "h");
  assert.deepEqual(loose.intent, { type: "create", draft: { title: "Call the bank", body: "before noon" }, assignee: "human" });

  // Esc at every step, and any other key at the question: nothing is sent.
  for (const at of [title, press(title.ui, ...typed("x"), "return"), asked]) {
    const out = press(at.ui, "escape");
    assert.deepEqual([out.ui.mode, out.intent, out.ui.composing], ["browse", undefined, undefined]);
  }
  for (const other of ["n", "q", "return", "N"]) assert.deepEqual([press(asked.ui, other).ui.mode, press(asked.ui, other).intent], ["browse", undefined], other);
  // Not on the Board: N does nothing.
  assert.equal(press(withState(initialUi(), boardState()), "N").ui.mode, "browse");
});
