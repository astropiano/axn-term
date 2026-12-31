type MermaidApi = typeof import('mermaid').default;

let mermaidPromise: Promise<MermaidApi> | null = null;
let initializedTheme: 'dark' | 'default' | null = null;
let counter = 0;

function loadMermaid(theme: 'dark' | 'default'): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then((m) => m.default);
  return mermaidPromise.then((mermaid) => {
    if (initializedTheme !== theme) {
      // Else a syntax error leaves mermaid's own error drawing in the page.
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true });
      initializedTheme = theme;
    }
    return mermaid;
  });
}

/**
 * Render mermaid `source` into `el`. On failure the element gets an error
 * note plus the original source so the diagram stays inspectable.
 */
export async function renderMermaidInto(
  el: HTMLElement,
  source: string,
  theme: 'dark' | 'default',
): Promise<void> {
  try {
    const mermaid = await loadMermaid(theme);
    const { svg } = await mermaid.render(`axn-mmd-${++counter}`, source.trim());
    el.innerHTML = svg;
    untitleSvg(el);
  } catch (e) {
    el.innerHTML = '';
    const note = document.createElement('div');
    note.className = 'axn-mermaid-error';
    note.textContent = `mermaid: ${e instanceof Error ? e.message : String(e)}`;
    const pre = document.createElement('pre');
    pre.textContent = source;
    el.append(note, pre);
  }
}

/**
 * Mermaid puts a `<title>` on the diagram's root `<svg>`; WebKit shows it as
 * a native tooltip over the whole diagram whenever the pointer rests on it.
 * Keep the text for assistive tech as `aria-label` and drop the element.
 * `<title>`s on individual nodes (mermaid's tooltip directive) stay.
 */
export function untitleSvg(el: Element): void {
  for (const svg of el.querySelectorAll('svg')) {
    if (svg.parentElement?.closest('svg')) continue; // only root svgs
    for (const title of [...svg.children].filter((c) => c.tagName.toLowerCase() === 'title')) {
      const text = title.textContent?.trim();
      if (text && !svg.getAttribute('aria-label')) svg.setAttribute('aria-label', text);
      title.remove();
    }
  }
}
