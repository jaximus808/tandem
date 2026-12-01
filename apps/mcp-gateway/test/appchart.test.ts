/**
 * The app chart on the board (appchart.ts): a finished ticket's built chart
 * updates the `App chart` tab, one note per region, in place; task_get shows
 * the stored machine; `tandem-mcp chart` prints it. Against a fake board, no
 * network.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Gateway, serializeSession } from "../src/gateway.js";
import { handleFacadeTool } from "../src/facade.js";
import { parseAppChartNotes, renderRegionNote, type AppChartIO } from "../src/appchart.js";
import { runChartCli } from "../src/chart-cli.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "appchart-"));
process.env.TANDEM_VCS = "0";

type Task = { id: string; ticketId: string; state: string; claimedBy?: string; payload: Record<string, unknown> };
type Note = { id: string; body: string; documentId: string; sortOrder: number };

/** A board with tasks, document tabs and notes, answering the calls these paths make. */
function board(tasks: Task[], opts: { failWrite?: boolean } = {}) {
  const docs: Array<{ id: string; name: string; type: string }> = [];
  const notes = new Map<string, Note>();
  const calls: Array<{ method: string; path: string }> = [];
  const real = globalThis.fetch;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const findDoc = (ref: string) => docs.find((d) => d.id === ref || d.name.toLowerCase() === ref.toLowerCase());
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const p = decodeURIComponent(url.pathname);
    calls.push({ method, path: p });
    const task = tasks.find((t) => p === `/api/canvas/actions/${t.ticketId}` || p === `/api/canvas/actions/${t.id}`);
    if (task && method === "GET") return json({ action: task });
    if (task && method === "PATCH") {
      task.state = body.state;
      task.payload = { ...task.payload, result: body.result };
      return json({ action: task });
    }
    const docNotes = /^\/api\/canvas\/documents\/(.+)\/notes$/.exec(p);
    if (docNotes && method === "GET") {
      const d = findDoc(docNotes[1]);
      if (!d) return json({ error: "not found" }, 404);
      const mine = [...notes.values()].filter((n) => n.documentId === d.id).sort((a, b) => a.sortOrder - b.sortOrder);
      return json({ document: d, notes: mine.map((n) => ({ id: n.id, body: n.body })) });
    }
    if (p === "/api/canvas/documents" && method === "GET") return json({ documents: docs });
    if (p === "/api/canvas/documents" && method === "POST") {
      const d = { id: `doc-${docs.length + 1}`, name: body.name, type: body.type };
      docs.push(d);
      return json({ document: d });
    }
    if (p === "/api/canvas/notes" && method === "POST") {
      if (opts.failWrite) return json({ error: "boom" }, 500);
      const n = { id: `note-${notes.size + 1}`, body: body.body, documentId: body.document, sortOrder: notes.size };
      notes.set(n.id, n);
      return json({ id: n.id, documentId: n.documentId });
    }
    const patchNote = /^\/api\/canvas\/notes\/(.+)$/.exec(p);
    if (patchNote && method === "PATCH") {
      if (opts.failWrite) return json({ error: "boom" }, 500);
      notes.get(patchNote[1])!.body = body.body;
      return json({ ok: true });
    }
    throw new Error(`unexpected request: ${method} ${p}`);
  }) as typeof globalThis.fetch;
  return { docs, notes, calls, restore: () => (globalThis.fetch = real) };
}

function gateway(): Gateway {
  const gw = new Gateway({ apiUrl: "http://api.test", log: () => {} });
  gw.adoptSession(serializeSession({ token: "jwt", canvasId: "c1", canvasName: "T", canvasCode: "TESTCODE", agentName: "worker" }));
  return gw;
}

const task = (n: number, body: string): Task => ({
  id: `task-${n}`,
  ticketId: `TDM-${n}`,
  state: "executing",
  claimedBy: "worker",
  payload: { title: `ticket ${n}`, body },
});

const plan = ["Pay for an order.", "", "Statechart: checkout / payment", "  idle -> paying : pay", "  paying -> paid [final] : ok", "  paying -> failed : declined", "  failed -> idle : retry"].join("\n");
const built1 = ["Built it.", "", "Statechart: checkout / payment", "  idle -> paying : pay", "  paying -> paid [final] : ok", "  paying -> failed : declined", "  failed -> idle : retry"].join("\n");
const built2 = ["Declined orders go back to idle.", "", "Statechart: checkout / payment", "  paying -> idle : declined", "  remove: failed -> idle : retry"].join("\n");

test("a first completion creates the tab, the region's note and the machine; a second updates the note in place", async () => {
  const b = board([task(1, plan), task(2, plan)]);
  try {
    const first = (await handleFacadeTool(gateway(), "task_complete", { id: "TDM-1", result: built1 })) as any;
    assert.equal(first.action.state, "done");
    assert.equal(first.appChart.updated, true);
    assert.deepEqual(first.appChart.machines, [{ machine: "checkout / payment", summary: "creates checkout / payment with 4 states and 4 transitions", created: true }]);
    assert.deepEqual(b.docs.map((d) => d.name), ["App chart"]);
    assert.equal(b.notes.size, 1);
    const [note] = [...b.notes.values()];
    assert.deepEqual(first.appChart.notes, [{ region: "checkout", noteId: note.id, created: true }]);
    assert.match(note.body, /^## checkout\n/);
    assert.match(note.body, /idle -> paying : pay {2}# TDM-1 added/);
    assert.match(note.body, /Last changed by TDM-1\./);

    const second = (await handleFacadeTool(gateway(), "task_complete", { id: "TDM-2", result: built2 })) as any;
    assert.equal(second.appChart.updated, true);
    assert.equal(b.notes.size, 1, "the region's note is updated, never appended twice");
    assert.deepEqual(second.appChart.notes, [{ region: "checkout", noteId: note.id }]);
    assert.match(note.body, /Last changed by TDM-2, TDM-1\./);
    assert.match(note.body, /paying -> idle : declined {2}# TDM-1 added; TDM-2 changed \(was -> failed\)/);
    assert.doesNotMatch(note.body, /retry/);

    // What is written reads back to the same machines, and writes back to the same text.
    const app = parseAppChartNotes([{ noteId: note.id, body: note.body }]);
    assert.deepEqual(app.problems, []);
    assert.equal(renderRegionNote(app.regions[0]), note.body);
    const m = app.regions[0].machines[0];
    assert.deepEqual(m.changedBy, ["TDM-2", "TDM-1"]);
    assert.deepEqual(m.machine.transitions.find((t) => t.event === "declined")?.marks, [
      { ref: "TDM-1", kind: "added", line: 0 },
      { ref: "TDM-2", kind: "changed", line: 0, was: "-> failed" },
    ]);
  } finally {
    b.restore();
  }
});

test("a completion with no built chart writes nothing and says so; a ticket with no chart reads nothing", async () => {
  const b = board([task(3, plan), task(4, "Fix a typo.\nCheck: `pnpm test`")]);
  try {
    const out = (await handleFacadeTool(gateway(), "task_complete", { id: "TDM-3", result: "Done, see the diff." })) as any;
    assert.equal(out.action.state, "done");
    assert.equal(out.appChart.updated, false);
    assert.match(out.appChart.reason, /plans "checkout \/ payment" and the result states no chart/);
    const plain = (await handleFacadeTool(gateway(), "task_complete", { id: "TDM-4", result: "Fixed." })) as any;
    assert.equal("appChart" in plain, false, "no chart, no field");
    assert.deepEqual(b.calls.filter((c) => c.path.includes("document") || c.path.includes("notes")), [], "and no read or write of the tab");
  } finally {
    b.restore();
  }
});

test("a failed write leaves the completion done and reports it", async () => {
  const b = board([task(5, plan)], { failWrite: true });
  try {
    const out = (await handleFacadeTool(gateway(), "task_complete", { id: "TDM-5", result: built1 })) as any;
    assert.equal(out.action.state, "done");
    assert.equal(out.appChart.updated, false);
    assert.ok(out.appChart.error || out.appChart.notes?.[0]?.error, "the failure is on the answer");
    assert.equal(b.notes.size, 0);
  } finally {
    b.restore();
  }
});

test("task_get on a ticket with a chart shows the machine the app chart holds now", async () => {
  const b = board([task(6, plan), task(7, built2)]);
  try {
    await handleFacadeTool(gateway(), "task_complete", { id: "TDM-6", result: built1 });
    const got = (await handleFacadeTool(gateway(), "task_get", { id: "TDM-7" })) as any;
    assert.equal(got.appChart.machines[0].machine, "checkout / payment");
    assert.equal(got.appChart.machines[0].stored, true);
    assert.match(got.appChart.machines[0].chart, /^Statechart: checkout \/ payment\nstart: idle\nidle -> paying : pay {2}# TDM-6 added/);
    assert.deepEqual(got.appChart.machines[0].changedBy, ["TDM-6"]);
  } finally {
    b.restore();
  }
});

test("`chart` prints the regions in order; --check exits 1 on a stored chart with an unreadable line", async () => {
  const note = (body: string, noteId: string) => ({ noteId, body });
  const notes = [
    note(["## checkout", "", "```text", "Statechart: checkout / payment", "idle -> paying : pay  # TDM-1 added", "paying -> paid : ok", "paid [final]", "```"].join("\n"), "n1"),
    note(["## auth", "", "Last changed by TDM-4.", "", "```text", "Statechart: auth / session", "out -> in : sign in", "in -> out : sign out", "```"].join("\n"), "n2"),
  ];
  const io = (ns: typeof notes): AppChartIO => ({ read: async () => ns, update: async () => {}, create: async () => ({ noteId: "x" }) });
  let out = "";
  const code = await runChartCli(["--code", "abcd1234", "--check"], { io: async () => io(notes), out: (s) => (out += s), err: () => {} });
  assert.equal(code, 0);
  const lines = out.split("\n");
  assert.equal(lines[0], "App chart of ABCD1234");
  assert.ok(lines.indexOf("checkout") < lines.indexOf("auth"));
  assert.ok(lines.includes("  idle -> paying : pay  # TDM-1 added"));
  assert.ok(lines.includes("  Last changed by TDM-4."));

  const broken = [...notes, note(["## admin", "", "```text", "Statechart: admin / users", "a -> b : go", "a then b", "```"].join("\n"), "n3")];
  let out2 = "";
  assert.equal(await runChartCli(["--code", "ABCD1234", "--check"], { io: async () => io(broken), out: (s) => (out2 += s), err: () => {} }), 1);
  assert.match(out2, /admin, "admin \/ users", line 6 of the note \(error\): cannot read "a then b"/);
  assert.equal(await runChartCli(["--code", "ABCD1234"], { io: async () => io(broken), out: () => {}, err: () => {} }), 0, "without --check it only prints");
});
