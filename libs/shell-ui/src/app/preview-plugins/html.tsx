import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Code, SquareArrowOutUpRight, Workflow } from 'lucide-react';
import DOMPurify, { type DOMPurify as Purifier } from 'dompurify';
import { shellServices } from '../../services';
import { useSettings } from '../../SettingsProvider';
import { containInlineStyle } from '../sanitizeSvg';
import { renderMermaidInto } from './mermaidRender';
import type { FilePreviewContext } from './plugin';
import { diagramPath } from './diagramRef';
import { resolvePath } from '../fileService';

// The sanitized markup is injected into the app document itself, so beyond
// DOMPurify's script/handler stripping it must not restyle or navigate the
// app: no <style> sheets (inline `style` attributes stay — asciidoctor column
// widths and SVG fills use them), no forms or form submission targets, no
// embedded documents or document-level <link>/<meta>/<base>. <input> and
// <button> stay: GFM task lists render disabled checkboxes, surfaces may use
// `<button data-axn-action>`, and without a form neither can submit.
// Inline styles lose `position: fixed/sticky`, and the host container
// (`previewContainStyle`) clips and isolates whatever is left, so markup
// cannot lay itself over the rest of the app.
const SANITIZE_OPTS = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  FORBID_TAGS: [
    'style',
    'form',
    'textarea',
    'select',
    'iframe',
    'object',
    'embed',
    'link',
    'meta',
    'base',
  ],
  FORBID_ATTR: ['action', 'formaction', 'form'],
};

let purifier: Purifier | undefined;

function previewPurifier(): Purifier {
  if (purifier) return purifier;
  // own instance, so the hook does not affect other DOMPurify users
  const p = DOMPurify(window);
  p.addHook('afterSanitizeAttributes', (node) => containInlineStyle(node as Element));
  purifier = p;
  return p;
}

export function sanitizePreviewHtml(html: string): string {
  return previewPurifier().sanitize(html, SANITIZE_OPTS);
}

/**
 * Inline style for any element that hosts sanitized markup: it becomes the
 * containing block for positioned content (`contain: paint` also clips it)
 * and its own stacking context, so no z-index inside reaches the app.
 */
export const previewContainStyle: CSSProperties = {
  position: 'relative',
  contain: 'paint',
  isolation: 'isolate',
};

function isRemoteRef(src: string): boolean {
  return /^(https?:|data:|blob:|asset:|tauri:)/i.test(src);
}

/**
 * Post-process sanitized markup in place:
 * - `code.language-mermaid` blocks (marked ```mermaid fences, asciidoctor
 *   `[source,mermaid]`/`[mermaid]` listings) become rendered diagrams.
 * - `img[src]` with a relative path is read through `ctx.readSibling` and
 *   swapped for a blob URL (the webview cannot load file:// URIs).
 */
async function enhanceDom(
  root: HTMLElement,
  ctx: FilePreviewContext,
  theme: 'dark' | 'default',
  live: () => boolean,
  objectUrls: string[],
): Promise<void> {
  const codeBlocks = [...root.querySelectorAll('code.language-mermaid')];
  for (const [index, code] of codeBlocks.entries()) {
    if (!live()) return;
    // Already a diagram: its source stays inside the holder for "Show code",
    // and the effect can run twice on one mount (StrictMode, an interrupted
    // first pass) — a second pass must not wrap it again, only redraw it
    // for another theme.
    const drawn = code.closest<HTMLElement>('.axn-mermaid');
    if (drawn) {
      const diagram = drawn.querySelector<HTMLElement>(':scope > .axn-mermaid-diagram');
      if (diagram && drawn.dataset.theme !== theme) {
        await renderMermaidInto(diagram, code.textContent ?? '', theme);
        drawn.dataset.theme = theme;
      }
      continue;
    }
    const host = code.closest('pre') ?? code;
    const holder = document.createElement('div');
    holder.className = 'axn-mermaid';
    // Position among the document's mermaid blocks — the diagram tab's key.
    holder.dataset.axnDiagram = String(index);
    // The diagram, plus its source kept (hidden) for "Show code".
    const diagram = document.createElement('div');
    diagram.className = 'axn-mermaid-diagram';
    host.replaceWith(holder);
    host.classList.add('axn-mermaid-source');
    // Inline, not a stylesheet rule: `.axn-prose pre` would win otherwise.
    (host as HTMLElement).style.display = 'none';
    holder.append(diagram, host);
    // Intentionally not awaited one-by-one is fine, but sequential keeps
    // mermaid's internal id allocation deterministic.
    await renderMermaidInto(diagram, code.textContent ?? '', theme);
    holder.dataset.theme = theme;
  }

  const images = [...root.querySelectorAll<HTMLImageElement>('img[src]')];
  for (const img of images) {
    if (!live()) return;
    const src = img.getAttribute('src') ?? '';
    if (!src || isRemoteRef(src)) continue;
    let rel = src;
    try {
      rel = decodeURIComponent(src);
    } catch {
      // keep raw src
    }
    // Local images can be opened as their own (zoomable) preview tab.
    img.dataset.axnPreviewPath = rel.startsWith('/')
      ? resolvePath(undefined, rel)
      : resolvePath(ctx.resolvedPath.replace(/\/[^/]*$/, '') || '/', rel);
    try {
      const bytes = await ctx.readSibling(rel);
      if (!live()) return;
      const url = URL.createObjectURL(new Blob([bytes]));
      objectUrls.push(url);
      img.src = url;
    } catch {
      // leave the broken src — the alt text still shows
    }
  }
}

/**
 * Click handler for sanitized markup: anchors never navigate the webview,
 * http(s) links open externally. Shared by HtmlPreview and MrDescription.
 */
export function previewLinkClick(e: ReactMouseEvent<HTMLElement>) {
  const anchor = (e.target as HTMLElement).closest('a');
  const href = anchor?.getAttribute('href');
  if (!href) return;
  e.preventDefault();
  if (/^https?:/i.test(href)) {
    const open = shellServices()?.openExternal ?? ((u: string) => window.open(u, '_blank', 'noopener'));
    open(href);
  }
}

/**
 * Renders an HTML string (sanitized) as a preview body. Used by the built-in
 * markdown/asciidoc/svg plugins and by external `.mjs` plugins whose `render`
 * returns a string.
 */
/** The hovered picture in the preview and where its toolbar sits. */
interface HoverTarget {
  path: string;
  kind: 'image' | 'diagram';
  el: HTMLElement;
  /** Diagram currently shows its source instead of the picture. */
  code: boolean;
  top: number;
  right: number;
}

/**
 * Toggle a rendered diagram between picture and mermaid source; returns
 * whether the source now shows. Inline `display` so no stylesheet rule
 * (`.axn-prose pre`) can override it.
 */
export function toggleDiagramCode(holder: HTMLElement): boolean {
  const diagram = holder.querySelector<HTMLElement>(':scope > .axn-mermaid-diagram');
  const source = holder.querySelector<HTMLElement>(':scope > .axn-mermaid-source');
  if (!diagram || !source) return false;
  const showCode = source.style.display === 'none';
  source.style.display = showCode ? '' : 'none';
  diagram.style.display = showCode ? 'none' : '';
  holder.classList.toggle('axn-mermaid-show-code', showCode);
  return showCode;
}

/** The picture under `el` that can open on its own, as a preview tab path. */
export function pictureTarget(el: Element | null, ctx: FilePreviewContext): { path: string; kind: 'image' | 'diagram'; el: HTMLElement } | null {
  const pic = el?.closest<HTMLElement>('.axn-mermaid[data-axn-diagram], img[data-axn-preview-path]');
  if (!pic) return null;
  if (pic.tagName === 'IMG') return { path: pic.dataset.axnPreviewPath!, kind: 'image', el: pic };
  // a diagram that failed to render has nothing to show on its own
  if (!pic.querySelector('svg')) return null;
  return { path: diagramPath(ctx.resolvedPath, Number(pic.dataset.axnDiagram)), kind: 'diagram', el: pic };
}

export function HtmlPreview({ html, ctx }: { html: string; ctx: FilePreviewContext }) {
  const { t } = useLingui();
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverTarget | null>(null);
  const { activeTheme } = useSettings();
  const theme = activeTheme.mode === 'light' ? 'default' : 'dark';
  const clean = useMemo(() => sanitizePreviewHtml(html), [html]);
  // The markup is rewritten in place after mounting (diagrams, image blobs),
  // so React must never touch it again: re-rendering for the hover toolbar
  // re-applied `dangerouslySetInnerHTML` and threw the diagrams away. The
  // element is memoized on the markup, so React skips it entirely.
  const document_ = useMemo(
    () => (
      <div
        ref={ref}
        className="axn-prose"
        style={previewContainStyle}
        onClick={previewLinkClick}
        dangerouslySetInnerHTML={{ __html: clean }}
      />
    ),
    [clean],
  );

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    let live = true;
    const objectUrls: string[] = [];
    void enhanceDom(root, ctx, theme, () => live, objectUrls);
    return () => {
      live = false;
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
    // `clean` is derived from `html`; `ctx` is memoized per tab.
  }, [clean, ctx, theme]);

  const openPreview = ctx.openPreview;
  const track = (e: ReactMouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('[data-axn-picture-tools]')) return; // on the toolbar itself
    const hit = pictureTarget(target, ctx);
    const box = frame.current?.getBoundingClientRect();
    // images only offer "open", which needs a host that opens tabs
    if (!hit || !box || (hit.kind === 'image' && !openPreview)) {
      if (hover) setHover(null);
      return;
    }
    const r = hit.el.getBoundingClientRect();
    const next: HoverTarget = {
      path: hit.path,
      kind: hit.kind,
      el: hit.el,
      code: hit.el.classList.contains('axn-mermaid-show-code'),
      top: r.top - box.top + 6,
      right: box.right - Math.min(r.right, box.right) + 6,
    };
    if (!hover || hover.el !== next.el || hover.top !== next.top || hover.right !== next.right) {
      setHover(next);
    }
  };
  const toolButton =
    'flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]';

  return (
    <div ref={frame} className="relative" onMouseMove={track} onMouseLeave={() => setHover(null)}>
      {document_}
      {hover && (
        <div
          data-axn-picture-tools
          className="absolute z-10 flex items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--elevated)] p-0.5 shadow-[0_0_0_1px_var(--hairline),0_2px_8px_rgba(0,0,0,0.2)]"
          style={{ top: hover.top, right: hover.right }}
        >
          {hover.kind === 'diagram' && (
            <button
              type="button"
              className={toolButton}
              onClick={() => setHover({ ...hover, code: toggleDiagramCode(hover.el) })}
              data-tip={hover.code ? t`Show diagram` : t`Show code`}
              aria-label={hover.code ? t`Show diagram` : t`Show code`}
              aria-pressed={hover.code}
            >
              {hover.code ? <Workflow className="h-3.5 w-3.5" /> : <Code className="h-3.5 w-3.5" />}
            </button>
          )}
          {openPreview && (
            <button
              type="button"
              className={toolButton}
              data-axn-open-picture
              onClick={() => openPreview(hover.path)}
              data-tip={hover.kind === 'diagram' ? t`Open diagram in its own tab` : t`Open image in its own tab`}
              aria-label={hover.kind === 'diagram' ? t`Open diagram in its own tab` : t`Open image in its own tab`}
            >
              <SquareArrowOutUpRight className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
