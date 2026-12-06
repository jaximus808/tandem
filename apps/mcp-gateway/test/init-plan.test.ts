/**
 * TDM-98: `tdmcli init --plan` puts the board it creates on plan mode; plain
 * `init` leaves it on the server's default (auto), sends no PATCH, and says so
 * in one line with how to switch. The policy calls go to a fake server on a
 * free port, never the live one.
 */
import "./vcs-off.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { InitUsageError, parseInitArgs, runInit, serverPolicy, type CanvasHandle, type InitDeps, type InitOptions } from "../src/init.js";

const PLAN_CODE_TDM98 = "PLANB098";
const PLAN_COOKIE_TDM98 = "sess-plan-tdm98";

type SeenTdm98 = { method: string; path: string; body: string; cookie?: string };

/** A local server: on `auto` until a PATCH moves it; the PATCH answers with the policy stored. */
async function planServerTdm98(start = "auto") {
  const seen: SeenTdm98[] = [];
  let policy = start;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", body, cookie: req.headers.cookie });
      const send = (status: number, v: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(v));
      };
      const key = `${req.method} ${req.url}`;
      if (key === "GET /api/config") return send(200, { auth: "none", local: true, version: "0.0.0" });
      if (key === `GET /api/canvases/${PLAN_CODE_TDM98}`) return send(200, { code: PLAN_CODE_TDM98, name: "my-app", approvalPolicy: policy });
      if (key === `GET /c/${PLAN_CODE_TDM98}`) return send(200, {}, { "set-cookie": `tandem_session=${PLAN_COOKIE_TDM98}; Path=/; HttpOnly` });
      if (key === `PATCH /api/canvases/${PLAN_CODE_TDM98}/approval-policy`) {
        const asked = (JSON.parse(body) as { approvalPolicy: string }).approvalPolicy;
        // The server stores `epic` for plan mode, whichever name it was sent.
        policy = asked === "plan" ? "epic" : asked;
        return send(200, { approvalPolicy: policy, requireCrossModelReview: false });
      }
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return { apiUrl: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function depsTdm98(apiUrl: string) {
  const out: string[] = [];
  const files: Record<string, string> = {};
  const deps: InitDeps = {
    webUrl: apiUrl,
    createCanvas: async (name): Promise<CanvasHandle> => ({ code: PLAN_CODE_TDM98, name, url: `${apiUrl}/c/${PLAN_CODE_TDM98}` }),
    connectCanvas: async () => assert.fail("no --code here"),
    readFile: (p) => files[p] ?? null,
    writeFile: (p, c) => {
      files[p] = c;
    },
    exists: (p) => p in files,
    makeDir: () => undefined,
    self: ["/opt/node/bin/node", "/opt/tandem/dist/index.js"],
    policy: serverPolicy(apiUrl),
    out: (l) => out.push(l),
  };
  return { deps, text: () => out.join("\n") };
}

const optsTdm98 = (over: Partial<InitOptions> = {}): InitOptions => ({ dir: "/proj/my-app", write: false, force: false, pane: false, gate: false, remove: false, worker: false, help: false, ...over });

test("init --plan: parsed, and refused with --gate or --code", () => {
  assert.equal(parseInitArgs(["--plan"], "/p").plan, true);
  assert.equal(parseInitArgs([], "/p").plan, undefined);
  assert.throws(() => parseInitArgs(["--plan", "--gate"], "/p"), InitUsageError);
  assert.throws(() => parseInitArgs(["--plan", "--code", "ABCD1234"], "/p"), /s then P in tdmcli pane/);
});

test("init --plan PATCHes plan mode onto the board it creates, as the owner, and says so", async () => {
  const srv = await planServerTdm98();
  try {
    const h = depsTdm98(srv.apiUrl);
    assert.equal(await runInit(optsTdm98({ plan: true }), h.deps), 0);
    const patches = srv.seen.filter((s) => s.method === "PATCH");
    assert.equal(patches.length, 1, "one PATCH");
    assert.equal(patches[0].path, `/api/canvases/${PLAN_CODE_TDM98}/approval-policy`);
    // Plan mode goes out as `epic`: the name every server takes (TDM-95 adds `plan` as an alias that stores `epic`).
    assert.deepEqual(JSON.parse(patches[0].body), { approvalPolicy: "epic" });
    assert.equal(patches[0].cookie, `tandem_session=${PLAN_COOKIE_TDM98}`);
    assert.match(h.text(), /^ {2}Policy {2}plan: Approve an epic once; its tasks flow without per-task approval\. s then P in tdmcli pane switches it\.$/m);
  } finally {
    await srv.close();
  }
});

test("plain init sends no PATCH: the board stays on auto, and one line says so and how to switch", async () => {
  const srv = await planServerTdm98();
  try {
    const h = depsTdm98(srv.apiUrl);
    assert.equal(await runInit(optsTdm98(), h.deps), 0);
    assert.deepEqual(srv.seen.filter((s) => s.method !== "GET"), [], "nothing written to the server");
    const lines = h.text().split("\n").filter((l) => /^ {2}Policy /.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^ {2}Policy {2}auto \(default\): Agents start at once\. A ticket waits only when it trips a rule or names something new\. s then P in tdmcli pane switches it to plan, or run init --plan for a new board\.$/);
    assert.doesNotMatch(lines[0], /\b(you|your|what|where|why)\b|—/i);
  } finally {
    await srv.close();
  }
});

test("init --plan that cannot set the policy keeps the board, says why, and exits 1", async () => {
  const h = depsTdm98("http://127.0.0.1:1");
  const { policy: _none, ...noPolicy } = h.deps;
  assert.equal(await runInit(optsTdm98({ plan: true }), noPolicy), 1);
  assert.match(h.text(), /Policy {2}not set to plan: no server to send it to\. The board is on auto; s then P in tdmcli pane switches it\./);
});
