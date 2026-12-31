// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import { HtmlPreview } from './html';
import type { FilePreviewContext } from './plugin';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let mode = 'dark';
vi.mock('../../SettingsProvider', () => ({ useSettings: () => ({ activeTheme: { mode } }) }));
vi.mock('./mermaidRender', () => ({
  renderMermaidInto: async (el: HTMLElement, source: string, theme: string) => {
    el.innerHTML = `<svg data-theme="${theme}">${source}</svg>`;
  },
}));

it('redraws the diagrams of an open document when the theme changes', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const ctx = { path: '/d.md', resolvedPath: '/d.md', pluginSettings: {} } as unknown as FilePreviewContext;
  const html = '<pre><code class="language-mermaid">graph TD; A</code></pre>';
  const render = () =>
    act(async () => root.render(<I18nProvider i18n={i18n}><HtmlPreview html={html} ctx={ctx} /></I18nProvider>));
  const drawn = () => [...host.querySelectorAll('svg[data-theme]')].map((svg) => [svg.getAttribute('data-theme'), svg.textContent]);
  await render();
  expect(drawn()).toEqual([['dark', 'graph TD; A']]);
  mode = 'light';
  await render();
  expect(drawn()).toEqual([['default', 'graph TD; A']]);
  await act(async () => root.unmount());
});
