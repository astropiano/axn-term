// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import { diagramPath, parseDiagramPath } from './diagramRef';
import { documentConverter, mermaidSources, diagramPreviewPlugin } from './diagram';
import { fitZoom, svgNaturalSize, ZoomPane } from './ZoomPane';
import { tabFileLabel } from '../SessionTabStrip';
import type { FilePreviewContext } from './plugin';

vi.mock('./mermaidRender', () => ({
  renderMermaidInto: async (el: HTMLElement) => {
    el.innerHTML = '<svg viewBox="0 0 200 100"></svg>';
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  disconnect() {}
};

let root: Root | undefined;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  root = undefined;
});

const MD = [
  '# Doc',
  '```mermaid',
  'graph TD; A-->B',
  '```',
  'text',
  '```js',
  'x()',
  '```',
  '```mermaid',
  'sequenceDiagram; A->>B: hi',
  '```',
].join('\n');

describe('diagram paths', () => {
  it('round-trips and labels tabs', () => {
    const p = diagramPath('/docs/a.md', 1);
    expect(p).toBe('/docs/a.md#axn-diagram=1');
    expect(parseDiagramPath(p)).toEqual({ document: '/docs/a.md', index: 1 });
    expect(parseDiagramPath('/docs/a.md')).toBeNull();
    const fmt = (name: string, n: number) => `${name} · diagram ${n}`;
    expect(tabFileLabel(p, fmt)).toBe('a.md · diagram 2');
    expect(tabFileLabel('/docs/a.md', fmt)).toBe('a.md');
  });

  it('only claims diagrams of markdown and asciidoc documents', () => {
    expect(diagramPreviewPlugin.matches('/a.md#axn-diagram=0')).toBe(true);
    expect(diagramPreviewPlugin.matches('/a.adoc#axn-diagram=3')).toBe(true);
    expect(diagramPreviewPlugin.matches('/a.txt#axn-diagram=0')).toBe(false);
    expect(diagramPreviewPlugin.matches('/a.md')).toBe(false);
  });
});

describe('mermaidSources', () => {
  it('lists markdown mermaid blocks in document order', async () => {
    const html = await documentConverter('/a.md')!(MD);
    expect(mermaidSources(html).map((s) => s.trim())).toEqual([
      'graph TD; A-->B',
      'sequenceDiagram; A->>B: hi',
    ]);
  });

  it('finds asciidoc [mermaid] and [source,mermaid] blocks', async () => {
    const adoc = ['= Doc', '', '[mermaid]', '----', 'graph LR; X-->Y', '----', '', '[source,mermaid]', '----', 'graph LR; P-->Q', '----'].join('\n');
    const html = await documentConverter('/a.adoc')!(adoc);
    expect(mermaidSources(html).map((s) => s.trim())).toEqual(['graph LR; X-->Y', 'graph LR; P-->Q']);
  });
});

describe('zoom math', () => {
  it('fits without enlarging', () => {
    expect(fitZoom({ w: 2000, h: 1000 }, { w: 1000, h: 1000 })).toBe(0.5);
    expect(fitZoom({ w: 100, h: 50 }, { w: 1000, h: 1000 })).toBe(1);
    expect(fitZoom({ w: 0, h: 0 }, { w: 10, h: 10 })).toBe(1);
  });

  it('reads an SVG size from viewBox, else numeric width/height', () => {
    const make = (attrs: string) => {
      const d = document.createElement('div');
      d.innerHTML = `<svg ${attrs}></svg>`;
      return d.querySelector('svg')!;
    };
    expect(svgNaturalSize(make('viewBox="0 0 640 480" width="100%"'))).toEqual({ w: 640, h: 480 });
    expect(svgNaturalSize(make('width="300" height="200"'))).toEqual({ w: 300, h: 200 });
  });

  it('zooms from the keyboard and returns to fit', () => {
    root = createRoot(host);
    act(() =>
      root!.render(
        <I18nProvider i18n={i18n}>
          <ZoomPane natural={{ w: 100, h: 50 }}>{() => <div />}</ZoomPane>
        </I18nProvider>,
      ),
    );
    const pane = host.querySelector<HTMLElement>('[data-testid="zoom-pane"]')!;
    const percent = () => [...host.querySelectorAll('button')].map((b) => b.textContent).find((x) => x?.endsWith('%'));
    expect(percent()).toBe('100%');
    act(() => pane.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true })));
    expect(percent()).toBe('125%');
    act(() => pane.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true })));
    expect(percent()).toBe('100%');
  });
});

describe('open a picture in its own tab', () => {
  async function renderHtml(html: string, openPreview = vi.fn()) {
    const { HtmlPreview } = await import('./html');
    const { SettingsProvider } = await import('../../SettingsProvider');
    const ctx: FilePreviewContext = {
      path: '/docs/guide.md',
      resolvedPath: '/docs/guide.md',
      pluginSettings: {},
      readFile: async () => '',
      readBytes: async () => new Uint8Array(),
      readSibling: async () => new Uint8Array([1]),
      openPreview,
    };
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SettingsProvider>
          <I18nProvider i18n={i18n}>
            <HtmlPreview html={html} ctx={ctx} />
          </I18nProvider>
        </SettingsProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    return openPreview;
  }

  const hoverAndClick = (el: Element) => {
    act(() => {
      el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    const btn = host.querySelector<HTMLButtonElement>('[data-axn-open-picture]');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
  };

  it('opens a hovered diagram as a diagram tab', async () => {
    const open = await renderHtml('<p>x</p><pre><code class="language-mermaid">graph TD; A-->B</code></pre>');
    hoverAndClick(host.querySelector('.axn-mermaid svg')!);
    expect(open).toHaveBeenCalledWith('/docs/guide.md#axn-diagram=0');
  });

  it('keeps the rendered diagram when the hover toolbar appears', async () => {
    await renderHtml('<pre><code class="language-mermaid">graph TD; A-->B</code></pre>');
    await act(async () => {
      host.querySelector('.axn-mermaid svg')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(host.querySelector('[data-axn-picture-tools]')).not.toBeNull();
    // a re-render must not re-apply the raw markup over the rendered diagram
    expect(host.querySelector('.axn-mermaid .axn-mermaid-diagram svg')).not.toBeNull();
    expect(host.querySelector('.axn-prose > pre')).toBeNull();
  });

  it('does not wrap a diagram twice when the render effect runs again', async () => {
    const { StrictMode } = await import('react');
    const { HtmlPreview } = await import('./html');
    const { SettingsProvider } = await import('../../SettingsProvider');
    const ctx: FilePreviewContext = {
      path: '/d.md',
      resolvedPath: '/d.md',
      pluginSettings: {},
      readFile: async () => '',
      readBytes: async () => new Uint8Array(),
      readSibling: async () => new Uint8Array(),
    };
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <StrictMode>
          <SettingsProvider>
            <I18nProvider i18n={i18n}>
              <HtmlPreview
                html={'<pre><code class="language-mermaid">graph TD; A-->B</code></pre><pre><code class="language-mermaid">graph TD; C-->D</code></pre>'}
                ctx={ctx}
              />
            </I18nProvider>
          </SettingsProvider>
        </StrictMode>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const holders = [...host.querySelectorAll<HTMLElement>('.axn-mermaid')];
    expect(holders.map((h) => h.dataset.axnDiagram)).toEqual(['0', '1']);
    for (const h of holders) {
      expect(h.querySelector(':scope > .axn-mermaid-diagram svg')).not.toBeNull();
      expect(h.querySelector(':scope > .axn-mermaid-source')).not.toBeNull();
    }
  });

  it('switches a hovered diagram between picture and source', async () => {
    await renderHtml('<pre><code class="language-mermaid">graph TD; A-->B</code></pre>');
    const holder = host.querySelector<HTMLElement>('.axn-mermaid')!;
    expect(holder.querySelector('.axn-mermaid-source')?.textContent).toContain('graph TD; A-->B');
    act(() => {
      holder.querySelector('svg')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    const toggle = () => host.querySelector<HTMLButtonElement>('[data-axn-picture-tools] button[aria-pressed]')!;
    expect(toggle().getAttribute('aria-label')).toBe('Show code');
    const source = holder.querySelector<HTMLElement>('.axn-mermaid-source')!;
    const diagram = holder.querySelector<HTMLElement>('.axn-mermaid-diagram')!;
    expect(source.style.display).toBe('none');
    act(() => toggle().click());
    expect(source.style.display).toBe('');
    expect(diagram.style.display).toBe('none');
    expect(toggle().getAttribute('aria-label')).toBe('Show diagram');

    // in code view, hovering the source brings the toolbar back to switch back
    act(() => {
      host.dispatchEvent(new MouseEvent('mouseleave'));
      host.querySelector('[data-axn-picture-tools]')?.parentElement?.dispatchEvent(new MouseEvent('mouseout'));
    });
    act(() => {
      source.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(toggle().getAttribute('aria-label')).toBe('Show diagram');
    act(() => toggle().click());
    expect(source.style.display).toBe('none');
    expect(diagram.style.display).toBe('');
  });

  it('opens a hovered local image by its resolved path', async () => {
    URL.createObjectURL ??= () => 'blob:x';
    URL.revokeObjectURL ??= () => {};
    const open = await renderHtml('<img src="img/a%20b.png">');
    hoverAndClick(host.querySelector('img')!);
    expect(open).toHaveBeenCalledWith('/docs/img/a b.png');
  });

  it('offers nothing for remote images', async () => {
    await renderHtml('<img src="https://example.com/a.png">');
    act(() => {
      host.querySelector('img')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    });
    expect(host.querySelector('[data-axn-open-picture]')).toBeNull();
  });
});
