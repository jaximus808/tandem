/**
 * Reading the board's documents in the pane (pane/docs.ts): the two reads
 * against a fake gateway, the `d` keys, and the list and a tab drawn. No
 * server, no network, nothing under ~/.tandem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { renderFrame } from "../src/pane/index.js";
import { initialUi, reduceKey, withDocList, withDocTab, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import { loadDocList, loadDocTab, markdownLines, type DocList, type DocTab } from "../src/pane/docs.js";
import { painter } from "../src/pane/theme.js";
import type { PaneState } from "../src/pane/state.js";

process.env.TANDEM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pane-docs-"));

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ago = (m: number) => new Date(NOW - m * 60_000).toISOString();

/** A fake gateway `get`: answers by path, records each path asked. */
function fakeGet(answers: Record<string, unknown>) {
  const paths: string[] = [];
  const get = async (p: string) => {
    paths.push(p);
    const a = answers[p];
    if (a instanceof Error) throw a;
    if (a === undefined) throw new Error(`GET ${p} failed: 404 {"error":"no such document"}`);
    return a;
  };
  return { get, paths };
}

const DOCUMENTS = {
  documents: [
    { id: "f1", kind: "document", type: "folder", name: "Planning", sortOrder: 0, updatedAt: ago(90) },
    { id: "d1", kind: "document", type: "notes", name: "Thesis", sortOrder: 1, updatedAt: ago(60 * 26) },
    { id: "d2", kind: "document", type: "notes", name: "Strategy", parentId: "f1", sortOrder: 2, updatedAt: ago(180) },
    { id: "d3", kind: "document", type: "roadmap", name: "Roadmap", sortOrder: 3, updatedAt: ago(30) },
  ],
};

const NOTES = {
  document: { id: "d1", name: "Thesis", type: "notes" },
  notes: [
    {
      id: "n1",
      body:
        "# Thesis\n\nTandem is a shared task board that humans and AI agents co-edit in real time, run locally as one binary with its database beside it.\n\n" +
        "- Agents claim from a queue a human gates.\n- \x1b[31mred\x1b[0m and \x1b]8;;http://x\x07link\x1b]8;;\x07 and a bell\x07\n\n" +
        "```sh\npnpm --filter ./apps/mcp-gateway exec tsx --test test/pane-docs.test.ts test/pane-keys.test.ts --reporter spec\n```\n\n" +
        "| Surface | Reads | Writes |\n|---|---|---|\n| pane | board, docs, and a cell long enough to pass the edge of an 80 column screen | none |\n",
      createdBy: "agent:writer",
      updatedAt: ago(60 * 26),
    },
    { id: "n2", body: "## Open questions\n\nWhat does the pane need?\nA second line of the same paragraph.", createdBy: "human", updatedAt: ago(12) },
  ],
};

test("the two reads: the tab list, then one tab's notes, each one request with the canvas token's gateway", async () => {
  const g = fakeGet({ "/api/canvas/documents": DOCUMENTS, "/api/canvas/documents/d1/notes": NOTES });
  const list = await loadDocList(g.get);
  assert.deepEqual(g.paths, ["/api/canvas/documents"]);
  assert.ok(list.ok);
  // Folders are not tabs to read: they name the folder of what is in them.
  assert.deepEqual(
    list.docs.map((d) => [d.id, d.name, d.type, d.folder ?? ""]),
    [
      ["d1", "Thesis", "notes", ""],
      ["d2", "Strategy", "notes", "Planning"],
      ["d3", "Roadmap", "roadmap", ""],
    ]
  );
  const tab = await loadDocTab(g.get, "d1");
  assert.deepEqual(g.paths, ["/api/canvas/documents", "/api/canvas/documents/d1/notes"], "one tab's notes, nothing from any other");
  assert.ok(tab.ok);
  assert.deepEqual(tab.notes.map((n) => n.id), ["n1", "n2"], "in the order the board shows them");
  // A refusal comes back in the server's words, without the request's path.
  const gone = await loadDocTab(g.get, "nope");
  assert.deepEqual(gone, { ok: false, why: "404 no such document" });
  const down = await loadDocList(fakeGet({ "/api/canvas/documents": new Error("Nothing is listening at http://127.0.0.1:7891.") }).get);
  assert.equal(down.ok, false);
});

const press = (ui: PaneUi, ...keys: (string | PaneKey)[]) =>
  keys.reduce<{ ui: PaneUi; intent?: unknown }>((r, k) => reduceKey(r.ui, typeof k === "string" ? (/^[A-Z]$/.test(k) ? { name: k.toLowerCase(), sequence: k, shift: true } : { name: k, sequence: k }) : k), { ui });

function state(): PaneState {
  return {
    canvas: { name: "Shop", code: "SHOPCODE", url: "" },
    code: "SHOPCODE",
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

async function readList(): Promise<DocList> {
  return loadDocList(fakeGet({ "/api/canvas/documents": DOCUMENTS }).get);
}
async function readTab(): Promise<DocTab> {
  return loadDocTab(fakeGet({ "/api/canvas/documents/d1/notes": NOTES }).get, "d1");
}

test("d opens the list and asks for one read; enter asks for the tab; esc goes back a step; nothing is read while closed", async () => {
  const s = state();
  const base = withState(initialUi(), s);
  for (const section of ["waiting", "board", "working", "recent", "rules"] as const) {
    const out = press({ ...base, section }, "d");
    assert.deepEqual(out.intent, { type: "docs" }, `d opens from ${section}`);
  }
  const opened = press(base, "d");
  // While the list is read, only its own keys act: A, M, tab, y do nothing.
  for (const k of ["A", "M", "y", "tab", "i", "b"]) assert.equal(press(opened.ui, k).intent, undefined, k);
  assert.equal(press(opened.ui, "tab").ui.section, "waiting");
  const listed = withDocList(opened.ui, await readList());
  assert.equal(listed.docs?.selected, "d1");
  const second = press(listed, "j");
  assert.equal(second.ui.docs?.selected, "d2");
  // Filter by name.
  const filtered = press(listed, "/", "r", "o", "a", "return").ui;
  assert.equal(filtered.docs?.filter, "roa");
  assert.equal(filtered.docs?.selected, "d3");
  const reading = press(listed, "return");
  assert.deepEqual(reading.intent, { type: "doc", id: "d1" });
  const tab = withDocTab(reading.ui, "d1", await readTab());
  assert.equal(press(tab, "j", "j").ui.docs?.open?.scroll, 2);
  assert.equal(press(tab, "j", "j", "k").ui.docs?.open?.scroll, 1);
  assert.equal(press(tab, "j", "g").ui.docs?.open?.scroll, 0);
  assert.ok((press(tab, "G").ui.docs?.open?.scroll ?? 0) > 1000, "G asks for the end; the screen keeps it at the last line");
  const back = press(tab, "escape").ui;
  assert.equal(back.docs?.open, undefined);
  assert.equal(back.docs?.selected, "d1", "back on the same tab");
  const closed = press(back, "escape");
  assert.equal(closed.ui.docs, undefined);
  assert.equal(closed.ui.section, "waiting", "the pane under it is as it was");
  // Closed: no key reads them again, and an answer that lands now changes nothing.
  for (const k of ["j", "k", "return", "G", "escape"]) assert.equal(press(closed.ui, k).intent, undefined, k);
  assert.equal(withDocList(closed.ui, await readList()).docs, undefined);
  assert.equal(withDocTab(back, "d1", await readTab()).docs?.open, undefined, "a tab no longer open takes no answer");
  // d closes them from the tab too.
  assert.equal(press(tab, "d").ui.docs, undefined);
  // A re-read that fails keeps the good one.
  const kept = withDocTab(tab, "d1", { ok: false, why: "down" });
  assert.equal(kept.docs?.open?.read?.ok, true);
});

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

test("the list and a tab drawn: nothing wider than the screen, headings and lists kept, escape sequences gone", async () => {
  const s = state();
  const ui = withDocList(press(withState(initialUi(), s), "d").ui, await readList());
  for (const [width, height] of [
    [80, 24],
    [140, 40],
  ]) {
    for (const color of [false, "truecolor"] as const) {
      const list = renderFrame(s, ui, { width, height, color, frames: true, now: NOW });
      assert.equal(list.length, height);
      for (const l of list) assert.ok([...strip(l)].length <= width, `${width}: ${strip(l)}`);
      const text = list.map(strip).join("\n");
      assert.match(text, /Documents +3 tabs on this board/);
      assert.match(text, /Thesis +notes/);
      assert.match(text, /in Planning · changed 3h ago/);
      assert.match(text, /enter[ ·]+read/);

      const open = withDocTab(press(ui, "return").ui, "d1", await readTab());
      const tab = renderFrame(s, open, { width, height, color, frames: true, now: NOW });
      assert.equal(tab.length, height);
      for (const l of tab) assert.ok([...strip(l)].length <= width, `${width}: ${strip(l)}`);
      const t = tab.map(strip).join("\n");
      assert.match(t, /Thesis +notes · 2 notes · line 1 of \d+|Thesis +notes · 2 notes · \d+ lines/);
      assert.match(t, /note 1 of 2 · agent:writer · changed 1d ago/);
      assert.match(t, /- Agents claim from a queue a human gates\./);
      assert.match(t, /- red and link and a bell/, "whole escape sequences go, not only their first byte");
      assert.doesNotMatch(t, /[\x00-\x08\x0b-\x1f\x7f]/, "no control character reaches the terminal");
      assert.match(t, /j\/k[ ·]+scroll/);
      if (color) assert.ok(tab.some((l) => l.includes("\x1b[1;") && strip(l).trim() === "Thesis"), "the heading is bold, its # marks gone");
      else assert.match(t, /^ {2}# Thesis$/m, "with no colour the # marks stay");
    }
  }
  // Scrolled to the end: the last note's text, and where the view is.
  const open = withDocTab(press(ui, "return").ui, "d1", await readTab());
  const layout: { docScrollMax?: number } = {};
  const end = renderFrame(s, press(open, "G").ui, { width: 80, height: 24, color: false, frames: true, now: NOW, layout }).join("\n");
  assert.match(end, /A second line of the same paragraph\./);
  assert.match(end, /line \d+ of \d+/);
  assert.ok((layout.docScrollMax ?? 0) > 0);
});

test("markdown: code kept and broken at the width, tables cut, prose wrapped to the measure", () => {
  const paint = painter(false);
  const code = "const x = 'a long line of code that will not fit in forty';";
  const md = `Some prose that is long enough to wrap at a narrow measure of thirty columns.\n\n\`\`\`\n${code}\n\`\`\`\n| a | b |\n`;
  const lines = markdownLines(md, 40, paint, 30);
  for (const l of lines) assert.ok([...l].length <= 40, l);
  assert.ok(lines.filter((l) => !l.startsWith("```") && !l.startsWith("|") && !l.startsWith("const") && l).every((l) => [...l].length <= 30), "prose at the measure");
  assert.ok(lines.includes(code.slice(0, 40)), "code broken at the width, not wrapped at its spaces");
  assert.ok(lines.includes(code.slice(40)));
  assert.ok(lines.includes("| a | b |"));
});
