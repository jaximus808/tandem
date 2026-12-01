/**
 * Reading the board's documents in the pane (pane/docs.ts): the two reads
 * against a fake gateway, the `d` keys, and the list and a tab drawn. No
 * server, no network, nothing under ~/.tandem.
 */
import "./vcs-off.js"; // TANDEM_VCS=0: this file tests the flag-off path (the gate is on by default)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { renderFrame, terminalHandover } from "../src/pane/index.js";
import { initialUi, reduceKey, withDocList, withDocTab, withState, type PaneKey, type PaneUi } from "../src/pane/keys.js";
import {
  CHANGED_ON_SERVER,
  describeNoteEdit,
  describeSavedNote,
  editNote,
  loadDocList,
  loadDocTab,
  markdownLines,
  saveNoteFromPane,
  shellEditor,
  type DocList,
  type DocTab,
  type EditorRun,
  type NoteDraft,
  type NoteToEdit,
} from "../src/pane/docs.js";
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

// ── editing a note (e) ──

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pane-docs-edit-"));
const NOTE: NoteToEdit = { docId: "d1", docName: "Thesis", noteId: "n2", index: 1, count: 2, body: "## Open questions\n\nWhat does the pane need?" };

/** A fake run that records the order of the steps and edits the file as told. */
function fakeRun(edit: ((text: string) => string) | null, exit: Awaited<ReturnType<EditorRun>> | Error = { code: 0 }) {
  const steps: string[] = [];
  const run: EditorRun = async (editor, file) => {
    steps.push(`run ${editor}`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the temp file is the owner's alone");
    if (edit) fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
    if (exit instanceof Error) throw exit;
    return exit;
  };
  return { run, steps, deps: (env: Record<string, string> = {}) => ({ env, run, suspend: () => steps.push("suspend"), resume: () => steps.push("resume"), tmpdir: TMP }) };
}

test("e: the terminal is handed over and taken back on every path; the editor's answer decides what is kept", async () => {
  // Changed: suspend, run, resume, in that order; the new body and how many lines.
  const a = fakeRun((t) => t.replace("What does the pane need?", "What does the pane need?\nA second line."));
  const changed = await editNote(NOTE, a.deps({ EDITOR: "nano", VISUAL: "hx" }));
  assert.deepEqual(a.steps, ["suspend", "run hx", "resume"], "VISUAL first");
  assert.equal(changed.kind, "changed");
  if (changed.kind !== "changed") return;
  assert.equal(changed.draft.after, "## Open questions\n\nWhat does the pane need?\nA second line.", "the editor's end-of-file newline is not part of it");
  assert.deepEqual([changed.draft.removed, changed.draft.added], [0, 1]);
  assert.ok(fs.existsSync(changed.draft.file), "kept until it is saved");

  // Saved untouched (an editor that rewrites the same text, newline added): nothing to send, the file goes.
  const b = fakeRun((t) => t);
  const same = await editNote(NOTE, b.deps({ EDITOR: "nano" }));
  assert.deepEqual(b.steps, ["suspend", "run nano", "resume"]);
  assert.equal(same.kind, "unchanged");
  assert.match(describeNoteEdit(same as Exclude<typeof same, { kind: "changed" }>), /^No change to note 2 of 2 in "Thesis": nothing sent\.$/);

  // A failing editor: resume still runs; with no change the file goes, with a change it is kept and named.
  const c = fakeRun(null, { code: 1 });
  const failed = await editNote(NOTE, c.deps({}));
  assert.deepEqual(c.steps, ["suspend", "run vi", "resume"], "vi when neither is set");
  assert.equal(failed.kind, "failed");
  assert.match(describeNoteEdit(failed as never), /^Not saved: the editor "vi" exited with 1\. Nothing was changed\.$/);
  const d = fakeRun((t) => `${t}typed, then :cq`, { code: 1 });
  const kept = await editNote(NOTE, d.deps({}));
  assert.ok(kept.kind === "failed" && kept.file && fs.existsSync(kept.file));
  assert.match(describeNoteEdit(kept as never), /Your text is kept in .*thesis-note-2\.md\./);
  // Stopped by Ctrl-C, or the run itself throws: the terminal still comes back.
  for (const exit of [{ code: null, signal: "SIGINT" }, new Error("spawn failed")]) {
    const e = fakeRun(null, exit);
    const out = await editNote(NOTE, e.deps({}));
    assert.deepEqual(e.steps, ["suspend", "run vi", "resume"]);
    assert.equal(out.kind, "failed");
  }
});

test("e with a real editor command: the fake editor's text comes back; one that is not there is said, and the terminal comes back", async () => {
  const script = path.join(TMP, "fake-editor.sh");
  fs.writeFileSync(script, '#!/bin/sh\nprintf "## Open questions\\n\\nAnswered in the pane.\\n" > "$1"\n', { mode: 0o755 });
  const steps: string[] = [];
  const deps = (EDITOR: string) => ({ env: { EDITOR }, run: shellEditor(spawn), suspend: () => steps.push("suspend"), resume: () => steps.push("resume"), tmpdir: TMP });
  const out = await editNote(NOTE, deps(script));
  assert.equal(out.kind, "changed");
  if (out.kind === "changed") assert.equal(out.draft.after, "## Open questions\n\nAnswered in the pane.");
  const missing = await editNote(NOTE, deps(path.join(TMP, "no-such-editor")));
  assert.equal(missing.kind, "failed");
  assert.match(describeNoteEdit(missing as never), /was not found; set \$VISUAL or \$EDITOR/);
  const unchanged = await editNote(NOTE, deps("true"));
  assert.equal(unchanged.kind, "unchanged");
  assert.deepEqual(steps, ["suspend", "resume", "suspend", "resume", "suspend", "resume"]);
});

const CODE = "DOCCODE1";
const COOKIE = "sess-doc-0123456789";
type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };
const json = (body: unknown, status = 200) => ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function fakeServer(notesNow: unknown) {
  const seen: Seen[] = [];
  const routes: Record<string, { status: number; body: string; headers: Record<string, string> }> = {
    "GET /api/config": json({ auth: "none", local: true, version: "0.0.0" }),
    [`GET /c/${CODE}`]: { status: 200, body: "<!doctype html>", headers: { "content-type": "text/html", "set-cookie": `tandem_session=${COOKIE}; Path=/; HttpOnly` } },
    "GET /api/canvas/documents/d1/notes": json(notesNow),
    "PATCH /api/canvas/notes/n2": json({ ok: "true" }),
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const reply = routes[`${req.method} ${req.url}`] ?? json({ error: "not found" }, 404);
      res.writeHead(reply.status, reply.headers);
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 7891, "never the live server");
  return { apiUrl: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function draftFile(): NoteDraft {
  const dir = fs.mkdtempSync(path.join(TMP, "tandem-note-"));
  const file = path.join(dir, "thesis-note-2.md");
  fs.writeFileSync(file, "new text\n", { mode: 0o600 });
  return { ...NOTE, after: "new text", file, added: 1, removed: 3 };
}

test("y saves: one PATCH as the owner after the note is read again; a note changed on the server is not overwritten", async () => {
  const unchangedOnServer = { document: { id: "d1", name: "Thesis", type: "notes" }, notes: [{ id: "n2", body: NOTE.body }] };
  const srv = await fakeServer(unchangedOnServer);
  const opts = (check: () => string[] = () => []) => ({ check, apiUrl: srv.apiUrl, code: CODE, canvasToken: async () => "jwt-doc" });
  try {
    const draft = draftFile();
    const out = await saveNoteFromPane(draft, opts());
    assert.equal(out.saved, true);
    assert.deepEqual(srv.seen.map((s) => `${s.method} ${s.path}`), ["GET /api/config", "GET /api/canvas/documents/d1/notes", `GET /c/${CODE}`, "PATCH /api/canvas/notes/n2"]);
    const patch = srv.seen.at(-1)!;
    assert.deepEqual(JSON.parse(patch.body), { body: "new text" });
    assert.equal(patch.headers.authorization, "Bearer jwt-doc");
    assert.equal(patch.headers.cookie, `tandem_session=${COOKIE}`);
    assert.equal(patch.headers["x-tandem-agent"], undefined, "no agent marker: the server must see the owner");
    assert.equal(fs.existsSync(draft.file), false, "the temp file goes once it is saved");
    assert.match(describeSavedNote(out), /^Saved note 2 of 2 in "Thesis"\.$/);

    // The terminal check refuses: no request, the text kept.
    srv.seen.length = 0;
    const kept = draftFile();
    const refused = await saveNoteFromPane(kept, opts(() => ["this process runs inside a Claude Code session"]));
    assert.equal(refused.saved, false);
    assert.equal(srv.seen.length, 0);
    assert.ok(fs.existsSync(kept.file));
  } finally {
    await srv.close();
  }

  // Someone else changed it while the editor was open: nothing is sent, the file is kept and named.
  const moved = await fakeServer({ document: { id: "d1", name: "Thesis", type: "notes" }, notes: [{ id: "n2", body: "An agent rewrote this." }] });
  try {
    const draft = draftFile();
    const out = await saveNoteFromPane(draft, { check: () => [], apiUrl: moved.apiUrl, code: CODE, canvasToken: async () => "jwt-doc" });
    assert.deepEqual([out.saved, out.refused], [false, CHANGED_ON_SERVER]);
    assert.equal(moved.seen.some((s) => s.method === "PATCH"), false, "no PATCH");
    assert.ok(fs.existsSync(draft.file));
    assert.match(describeSavedNote(out), new RegExp(`^Not saved: the note changed on the server since you opened it, so it was not overwritten\\. Your text is kept in ${draft.file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`));
  } finally {
    await moved.close();
  }
});

test("e and y in the keys: e asks the screen for the editor; y sends the draft; any other key keeps it", async () => {
  const s = state();
  const ui = withDocTab(press(withDocList(press(withState(initialUi(), s), "d").ui, await readList()), "return").ui, "d1", await readTab());
  assert.deepEqual(press(ui, "e").intent, { type: "editNote" });
  const layout: { docNoteId?: string } = {};
  // At the end, past the last line, the last note is the selected one.
  const end = press(ui, "G").ui;
  const frame = renderFrame(s, end, { width: 80, height: 24, color: false, frames: true, now: NOW, layout }).join("\n");
  assert.equal(layout.docNoteId, "n2");
  assert.match(frame, /›─ note 2 of 2/);
  assert.match(frame, /e[ ·]+edit/);
  const draft = { ...NOTE, after: "x", file: "/tmp/x.md", added: 1, removed: 3 };
  const asking = { ...ui, mode: "edit" as const, noteEdit: draft };
  const footer = renderFrame(s, asking, { width: 80, height: 24, color: false, frames: true, now: NOW }).join("\n");
  assert.match(footer, /Save note 2 of 2 in "Thesis"\? 3 lines out, 1 line in\./);
  assert.match(footer, /y saves/);
  assert.deepEqual(press(asking, "y").intent, { type: "saveNote", draft });
  assert.deepEqual(press(asking, "n").intent, { type: "keepNote", draft });
  assert.equal(press(asking, "n").ui.mode, "browse");
});

test("the terminal handover: suspend lets go of the keys, raw mode and the alternate screen; resume takes them back and redraws", () => {
  const calls: string[] = [];
  let ended = false;
  const onKey = () => {};
  const stdin = {
    isTTY: true,
    setRawMode: (on: boolean) => calls.push(`raw ${on}`),
    pause: () => calls.push("pause"),
    resume: () => calls.push("resume"),
    on: (_e: "keypress", fn: unknown) => calls.push(fn === onKey ? "keys on" : "other on"),
    off: (_e: "keypress", fn: unknown) => calls.push(fn === onKey ? "keys off" : "other off"),
  };
  const h = terminalHandover({
    stdin,
    write: (t) => calls.push(t.includes("?1049l") ? "main screen" : t.includes("?1049h") ? "alternate screen" : "write"),
    onKey,
    stopTimers: () => calls.push("timers off"),
    ended: () => ended,
    redraw: () => calls.push("redraw"),
  });
  h.suspend();
  assert.deepEqual(calls, ["timers off", "keys off", "pause", "raw false", "main screen"]);
  calls.length = 0;
  h.resume();
  assert.deepEqual(calls, ["raw true", "alternate screen", "resume", "keys on", "redraw"]);
  // A terminal that went away throws on raw mode: the rest still happens.
  calls.length = 0;
  stdin.setRawMode = () => {
    throw new Error("EIO");
  };
  h.suspend();
  h.resume();
  assert.deepEqual(calls, ["timers off", "keys off", "pause", "main screen", "alternate screen", "resume", "keys on", "redraw"]);
  // The pane quit while the editor ran: the terminal is not taken back.
  calls.length = 0;
  ended = true;
  h.resume();
  assert.deepEqual(calls, []);
});
