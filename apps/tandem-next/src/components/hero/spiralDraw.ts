/* The diagonal, two brackets and two beads of the splash become a pole,
   two loose routes, a ball and a torus. Small agents follow the routes from
   the human ring to the orange goal. These are continuous 3D surfaces,
   never a rotated bitmap. A small depth buffer samples their triangles at
   art-pixel centres, then paints crisp squares with three flat light tones.
   The background uses the same grid and is overwritten by the solid model. */

export type SpiralBackground = "a" | "b" | "c" | "d" | "e";

export const BACKGROUNDS: Record<SpiralBackground, string> = {
  a: "Cell Vortex",
  b: "Pixel Deck",
  c: "Spring Sparks",
  d: "Dither Halo",
  e: "Quiet Stars",
};
export const isSpiralBackground = (value: string | null): value is SpiralBackground => value !== null && value in BACKGROUNDS;

type Point = { x: number; y: number; z: number };
type Vertex = Point & { sx: number; sy: number; depth: number };
type Surface = {
  points: Point[];
  view: Vertex[];
  triangles: [number, number, number][];
  around: number;
  along: number;
  readonly material: number;
  strand: boolean;
};
type Swatch = { color: string; alpha: number };

const TAU = Math.PI * 2;
const CAMERA = 36;
const POLE_TOP = 9.4;
const RING_Y = -9.8;
const ORBIT_RADIUS = 7.75;
const ORBIT_SECONDS = 8;
// Each traveller keeps its identity for the whole trip. These are palette choices
// for the illustration, not workflow statuses or a list of enabled integrations.
const AGENT_MATERIALS = { claude: 4, openai: 20, grok: 23, gemini: 26, opencode: 29 } as const;
// Unequal trip times and staggered starts keep both routes busy without marching in lockstep.
const AGENT_GROUPS = [
  { agent: "claude", route: 0, seconds: 7.2 },
  { agent: "openai", route: 1, seconds: 6.4 },
  { agent: "grok", route: 0, seconds: 7.8 },
  { agent: "gemini", route: 1, seconds: 6.8 },
  { agent: "opencode", route: 0, seconds: 7 },
] as const;
// Three travellers per harness leave at staggered intervals across both paths.
const AGENT_RUNS = AGENT_GROUPS.flatMap((group, index) =>
  Array.from({ length: 3 }, (_, copy) => ({
    ...group,
    route: (group.route + copy) % 2,
    offset: (copy * AGENT_GROUPS.length + index + 0.4) / (AGENT_GROUPS.length * 3),
  })),
);
const LEAN = Math.PI / 6;
const ELEVATION = 0.18;
const COS_LEAN = Math.cos(LEAN);
const SIN_LEAN = Math.sin(LEAN);
const COS_ELEVATION = Math.cos(ELEVATION);
const SIN_ELEVATION = Math.sin(ELEVATION);
// The view-space light is above, to the left and in front of the model.
const LIGHT = { x: -0.45, y: -0.6, z: 0.66 };
const SWATCHES: readonly Swatch[] = [
  { color: "", alpha: 0 },
  { color: "#145f59", alpha: 1 }, { color: "#26a69a", alpha: 1 }, { color: "#5ac5b5", alpha: 1 },
  { color: "#974e36", alpha: 1 }, { color: "#e07a54", alpha: 1 }, { color: "#e0956f", alpha: 1 },
  { color: "#6e6e77", alpha: 1 }, { color: "#a2a2aa", alpha: 1 }, { color: "#e7e7ea", alpha: 1 },
  // Each background ink has a calm left-hand version and a stronger right.
  { color: "#3e3e46", alpha: 0.38 }, { color: "#3e3e46", alpha: 0.85 },
  { color: "#26a69a", alpha: 0.16 }, { color: "#26a69a", alpha: 0.48 },
  { color: "#6e6e77", alpha: 0.2 }, { color: "#6e6e77", alpha: 0.48 },
  { color: "#e07a54", alpha: 0.18 }, { color: "#e07a54", alpha: 0.45 },
  { color: "#5cb8c4", alpha: 0.18 }, { color: "#5cb8c4", alpha: 0.4 },
  // OpenAI / ChatGPT / Codex is green; the orange material above is Claude.
  { color: "#347653", alpha: 1 }, { color: "#5fbf8a", alpha: 1 }, { color: "#a1d9b6", alpha: 1 },
  // Grok has a black body and a grey pixel edge so it survives the dark ground.
  { color: "#09090b", alpha: 1 }, { color: "#151519", alpha: 1 }, { color: "#6e6e77", alpha: 1 },
  // Blue for Gemini and violet for OpenCode distinguish the other two travellers.
  { color: "#354c91", alpha: 1 }, { color: "#6d8df8", alpha: 1 }, { color: "#abc0ff", alpha: 1 },
  { color: "#624b98", alpha: 1 }, { color: "#a98bf5", alpha: 1 }, { color: "#d5c2ff", alpha: 1 },
  // Dither Halo: the two glow tones behind the model.
  { color: "#26a69a", alpha: 0.22 }, { color: "#26a69a", alpha: 0.42 },
  // Quiet Stars: a dim star, and the few that are a little brighter.
  { color: "#6e6e77", alpha: 0.3 }, { color: "#a2a2aa", alpha: 0.5 },
];
const STAR = 34;
/** Stars per 1000 cells of canvas. One in STAR_BRIGHT is a little brighter and fades slowly. */
const STAR_DENSITY = 5;
const STAR_BRIGHT = 7;
const GLOW = 32;
/** 4x4 ordered-dither thresholds, 0 to 15. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/** Drifting cells per 1000 cells of canvas, and how fast each of the three layers falls (cells a second). */
const DRIFT_DENSITY = 7;
const DRIFT_SPEED = [0.5, 1, 1.9];

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const fract = (value: number) => value - Math.floor(value);

/** The topology stays allocated. Only its continuous positions change each frame. */
function surface(along: number, around: number, material: number, strand = false): Surface {
  const count = (along + 1) * (around + 1);
  const points = Array.from({ length: count }, () => ({ x: 0, y: 0, z: 0 }));
  const view = Array.from({ length: count }, () => ({ x: 0, y: 0, z: 0, sx: 0, sy: 0, depth: 0 }));
  const triangles: [number, number, number][] = [];
  for (let u = 0; u < along; u++) {
    for (let v = 0; v < around; v++) {
      const a = u * (around + 1) + v;
      const b = a + around + 1;
      triangles.push([a, b, b + 1], [a, b + 1, a + 1]);
    }
  }
  return { points, view, triangles, around, along, material, strand };
}

function sample(mesh: Surface, at: (u: number, v: number, out: Point) => void) {
  for (let u = 0; u <= mesh.along; u++) {
    for (let v = 0; v <= mesh.around; v++) {
      at(u / mesh.along, v / mesh.around, mesh.points[u * (mesh.around + 1) + v]);
    }
  }
}

function cellSeed(x: number, y: number): number {
  let seed = Math.imul(x + 41, 374761393) ^ Math.imul(y + 137, 668265263);
  seed = Math.imul(seed ^ (seed >>> 13), 1274126177);
  return (seed ^ (seed >>> 16)) >>> 0;
}

export function createSpiralScene(ctx: CanvasRenderingContext2D) {
  let width = 0;
  let height = 0;
  let pixel = 1;
  let cols = 0;
  let rows = 0;
  let unit = 1;
  let cx = 0;
  let cy = 0;
  let wide = false;
  let depth = new Float32Array(0);
  let ink = new Uint8Array(0);

  const pole = surface(12, 3, 1);
  const ball = surface(16, 10, 4);
  const ring = surface(24, 8, 7);
  const strands = [surface(98, 8, 1, true), surface(98, 8, 1, true)];
  const agents = AGENT_RUNS.map((run) => surface(8, 6, AGENT_MATERIALS[run.agent]));
  const meshes = [pole, ball, ring, ...strands, ...agents];
  const centre = { x: 0, y: 0, z: 0 };
  const before = { x: 0, y: 0, z: 0 };
  const after = { x: 0, y: 0, z: 0 };

  /** Different sweeps and off-centre bulges keep the routes open and irregular.
      Both start at the white rim and end inside the goal, so agents arrive there. */
  const route = (t: number, index: number, seconds: number, phase: number, out: Point) => {
    const envelope = Math.sin(Math.PI * t);
    const bulge = 1 + 0.22 * Math.sin(TAU * t + index * Math.PI - 0.4);
    const breath = 1 + 0.025 * Math.sin(seconds * TAU / 16 + index);
    const radius = ORBIT_RADIUS * (index === 0 ? 0.86 : 0.68) * envelope * bulge * breath;
    const twist = TAU * (0.5 + index * 0.15 + 0.02 * Math.sin(seconds * TAU / 12));
    const angle = (t - 0.5) * twist - phase + index * Math.PI
      + 0.18 * Math.sin(TAU * t + seconds * 0.1);
    out.x = Math.cos(angle) * radius;
    out.y = RING_Y + 1.55 + t * (POLE_TOP - RING_Y - 1.55);
    out.z = Math.sin(angle) * radius;
    return angle;
  };

  /** The pole keeps its lean; the tubes revolve around its own local Y axis. */
  const model = (seconds: number, phase: number) => {
    sample(pole, (u, v, p) => {
      const angle = u * TAU + phase;
      const radius = v === 0 || v === 1 ? 0 : 0.55;
      p.x = Math.cos(angle) * radius;
      p.y = v < 0.5 ? POLE_TOP : RING_Y + 1.55;
      p.z = Math.sin(angle) * radius;
    });
    sample(ball, (u, v, p) => {
      const longitude = u * TAU + phase;
      const latitude = v * Math.PI;
      p.x = Math.cos(longitude) * Math.sin(latitude) * 1.65;
      p.y = POLE_TOP + Math.cos(latitude) * 1.65;
      p.z = Math.sin(longitude) * Math.sin(latitude) * 1.65;
    });
    // Keep the hole facing the viewer. A small yaw shows its thick inner wall.
    const yaw = 0.3 + Math.sin(seconds * TAU / 32) * 0.12;
    sample(ring, (u, v, p) => {
      const major = u * TAU;
      const minor = v * TAU;
      const radius = 1.3 + Math.cos(minor) * 0.5;
      const x = Math.cos(major) * radius;
      const z = Math.sin(minor) * 0.5;
      p.x = x * Math.cos(yaw) + z * Math.sin(yaw);
      p.y = RING_Y + Math.sin(major) * radius;
      p.z = -x * Math.sin(yaw) + z * Math.cos(yaw);
    });

    // The two paths wind loosely around the pole. Their unequal widths leave
    // space for the agents while bringing some movement into the middle.
    strands.forEach((strand, index) => {
      sample(strand, (u, v, p) => {
        // Collapsed end rings close the tubes with solid caps.
        const t = clamp((u * 98 - 1) / 96, 0, 1);
        const theta = route(t, index, seconds, phase, centre);
        route(Math.max(0, t - 0.001), index, seconds, phase, before);
        route(Math.min(1, t + 0.001), index, seconds, phase, after);
        const tube = u === 0 || u === 1 ? 0 : 0.3;
        const cross = v * TAU;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const tx = after.x - before.x, ty = after.y - before.y, tz = after.z - before.z;
        const tangentLength = Math.hypot(tx, ty, tz);
        // The radial direction and tangent form a tube frame even as the route bends.
        const binormalLength = Math.hypot(-s * ty, s * tx - c * tz, c * ty);
        const bx = -s * ty / binormalLength;
        const by = (s * tx - c * tz) / binormalLength;
        const bz = c * ty / binormalLength;
        const nx = (ty * bz - tz * by) / tangentLength;
        const ny = (tz * bx - tx * bz) / tangentLength;
        const nz = (tx * by - ty * bx) / tangentLength;
        const radial = Math.cos(cross) * tube;
        const binormal = Math.sin(cross) * tube;
        p.x = centre.x + radial * nx + binormal * bx;
        p.y = centre.y + radial * ny + binormal * by;
        p.z = centre.z + radial * nz + binormal * bz;
      });
    });

    // Agents emerge from the rim and shrink inside the goal. Arrival is shown
    // by joining the goal; each agent keeps its own colour throughout.
    agents.forEach((agent, index) => {
      const run = AGENT_RUNS[index];
      const t = fract(seconds / run.seconds + run.offset);
      route(t, run.route, seconds, phase, centre);
      const radius = 0.7 * clamp(Math.min(t, 1 - t) * 10, 0, 1);
      sample(agent, (u, v, p) => {
        const longitude = u * TAU + phase;
        const latitude = v * Math.PI;
        p.x = centre.x + Math.cos(longitude) * Math.sin(latitude) * radius;
        p.y = centre.y + Math.cos(latitude) * radius;
        p.z = centre.z + Math.sin(longitude) * Math.sin(latitude) * radius;
      });
    });
  };

  /** Perspective is continuous; rounding happens only when a cell is painted. */
  const projectMesh = (mesh: Surface) => {
    mesh.points.forEach((p, i) => {
      const out = mesh.view[i];
      const y = p.y * COS_ELEVATION - p.z * SIN_ELEVATION;
      out.x = p.x * COS_LEAN + y * SIN_LEAN;
      out.y = p.x * SIN_LEAN - y * COS_LEAN;
      out.z = p.y * SIN_ELEVATION + p.z * COS_ELEVATION;
      out.depth = 1 / (CAMERA - out.z);
      out.sx = cx + out.x * unit * CAMERA * out.depth;
      out.sy = cy + out.y * unit * CAMERA * out.depth;
    });
  };

  /** Reciprocal camera distance gives correct depth even at crossing strands. */
  const triangle = (a: Vertex, b: Vertex, c: Vertex, color: number) => {
    const area = (b.sy - c.sy) * (a.sx - c.sx) + (c.sx - b.sx) * (a.sy - c.sy);
    if (Math.abs(area) < 0.000001) return;
    const left = Math.max(0, Math.ceil(Math.min(a.sx, b.sx, c.sx) - 0.5));
    const right = Math.min(cols - 1, Math.floor(Math.max(a.sx, b.sx, c.sx) - 0.5));
    const top = Math.max(0, Math.ceil(Math.min(a.sy, b.sy, c.sy) - 0.5));
    const bottom = Math.min(rows - 1, Math.floor(Math.max(a.sy, b.sy, c.sy) - 0.5));
    for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const u = ((b.sy - c.sy) * (x + 0.5 - c.sx) + (c.sx - b.sx) * (y + 0.5 - c.sy)) / area;
        const v = ((c.sy - a.sy) * (x + 0.5 - c.sx) + (a.sx - c.sx) * (y + 0.5 - c.sy)) / area;
        const w = 1 - u - v;
        if (u < -0.000001 || v < -0.000001 || w < -0.000001) continue;
        const distance = u * a.depth + v * b.depth + w * c.depth;
        const at = y * cols + x;
        if (distance <= depth[at]) continue;
        depth[at] = distance;
        ink[at] = color;
      }
    }
  };

  const drawMesh = (mesh: Surface) => {
    projectMesh(mesh);
    for (const [ia, ib, ic] of mesh.triangles) {
      const a = mesh.view[ia], b = mesh.view[ib], c = mesh.view[ic];
      const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
      const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
      // The view transform reverses handedness, so reverse the cross product.
      const nx = vy * uz - vz * uy;
      const ny = vz * ux - vx * uz;
      const nz = vx * uy - vy * ux;
      if (nx * -a.x + ny * -a.y + nz * (CAMERA - a.z) <= 0) continue;
      const normalLength = Math.hypot(nx, ny, nz);
      if (normalLength < 0.000001) continue;
      const light = (nx * LIGHT.x + ny * LIGHT.y + nz * LIGHT.z) / normalLength;
      const behind = mesh.strand && mesh.points[ia].z + mesh.points[ib].z + mesh.points[ic].z < 0;
      // White keeps a bright front face while its inner wall takes the shade.
      const litThreshold = mesh.material === 7 ? 0.5 : 0.72;
      const tone = behind || light < 0.18 ? 0 : light < litThreshold ? 1 : 2;
      triangle(a, b, c, mesh.material + tone);
    }
  };

  /** A one-cell rim keeps Grok's black body legible. Only its own visible cells
      change, so the edge cannot paint over a pole or agent passing in front. */
  const outlineGrok = () => {
    const first = AGENT_MATERIALS.grok;
    const isGrok = (at: number) => ink[at] >= first && ink[at] <= first + 2;
    const edge = (at: number, neighbour: number) => !isGrok(neighbour) && depth[neighbour] <= depth[at];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const at = y * cols + x;
        if (!isGrok(at)) continue;
        if ((x > 0 && edge(at, at - 1)) || (x + 1 < cols && edge(at, at + 1))
          || (y > 0 && edge(at, at - cols)) || (y + 1 < rows && edge(at, at + cols))) {
          ink[at] = first + 2;
        }
      }
    }
  };

  /** Background cells share the model's grid. The left gets a fixed quieter ink. */
  const backgroundInk = (x: number, kind: number) => 10 + kind * 2 + (wide && x < cols * 0.52 ? 0 : 1);
  const cell = (x: number, y: number, kind: number) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x >= 0 && y >= 0 && x < cols && y < rows) ink[y * cols + x] = backgroundInk(x, kind);
  };
  const line = (x0: number, y0: number, x1: number, y1: number, kind: number) => {
    let x = Math.round(x0), y = Math.round(y0);
    const endX = Math.round(x1), endY = Math.round(y1);
    const dx = Math.abs(endX - x), dy = -Math.abs(endY - y);
    const sx = x < endX ? 1 : -1, sy = y < endY ? 1 : -1;
    let error = dx + dy;
    for (;;) {
      cell(x, y, kind);
      if (x === endX && y === endY) break;
      const twice = error * 2;
      if (twice >= dy) { error += dy; x += sx; }
      if (twice <= dx) { error += dx; y += sy; }
    }
  };

  /** Cell Vortex drags a lattice of terminal strokes around the spring's axis. */
  const vortex = (phase: number) => {
    for (let y = 2; y < rows; y += 5) {
      for (let x = 2; x < cols; x += 5) {
        const seed = cellSeed(x, y);
        if (seed % 7 === 0) continue;
        const dx = x - cx, dy = (y - cy) * 1.3;
        const radius = Math.hypot(dx, dy);
        const influence = Math.max(0, 1 - radius / (unit * 20));
        const angle = Math.atan2(dy, dx) + Math.sin(phase * 0.5 - radius * 0.08) * 0.22 * influence;
        const px = cx + Math.cos(angle) * radius;
        const py = cy + Math.sin(angle) * radius / 1.3;
        const lit = Math.sin(angle * 3 + radius * 0.1 - phase) > 0.55;
        const kind = lit ? 1 : seed % 4 === 0 ? 2 : 0;
        const direction = Math.round(angle / (Math.PI / 2) + 1);
        const horizontal = Math.abs(direction % 2) === 0;
        const length = seed % 3 === 0 ? 2 : 1;
        line(px, py, px + (horizontal ? length : 0), py + (horizontal ? 0 : length), kind);
        if (seed % 4 === 0) cell(px + 1, py + 1, kind);
      }
    }
  };

  /** Pixel Deck is a checker floor sampled in world space, with a steady horizon. */
  const deck = (seconds: number) => {
    const horizon = Math.floor(rows * 0.48);
    const bottom = rows - 2;
    const vanishing = cx - unit * 3;
    for (let y = horizon + 1; y < rows; y++) {
      // A finite far edge keeps distant checks larger than an art pixel.
      const scale = 0.35 + (y - horizon) / (bottom - horizon);
      const worldZ = 2.2 / scale + seconds * 0.08;
      const lineZ = 1.4 / (scale * scale * (bottom - horizon));
      for (let x = 0; x < cols; x++) {
        const worldX = (x - vanishing) / (unit * 4 * scale);
        const tileX = Math.floor(worldX), tileZ = Math.floor(worldZ);
        const grid = fract(worldX) < 0.65 / (unit * 4 * scale) || fract(worldZ) < lineZ;
        if (grid) ink[y * cols + x] = backgroundInk(x, tileX % 4 === 0 ? 1 : 2);
        else if ((tileX + tileZ) % 2 === 0) ink[y * cols + x] = backgroundInk(x, 0);
      }
    }
    for (let x = 0; x < cols; x++) cell(x, horizon, 0);
    // A few high cells carry the floor's language through the empty sky.
    for (let y = 3; y < horizon - 3; y += 9) {
      for (let x = 3; x < cols; x += 9) {
        if (cellSeed(x, y) % 3 === 0) line(x, y, x + 1, y, 0);
      }
    }
  };

  /** Spring Sparks sends broken rings and short square trails across the field. */
  const sparks = (seconds: number, phase: number) => {
    const reach = Math.max(cols, rows) * 1.1;
    for (let ringIndex = 0; ringIndex < 6; ringIndex++) {
      const travel = fract(ringIndex / 6 + seconds / 72);
      const radius = unit * 4 + travel * reach;
      const steps = Math.max(48, Math.ceil(radius * 3));
      for (let i = 0; i < steps; i++) {
        if (i % 12 > 5) continue;
        const angle = i * TAU / steps + phase * 0.12;
        const x = Math.cos(angle) * radius;
        const y = Math.sin(angle) * radius * 0.6;
        cell(cx + x * 0.94 - y * 0.34, cy + x * 0.34 + y * 0.94, ringIndex % 3 === 0 ? 1 : 0);
      }
    }
    for (let i = 0; i < 42; i++) {
      const seed = cellSeed(i, 17);
      const travel = fract(seconds / 22 + (seed % 1000) / 1000);
      const angle = (seed % 628) / 100 + phase * 0.1 + travel * 0.3;
      const radius = unit * 3 + travel * reach;
      const x = cx + Math.cos(angle) * radius;
      const y = cy + Math.sin(angle) * radius * 0.65;
      const kind = i % 7 === 0 ? 3 : 4;
      line(x, y, x + Math.cos(angle) * 2, y + Math.sin(angle) * 2, kind);
    }
  };

  /** Dither Halo: an ordered-dither glow behind the model, and cells drifting
      down the pole's axis in three layers, the nearest leaving a short trail. */
  const halo = (seconds: number) => {
    // The glow ends inside the canvas, so its top and bottom never show as a cut line.
    const reach = Math.min(unit * 17, cy - 1, rows - cy - 1);
    const breath = 1 + 0.07 * Math.sin(seconds * TAU / 10);
    const top = Math.max(0, Math.floor(cy - reach));
    const bottom = Math.min(rows - 1, Math.ceil(cy + reach));
    const first = Math.max(0, Math.floor(cx - reach * 1.45));
    const last = Math.min(cols - 1, Math.ceil(cx + reach * 1.45));
    for (let y = top; y <= bottom; y++) {
      for (let x = first; x <= last; x++) {
        const distance = Math.hypot((x - cx) / 1.45, y - cy) / reach;
        if (distance >= 1) continue;
        // Toward the headline the glow thins out through the dither itself, so there is no edge.
        const fade = wide ? clamp((x / cols - 0.36) / 0.24, 0, 1) : 1;
        const level = Math.min(1, (1 - distance) ** 1.5 * 0.9 * breath) * fade;
        const threshold = (BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
        if (level <= threshold) continue;
        ink[y * cols + x] = GLOW + (level > threshold + 0.34 ? 1 : 0);
      }
    }
    // The drift runs along the pole, from the goal's end toward the ring's.
    const count = Math.round(cols * rows * DRIFT_DENSITY / 1000);
    for (let i = 0; i < count; i++) {
      const seed = cellSeed(i, 53);
      const layer = seed % 3;
      const travel = seconds * DRIFT_SPEED[layer];
      const x = fract((seed >>> 3) % 4096 / 4096 - travel * SIN_LEAN / cols) * cols;
      const y = fract((seed >>> 15) % 4096 / 4096 + travel * COS_LEAN / rows) * rows;
      if (layer < 2) cell(x, y, layer === 0 ? 0 : 2);
      else line(x, y, x + SIN_LEAN * 2.4, y - COS_LEAN * 2.4, seed % 5 === 0 ? 3 : 1);
    }
  };

  /** Quiet Stars: a sparse, still field of dim single cells. A few are a
      little brighter and fade out and back on their own slow cycle. */
  const stars = (seconds: number) => {
    const count = Math.round(cols * rows * STAR_DENSITY / 1000);
    for (let i = 0; i < count; i++) {
      const seed = cellSeed(i, 91);
      const x = Math.floor((seed >>> 3) % 4096 / 4096 * cols);
      const y = Math.floor((seed >>> 15) % 4096 / 4096 * rows);
      const bright = seed % STAR_BRIGHT === 0 && Math.sin(seconds * TAU / (9 + seed % 7) + seed % 13) > -0.3;
      ink[y * cols + x] = bright ? STAR + 1 : STAR;
    }
  };

  const paint = () => {
    ctx.clearRect(0, 0, width, height);
    let previous = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const color = ink[y * cols + x];
        if (!color) continue;
        if (color !== previous) {
          ctx.fillStyle = SWATCHES[color].color;
          ctx.globalAlpha = SWATCHES[color].alpha;
          previous = color;
        }
        ctx.fillRect(x * pixel, y * pixel, pixel, pixel);
      }
    }
    ctx.globalAlpha = 1;
  };

  return {
    resize(nextWidth: number, nextHeight: number, dpr: number, anchor = 0.5) {
      width = nextWidth;
      height = nextHeight;
      const cssWidth = width / dpr;
      // 4 CSS px at 360 wide, 6 at 900, 8 at 1240, capped at 9; then snap to device pixels.
      const artSize = cssWidth < 900 ? clamp(cssWidth / 90, 3, 6) : clamp(cssWidth / 155, 6, 9);
      pixel = Math.max(1, Math.round(artSize * dpr));
      cols = Math.ceil(width / pixel);
      rows = Math.ceil(height / pixel);
      depth = new Float32Array(cols * rows);
      ink = new Uint8Array(cols * rows);
      wide = cssWidth >= 900;
      const left = wide ? width * 0.55 / pixel : 0;
      const right = width / pixel;
      // Keep the established scale; the tighter routes fit a smaller placement envelope.
      unit = Math.max(0, Math.min((height / pixel) * 0.85 / 20.4, (right - left - 4) / 19));
      const half = unit * 8.2;
      const desired = (Number.isFinite(anchor) ? anchor : 0.5) * width / pixel;
      cx = wide ? clamp(desired, left + 2 + half, right - 2 - half) : width / pixel / 2;
      cy = height / pixel * 0.49;
      ctx.imageSmoothingEnabled = false;
    },
    draw(seconds: number, background: SpiralBackground) {
      if (!width || !height || unit <= 0) return;
      ink.fill(0);
      depth.fill(0);
      const phase = seconds * TAU / ORBIT_SECONDS;
      if (background === "a") vortex(phase);
      else if (background === "b") deck(seconds);
      else if (background === "d") halo(seconds);
      else if (background === "e") stars(seconds);
      else sparks(seconds, phase);
      model(seconds, phase);
      for (const mesh of meshes) drawMesh(mesh);
      outlineGrok();
      paint();
    },
  };
}
