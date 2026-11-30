import { useEffect, useRef } from "react";

/** What the blob is showing. Each has its colours and its way of moving. */
export type Mood = "connecting" | "listening" | "thinking" | "working" | "speaking" | "approval" | "muted" | "error";

/** Theme colours (styles.css), so the blob matches the status badge in light and dark. */
const PALETTES: Record<Mood, [string, string, string]> = {
  connecting: ["--s-idle", "--line", "--muted"],
  listening: ["--s-listening", "--s-transcribing", "--focus"],
  thinking: ["--s-thinking", "--focus", "--s-speaking"],
  working: ["--s-browser-working", "--s-thinking", "--s-transcribing"],
  speaking: ["--s-speaking", "--s-thinking", "--focus"],
  approval: ["--s-interrupted", "--warn-line", "--s-speaking"],
  muted: ["--s-idle", "--line", "--muted"],
  error: ["--s-error", "--s-idle", "--line"],
};

/** follow: whose voice shapes it. spin: turns per second, roughly. wobble: movement of its own. pulse: breathing. */
const MOTION: Record<Mood, { follow: "input" | "output" | null; spin: number; wobble: number; pulse: number }> = {
  connecting: { follow: null, spin: 0.15, wobble: 0.025, pulse: 0.05 },
  listening: { follow: "input", spin: 0.25, wobble: 0.035, pulse: 0.02 },
  thinking: { follow: null, spin: 0.9, wobble: 0.07, pulse: 0.03 },
  working: { follow: null, spin: 1.4, wobble: 0.08, pulse: 0.02 },
  speaking: { follow: "output", spin: 0.35, wobble: 0.035, pulse: 0 },
  approval: { follow: null, spin: 0.2, wobble: 0.03, pulse: 0.06 },
  muted: { follow: null, spin: 0.08, wobble: 0.012, pulse: 0.015 },
  error: { follow: null, spin: 0, wobble: 0, pulse: 0 },
};

type RGB = [number, number, number];

function parse(color: string): RGB {
  const hex = color.trim().replace(/^#/, "");
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const n = Number.parseInt(full, 16);
  return full.length === 6 && Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [128, 128, 128];
}

const rgba = ([r, g, b]: RGB, a: number) => `rgba(${r | 0}, ${g | 0}, ${b | 0}, ${a})`;
const mix = (from: RGB, to: RGB, k: number): RGB => [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k, from[2] + (to[2] - from[2]) * k];

const WHITE: RGB = [255, 255, 255];

const palette = (mood: Mood): RGB[] => {
  const style = getComputedStyle(document.documentElement);
  // The light theme's status colours are dark enough for text; a large shape needs them softer.
  const soften = document.documentElement.dataset.theme === "dark" ? 0 : 0.35;
  return PALETTES[mood].map((name) => mix(parse(style.getPropertyValue(name)), WHITE, soften));
};

/** A closed, softly deformed circle. */
function shape(cx: number, cy: number, radius: number, turn: number, amount: number, t: number, layer: number): Path2D {
  const path = new Path2D();
  const points = 120;
  for (let k = 0; k <= points; k++) {
    const a = (k / points) * Math.PI * 2;
    const wave = 0.55 * Math.sin(3 * a + t * 1.7 + layer) + 0.3 * Math.sin(5 * a - t * 2.3 + layer * 1.3) + 0.15 * Math.sin(7 * a + t * 3.1 + layer * 0.7);
    const r = radius * (1 + amount * wave);
    const x = cx + r * Math.cos(a + turn);
    const y = cy + r * Math.sin(a + turn);
    if (k === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  }
  path.closePath();
  return path;
}

/** VoiceMate's voice mode centrepiece. Decorative: the words beside it say what it shows. */
export function Blob({ mood, levels }: { mood: Mood; levels: () => { input: number; output: number } }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const moodRef = useRef(mood);
  const levelsRef = useRef(levels);
  useEffect(() => {
    moodRef.current = mood;
  }, [mood]);
  useEffect(() => {
    levelsRef.current = levels;
  }, [levels]);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");

    let colors = palette(moodRef.current);
    let target = colors;
    let shown: Mood = moodRef.current;
    let themeChanged = false;
    let energy = 0;
    let turn = 0;
    let last = performance.now();
    let frame = 0;
    let settled = false;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      el.width = Math.round(el.clientWidth * dpr);
      el.height = Math.round(el.clientHeight * dpr);
      settled = false;
    };
    const sizes = new ResizeObserver(resize);
    sizes.observe(el);
    resize();
    // The theme switch changes every colour.
    const theme = new MutationObserver(() => {
      themeChanged = true;
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      const m = moodRef.current;
      const still = reduce.matches;
      if (m !== shown || themeChanged) {
        target = palette(m);
        shown = m;
        themeChanged = false;
        settled = false;
      }
      // Reduced motion: draw only when something changed, and never move.
      if (still && settled) return;

      colors = colors.map((c, i) => mix(c, target[i]!, still ? 1 : Math.min(1, dt * 4)));
      const motion = MOTION[m];
      const level = motion.follow ? Math.min(1, levelsRef.current()[motion.follow] * 1.8) : 0;
      // Quick to rise with a voice, slower to fall back, as a meter is.
      energy += (level - energy) * Math.min(1, dt * (level > energy ? 22 : 6));
      if (still) energy = 0;
      turn += dt * motion.spin * (1 + energy);
      const t = still ? 0 : now / 1000;

      const W = el.width;
      const H = el.height;
      ctx.clearRect(0, 0, W, H);
      if (!W || !H) return;
      const cx = W / 2;
      const cy = H / 2;
      const base = Math.min(W, H) * 0.3;
      const breathe = still ? 0 : Math.sin(t * 1.8) * motion.pulse;
      const radius = base * (1 + breathe + energy * 0.24);
      const [c0, c1, c2] = colors as [RGB, RGB, RGB];

      for (let layer = 0; layer < 3; layer++) {
        const amount = still ? 0 : (motion.wobble + energy * 0.14) * (1 - layer * 0.22);
        const direction = layer % 2 ? -1 : 1;
        const path = shape(cx, cy, radius * (1 - layer * 0.07), turn * direction * (1 + layer * 0.35) + layer * 2.1, amount, t, layer);
        const angle = turn * 0.6 + layer * 1.9;
        const dx = Math.cos(angle) * radius;
        const dy = Math.sin(angle) * radius;
        const fill = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
        const [from, to] = layer === 0 ? [c0, c1] : layer === 1 ? [c1, c2] : [c2, c0];
        fill.addColorStop(0, rgba(from, 1));
        fill.addColorStop(1, rgba(to, 1));
        ctx.save();
        ctx.globalAlpha = layer === 0 ? 0.95 : 0.5;
        if (layer === 0) {
          ctx.shadowColor = rgba(c0, 0.55);
          ctx.shadowBlur = base * (0.3 + energy * 0.35);
        }
        ctx.fillStyle = fill;
        ctx.fill(path);
        ctx.restore();
      }

      // A soft light from the top left gives it depth.
      const light = ctx.createRadialGradient(cx - radius * 0.35, cy - radius * 0.45, 0, cx - radius * 0.35, cy - radius * 0.45, radius * 1.1);
      light.addColorStop(0, "rgba(255, 255, 255, 0.38)");
      light.addColorStop(1, "rgba(255, 255, 255, 0)");
      ctx.fillStyle = light;
      ctx.beginPath();
      ctx.arc(cx, cy, radius * 0.98, 0, Math.PI * 2);
      ctx.fill();

      settled = colors.every((c, i) => c.every((v, j) => Math.abs(v - target[i]![j]!) < 0.5));
    };
    frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      theme.disconnect();
    };
  }, []);

  return <canvas ref={canvas} className="blob" aria-hidden="true" />;
}
