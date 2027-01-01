// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMermaidInto, untitleSvg } from './mermaidRender';

describe('untitleSvg', () => {
  it('moves the root title into aria-label and keeps node titles', () => {
    const el = document.createElement('div');
    el.innerHTML =
      '<svg><title>graph TD; A--&gt;B</title><desc>d</desc><g><circle><title>node tip</title></circle></g></svg>';
    untitleSvg(el);
    const svg = el.querySelector('svg')!;
    expect(svg.getAttribute('aria-label')).toBe('graph TD; A-->B');
    expect([...svg.children].some((c) => c.tagName.toLowerCase() === 'title')).toBe(false);
    expect(el.querySelector('circle title')?.textContent).toBe('node tip');
  });

  it('keeps an existing aria-label', () => {
    const el = document.createElement('div');
    el.innerHTML = '<svg aria-label="Login flow"><title>source</title></svg>';
    untitleSvg(el);
    expect(el.querySelector('svg')!.getAttribute('aria-label')).toBe('Login flow');
    expect(el.querySelector('title')).toBeNull();
  });
});

it('leaves nothing behind in the page when a diagram has a syntax error', async () => {
  // jsdom has no text metrics; mermaid's error drawing asks for them.
  (SVGElement.prototype as unknown as { getBBox: () => unknown }).getBBox = () => ({ x: 0, y: 0, width: 10, height: 10 });
  const host = document.createElement('div');
  const before = document.body.children.length;
  for (let i = 0; i < 3; i++) await renderMermaidInto(host, 'graph TD; A--', 'dark');
  expect(host.textContent).toContain('mermaid:');
  expect(document.body.children.length).toBe(before);
}, 30_000);
