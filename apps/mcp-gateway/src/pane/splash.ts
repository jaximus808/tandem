/**
 * The splash the live pane shows while its first read is on its way: the
 * Tandem mark and wordmark, the version, and one dim line saying what it is
 * reading. Revealed line by line over at most SPLASH_REVEAL_MS, and gone the
 * moment the first read is in or a key is pressed, so it never holds the
 * board back. Never for `--once`, `--line` or a stream that is not a terminal.
 *
 * Pure functions: index.ts owns the timer and the screen.
 */
import { fit, painter, visibleWidth, type Color, type Tone } from "./theme.js";

/** The whole reveal takes at most this long. */
export const SPLASH_REVEAL_MS = 600;

/** The large splash needs this many columns and rows; below it, the one-line wordmark. */
export const SPLASH_LARGE = { width: 80, height: 24 } as const;

// The mark of apps/web/src/components/TandemLogo.tsx: an orbit in two arcs, a
// bar between the two beads, the agent's bead solid (top right) and the
// human's hollow (bottom left). Rasterized from the SVG's geometry into
// quadrant blocks, 2 by 2 pixels a cell, so a cell's 1:2 shape draws it round.
const MARK = [
  "                ▗▄▄▄▄     ",
  "      ▗▄▟█████████████▖   ",
  "    ▗▟██▀▀▘    ▜██████▌   ",
  "   ▟█▛▘         ███████▄  ",
  "  ██▛          ▟█▘   ▝▜█▙ ",
  " ▐█▛         ▗█▛      ▝██▖",
  " ██▌        ▗█▛        ██▌",
  " ▜█▌       ▄█▘         ██▌",
  " ▝██▖     ▟█▘         ▗██ ",
  "  ▜██▄█████▘         ▄██▘ ",
  "   ▐█▛▀  ▀██▖     ▗▄██▛   ",
  "   ▜█▌    ▟█▙▄▄▄▟███▀▘    ",
  "   ▝██▙▄▄▟█▛▀▀▀▀▀▀        ",
  "     ▝▀▀▀▀▘               ",
];
/** Which part each cell of MARK draws: `a` the agent's bead (its own colour), anything else the mark. */
const MARK_PARTS = [
  "................aaaaa.....",
  "......mmmmmmmmmmaaaaaaa...",
  "....mmmmmmm....aaaaaaaa...",
  "...mmmm.........aaaaammm..",
  "..mmm..........mmm...mmmm.",
  ".mmm.........mmm......mmmm",
  ".mmm........mmm........mmm",
  ".mmm.......mmm.........mmm",
  ".mmmm.....mmm.........mmm.",
  "..mmmhhhhhmm.........mmmm.",
  "...hhhh..hhhh.....mmmmm...",
  "...hhh....hhhmmmmmmmmm....",
  "...hhhhhhhhhmmmmmm........",
  ".....hhhhhh...............",
];

/** TANDEM in a 5 by 5 pixel face, half blocks, two pixels a row. */
const WORDMARK = [
  "▀▀█▀▀  ▄▀▀▀▄  █▄  █  █▀▀▀▄  █▀▀▀▀  █▄ ▄█",
  "  █    █▀▀▀█  █ ▀▄█  █   █  █▀▀▀   █ ▀ █",
  "  ▀    ▀   ▀  ▀   ▀  ▀▀▀▀   ▀▀▀▀▀  ▀   ▀",
];

/** The one-line mark: the hollow bead, the bar, the solid bead. */
const SMALL_MARK = "○╱●";

export type SplashOptions = {
  /** The screen. The splash is exactly `height` lines, none wider than `width`. */
  width: number;
  height: number;
  color?: Color;
  /** The gateway's version, `3.2.0`. */
  version: string;
  /** What it is reading, one plain line: `reading SHOPCODE at 127.0.0.1:7891`. */
  connecting: string;
  /** Since the splash started (ms): how much of it is revealed. Absent: all of it. */
  elapsedMs?: number;
};

/** The large splash on a screen of 80 by 24 or more, else the one-line wordmark. */
export function splashSize(width: number, height: number): "large" | "small" {
  return width >= SPLASH_LARGE.width && height >= SPLASH_LARGE.height ? "large" : "small";
}

/** A row of MARK in its colours: the agent's bead in its lane colour, the rest of the mark mid grey. */
function markRow(i: number, paint: (tone: Tone, text: string) => string): string {
  const row = [...MARK[i]];
  const parts = [...MARK_PARTS[i]];
  let out = "";
  let run = "";
  let tone: Tone | undefined;
  const flush = () => {
    if (run) out += tone ? paint(tone, run) : run;
    run = "";
  };
  row.forEach((ch, j) => {
    const t: Tone | undefined = ch === " " ? undefined : parts[j] === "a" ? "clay" : "mid";
    if (t !== tone) {
      flush();
      tone = t;
    }
    run += ch;
  });
  flush();
  return out;
}

/**
 * The splash's lines before centring, top to bottom, each with the width of
 * the block it is centred as: the mark and the wordmark each as one block, a
 * line of text on its own.
 */
function splashBody(o: SplashOptions): { text: string; block: number }[] {
  const paint = painter(o.color);
  const text = (t: string) => ({ text: t, block: visibleWidth(t) });
  if (splashSize(o.width, o.height) === "large") {
    const markWidth = Math.max(...MARK.map((l) => [...l].length));
    const wordWidth = Math.max(...WORDMARK.map((l) => [...l].length));
    return [
      ...MARK.map((_, i) => ({ text: markRow(i, paint), block: markWidth })),
      text(""),
      ...WORDMARK.map((l) => ({ text: paint("bright", l), block: wordWidth })),
      text(""),
      text(paint("dim", `tandem-mcp ${o.version}`)),
      text(paint("dim", o.connecting)),
    ];
  }
  return [text(`${paint("clay", SMALL_MARK)}  ${paint("bright", "Tandem")}  ${paint("dim", o.version)}`), text(paint("dim", o.connecting))];
}

/** How many of `lines` show `elapsedMs` into the reveal: one at once, all of them by SPLASH_REVEAL_MS. */
export function splashRevealed(lines: number, elapsedMs: number | undefined): number {
  if (elapsedMs === undefined || elapsedMs >= SPLASH_REVEAL_MS) return lines;
  return Math.min(lines, 1 + Math.floor((Math.max(0, elapsedMs) * lines) / SPLASH_REVEAL_MS));
}

/**
 * The splash, exactly `height` lines, centred on the screen. A line not yet
 * revealed is blank, so nothing moves as the rest come in. Every line is
 * within `width`; a screen too narrow for a line cuts it.
 */
export function renderSplash(o: SplashOptions): string[] {
  const width = Math.floor(o.width);
  const height = Math.floor(o.height);
  if (width <= 0 || height <= 0) return [];
  const body = splashBody(o);
  const shown = splashRevealed(body.length, o.elapsedMs);
  const top = Math.max(0, Math.floor((height - body.length) / 2));
  const lines: string[] = Array.from({ length: height }, () => "");
  body.slice(0, shown).forEach((l, i) => {
    if (top + i >= height || !l.text) return;
    const at = Math.max(0, Math.floor((width - l.block) / 2));
    lines[top + i] = fit(`${" ".repeat(at)}${l.text}`, width);
  });
  return lines;
}

/** How many lines the splash at this size reveals: what the reveal's steps are counted over. */
export function splashLineCount(o: Pick<SplashOptions, "width" | "height">): number {
  return splashSize(o.width, o.height) === "large" ? MARK.length + 1 + WORDMARK.length + 1 + 2 : 2;
}

/**
 * How long the splash still holds the screen. 0: show the board now, because
 * the first read is in or a key skipped it. Otherwise the ms until the next
 * line of the reveal, or Infinity once it is all revealed: it then waits for
 * the read with no timer, since the read itself redraws the screen.
 */
export function splashHoldMs(o: { elapsedMs: number; firstRead: boolean; skipped?: boolean; lines: number }): number {
  if (o.firstRead || o.skipped) return 0;
  if (o.elapsedMs >= SPLASH_REVEAL_MS || o.lines <= 1) return Infinity;
  const step = SPLASH_REVEAL_MS / o.lines;
  const next = (Math.floor(Math.max(0, o.elapsedMs) / step) + 1) * step;
  return Math.max(1, Math.ceil(Math.min(next, SPLASH_REVEAL_MS) - o.elapsedMs));
}

/**
 * Whether the live pane shows the splash: only on a terminal, never for
 * `--once` or `--line`, and not with `--no-splash` or TANDEM_PANE_SPLASH=0.
 * NO_COLOR keeps it, without colour.
 */
export function splashWanted(o: { env: Record<string, string | undefined>; terminal: boolean; once?: boolean; line?: boolean; noSplash?: boolean }): boolean {
  return o.terminal && !o.once && !o.line && !o.noSplash && o.env.TANDEM_PANE_SPLASH !== "0";
}

/** The one plain line under the splash: what the pane is about to read, on which server. */
export function splashConnecting(apiUrl: string, start: { kind: "board"; code: string } | { kind: "list" | "none" } | undefined, code?: string): string {
  const host = apiUrl.replace(/[\x00-\x1f\x7f-\x9f]/g, "").replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
  const board = (start?.kind === "board" ? start.code : code)?.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  if (board) return `reading ${board} at ${host}`;
  if (start?.kind === "list") return `listing the boards at ${host}`;
  return "reading your decision questions";
}
