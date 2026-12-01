import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { FoldHorizontal, RefreshCw, UnfoldHorizontal } from 'lucide-react';
import { useSettings } from '../SettingsProvider';
import { resolvePath, backendFileService } from './fileService';
import { useSessionBackend } from '../services';
import { appRuntime } from './appRuntime';
import { usePluginSettings } from './PluginSettingsProvider';
import { resolveFilePreviewPlugin } from './preview-plugins/plugin';
import { HtmlPreview } from './preview-plugins/html';
import type { FilePreviewContext } from './preview-plugins/plugin';
import { registerViewFocus } from './viewFocus';

function dirOf(path: string): string {
  return path.replace(/\/[^/]*$/, '') || '/';
}

interface PreviewViewProps {
  path: string;
  cwd?: string;
  isVisible?: boolean;
  /** Owning session's id; plugin-hosted tabs resolve any live session. */
  sessionId?: string;
  /** Register the scroll area as the tab's focus target for session switching. */
  focusId?: string;
  /** Open another preview tab (a picture of this document on its own). */
  onOpenPreview?: (path: string) => void;
}

/**
 * Read-only preview tab (`editors[].kind === 'preview'`). The first enabled
 * preview plugin claiming the path renders the body; the text fallback
 * plugin always matches, so `body` is never truly empty.
 */
export function PreviewView({
  path,
  cwd,
  isVisible,
  sessionId: sessionIdProp,
  focusId,
  onOpenPreview,
}: PreviewViewProps) {
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const wide = settings.previewWidth === 'full';
  // Hosts pass a fresh closure every render; a stable wrapper keeps `ctx`
  // (and with it the rendered document and its diagrams) from re-rendering.
  const openRef = useRef(onOpenPreview);
  openRef.current = onOpenPreview;
  const canOpen = !!onOpenPreview;
  const openPreview = useCallback((p: string) => openRef.current?.(p), []);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // The tab's focus target for app navigation — focusing the scroll area
  // keeps arrow/space scrolling working after a session switch.
  useEffect(() => {
    if (!focusId) return;
    return registerViewFocus(focusId, () => scrollRef.current?.focus());
  }, [focusId]);
  const backend = useSessionBackend();
  const sessionId = sessionIdProp ?? appRuntime()?.resolveSessionId() ?? '';
  const { pluginSettings } = usePluginSettings();
  const [reloadKey, setReloadKey] = useState(0);
  // Restored preview tabs mount hidden; only render the body once the tab is
  // actually shown so lazy renderer chunks (mermaid, asciidoctor) and file
  // reads are not paid upfront.
  const [activated, setActivated] = useState(isVisible ?? false);
  useEffect(() => {
    if (isVisible) setActivated(true);
  }, [isVisible]);
  const plugin = resolveFilePreviewPlugin(path, pluginSettings);
  const resolvedPath = resolvePath(cwd, path);

  const ctx = useMemo<FilePreviewContext>(
    () => ({
      path,
      resolvedPath,
      cwd,
      pluginSettings: pluginSettings[plugin?.settingsKey ?? plugin?.id ?? ''],
      readFile: () => backendFileService(backend, sessionId).readFile(path, cwd),
      readBytes: () => {
        if (!backend.readBytes) return Promise.reject(new Error('binary reads not supported'));
        return backend.readBytes(sessionId, resolvedPath);
      },
      readSibling: (rel) => {
        if (!backend.readBytes) return Promise.reject(new Error('binary reads not supported'));
        return backend.readBytes(
          sessionId,
          rel.startsWith('/') ? resolvePath(undefined, rel) : resolvePath(dirOf(resolvedPath), rel),
        );
      },
      isVisible,
      openPreview: canOpen ? openPreview : undefined,
    }),
    [path, resolvedPath, cwd, plugin, pluginSettings, isVisible, canOpen, openPreview],
  );

  const body = activated ? plugin?.render(ctx) : null;
  const prose = !!plugin?.prose || typeof body === 'string';
  const headerButton =
    'flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--fill-1)] hover:text-[var(--accent)]';

  return (
    <div className="flex h-full w-full flex-col bg-[var(--terminal-bg)]">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2">
        <span
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]"
          data-tip={resolvedPath}
        >
          {resolvedPath}
        </span>
        {plugin && (
          <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">
            {plugin.title}
          </span>
        )}
        {prose && (
          <button
            type="button"
            onClick={() => updateSettings({ previewWidth: wide ? 'readable' : 'full' })}
            data-tip={wide ? t`Readable width` : t`Full width`}
            aria-label={wide ? t`Readable width` : t`Full width`}
            aria-pressed={wide}
            className={`${headerButton} ${wide ? 'bg-[var(--fill-2)] text-[var(--text-primary)]' : ''}`}
          >
            {wide ? <FoldHorizontal className="h-3.5 w-3.5" /> : <UnfoldHorizontal className="h-3.5 w-3.5" />}
          </button>
        )}
        <button
          type="button"
          onClick={() => setReloadKey((k) => k + 1)}
          data-tip={t`Reload`}
          aria-label={t`Reload`}
          className={headerButton}
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>
      <div ref={scrollRef} tabIndex={-1} className="min-h-0 flex-1 overflow-auto">
        {plugin ? (
          <div key={`${resolvedPath}:${reloadKey}`} className={wide ? 'axn-preview-wide h-full' : 'h-full'}>
            {typeof body === 'string' ? <HtmlPreview html={body} ctx={ctx} /> : body}
          </div>
        ) : (
          <div className="p-4 text-xs text-[var(--text-secondary)]">
            <Trans>No preview available for this file.</Trans>
          </div>
        )}
      </div>
    </div>
  );
}
