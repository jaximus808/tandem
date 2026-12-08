/* Takes the link preview picture, public/link-preview.png (1200x630).

   It is a photograph of the landing page's own hero: the built page (`out/`)
   is served on a local port, opened in headless Chrome at 1200x630, and
   captured once the mark has run for a few seconds. Only sizes change, so the
   headline, the sentence and the command read at the size a link preview is
   shown: the nav, the copy button and the docs link are left out, because a
   picture has nothing to press.

   Run it again when the hero's words or the mark change:

     cd apps/tandem-next && pnpm build && node scripts/og-image.mjs

   `--at <seconds>` picks another moment of the mark (default 6, the picture
   in use). `--widest`
   watches one whole turn of the mark instead and keeps the moment its two
   routes spread widest across the picture, then prints that width. It needs
   Google Chrome on this machine (CHROME=/path overrides where). */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const site = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(site, "out");
const target = path.join(site, "public/link-preview.png");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const atArg = process.argv.indexOf("--at");
const AT_MS = (atArg > 0 ? Number(process.argv[atArg + 1]) : 6) * 1000;
/** A little more than one turn of the mark (ORBIT_SECONDS in spiralDraw.ts is 8). */
const TURN_MS = 9000;
let bestAt = 0;

/* The page's own rules, at a preview's sizes. */
const CSS = `
.nav, .hero .btn-link, .hero .cmd button { display: none !important; }
html, body { overflow: hidden !important; }
.hero { height: 630px !important; min-height: 630px !important; padding: 0 !important; }
.hero .container { max-width: none !important; padding: 0 68px !important; }
.hero-copy { max-width: 650px !important; }
.hero h1 { max-width: none !important; font-size: 58px !important; line-height: 1.14 !important; }
.hero .sub { max-width: 640px !important; margin-top: 22px !important; font-size: 22px !important; line-height: 1.5 !important; text-wrap: wrap !important; }
.hero .actions { margin-top: 34px !important; }
.hero .cmd code { height: 58px !important; padding: 0 22px !important; gap: 14px !important; font-size: 23px !important; }
`;

/* At its widest the mark reaches the sentence, so for that picture the scene is a little wider than the frame, which moves the mark right. */
const WIDEST_CSS = `.hero .hero-mark { left: 0 !important; width: 1290px !important; transform: none !important; }`;
const WIDEST = process.argv.includes("--widest");

if (!fs.existsSync(path.join(out, "index.html"))) throw new Error("out/index.html is not there: run `pnpm build` in apps/tandem-next first");

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain" };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = path.join(out, p === "/" ? "index.html" : p);
  if (!file.startsWith(out) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(fs.readFileSync(file));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const pageUrl = `http://127.0.0.1:${server.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-og-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--hide-scrollbars", "--window-size=1200,630", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

try {
  const devtools = await new Promise((ok, fail) => {
    let err = "";
    chrome.stderr.on("data", (d) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(err);
      if (m) ok(m[1]);
    });
    chrome.on("exit", () => fail(new Error(`Chrome ended before it listened: ${err.slice(0, 300)}`)));
  });
  const pages = await (await fetch(`http://${new URL(devtools).host}/json/list`)).json();
  const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) (m.error ? waiting.get(m.id).fail(new Error(m.error.message)) : waiting.get(m.id).ok(m.result)), waiting.delete(m.id);
  };
  const send = (method, params = {}) => new Promise((ok, fail) => (waiting.set(++seq, { ok, fail }), ws.send(JSON.stringify({ id: seq, method, params }))));

  await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false });
  await send("Page.enable");
  const addStyle = `document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = ${JSON.stringify(CSS + (WIDEST ? WIDEST_CSS : ""))}; document.head.append(s); });`;
  await send("Page.addScriptToEvaluateOnNewDocument", { source: addStyle });
  await send("Page.navigate", { url: pageUrl });
  const capture = () => send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1200, height: 630, scale: 1 } });
  let shot;
  if (WIDEST) {
    // The mark's width right now: columns of the canvas holding its colours. Stars are dim grey, so they do not count.
    const WIDTH = `(() => { const c = document.querySelector(".hero-mark canvas"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let lo = c.width, hi = -1;
      for (let x = 0; x < c.width; x++) { let n = 0; for (let y = 0; y < c.height; y++) { const i = (y * c.width + x) * 4; const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]); if (d[i + 3] > 200 && (mx - mn > 50 || mx > 190)) n++; }
        if (n >= 3) { if (x < lo) lo = x; hi = x; } } return hi - lo; })()`;
    await sleep(1500);
    let best = -1;
    const started = Date.now();
    while (Date.now() - started < TURN_MS) {
      const { result } = await send("Runtime.evaluate", { expression: WIDTH, returnByValue: true });
      if (result.value > best) (best = result.value), (shot = await capture()), (bestAt = (Date.now() - started) / 1000);
      await sleep(60);
    }
    console.log(`widest: ${best}px of 1200, ${bestAt.toFixed(1)}s into the turn`);
  } else {
    await sleep(1500 + AT_MS);
    shot = await capture();
  }
  fs.writeFileSync(target, Buffer.from(shot.data, "base64"));
  ws.close();
  console.log(target);
} finally {
  chrome.kill();
  server.close();
  await sleep(300);
  fs.rmSync(profile, { recursive: true, force: true });
}
