import { useEffect, useRef, useState } from 'react';
import { THEME_EFFECT_ATTR, parseThemeEffect, type ThemeEffect as Effect } from '../themes';

interface Particle {
  x: number;
  y: number;
  r: number; // radius (snow) / length scale (rain)
  v: number; // fall speed, px/s
  phase: number; // sway phase (snow)
}

function spawn(effect: Effect, w: number, h: number, anywhere: boolean): Particle {
  const rain = effect.type === 'rain';
  return {
    x: Math.random() * (w + 80) - 40,
    y: anywhere ? Math.random() * h : -20 - Math.random() * 40,
    r: rain ? 0.6 + Math.random() * 0.6 : 0.8 + Math.random() * 2.2,
    v: rain ? 700 + Math.random() * 500 : 25 + Math.random() * 55,
    phase: Math.random() * Math.PI * 2,
  };
}

/**
 * Falling snow or rain painted over the window, driven by the active
 * theme's `ui.effect`. Purely decorative: ignores the pointer, stops under
 * `prefers-reduced-motion`, and idles while the window is hidden.
 */
export function ThemeEffect() {
  const [effect, setEffect] = useState<Effect | undefined>(() =>
    parseThemeEffect(document.documentElement.getAttribute(THEME_EFFECT_ATTR)),
  );
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    const read = () => setEffect(parseThemeEffect(root.getAttribute(THEME_EFFECT_ATTR)));
    const mo = new MutationObserver(read);
    mo.observe(root, { attributes: true, attributeFilter: [THEME_EFFECT_ATTR] });
    return () => mo.disconnect();
  }, []);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!effect || !el || !ctx) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let w = 0;
    let h = 0;
    let parts: Particle[] = [];
    const resize = () => {
      w = window.innerWidth;
      h = window.innerHeight;
      el.width = w * dpr;
      el.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.min(600, Math.round(((w * h) / 10000) * effect.density));
      while (parts.length < count) parts.push(spawn(effect, w, h, true));
      parts.length = Math.min(parts.length, count);
    };
    resize();
    window.addEventListener('resize', resize);

    const rain = effect.type === 'rain';
    const wind = rain ? 120 : 0; // rain slants; snow sways instead
    let last = performance.now();
    let raf = 0;
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      ctx.clearRect(0, 0, w, h);
      ctx.globalAlpha = effect.opacity;
      ctx.fillStyle = effect.color;
      ctx.strokeStyle = effect.color;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        p.y += p.v * dt;
        if (rain) {
          p.x += wind * dt;
          ctx.lineWidth = p.r;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - (wind / p.v) * 14, p.y - 14);
          ctx.stroke();
        } else {
          p.phase += dt * 0.8;
          p.x += Math.sin(p.phase) * 14 * dt;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
        if (p.y > h + 20 || p.x > w + 60) parts[i] = spawn(effect, w, h, false);
      }
    };
    const start = () => {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };
    const onVisibility = () => {
      cancelAnimationFrame(raf);
      if (!document.hidden) start();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) start();

    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', resize);
      ctx.clearRect(0, 0, w, h);
    };
  }, [effect]);

  if (!effect) return null;
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[5] h-full w-full"
    />
  );
}
