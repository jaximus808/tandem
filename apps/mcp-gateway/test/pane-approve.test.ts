/**
 * Approving from the pane: pane/approve.ts against a throwaway HTTP server this
 * test starts on a random free port on 127.0.0.1 (never the live one on 7891),
 * the `A` / `y` keys, and the waiting rows they act on. Nothing here reads or
 * writes ~/.tandem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type { Gateway } from "../src/gateway.js";
import { approveFromPane, describeApproval, type ApproveTarget } from "../src/pane/approve.js";
import { initialUi, reduceKey, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { renderPane } from "../src/pane/render.js";
import { readProposedTickets, type PaneState } from "../src/pane/state.js";

const APPROVE_CODE = "APPRCODE";
const APPROVE_COOKIE = "sess-approve-0123456789";
const APPROVE_TICKET: ApproveTarget = { kind: "ticket", id: "t-9", ref: "TDM-9", title: "Send receipts" };

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders };
type Reply = { status: number; body: string; headers?: Record<string, string> };
const jsonReply = (body: unknown, status = 200): Reply => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** A fake Tandem on a random port: answers each "METHOD /path" from `routes`, records every request. */
async function approveServer(routes: Record<string, Reply>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
    const reply = routes[`${req.method} ${req.url}`] ?? jsonReply({ error: "not found" }, 404);
    res.writeHead(reply.status, reply.headers ?? {});
    res.end(reply.body);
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

const LOCAL_ROUTES: Record<string, Reply> = {
  "GET /api/config": jsonReply({ auth: "none", local: true, version: "0.0.0" }),
  [`GET /c/${APPROVE_CODE}`]: {
    status: 200,
    body: "<!doctype html><title>Tandem</title>",
    headers: { "content-type": "text/html", "set-cookie": `tandem_session=${APPROVE_COOKIE}; Path=/; Max-Age=60; HttpOnly; SameSite=Lax` },
  },
  "POST /api/canvas/actions/t-9/approve": jsonReply({ action: { id: "t-9", state: "approved", approvedBy: "human" } }),
};

const passes = () => [];

test("the owner cookie comes from the board page and goes on the approve call, with the canvas token and no agent header", async () => {
  const srv = await approveServer(LOCAL_ROUTES);
  try {
    const out = await approveFromPane(APPROVE_TICKET, { check: passes, apiUrl: srv.apiUrl, code: APPROVE_CODE, canvasToken: async () => "jwt-approve" });
    assert.deepEqual(out, { target: APPROVE_TICKET, approved: true });
    assert.deepEqual(srv.paths(), ["GET /api/config", `GET /c/${APPROVE_CODE}`, "POST /api/canvas/actions/t-9/approve"]);
    const [config, page, approve] = srv.seen;
    assert.equal(approve.headers.cookie, `tandem_session=${APPROVE_COOKIE}`);
    assert.equal(approve.headers.authorization, "Bearer jwt-approve");
    assert.equal(approve.headers["x-tandem-agent"], undefined, "an agent header would make the server refuse");
    for (const r of [config, page]) assert.equal(r.headers.cookie ?? r.headers.authorization, undefined, `${r.path} carries no credential`);
    assert.equal(describeApproval(out), 'Approved TDM-9 "Send receipts".');
    assert.ok(!JSON.stringify(out).includes(APPROVE_COOKIE), "the cookie is not kept in the outcome");
  } finally {
    await srv.close();
  }
});

test("a config without a clear local: true refuses and makes no other call", async () => {
  const answers: Reply[] = [
    jsonReply({ auth: "google", local: false }),
    jsonReply({ auth: "none" }),
    jsonReply({ local: "true" }),
    jsonReply({ error: "boom" }, 500),
    { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html" } },
  ];
  for (const config of answers) {
    const srv = await approveServer({ ...LOCAL_ROUTES, "GET /api/config": config });
    let tokenAsked = false;
    try {
      const out = await approveFromPane(APPROVE_TICKET, {
        check: passes,
        apiUrl: srv.apiUrl,
        code: APPROVE_CODE,
        canvasToken: async () => ((tokenAsked = true), "jwt-approve"),
      });
      assert.equal(out.approved, false, config.body);
      assert.match(describeApproval(out), /^Not approved: .*approve it on the web page\.$/);
      assert.deepEqual(srv.paths(), ["GET /api/config"], config.body);
      assert.equal(tokenAsked, false);
    } finally {
      await srv.close();
    }
  }
});

test("with the terminal check failing no call is made", async () => {
  const srv = await approveServer(LOCAL_ROUTES);
  try {
    const out = await approveFromPane(APPROVE_TICKET, {
      check: () => ["it is running inside a Claude Code session"],
      apiUrl: srv.apiUrl,
      code: APPROVE_CODE,
      canvasToken: async () => "jwt-approve",
    });
    assert.equal(out.approved, false);
    assert.deepEqual(srv.paths(), []);
    assert.equal(describeApproval(out), "Not approved: it is running inside a Claude Code session.");
  } finally {
    await srv.close();
  }
});

test("the server's refusal is the footer, as it said it", async () => {
  const srv = await approveServer({
    ...LOCAL_ROUTES,
    "POST /api/canvas/actions/t-9/approve": jsonReply({ error: "only a signed-in human can approve an action" }, 403),
  });
  try {
    const out = await approveFromPane(APPROVE_TICKET, { check: passes, apiUrl: srv.apiUrl, code: APPROVE_CODE, canvasToken: async () => "jwt-approve" });
    assert.equal(describeApproval(out), "Not approved: the server said: only a signed-in human can approve an action.");
  } finally {
    await srv.close();
  }
});

// ── the rows and the keys ──

function approveState(over: Partial<PaneState["waitingOnYou"]> = {}): PaneState {
  return {
    canvas: { name: "Shop", code: APPROVE_CODE, url: "" },
    code: APPROVE_CODE,
    codeSource: { kind: "arg" },
    offline: false,
    waitingOnYou: {
      questions: [],
      proposedEpics: 1,
      proposedTasks: 3,
      proposedTickets: [{ id: "t-9", ticketId: "TDM-9", title: "Send receipts" }],
      ...over,
    },
    working: [],
    epics: [{ id: "e-1", title: "Search", state: "proposed", counts: { proposed: 2 }, drained: false }],
    fires: [],
    problems: [],
    readAt: "2026-11-29T12:00:00Z",
  };
}

const pressApprove = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? { name: k } : k), { ui });
const SHIFT_A: PaneKey = { name: "a", sequence: "A", shift: true };

test("A asks about the selected epic or ticket, y approves it, any other key cancels; a, other sections and the count row do nothing", () => {
  const ui = withState(initialUi(), approveState());
  const asked = pressApprove(ui, SHIFT_A).ui;
  assert.equal(asked.mode, "approve");
  assert.deepEqual(asked.approving, { kind: "epic", id: "e-1", title: "Search", proposed: 2 });
  assert.deepEqual(pressApprove(ui, "j", SHIFT_A, "y").intent, { type: "approve", target: APPROVE_TICKET });
  for (const other of ["n", "escape", "return", "q"]) {
    const r = pressApprove(asked, other);
    assert.deepEqual([r.ui.mode, r.ui.approving, r.intent], ["browse", undefined, undefined], other);
  }
  assert.equal(pressApprove(ui, "a").ui.mode, "browse", "lowercase a is unbound");
  assert.equal(pressApprove(ui, "tab", SHIFT_A).ui.mode, "browse", "only in the waiting section");
  assert.equal(pressApprove({ ...ui, answerBlocked: "stdin is not a terminal" }, SHIFT_A).ui.mode, "browse");
  // Ticket ids unread: one count row under the epic, with nothing to approve.
  const unlisted = withState(initialUi(), approveState({ proposedTickets: undefined }));
  assert.equal(unlisted.approvals[1]?.kind, "count");
  assert.equal(pressApprove(unlisted, "j", SHIFT_A).ui.mode, "browse", "a count row has no id to approve");
});

test("loose tickets are one row each, capped with 'and N more', and the key hint replaces 'Approve on the board.'", async () => {
  const tickets = Array.from({ length: 11 }, (_, i) => ({ id: `t-${i}`, ticketId: `TDM-${i}`, title: `Ticket ${i}` }));
  const lines = renderPane(approveState({ proposedTickets: tickets }), { width: 100 });
  assert.equal(lines.filter((l) => /task {2}TDM-\d+ {2}Ticket \d+$/.test(l)).length, 8);
  assert.ok(lines.includes("  and 3 more"));
  assert.ok(lines.some((l) => l.startsWith("  A approves the selected one")));
  assert.ok(!lines.some((l) => l.includes("Approve on the board.")));

  const blocked = renderPane(approveState(), { width: 120, answerBlocked: "stdin is not a terminal" });
  assert.ok(blocked.includes("  Approve on the board. Approving here is off: stdin is not a terminal."));
  // No epic and the ticket ids unread: only the count, and the board is where to approve.
  const unlisted = renderPane({ ...approveState({ proposedEpics: 0, proposedTickets: undefined }), epics: [] }, { width: 100 });
  assert.ok(unlisted.some((l) => l.endsWith("task  3 tasks outside an epic")) && unlisted.includes("  Approve on the board."));

  // The read behind the rows drops tickets under a proposed epic: that epic's approval covers them.
  const gateway = {
    get: async () => ({
      actions: [
        { id: "t-1", ticketId: "TDM-1", state: "proposed", payload: { title: "Index", epicId: "e-1" } },
        { id: "t-2", ticketId: "TDM-2", state: "proposed", payload: { title: "Own gate", epicId: "e-approved" } },
        { id: "t-3", state: "approved", payload: { title: "Already" } },
      ],
    }),
  } as unknown as Gateway;
  assert.deepEqual(await readProposedTickets(gateway, approveState().epics), [{ id: "t-2", ticketId: "TDM-2", title: "Own gate" }]);
});
