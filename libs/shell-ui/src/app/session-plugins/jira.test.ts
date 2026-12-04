import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEYCHAIN_SERVICE,
  buildRequestScript,
  findIssueKey,
  issueEnrichment,
  jiraConfig,
  jiraPlugin,
  matchSubject,
  parseBulkFetch,
  parseProjectKeys,
  sessionsTicketKeys,
  splitStatus,
  type JiraConfig,
} from './jira';

const base = {
  enabled: true,
  baseUrl: 'https://example.atlassian.net/',
  email: 'me@example.com',
  projectKeys: 'AIACC, mgnl',
};

describe('parseProjectKeys', () => {
  it('accepts comma/space lists and YAML lists, uppercases, dedupes', () => {
    expect(parseProjectKeys('AIACC, mgnl;AIACC  VECTORDB')).toEqual(['AIACC', 'MGNL', 'VECTORDB']);
    expect(parseProjectKeys(['aiacc', 'MGNL'])).toEqual(['AIACC', 'MGNL']);
    expect(parseProjectKeys('1BAD, A')).toEqual([]);
  });
});

describe('parseBoardId', () => {
  it('takes an id, a number or the URL of the board page', () => {
    expect(parseBoardId('155')).toBe('155');
    expect(parseBoardId(155)).toBe('155');
    expect(parseBoardId('https://magnolia-cms.atlassian.net/jira/software/c/projects/AIACC/boards/155')).toBe('155');
    expect(parseBoardId('https://x.atlassian.net/jira/software/projects/ABC/boards/7/backlog?selectedIssue=ABC-1')).toBe('7');
    expect(parseBoardId('https://x.atlassian.net/secure/RapidBoard.jspa?rapidView=42&projectKey=ABC')).toBe('42');
  });

  it('is undefined for anything else', () => {
    expect(parseBoardId('')).toBeUndefined();
    expect(parseBoardId(undefined)).toBeUndefined();
    expect(parseBoardId('AIACC board')).toBeUndefined();
    expect(parseBoardId('https://x.atlassian.net/jira/software/projects/ABC')).toBeUndefined();
  });
});

describe('parseStatusList', () => {
  it('takes a comma/semicolon/newline list or a YAML list, lowercased and deduplicated', () => {
    expect(parseStatusList('In Progress, In Review;in progress\nQA')).toEqual(['in progress', 'in review', 'qa']);
    expect(parseStatusList(['In Progress', ' QA '])).toEqual(['in progress', 'qa']);
    expect(parseStatusList('')).toEqual([]);
    expect(parseStatusList(undefined)).toEqual([]);
  });
});

describe('jiraConfig', () => {
  it('reads in-flight-statuses, absent when empty', () => {
    const some = jiraConfig({ ...base, token: 't', inFlightStatuses: 'In Progress, In Review' });
    expect(some.ok && some.config.inFlightStatuses).toEqual(['in progress', 'in review']);
    const none = jiraConfig({ ...base, token: 't' });
    expect(none.ok && none.config.inFlightStatuses).toBeUndefined();
  });


  it('reads the board, and rejects a value that is no board', () => {
    const ok = jiraConfig({ ...base, token: 't', board: 'https://example.atlassian.net/jira/software/c/projects/AIACC/boards/155' });
    expect(ok.ok && ok.config.boardId).toBe('155');
    expect(jiraConfig({ ...base, token: 't' }).ok && (jiraConfig({ ...base, token: 't' }) as { config: { boardId?: string } }).config.boardId).toBeUndefined();
    expect(jiraConfig({ ...base, token: 't', board: 'my board' })).toEqual({
      ok: false,
      reason: "board 'my board' is neither a board id nor a board URL",
    });
  });


  it('is inactive unless enabled', () => {
    expect(jiraConfig({ ...base, enabled: false, token: 't' })).toEqual({ ok: false, reason: 'disabled' });
    expect(jiraConfig(undefined).ok).toBe(false);
  });

  it('takes a literal token', () => {
    const r = jiraConfig({ ...base, token: 'abc' });
    expect(r.ok && r.config).toEqual({
      baseUrl: 'https://example.atlassian.net',
      email: 'me@example.com',
      projectKeys: ['AIACC', 'MGNL'],
      auth: { kind: 'token', value: 'abc' },
      statusColors: {},
    });
  });

  it('reads the keychain with service/account defaults', () => {
    const r = jiraConfig({ ...base, tokenFrom: 'keychain' });
    expect(r.ok && r.config.auth).toEqual({
      kind: 'keychain',
      service: DEFAULT_KEYCHAIN_SERVICE,
      account: 'me@example.com',
    });
    const custom = jiraConfig({ ...base, tokenFrom: 'keychain', keychainService: 'jira', keychainAccount: 'x' });
    expect(custom.ok && custom.config.auth).toEqual({ kind: 'keychain', service: 'jira', account: 'x' });
  });

  it('refuses ambiguous or missing credentials and bad settings', () => {
    expect(jiraConfig({ ...base, token: 't', tokenFrom: 'keychain' })).toEqual({
      ok: false,
      reason: 'set either token or token-from, not both',
    });
    expect(jiraConfig({ ...base }).ok).toBe(false);
    expect(jiraConfig({ ...base, tokenFrom: 'vault' }).ok).toBe(false);
    expect(jiraConfig({ ...base, token: 't', baseUrl: 'http://x' }).ok).toBe(false);
    expect(jiraConfig({ ...base, token: 't', projectKeys: '' }).ok).toBe(false);
  });
});

describe('session identifiers', () => {
  it('publishes configured ticket keys for a session', () => {
    const session = {
      name: 'work',
      autoName: 'work',
      cwd: '/repo',
      repo: { branch: 'feature/AIACC-123', root: '/repo' },
      pluginState: {},
    } as never;
    expect(jiraPlugin.sessionIdentifiers?.({
      session,
      pluginSettings: { ...base, token: 't' },
      pluginState: {},
    })).toEqual([{ value: 'AIACC-123', source: 'jira', label: 'Jira' }]);
  });
});

describe('findIssueKey', () => {
  const keys = ['AIACC', 'MGNL'];
  it('finds keys of configured projects in titles and branch names', () => {
    expect(findIssueKey('feat(rest): AIACC-717 embeddings endpoint', keys)).toBe('AIACC-717');
    expect(findIssueKey('feature/aiacc-42_vector-store', keys)).toBe('AIACC-42');
    expect(findIssueKey('MGNL-1234-ai-accelerator', keys)).toBe('MGNL-1234');
  });
  it('ignores other projects and glued words', () => {
    expect(findIssueKey('Fix UTF-8 handling', keys)).toBeUndefined();
    expect(findIssueKey('XAIACC-1', keys)).toBeUndefined();
    expect(findIssueKey(undefined, keys)).toBeUndefined();
    expect(findIssueKey('AIACC-1', [])).toBeUndefined();
  });
});

describe('matchSubject', () => {
  const keys = ['AIACC'];
  it('prefers the MR title, then branch, then vars, then the session', () => {
    expect(matchSubject({ mr: { title: 'AIACC-1 x', sourceBranch: 'AIACC-2', url: '' } }, keys)).toBe('AIACC-1');
    expect(matchSubject({ mr: { title: 'no key', sourceBranch: 'AIACC-2-x', url: '' } }, keys)).toBe('AIACC-2');
    expect(matchSubject({ vars: { ticket: 'AIACC-3' }, session: { name: 'AIACC-4' } }, keys)).toBe('AIACC-3');
    expect(matchSubject({ session: { cwd: '/w/worktrees/AIACC-5-repo' } }, keys)).toBe('AIACC-5');
    expect(matchSubject({ mr: { title: 'plain', url: '' } }, keys)).toBeUndefined();
  });
});

describe('splitStatus / parseBulkFetch', () => {
  it('splits the trailing status line', () => {
    expect(splitStatus('{"a":1}\n200\n')).toEqual({ status: 200, body: '{"a":1}' });
    expect(splitStatus('\n401')).toEqual({ status: 401, body: '' });
    expect(splitStatus('garbage')).toBeUndefined();
  });

  it('maps issues to chips and fields', () => {
    const body = JSON.stringify({
      issues: [
        {
          key: 'AIACC-717',
          fields: {
            summary: 'Embeddings REST endpoint',
            status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            assignee: { displayName: 'Ann' },
            issuetype: { name: 'Story' },
          },
        },
      ],
      issueErrors: [{ errorMessages: ['AIACC-9 does not exist'] }],
    });
    const out = parseBulkFetch(body, 'https://example.atlassian.net');
    expect(Object.keys(out)).toEqual(['AIACC-717']);
    expect(out['AIACC-717'].chips).toEqual([
      {
        label: 'AIACC-717 · In Progress',
        tip: 'Embeddings REST endpoint\nStory · Ann',
        href: 'https://example.atlassian.net/browse/AIACC-717',
        tone: 'progress',
        target: {
          kind: 'ticket',
          key: 'AIACC-717',
          url: 'https://example.atlassian.net/browse/AIACC-717',
          source: 'jira',
          summary: 'Embeddings REST endpoint',
        },
      },
    ]);
    expect(out['AIACC-717'].fields?.['jira.status']).toBe('In Progress');
  });

  it('labels unassigned issues', () => {
    const e = issueEnrichment({ key: 'A-1', fields: { assignee: null } }, 'https://x');
    expect(e.chips?.[0].tip).toBe('Unassigned');
    expect(e.chips?.[0].tone).toBe('neutral');
  });
});

describe('buildRequestScript', () => {
  // Run the script with a fake `curl` that records its argv and stdin.
  function run(config: JiraConfig, body: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'axn-jira-'));
    const fake = path.join(dir, 'curl');
    writeFileSync(
      fake,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\nprintf '{"issues":[]}\\n200'\n`,
    );
    chmodSync(fake, 0o755);
    const stdout = execFileSync('/bin/sh', ['-c', buildRequestScript(config, '/rest/api/3/issue/bulkfetch', body)], {
      env: { PATH: `${dir}:/usr/bin:/bin` },
      encoding: 'utf8',
    });
    return {
      stdout,
      argv: readFileSync(path.join(dir, 'argv'), 'utf8'),
      stdin: readFileSync(path.join(dir, 'stdin'), 'utf8'),
    };
  }

  const config: JiraConfig = {
    baseUrl: 'https://example.atlassian.net',
    email: 'me@example.com',
    projectKeys: ['AIACC'],
    auth: { kind: 'token', value: 'to"k$en`\\x' },
    statusColors: {},
  };

  it('hands curl its config on stdin, token escaped and never in argv', () => {
    const r = run(config, '{"issueIdsOrKeys":["AIACC-1"],"fields":["summary"]}');
    expect(r.argv.trim().split('\n')).toEqual(['-K', '-']);
    expect(r.stdin).toContain('url = "https://example.atlassian.net/rest/api/3/issue/bulkfetch"');
    expect(r.stdin).toContain('user = "me@example.com:to\\"k$en`\\\\x"');
    expect(r.stdin).toContain('data-raw = "{\\"issueIdsOrKeys\\":[\\"AIACC-1\\"],\\"fields\\":[\\"summary\\"]}"');
    expect(r.stdin).toContain('write-out = "\\n%{http_code}"');
    expect(splitStatus(r.stdout)).toEqual({ status: 200, body: '{"issues":[]}' });
  });

  it('fails clearly when the keychain has no entry', () => {
    const script = buildRequestScript(
      { ...config, auth: { kind: 'keychain', service: 'nope-svc', account: 'nobody' } },
      '/rest/x',
      '{}',
    );
    // An empty PATH: neither `security` nor `secret-tool` resolves.
    expect(() =>
      execFileSync('/bin/sh', ['-c', script], { env: { PATH: '/nonexistent' }, stdio: 'pipe' }),
    ).toThrow(/no keychain entry for service nope-svc, account nobody/);
  });
});

import { jiraTextTargets, parseSearch } from './jira';

describe('parseSearch', () => {
  it('maps search issues to tickets', () => {
    const tickets = parseSearch(
      {
        issues: [
          {
            key: 'aiacc-9',
            fields: {
              summary: 'S',
              status: { name: 'Selected', statusCategory: { key: 'new' } },
              assignee: null,
              issuetype: { name: 'Bug' },
            },
          },
        ],
      },
      'https://x.atlassian.net',
    );
    expect(tickets).toEqual([
      {
        key: 'AIACC-9',
        summary: 'S',
        status: 'Selected',
        statusCategory: 'new',
        url: 'https://x.atlassian.net/browse/aiacc-9',
        assignee: undefined,
        type: 'Bug',
        color: 'gray',
      },
    ]);
    expect(parseSearch({}, 'https://x')).toEqual([]);
  });
});

import { SEARCH_MAX, searchIssues } from './jira';

describe('searchIssues', () => {
  const cfg: JiraConfig = {
    baseUrl: 'https://x.atlassian.net',
    email: 'me@example.com',
    projectKeys: ['AIACC'],
    auth: { kind: 'token', value: 't' },
    statusColors: {},
  };
  const issue = (key: string) => ({ key, fields: { summary: 's' } });
  const post = (pages: Record<string, unknown>[]) => {
    const calls: unknown[] = [];
    return {
      calls,
      fn: async (_c: JiraConfig, _p: string, body: unknown) => {
        calls.push(body);
        return pages[Math.min(calls.length, pages.length) - 1];
      },
    };
  };

  it('follows nextPageToken until isLast', async () => {
    const { calls, fn } = post([
      { issues: [issue('AIACC-1')], nextPageToken: 'p2', isLast: false },
      { issues: [issue('AIACC-2')], isLast: true },
    ]);
    const tickets = await searchIssues(cfg, 'project = AIACC', fn);
    expect(tickets.map((t) => t.key)).toEqual(['AIACC-1', 'AIACC-2']);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ nextPageToken: 'p2', jql: 'project = AIACC' });
    expect(calls[0]).not.toHaveProperty('nextPageToken');
  });

  it('stops on a missing nextPageToken even without isLast', async () => {
    const { calls, fn } = post([{ issues: [issue('AIACC-1')] }]);
    expect((await searchIssues(cfg, 'q', fn)).map((t) => t.key)).toEqual(['AIACC-1']);
    expect(calls).toHaveLength(1);
  });

  it('caps the total at SEARCH_MAX', async () => {
    const page = {
      issues: Array.from({ length: 50 }, (_, i) => issue(`AIACC-${i}`)),
      nextPageToken: 'more',
      isLast: false,
    };
    const { calls, fn } = post([page]);
    const tickets = await searchIssues(cfg, 'q', fn);
    expect(tickets).toHaveLength(SEARCH_MAX);
    expect(calls).toHaveLength(SEARCH_MAX / 50);
  });
});

import { findIssueKeys, sessionMrTitles, sessionTicketKeys } from './jira';

describe('session tickets', () => {
  const keys = ['AIACC', 'MGNL'];
  it('finds every distinct key in order', () => {
    expect(findIssueKeys('AIACC-1 and mgnl-2, again AIACC-1; AIACC-10', keys)).toEqual([
      'AIACC-1', 'MGNL-2', 'AIACC-10',
    ]);
    expect(findIssueKeys('UTF-8', keys)).toEqual([]);
  });

  it('tries MR titles, then branch, then name — first source with keys wins', () => {
    const name = 'AIACC-9 notes';
    expect(sessionTicketKeys({ mrTitles: ['fix(AIACC-755): x', 'feat(AIACC-891): y'], branch: 'AIACC-1-z', name }, keys))
      .toEqual(['AIACC-755', 'AIACC-891']);
    expect(sessionTicketKeys({ mrTitles: ['chore: release'], branch: 'feature/aiacc-42-x', name }, keys)).toEqual(['AIACC-42']);
    expect(sessionTicketKeys({ mrTitles: [], branch: 'main', name }, keys)).toEqual(['AIACC-9']);
    expect(sessionTicketKeys({ mrTitles: [], branch: null }, keys)).toEqual([]);
  });

  it('reads MR/PR titles from the forge plugins state', () => {
    expect(
      sessionMrTitles({
        'glab-mr': { mrs: [{ title: 'a' }, { title: 7 }, null] },
        'gh-pr': { prs: [{ title: 'b' }] },
        other: { mrs: [{ title: 'c' }] },
      }),
    ).toEqual(['a', 'b']);
    expect(sessionMrTitles(undefined)).toEqual([]);
  });

});

import { issueToTicket, parseStatusColors, statusColor } from './jira';
import { parseBoardId, parseStatusList } from './jira';

describe('status colors', () => {
  it('parses a YAML map and the one-line settings form, dropping bad colors', () => {
    expect(parseStatusColors({ 'In Progress': 'Blue', Reviewed: '#8E44AD', Bad: 'url(x)', Num: 3 })).toEqual({
      'in progress': 'blue',
      reviewed: '#8e44ad',
    });
    expect(parseStatusColors('In Progress: blue; Reviewed=#8e44ad\nindeterminate: orange; junk')).toEqual({
      'in progress': 'blue',
      reviewed: '#8e44ad',
      indeterminate: 'orange',
    });
    expect(parseStatusColors(undefined)).toEqual({});
    expect(parseStatusColors('Open: #12345')).toEqual({}); // 5 hex digits: invalid
  });

  it('prefers the exact status over its category', () => {
    const colors = { 'in progress': 'blue', indeterminate: 'orange' };
    expect(statusColor(colors, 'In Progress', 'indeterminate')).toBe('blue');
    expect(statusColor(colors, 'Reviewed', 'indeterminate')).toBe('orange');
    expect(statusColor(colors, 'Open', 'new')).toBeUndefined();
  });

  it('colors chips and tickets, falling back to the category color', () => {
    const issue = (name: string, cat: string) => ({
      key: 'A-1',
      fields: { status: { name, statusCategory: { key: cat } } },
    });
    const colors = { reviewed: '#8e44ad' };
    expect(issueEnrichment(issue('Reviewed', 'indeterminate'), 'https://x', colors).chips?.[0].color).toBe('#8e44ad');
    expect(issueEnrichment(issue('In Progress', 'indeterminate'), 'https://x', colors).chips?.[0]).toMatchObject({
      tone: 'progress',
      color: undefined,
    });
    expect(issueToTicket(issue('Reviewed', 'indeterminate'), 'https://x', colors).color).toBe('#8e44ad');
    expect(issueToTicket(issue('Closed', 'done'), 'https://x').color).toBe('green');
  });

  it('reads status-colors from the plugin section', () => {
    const r = jiraConfig({ ...base, token: 't', statusColors: 'Open: red' });
    expect(r.ok && r.config.statusColors).toEqual({ open: 'red' });
  });
});

describe('session ticket sources', () => {
  it('falls back to the cwd folder name last', () => {
    const keys = ['AIACC', 'VECTORDB'];
    expect(
      sessionTicketKeys(
        { mrTitles: [], branch: 'main', name: 'shell', cwd: '/w/worktrees/VECTORDB-29-provider-outage-resilience' },
        keys,
      ),
    ).toEqual(['VECTORDB-29']);
    // an earlier source still wins
    expect(sessionTicketKeys({ mrTitles: [], branch: 'AIACC-1-x', cwd: '/w/VECTORDB-29-y' }, keys)).toEqual(['AIACC-1']);
  });

  it('prefers advertised identifiers over MR titles and branch names', () => {
    expect(
      sessionTicketKeys(
        {
          identifiers: ['MGNL-9 from pull request'],
          mrTitles: ['AIACC-1 title'],
          branch: 'AIACC-2-branch',
          name: 'AIACC-3 name',
          cwd: '/w/AIACC-4',
        },
        ['AIACC', 'MGNL'],
      ),
    ).toEqual(['MGNL-9']);
  });
});

describe('sessionsTicketKeys', () => {
  const keys = ['AIACC', 'MGNL'];
  const session = (over: Record<string, unknown>) =>
    ({ id: 'x', workspaceId: 'w', name: '', topic: '', summary: '', tasks: [], progress: 0, output: '', ...over }) as never;

  it('counts a ticket once across sessions and skips sessions without one', () => {
    expect(
      sessionsTicketKeys(
        [
          session({ repo: { branch: 'feat/AIACC-1-a' } }),
          session({ name: 'AIACC-1 review' }),
          session({ cwd: '/w/mgnl-2-b' }),
          session({ name: 'scratch' }),
        ],
        keys,
      ),
    ).toEqual(['AIACC-1', 'MGNL-2']);
  });
});

describe('jiraTextTargets', () => {
  const settings = {
    enabled: true,
    baseUrl: 'https://example.atlassian.net',
    email: 'me@example.com',
    projectKeys: 'AIACC',
    token: 't',
  };

  it('finds bare keys of the configured projects with their ranges', () => {
    const found = jiraTextTargets.scan!('see aiacc-7 and UTF-8', settings);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      start: 4,
      end: 11,
      target: { kind: 'ticket', key: 'AIACC-7', source: 'jira', url: 'https://example.atlassian.net/browse/AIACC-7' },
    });
  });

  it('reads browse links on the configured site only', () => {
    expect(jiraTextTargets.fromUrl!('https://example.atlassian.net/browse/AIACC-7', settings)?.key).toBe('AIACC-7');
    expect(jiraTextTargets.fromUrl!('https://other.net/browse/AIACC-7', settings)).toBeUndefined();
  });

  it('is silent while the plugin is not configured', () => {
    expect(jiraTextTargets.scan!('AIACC-7', { ...settings, enabled: false })).toEqual([]);
    expect(jiraTextTargets.fromUrl!('https://example.atlassian.net/browse/AIACC-7', {})).toBeUndefined();
  });
});
