import { useCallback, useEffect, useState } from 'react';
import { extensionMatcher } from './plugin';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { sanitizePreviewHtml } from './html';
import { SvgZoom } from './ZoomPane';

function SvgPreview({ ctx }: { ctx: FilePreviewContext }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    ctx
      .readFile()
      .then((source) => {
        if (live) setHtml(source);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [ctx]);

  if (error) {
    return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  }
  if (html === null) {
    return <div className="p-4 text-xs text-[var(--text-secondary)]">Loading…</div>;
  }
  // Inlined (sanitized) so the SVG scales with the zoom instead of being
  // rasterized like a bitmap image.
  return <SvgFileZoom html={html} />;
}

function SvgFileZoom({ html }: { html: string }) {
  const fill = useCallback((el: HTMLElement) => {
    el.innerHTML = sanitizePreviewHtml(html);
  }, [html]);
  return <SvgZoom fill={fill} />;
}

export const svgPreviewPlugin: FilePreviewPlugin = {
  id: 'svg',
  title: 'SVG',
  version: '0.1.0',
  matches: extensionMatcher(['svg']),
  render: (ctx) => <SvgPreview ctx={ctx} />,
};
