import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight, Scaling, ZoomIn, ZoomOut } from 'lucide-react';
import { extensionMatcher } from './plugin';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { IconButton } from '../IconButton';
import './pdf.css';

type Pdfjs = typeof import('pdfjs-dist');
type PdfDocument = Awaited<ReturnType<Pdfjs['getDocument']>['promise']>;
type PdfPage = Awaited<ReturnType<PdfDocument['getPage']>>;

let pdfjsPromise: Promise<Pdfjs> | null = null;
/** pdf.js is heavy (~1.3 MB lib + worker) — load it only for real PDFs. */
function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  });
  return pdfjsPromise;
}

interface PageDims {
  w: number;
  h: number;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const STEP = 1.25;
/** Horizontal room left around the page when fitting to width. */
const PAGE_PAD = 32;

const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/**
 * One page slot in the scroll list. Sized to its page at the current zoom so
 * the scroller lays out before (and while) it renders; the canvas + text layer
 * only render while the slot is near the viewport, and are torn down when it
 * scrolls far away so a long document never holds hundreds of bitmaps.
 */
function PdfPageView({
  doc,
  page,
  dims,
  effective,
  scrollRoot,
  setSlot,
}: {
  doc: PdfDocument;
  page: number;
  dims: PageDims;
  effective: number;
  scrollRoot: HTMLDivElement | null;
  setSlot: (page: number, el: HTMLDivElement | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setSlot(page, ref.current);
    return () => setSlot(page, null);
  }, [page, setSlot]);

  useEffect(() => {
    const node = ref.current;
    if (!node || !scrollRoot) return;
    const obs = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), {
      root: scrollRoot,
      rootMargin: '150% 0px',
    });
    obs.observe(node);
    return () => obs.disconnect();
  }, [scrollRoot]);

  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    const layer = layerRef.current;
    if (!canvas || !layer) return;
    let cancelled = false;
    let task: ReturnType<PdfPage['render']> | null = null;
    let textLayer: InstanceType<Pdfjs['TextLayer']> | null = null;
    doc
      .getPage(page)
      .then(async (pdfPage) => {
        if (cancelled) return;
        const viewport = pdfPage.getViewport({ scale: effective });
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(viewport.width * dpr);
        canvas.height = Math.round(viewport.height * dpr);
        task = pdfPage.render({ canvas, viewport });
        task.promise.catch(() => {
          // Cancellation throws RenderingCancelledException on nav/zoom.
        });
        const pdfjs = await loadPdfjs();
        if (cancelled) return;
        layer.replaceChildren();
        layer.style.setProperty('--total-scale-factor', String(effective));
        textLayer = new pdfjs.TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container: layer,
          viewport,
        });
        textLayer.render().catch(() => {
          // Rejects when a newer render superseded this one.
        });
      })
      .catch((e) => {
        if (!cancelled) setErr(String(e));
      });
    return () => {
      cancelled = true;
      task?.cancel();
      textLayer?.cancel();
      canvas.width = 0;
      layer.replaceChildren();
    };
  }, [doc, page, effective, visible]);

  return (
    <div
      ref={ref}
      className="axn-pdf relative shrink-0 rounded-[var(--radius-sm)] bg-white shadow-[var(--shadow-pop)]"
      style={{ width: dims.w * effective, height: dims.h * effective }}
    >
      <canvas ref={canvasRef} className="block h-full w-full" />
      <div ref={layerRef} className="textLayer" />
      {err && <div className="absolute inset-0 overflow-hidden p-2 text-xs text-[var(--red)]">{err}</div>}
    </div>
  );
}

function PdfPreview({ ctx }: { ctx: FilePreviewContext }) {
  const { t } = useLingui();
  const [doc, setDoc] = useState<PdfDocument | null>(null);
  const [dims, setDims] = useState<PageDims[] | null>(null);
  const [pageNum, setPageNum] = useState(1);
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const [scale, setScale] = useState(1);
  // Fit-width is the default zoom; any explicit zoom turns it off.
  const [fitWidth, setFitWidth] = useState(true);
  const [, setResizeTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const slots = useRef<(HTMLDivElement | null)[]>([]);
  const scrollRaf = useRef(0);
  const anchor = useRef<{ x: number; y: number; rx: number; ry: number } | null>(null);
  // PreviewView recreates ctx on visibility/plugin-settings churn; the
  // document identity is resolvedPath — re-parse only when the file changes.
  const docPath = ctx.resolvedPath;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  useEffect(() => {
    let live = true;
    let loading: ReturnType<Pdfjs['getDocument']> | undefined;
    ctxRef.current
      .readBytes()
      .then((data) =>
        loadPdfjs().then((pdfjs) => {
          loading = pdfjs.getDocument({ data });
          return loading.promise;
        }),
      )
      .then(async (d) => {
        // Page dims up front so the scroll list lays out before pages render.
        const viewports = await Promise.all(
          Array.from({ length: d.numPages }, (_, i) =>
            d.getPage(i + 1).then((p) => p.getViewport({ scale: 1 })),
          ),
        );
        if (!live) {
          void loading?.destroy();
          return;
        }
        setDoc(d);
        setDims(viewports.map((v) => ({ w: v.width, h: v.height })));
        setPageNum(1);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
      void loading?.destroy();
    };
  }, [docPath]);

  // Zoom/percent readouts depend on the scroller's width.
  useEffect(() => {
    const el = scrollRoot;
    if (!el) return;
    const obs = new ResizeObserver(() => setResizeTick((n) => n + 1));
    obs.observe(el);
    return () => obs.disconnect();
  }, [scrollRoot]);

  const hostW = scrollRoot?.clientWidth ?? 0;
  const effectiveFor = useCallback(
    (d: PageDims | undefined) =>
      fitWidth && d && hostW > 0 ? clampZoom((hostW - PAGE_PAD) / d.w) : scale,
    [fitWidth, hostW, scale],
  );

  const zoomBy = useCallback(
    (factor: number, at?: { x: number; y: number }) => {
      const el = scrollRoot;
      if (!el || !dims?.length) return;
      const cur = effectiveFor(dims[Math.min(pageNum, dims.length) - 1]);
      if (at) {
        const r = el.getBoundingClientRect();
        const ax = at.x - r.left;
        const ay = at.y - r.top;
        anchor.current = {
          x: ax,
          y: ay,
          rx: (el.scrollLeft + ax) / el.scrollWidth,
          ry: (el.scrollTop + ay) / el.scrollHeight,
        };
      }
      setFitWidth(false);
      setScale(clampZoom(cur * factor));
    },
    [scrollRoot, dims, pageNum, effectiveFor],
  );

  // Keep the wheel/pinch anchor point still across the zoom (ZoomPane idiom).
  useLayoutEffect(() => {
    const a = anchor.current;
    const el = scrollRoot;
    anchor.current = null;
    if (!a || !el) return;
    el.scrollLeft = a.rx * el.scrollWidth - a.x;
    el.scrollTop = a.ry * el.scrollHeight - a.y;
  }, [scale, fitWidth, scrollRoot]);

  // ⌘/Ctrl + wheel or a trackpad pinch zooms around the pointer.
  useEffect(() => {
    const el = scrollRoot;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoomBy(Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scrollRoot, zoomBy]);

  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), []);

  const setSlot = useCallback((page: number, el: HTMLDivElement | null) => {
    slots.current[page - 1] = el;
  }, []);

  const onScroll = () => {
    const el = scrollRoot;
    if (!el || scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const mid = el.scrollTop + el.clientHeight / 2;
      let best = 1;
      let bestD = Infinity;
      slots.current.forEach((slot, i) => {
        if (!slot) return;
        const d = Math.abs(slot.offsetTop + slot.offsetHeight / 2 - mid);
        if (d < bestD) {
          bestD = d;
          best = i + 1;
        }
      });
      setPageNum((prev) => (prev === best ? prev : best));
    });
  };

  const jump = (n: number) => {
    const p = Math.min(dims?.length ?? 1, Math.max(1, n));
    setPageNum(p);
    slots.current[p - 1]?.scrollIntoView({ block: 'start' });
  };

  const commitPageDraft = () => {
    if (pageDraft) {
      const n = parseInt(pageDraft, 10);
      if (!Number.isNaN(n)) jump(n);
    }
    setPageDraft(null);
  };

  const zoomAtCenter = (factor: number) => {
    const r = scrollRoot?.getBoundingClientRect();
    zoomBy(factor, r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : undefined);
  };

  if (error) {
    return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  }
  if (!doc || !dims) {
    return <div className="p-4 text-xs text-[var(--text-secondary)]">Loading…</div>;
  }
  const curDims = dims[Math.min(pageNum, dims.length) - 1];
  const percent = `${Math.round(effectiveFor(curDims) * 100)}%`;
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 justify-center p-2">
        <div className="flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--elevated)] px-1.5 py-1">
          <IconButton
            title={t`Previous page`}
            disabled={pageNum <= 1}
            onClick={() => jump(pageNum - 1)}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </IconButton>
          <span className="flex items-center px-1 text-[11px] text-[var(--text-secondary)]">
            <input
              value={pageDraft ?? String(pageNum)}
              onChange={(e) => setPageDraft(e.target.value.replace(/\D/g, ''))}
              onBlur={commitPageDraft}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') e.currentTarget.blur();
                else if (e.key === 'Escape') setPageDraft(null);
              }}
              data-tip={t`Go to page`}
              aria-label={t`Go to page`}
              className="w-8 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] px-1 py-0 text-center text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--ring)]"
            />
            <span className="pl-1">/ {dims.length}</span>
          </span>
          <IconButton
            title={t`Next page`}
            disabled={pageNum >= dims.length}
            onClick={() => jump(pageNum + 1)}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </IconButton>
          <div className="mx-1 h-4 w-px bg-[var(--border)]" />
          <IconButton
            title={t`Zoom out`}
            disabled={!fitWidth && scale <= MIN_ZOOM}
            onClick={() => zoomAtCenter(1 / STEP)}
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </IconButton>
          <span className="w-9 text-center text-[11px] text-[var(--text-secondary)]">{percent}</span>
          <IconButton
            title={t`Zoom in`}
            disabled={!fitWidth && scale >= MAX_ZOOM}
            onClick={() => zoomAtCenter(STEP)}
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </IconButton>
          <IconButton
            title={t`Fit width`}
            disabled={fitWidth}
            onClick={() => setFitWidth(true)}
          >
            <Scaling className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      </div>
      <div
        ref={setScrollRoot}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-auto outline-none"
        onScroll={onScroll}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === '+' || e.key === '=') zoomAtCenter(STEP);
          else if (e.key === '-') zoomAtCenter(1 / STEP);
          else if (e.key === '0') setFitWidth(true);
          else return;
          e.preventDefault();
        }}
      >
        <div className="flex flex-col items-center gap-3 p-3">
          {dims.map((d, i) => (
            <PdfPageView
              key={i}
              doc={doc}
              page={i + 1}
              dims={d}
              effective={effectiveFor(d)}
              scrollRoot={scrollRoot}
              setSlot={setSlot}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export const pdfPreviewPlugin: FilePreviewPlugin = {
  id: 'pdf',
  title: 'PDF',
  version: '0.1.0',
  matches: extensionMatcher(['pdf']),
  render: (ctx) => <PdfPreview ctx={ctx} />,
};
