import { afterEach, describe, expect, it } from 'vitest';
import { setTrackerExec } from './exec';
import { githubProvider } from './github';
import { gitlabProvider } from './gitlab';
import { jiraProvider } from './jira';
import { boardFacets, filterTerm, matchesFilter, parseFilter, setFilterTerm, sortItems, type Board, type TrackerItem } from './model';
import { load, peek, resetTrackerStore } from './store';

afterEach(() => {
  setTrackerExec(undefined);
  resetTrackerStore();
});

const item = (over: Partial<TrackerItem> = {}): TrackerItem => ({
  key: 'github.com/o/r#1',
  ref: 'o/r#1',
  kind: 'issue',
  title: 'Login fails on Safari',
  status: 'Todo',
  category: 'new',
  project: 'o/r',
  assignees: [{ login: 'ada', name: 'Ada Lovelace' }],
  labels: [{ name: 'bug' }, { name: 'good first issue' }],
  updatedAt: '2026-11-01T00:00:00Z',
  type: 'Bug',
  ...over,
});

describe('filter syntax', () => {
  it('parses qualifiers, quotes and negation', () => {
    expect(parseFilter('label:"good first issue" -is:pr safari')).toEqual([
      { key: 'label', value: 'good first issue', negate: false },
      { key: 'is', value: 'pr', negate: true },
      { key: undefined, value: 'safari', negate: false },
    ]);
  });

  it('matches each qualifier', () => {
    const i = item();
    expect(matchesFilter(i, 'label:"good first"')).toBe(true);
    expect(matchesFilter(i, 'assignee:lovelace repo:o/r type:bug is:issue is:open')).toBe(true);
    expect(matchesFilter(i, 'assignee:@me', 'ada')).toBe(true);
    expect(matchesFilter(i, 'assignee:@me', 'bob')).toBe(false);
    expect(matchesFilter(i, 'assignee:@me')).toBe(false);
    expect(matchesFilter(i, 'assignee:none')).toBe(false);
    expect(matchesFilter(item({ assignees: [] }), 'assignee:none')).toBe(true);
    expect(matchesFilter(i, '-label:bug')).toBe(false);
    expect(matchesFilter(i, 'is:pr')).toBe(false);
    expect(matchesFilter(item({ category: 'done' }), 'is:closed')).toBe(true);
    expect(matchesFilter(i, 'status:todo')).toBe(true);
  });

  it('treats an unknown key as text', () => {
    expect(matchesFilter(item({ title: 'see http://x' }), 'http://x')).toBe(true);
  });

  it('sets, replaces and clears one key without touching the rest', () => {
    expect(setFilterTerm('safari label:bug', 'label', 'good first issue')).toBe('safari label:"good first issue"');
    expect(setFilterTerm('safari label:bug -label:perf', 'label', undefined)).toBe('safari -label:perf');
    expect(filterTerm('assignee:@me x', 'assignee')).toBe('@me');
  });
});

describe('sorting and facets', () => {
  const a = item({ key: 'a', ref: 'o/r#2', title: 'b', updatedAt: '2026-11-02T00:00:00Z' });
  const b = item({ key: 'b', ref: 'o/r#10', title: 'a', updatedAt: '2026-10-01T00:00:00Z' });
  it('sorts by updated, oldest, title and number; board keeps order', () => {
    expect(sortItems([b, a], 'updated').map((i) => i.key)).toEqual(['a', 'b']);
    expect(sortItems([a, b], 'oldest').map((i) => i.key)).toEqual(['b', 'a']);
    expect(sortItems([a, b], 'title').map((i) => i.key)).toEqual(['b', 'a']);
    expect(sortItems([a, b], 'ref').map((i) => i.key)).toEqual(['b', 'a']);
    expect(sortItems([b, a], 'board').map((i) => i.key)).toEqual(['b', 'a']);
  });
  it('counts facets, most used first', () => {
    const f = boardFacets([a, b, item({ key: 'c', labels: [{ name: 'perf' }], assignees: [] })]);
    expect(f.labels[0]).toEqual({ value: 'bug', label: 'bug', count: 2 });
    expect(f.assignees).toEqual([{ value: 'ada', label: 'Ada Lovelace', count: 3 - 1 }]);
  });
});

describe('loading every item', () => {
  it('github pages to the end, reports progress and the viewer', async () => {
    const total = 1250;
    setTrackerExec(async (cmd) => {
      const after = Number(/after='?(\d+)/.exec(cmd)?.[1] ?? 0);
      const nodes = Array.from({ length: Math.min(100, total - after) }, (_, k) => ({
        id: `I${after + k}`,
        fieldValues: { nodes: [] },
        content: { __typename: 'Issue', number: after + k + 1, title: 't', url: 'u', state: 'OPEN', repository: { nameWithOwner: 'o/r' }, assignees: { nodes: [] }, labels: { nodes: [] } },
      }));
      const next = after + 100;
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          node: { fields: { nodes: [] }, items: { totalCount: total, pageInfo: { hasNextPage: next < total, endCursor: String(next) }, nodes } },
        },
      });
    });
    const seen: number[] = [];
    const board = await githubProvider.loadBoard!({ id: 'P', title: 'P' }, {}, (b) => seen.push(b.items.length));
    expect(board.items).toHaveLength(total);
    expect(board.truncated).toBe(false);
    expect(board.total).toBe(total);
    expect(board.viewer).toBe('me');
    expect(seen).toEqual([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200]);
  });

  it('jira pages by what came back, even when the server caps maxResults', async () => {
    const total = 230;
    setTrackerExec(async (cmd) => {
      if (cmd.includes('/configuration')) return `${JSON.stringify({ columnConfig: { columns: [{ name: 'To Do', statuses: [{ id: '1' }] }] } })}\n200`;
      if (cmd.includes('/myself')) return `${JSON.stringify({ accountId: 'acc' })}\n200`;
      const start = Number(/startAt=(\d+)/.exec(cmd)?.[1] ?? 0);
      // Server returns at most 50 per page whatever was asked.
      const issues = Array.from({ length: Math.max(0, Math.min(50, total - start)) }, (_, k) => ({
        key: `A-${start + k}`,
        fields: { summary: 's', status: { id: '1', name: 'To Do', statusCategory: { key: 'new' } }, project: { key: 'A' } },
      }));
      return `${JSON.stringify({ issues, total })}\n200`;
    });
    const settings = { jira: { enabled: true, baseUrl: 'https://x.atlassian.net', email: 'e', projectKeys: 'ABC', token: 't' } };
    const board = await jiraProvider.loadBoard!({ id: '1', title: 'B' }, settings);
    expect(board.items).toHaveLength(total);
    expect(new Set(board.items.map((i) => i.key)).size).toBe(total);
    expect(board.viewer).toBe('acc');
    expect(board.truncated).toBe(false);
  });

  it('gitlab pages open issues to the end and only recent closed ones', async () => {
    const calls: string[] = [];
    setTrackerExec(async (cmd) => {
      calls.push(cmd);
      if (cmd.includes("'user'")) return JSON.stringify({ id: 1, username: 'me' });
      if (/boards\/1'/.test(cmd)) return JSON.stringify({ id: 1, lists: [] });
      const page = Number(/&page=(\d+)/.exec(cmd)?.[1] ?? 1);
      const open = cmd.includes('state=opened');
      const n = open ? (page <= 3 ? 100 : 20) : 0;
      return JSON.stringify(
        Array.from({ length: n }, (_, k) => ({ iid: page * 1000 + k, title: 't', state: 'opened', web_url: 'u', references: { full: `g/p#${k}` }, labels: [], assignees: [] })),
      );
    });
    const board = await gitlabProvider.loadBoard!({ id: 'project:g/p:1', title: 'B' }, {});
    expect(board.items).toHaveLength(320);
    expect(board.viewer).toBe('me');
    expect(calls.some((c) => c.includes('state=closed') && c.includes('updated_after='))).toBe(true);
  });
});

describe('store progress', () => {
  it('shows partial pages on first load, but not over data already shown', async () => {
    let finish!: (b: number[]) => void;
    const p = load<number[]>(
      'k',
      (progress) => {
        progress([1]);
        return new Promise((r) => (finish = r));
      },
      { ttl: 0 },
    );
    expect(peek<number[]>('k')).toMatchObject({ data: [1], loading: true });
    finish([1, 2]);
    await p;
    expect(peek<number[]>('k')).toMatchObject({ data: [1, 2], loading: false });

    const q = load<number[]>(
      'k',
      (progress) => {
        progress([9]);
        return Promise.resolve([1, 2, 3]);
      },
      { ttl: 0, force: true },
    );
    expect(peek<number[]>('k').data).toEqual([1, 2]);
    await q;
    expect(peek<number[]>('k').data).toEqual([1, 2, 3]);
  });
});

export type { Board };

describe('detail facts', () => {
  it('github: branch, review, checks, conflicts, changes, milestone, linked PRs', async () => {
    const { githubFacts } = await import('./github');
    expect(
      githubFacts({
        headRefName: 'fix/x',
        baseRefName: 'main',
        reviewDecision: 'APPROVED',
        mergeable: 'CONFLICTING',
        additions: 3,
        deletions: 1,
        changedFiles: 2,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: 'EXPECTED' } } }] },
        milestone: { title: 'v1' },
        closedByPullRequestsReferences: { nodes: [{ number: 9, url: 'u', repository: { nameWithOwner: 'o/r' } }] },
      } as never),
    ).toEqual([
      { kind: 'branch', value: 'fix/x → main' },
      { kind: 'review', value: 'approved' },
      { kind: 'checks', value: 'pending' },
      { kind: 'mergeable', value: 'conflicting' },
      { kind: 'changes', value: '+3 −1 · 2' },
      { kind: 'milestone', value: 'v1', url: undefined },
      { kind: 'linked', value: 'o/r#9', url: 'u' },
    ]);
  });

  it('gitlab: pipeline, merge status, due date, weight', async () => {
    const { gitlabFacts } = await import('./gitlab');
    expect(
      gitlabFacts({ source_branch: 'a', target_branch: 'main', head_pipeline: { status: 'failed', web_url: 'p' }, detailed_merge_status: 'not_approved', due_date: '2026-12-01', weight: 3 } as never),
    ).toEqual([
      { kind: 'branch', value: 'a → main' },
      { kind: 'checks', value: 'failure', url: 'p' },
      { kind: 'review', value: 'review_required' },
      { kind: 'due', value: '2026-12-01' },
      { kind: 'weight', value: '3' },
    ]);
  });

  it('jira: priority, parent, fix versions, due, estimate', async () => {
    const { jiraFacts } = await import('./jira');
    expect(
      jiraFacts('https://x', {
        fields: { priority: { name: 'High' }, parent: { key: 'A-1', fields: { summary: 'Epic' } }, fixVersions: [{ name: '1.2' }], duedate: '2026-12-24', timetracking: { remainingEstimate: '2d' } },
      } as never),
    ).toEqual([
      { kind: 'priority', value: 'High' },
      { kind: 'linked', value: 'A-1 · Epic', url: 'https://x/browse/A-1' },
      { kind: 'milestone', value: '1.2' },
      { kind: 'due', value: '2026-12-24' },
      { kind: 'estimate', value: '2d' },
    ]);
  });
});
