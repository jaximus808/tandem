/**
 * Reading the board's documents in the pane (`d`): the reads, the markdown
 * laid out for a terminal, and the two views over the whole screen (the list
 * of document tabs, and one tab's notes).
 *
 * THE READS. Both with the canvas token, through the gateway, as `doc_read`
 * reads them: GET /api/canvas/documents (every tab, in the order the board
 * shows them) when the list opens, and GET /api/canvas/documents/{id}/notes
 * (that one tab's notes, in board order, and nothing from any other tab) when
 * a tab opens. Nothing is read while the view is closed; the screen reads an
 * open tab again after a board read, as it does an open ticket.
 *
 * THE TEXT. A note is markdown an agent wrote: untrusted text on its way to a
 * terminal. Whole escape sequences go first (watch.ts `stripEscapes`), then
 * every control character but the newline. It is then laid out, not rendered:
 * headings bold, list items with their marker and a hanging indent, quotes
 * behind a bar, fenced code and tables kept line for line (code broken at the
 * width, tables cut), and the rest wrapped to the column.
 *
 * EDITING ONE NOTE (`e` in an open tab). The selected note's markdown goes to a
 * temp file only the owner can read (a fresh folder in the system temp dir,
 * mode 600), the pane gives the terminal to $VISUAL, else $EDITOR, else vi,
 * and takes it back when the editor exits (`editNote`: the one place the
 * suspend and resume are sequenced). A changed note is saved only after a `y`,
 * through the owner path (approve.ts `ownerPatch`), and only if the note on the
 * server is still what was opened (`saveNoteFromPane`). Whatever is not saved
 * stays in its temp file, and the footer names it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ownerPatch, plain, request, serverReason, type ApproveOptions } from "./approve.js";
import { ago, heading, plural, rowMark, screenHead, toMs, windowBlocks } from "./render.js";
import type { PaneState } from "./state.js";
import { fit, painter, visibleWidth, type Color, type Paint } from "./theme.js";
import { stripEscapes } from "./watch.js";

/** One document tab as the list shows it. `folder`: the name of the folder it sits in. */
export type DocEntry = { id: string; name: string; type: string; folder?: string; updatedAt?: string };
export type DocList = { ok: true; docs: DocEntry[] } | { ok: false; why: string };
/** One note of a tab: its markdown, who wrote it, when it last changed. */
export type DocNote = { id: string; body: string; createdBy?: string; updatedAt?: string };
export type DocTab = { ok: true; id: string; name: string; type: string; notes: DocNote[] } | { ok: false; why: string };

/** A canvas read through the gateway (gateway.get), with the canvas token. */
export type DocGet = (path: string) => Promise<unknown>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Untrusted text for one line: escape sequences, then control characters and runs of whitespace, become one space. */
export const docLine = (s: string | undefined): string =>
  stripEscapes(s ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Why a read failed, in the server's words: the request's path says nothing to the owner. */
function whyOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const m = /^GET \S+ failed: (\d+) (.*)$/s.exec(raw);
  if (!m) return docLine(raw);
  let said = m[2];
  try {
    said = str(obj(JSON.parse(m[2])).error) ?? said;
  } catch {
    /* not JSON: the body as it came */
  }
  return docLine(`${m[1]} ${said}`).slice(0, 300);
}

/** GET /api/canvas/documents: every tab but the folders, in the server's order, each with its folder's name. */
export async function loadDocList(get: DocGet): Promise<DocList> {
  let got: unknown;
  try {
    got = await get("/api/canvas/documents");
  } catch (err) {
    return { ok: false, why: whyOf(err) };
  }
  const raw = obj(got).documents;
  const all = (Array.isArray(raw) ? raw : []).map(obj).filter((d) => str(d.id));
  const folders = new Map(all.filter((d) => d.type === "folder").map((d) => [d.id as string, docLine(str(d.name))]));
  const docs = all
    .filter((d) => d.type !== "folder")
    .map((d): DocEntry => {
      const folder = str(d.parentId) ? folders.get(d.parentId as string) : undefined;
      const updatedAt = str(d.updatedAt);
      return { id: d.id as string, name: str(d.name) ?? "", type: str(d.type) ?? "", ...(folder ? { folder } : {}), ...(updatedAt ? { updatedAt } : {}) };
    });
  return { ok: true, docs };
}

/** GET /api/canvas/documents/{id}/notes: that tab's notes, in board order. */
export async function loadDocTab(get: DocGet, id: string): Promise<DocTab> {
  let got: unknown;
  try {
    got = await get(`/api/canvas/documents/${encodeURIComponent(id)}/notes`);
  } catch (err) {
    return { ok: false, why: whyOf(err) };
  }
  const doc = obj(obj(got).document);
  if (!str(doc.id)) return { ok: false, why: "the server answered with no document" };
  const raw = obj(got).notes;
  const notes = (Array.isArray(raw) ? raw : []).map(obj).filter((n) => str(n.id)).map((n): DocNote => {
    const createdBy = str(n.createdBy);
    const updatedAt = str(n.updatedAt);
    return { id: n.id as string, body: typeof n.body === "string" ? n.body : "", ...(createdBy ? { createdBy } : {}), ...(updatedAt ? { updatedAt } : {}) };
  });
  return { ok: true, id: doc.id as string, name: str(doc.name) ?? "", type: str(doc.type) ?? "", notes };
}

// ── markdown for a terminal ─────────────────────────────────────────────────

/** A note's text with every escape sequence and control character out, the newlines kept, tabs as two spaces. */
export function safeMarkdown(s: string): string {
  return stripEscapes(s)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Words wrapped to `width`; a word longer than the line is broken inside it, so nothing is lost. */
export function wrapText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  let line = "";
  for (let word of text.split(" ").filter(Boolean)) {
    if (line && visibleWidth(line) + 1 + visibleWidth(word) <= w) {
      line = `${line} ${word}`;
      continue;
    }
    if (line) out.push(line);
    line = "";
    while (visibleWidth(word) > w) {
      const chars = [...word];
      out.push(chars.slice(0, w).join(""));
      word = chars.slice(w).join("");
    }
    line = word;
  }
  if (line || !out.length) out.push(line);
  return out;
}

/** A line broken into pieces of `width` (code: kept whole, never wrapped at spaces). */
function breakAt(line: string, width: number): string[] {
  const chars = [...line];
  if (chars.length <= width) return [line];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += width) out.push(chars.slice(i, i + width).join(""));
  return out;
}

type Block =
  | { kind: "blank" }
  | { kind: "heading"; level: number; text: string }
  | { kind: "para"; indent: number; text: string }
  | { kind: "item"; indent: number; marker: string; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string; fence?: boolean }
  | { kind: "table"; text: string }
  | { kind: "rule" };

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;

/** The note's lines as blocks: what each line is, paragraphs and list items joined across their soft line breaks. */
function blocksOf(md: string): Block[] {
  const blocks: Block[] = [];
  let fence: string | undefined;
  for (const line of safeMarkdown(md).split("\n")) {
    const last = blocks[blocks.length - 1];
    if (fence) {
      const close = FENCE.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length && !line.trim().slice(close[1].length).trim()) {
        fence = undefined;
        blocks.push({ kind: "code", text: line.trim(), fence: true });
      } else blocks.push({ kind: "code", text: line });
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = open[1];
      blocks.push({ kind: "code", text: line.trim(), fence: true });
      continue;
    }
    if (!line.trim()) {
      if (last && last.kind !== "blank") blocks.push({ kind: "blank" });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ kind: "heading", level: h[1].length, text: h[2].trim() });
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      blocks.push({ kind: "table", text: line.trimEnd() });
      continue;
    }
    const q = QUOTE.exec(line);
    if (q) {
      if (last?.kind === "quote" && q[1].trim()) last.text = `${last.text} ${q[1].trim()}`;
      else blocks.push({ kind: "quote", text: q[1].trim() });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      blocks.push({ kind: "item", indent: item[1].length, marker: item[2], text: item[3].trim() });
      continue;
    }
    // A line under a list item or a paragraph, with no blank between: its soft line break.
    if (last?.kind === "item" || last?.kind === "para") {
      last.text = `${last.text} ${line.trim()}`;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    blocks.push({ kind: "para", indent: Math.min(indent, 8), text: line.trim() });
  }
  while (blocks[blocks.length - 1]?.kind === "blank") blocks.pop();
  return blocks;
}

/**
 * A note's markdown laid out in lines of `width`: headings bold with a blank
 * line before them (with no colour, their `#` marks stay, so they still read
 * as headings), list items with a hanging indent, quotes behind a dim bar,
 * fenced code kept line for line (broken at the width, never wrapped at its
 * spaces), tables cut to the width, a rule as a dim line. Prose wraps at
 * `measure` when it is narrower. Every line fits `width`.
 */
export function markdownLines(md: string, width: number, paint: Paint, measure = width): string[] {
  const full = Math.max(1, Math.floor(width));
  const w = Math.max(1, Math.min(full, Math.floor(measure)));
  const plainText = paint("bold", "x") === "x";
  const out: string[] = [];
  for (const b of blocksOf(md)) {
    switch (b.kind) {
      case "blank":
        out.push("");
        break;
      case "heading":
        if (out.length && out[out.length - 1] !== "") out.push("");
        out.push(...wrapText(plainText ? `${"#".repeat(b.level)} ${b.text}` : b.text, w).map((l) => paint("bold", l)));
        break;
      case "para": {
        const pad = " ".repeat(Math.min(b.indent, Math.floor(w / 2)));
        out.push(...wrapText(b.text, w - pad.length).map((l) => pad + l));
        break;
      }
      case "item": {
        const pad = " ".repeat(Math.min(b.indent, Math.floor(w / 2)));
        const hang = " ".repeat(Math.min(b.marker.length + 1, Math.max(0, w - pad.length - 1)));
        const room = Math.max(1, w - pad.length - hang.length);
        wrapText(b.text, room).forEach((l, i) => out.push(`${pad}${i ? hang : `${b.marker} `}${l}`));
        break;
      }
      case "quote":
        out.push(...wrapText(b.text, Math.max(1, w - 2)).map((l) => `${paint("dim", "│")} ${l}`));
        break;
      case "code":
        for (const piece of breakAt(b.text, full)) out.push(b.fence ? paint("dim", piece) : piece);
        break;
      case "table":
        out.push(fit(b.text, full));
        break;
      case "rule":
        out.push(paint("dim", "─".repeat(Math.min(w, 40))));
        break;
    }
  }
  return out.map((l) => fit(l, full));
}

// ── the views ───────────────────────────────────────────────────────────────

/** The documents as the live screen holds them (keys.ts `ui.docs`). */
export type DocsView = {
  /** What reading the list returned; absent while it is being read. */
  read?: DocList;
  /** The selected tab in the list, by id. */
  selected?: string;
  /** Text the list is filtered by (its name). Absent or empty: every tab. */
  filter?: string;
  /** The tab open, by id; absent: the list. `scroll`: the first line shown. `read`: absent while it is being read. */
  open?: { id: string; name: string; scroll: number; read?: DocTab };
};

/** The tab's name holds `filter`, ignoring case. */
export function docMatches(d: DocEntry, filter: string | undefined): boolean {
  const f = docLine(filter).toLowerCase();
  return !f || docLine(d.name).toLowerCase().includes(f);
}

/** The tabs the list shows: the server's order, narrowed by the filter. Nothing while it is read or failed. */
export function docRows(view: DocsView): DocEntry[] {
  return view.read?.ok ? view.read.docs.filter((d) => docMatches(d, view.filter)) : [];
}

/** The key hint under the list, or under an open tab. `q quit` goes first on a narrow screen. */
export function docsHint(view: DocsView, width = Infinity): string {
  const parts = view.open
    ? ["j/k scroll", ...(view.open.read?.ok && view.open.read.notes.length ? ["e edit"] : []), "g top", "G end", "esc list", "q quit"]
    : view.read?.ok
      ? ["j/k move", "enter read", docLine(view.filter) ? "/ edit filter" : "/ filter", "esc back", "q quit"]
      : ["esc back", "q quit"];
  const hint = parts.join(" · ");
  return visibleWidth(hint) > width ? parts.filter((p) => p !== "q quit").join(" · ") : hint;
}

export type DocsOptions = {
  width: number;
  /** Rows for the whole screen above the footer. Absent: as many as it needs. */
  height?: number;
  color?: Color;
  now?: Date | number | string;
  feed?: "live" | "polling";
  /** The live screen's header bar. */
  frames?: boolean;
  /** Filled in with the largest scroll (past the last line: the notes after the one at the top) and the note `e` edits. */
  layout?: { docScrollMax?: number; docNoteId?: string };
};

/** The widest a line of prose is drawn, however wide the screen: past it a line is hard to follow. */
export const DOC_MEASURE = 100;

/** The documents over the whole screen above the footer: the list, or the tab open. */
export function renderDocs(state: PaneState | null, view: DocsView, opts: DocsOptions): string[] {
  const width = Math.floor(opts.width);
  if (width <= 0) return [];
  return view.open ? renderDocTab(state, view, opts) : renderDocList(state, view, opts);
}

/** Why a read failed, as a sentence. */
const failed = (what: string, why: string) => `Could not read ${what}: ${why || "the server did not answer"}.`;

/**
 * The list: the header, the heading with how many tabs, two lines per tab (its
 * name and type; then its folder and when it last changed), scrolled to keep
 * the selected one in view.
 */
function renderDocList(state: PaneState | null, view: DocsView, opts: DocsOptions): string[] {
  const width = Math.floor(opts.width);
  const paint = painter(opts.color);
  const filter = docLine(view.filter);
  const rows = docRows(view);
  const all = view.read?.ok ? view.read.docs.length : 0;
  const detail = !view.read?.ok ? "" : filter ? `${rows.length} of ${all} match "${filter}"` : `${plural(all, "tab")} on this board`;
  const top = [screenHead(state, opts), "", fit(heading("Documents", detail, true, paint), width)];
  const said = (text: string, tone?: "dim" | "yellow") => wrapText(text, Math.max(1, width - 2)).map((l) => fit(`  ${tone ? paint(tone, l) : l}`, width));
  let body: string[] = [];
  let blocks: { lines: string[]; row: number }[] = [];
  let at = 0;
  if (!view.read) body = said("reading the documents…", "dim");
  else if (!view.read.ok) body = said(failed("the documents", view.read.why), "yellow");
  else if (!all) body = said("This board has no documents yet. Agents write them with doc_write.", "dim");
  else if (!rows.length) body = said(`No document matches "${filter}". Esc clears the filter.`, "dim");
  else {
    const now = toMs(opts.now ?? state?.readAt);
    at = Math.max(0, rows.findIndex((d) => d.id === view.selected));
    blocks = rows.map((d, i) => {
      const type = docLine(d.type);
      const room = Math.max(1, width - 2 - type.length - 2);
      const name = fit(docLine(d.name) || "(no name)", room);
      const first = `${rowMark(i === at, paint)}${i === at ? paint("bold", name) : name}${" ".repeat(Math.max(2, width - 2 - visibleWidth(name) - type.length))}${paint("dim", type)}`;
      const marks = [d.folder ? `in ${docLine(d.folder)}` : "", d.updatedAt && Number.isFinite(now) ? `changed ${ago(d.updatedAt, now)}` : ""].filter(Boolean);
      return { lines: [fit(first, width), ...(marks.length ? [fit(`    ${paint("dim", marks.join(" · "))}`, width)] : [])], row: i };
    });
  }
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const room = h === undefined ? Infinity : Math.max(1, h - top.length);
  const list = blocks.length ? windowBlocks(blocks, at, room, width, paint) : body.slice(0, room);
  return [...top, ...list].slice(0, h ?? Infinity);
}

/** The line over each note: which of how many, who wrote it, when it last changed. The selected one is marked in the accent. */
function noteRule(i: number, n: number, note: DocNote, width: number, now: number, paint: Paint, selected = false): string {
  const parts = [`note ${i + 1} of ${n}`, ...(note.createdBy ? [docLine(note.createdBy)] : []), ...(note.updatedAt && Number.isFinite(now) ? [`changed ${ago(note.updatedAt, now)}`] : [])];
  const label = fit(`${selected ? "›" : "─"}─ ${parts.join(" · ")} `, width);
  return paint(selected ? "accent" : "dim", `${label}${"─".repeat(Math.max(0, width - visibleWidth(label)))}`);
}

/** Every line of an open tab, at `width`: each note's rule, then its markdown. The note each line belongs to, by index. */
export function docTabLines(tab: Extract<DocTab, { ok: true }>, width: number, paint: Paint, now: number, selected = -1): { lines: string[]; note: number[] } {
  const lines: string[] = [];
  const note: number[] = [];
  tab.notes.forEach((n, i) => {
    const body = markdownLines(n.body, Math.max(1, width - 2), paint, DOC_MEASURE);
    for (const l of [...(i ? [""] : []), noteRule(i, tab.notes.length, n, width - 2, now, paint, i === selected), ...(body.length ? body : [paint("dim", "(empty note)")])]) {
      lines.push(l ? fit(`  ${l}`, width) : "");
      note.push(i);
    }
  });
  return { lines, note };
}

/**
 * Which note is selected, from the scroll: the note the top line is in. Past
 * the last scroll that moves the view, each further step selects the next note,
 * so a short note at the end can still be chosen. `scrollMax`: the furthest
 * scroll that still means something.
 */
export function noteSelection(noteOfLine: number[], room: number, scroll: number): { note: number; scrollMax: number } {
  if (!noteOfLine.length) return { note: 0, scrollMax: 0 };
  const max = Math.max(0, noteOfLine.length - room);
  const last = noteOfLine[noteOfLine.length - 1];
  const s = Math.max(0, Math.floor(scroll));
  const atMax = noteOfLine[max];
  return { note: s <= max ? noteOfLine[s] : Math.min(last, atMax + (s - max)), scrollMax: max + (last - atMax) };
}

/**
 * One tab: the header, the heading with its name, type and where the view is
 * (`line 40 of 212`), and its notes from `scroll` down. While it is read:
 * "reading…". A read that fails says why; one that fails again keeps the last
 * good read (the screen's job).
 */
function renderDocTab(state: PaneState | null, view: DocsView, opts: DocsOptions): string[] {
  const width = Math.floor(opts.width);
  const paint = painter(opts.color);
  const open = view.open!;
  const read = open.read;
  const h = opts.height === undefined ? undefined : Math.floor(opts.height);
  const said = (text: string, tone?: "dim" | "yellow") => wrapText(text, Math.max(1, width - 2)).map((l) => fit(`  ${tone ? paint(tone, l) : l}`, width));
  const name = docLine(read?.ok ? read.name : open.name) || "(no name)";
  if (!read || !read.ok) {
    const body = !read ? said("reading…", "dim") : said(failed("this document", read.why), "yellow");
    if (opts.layout) opts.layout.docScrollMax = 0;
    return [screenHead(state, opts), "", fit(heading(name, "", true, paint), width), ...body].slice(0, h ?? Infinity);
  }
  const now = toMs(opts.now ?? state?.readAt);
  const plainLines = docTabLines(read, width, paint, now);
  const empty = !read.notes.length;
  const room = h === undefined ? plainLines.lines.length : Math.max(1, h - 3);
  const pick = noteSelection(plainLines.note, room, open.scroll);
  const lines = empty ? [] : docTabLines(read, width, paint, now, pick.note).lines;
  const all = empty ? said(read.type === "roadmap" ? "This tab has no notes: a roadmap tab's items are shown on the web page." : "This tab has no notes yet.", "dim") : lines;
  const max = Math.max(0, all.length - room);
  const scroll = Math.max(0, Math.min(max, Math.floor(open.scroll)));
  if (opts.layout) {
    opts.layout.docScrollMax = empty ? 0 : pick.scrollMax;
    if (!empty) opts.layout.docNoteId = read.notes[pick.note]?.id;
  }
  const where = empty ? "" : all.length <= room ? plural(all.length, "line") : `line ${scroll + 1} of ${all.length}`;
  const detail = [docLine(read.type), ...(empty ? [] : [plural(read.notes.length, "note")]), ...(where ? [where] : [])].filter(Boolean).join(" · ");
  const top = [screenHead(state, opts), "", fit(heading(name, detail, true, paint), width)];
  return [...top, ...all.slice(scroll, scroll + room)].slice(0, h ?? Infinity);
}

// ── editing one note ────────────────────────────────────────────────────────

type Env = Record<string, string | undefined>;

/** The editor the owner set: $VISUAL, else $EDITOR, else vi. */
export function editorOf(env: Env): string {
  return env.VISUAL?.trim() || env.EDITOR?.trim() || "vi";
}

/** How the editor ended: its exit code, the signal that stopped it, or why it could not start. */
export type EditorExit = { code: number | null; signal?: string | null } | { error: string };

/** Run `editor` on `file`, attached to the terminal, and wait for it to exit. */
export type EditorRun = (editor: string, file: string) => Promise<EditorExit>;

/**
 * The real run: `/bin/sh -c '<editor> "$1"'` (as git runs $EDITOR, so an
 * editor with its own arguments, `code --wait`, works), with the terminal
 * handed over (stdio inherited).
 */
export const shellEditor =
  (spawn: typeof import("node:child_process").spawn): EditorRun =>
  (editor, file) =>
    new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn("/bin/sh", ["-c", `${editor} "$1"`, "tandem-edit", file], { stdio: "inherit" });
      } catch (err) {
        resolve({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
      child.once("error", (err) => resolve({ error: err.message }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

/** One note to edit: which tab and which note, and the body as it was read. */
export type NoteToEdit = { docId: string; docName: string; noteId: string; index: number; count: number; body: string };

/** A changed note, waiting for the `y`: its new body, the temp file that holds it, and how many lines went out and came in. */
export type NoteDraft = NoteToEdit & { after: string; file: string; added: number; removed: number };

export type NoteEdit =
  | { kind: "unchanged"; note: NoteToEdit }
  | { kind: "changed"; draft: NoteDraft }
  /** The editor did not finish cleanly, or the file could not be written or read. `file`: kept, when it holds changed text. */
  | { kind: "failed"; note: NoteToEdit; why: string; file?: string };

/** The temp file's name: the tab's name and the note's number, letters and digits only. */
function editFileName(note: NoteToEdit): string {
  const slug = docLine(note.docName).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "note";
  return `${slug}-note-${note.index + 1}.md`;
}

/** Remove a temp file and the folder made for it. Never throws. */
export function removeEditFile(file: string): void {
  try {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  } catch {
    /* already gone, or not ours to remove */
  }
}

/** Lines that went out and came in, from the first line that differs to the last. */
export function lineChanges(before: string, after: string): { added: number; removed: number } {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { removed: a.length - start - end, added: b.length - start - end };
}

/**
 * Edit one note in the owner's editor. In this order: the temp file is written
 * (a folder of its own in the temp dir, the file mode 600; a failure here gives
 * the terminal to nothing); `suspend` hands the terminal over; the editor runs;
 * `resume` takes it back, on every path (a non-zero exit, an editor that is not
 * there, one stopped by a signal, a run that throws); then the file is read
 * back. A body the editor left as it was removes the file. The editor's own
 * end-of-file newline is not a change.
 */
export async function editNote(note: NoteToEdit, deps: { env: Env; run: EditorRun; suspend: () => void; resume: () => void; tmpdir?: string }): Promise<NoteEdit> {
  const editor = editorOf(deps.env);
  // Editors end a file with a newline: one is added here when the note has none, and taken off again after.
  const added = !note.body.endsWith("\n");
  let file: string;
  try {
    const dir = fs.mkdtempSync(path.join(deps.tmpdir ?? os.tmpdir(), "tandem-note-"));
    file = path.join(dir, editFileName(note));
    fs.writeFileSync(file, added ? `${note.body}\n` : note.body, { mode: 0o600, flag: "wx" });
  } catch (err) {
    return { kind: "failed", note, why: `the temp file could not be written (${plain(err instanceof Error ? err.message : String(err))})` };
  }

  let exit: EditorExit;
  deps.suspend();
  try {
    exit = await deps.run(editor, file);
  } catch (err) {
    exit = { error: err instanceof Error ? err.message : String(err) };
  } finally {
    deps.resume();
  }

  let text: string | undefined;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = undefined;
  }
  const after = text === undefined ? undefined : added && text.endsWith("\n") ? text.slice(0, -1) : text;
  const changed = after !== undefined && after !== note.body;
  const fail = (why: string): NoteEdit => {
    if (!changed) removeEditFile(file);
    return { kind: "failed", note, why, ...(changed ? { file } : {}) };
  };
  const name = plain(editor);
  if ("error" in exit) return fail(`the editor "${name}" could not start (${plain(exit.error)})`);
  if (exit.signal) return fail(`the editor "${name}" was stopped (${exit.signal})`);
  if (exit.code === 127) return fail(`the editor "${name}" was not found; set $VISUAL or $EDITOR`);
  if (exit.code !== 0) return fail(`the editor "${name}" exited with ${exit.code}`);
  if (after === undefined) return { kind: "failed", note, why: `the temp file could not be read back; it was ${file}` };
  if (!changed) {
    removeEditFile(file);
    return { kind: "unchanged", note };
  }
  return { kind: "changed", draft: { ...note, after, file, ...lineChanges(note.body, after) } };
}

/** "note 2 of 3 in "Thesis"". */
export const noteLabel = (n: Pick<NoteToEdit, "index" | "count" | "docName">) => `note ${n.index + 1} of ${n.count} in "${plain(n.docName) || "(no name)"}"`;

/** Where the unsaved text is, and that the pane leaves it there. */
export const keptSentence = (file: string) => `Your text is kept in ${file}. The pane does not remove it; your system's temp cleanup does.`;

/** The footer after the editor, for anything but a changed note. */
export function describeNoteEdit(out: Exclude<NoteEdit, { kind: "changed" }>): string {
  if (out.kind === "unchanged") return `No change to ${noteLabel(out.note)}: nothing sent.`;
  return `Not saved: ${out.why}.${out.file ? ` ${keptSentence(out.file)}` : " Nothing was changed."}`;
}

/** The question before the `y`: which note, how many lines. */
export function saveNoteQuestion(d: NoteDraft): string {
  const lines = (n: number) => plural(n, "line");
  return `Save ${noteLabel(d)}? ${lines(d.removed)} out, ${lines(d.added)} in. It is checked against the server first: if the note changed there since you opened it, nothing is sent.`;
}

export type SaveNoteOutcome = { draft: NoteDraft; saved: boolean; refused?: string };

const ON_THE_WEB = "edit it on the web page";

/** The refusal when the note on the server is no longer what was opened. */
export const CHANGED_ON_SERVER = "the note changed on the server since you opened it, so it was not overwritten";

/**
 * Save a changed note as the owner: approve's steps (the terminal check, a
 * fresh `/api/config` that must say local mode, the canvas token), then one
 * read of the tab's notes that refuses when the note is gone or its body is no
 * longer the one opened, then the owner cookie and `PATCH
 * /api/canvas/notes/{id}` with `{"body": ...}`. Never throws. The temp file is
 * removed once the server says it is saved, and only then.
 */
export async function saveNoteFromPane(draft: NoteDraft, opts: ApproveOptions): Promise<SaveNoteOutcome> {
  const refuse = (refused: string): SaveNoteOutcome => ({ draft, saved: false, refused });
  const call = await ownerPatch(`/api/canvas/notes/${encodeURIComponent(draft.noteId)}`, { body: draft.after }, {
    ...opts,
    onTheWeb: ON_THE_WEB,
    before: async (base, token, timeoutMs) => {
      const res = await request(`${base}/api/canvas/documents/${encodeURIComponent(draft.docId)}/notes`, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }, timeoutMs);
      if (!res.ok) return `the note could not be read again first: ${await serverReason(res)}`;
      const notes = obj(await res.json()).notes;
      const now = (Array.isArray(notes) ? notes : []).map(obj).find((n) => n.id === draft.noteId);
      if (!now) return "the note is no longer on the server";
      return now.body === draft.body ? undefined : CHANGED_ON_SERVER;
    },
  });
  if (!call.ok) return refuse(call.refused);
  if (!call.res.ok) return refuse(`the server said: ${await serverReason(call.res)}`);
  removeEditFile(draft.file);
  return { draft, saved: true };
}

/** The footer after `y`. */
export function describeSavedNote(out: SaveNoteOutcome): string {
  if (out.saved) return `Saved ${noteLabel(out.draft)}.`;
  return `Not saved: ${out.refused}. ${keptSentence(out.draft.file)}`;
}
