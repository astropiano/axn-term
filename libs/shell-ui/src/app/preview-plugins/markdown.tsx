import { useEffect, useState } from 'react';
import { extensionMatcher } from './plugin';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { HtmlPreview } from './html';

/** Markdown source → HTML (unsanitized), as the preview renders it. */
export async function markdownToHtml(source: string): Promise<string> {
  const { marked } = await import('marked');
  return marked.parse(source, { gfm: true });
}

function MarkdownPreview({ ctx }: { ctx: FilePreviewContext }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const source = await ctx.readFile();
        const rendered = await markdownToHtml(source);
        if (live) setHtml(rendered);
      } catch (e) {
        if (live) setError(String(e));
      }
    })();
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
  return <HtmlPreview html={html} ctx={ctx} />;
}

export const markdownPreviewPlugin: FilePreviewPlugin = {
  id: 'markdown',
  title: 'Markdown',
  version: '0.1.0',
  prose: true,
  matches: extensionMatcher(['md', 'markdown', 'mdown', 'mkd', 'mkdn']),
  render: (ctx) => <MarkdownPreview ctx={ctx} />,
};
