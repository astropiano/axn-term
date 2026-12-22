import { describe, expect, it } from 'vitest';
import { entryScore, fuzzyScore, recentAfter, searchEntries, type SearchEntry } from './commandSearch';

const entries: SearchEntry[] = [
  { id: 'session.new', title: 'New session', group: 'Sessions', keywords: 'terminal shell' },
  { id: 'session.close', title: 'Close session', group: 'Sessions' },
  { id: 'session.rename', title: 'Rename session', group: 'Sessions' },
  { id: 'tab.new', title: 'New sub-shell tab', group: 'Tabs' },
  { id: 'tab.close', title: 'Close tab', group: 'Tabs' },
  { id: 'workspace.new', title: 'New workspace', group: 'Workspaces' },
  { id: 'settings.page:appearance', title: 'Appearance', group: 'Settings' },
  { id: 'window.reload', title: 'Reload window', group: 'Window' },
];

const ids = (list: SearchEntry[]) => list.map((e) => e.id);

describe('fuzzyScore', () => {
  it('finds letters in order, not necessarily together', () => {
    expect(fuzzyScore('nws', 'New session')).not.toBeNull();
    expect(fuzzyScore('clst', 'Close tab')).not.toBeNull();
    expect(fuzzyScore('RELOAD', 'Reload window')).not.toBeNull();
  });

  it('does not match letters out of order or missing', () => {
    expect(fuzzyScore('swn', 'New session')).toBeNull();
    expect(fuzzyScore('xyz', 'New session')).toBeNull();
  });

  it('ranks a whole word above scattered letters, and a start above a middle', () => {
    expect(fuzzyScore('new', 'New session')!).toBeGreaterThan(fuzzyScore('nes', 'New session')!);
    expect(fuzzyScore('ses', 'Session list')!).toBeGreaterThan(fuzzyScore('ses', 'New session')!);
    expect(fuzzyScore('tab', 'Close tab')!).toBeGreaterThan(fuzzyScore('tab', 'Stable')!);
  });

  it('prefers the starts of words: "ns" is New Session', () => {
    expect(fuzzyScore('ns', 'New session')!).toBeGreaterThan(fuzzyScore('ns', 'Rename session')!);
  });

  it('does not take letters that merely occur, far apart, for a match', () => {
    expect(fuzzyScore('web', 'New sub-shell tab')).toBeNull();
    expect(fuzzyScore('nst', 'New sub-shell tab')).not.toBeNull();
    expect(fuzzyScore('rnm', 'Rename session')).not.toBeNull();
  });

  it('matches everything with an empty term', () => {
    expect(fuzzyScore('', 'anything')).toBe(0);
  });
});

describe('entryScore', () => {
  it('wants every word, in the title, the keywords or the group', () => {
    expect(entryScore(entries[0], 'new terminal')).not.toBeNull();
    expect(entryScore(entries[6], 'settings appear')).not.toBeNull();
    expect(entryScore(entries[0], 'new docker')).toBeNull();
  });
});

describe('searchEntries', () => {
  it('lists everything in the order given, by group, without a query', () => {
    expect(ids(searchEntries(entries, ''))).toEqual(ids(entries));
  });

  it('keeps a group together even when its entries are apart in the table', () => {
    const scattered = [entries[0], entries[3], entries[1]];
    expect(ids(searchEntries(scattered, ''))).toEqual(['session.new', 'session.close', 'tab.new']);
  });

  it('puts the recently used first, the most recent at the top, under their own header', () => {
    const list = searchEntries(entries, '', ['window.reload', 'tab.close', 'gone'], 'Recently used');
    expect(ids(list).slice(0, 3)).toEqual(['window.reload', 'tab.close', 'session.new']);
    expect(list[0].group).toBe('Recently used');
    expect(list[1].group).toBe('Recently used');
    expect(list[2].group).toBe('Sessions');
    // Each entry once.
    expect(new Set(ids(list)).size).toBe(entries.length);
  });

  it('filters by the query and orders groups by their best match', () => {
    const list = searchEntries(entries, 'tab');
    expect(ids(list)).toEqual(['tab.close', 'tab.new']);
    const news = searchEntries(entries, 'new');
    expect(ids(news)).toEqual(['session.new', 'tab.new', 'workspace.new']);
  });

  it('keeps entries of one group in one run', () => {
    const list = searchEntries(entries, 'se');
    const groups = list.map((e) => e.group);
    const runs = groups.filter((g, i) => g !== groups[i - 1]);
    expect(new Set(runs).size).toBe(runs.length);
  });

  it('moves a recently used entry ahead of an equally good one', () => {
    expect(ids(searchEntries(entries, 'new'))[0]).toBe('session.new');
    expect(ids(searchEntries(entries, 'new', ['workspace.new']))[0]).toBe('workspace.new');
    // Under its own group while a query is typed, not under "Recently used".
    expect(searchEntries(entries, 'new', ['workspace.new'], 'Recently used')[0].group).toBe('Workspaces');
  });

  it('returns nothing when nothing matches', () => {
    expect(searchEntries(entries, 'zzz')).toEqual([]);
  });
});

describe('recentAfter', () => {
  it('moves the id to the front, once, and drops the oldest', () => {
    expect(recentAfter(['a', 'b', 'c'], 'b')).toEqual(['b', 'a', 'c']);
    expect(recentAfter(['a', 'b', 'c'], 'd', 3)).toEqual(['d', 'a', 'b']);
  });
});
