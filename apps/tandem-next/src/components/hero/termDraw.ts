/* A terminal screen on a canvas: a grid of cells, each one character in one
   style. Letters come from the page's mono font, one per cell. Everything a
   terminal draws as geometry (box lines, block elements, shades, the dots and
   arrows the pane uses, braille) is drawn here as geometry too, on whole
   device pixels, so frames join without seams and look the same whatever
   fonts the visitor has. That is what terminal emulators do themselves. */

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
}

/** What scripts/hero-frames.mts writes: every distinct line once, and each frame as the lines it shows. */
export interface FrameSet {
  cols: number;
  rows: number;
  /** The loop's length (ms). */
  end: number;
  /** Where each step of the story starts (ms). */
  phases: number[];
  /** The moment to show when nothing moves (ms). */
  still: number;
  styles: Style[];
  /** A line is runs of [style index, text, style index, text, …]. */
  lines: (number | string)[][];
  frames: { t: number; l: number[] }[];
}

/** Sizes in device pixels. Cells are whole pixels, so neighbours share an edge exactly. */
export interface Metrics {
  cw: number;
  ch: number;
  /** A light line's thickness. */
  line: number;
  fontPx: number;
  family: string;
  /** From a row's top to the text baseline. */
  baseline: number;
}

/** Text the pane leaves in the terminal's own colour. */
const DEFAULT_FG = "#d6d6dc";
const DIM_ALPHA = 0.55;
export const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** JetBrains Mono's advance is 0.6 em, so this font size makes one letter one cell. */
const ADVANCE = 0.6;
/** A cell is this many times taller than wide. */
const ASPECT = 2.1;

export function metricsFor(ctx: CanvasRenderingContext2D, widthPx: number, cols: number, dpr: number, family: string): Metrics {
  const cw = Math.max(4, Math.floor((widthPx * dpr) / cols));
  const ch = Math.round(cw * ASPECT);
  const fontPx = cw / ADVANCE;
  ctx.font = `400 ${fontPx}px ${family}`;
  const m = ctx.measureText("Hg");
  const asc = m.fontBoundingBoxAscent || fontPx * 0.8;
  const desc = m.fontBoundingBoxDescent || fontPx * 0.2;
  return { cw, ch, line: Math.max(1, Math.round(cw / 9)), fontPx, family, baseline: Math.round((ch - (asc + desc)) / 2 + asc) };
}

/** [up, right, down, left]: 0 none, 1 light, 2 double. */
type Arms = readonly [number, number, number, number];
const BOX: Record<string, Arms> = {
  "─": [0, 1, 0, 1],
  "│": [1, 0, 1, 0],
  "┌": [0, 1, 1, 0],
  "┐": [0, 0, 1, 1],
  "└": [1, 1, 0, 0],
  "┘": [1, 0, 0, 1],
  "├": [1, 1, 1, 0],
  "┤": [1, 0, 1, 1],
  "┬": [0, 1, 1, 1],
  "┴": [1, 1, 0, 1],
  "┼": [1, 1, 1, 1],
  "═": [0, 2, 0, 2],
  "║": [2, 0, 2, 0],
  "╔": [0, 2, 2, 0],
  "╗": [0, 0, 2, 2],
  "╚": [2, 2, 0, 0],
  "╝": [2, 0, 0, 2],
};
/** Rounded corners: which way the vertical and the horizontal arm go (+1 down / right). */
const ROUND: Record<string, readonly [number, number]> = { "╭": [1, 1], "╮": [1, -1], "╯": [-1, -1], "╰": [-1, 1] };
const SHADE: Record<string, number> = { "░": 0.28, "▒": 0.5, "▓": 0.74 };

function box(ctx: CanvasRenderingContext2D, arms: Arms, x: number, y: number, m: Metrics) {
  const { cw, ch, line: t } = m;
  const cx = x + Math.floor((cw - t) / 2);
  const cy = y + Math.floor((ch - t) / 2);
  const [up, right, down, left] = arms;
  if (up !== 2 && right !== 2 && down !== 2 && left !== 2) {
    if (up) ctx.fillRect(cx, y, t, cy - y + t);
    if (down) ctx.fillRect(cx, cy, t, y + ch - cy);
    if (left) ctx.fillRect(x, cy, cx - x + t, t);
    if (right) ctx.fillRect(cx, cy, x + cw - cx, t);
    return;
  }
  const g = Math.max(t, Math.round(cw * 0.17));
  if (!up && !down) {
    ctx.fillRect(x, cy - g, cw, t);
    ctx.fillRect(x, cy + g, cw, t);
    return;
  }
  if (!left && !right) {
    ctx.fillRect(cx - g, y, t, ch);
    ctx.fillRect(cx + g, y, t, ch);
    return;
  }
  // A double corner: an outer and an inner L.
  const sv = down ? 1 : -1;
  const sh = right ? 1 : -1;
  for (const k of [-1, 1]) {
    const xx = cx + k * sh * g;
    const yy = cy + k * sv * g;
    if (sv > 0) ctx.fillRect(xx, yy, t, y + ch - yy);
    else ctx.fillRect(xx, y, t, yy - y + t);
    if (sh > 0) ctx.fillRect(xx, yy, x + cw - xx, t);
    else ctx.fillRect(x, yy, xx - x + t, t);
  }
}

function rounded(ctx: CanvasRenderingContext2D, [sv, sh]: readonly [number, number], x: number, y: number, m: Metrics) {
  const { cw, ch, line: t } = m;
  const px = x + Math.floor((cw - t) / 2) + t / 2;
  const py = y + Math.floor((ch - t) / 2) + t / 2;
  const ex = sh > 0 ? x + cw : x;
  ctx.lineWidth = t;
  ctx.lineCap = "butt";
  ctx.beginPath();
  ctx.moveTo(px, sv > 0 ? y + ch : y);
  ctx.arcTo(px, py, ex, py, Math.floor(cw / 2));
  ctx.lineTo(ex, py);
  ctx.stroke();
}

function poly(ctx: CanvasRenderingContext2D, pts: number[], stroke = false) {
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
  ctx.closePath();
  if (stroke) ctx.stroke();
  else ctx.fill();
}

/** Draws the characters a font would get wrong or not have. False: it is a letter, draw it as text. */
function shape(ctx: CanvasRenderingContext2D, c: string, x: number, y: number, m: Metrics): boolean {
  const { cw, ch, line: t } = m;
  const cx = x + cw / 2;
  const cy = y + ch / 2;
  const code = c.codePointAt(0)!;
  if (code >= 0x2500 && code <= 0x257f) {
    if (BOX[c]) return box(ctx, BOX[c], x, y, m), true;
    if (ROUND[c]) return rounded(ctx, ROUND[c], x, y, m), true;
    if (c === "╱") {
      ctx.lineWidth = Math.max(t, cw * 0.14);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(x + cw * 0.12, y + ch * 0.86);
      ctx.lineTo(x + cw * 0.88, y + ch * 0.14);
      ctx.stroke();
      return true;
    }
    return false;
  }
  if (code >= 0x2580 && code <= 0x259f) {
    const half = Math.round(ch / 2);
    if (c === "█") ctx.fillRect(x, y, cw, ch);
    else if (c === "▀") ctx.fillRect(x, y, cw, half);
    else if (code >= 0x2581 && code <= 0x2587) {
      const h = Math.max(1, Math.round((ch * (code - 0x2580)) / 8));
      ctx.fillRect(x, y + ch - h, cw, h);
    } else if (SHADE[c]) {
      const a = ctx.globalAlpha;
      ctx.globalAlpha = a * SHADE[c];
      ctx.fillRect(x, y, cw, ch);
      ctx.globalAlpha = a;
    } else return false;
    return true;
  }
  if (code >= 0x2800 && code <= 0x28ff) {
    // Braille: bits 0-2 and 6 are the left column top to bottom, 3-5 and 7 the right.
    const bits = code - 0x2800;
    const r = Math.max(0.8, cw * 0.11);
    const at = [0, 1, 2, 0, 1, 2, 3, 3];
    for (let i = 0; i < 8; i++) {
      if (!(bits & (1 << i))) continue;
      const right = i === 3 || i === 4 || i === 5 || i === 7;
      ctx.beginPath();
      ctx.arc(cx + (right ? 1 : -1) * cw * 0.2, cy + (at[i] - 1.5) * ch * 0.17, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return true;
  }
  ctx.lineWidth = Math.max(t, cw * 0.13);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  switch (c) {
    case "●":
      ctx.beginPath();
      ctx.arc(cx, cy, cw * 0.36, 0, Math.PI * 2);
      ctx.fill();
      return true;
    case "○":
      ctx.beginPath();
      ctx.arc(cx, cy, cw * 0.32, 0, Math.PI * 2);
      ctx.stroke();
      return true;
    case "■": {
      const s = Math.round(cw * 0.72);
      ctx.fillRect(Math.round(cx - s / 2), Math.round(cy - s / 2), s, s);
      return true;
    }
    case "◆":
      poly(ctx, [cx, cy - cw * 0.5, cx + cw * 0.44, cy, cx, cy + cw * 0.5, cx - cw * 0.44, cy]);
      return true;
    case "▶":
      poly(ctx, [x, cy - cw * 0.46, x + cw, cy, x, cy + cw * 0.46]);
      return true;
    case "◀":
      poly(ctx, [x + cw, cy - cw * 0.46, x, cy, x + cw, cy + cw * 0.46]);
      return true;
    case "▸":
      poly(ctx, [x + cw * 0.22, cy - cw * 0.38, x + cw * 0.84, cy, x + cw * 0.22, cy + cw * 0.38]);
      return true;
    case "❯":
      ctx.lineWidth = Math.max(t, cw * 0.17);
      ctx.beginPath();
      ctx.moveTo(x + cw * 0.26, cy - cw * 0.42);
      ctx.lineTo(x + cw * 0.76, cy);
      ctx.lineTo(x + cw * 0.26, cy + cw * 0.42);
      ctx.stroke();
      return true;
    case "▹":
      ctx.lineWidth = t;
      poly(ctx, [x + cw * 0.22, cy - cw * 0.36, x + cw * 0.8, cy, x + cw * 0.22, cy + cw * 0.36], true);
      return true;
    case "▾":
      poly(ctx, [x + cw * 0.14, cy - cw * 0.24, x + cw * 0.86, cy - cw * 0.24, cx, cy + cw * 0.38]);
      return true;
    case "→":
    case "←": {
      const d = c === "→" ? 1 : -1;
      const tip = cx + d * cw * 0.4;
      ctx.beginPath();
      ctx.moveTo(cx - d * cw * 0.4, cy);
      ctx.lineTo(tip, cy);
      ctx.moveTo(tip - d * cw * 0.34, cy - cw * 0.3);
      ctx.lineTo(tip, cy);
      ctx.lineTo(tip - d * cw * 0.34, cy + cw * 0.3);
      ctx.stroke();
      return true;
    }
    case "↑":
    case "↓": {
      const d = c === "↓" ? 1 : -1;
      const tip = cy + d * cw * 0.58;
      ctx.beginPath();
      ctx.moveTo(cx, cy - d * cw * 0.58);
      ctx.lineTo(cx, tip);
      ctx.moveTo(cx - cw * 0.32, tip - d * cw * 0.36);
      ctx.lineTo(cx, tip);
      ctx.lineTo(cx + cw * 0.32, tip - d * cw * 0.36);
      ctx.stroke();
      return true;
    }
  }
  return false;
}

/**
 * One row of the screen, cleared and drawn again. `spin` picks the spinner's
 * step: a frame holds every spinner at its first step and the page turns them.
 * Returns whether the row has a spinner in it.
 */
export function drawRow(ctx: CanvasRenderingContext2D, set: FrameSet, lineId: number, row: number, m: Metrics, spin: number): boolean {
  const { cw, ch } = m;
  const y = row * ch;
  ctx.clearRect(0, y, set.cols * cw, ch);
  const line = lineId >= 0 ? set.lines[lineId] : undefined;
  if (!line) return false;
  let col = 0;
  let spins = false;
  let font = "";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  for (let i = 0; i < line.length; i += 2) {
    const style = set.styles[line[i] as number] ?? {};
    const text = line[i + 1] as string;
    const fg = style.fg ?? DEFAULT_FG;
    const want = `${style.bold ? 700 : 400} ${m.fontPx}px ${m.family}`;
    for (const raw of text) {
      const x = col * cw;
      col++;
      if (style.bg) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = style.bg;
        ctx.fillRect(x, y, cw, ch);
      }
      if (raw === " ") continue;
      let c = raw;
      if (c === SPINNER[0]) {
        spins = true;
        c = SPINNER[spin % SPINNER.length];
      }
      ctx.globalAlpha = style.dim ? DIM_ALPHA : 1;
      ctx.fillStyle = fg;
      ctx.strokeStyle = fg;
      if (shape(ctx, c, x, y, m)) continue;
      if (font !== want) ctx.font = font = want;
      ctx.fillText(c, x + cw / 2, y + m.baseline);
    }
  }
  ctx.globalAlpha = 1;
  return spins;
}

/** The last frame at or before `t`. */
export function frameAt(set: FrameSet, t: number): number {
  let lo = 0;
  let hi = set.frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (set.frames[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
