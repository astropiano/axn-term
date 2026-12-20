import { describe, expect, it } from 'vitest';
import { pileFull } from './ThemeEffect';

describe('pileFull', () => {
  it('is full once the drift averages ≥ 95% of the cap', () => {
    expect(pileFull([30, 29, 30, 28.5], 30)).toBe(true);
  });

  it('forgives a couple of lagging columns', () => {
    // avg 29 ≥ 28.5 even though the last column is well under the cap
    expect(pileFull([30, 30, 30, 26], 30)).toBe(true);
  });

  it('is not full while the drift is still building', () => {
    expect(pileFull([30, 30, 12, 30], 30)).toBe(false);
  });

  it('is never "full" on an empty drift', () => {
    expect(pileFull([], 30)).toBe(false);
  });
});
