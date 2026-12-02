"use client";

/* The mark becomes a solid pole with two loose routes carrying small agents
   from the white ring toward the orange goal.
   Continuous geometry is sampled onto a coarse art-pixel grid; the model
   and the five backgrounds share one clock. The canvas leaves
   the page ground transparent. Nothing is measured before mounting.

   One animation driver runs only on screen in a visible tab. Reduced motion
   holds the opening pose, including the background, without requesting frames. */

import { useEffect, useRef } from "react";
import styles from "./SpiralHero.module.css";
import { BACKGROUNDS, createSpiralScene, isSpiralBackground, type SpiralBackground } from "./spiralDraw";

export interface SpiralHeroProps {
  /** a: Cell Vortex, b: Pixel Deck, c: Spring Sparks, d: Dither Halo, e: Quiet Stars. A valid ?bg= wins. */
  background?: SpiralBackground;
  /** Desired centre as a width fraction. Wide scenes clamp it into the right 45%; phones centre it. */
  anchor?: number;
  className?: string;
}

export default function SpiralHero({ background = "e", anchor = 0.5, className }: SpiralHeroProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const elapsedRef = useRef(0);

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!root || !canvas || !ctx) return;

    const scene = createSpiralScene(ctx);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reduced = motion.matches;
    let selected = background;
    let onScreen = false;
    let tabVisible = !document.hidden;
    let disposed = false;
    let sized = false;
    let raf = 0;
    let last: number | null = null;
    let lastPaint = -Infinity;

    const paint = () => {
      if (sized && onScreen && tabVisible && !disposed) {
        scene.draw(reduced ? 0 : elapsedRef.current, selected);
      }
    };

    const tick = (now: number) => {
      raf = 0;
      if (disposed || !onScreen || !tabVisible || reduced || !sized) return;
      // Pausing never catches up, and a slow frame cannot jump the mark ahead.
      if (last !== null) elapsedRef.current += Math.min(now - last, 100) / 1000;
      last = now;
      // Pixel steps need at most 30 draws a second, even on a fast display.
      if (now - lastPaint >= 1000 / 30) {
        paint();
        lastPaint = now;
      }
      raf = requestAnimationFrame(tick);
    };

    const sync = () => {
      if (disposed) return;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      last = null;
      lastPaint = -Infinity;
      paint();
      if (sized && onScreen && tabVisible && !reduced) raf = requestAnimationFrame(tick);
    };

    const layout = () => {
      if (disposed) return;
      const dpr = window.devicePixelRatio || 1;
      const box = root.getBoundingClientRect();
      const width = Math.round(box.width * dpr);
      const height = Math.round(box.height * dpr);
      sized = width > 0 && height > 0;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      // The CSS box maps the integer backing store directly onto device pixels.
      canvas.style.width = `${width / dpr}px`;
      canvas.style.height = `${height / dpr}px`;
      scene.resize(width, height, dpr, anchor);
      sync();
    };

    const readBackground = () => {
      const query = new URLSearchParams(window.location.search).get("bg");
      selected = isSpiralBackground(query) ? query : background;
      root.dataset.background = selected;
      root.dataset.backgroundName = BACKGROUNDS[selected];
      paint();
    };
    const onVisibility = () => {
      tabVisible = !document.hidden;
      sync();
    };
    const onMotion = () => {
      reduced = motion.matches;
      sync();
    };

    const resize = new ResizeObserver(layout);
    const intersection = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? false;
      sync();
    });

    // Moving between monitors can change the ratio without changing the box.
    let resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const onResolution = () => {
      resolution.removeEventListener("change", onResolution);
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      resolution.addEventListener("change", onResolution);
      layout();
    };

    readBackground();
    layout();
    resize.observe(root);
    intersection.observe(root);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("resize", layout);
    window.addEventListener("popstate", readBackground);
    motion.addEventListener("change", onMotion);
    resolution.addEventListener("change", onResolution);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      resize.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", layout);
      window.removeEventListener("popstate", readBackground);
      motion.removeEventListener("change", onMotion);
      resolution.removeEventListener("change", onResolution);
    };
  }, [background, anchor]);

  return (
    <div ref={rootRef} className={[styles.root, className].filter(Boolean).join(" ")}>
      <canvas ref={canvasRef} className={styles.canvas} aria-hidden="true" />
    </div>
  );
}
