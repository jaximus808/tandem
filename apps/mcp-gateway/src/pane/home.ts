/**
 * The home screen: what the live pane opens on when there is no single board
 * to open (none recorded for this folder, or several), and what `H` brings up
 * from the board. The Tandem art large in the middle, one line saying what
 * Tandem is, and a short menu under it: this folder's boards, numbered, then
 * all boards, a new board, the rules, the repos and quit, each with its key on the
 * right. With no board used from this folder (or the folders above it, up to
 * its workspace) a dim line says so over the menu, which then leads with all
 * boards and a new board. A line at the bottom says the version, the server
 * and whether it answered, and the folder. Its keys are keys.ts HOME_KEYS, the only ones
 * while it is open.
 *
 * Pure functions of what they are given. Every line is within `width`.
 */
import { artTier, centred, splashRevealed, titleArt, type ArtLine } from "./splash.js";
import { dot, fit, keyCaps, painter, visibleWidth, type Color, type Tone } from "./theme.js";
import { paneUpdateText } from "../update-check.js";

/** A board used from this folder, as home lists it. */
export type HomeBoard = { code: string; name: string };

/** At most this many of this folder's boards are listed, numbered 1 to 5. */
export const HOME_BOARDS_MAX = 5;

/** One row of the menu: what Enter on it (or its key) does. */
export type HomeItem =
  | { kind: "board"; key: string; code: string; name: string }
  | { kind: "boards" | "new" | "rules" | "repos" | "quit"; key: string; label: string };

/**
 * The menu's rows, top to bottom: this folder's boards (its own first, then
 * those of the folders above it, 5 at most), then the five actions. With none:
 * every board and a new board first, then his rules, the repos and quit.
 */
export function homeItems(boards: readonly HomeBoard[]): HomeItem[] {
  if (!boards.length)
    return [
      { kind: "boards", key: "b", label: "All boards" },
      { kind: "new", key: "n", label: "New board" },
      { kind: "rules", key: "r", label: "Rules" },
      { kind: "repos", key: "v", label: "Repos" },
      { kind: "quit", key: "q", label: "Quit" },
    ];
  return [
    ...boards.slice(0, HOME_BOARDS_MAX).map((b, i): HomeItem => ({ kind: "board", key: String(i + 1), code: b.code, name: b.name })),
    { kind: "boards", key: "b", label: "All boards" },
    { kind: "new", key: "n", label: "New board" },
    { kind: "rules", key: "r", label: "Rules" },
    { kind: "repos", key: "v", label: "Repos" },
    { kind: "quit", key: "q", label: "Quit" },
  ];
}

/** Whether the server answered, as the bottom line says it. */
export type HomeServer = "live" | "offline" | "not local";

/** What the bottom line says. */
export type HomeInfo = {
  /** The gateway's version, `0.3.0`. */
  version: string;
  /** npm's tdmcli, when newer than `version` (update-check.ts): the line then reads `tdmcli 0.5.4 · 0.5.5 on npm`. */
  latest?: string;
  /** The server, `127.0.0.1:7891`. */
  host: string;
  server: HomeServer;
  /** The folder the pane runs in, `~` for the home directory. */
  folder: string;
  /** The folder a board used from here is recorded for (the repo's main checkout, else the folder), short: `~/code/shop`. Absent: `folder`. */
  boardFolder?: string;
};

/** The dim line over the menu when no board was used from this folder. */
export const noBoardLine = (folder: string) => `No board has been used from ${folder} yet.`;

export type HomeOptions = {
  width: number;
  height: number;
  color?: Color;
  boards: readonly HomeBoard[];
  /** The selected row of `homeItems(boards)`. */
  selected: number;
  /** The board on screen under home, by code: its row says so. */
  current?: string;
  info: HomeInfo;
  /** Open decision questions: a line in the accent says they wait, and how to see them. */
  questions?: number;
  /** Rules suggested from what this repo already has (suggest.ts): one dim line, and `r` to see them. */
  suggested?: number;
  /** Lines over the bottom line: what the last key or the server said (already wrapped). */
  notice?: string[];
  /** Since home first showed (ms): how much of it is revealed. Absent: all of it. */
  revealMs?: number;
  /** false: without the bottom line and the keys bar, for a prompt or a question drawn under home instead. Default true. */
  bottom?: boolean;
};

/** One plain sentence: what Tandem is for (the landing page's headline). */
export const HOME_TAGLINE = "Trust the code agents write.";

/** The keys bar at the very bottom. */
const HOME_HINT = "↑↓ move · enter open · esc close · q quit";

/** Words over lines of at most `width` columns; a word too long is cut. */
function wrapWords(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (visibleWidth(next) <= width || !line) line = next;
    else {
      out.push(fit(line, width));
      line = word;
    }
  }
  if (line) out.push(fit(line, width));
  return out;
}

const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();

/** The bottom line: the version, the server and, when it is offline or not local, a dot and that word, the folder. The folder is cut first. */
function infoLine(info: HomeInfo, width: number, color: Color | undefined): string {
  const paint = painter(color);
  // A server that answered is the normal state: no dot, no word.
  const tone: Tone | undefined = info.server === "offline" ? "failed" : info.server === "not local" ? "accent" : undefined;
  const version = info.latest ? paneUpdateText({ version: info.version, latest: info.latest }) : `tdmcli ${info.version}`;
  const head = `${paint("dim", version)}${paint("dim", "  ·  ")}${paint("dim", clean(info.host))}${tone ? `  ${dot(tone, paint)} ${paint("dim", info.server)}` : ""}`;
  const room = width - visibleWidth(head) - 5;
  const folder = room >= 8 ? `${paint("dim", "  ·  ")}${fit(paint("dim", clean(info.folder)), room)}` : "";
  const line = `${head}${folder}`;
  return centred({ text: line, block: visibleWidth(line) }, width);
}

/**
 * The menu's lines, each `w` columns: a mark on the selected row, the label,
 * the key against the right edge. A board's row is its name and its code.
 */
function menuLines(items: HomeItem[], o: { w: number; selected: number; current?: string; color?: Color; airy?: boolean }): string[] {
  const paint = painter(o.color);
  const out: string[] = [];
  items.forEach((item, i) => {
    // A blank line between this folder's boards and the actions; with none, between all boards and a new board and the rest.
    // Airy (when the screen has the rows): a blank line between every row, so the menu breathes.
    if (i > 0 && (o.airy || (items[i - 1].kind === "board" && item.kind !== "board") || (items[0].kind === "boards" && items[i - 1].kind === "new"))) out.push("");
    const on = i === o.selected;
    const mark = on ? paint("accent", "▸") : " ";
    // The keys are the one warm colour on the page.
    const key = paint("brandAgent", item.key);
    const room = Math.max(1, o.w - 2 - 2 - visibleWidth(item.key));
    let label: string;
    if (item.kind === "board") {
      const name = clean(item.name) || item.code;
      const here = o.current && o.current.toUpperCase() === item.code.toUpperCase() ? paint("dim", "  on screen") : "";
      const code = paint("dim", `  ${clean(item.code)}`);
      const nameRoom = Math.max(1, room - visibleWidth(code) - visibleWidth(here));
      label = `${fit(paint(on ? "bright" : "mid", name), nameRoom)}${code}${here}`;
    } else {
      label = paint(on ? "bright" : "mid", item.label);
    }
    label = fit(label, room);
    out.push(`${mark} ${label}${" ".repeat(Math.max(2, o.w - 2 - visibleWidth(label) - visibleWidth(item.key)))}${key}`);
  });
  return out;
}

/**
 * Home, exactly `height` lines. From the top: the art (the largest that leaves
 * room for the rest), a blank line, the line saying what Tandem is, the
 * questions line when any wait, a blank line, the menu, all of it centred;
 * then any notice, the bottom line and the keys bar. On a short screen the art
 * shrinks first (the large mark, then the mark beside the wordmark, then the
 * wordmark alone, the small wordmark, one line), then the line saying what
 * Tandem is goes; the menu always shows. A line not yet revealed is blank.
 */
export function renderHome(o: HomeOptions): string[] {
  const width = Math.floor(o.width);
  const height = Math.floor(o.height);
  if (width <= 0 || height <= 0) return [];
  const paint = painter(o.color);
  const items = homeItems(o.boards);
  const selected = Math.max(0, Math.min(items.length - 1, o.selected));
  const menuW = Math.min(width - 2, Math.max(46, ...items.map((it) => (it.kind === "board" ? visibleWidth(`${clean(it.name)}  ${it.code}  on screen`) : it.label.length) + 6)));
  const menuOf = (airy: boolean) =>
    menuLines(items, { w: menuW, selected, airy, ...(o.current ? { current: o.current } : {}), ...(o.color !== undefined ? { color: o.color } : {}) }).map(
      (text): ArtLine => ({ text, block: menuW })
    );
  let menu = menuOf(false);
  const text = (t: string): ArtLine => ({ text: t, block: visibleWidth(t) });
  const notice = (o.notice ?? []).map((l) => centred({ text: l, block: visibleWidth(l) }, width));
  const hint = keyCaps(HOME_HINT, width, o.color);
  const bottom = o.bottom === false ? [] : [...notice, infoLine(o.info, width, o.color), centred({ text: hint, block: visibleWidth(hint) }, width)];
  const room = Math.max(0, height - bottom.length);
  const asks = o.questions
    ? [text(paint("accent", o.questions === 1 ? "1 question waits" : `${o.questions} questions wait`) + paint("dim", "  ·  w shows them"))]
    : [];
  if (o.suggested) asks.push(text(paint("dim", `${o.suggested === 1 ? "1 suggested rule" : `${o.suggested} suggested rules`} for this repo  ·  r`)));
  // No board used from here: one dim line over the menu says so.
  const noBoard = o.boards.length ? [] : [text(paint("dim", fit(noBoardLine(clean(o.info.boardFolder ?? o.info.folder) || "this folder"), width - 2)))];
  const tagline = width >= 30 ? wrapWords(HOME_TAGLINE, width - 2).slice(0, 2).map((l) => text(paint("dim", l))) : [];
  // What goes under the art, and the art that leaves room for it with a row above and below.
  const under = (withTagline: boolean): ArtLine[] => [text(""), ...(withTagline ? tagline : []), ...asks, text(""), ...noBoard, ...(noBoard.length ? [text("")] : []), ...menu];
  let rest = under(true);
  let tier = artTier(width - 2, room - rest.length - 2);
  // A blank line between the menu's rows when that costs the art nothing: the same tier still fits.
  {
    const compact = menu;
    menu = menuOf(true);
    const airy = under(true);
    if (artTier(width - 2, room - airy.length - 2) === tier && tier !== "line") rest = airy;
    else menu = compact;
  }
  if (tier === "line" && tagline.length) {
    const tighter = under(false);
    const t = artTier(width - 2, room - tighter.length - 2);
    if (t !== "line") {
      rest = tighter;
      tier = t;
    }
  }
  let block: ArtLine[] = [...titleArt(tier, { version: o.info.version, ...(o.color !== undefined ? { color: o.color } : {}) }), ...rest];
  // Still too tall (a very short screen): the one-line title over the menu, without blank lines; then lines from the top go, the menu kept.
  if (block.length > room) block = [...titleArt("line", { version: o.info.version, ...(o.color !== undefined ? { color: o.color } : {}) }), ...asks, ...noBoard, ...menu.filter((l) => l.text)];
  if (block.length > room) block = block.slice(-room);
  const shown = splashRevealed(block.length, o.revealMs);
  const top = Math.max(0, Math.floor((room - block.length) / 2));
  const lines: string[] = Array.from({ length: room }, () => "");
  block.slice(0, shown).forEach((l, i) => {
    if (top + i < room) lines[top + i] = centred(l, width);
  });
  return [...lines, ...bottom].slice(0, height);
}

/** How many steps the live screen redraws home's reveal in (splash.ts revealStepMs): about one a line of its tallest art. */
export const HOME_REVEAL_STEPS = 24;
