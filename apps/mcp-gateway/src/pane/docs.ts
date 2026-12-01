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
 */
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
function wrapText(text: string, width: number): string[] {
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
    ? ["j/k scroll", "g top", "G end", "esc list", "q quit"]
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
  /** Filled in with the largest scroll that still shows the open tab's last line. */
  layout?: { docScrollMax?: number };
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

/** The line over each note: which of how many, who wrote it, when it last changed. */
function noteRule(i: number, n: number, note: DocNote, width: number, now: number, paint: Paint): string {
  const parts = [`note ${i + 1} of ${n}`, ...(note.createdBy ? [docLine(note.createdBy)] : []), ...(note.updatedAt && Number.isFinite(now) ? [`changed ${ago(note.updatedAt, now)}`] : [])];
  const label = fit(`── ${parts.join(" · ")} `, width);
  return paint("dim", `${label}${"─".repeat(Math.max(0, width - visibleWidth(label)))}`);
}

/** Every line of an open tab, at `width`: each note's rule, then its markdown. The note each line belongs to, by index. */
export function docTabLines(tab: Extract<DocTab, { ok: true }>, width: number, paint: Paint, now: number): { lines: string[]; note: number[] } {
  const lines: string[] = [];
  const note: number[] = [];
  tab.notes.forEach((n, i) => {
    const body = markdownLines(n.body, Math.max(1, width - 2), paint, DOC_MEASURE);
    for (const l of [...(i ? [""] : []), noteRule(i, tab.notes.length, n, width - 2, now, paint), ...(body.length ? body : [paint("dim", "(empty note)")])]) {
      lines.push(l ? fit(`  ${l}`, width) : "");
      note.push(i);
    }
  });
  return { lines, note };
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
  const { lines } = docTabLines(read, width, paint, now);
  const empty = !read.notes.length;
  const all = empty ? said(read.type === "roadmap" ? "This tab has no notes: a roadmap tab's items are shown on the web page." : "This tab has no notes yet.", "dim") : lines;
  const room = h === undefined ? all.length : Math.max(1, h - 3);
  const max = Math.max(0, all.length - room);
  const scroll = Math.max(0, Math.min(max, Math.floor(open.scroll)));
  if (opts.layout) opts.layout.docScrollMax = max;
  const where = empty ? "" : all.length <= room ? plural(all.length, "line") : `line ${scroll + 1} of ${all.length}`;
  const detail = [docLine(read.type), ...(empty ? [] : [plural(read.notes.length, "note")]), ...(where ? [where] : [])].filter(Boolean).join(" · ");
  const top = [screenHead(state, opts), "", fit(heading(name, detail, true, paint), width)];
  return [...top, ...all.slice(scroll, scroll + room)].slice(0, h ?? Infinity);
}
