import { useCallback, useEffect, useState } from 'react';
import { Trans } from '@lingui/react/macro';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { sanitizePreviewHtml } from './html';
import { renderMermaidInto } from './mermaidRender';
import { markdownToHtml } from './markdown';
import { asciidocToHtml } from './asciidoc';
import { SvgZoom } from './ZoomPane';
import { useSettings } from '../../SettingsProvider';
import { DIAGRAM_REF, parseDiagramPath } from './diagramRef';

export { diagramPath, parseDiagramPath } from './diagramRef';

/**
 * Diagram tabs: one mermaid diagram of a markdown/asciidoc document shown on
 * its own, with zoom. The tab's path is `<document>#axn-diagram=<n>` — n is
 * the diagram's position among the document's mermaid blocks (0-based) — so
 * the tab stays live: it re-reads the document and follows edits.
 */

/** Converter for a document that can hold mermaid blocks, by extension. */
export function documentConverter(path: string): ((source: string) => Promise<string>) | null {
  if (/\.(md|markdown|mdown|mkd|mkdn)$/i.test(path)) return markdownToHtml;
  if (/\.(adoc|asciidoc|asc|ad)$/i.test(path)) return asciidocToHtml;
  return null;
}

/**
 * The mermaid sources of rendered document HTML, in document order — the
 * same `code.language-mermaid` blocks, in the same order, that the preview's
 * post-processing turns into diagrams.
 */
export function mermaidSources(html: string): string[] {
  const doc = new DOMParser().parseFromString(sanitizePreviewHtml(html), 'text/html');
  return [...doc.querySelectorAll('code.language-mermaid')].map((c) => c.textContent ?? '');
}

function DiagramPreview({ ctx }: { ctx: FilePreviewContext }) {
  const { activeTheme } = useSettings();
  const theme = activeTheme.mode === 'light' ? 'default' : 'dark';
  const ref = parseDiagramPath(ctx.resolvedPath);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<'missing' | string | null>(null);

  useEffect(() => {
    if (!ref) return;
    let live = true;
    (async () => {
      try {
        const convert = documentConverter(ref.document);
        if (!convert) throw new Error(`no diagram support for ${ref.document}`);
        const bytes = await ctx.readSibling(ref.document);
        const blocks = mermaidSources(await convert(new TextDecoder().decode(bytes)));
        if (!live) return;
        if (ref.index >= blocks.length) setError('missing');
        else setSource(blocks[ref.index]);
      } catch (e) {
        if (live) setError(String(e));
      }
    })();
    return () => {
      live = false;
    };
    // ctx is memoized per tab; the path carries document + index
  }, [ctx, ref?.document, ref?.index]);

  const fill = useCallback(
    (el: HTMLElement) => (source === null ? undefined : renderMermaidInto(el, source, theme)),
    [source, theme],
  );

  if (error === 'missing' && ref) {
    const n = ref.index + 1;
    const doc = ref.document.split('/').pop();
    return (
      <div className="p-4 text-xs text-[var(--text-secondary)]">
        <Trans>Diagram {n} is no longer in {doc}.</Trans>
      </div>
    );
  }
  if (error) return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  if (source === null) {
    return (
      <div className="p-4 text-xs text-[var(--text-secondary)]">
        <Trans>Loading…</Trans>
      </div>
    );
  }
  return <SvgZoom fill={fill} />;
}

export const diagramPreviewPlugin: FilePreviewPlugin = {
  id: 'diagram',
  title: 'Diagram',
  version: '0.1.0',
  matches: (path) => DIAGRAM_REF.test(path) && documentConverter(parseDiagramPath(path)!.document) !== null,
  render: (ctx) => <DiagramPreview ctx={ctx} />,
};
