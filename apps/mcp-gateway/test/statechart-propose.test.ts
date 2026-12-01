/**
 * Statechart problems on the propose answer (TANDEM_VCS only).
 *
 * A proposed body whose chart has a structural problem gets one line per
 * problem in `statechartWarnings`; the proposal is written all the same. With
 * the flag off, or no chart, or a clean chart, the answer is exactly what it
 * was. No network: fetch is a recorder. No rules file exists (TANDEM_DECISIONS
 * names a temp path), so the rule check adds nothing either way.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";

const UNREACHABLE = {
  title: "Retry a bounced send",
  body: "Retry in apps/api/internal/share/retry.go.\n\nStatechart: retry\n  failed -> sending : retry\n  sending -> sent [final] : delivered\n  archived -> failed : restore\n\nDone when a bounced note is retried once.",
};
const CLEAN = {
  title: "Share button",
  body: "Add a Share button to apps/web/src/NoteMenu.tsx.\n\nStatechart: the send form\n  closed -> open : click Share\n  open -> closed : cancel\n  open -> sent [final] : send\n\nDone when the form sends the note.",
};
const PLAIN = { title: "Delivery log", body: "Log every send in apps/api/internal/share/log.go. Done when each send writes a line." };

/** Run `call` against a fetch recorder, with TANDEM_VCS on or off; returns the answer and the paths written. */
async function propose(vcs: boolean, tool: string, args: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-propose-"));
  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  if (vcs) process.env.TANDEM_VCS = "1";
  else process.env.TANDEM_VCS = "0";
  process.env.TANDEM_DECISIONS = path.join(dir, "no-rules.json");
  process.env.TANDEM_DATA_DIR = dir;
  process.env.TANDEM_VCS_REPO = dir;
  const writes: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method === "POST") writes.push(url.pathname);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 201, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/canvas/actions/batch") {
      return json({ actions: (body.actions as any[]).map((a, i) => ({ id: `task-${i + 1}`, ticketId: `TDM-${i + 1}`, state: "proposed", payload: a.payload })) });
    }
    const isTask = body?.type === "task";
    return json({ id: isTask ? "task-1" : "epic-1", ...(isTask ? { ticketId: "TDM-1" } : {}), type: body?.type, state: "proposed", payload: body?.payload });
  }) as typeof globalThis.fetch;
  try {
    const gw = new Gateway({ apiUrl: "http://api.test" });
    gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" }));
    const res = (await handleFacadeTool(gw, tool, args)) as Record<string, any>;
    return { res, writes };
  } finally {
    globalThis.fetch = real;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const epic = (tasks: object[], body = "Share a note by email.") => ({ title: "Share a note", body, tasks });

test("epic_propose with the flag on: one warning for the ticket's unreachable state, and the epic and its tickets are still written", async () => {
  const { res, writes } = await propose(true, "epic_propose", epic([UNREACHABLE, PLAIN]));
  assert.equal(res.created, true);
  assert.deepEqual(writes, ["/api/canvas/actions", "/api/canvas/actions/batch"]);
  assert.deepEqual(res.statechartWarnings, ['TDM-1, chart "retry", line 6 of the body (warning): nothing leads to "archived" from the start state "failed"']);
});

test("flag off: no such field, and the answer is the flag-on answer without it; a clean chart or none adds nothing with the flag on", async () => {
  const on = await propose(true, "epic_propose", epic([UNREACHABLE, PLAIN]));
  const off = await propose(false, "epic_propose", epic([UNREACHABLE, PLAIN]));
  assert.equal("statechartWarnings" in off.res, false);
  // `appChart` (the app chart's account of each charted ticket, TDM-75) is the other flag-on field.
  const { statechartWarnings: _, appChart: _a, _appChart: _n, ...rest } = on.res;
  assert.deepEqual(off.res, rest);
  for (const [tool, args] of [
    ["epic_propose", epic([CLEAN, PLAIN], CLEAN.body)],
    ["task_propose", CLEAN],
    ["task_propose", PLAIN],
    ["task_propose", { tasks: [CLEAN, PLAIN] }],
  ] as const) {
    const a = await propose(true, tool, args);
    const b = await propose(false, tool, args);
    const { appChart: _c, _appChart: _m, ...same } = a.res;
    assert.deepEqual(same, b.res, `${tool} ${JSON.stringify(args).slice(0, 40)}`);
    assert.equal("statechartWarnings" in a.res, false);
  }
});

test("task_propose names the ticket by its ref; an epic's own chart is 'the epic'; past five problems the rest are counted", async () => {
  const one = await propose(true, "task_propose", UNREACHABLE);
  assert.deepEqual(one.res.statechartWarnings, ['TDM-1, chart "retry", line 6 of the body (warning): nothing leads to "archived" from the start state "failed"']);
  const own = await propose(true, "epic_propose", epic([PLAIN, CLEAN], UNREACHABLE.body));
  assert.deepEqual(own.res.statechartWarnings, ['the epic, chart "retry", line 6 of the body (warning): nothing leads to "archived" from the start state "failed"']);
  // Two problems in each of three tickets: six, five shown and one counted.
  const broken = "Statechart: flow\n  a -> b [final] : go\n  b then c\n  z -> a : back";
  const many = await propose(true, "epic_propose", epic([1, 2, 3].map((n) => ({ title: `Ticket ${n}`, body: broken }))));
  assert.equal(many.res.created, true);
  assert.equal(many.res.statechartWarnings.length, 6);
  assert.match(many.res.statechartWarnings[0], /^TDM-1, chart "flow", line 3 of the body \(error\): cannot read "b then c"/);
  assert.match(many.res.statechartWarnings[4], /^TDM-3, chart "flow", line 3/);
  assert.equal(many.res.statechartWarnings[5], "+1 more");
});
