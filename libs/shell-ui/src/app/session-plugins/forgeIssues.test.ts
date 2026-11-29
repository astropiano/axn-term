import { describe, expect, it } from 'vitest';
import {
  findLocalIssueNumbers,
  issueKey,
  issueWebUrl,
  matchIssueSubject,
  parseIssueKey,
  parseIssueUrl,
  scanFullIssueRefs,
  sessionIssueCandidates,
  stateCategory,
  type ForgeIssueAdapter,
} from './forgeIssues';
import { ghIssueAdapter } from './ghIssues';
import { glabIssueAdapter } from './glabIssues';

describe('scanFullIssueRefs', () => {
  it('finds project-scoped refs, ignores bare numbers and jira keys', () => {
    const found = scanFullIssueRefs('fixed in a/b#123, also g/s/p#45 — not #6 or AIACC-1');
    expect(found.map((m) => [m.project, m.iid])).toEqual([
      ['a/b', 123],
      ['g/s/p', 45],
    ]);
  });

  it('keeps the whole project path; a trailing letter kills the match', () => {
    expect(scanFullIssueRefs('xa/b#1')?.map((m) => m.project)).toEqual(['xa/b']);
    expect(scanFullIssueRefs('a/b#1x')).toEqual([]);
    expect(scanFullIssueRefs('a/b#12345more')).toEqual([]);
  });

  it('a dotted first segment reads as the host — our own keys round-trip', () => {
    expect(scanFullIssueRefs('gitlab.com/g/p#2')[0]).toMatchObject({
      host: 'gitlab.com',
      project: 'g/p',
      iid: 2,
    });
    expect(scanFullIssueRefs('o/r#5')[0]).toMatchObject({
      host: undefined,
      project: 'o/r',
      iid: 5,
    });
  });
});

describe('findLocalIssueNumbers', () => {
  it('finds #N, issue-N, issues/N and leading N-slug forms', () => {
    expect(findLocalIssueNumbers('see #123 and issue-45')).toEqual([123, 45]);
    expect(findLocalIssueNumbers('123-fix-the-thing')).toEqual([123]);
    expect(findLocalIssueNumbers('feat/45-desc')).toEqual([45]);
    expect(findLocalIssueNumbers('issues/9')).toEqual([9]);
  });

  it('ignores versions and plain numbers', () => {
    expect(findLocalIssueNumbers('v3.2 release-4')).toEqual([]);
    expect(findLocalIssueNumbers('#0 #x')).toEqual([]);
  });
});

describe('issueKey / parseIssueKey', () => {
  it('round-trips host/project/iid', () => {
    const key = issueKey('GitLab.com', 'g/sub/proj', 7);
    expect(key).toBe('gitlab.com/g/sub/proj#7');
    expect(parseIssueKey(key)).toEqual({ host: 'gitlab.com', project: 'g/sub/proj', iid: 7 });
    expect(parseIssueKey('not-a-key')).toBeUndefined();
    expect(parseIssueKey('h/p#0')).toBeUndefined();
  });
});

describe('parseIssueUrl', () => {
  it('parses github and gitlab issue urls', () => {
    expect(parseIssueUrl('https://github.com/o/r/issues/12')).toEqual({
      forge: 'github',
      host: 'github.com',
      project: 'o/r',
      iid: 12,
    });
    expect(parseIssueUrl('https://gitlab.internal/g/sub/p/-/issues/3')).toEqual({
      forge: 'gitlab',
      host: 'gitlab.internal',
      project: 'g/sub/p',
      iid: 3,
    });
    expect(parseIssueUrl('https://gitlab.com/g/p/-/work_items/9')?.iid).toBe(9);
    expect(parseIssueUrl('https://github.com/o/r/pull/12')).toBeUndefined();
    expect(parseIssueUrl('https://jira.x/browse/A-1')).toBeUndefined();
  });
});

describe('sessionIssueCandidates', () => {
  const base = { mrTitles: [], branch: 'main', name: 'work', cwd: '/x/y' };

  it('prefers identifiers, then mr titles, then branch', () => {
    expect(
      sessionIssueCandidates({
        ...base,
        identifiers: [{ value: 'github.com/o/r#5', source: 'gh-issues' }],
        branch: '7-fix',
      }),
    ).toEqual({ local: [], refs: [{ host: 'github.com', project: 'o/r', iid: 5 }] });
    expect(
      sessionIssueCandidates({ ...base, mrTitles: ['feat(x): closes #9'], branch: '7-fix' }),
    ).toEqual({ local: [9], refs: [] });
    expect(sessionIssueCandidates({ ...base, branch: '7-fix' })).toEqual({
      local: [7],
      refs: [],
    });
  });

  it('merges refs across mr titles and ignores foreign identifiers', () => {
    const c = sessionIssueCandidates({
      ...base,
      identifiers: [{ value: 'AIACC-1', source: 'jira' }],
      mrTitles: ['fix a/b#1 and #2'],
      branch: 'main',
    });
    expect(c.refs).toEqual([{ project: 'a/b', iid: 1 }]);
    expect(c.local).toEqual([2]);
  });

  it('falls back to name, then cwd basename', () => {
    expect(sessionIssueCandidates({ ...base, branch: 'main', name: 'on #4' }).local).toEqual([4]);
    expect(
      sessionIssueCandidates({ ...base, branch: 'main', name: '', cwd: '/x/11-fix' }).local,
    ).toEqual([11]);
  });
});

const gh = ghIssueAdapter as ForgeIssueAdapter;

describe('matchIssueSubject', () => {
  const mr = {
    title: 'fix(x): closes #42',
    sourceBranch: '42-fix',
    url: 'https://github.com/o/r/pull/7',
  };

  it('resolves a bare ref against the MR project+host', () => {
    expect(matchIssueSubject({ mr }, gh, undefined)).toBe('github.com/o/r#42');
  });

  it('a full ref in vars keeps its project, host defaults', () => {
    expect(matchIssueSubject({ vars: { ticket: 'g/p#3' } }, glabIssueAdapter, 'gl.internal')).toBe(
      'gl.internal/g/p#3',
    );
  });

  it('bare session refs without an mr cannot name a repo', () => {
    expect(matchIssueSubject({ session: { branch: '5-fix', name: '#6' } }, gh, undefined)).toBe(
      undefined,
    );
  });

  it('mr host wins for full refs', () => {
    expect(
      matchIssueSubject(
        { mr: { title: 'x', sourceBranch: '', url: 'https://ghes.corp/o/r/pull/1' }, vars: { ticket: 'a/b#2' } },
        gh,
        undefined,
      ),
    ).toBe('ghes.corp/a/b#2');
  });
});

describe('gh adapter', () => {
  it('parses gh issue view json', () => {
    const out = JSON.stringify({
      number: 74,
      title: 'ACP follow-ups',
      state: 'OPEN',
      url: 'https://github.com/astropiano/axn-term/issues/74',
      assignees: [{ login: 'me' }],
      labels: [{ name: 'bug' }],
      updatedAt: '2026-11-27T22:30:44Z',
    });
    expect(ghIssueAdapter.parseIssue(out, { host: 'github.com', project: 'astropiano/axn-term' })).toEqual({
      key: 'github.com/astropiano/axn-term#74',
      iid: 74,
      project: 'astropiano/axn-term',
      title: 'ACP follow-ups',
      state: 'opened',
      url: 'https://github.com/astropiano/axn-term/issues/74',
      assignees: ['me'],
      labels: ['bug'],
      updatedAt: '2026-11-27T22:30:44Z',
    });
  });

  it('parses the graphql search and skips non-issue nodes', () => {
    const out = JSON.stringify({
      data: {
        search: {
          nodes: [
            {
              number: 9,
              title: 'T',
              state: 'CLOSED',
              url: 'https://github.com/o/r/issues/9',
              repository: { nameWithOwner: 'o/r' },
              assignees: { nodes: [{ login: 'a' }] },
              labels: { nodes: [{ name: 'x' }] },
            },
            { number: 1 },
            null,
          ],
        },
      },
    });
    expect(ghIssueAdapter.parseSearch(out, { host: 'github.com' })).toEqual([
      {
        key: 'github.com/o/r#9',
        iid: 9,
        project: 'o/r',
        title: 'T',
        state: 'closed',
        url: 'https://github.com/o/r/issues/9',
        assignees: ['a'],
        labels: ['x'],
        updatedAt: undefined,
      },
    ]);
  });

  it('builds commands: -R host for GHES, quoted search, url-escaping', () => {
    expect(ghIssueAdapter.projectIssueCommand('o/r', 5, 'github.com')).toContain("-R 'o/r'");
    expect(ghIssueAdapter.projectIssueCommand('o/r', 5, 'ghes.corp')).toContain("-R 'ghes.corp/o/r'");
    const cmd = ghIssueAdapter.searchCommand('repo:o/r is:open "hi"', 'github.com');
    expect(cmd).toContain('gh api graphql');
    expect(cmd).not.toContain('"hi"');
    expect(ghIssueAdapter.isNotFound('Could not resolve to an Issue')).toBe(true);
  });
});

describe('glab adapter', () => {
  const raw = {
    iid: 2,
    title: 'More usage',
    state: 'opened',
    web_url: 'https://gitlab.com/g/p/-/work_items/2',
    references: { full: 'g/p#2' },
    assignees: [{ username: 'me' }],
    labels: ['docs'],
    updated_at: '2024-05-22T16:42:47Z',
  };

  it('parses a REST issue into host/project/key', () => {
    expect(
      glabIssueAdapter.parseIssue(JSON.stringify(raw), { host: 'gitlab.com', project: 'g/p' }),
    ).toEqual({
      key: 'gitlab.com/g/p#2',
      iid: 2,
      project: 'g/p',
      title: 'More usage',
      state: 'opened',
      url: 'https://gitlab.com/g/p/-/work_items/2',
      assignees: ['me'],
      labels: ['docs'],
      updatedAt: '2024-05-22T16:42:47Z',
    });
  });

  it('parses the issues search array', () => {
    expect(glabIssueAdapter.parseSearch(JSON.stringify([raw, { iid: 0 }]), { host: 'gitlab.com' })).toHaveLength(1);
    expect(glabIssueAdapter.parseSearch('nope', { host: 'gitlab.com' })).toEqual([]);
  });

  it('builds commands: :fullpath in repo, encoded project path, filter query', () => {
    expect(glabIssueAdapter.sessionIssueCommand(4)).toContain('projects/:fullpath/issues/4');
    expect(glabIssueAdapter.projectIssueCommand('g/sub/p', 4, 'gl.internal')).toContain(
      "projects/g%2Fsub%2Fp/issues/4\" --hostname 'gl.internal'",
    );
    const cmd = glabIssueAdapter.searchCommand('scope=assigned_to_me&state=opened', 'gitlab.com');
    expect(cmd).toContain('issues?scope=assigned_to_me&state=opened&per_page=100');
    expect(cmd).not.toContain('--hostname');
  });
});

describe('shared helpers', () => {
  it('maps state to status categories and web urls', () => {
    expect(stateCategory('closed')).toBe('done');
    expect(stateCategory('opened')).toBe('new');
    expect(issueWebUrl('gitlab', 'h', 'g/p', 3)).toBe('https://h/g/p/-/issues/3');
    expect(issueWebUrl('github', 'h', 'o/r', 3)).toBe('https://h/o/r/issues/3');
  });
});
