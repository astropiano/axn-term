import { useCallback, useEffect, useState } from 'react';
import { extensionMatcher } from './plugin';
import type { FilePreviewContext, FilePreviewPlugin } from './plugin';
import { renderMermaidInto } from './mermaidRender';
import { SvgZoom } from './ZoomPane';
import { useSettings } from '../../SettingsProvider';

function MermaidPreview({ ctx }: { ctx: FilePreviewContext }) {
  const { activeTheme } = useSettings();
  const theme = activeTheme.mode === 'light' ? 'default' : 'dark';
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    ctx
      .readFile()
      .then((text) => {
        if (live) setSource(text);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [ctx]);

  const fill = useCallback(
    (el: HTMLElement) => (source === null ? undefined : renderMermaidInto(el, source, theme)),
    [source, theme],
  );

  if (error) return <div className="p-4 text-xs text-[var(--red)]">{error}</div>;
  if (source === null) return <div className="p-4 text-xs text-[var(--text-secondary)]">Loading…</div>;
  return <SvgZoom fill={fill} />;
}

export const mermaidPreviewPlugin: FilePreviewPlugin = {
  id: 'mermaid',
  title: 'Mermaid',
  version: '0.1.0',
  matches: extensionMatcher(['mmd', 'mermaid']),
  render: (ctx) => <MermaidPreview ctx={ctx} />,
};
