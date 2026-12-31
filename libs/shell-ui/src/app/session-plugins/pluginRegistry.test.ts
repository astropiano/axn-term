import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Loaded here, not inside a test: a cold load of every plugin takes seconds.
import * as index from './index';
import * as seeded from './pluginRegistry';
import type { SessionViewPlugin } from './plugin';

const dir = path.dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(file, 'utf8');

/** A fresh registry (and icon list) per test — both hold module state. */
async function freshRegistry() {
  vi.resetModules();
  return import('./pluginRegistry');
}

const plugin = (id: string, title = id): SessionViewPlugin => ({ id, title });

afterEach(() => {
  vi.resetModules();
});

describe('pluginRegistry', () => {
  it('is empty on its own: the leaf does not pull in the plugin list', async () => {
    const registry = await freshRegistry();
    expect(registry.getSessionViewPlugins()).toEqual([]);
  });

  it('is seeded by index.ts with its list, in list order', async () => {
    const src = source(path.join(dir, 'index.ts'));
    const list = /const defaultPlugins: SessionViewPlugin\[\] = \[([^\]]*)\]/.exec(src)![1];
    const names = [...list.matchAll(/\w+/g)].map((m) => m[0]);
    expect(names.length).toBeGreaterThan(20);
    const expected = await Promise.all(
      names.map(async (name) => {
        const file = new RegExp(`^import \\{ ${name} \\} from '(.+)';$`, 'm').exec(src)![1];
        return ((await import(/* @vite-ignore */ file)) as Record<string, SessionViewPlugin>)[name];
      }),
    );
    expect(seeded.getSessionViewPlugins().map((p) => p.id)).toEqual(expected.map((p) => p.id));
    // Both entry points are the same functions over the same list.
    expect(index.getSessionViewPlugins).toBe(seeded.getSessionViewPlugins);
    expect(index.registerSessionViewPlugin).toBe(seeded.registerSessionViewPlugin);
  });

  it('register appends a new plugin and moves a replaced one to the end', async () => {
    const { getSessionViewPlugins, registerSessionViewPlugin, seedSessionViewPlugins } =
      await freshRegistry();
    seedSessionViewPlugins([plugin('a'), plugin('b')]);
    const before = getSessionViewPlugins();
    registerSessionViewPlugin(plugin('c'));
    expect(getSessionViewPlugins().map((p) => p.id)).toEqual(['a', 'b', 'c']);
    registerSessionViewPlugin(plugin('a', 'A2'));
    expect(getSessionViewPlugins().map((p) => p.title)).toEqual(['b', 'c', 'A2']);
    // A new array each time — a list read earlier does not change.
    expect(before.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('seeding and registering also feed the icon list', async () => {
    const { registerSessionViewPlugin, seedSessionViewPlugins } = await freshRegistry();
    const { resolveProcessIcon } = await import('../iconModel');
    seedSessionViewPlugins([{ ...plugin('a'), logo: 'Anchor', processPattern: /^aa$/ }]);
    registerSessionViewPlugin({ ...plugin('b'), logo: 'Bot', processPattern: /^bb$/ });
    expect(resolveProcessIcon('aa', {})).toBe('Anchor');
    expect(resolveProcessIcon('bb', {})).toBe('Bot');
  });
});

/** The file a relative import points at, or undefined (styles, assets). */
function resolveImport(from: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(from), spec);
  return ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((ext) => base + ext).find(existsSync);
}

/** Relative static imports and re-exports of a file; `import type` ones are erased, so left out. */
function runtimeImports(file: string): string[] {
  const statements = source(file).matchAll(
    /^(?:import|export)\s+(?!type\b)(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]*)['"]/gm,
  );
  return [...statements].flatMap((m) => resolveImport(file, m[1]) ?? []);
}

/** Everything `file` loads, directly or not. Holds `file` itself only when it is in a cycle. */
function reachable(file: string): Set<string> {
  const seen = new Set<string>();
  const queue = [file];
  for (let next = queue.pop(); next; next = queue.pop()) {
    for (const dep of runtimeImports(next)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  return seen;
}

describe('the MR plugins stay out of an import cycle (#223)', () => {
  const file = (name: string) => path.join(dir, name);

  it.each(['glabMr.tsx', 'ghPr.tsx'])('%s does not import ./index', (name) => {
    expect(source(file(name))).not.toMatch(/['"]\.(?:\/|\/index)?['"]/);
  });

  it.each(['glabMr.tsx', 'ghPr.tsx', 'pluginRegistry.ts', 'mrModel.ts', 'mrChips.tsx'])(
    '%s reaches neither the plugin list nor itself',
    (name) => {
      const deps = reachable(file(name));
      expect(deps).not.toContain(file('index.ts'));
      expect(deps).not.toContain(file(name));
    },
  );

  it('the shared modules do not load a plugin file', () => {
    for (const name of ['pluginRegistry.ts', 'mrModel.ts', 'mrChips.tsx']) {
      const deps = reachable(file(name));
      expect(deps).not.toContain(file('glabMr.tsx'));
      expect(deps).not.toContain(file('ghPr.tsx'));
    }
  });

  it('the walk itself sees the imports', () => {
    expect(reachable(file('index.ts'))).toContain(file('ghPr.tsx'));
    expect(reachable(file('ghPr.tsx'))).toContain(file('glabMr.tsx'));
    expect(reachable(file('glabMr.tsx'))).toContain(file('mrStatus.tsx'));
  });
});
