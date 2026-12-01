/**
 * The Tandem art and the splash the live pane shows while its first read is
 * on its way: the mark and the wordmark, the version, and one dim line saying
 * what it is reading. Revealed line by line over at most SPLASH_REVEAL_MS, and
 * gone the moment the first read is in or a key is pressed, so it never holds
 * the board back. Never for `--once`, `--line` or a stream that is not a
 * terminal. The home screen (home.ts) draws the same art.
 *
 * Pure functions: index.ts owns the timer and the screen.
 */
import { fit, painter, toneCode, TONES, visibleWidth, type Color, type ColorDepth, type Tone } from "./theme.js";

/** The whole reveal takes at most this long. 0: the art is drawn whole on the first frame, with no reveal. */
export const SPLASH_REVEAL_MS = 0;

/** The large splash needs this many columns and rows; below it, the one-line wordmark. */
export const SPLASH_LARGE = { width: 80, height: 24 } as const;

// The mark of apps/web/src/components/TandemLogo.tsx: an orbit in two arcs that
// stop short of the beads, a bar between the two beads, the agent's bead solid
// (top right) and the human's hollow (bottom left). Rasterized from the SVG's
// geometry into quadrant blocks (2 by 2 pixels a cell, each pixel half as wide
// as it is tall, for a cell a little over twice as tall as wide), 8 by 8
// samples a pixel, a pixel on from half covered. Heavier than the SVG so it
// holds up over the wordmark: the orbit 9.5 units wide (the SVG's is 8), the
// bar 7 (4.5); the beads sized and placed to whole pixel rows so the disc and
// the ring come out even. No cell mixes two parts. These are the characters printed
// with no colour; in colour the three grids under them say what each cell shows.
const MARK = [
  "            ▄▄▄▄▄▄▖  ▄▄▄▄       ",
  "       ▄▄█████████▌▄██████▙     ",
  "    ▗▄█████▛▀▀▀▀▀▀ ████████▌    ",
  "   ▄████▀▘         ▀██████▛ ▄   ",
  "  ▟███▛           ▗▄▖▀▀▀▀ ▐██▙  ",
  " ▟███▘           ▄██▌     ▝███▙ ",
  "▐███▛           ▟██▛       ▜███▌",
  "▟███▘         ▗███▘        ▝███▙",
  "▜███▖        ▗███▘         ▗███▛",
  "▐███▙       ▟██▛           ▟███▌",
  " ▜███▖     ▐██▀           ▗███▛ ",
  "  ▜▛▀▄▟████▙▖            ▟███▛  ",
  "    ▟█▀   ▝▜█▙        ▗▄████▀   ",
  "   ▐██      ██ ▄▄▄▄▄▟█████▀▘    ",
  "    ▜█▄   ▗▟█▛▐████████▀▀       ",
  "     ▀▜████▛▘ ▝▀▀▀▀▀            ",
];
/**
 * The mark's shading, lit from the upper left, one letter a cell (ART_TONES).
 * The body is the logo's own teal and stays flat: the orbit takes a highlight
 * only along its OUTER edge where that faces the light (the upper left arc) and
 * a shadow only along its outer edge where that faces away (the lower right
 * arc), and the bar takes neither. A stroke never carries both, so it reads as
 * the flat logo with a lit rim, not as a tube. The agent's bead is a ball (a
 * highlight up and left, a darker crescent down and right), the human's ring
 * white with a grey shadow on its lower right and on the inner wall under its
 * lit side.
 *
 * A cell has one foreground and one background. A cell the art only partly
 * covers keeps the terminal's background, so it takes ONE tone: MARK_FG. A cell
 * the art covers whole (`█` in MARK) can show two: MARK_INK is the character
 * drawn in the MARK_FG tone, over the MARK_BG tone. `.` is no tone. Emitted by
 * the rasteriser from the geometry and the light's direction, not painted by hand.
 */
const MARK_INK = [
  "            ▄▄▄▄▄▄▖  ▄▄▄▄       ",
  "       ▄▄▛▀▀▘█████▌▄▗▄▄███▙     ",
  "    ▗▄▛▘███▛▀▀▀▀▀▀ ██▀▀███▟▌    ",
  "   ▄▛███▀▘         ▀▖███▄▟▛ ▄   ",
  "  ▟▘██▛           ▗▄▖▀▀▀▀ ▐██▙  ",
  " ▟▘██▘           ▄██▌     ▝███▙ ",
  "▐▘██▛           ▟██▛       ▜███▌",
  "▟███▘         ▗███▘        ▝███▙",
  "▜███▖        ▗███▘         ▗███▛",
  "▐███▙       ▟██▛           ▟██▗▌",
  " ▜███▖     ▐██▀           ▗██▗▛ ",
  "  ▜▛▀▄▟▀▀▜█▙▖            ▟██▗▛  ",
  "    ▟▌▀   ▝▜█▙        ▗▄███▟▀   ",
  "   ▐█▌      █▌ ▄▄▄▄▄▟███▗▟▀▘    ",
  "    ▜█▄   ▗▟▀▛▐████▗▄▄▟▀▀       ",
  "     ▀▜▀▀▀▀▛▘ ▝▀▀▀▀▀            ",
];
const MARK_FG = [
  "............TTTTTTT..oooo.......",
  ".......TTTTTTttttttoOOOoooc.....",
  "....TTTTtttttttttt.ooOOooocc....",
  "...TTttttt.........ocoooccc.t...",
  "..TTttt...........tttcccc.tttt..",
  ".TTttt...........tttt.....ttttd.",
  "TTttt...........tttt.......ttttd",
  "Ttttt.........ttttt........ttttd",
  "Ttttt........ttttt.........ttttd",
  "Ttttt.......tttt...........tttdd",
  ".Ttttt.....tttt...........tttdd.",
  "..tttwwwwwwww............tttdd..",
  "....wwg...wwwg........tttttdd...",
  "...www......ww.tttttttttdddd....",
  "....www...wwwgtttttdddddd.......",
  ".....wwwwwwgg.dddddd............",
];
const MARK_BG = [
  "................................",
  ".........tttt.......ooo.........",
  "......tt.............oo...o.....",
  "....t...............o...oo......",
  "...t............................",
  "..t.............................",
  ".t..............................",
  "................................",
  "................................",
  "..............................t.",
  ".............................t..",
  ".......ggg..................t...",
  ".....g.....................t....",
  ".....g.......g..........tt......",
  "............g......tttt.........",
  ".......gggg.....................",
];

// The same mark six rows tall, to stand beside the wordmark. Too few pixels for
// the SVG's proportions, so it is built on the pixel grid: each bead four cells
// by two rows on cell edges (a disc; a ring one pixel thick with an open
// centre), the orbit two cells thick through their centres, the bar between.
const MINI_MARK = [
  "  ▄▄███▌▟██▙ ",
  "▗██▀▘   ▜██▛ ",
  "██▘   ▄█▀ ▝██",
  "██▖ ▄█▀   ▗██",
  " ▟▀▀▙   ▗▄██▘",
  " ▜▄▄▛▐███▀▀  ",
];
/** The small mark's shading, as MARK_INK, MARK_FG and MARK_BG: the same light and the same highlight on the orbit's upper left; no shadow on the orbit, and the bar and the ring's upper half left flat (too thin for an edge). */
const MINI_MARK_INK = [
  "  ▄▄▛▀▀▌▟▄█▙ ",
  "▗▛▘▀▘   ▜▄▄▛ ",
  "▛█▘   ▄█▀ ▝██",
  "▌█▖ ▄█▀   ▗██",
  " ▟▀▀▙   ▗▄██▘",
  " ▜▄▄▛▐███▀▀  ",
];
const MINI_MARK_FG = [
  "..TTTTTtoOoo.",
  "TTTtt...occc.",
  "Ttt...ttt.ttt",
  "Ttt.ttt...ttt",
  ".wwww...ttttt",
  ".wwggtttttt..",
];
const MINI_MARK_BG = [
  "....ttt..o...",
  ".tt......oo..",
  "t............",
  "t............",
  ".............",
  ".............",
];

/**
 * TANDEM, six rows: heavy full blocks with a one-cell shadow drawn in box
 * lines below and to the right of each stroke, the face LazyVim's logo uses.
 * One column between letters, so T, A, N, D, E and M stay apart at a glance.
 */
const LETTERS: Record<string, string[]> = {
  T: ["████████╗", "╚══██╔══╝", "   ██║   ", "   ██║   ", "   ██║   ", "   ╚═╝   "],
  A: [" █████╗ ", "██╔══██╗", "███████║", "██╔══██║", "██║  ██║", "╚═╝  ╚═╝"],
  N: ["███╗   ██╗", "████╗  ██║", "██╔██╗ ██║", "██║╚██╗██║", "██║ ╚████║", "╚═╝  ╚═══╝"],
  D: ["██████╗ ", "██╔══██╗", "██║  ██║", "██║  ██║", "██████╔╝", "╚═════╝ "],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
  M: ["███╗   ███╗", "████╗ ████║", "██╔████╔██║", "██║╚██╔╝██║", "██║ ╚═╝ ██║", "╚═╝     ╚═╝"],
};
const WORDMARK_LARGE = Array.from({ length: 6 }, (_, row) => [..."TANDEM"].map((c) => LETTERS[c][row]).join(" "));

/** TANDEM in a 5 by 5 pixel face, half blocks, two pixels a row: the wordmark where the large one does not fit. */
const WORDMARK = [
  "▀▀█▀▀  ▄▀▀▀▄  █▄  █  █▀▀▀▄  █▀▀▀▀  █▄ ▄█",
  "  █    █▀▀▀█  █ ▀▄█  █   █  █▀▀▀   █ ▀ █",
  "  ▀    ▀   ▀  ▀   ▀  ▀▀▀▀   ▀▀▀▀▀  ▀   ▀",
];

/** The one-line mark: the hollow bead, the bar, the solid bead. */
export const SMALL_MARK = "○╱●";

/** One line of art, before centring: the text (styled) and the width of the block it is centred as. */
export type ArtLine = { text: string; block: number };

/**
 * How large the art is drawn, from the largest down:
 * `hero` the large mark over the six-row wordmark (23 rows, 59 columns);
 * `lockup` the six-row mark beside the six-row wordmark (6 rows, 75 columns);
 * `wordmark` the six-row wordmark alone (6 rows, 59 columns);
 * `small` the three-row wordmark (3 rows, 40 columns);
 * `line` one line, `○╱●  Tandem  3.2.0`.
 */
export type ArtTier = "hero" | "lockup" | "wordmark" | "small" | "line";

const LARGE_WIDTH = Math.max(...WORDMARK_LARGE.map((l) => [...l].length));
const MARK_WIDTH = Math.max(...MARK.map((l) => [...l].length));
const MINI_WIDTH = Math.max(...MINI_MARK.map((l) => [...l].length));
const SMALL_WIDTH = Math.max(...WORDMARK.map((l) => [...l].length));
/** Columns between the mark and the wordmark in the lockup. */
const LOCKUP_GAP = 3;

/** Each tier's size: its rows and its widest line. */
export const ART_SIZE: Record<ArtTier, { rows: number; width: number }> = {
  hero: { rows: MARK.length + 1 + WORDMARK_LARGE.length, width: Math.max(MARK_WIDTH, LARGE_WIDTH) },
  lockup: { rows: WORDMARK_LARGE.length, width: MINI_WIDTH + LOCKUP_GAP + LARGE_WIDTH },
  wordmark: { rows: WORDMARK_LARGE.length, width: LARGE_WIDTH },
  small: { rows: WORDMARK.length, width: SMALL_WIDTH },
  line: { rows: 1, width: 0 },
};

const TIERS: ArtTier[] = ["hero", "lockup", "wordmark", "small", "line"];

/** The largest art that fits `width` columns and `rows` rows; `line` when nothing larger does. */
export function artTier(width: number, rows: number): ArtTier {
  return TIERS.find((t) => t === "line" || (ART_SIZE[t].width <= width && ART_SIZE[t].rows <= rows)) ?? "line";
}

/** The tone each letter of a shading grid stands for: three steps of the teal (the logo's own as the body), three of the agent's orange, the ring's white and its grey. */
const ART_TONES: Record<string, Tone> = {
  T: "logoLight",
  t: "logo",
  d: "logoDeep",
  O: "brandAgentLight",
  o: "brandAgent",
  c: "brandAgentDeep",
  w: "bright",
  g: "brandHumanShade",
};

/**
 * What the art is painted with: FLAT. Every step of a hue is that hue's one
 * colour, so a letter and its outline are a single teal, the way a LazyVim
 * title is one colour, and the beads are one orange and one white. No
 * highlight, no shadow, no background colour. The shading grids above stay as
 * data (SHADED_ART) but are not drawn.
 */
const FLAT_TONES: Record<string, Tone> = {
  T: "brand",
  t: "brand",
  d: "brand",
  O: "brandAgent",
  o: "brandAgent",
  c: "brandAgent",
  w: "bright",
  g: "bright",
};

/** One piece of art: the characters with no colour, and its shading (the character, the foreground tone and the background tone of each cell). */
export type Art = { plain: string[]; ink: string[]; fg: string[]; bg: string[] };

const MARK_ART: Art = { plain: MARK, ink: MARK_INK, fg: MARK_FG, bg: MARK_BG };
const MINI_ART: Art = { plain: MINI_MARK, ink: MINI_MARK_INK, fg: MINI_MARK_FG, bg: MINI_MARK_BG };

/**
 * The large wordmark's shading: the face in the logo's own teal, the box-line
 * shadow a step under it, and a thin lighter cap (an eighth of a cell) along
 * the top of every stroke, so a letter is lit from above and still one flat
 * colour. The cap is what sets the dark face apart from a dark background.
 */
const WORD_ART: Art = (() => {
  const rows = WORDMARK_LARGE.map((l) => [...l]);
  const map = (f: (ch: string, top: boolean) => string) => rows.map((row, i) => row.map((ch, j) => f(ch, ch === "█" && rows[i - 1]?.[j] !== "█")).join(""));
  return {
    plain: WORDMARK_LARGE,
    ink: map((ch, top) => (top ? "▔" : ch)),
    fg: map((ch, top) => (ch === " " ? "." : top ? "T" : ch === "█" ? "t" : "d")),
    bg: map((_ch, top) => (top ? "t" : ".")),
  };
})();

/** Every shaded piece of art, by name: what the tests hold the grids to. */
export const SHADED_ART: Record<string, Art> = { mark: MARK_ART, mini: MINI_ART, word: WORD_ART };

/** The SGR parameters that set a tone as the background at a depth; "" when the tone has no 16-colour background. */
function backgroundCode(tone: Tone, depth: ColorDepth): string {
  const t = TONES[tone];
  if (depth === "truecolor") return `48;2;${t.rgb.join(";")}`;
  if (depth === "256") return `48;5;${t.c256}`;
  const m = /(?:^|;)([39]\d)$/.exec(t.c16);
  return m ? String(Number(m[1]) + 10) : "";
}

/**
 * Row `i` of a piece of art. With no colour, its plain characters and nothing
 * else. In colour, each run of cells with the same foreground and background
 * is one escape sequence and ends in a reset, so a background never runs past
 * its own cells; an empty cell is a space with no colour at all.
 */
function artRow(art: Art, i: number, color: Color | undefined): string {
  const depth: ColorDepth | undefined = color === true ? "16" : color ? color : undefined;
  if (!depth) return art.plain[i];
  // Flat: the plain characters, each in its hue's one colour. A cell the shading split in two is one hue, so its foreground letter names it.
  const ink = [...art.plain[i]];
  let out = "";
  let run = "";
  let style = "";
  const flush = () => {
    if (run) out += style ? `\x1b[${style}m${run}\x1b[0m` : run;
    run = "";
  };
  ink.forEach((ch, j) => {
    const fg = FLAT_TONES[art.fg[i][j]];
    const st = fg ? toneCode(fg, depth) : "";
    if (st !== style) {
      flush();
      style = st;
    }
    run += ch;
  });
  flush();
  return out;
}

/**
 * The art at a tier, top to bottom, each line with the width of the block it
 * is centred as: a mark or a wordmark as one block, so it stays in one piece.
 * `version` goes on the one-line form.
 */
export function titleArt(tier: ArtTier, o: { color?: Color; version: string }): ArtLine[] {
  const paint = painter(o.color);
  const words = (i: number) => artRow(WORD_ART, i, o.color);
  switch (tier) {
    case "hero":
      return [
        ...MARK.map((_, i) => ({ text: artRow(MARK_ART, i, o.color), block: MARK_WIDTH })),
        { text: "", block: 0 },
        ...WORDMARK_LARGE.map((_, i) => ({ text: words(i), block: LARGE_WIDTH })),
      ];
    case "lockup":
      return WORDMARK_LARGE.map((_, i) => ({
        text: `${artRow(MINI_ART, i, o.color)}${" ".repeat(LOCKUP_GAP)}${words(i)}`,
        block: ART_SIZE.lockup.width,
      }));
    case "wordmark":
      return WORDMARK_LARGE.map((_, i) => ({ text: words(i), block: LARGE_WIDTH }));
    case "small":
      return WORDMARK.map((l) => ({ text: paint("brand", l), block: SMALL_WIDTH }));
    case "line": {
      const text = `${paint("bright", "○")}${paint("brand", "╱")}${paint("brandAgent", "●")}  ${paint("bright", "Tandem")}  ${paint("dim", o.version)}`;
      return [{ text, block: visibleWidth(text) }];
    }
  }
}

/** `line` centred in `width` columns as its block is, cut to fit. Blank stays blank. */
export function centred(l: ArtLine, width: number): string {
  if (!l.text) return "";
  const at = Math.max(0, Math.floor((width - l.block) / 2));
  return fit(`${" ".repeat(at)}${l.text}`, width);
}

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

/** The splash's art: the largest that leaves room for a blank line, the two lines of text and a row above and below. */
function splashTier(width: number, height: number): ArtTier {
  if (width < SPLASH_LARGE.width || height < SPLASH_LARGE.height) return "line";
  const tier = artTier(width, height - 5);
  return tier === "small" || tier === "line" ? "small" : tier;
}

/** The large splash on a screen of 80 by 24 or more, else the one-line wordmark. */
export function splashSize(width: number, height: number): "large" | "small" {
  return splashTier(width, height) === "line" ? "small" : "large";
}

/**
 * The splash's lines before centring, top to bottom, each with the width of
 * the block it is centred as: the mark and the wordmark each as one block, a
 * line of text on its own.
 */
function splashBody(o: SplashOptions): ArtLine[] {
  const paint = painter(o.color);
  const text = (t: string): ArtLine => ({ text: t, block: visibleWidth(t) });
  const tier = splashTier(o.width, o.height);
  if (tier !== "line") {
    return [...titleArt(tier, o), text(""), text(paint("dim", `tandem-mcp ${o.version}`)), text(paint("dim", o.connecting))];
  }
  return [...titleArt("line", o), text(paint("dim", o.connecting))];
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
    if (top + i >= height) return;
    lines[top + i] = centred(l, width);
  });
  return lines;
}

/** How many lines the splash at this size reveals: what the reveal's steps are counted over. */
export function splashLineCount(o: Pick<SplashOptions, "width" | "height">): number {
  return splashBody({ ...o, version: "", connecting: "" }).length;
}

/**
 * How long the splash still holds the screen. 0: show the board now, because
 * the first read is in or a key skipped it. Otherwise the ms until the next
 * line of the reveal, or Infinity once it is all revealed: it then waits for
 * the read with no timer, since the read itself redraws the screen.
 */
export function splashHoldMs(o: { elapsedMs: number; firstRead: boolean; skipped?: boolean; lines: number }): number {
  if (o.firstRead || o.skipped) return 0;
  return revealStepMs(o.elapsedMs, o.lines);
}

/** The ms until the next line of a reveal of `lines` lines `elapsedMs` in; Infinity once it is all shown. */
export function revealStepMs(elapsedMs: number, lines: number): number {
  if (elapsedMs >= SPLASH_REVEAL_MS || lines <= 1) return Infinity;
  const step = SPLASH_REVEAL_MS / lines;
  const next = (Math.floor(Math.max(0, elapsedMs) / step) + 1) * step;
  return Math.max(1, Math.ceil(Math.min(next, SPLASH_REVEAL_MS) - elapsedMs));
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
  const host = apiHost(apiUrl);
  const board = (start?.kind === "board" ? start.code : code)?.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  if (board) return `reading ${board} at ${host}`;
  if (start?.kind === "list") return `listing the boards at ${host}`;
  return "reading your decision questions";
}

/** The server as the pane names it: the URL without its scheme or a trailing slash, `127.0.0.1:7891`. */
export function apiHost(apiUrl: string): string {
  return apiUrl.replace(/[\x00-\x1f\x7f-\x9f]/g, "").replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
}
