"use client";

/* TerminalHero — an agent session and the Tandem pane, as one terminal split.

   The pane half is not a drawing of the pane. scripts/hero-frames.mts runs
   the pane's own renderer (apps/mcp-gateway/src/pane) over one epic's life,
   lays it beside a session transcript (the owner types `/tdm`, the pane slides
   in, they take the suggested rules, ask for the work, and the orchestrator
   starts its workers) and writes
   the screen to frames/*.json, at three widths; this plays those frames on a
   canvas (termDraw.ts). When the pane's look changes, run the script again and
   the page follows.

   One rAF driver advances a clock only while the window is on screen, the tab
   is visible and it is not paused. Only the rows that changed are drawn again,
   plus the rows with a spinner, 8 times a second. The steps under the window
   are the same clock read as four moments: the one playing is marked, and
   choosing one moves the clock there. */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./TerminalHero.module.css";
import { drawRow, frameAt, metricsFor, type FrameSet, type Metrics } from "./termDraw";

export interface HeroStep {
  title: string;
  body: ReactNode;
}

type SizeName = "wide" | "mid" | "narrow";

const LOADERS: Record<SizeName, () => Promise<FrameSet>> = {
  wide: () => import("./frames/wide.json").then((m) => m.default as unknown as FrameSet),
  mid: () => import("./frames/mid.json").then((m) => m.default as unknown as FrameSet),
  narrow: () => import("./frames/narrow.json").then((m) => m.default as unknown as FrameSet),
};
const loaded = new Map<SizeName, Promise<FrameSet>>();
const load = (size: SizeName) => {
  let p = loaded.get(size);
  if (!p) loaded.set(size, (p = LOADERS[size]()));
  return p;
};

/** The frame set for a screen this wide (CSS px): the widest whose cells stay about 6.5px or more, so the
    text stays readable. The same numbers size the placeholder in the stylesheet. */
const sizeFor = (width: number): SizeName => (width >= 1000 ? "wide" : width >= 600 ? "mid" : "narrow");

const SPIN_MS = 125;
/** The recording plays a little slower than it was generated, so each change can be read. */
const RATE = 0.75;

export default function TerminalHero({ steps }: { steps: HeroStep[] }) {
  const rootRef = useRef<HTMLDivElement>(null);
  /** The canvas's box: the screen without its padding. Its width picks the frame set and sizes the cells. */
  const fitRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [size, setSize] = useState<SizeName | null>(null);
  const [ready, setReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [phase, setPhase] = useState(-1);

  const setRef = useRef<FrameSet | null>(null);
  const metricsRef = useRef<Metrics | null>(null);
  const shownRef = useRef<Int32Array>(new Int32Array(0));
  const spinRowsRef = useRef<Set<number>>(new Set());
  const spinRef = useRef(-1);
  const elapsedRef = useRef(0);
  const pausedRef = useRef(false);
  const phaseRef = useRef(-1);
  /** Reduced motion: hold the still frame until the visitor presses play. */
  const stillRef = useRef(false);

  /* ---- drawing ------------------------------------------------------- */

  const paint = useCallback(() => {
    const set = setRef.current;
    const m = metricsRef.current;
    const ctx = canvasRef.current?.getContext("2d");
    if (!set || !m || !ctx) return;
    const frame = set.frames[frameAt(set, elapsedRef.current)];
    const spin = Math.floor(performance.now() / SPIN_MS);
    const turned = spin !== spinRef.current;
    spinRef.current = spin;
    const shown = shownRef.current;
    for (let row = 0; row < set.rows; row++) {
      const id = frame.l[row] ?? -1;
      const spinning = spinRowsRef.current.has(row);
      if (shown[row] === id && !(spinning && turned)) continue;
      shown[row] = id;
      if (drawRow(ctx, set, id, row, m, spin)) spinRowsRef.current.add(row);
      else if (spinning) spinRowsRef.current.delete(row);
    }
    let now = -1;
    for (let i = 0; i < set.phases.length; i++) if (elapsedRef.current >= set.phases[i]) now = i;
    if (now !== phaseRef.current) {
      phaseRef.current = now;
      setPhase(now);
    }
  }, []);

  /** Size the canvas for the window's width, in whole device pixels, and draw every row again. */
  const layout = useCallback(() => {
    const set = setRef.current;
    const canvas = canvasRef.current;
    const fit = fitRef.current;
    const ctx = canvas?.getContext("2d");
    if (!set || !canvas || !fit || !ctx) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const family = getComputedStyle(canvas).fontFamily || "monospace";
    const m = metricsFor(ctx, fit.clientWidth, set.cols, dpr, family);
    metricsRef.current = m;
    const w = m.cw * set.cols;
    const h = m.ch * set.rows;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    } else ctx.clearRect(0, 0, w, h);
    canvas.style.width = `${w / dpr}px`;
    canvas.style.height = `${h / dpr}px`;
    shownRef.current = new Int32Array(set.rows).fill(-2);
    spinRowsRef.current = new Set();
    paint();
  }, [paint]);

  /* ---- which frame set, and its data --------------------------------- */

  useEffect(() => {
    const fit = fitRef.current;
    if (!fit) return;
    const ro = new ResizeObserver(() => {
      setSize(sizeFor(fit.clientWidth));
      layout();
    });
    ro.observe(fit);
    return () => ro.disconnect();
  }, [layout]);

  useEffect(() => {
    if (!size) return;
    let live = true;
    load(size).then((set) => {
      if (!live) return;
      if (!setRef.current && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        stillRef.current = true;
        pausedRef.current = true;
        setPaused(true);
      }
      setRef.current = set;
      if (stillRef.current) elapsedRef.current = set.still;
      layout();
      setReady(true);
      // The first draw may have used a fallback font: draw again once the page's own are in.
      const canvas = canvasRef.current;
      const family = canvas ? getComputedStyle(canvas).fontFamily : "";
      if (family && document.fonts?.load) {
        Promise.all([document.fonts.load(`400 14px ${family}`), document.fonts.load(`700 14px ${family}`)]).then(
          () => live && layout(),
          () => {},
        );
      }
    });
    return () => {
      live = false;
    };
  }, [size, layout]);

  /* ---- the clock ----------------------------------------------------- */

  useEffect(() => {
    if (!ready || paused) return;
    let raf = 0;
    let last: number | null = null;
    let onScreen = true;
    let tabVisible = !document.hidden;
    let running = false;

    const tick = (now: number) => {
      const set = setRef.current;
      if (set) {
        if (last != null) elapsedRef.current += Math.min(now - last, 120) * RATE; // never "catch up" after a stall
        if (elapsedRef.current >= set.end) elapsedRef.current = 0;
        paint();
      }
      last = now;
      raf = requestAnimationFrame(tick);
    };
    const sync = () => {
      const should = onScreen && tabVisible;
      if (should && !running) {
        running = true;
        last = null;
        raf = requestAnimationFrame(tick);
      } else if (!should && running) {
        running = false;
        cancelAnimationFrame(raf);
      }
    };
    const io = new IntersectionObserver(
      ([entry]) => {
        onScreen = entry.isIntersecting;
        sync();
      },
      { threshold: 0.05 },
    );
    if (rootRef.current) io.observe(rootRef.current);
    const onVis = () => {
      tabVisible = !document.hidden;
      sync();
    };
    document.addEventListener("visibilitychange", onVis);
    sync();
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      cancelAnimationFrame(raf);
    };
  }, [ready, paused, paint]);

  const toggle = () => {
    stillRef.current = false;
    pausedRef.current = !pausedRef.current;
    setPaused(pausedRef.current);
  };

  const seek = (i: number) => {
    const set = setRef.current;
    if (!set) return;
    stillRef.current = false;
    // A beat past the step's start, so its first change is already on screen.
    elapsedRef.current = Math.min(set.end - 1, set.phases[i] + 300);
    paint();
  };

  return (
    <div ref={rootRef} className={styles.root}>
      <div className={styles.window}>
        <div className={styles.bar}>
          <span className={styles.barMark} aria-hidden="true">
            <svg viewBox="0 0 30 12" width="30" height="12">
              <circle cx="5" cy="6" r="3.4" fill="none" stroke="#e7e7ea" strokeWidth="1.5" />
              <line x1="12" y1="10.5" x2="18" y2="1.5" stroke="#26a69a" strokeWidth="1.5" strokeLinecap="round" />
              <circle cx="25" cy="6" r="4" fill="#e07a54" />
            </svg>
          </span>
          <span className={styles.barTitle} aria-hidden="true">
            ~/work/shop <span className={styles.barDim}>· claude · tdm</span>
          </span>
          <button type="button" className={styles.ctl} onClick={toggle} disabled={!ready} aria-label={paused ? "Play the recording" : "Pause the recording"}>
            {paused ? "play" : "pause"}
          </button>
        </div>
        <div
          className={styles.screen}
          role="img"
          aria-label="A recording of a terminal split in two: a Claude Code session, and the Tandem pane beside it. The owner types /tdm and the pane slides in. Under Rules it lists three rules suggested from the stack the repo already uses: one datastore, one test runner, one UI framework. The owner saves each with a, then y. They ask Claude to build refunds with Tandem, with Codex on the webhooks. Claude files an epic called Refunds with 8 tickets, approved as filed. The pane shows its state machine for a few seconds: paid, requested, then refunded or failed, with a retry. Claude then starts three subagents and launches a Codex worker. Each appears as a card in the pane's Fleet, claims a ticket, reports progress and completes it with a commit hash. One worker's commit adds Redis: the datastore rule parks that ticket and a question appears under Waiting, while the other workers keep going. The owner presses capital N, which refuses the landing and saves the refusal as a rule (lowercase n would refuse this landing only and save nothing). The worker redoes the work and the ticket lands. The Board fills until 8 of 8 are done. Ticket names, agent names and hashes are made up."
        >
          <div ref={fitRef} className={styles.fit}>
            <canvas ref={canvasRef} className={ready ? styles.canvasOn : styles.canvas} />
          </div>
        </div>
      </div>

      <ol className={styles.steps}>
        {steps.map((s, i) => (
          <li key={s.title} className={i === phase ? styles.stepOn : styles.step} aria-current={i === phase ? "step" : undefined}>
            <button type="button" className={styles.stepHead} onClick={() => seek(i)} disabled={!ready}>
              <span className={styles.stepMark} aria-hidden="true">
                {i === phase ? "▸" : i + 1}
              </span>
              <span className={styles.stepTitle}>{s.title}</span>
            </button>
            <p className={styles.stepBody}>{s.body}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
