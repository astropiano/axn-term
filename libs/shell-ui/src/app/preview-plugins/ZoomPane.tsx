import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Scan, ZoomIn, ZoomOut } from 'lucide-react';

export interface Size {
  w: number;
  h: number;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 20;
const STEP = 1.25;
const PAD = 16;

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** Scale that fits `natural` into `box`, never enlarging past 1:1. */
export function fitZoom(natural: Size, box: Size): number {
  if (natural.w <= 0 || natural.h <= 0 || box.w <= 0 || box.h <= 0) return 1;
  return Math.min(1, box.w / natural.w, box.h / natural.h);
}

/**
 * Natural size of an SVG element: its viewBox, else numeric width/height
 * attributes, else its rendered box.
 */
export function svgNaturalSize(svg: SVGSVGElement): Size | null {
  const vb = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0) return { w: vb[2], h: vb[3] };
  const w = parseFloat(svg.getAttribute('width') ?? '');
  const h = parseFloat(svg.getAttribute('height') ?? '');
  if (w > 0 && h > 0 && !/%/.test(svg.getAttribute('width') ?? '')) return { w, h };
  const r = svg.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { w: r.width, h: r.height } : null;
}

/**
 * Zoom/pan surface for one picture (image, SVG, diagram). Starts fitted to
 * the pane and keeps fitting on resize until the user zooms; then
 * ⌘/Ctrl + wheel or a trackpad pinch zooms around the pointer, dragging
 * pans, `+`/`-`/`0` work while it has focus, and the corner controls offer
 * −, fit and +. `children` gets the displayed size (null until `natural` is
 * known — render the content anyway, it is kept invisible meanwhile).
 */
export function ZoomPane({
  natural,
  children,
}: {
  natural: Size | null;
  children: (size: Size | null) => ReactNode;
}) {
  const { t } = useLingui();
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Size>({ w: 0, h: 0 });
  const [zoom, setZoom] = useState<number | 'fit'>('fit');
  // Pointer position (in the pane) to keep still across the next zoom.
  const anchor = useRef<{ x: number; y: number; rx: number; ry: number } | null>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth - 2 * PAD, h: el.clientHeight - 2 * PAD });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = natural ? fitZoom(natural, box) : 1;
  const scale = zoom === 'fit' ? fit : zoom;
  const shown = natural ? { w: natural.w * scale, h: natural.h * scale } : null;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const zoomTo = useCallback(
    (next: number, at?: { x: number; y: number }) => {
      const el = ref.current;
      if (el) {
        const x = at?.x ?? el.clientWidth / 2;
        const y = at?.y ?? el.clientHeight / 2;
        anchor.current = {
          x,
          y,
          rx: (el.scrollLeft + x) / Math.max(1, el.scrollWidth),
          ry: (el.scrollTop + y) / Math.max(1, el.scrollHeight),
        };
      }
      setZoom(clampZoom(next));
    },
    [],
  );

  // Keep the anchored point under the pointer once the new size is laid out.
  useLayoutEffect(() => {
    const el = ref.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = null;
    el.scrollLeft = a.rx * el.scrollWidth - a.x;
    el.scrollTop = a.ry * el.scrollHeight - a.y;
  }, [scale]);

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomTo(scaleRef.current * Math.exp(-e.deltaY * 0.01), { x: e.clientX - r.left, y: e.clientY - r.top });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  const percent = `${Math.round(scale * 100)}%`;
  const btn =
    'flex h-6 w-6 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]';

  return (
    <div className="relative h-full w-full">
      <div
        ref={ref}
        tabIndex={0}
        data-testid="zoom-pane"
        className={`h-full w-full overflow-auto outline-none ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === '+' || e.key === '=') zoomTo(scale * STEP);
          else if (e.key === '-') zoomTo(scale / STEP);
          else if (e.key === '0') setZoom('fit');
          else return;
          e.preventDefault();
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const el = ref.current!;
          drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
          el.setPointerCapture?.(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d) return;
          const el = ref.current!;
          el.scrollLeft = d.left - (e.clientX - d.x);
          el.scrollTop = d.top - (e.clientY - d.y);
        }}
        onPointerUp={() => {
          drag.current = null;
          setDragging(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDragging(false);
        }}
      >
        <div
          className="flex items-center justify-center"
          style={{
            minWidth: '100%',
            minHeight: '100%',
            width: shown ? shown.w + 2 * PAD : undefined,
            height: shown ? shown.h + 2 * PAD : undefined,
            padding: PAD,
            boxSizing: 'border-box',
          }}
        >
          <div
            className="shrink-0"
            style={shown ? { width: shown.w, height: shown.h } : { visibility: 'hidden' }}
          >
            {children(shown)}
          </div>
        </div>
      </div>
      {natural && (
        <div className="absolute bottom-2 right-2 flex items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--elevated)] p-0.5 shadow-[0_0_0_1px_var(--hairline),0_4px_12px_rgba(0,0,0,0.18)]">
          <button type="button" className={btn} onClick={() => zoomTo(scale / STEP)} data-tip={t`Zoom out (−)`} aria-label={t`Zoom out`}>
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className="h-6 min-w-12 rounded-[var(--radius-sm)] px-1 text-[11px] tabular-nums text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]"
            onClick={() => zoomTo(1)}
            data-tip={t`Actual size`}
          >
            {percent}
          </button>
          <button type="button" className={btn} onClick={() => zoomTo(scale * STEP)} data-tip={t`Zoom in (+)`} aria-label={t`Zoom in`}>
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            className={zoom === 'fit' ? `${btn} bg-[var(--fill-2)] text-[var(--text-primary)]` : btn}
            onClick={() => setZoom('fit')}
            data-tip={t`Fit to view (0)`}
            aria-label={t`Fit to view`}
          >
            <Scan className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * An SVG picture in a `ZoomPane`: `fill` writes the markup into the host
 * element (sanitized SVG, a mermaid render); the pane then measures it.
 */
export function SvgZoom({
  fill,
  className,
}: {
  /** Fill `el`; re-run whenever the function identity changes. */
  fill: (el: HTMLElement) => Promise<void> | void;
  className?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<Size | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let live = true;
    setNatural(null);
    void Promise.resolve(fill(el)).then(() => {
      if (!live) return;
      const svg = el.querySelector('svg');
      // No SVG (a mermaid error note): zoom the laid-out text instead.
      const size = svg ? svgNaturalSize(svg) : null;
      setNatural(size ?? { w: Math.max(el.scrollWidth, 320), h: Math.max(el.scrollHeight, 120) });
    });
    return () => {
      live = false;
    };
  }, [fill]);

  return (
    <ZoomPane natural={natural}>
      {() => (
        <div
          ref={host}
          className={`axn-zoom-svg h-full w-full ${className ?? ''}`}
          style={{ position: 'relative', contain: 'paint', isolation: 'isolate' }}
        />
      )}
    </ZoomPane>
  );
}
