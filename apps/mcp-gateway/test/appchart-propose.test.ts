/**
 * A proposal's charts against the app chart (TANDEM_VCS only): each charted
 * ticket's account of what it changes, the problems it leaves in the composed
 * machine at its own body lines, and collisions with the other tickets of the
 * call and the open tickets on the board. Warnings only. Against a fake board.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { renderRegionNote } from "../src/appchart.js";
import { parseStatechart, toMachine } from "../src/statechart.js";

const PAYMENT = renderRegionNote({
  region: "checkout",
  machines: [
    {
      machine: toMachine(
        parseStatechart(
          [
            "Statechart: checkout / payment",
            "  idle -> paying : pay",
            "  idle -> cancelled [final] : cancel",
            "  paying -> paid [final] : ok",
            "  paying -> failed : declined",
            "  failed -> idle : retry",
          ].join("\n")
        )!
      ),
      changedBy: ["TDM-3"],
    },
  ],
});

type BoardTask = { id: string; ticketId: string; state: string; payload: { title: string; body: string } };

async function propose(opts: { vcs: boolean; tab?: string; board?: BoardTask[] }, tool: string, args: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appchart-propose-"));
  const keys = ["TANDEM_VCS", "TANDEM_DECISIONS", "TANDEM_DATA_DIR", "TANDEM_VCS_REPO"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  if (opts.vcs) process.env.TANDEM_VCS = "1";
  else process.env.TANDEM_VCS = "0";
  process.env.TANDEM_DECISIONS = path.join(dir, "no-rules.json");
  process.env.TANDEM_DATA_DIR = dir;
  process.env.TANDEM_VCS_REPO = dir;
  const reads: string[] = [];
  const real = globalThis.fetch;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = decodeURIComponent(url.pathname);
    if (method === "GET") reads.push(p + url.search);
    if (p === "/api/canvas/actions/batch") {
      return json({ actions: (body.actions as any[]).map((a, i) => ({ id: `new-${i + 1}`, ticketId: `TDM-${i + 1}`, state: "proposed", payload: a.payload })) });
    }
    if (p === "/api/canvas/actions" && method === "POST") {
      const isTask = body?.type === "task";
      return json({ id: isTask ? "new-1" : "epic-1", ...(isTask ? { ticketId: "TDM-1" } : {}), type: body?.type, state: "proposed", payload: body?.payload });
    }
    if (p === "/api/canvas/documents/App chart/notes") {
      return opts.tab ? json({ document: { id: "doc-1", name: "App chart", type: "notes" }, notes: [{ id: "n1", body: opts.tab }] }) : json({ error: "not found" }, 404);
    }
    if (p === "/api/canvas/documents") return json({ documents: opts.tab ? [{ id: "doc-1", name: "App chart", type: "notes" }] : [] });
    if (p === "/api/canvas/actions" && url.searchParams.get("type") === "task") return json({ actions: opts.board ?? [] });
    return json({});
  }) as typeof globalThis.fetch;
  try {
    const gw = new Gateway({ apiUrl: "http://api.test", log: () => {} });
    gw.adoptSession(serializeSession({ token: "jwt", canvasId: "canvas-1", canvasName: "T", canvasCode: "TESTCODE", agentName: "t" }));
    const res = (await handleFacadeTool(gw, tool, args)) as Record<string, any>;
    return { res, reads };
  } finally {
    globalThis.fetch = real;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ticket = (title: string, chart: string[]) => ({ title, body: [`${title}.`, "", "Statechart: checkout / payment", ...chart.map((l) => `  ${l}`)].join("\n") });

test("one ticket's account names its machine and counts", async () => {
  const { res } = await propose({ vcs: true, tab: PAYMENT }, "task_propose", ticket("Add a review step", ["paying -> review : flagged", "review -> paid : cleared", "review -> cancelled : reject"]));
  assert.deepEqual(res.appChart.tickets, [
    { ticket: "TDM-1", machine: "checkout / payment", summary: "adds 1 state and 3 transitions to checkout / payment" },
  ]);
  assert.equal("collisions" in res.appChart, false);
});

test("two tickets of one epic_propose that send the same from and event apart: one collision and a sentence on tellHuman", async () => {
  const { res } = await propose({ vcs: true, tab: PAYMENT }, "epic_propose", {
    title: "Declines",
    body: "What a decline does.",
    tasks: [ticket("Back to idle", ["paying -> idle : declined"]), ticket("Review declines", ["paying -> review : declined", "review -> paid : ok"])],
  });
  assert.equal(res.created, true);
  assert.deepEqual(
    res.appChart.collisions.map((c: any) => [c.machine, c.from, c.event, c.a, c.b]),
    [["checkout / payment", "paying", "declined", "TDM-1", "TDM-2"]]
  );
  assert.match(
    res.tellHuman,
    / Two tickets in this plan disagree about the app chart: in checkout \/ payment, TDM-1 sends "declined" from "paying" to "idle" and TDM-2 sends it to "review"; you decide which is right\.$/
  );
  assert.equal(res.appChart.tickets[0].summary, "changes paying -> idle : declined in checkout / payment");
});

test("a new ticket colliding with an executing one on the board is reported; finished tickets are not composed", async () => {
  const board: BoardTask[] = [
    { id: "t9", ticketId: "TDM-9", state: "executing", payload: { title: "Idle on decline", body: ticket("Idle on decline", ["paying -> idle : declined"]).body } },
    { id: "t8", ticketId: "TDM-8", state: "done", payload: { title: "Old", body: ticket("Old", ["paying -> gone : declined"]).body } },
    { id: "new-1", ticketId: "TDM-1", state: "proposed", payload: { title: "self", body: ticket("self", ["paying -> x : declined"]).body } },
  ];
  const { res } = await propose({ vcs: true, tab: PAYMENT, board }, "task_propose", ticket("Review declines", ["paying -> review : declined", "review -> paid : ok"]));
  assert.deepEqual(res.appChart.collisions.map((c: any) => [c.a, c.b, c.from, c.event]), [["TDM-9", "TDM-1", "paying", "declined"]]);
  assert.doesNotMatch(res.tellHuman ?? "", /disagree/, "only a collision inside the call goes on tellHuman");
});

test("a change that leaves a dead end reports it at the ticket's own line", async () => {
  const { res } = await propose({ vcs: true, tab: PAYMENT }, "task_propose", ticket("Hang", ["paying -> review : flagged", "paying -> stuck : hang", "review -> paid : ok"]));
  // Body: line 1 the title, 2 blank, 3 the header, 4 to 6 the chart.
  assert.deepEqual(res.appChart.tickets[0].problems, ['line 5 of the body (warning): in "checkout / payment", "stuck" has no way out and is not marked [final]']);
});

test("prose naming a machine with no chart gets one line; flag off, no appChart and no read of the tab", async () => {
  const prose = await propose({ vcs: true, tab: PAYMENT }, "task_propose", { title: "Retry a failed payment", body: "The payment retry should back off. Payment is flaky." });
  assert.deepEqual(prose.res.appChart.prose, [
    'TDM-1 names "payment" (checkout / payment in the app chart) and carries no chart; a Statechart: block saying what it changes there lets the owner see it',
  ]);
  assert.equal(prose.reads.filter((r) => r.startsWith("/api/canvas/actions?type=task")).length, 0, "no chart in the call: the board's tickets are not read");

  const none = await propose({ vcs: true }, "task_propose", { title: "Fix a typo", body: "In the README." });
  assert.equal("appChart" in none.res, false);
  assert.deepEqual(none.reads.filter((r) => r.includes("document")), ["/api/canvas/documents/App chart/notes"], "one cheap read when there is no chart anywhere");

  const off = await propose({ vcs: false, tab: PAYMENT }, "task_propose", ticket("Hang", ["paying -> stuck : hang"]));
  assert.equal("appChart" in off.res, false);
  assert.equal(off.reads.some((r) => r.includes("document")), false);
});
