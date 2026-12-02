import { useEffect, useRef, useState } from 'react';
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

function PdfPreview({ ctx }: { ctx: FilePreviewContext }) {
  const { t } = useLingui();
  const [doc, setDoc] = useState<PdfDocument | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNum, setPageNum] = useState(1);
  const [scale, setScale] = useState(1);
  // Fit-width is the default zoom; any explicit zoom turns it off.
  const [fitWidth, setFitWidth] = useState(true);
  const [resizeTick, setResizeTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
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
      .then((d) => {
        if (!live) {
          void loading?.destroy();
          return;
        }
        setDoc(d);
        setNumPages(d.numPages);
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

  // Refit on resize while fit-width is active.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !fitWidth) return;
    const obs = new ResizeObserver(() => setResizeTick((n) => n + 1));
    obs.observe(host);
    return () => obs.disconnect();
  }, [fitWidth]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    const layer = textLayerRef.current;
    if (!doc || !canvas || !host || !layer) return;
    let cancelled = false;
    const task: { current: ReturnType<PdfPage['render']> | null } = { current: null };
    const textLayer: { current: InstanceType<Pdfjs['TextLayer']> | null } = { current: null };
    void doc
      .getPage(pageNum)
      .then(async (pdfPage) => {
        if (cancelled) return;
        const effective = fitWidth
          ? Math.min(4, Math.max(0.25, (host.clientWidth - 32) / pdfPage.getViewport({ scale: 1 }).width))
          : scale;
        const viewport = pdfPage.getViewport({ scale: effective });
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(viewport.width * dpr);
        canvas.height = Math.round(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        task.current = pdfPage.render({ canvas, viewport });
        task.current.promise.catch(() => {
          // Cancellation throws RenderingCancelledException on nav/zoom.
        });
        const pdfjs = await loadPdfjs();
        if (cancelled) return;
        layer.replaceChildren();
        layer.style.setProperty('--total-scale-factor', String(effective));
        textLayer.current = new pdfjs.TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container: layer,
          viewport,
        });
        textLayer.current.render().catch(() => {
          // Rejects when a newer render superseded this one.
        });
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
      task.current?.cancel();
      textLayer.current?.cancel();
    };
  }, [doc, pageNum, scale, fitWidth, resizeTick]);

  if (error) {
    return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  }
  if (!doc) {
    return <div className="p-4 text-xs text-[var(--text-secondary)]">Loading…</div>;
  }
  return (
    <div ref={hostRef} className="flex min-h-full flex-col items-center p-3">
      <div className="sticky top-0 z-10 mb-2 flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--elevated)] px-1.5 py-1">
        <IconButton
          title={t`Previous page`}
          disabled={pageNum <= 1}
          onClick={() => setPageNum((n) => Math.max(1, n - 1))}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </IconButton>
        <span className="px-1 text-[11px] text-[var(--text-secondary)]">
          {pageNum} / {numPages}
        </span>
        <IconButton
          title={t`Next page`}
          disabled={pageNum >= numPages}
          onClick={() => setPageNum((n) => Math.min(numPages, n + 1))}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </IconButton>
        <div className="mx-1 h-4 w-px bg-[var(--border)]" />
        <IconButton
          title={t`Zoom out`}
          disabled={!fitWidth && scale <= 0.25}
          onClick={() => {
            setFitWidth(false);
            setScale((s) => Math.max(0.25, s / 1.25));
          }}
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </IconButton>
        <IconButton
          title={t`Zoom in`}
          disabled={!fitWidth && scale >= 4}
          onClick={() => {
            setFitWidth(false);
            setScale((s) => Math.min(4, s * 1.25));
          }}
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
      <div className="axn-pdf relative">
        <canvas ref={canvasRef} className="block rounded-[var(--radius-sm)] bg-white shadow-[var(--shadow-pop)]" />
        <div ref={textLayerRef} className="textLayer" />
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
