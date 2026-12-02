import { describe, expect, it } from 'vitest';
import {
  mrHiddenByFlags,
  mrIsStale,
  mrLastActivity,
  mrMatches,
  mrVisible,
  sortMrs,
  type MrListItem,
} from './mrList';

const NOW = Date.parse('2025-06-15T12:00:00Z');

function item(over: Partial<MrListItem> = {}): MrListItem {
  return {
    title: 'Fix the thing',
    reference: '!75',
    project: 'group/proj',
    sourceBranch: 'fix/thing',
    targetBranch: 'main',
    author: 'alice',
    assignees: ['bob'],
    draft: false,
    updatedAt: '2025-06-14T10:00:00Z',
    ...over,
  };
}

describe('mrMatches', () => {
  it('empty query matches everything', () => {
    expect(mrMatches(item(), '')).toBe(true);
    expect(mrMatches(item(), undefined)).toBe(true);
    expect(mrMatches(item(), '   ')).toBe(true);
  });

  it('matches title, ref, project, branches, author, assignees', () => {
    expect(mrMatches(item(), 'fix the')).toBe(true);
    expect(mrMatches(item(), '!75')).toBe(true);
    expect(mrMatches(item(), 'group/proj')).toBe(true);
    expect(mrMatches(item(), 'fix/thing')).toBe(true);
    expect(mrMatches(item(), 'main')).toBe(true);
    expect(mrMatches(item(), 'ALICE')).toBe(true);
    expect(mrMatches(item(), 'bob')).toBe(true);
    expect(mrMatches(item(), 'carol')).toBe(false);
  });
});

describe('mrLastActivity', () => {
  it('uses updatedAt when no thread summary exists', () => {
    expect(mrLastActivity(item())).toBe(Date.parse('2025-06-14T10:00:00Z'));
  });

  it('a newer thread comment wins over updatedAt', () => {
    const mr = item({
      threadSummary: { lastComment: { author: 'bob', at: '2025-06-15T09:00:00Z' } },
    });
    expect(mrLastActivity(mr)).toBe(Date.parse('2025-06-15T09:00:00Z'));
  });

  it('returns 0 when neither parses', () => {
    expect(mrLastActivity(item({ updatedAt: '' }))).toBe(0);
  });
});

describe('mrIsStale', () => {
  it('old activity is stale, fresh is not', () => {
    const old = item({ updatedAt: '2025-05-01T00:00:00Z' });
    const fresh = item({ updatedAt: '2025-06-14T00:00:00Z' });
    expect(mrIsStale(old, 14, NOW)).toBe(true);
    expect(mrIsStale(fresh, 14, NOW)).toBe(false);
  });

  it('a fresh comment rescues an old updatedAt', () => {
    const mr = item({
      updatedAt: '2025-05-01T00:00:00Z',
      threadSummary: { lastComment: { author: 'bob', at: '2025-06-14T00:00:00Z' } },
    });
    expect(mrIsStale(mr, 14, NOW)).toBe(false);
  });

  it('no signal counts as stale; disabled threshold never hides', () => {
    expect(mrIsStale(item({ updatedAt: '' }), 14, NOW)).toBe(true);
    expect(mrIsStale(item({ updatedAt: '' }), 0, NOW)).toBe(false);
  });
});

describe('mrVisible / mrHiddenByFlags', () => {
  const filter = { query: '', hideDrafts: true, hideStale: true, staleDays: 14, now: NOW };

  it('hides drafts and stale items', () => {
    expect(mrVisible(item({ draft: true }), filter)).toBe(false);
    expect(mrVisible(item({ updatedAt: '2025-01-01T00:00:00Z' }), filter)).toBe(false);
    expect(mrVisible(item(), filter)).toBe(true);
  });

  it('query mismatch hides without counting as flag-hidden', () => {
    const mr = item({ draft: true });
    expect(mrVisible(mr, { ...filter, query: 'nope' })).toBe(false);
    expect(mrHiddenByFlags(mr, { ...filter, query: 'nope' })).toBe(false);
    expect(mrHiddenByFlags(mr, filter)).toBe(true);
  });
});

describe('sortMrs', () => {
  const a = item({ title: 'a', updatedAt: '2025-06-01T00:00:00Z' });
  const b = item({ title: 'b', updatedAt: '2025-06-10T00:00:00Z' });
  const c = item({ title: 'c', updatedAt: '2025-06-05T00:00:00Z' });
  const all = [a, b, c];

  it('newest and oldest order by last activity', () => {
    expect(sortMrs(all, 'newest', () => false).map((m) => m.title)).toEqual(['b', 'c', 'a']);
    expect(sortMrs(all, 'oldest', () => false).map((m) => m.title)).toEqual(['a', 'c', 'b']);
  });

  it('attention puts flagged items first, then activity', () => {
    const flagged = (m: MrListItem) => m.title === 'c';
    expect(sortMrs(all, 'attention', flagged).map((m) => m.title)).toEqual(['c', 'b', 'a']);
  });
});
