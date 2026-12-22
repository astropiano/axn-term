import { beforeEach, expect, it, vi } from 'vitest';
import type { ITerminalAddon } from '@xterm/xterm';

const created = vi.hoisted(() => ({ canvas: 0 }));
vi.mock('@xterm/addon-canvas', () => ({
  CanvasAddon: class {
    constructor() {
      created.canvas += 1;
    }
    activate() {}
    dispose() {}
  },
}));

function fakeTerm() {
  const addons: ITerminalAddon[] = [];
  return { addons, options: {}, loadAddon: (a: ITerminalAddon) => void addons.push(a) };
}

let mod: typeof import('./terminalRenderer');
beforeEach(async () => {
  created.canvas = 0;
  vi.resetModules();
  mod = await import('./terminalRenderer');
});

it('draws with the DOM renderer until the canvas renderer has loaded', async () => {
  const term = fakeTerm();
  const { applied } = mod.applyTerminalRenderer(term, 'canvas');
  expect(applied).toBe('dom');
  expect(term.addons).toHaveLength(0);
  await mod.loadCanvasRenderer();
  await vi.waitFor(() => expect(term.addons).toHaveLength(1));
  // Loaded now: the next terminal gets it right away.
  expect(mod.applyTerminalRenderer(fakeTerm(), 'canvas').applied).toBe('canvas');
});

it('leaves a terminal alone that was disposed while the renderer loaded', async () => {
  const term = fakeTerm();
  mod.applyTerminalRenderer(term, 'canvas').dispose();
  await mod.loadCanvasRenderer();
  await new Promise((r) => setTimeout(r, 0));
  expect(term.addons).toHaveLength(0);
  expect(created.canvas).toBe(0);
});
