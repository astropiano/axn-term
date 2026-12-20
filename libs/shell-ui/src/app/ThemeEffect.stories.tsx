import { useEffect, useRef } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { ThemeEffectCanvas, drawPlow } from './ThemeEffect';
import type { ThemeEffect } from '../themes';

const snow: ThemeEffect = { type: 'snow', density: 2.2, color: '#ffffff', opacity: 0.8, ground: 30, plow: false };
const rain: ThemeEffect = { type: 'rain', density: 1.5, color: '#aecbfa', opacity: 0.35, ground: 0, plow: false };

/**
 * The theme effect layer over a fake window — the canvas is `fixed inset-0`,
 * so it covers the whole story area exactly as it covers the app.
 */
function Scene({ caption, effect, pileSeed }: { caption: string; effect: ThemeEffect; pileSeed?: number }) {
  return (
    <div className="relative h-[420px] w-full overflow-hidden rounded-[var(--radius-lg)] bg-[var(--bg)] outline outline-1 -outline-offset-1 outline-[var(--border)]">
      <div className="absolute left-3 top-2 z-10 text-[11px] text-[var(--text-secondary)]">
        {caption}
      </div>
      <div className="absolute bottom-10 left-6 flex flex-col gap-2">
        <div className="h-14 w-64 rounded-[var(--radius-md)] bg-[var(--raised)] shadow-[0_0_0_1px_var(--hairline)]" />
        <div className="h-14 w-44 rounded-[var(--radius-md)] bg-[var(--raised)] shadow-[0_0_0_1px_var(--hairline)]" />
      </div>
      <ThemeEffectCanvas effect={effect} pileSeed={pileSeed} />
    </div>
  );
}

const meta = {
  title: 'app/ThemeEffect',
  component: Scene,
  parameters: { layout: 'padded' },
} satisfies Meta<typeof Scene>;

export default meta;

/** Just the plow, 4× — beacon caught mid-flash, windrow on the moldboard. */
function PlowTruck() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 540;
    const H = 210;
    el.width = W * dpr;
    el.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const groundY = H - 16;
    // Scraped layer behind the truck, remaining drift ahead.
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(0, H);
    ctx.lineTo(0, groundY);
    for (let x = 0; x <= W; x += 4) {
      const h = x > 400 ? 22 + 3 * Math.sin(x / 9) : 3.5;
      ctx.lineTo(x, H - h);
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fill();

    ctx.save();
    ctx.translate(350, groundY);
    ctx.scale(2.4, 2.4);
    drawPlow(ctx, { x: 0, dir: 1, t: 0.35 }, 0, 16, '#ffffff');
    ctx.restore();
  }, []);

  return (
    <div className="rounded-[var(--radius-lg)] bg-[var(--bg)] p-6 outline outline-1 -outline-offset-1 outline-[var(--border)]">
      <div className="mb-3 text-[11px] text-[var(--text-secondary)]">
        the plow, 2.4× — the Inkscape truck, strobing Blinklicht
      </div>
      <canvas ref={canvas} style={{ width: 540, height: 210 }} />
    </div>
  );
}

export const Truck: StoryObj<typeof meta> = {
  args: { caption: '', effect: snow },
  render: () => <PlowTruck />,
};

/** Snow drifting down; the drift along the bottom edge keeps growing. */
export const SnowPilingUp: StoryObj<typeof meta> = {
  args: { caption: 'snow, ui.effect.ground — the drift accumulates', effect: snow },
};

/**
 * The full cycle: drift starts completely full → the plow sweeps through,
 * flashing its amber beacons, leaves a thin layer, and snow piles up again.
 */
export const SnowPlowPass: StoryObj<typeof meta> = {
  args: {
    caption: 'drift is full — the plow sweeps it down to a thin layer',
    effect: { ...snow, plow: true },
    pileSeed: 0.97,
  },
};

/** Snowfall without a drift — no plow ever comes. */
export const SnowNoGround: StoryObj<typeof meta> = {
  args: {
    caption: 'ui.effect.ground: 0 — plain snowfall',
    effect: { ...snow, ground: 0, plow: true },
  },
};

export const Rain: StoryObj<typeof meta> = {
  args: { caption: 'rain — slanted, no drift', effect: rain },
};
