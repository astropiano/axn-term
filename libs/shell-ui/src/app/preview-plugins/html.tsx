import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { useLingui } from '@lingui/react/macro';
import { SquareArrowOutUpRight } from 'lucide-react';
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
    const host = code.closest('pre') ?? code;
    const holder = document.createElement('div');
    holder.className = 'axn-mermaid';
    // Position among the document's mermaid blocks — the diagram tab's key.
    holder.dataset.axnDiagram = String(index);
    host.replaceWith(holder);
    // Intentionally not awaited one-by-one is fine, but sequential keeps
    // mermaid's internal id allocation deterministic.
    await renderMermaidInto(holder, code.textContent ?? '', theme);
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
/** What a hovered picture in the preview opens as a tab, and where its button sits. */
interface HoverTarget {
  path: string;
  kind: 'image' | 'diagram';
  top: number;
  right: number;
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
  const clean = sanitizePreviewHtml(html);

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
    if (!openPreview) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-axn-open-picture]')) return; // on the button itself
    const hit = pictureTarget(target, ctx);
    const box = frame.current?.getBoundingClientRect();
    if (!hit || !box) {
      if (hover) setHover(null);
      return;
    }
    const r = hit.el.getBoundingClientRect();
    const next = {
      path: hit.path,
      kind: hit.kind,
      top: r.top - box.top + 6,
      right: box.right - Math.min(r.right, box.right) + 6,
    };
    if (!hover || hover.path !== next.path || hover.top !== next.top || hover.right !== next.right) {
      setHover(next);
    }
  };

  return (
    <div ref={frame} className="relative" onMouseMove={track} onMouseLeave={() => setHover(null)}>
      <div
        ref={ref}
        className="axn-prose"
        style={previewContainStyle}
        onClick={previewLinkClick}
        dangerouslySetInnerHTML={{ __html: clean }}
      />
      {hover && openPreview && (
        <button
          type="button"
          data-axn-open-picture
          onClick={() => openPreview(hover.path)}
          data-tip={hover.kind === 'diagram' ? t`Open diagram in its own tab` : t`Open image in its own tab`}
          aria-label={hover.kind === 'diagram' ? t`Open diagram in its own tab` : t`Open image in its own tab`}
          className="absolute z-10 flex h-7 w-7 items-center justify-center rounded-[var(--radius-md)] bg-[var(--elevated)] text-[var(--text-secondary)] shadow-[0_0_0_1px_var(--hairline),0_2px_8px_rgba(0,0,0,0.2)] hover:text-[var(--text-primary)]"
          style={{ top: hover.top, right: hover.right }}
        >
          <SquareArrowOutUpRight className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
