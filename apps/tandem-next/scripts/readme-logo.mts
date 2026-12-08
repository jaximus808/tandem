/* Draws the README's logo: the landing page's pixel mark, with no background.

   It is not a redrawing. The scene in src/components/hero/spiralDraw.ts is
   given a recording surface in place of a canvas, drawn once, and its opaque
   cells (the pole, the goal, the ring, the two routes and the agents) are
   kept. The background cells are the translucent ones, so they are left out.
   The cells are cropped to the model, centred on a square and written as
   PNGs with a clear ground:

     assets/readme/tandem-pixel-dark.png    for a dark page
     assets/readme/tandem-pixel-light.png   for a light page (the ring's greys are darker)

   Run it again when the mark changes:

     cd apps/mcp-gateway && pnpm exec tsx ../tandem-next/scripts/readme-logo.mts

   `--at <seconds>` picks another moment (default 0, the pose the page holds
   under reduced motion). `--grid <cells>` sets the scene's size in art pixels
   (default 80). `--out <dir>` writes somewhere else. */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { createSpiralScene } from "../src/components/hero/spiralDraw.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const AT = Number(arg("--at", "0"));
const GRID = Number(arg("--grid", "80"));
const OUT = path.resolve(arg("--out", path.join(here, "../../../assets/readme")));
/** The scene's own art pixel at this width is 3, so GRID * 3 wide gives GRID columns. */
const ART = 3;
/** Each art pixel is this many image pixels. 512 or more across, so the logo stays sharp at twice its shown size. */
const SCALE = 8;
/** Clear cells around the model. */
const MARGIN = 2;

/** The ring's three greys on a light page: the brightest would vanish on white. */
const LIGHT: Record<string, string> = { "#6e6e77": "#3e3e46", "#a2a2aa": "#6e6e77", "#e7e7ea": "#a2a2aa" };

type Cell = { x: number; y: number; color: string };
const cells: Cell[] = [];
const surface = {
  fillStyle: "",
  globalAlpha: 1,
  imageSmoothingEnabled: false,
  clearRect() { cells.length = 0; },
  fillRect(x: number, y: number) {
    // Background inks are translucent; the model is solid.
    if (this.globalAlpha === 1) cells.push({ x: x / ART, y: y / ART, color: this.fillStyle });
  },
};

const scene = createSpiralScene(surface as unknown as CanvasRenderingContext2D);
scene.resize(GRID * ART, GRID * ART, 1);
scene.draw(AT, "e");
if (!cells.length) throw new Error("The scene drew no cells.");

const left = Math.min(...cells.map((c) => c.x));
const right = Math.max(...cells.map((c) => c.x));
const top = Math.min(...cells.map((c) => c.y));
const bottom = Math.max(...cells.map((c) => c.y));
const wide = right - left + 1;
const high = bottom - top + 1;
const side = Math.max(wide, high) + MARGIN * 2;
const offX = Math.floor((side - wide) / 2) - left;
const offY = Math.floor((side - high) / 2) - top;

function png(width: number, height: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", head),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function write(name: string, recolor: Record<string, string>) {
  const size = side * SCALE;
  const rgba = Buffer.alloc(size * size * 4);
  for (const cell of cells) {
    const hex = recolor[cell.color] ?? cell.color;
    const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
    for (let y = 0; y < SCALE; y++) {
      for (let x = 0; x < SCALE; x++) {
        const at = (((cell.y + offY) * SCALE + y) * size + (cell.x + offX) * SCALE + x) * 4;
        rgba[at] = r; rgba[at + 1] = g; rgba[at + 2] = b; rgba[at + 3] = 255;
      }
    }
  }
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, png(size, size, rgba));
  console.log(`${file}  ${size}x${size}  (${side} cells a side, ${cells.length} filled, t=${AT}s)`);
}

write("tandem-pixel-dark.png", {});
write("tandem-pixel-light.png", LIGHT);
