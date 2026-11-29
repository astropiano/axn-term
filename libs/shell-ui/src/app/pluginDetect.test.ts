import { describe, it, expect } from 'vitest';
import { pluginDetections } from './pluginDetect';
import type { SessionViewPlugin } from './session-plugins/plugin';

const plugin = (over: Partial<SessionViewPlugin>): SessionViewPlugin =>
  ({ id: 'x', title: 'x', ...over }) as SessionViewPlugin;

describe('pluginDetections', () => {
  it('lists opt-in plugins whose detect executable resolved', () => {
    const p = plugin({ id: 'gh-pr', defaultEnabled: false, detect: ['gh'] });
    expect(pluginDetections([p], {}, { gh: true })).toEqual([
      { plugin: p, found: ['gh'] },
    ]);
  });

  it('skips plugins with a written enabled — true or false', () => {
    const p = plugin({ id: 'gh-pr', defaultEnabled: false, detect: ['gh'] });
    expect(pluginDetections([p], { 'gh-pr': { enabled: true } }, { gh: true })).toEqual([]);
    expect(pluginDetections([p], { 'gh-pr': { enabled: false } }, { gh: true })).toEqual([]);
  });

  it('skips default-enabled, unresolved and undeclared plugins', () => {
    const found = pluginDetections(
      [
        plugin({ id: 'a', defaultEnabled: true, detect: ['x'] }),
        plugin({ id: 'b', defaultEnabled: false, detect: ['missing'] }),
        plugin({ id: 'c', defaultEnabled: false }),
      ],
      {},
      { x: true, missing: false },
    );
    expect(found).toEqual([]);
  });

  it('honours settingsKey and reports only resolved names', () => {
    const p = plugin({ id: 'p', settingsKey: 'pk', defaultEnabled: false, detect: ['a', 'b'] });
    expect(pluginDetections([p], {}, { a: true, b: false })[0].found).toEqual(['a']);
    expect(pluginDetections([p], { pk: { enabled: false } }, { a: true, b: false })).toEqual([]);
  });
});
