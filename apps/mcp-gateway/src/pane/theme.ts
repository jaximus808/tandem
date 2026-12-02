/**
 * The pane's look: one palette by role, the colour depth it is drawn at, and
 * the drawing primitives every section is built from (a rounded box with its
 * title set into the top border, a rule line, a dot, a bar of key caps,
 * columns side by side).
 *
 * Pure functions of (content, width). Every line they return is exactly or at
 * most `width` visible columns, escape sequences not counted. Box-drawing
 * characters and the dot are one column each.
 *
 * The palette is the landing page hero's (apps/tandem-next, SchedulerHero):
 * a dark neutral ramp for frames and quiet text, one accent (amber) for what
 * waits on the owner and for the focus, and one fixed colour per ticket state.
 * It never paints a background over the screen: the terminal's own stays.
 */

// ── colour depth ────────────────────────────────────────────────────────────

/** How many colours the terminal takes. */
export type ColorDepth = "16" | "256" | "truecolor";

/** What a renderer is asked for: false for no escapes at all, true for the 16 basic colours, or a depth. */
export type Color = boolean | ColorDepth;

/**
 * The depth to draw at, from the environment: no colour (false) for NO_COLOR,
 * a stream that is not a terminal, or TERM=dumb; truecolor when COLORTERM says
 * `truecolor` or `24bit`; 256 when TERM names `256color`; else the 16 basic
 * colours.
 */
export function colorDepth(env: Record<string, string | undefined>, tty: boolean): ColorDepth | false {
  if (!tty || env.NO_COLOR || env.TERM === "dumb") return false;
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return "truecolor";
  if ((env.TERM ?? "").includes("256color")) return "256";
  return "16";
}

const depthOf = (color: Color | undefined): ColorDepth | undefined => (color === true ? "16" : color ? color : undefined);

// ── the palette ─────────────────────────────────────────────────────────────

type Rgb = readonly [number, number, number];
/** One tone at each depth: the 16-colour SGR parameters, a 256-colour index, a truecolor value, and bold. */
type ToneSpec = { c16: string; c256: number; rgb: Rgb; bold?: boolean; bg?: { c256: number; rgb: Rgb } };

// The hero's dark tokens: fg #e7e7ea, mid #a2a2aa, mute #6e6e77, edges, amber #d2a553,
// green #5fbf8a, teal #5cb8c4, rose #dd8aa6, blue #6d8df8, violet #a98bf5, clay #e0956f.
const BRIGHT: Rgb = [231, 231, 234];
const MID: Rgb = [162, 162, 170];
const DIM: Rgb = [110, 110, 119];
const FRAME: Rgb = [62, 62, 70];
const AMBER: Rgb = [210, 165, 83];
const GREEN: Rgb = [95, 191, 138];
const TEAL: Rgb = [92, 184, 196];
const ROSE: Rgb = [221, 138, 166];
const RED: Rgb = [226, 109, 100];
const BLUE: Rgb = [109, 141, 248];
const VIOLET: Rgb = [169, 139, 245];
const CLAY: Rgb = [224, 149, 111];
// The logo's teal is #0D6E66 (assets/svg/tandem-mark-teal.svg). That is drawn for a light
// page: a thin stroke in it sinks into a dark screen, so the small wordmark and the one-line
// mark take the same hue a step lighter (BRAND). Flat colours: no ramp.
const BRAND: Rgb = [38, 166, 154];
// The shaded art (the mark and the six-row wordmark) is heavy enough to carry the logo's own
// teal as its body. A lighter edge where it faces the light keeps it apart from a dark
// background; the shadow is a step under the body and may sink into the background.
const LOGO: Rgb = [13, 110, 102];
const LOGO_LIGHT: Rgb = [94, 196, 182];
const LOGO_DEEP: Rgb = [9, 82, 76];
// DESIGN.md's `agent` colour on a dark page: the solid bead of the mark is the agent.
const BRAND_AGENT: Rgb = [224, 122, 84];
// The beads' shading, lit from the upper left: a small step lighter than the bead for its
// highlight, a small step darker for its far side. Flat steps, placed by cell: no ramp.
const BRAND_AGENT_LIGHT: Rgb = [238, 150, 112];
const BRAND_AGENT_DEEP: Rgb = [188, 98, 64];
const BRAND_HUMAN_SHADE: Rgb = [180, 182, 190];

/**
 * Every tone by name. The first group are the pane's roles; the second keep the
 * names render.ts painted with before this palette, and at 16 colours print
 * exactly the bytes they always did.
 */
export const TONES = {
  // roles
  /** Box borders and rules of a section without the focus. */
  frame: { c16: "90", c256: 238, rgb: FRAME },
  /** Labels: a box's title, the header's board name. */
  mid: { c16: "", c256: 248, rgb: MID },
  /** The thing happening now. */
  bright: { c16: "1", c256: 254, rgb: BRIGHT, bold: true },
  /** The small wordmark and the one-line mark's bar: the logo's teal, a step lighter. */
  brand: { c16: "36", c256: 37, rgb: BRAND, bold: true },
  /** The shaded art's body, the mark's orbit and bar and the wordmark's face: the logo's own teal, #0D6E66. */
  logo: { c16: "36", c256: 23, rgb: LOGO },
  /** The shaded art's highlight: the orbit's outer edge where it faces the light, and the cap of the wordmark's letters. */
  logoLight: { c16: "96", c256: 73, rgb: LOGO_LIGHT },
  /** The shaded art's shadow: the orbit's outer edge away from the light, and the wordmark's outline. Below 24-bit colour there is no darker teal: the body's own. */
  logoDeep: { c16: "36", c256: 23, rgb: LOGO_DEEP },
  /** The mark's solid bead: the agent. */
  brandAgent: { c16: "33", c256: 173, rgb: BRAND_AGENT, bold: true },
  /** The solid bead's highlight, up and left. */
  brandAgentLight: { c16: "93", c256: 216, rgb: BRAND_AGENT_LIGHT },
  /** The solid bead's shadow: the crescent down and right. At 16 colours, the bead's own colour. */
  brandAgentDeep: { c16: "33", c256: 137, rgb: BRAND_AGENT_DEEP },
  /** The hollow bead's shadow: a light grey under the white ring. */
  brandHumanShade: { c16: "37", c256: 250, rgb: BRAND_HUMAN_SHADE },
  /** What waits on the owner, and the focus: one accent. */
  accent: { c16: "33", c256: 179, rgb: AMBER },
  /** A key on the footer's bar. The only background the pane paints, behind the key's own letters. */
  key: { c16: "1", c256: 254, rgb: BRIGHT, bg: { c256: 236, rgb: [40, 40, 46] } },
  // ticket states: one fixed colour each, everywhere
  proposed: { c16: "33", c256: 179, rgb: AMBER },
  approved: { c16: "34", c256: 69, rgb: BLUE },
  executing: { c16: "1;36", c256: 73, rgb: TEAL, bold: true },
  done: { c16: "32", c256: 72, rgb: GREEN },
  rejected: { c16: "35", c256: 175, rgb: ROSE },
  failed: { c16: "1;31", c256: 167, rgb: RED, bold: true },
  // agents: a lane colour each (agentTone)
  clay: { c16: "33", c256: 173, rgb: CLAY },
  violet: { c16: "35", c256: 141, rgb: VIOLET },
  rose: { c16: "35", c256: 175, rgb: ROSE },
  sage: { c16: "32", c256: 72, rgb: GREEN },
  teal: { c16: "36", c256: 73, rgb: TEAL },
  sky: { c16: "34", c256: 69, rgb: BLUE },
  // the names render.ts has always painted with
  bold: { c16: "1", c256: 254, rgb: BRIGHT, bold: true },
  dim: { c16: "2", c256: 242, rgb: DIM },
  red: { c16: "31", c256: 167, rgb: RED },
  green: { c16: "32", c256: 72, rgb: GREEN },
  yellow: { c16: "33", c256: 179, rgb: AMBER },
  magenta: { c16: "35", c256: 175, rgb: ROSE },
  /** The focus and selection marks, a filter: the accent from 256 colours up. */
  cyan: { c16: "36", c256: 179, rgb: AMBER },
  /** The name of each new thing on a card: the one bold, bright colour there. */
  name: { c16: "1;93", c256: 222, rgb: [232, 194, 122], bold: true },
  /** A repo, everywhere a card names one. */
  repo: { c16: "94", c256: 111, rgb: [143, 168, 249] },
  allow: { c16: "1;32", c256: 72, rgb: GREEN, bold: true },
  deny: { c16: "1;31", c256: 167, rgb: RED, bold: true },
  /** An ask verdict where it is the thing to read: bold amber. */
  ask: { c16: "1;33", c256: 179, rgb: AMBER, bold: true },
  blue: { c16: "34", c256: 69, rgb: BLUE },
} as const satisfies Record<string, ToneSpec>;

export type Tone = keyof typeof TONES;

/** The SGR parameters of a tone at a depth ("" for none: the text is left as the terminal draws it). */
export function toneCode(tone: Tone, depth: ColorDepth): string {
  const t: ToneSpec = TONES[tone];
  if (depth === "16") return t.c16;
  const bold = t.bold ? "1;" : "";
  if (depth === "256") return `${bold}38;5;${t.c256}${t.bg ? `;48;5;${t.bg.c256}` : ""}`;
  return `${bold}38;2;${t.rgb.join(";")}${t.bg ? `;48;2;${t.bg.rgb.join(";")}` : ""}`;
}

/** The ticket state's tone; undefined for a state word the pane does not know (printed plain). */
export const STATE_TONE: Record<string, Tone> = {
  proposed: "proposed",
  approved: "approved",
  executing: "executing",
  done: "done",
  rejected: "rejected",
  failed: "failed",
};

/** The lane colours agents are told apart by, in the hero's order. */
export const AGENT_TONES: readonly Tone[] = ["clay", "violet", "rose", "sage", "teal", "sky"];

/** An agent's lane colour: the same name always gets the same one. */
export function agentTone(name: string): Tone {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AGENT_TONES[h % AGENT_TONES.length];
}

export type Paint = (tone: Tone, text: string) => string;

const ESC = "\x1b";
const RESET = `${ESC}[0m`;

/** Text in a tone at the asked depth; with no colour (false, absent) the text alone. */
export function painter(color: Color | undefined): Paint {
  const depth = depthOf(color);
  if (!depth) return (_tone, text) => text;
  return (tone, text) => {
    const code = toneCode(tone, depth);
    return text && code ? `${ESC}[${code}m${text}${RESET}` : text;
  };
}

/**
 * Text in a grey on the ramp from the palette's bright (`t` 0) down to its mid
 * (`t` 1): what art is shaded top to bottom with. From 256 colours up, bold;
 * at 16 colours the bright tone for every `t` (no ramp there); with no colour
 * the text alone.
 */
export function shade(t: number, color: Color | undefined, ramp: "grey" | "brand" = "grey"): (text: string) => string {
  const depth = depthOf(color);
  if (!depth) return (text) => text;
  // The logo's teal is one flat colour at every depth: no ramp.
  if (ramp === "brand") return (text) => painter(depth)("brand", text);
  if (depth === "16") return (text) => painter(depth)("bright", text);
  const k = Math.max(0, Math.min(1, t));
  // 256 colours: the grey ramp from 255 (#eeeeee) down to 248 (#a8a8a8).
  const code =
    depth === "256"
      ? `1;38;5;${Math.round(255 - k * 7)}`
      : `1;38;2;${[0, 1, 2].map((i) => Math.round(BRIGHT[i] + 8 - k * (BRIGHT[i] + 8 - MID[i]))).join(";")}`;
  return (text) => (text ? `${ESC}[${code}m${text}${RESET}` : text);
}

// ── width ───────────────────────────────────────────────────────────────────

const SGR = /\x1b\[[0-9;]*m/g;
const SGR_AT = /\x1b\[[0-9;]*m/y;
export const ELLIPSIS = "…";

/**
 * Columns a line takes, escape sequences not counted. One column per code
 * point: wide characters (CJK, most emoji) are undercounted.
 */
export function visibleWidth(s: string): number {
  return [...s.replace(SGR, "")].length;
}

/** The line cut to `width` visible columns, ending in an ellipsis when cut. */
export function fit(s: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(s) <= width) return s;
  let out = "";
  let used = 0;
  let styled = false;
  for (let i = 0; i < s.length && used < width - 1; ) {
    if (s[i] === ESC) {
      SGR_AT.lastIndex = i;
      const m = SGR_AT.exec(s);
      if (m) {
        out += m[0];
        styled = true;
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    used += 1;
    i += ch.length;
  }
  return `${out}${ELLIPSIS}${styled ? RESET : ""}`;
}

/** The line padded with spaces to `width` visible columns (never cut). */
export function padTo(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visibleWidth(s)));
}

/** The line without its first `n` visible columns; the styles opened in them still apply to the rest. */
export function dropColumns(s: string, n: number): string {
  let kept = "";
  let dropped = 0;
  let i = 0;
  while (i < s.length && dropped < n) {
    if (s[i] === ESC) {
      SGR_AT.lastIndex = i;
      const m = SGR_AT.exec(s);
      if (m) {
        kept += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    dropped += 1;
    i += ch.length;
  }
  return kept + s.slice(i);
}

/** `left`, then `right` against the right edge, in exactly `width` columns; `left` is cut when both do not fit. */
export function spread(left: string, right: string, width: number): string {
  const rw = visibleWidth(right);
  if (rw >= width) return padTo(fit(right, width), width);
  const l = fit(left, Math.max(0, width - rw - (right ? 1 : 0)));
  return `${l}${" ".repeat(Math.max(0, width - visibleWidth(l) - rw))}${right}`;
}

// ── primitives ──────────────────────────────────────────────────────────────

/** The rounded frame's pieces. */
export const FRAME_CHARS = { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" } as const;

/** Columns a box takes from its content's width: a border and a space each side. */
export const BOX_INSET = 4;

export type BoxOptions = {
  /** Columns, borders included. Every line returned is exactly this wide. */
  width: number;
  /** Set into the top border after `╭─ `, as given (style it yourself). Cut to fit. */
  title?: string;
  /** Set into the top border against the right corner, as given. Dropped before the title is cut. */
  right?: string;
  /** Set into the bottom border, as the title is into the top one. */
  footer?: string;
  /** Rows, borders included: the content is cut or padded with empty rows to fit. Absent: as many as the content. */
  height?: number;
  /**
   * Content rows drawn as a divider across the box, by their index in `lines`,
   * each with the title set into it as the top border's is: `├─ Behaviour ───┤`.
   * The row's own text in `lines` is not drawn.
   */
  dividers?: Record<number, string>;
  /** The border takes the accent. */
  focused?: boolean;
  /** The border's tone, over `focused`. Default `frame`, or `accent` when focused. */
  tone?: Tone;
  /** How to colour the border. Absent: no colour. */
  paint?: Paint;
};

/** A border line: `left`, a title, dashes, a right text, `right`, in exactly `width` columns. */
function edgeLine(leftCorner: string, rightCorner: string, o: { width: number; title?: string; right?: string }, edge: (s: string) => string): string {
  const width = Math.floor(o.width);
  const fixed = visibleWidth(leftCorner) + visibleWidth(rightCorner);
  let right = o.right ?? "";
  let title = o.title ?? "";
  // " right " plus at least one dash after it: dropped when the title would be left under 8 columns.
  const rightCost = right ? visibleWidth(right) + 3 : 0;
  if (right && width - fixed - rightCost - (title ? 3 : 1) < (title ? Math.min(8, visibleWidth(title)) : 0)) right = "";
  const roomForTitle = width - fixed - (right ? visibleWidth(right) + 3 : 0) - 3;
  if (title) title = roomForTitle >= 1 ? fit(title, roomForTitle) : "";
  const used = fixed + (title ? visibleWidth(title) + 2 : 0) + (right ? visibleWidth(right) + 3 : 0);
  const dashes = Math.max(0, width - used);
  const out =
    edge(leftCorner) +
    (title ? ` ${title} ` : "") +
    edge(FRAME_CHARS.h.repeat(dashes)) +
    (right ? ` ${right} ${edge(FRAME_CHARS.h)}` : "") +
    edge(rightCorner);
  return visibleWidth(out) > width ? fit(out, width) : out;
}

/**
 * Lines in a rounded frame, `width` columns wide, the title (and `right`) set
 * into the top border:
 *
 *   ╭─ Working  1 working ─────────╮
 *   │ TDM-13  worker-receipts  12m │
 *   ╰──────────────────────────────╯
 *
 * Content is cut to `width - 4` columns and padded to it. Under 6 columns
 * there is no room for a frame: the lines come back cut, unframed.
 */
export function box(lines: string[], o: BoxOptions): string[] {
  const width = Math.floor(o.width);
  if (width < 6) return lines.map((l) => fit(l, Math.max(0, width)));
  const p = o.paint ?? ((_t: Tone, s: string) => s);
  const tone: Tone = o.tone ?? (o.focused ? "accent" : "frame");
  const edge = (s: string) => p(tone, s);
  const inner = width - BOX_INSET;
  let body = lines.map((l, i) =>
    o.dividers && Object.hasOwn(o.dividers, i)
      ? edgeLine(`├${FRAME_CHARS.h}`, "┤", { width, title: o.dividers[i] }, edge)
      : `${edge(FRAME_CHARS.v)} ${padTo(fit(l, inner), inner)} ${edge(FRAME_CHARS.v)}`
  );
  if (o.height !== undefined) {
    const rows = Math.max(0, Math.floor(o.height) - 2);
    body = body.slice(0, rows);
    while (body.length < rows) body.push(`${edge(FRAME_CHARS.v)}${" ".repeat(width - 2)}${edge(FRAME_CHARS.v)}`);
  }
  return [
    edgeLine(`${FRAME_CHARS.tl}${FRAME_CHARS.h}`, FRAME_CHARS.tr, { width, title: o.title, right: o.right }, edge),
    ...body,
    edgeLine(`${FRAME_CHARS.bl}${o.footer ? FRAME_CHARS.h : ""}`, FRAME_CHARS.br, { width, title: o.footer }, edge),
  ];
}

/**
 * One line, `width` columns: a rule with a title set in at the column a box's
 * title starts, `── Recent  3 landings ─────────`. What a section collapsed to
 * its heading is drawn as: one row, where a box takes at least two.
 */
export function rule(title: string, o: { width: number; right?: string; focused?: boolean; tone?: Tone; paint?: Paint }): string {
  const width = Math.floor(o.width);
  if (width <= 0) return "";
  const p = o.paint ?? ((_t: Tone, s: string) => s);
  const tone: Tone = o.tone ?? (o.focused ? "accent" : "frame");
  const edge = (s: string) => p(tone, s);
  if (width < 6) return fit(title, width);
  return edgeLine(FRAME_CHARS.h.repeat(2), FRAME_CHARS.h, { width, title, right: o.right }, edge);
}

/** A state dot, `●`, in the tone. One column. */
export function dot(tone: Tone, paint: Paint): string {
  return paint(tone, "●");
}

/** A dot and a word in the same tone: `● executing`. A state word the palette does not know gets a dim dot and stays plain. */
export function stateChip(state: string, paint: Paint, text: string = state): string {
  const tone = STATE_TONE[state];
  return tone ? `${paint(tone, "●")} ${paint(tone, text)}` : `${paint("dim", "●")} ${text}`;
}

/**
 * Columns side by side: each column's lines cut and padded to its width, a gap
 * of spaces between, as many rows as the tallest. Every row is the sum of the
 * widths plus the gaps.
 */
export function joinColumns(columns: { lines: string[]; width: number }[], gap = 1): string[] {
  const rows = Math.max(0, ...columns.map((c) => c.lines.length));
  const out: string[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(columns.map((c) => padTo(fit(c.lines[i] ?? "", Math.max(0, c.width)), Math.max(0, c.width))).join(" ".repeat(gap)));
  }
  return out;
}

/**
 * A footer hint (`j/k move · tab section · q quit`, each part a key then what
 * it does) as a bar of key caps in at most `width` columns. With no colour it
 * is the hint as given, the same words. At 16 colours the keys are bold and
 * the words dim; from 256 colours each key sits on a small grey cap. When the
 * caps do not fit, the plainer form is used.
 */
export function keyCaps(hint: string, width: number, color: Color | undefined): string {
  const depth = depthOf(color);
  if (!depth) return fit(hint, width);
  const paint = painter(depth);
  const parts = hint.split(" · ").map((part) => {
    const at = part.indexOf(" ");
    return at < 0 ? { key: part, what: "" } : { key: part.slice(0, at), what: part.slice(at + 1) };
  });
  const plain = parts.map((x) => `${paint("bold", x.key)}${x.what ? ` ${paint("dim", x.what)}` : ""}`).join(paint("dim", " · "));
  if (depth !== "16") {
    const caps = parts.map((x) => `${paint("key", ` ${x.key} `)}${x.what ? ` ${paint("dim", x.what)}` : ""}`).join("  ");
    if (visibleWidth(caps) <= width) return caps;
  }
  return fit(plain, width);
}
