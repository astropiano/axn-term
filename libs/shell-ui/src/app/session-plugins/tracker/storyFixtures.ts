/**
 * Synthetic tracker responses for stories: the real providers run against
 * a fake `exec` that answers gh/glab/curl command lines by pattern, so the
 * stories exercise the same parsing and mapping as the app.
 */

const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const avatar = (seed: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="hsl(${[...seed].reduce((n, c) => n + c.charCodeAt(0), 0) % 360} 45% 42%)"/><text x="20" y="26" font-family="sans-serif" font-size="16" fill="white" text-anchor="middle">${seed[0]!.toUpperCase()}</text></svg>`,
  )}`;
const ghUser = (login: string, name?: string) => ({ login, name, avatarUrl: avatar(login) });

const ghIssue = (n: number, title: string, opts: { state?: string; pr?: boolean; draft?: boolean; labels?: [string, string][]; who?: string[]; h?: number; repo?: string } = {}) => ({
  __typename: opts.pr ? 'PullRequest' : 'Issue',
  number: n,
  title,
  url: `https://github.com/${opts.repo ?? 'acme/terminal'}/${opts.pr ? 'pull' : 'issues'}/${n}`,
  state: opts.state ?? 'OPEN',
  isDraft: opts.draft,
  updatedAt: ago(opts.h ?? n % 40),
  repository: { nameWithOwner: opts.repo ?? 'acme/terminal' },
  assignees: { nodes: (opts.who ?? []).map((w) => ghUser(w)) },
  labels: { nodes: (opts.labels ?? []).map(([name, color]) => ({ name, color })) },
});

const STATUS = { id: 'F1', name: 'Status', options: [
  { id: 'todo', name: 'Todo', color: 'GRAY' },
  { id: 'prog', name: 'In progress', color: 'YELLOW' },
  { id: 'rev', name: 'In review', color: 'BLUE' },
  { id: 'done', name: 'Done', color: 'PURPLE' },
] };

const BOARD_ITEMS: [string, ReturnType<typeof ghIssue> | { __typename: 'DraftIssue'; title: string; updatedAt: string; assignees: { nodes: never[] } }][] = [
  ['todo', ghIssue(212, 'Session search ignores tag filters', { labels: [['bug', 'd73a4a'], ['session-panel', '1d76db']], who: ['mira'] })],
  ['todo', ghIssue(219, 'Remember the split ratio per workspace', { labels: [['enhancement', 'a2eeef']] })],
  ['todo', { __typename: 'DraftIssue', title: 'Spike: render tracker boards in the mobile app', updatedAt: ago(30), assignees: { nodes: [] } }],
  ['todo', ghIssue(224, 'Windows: cwd tracking breaks in PowerShell 7.5', { labels: [['bug', 'd73a4a'], ['windows', 'fbca04']] })],
  ['prog', ghIssue(198, 'Agent chat: stream tool-call progress inline', { labels: [['acp', '5319e7']], who: ['jonas', 'mira'] })],
  ['prog', ghIssue(231, 'feat(tracker): boards, inbox and issue drawer', { pr: true, draft: true, who: ['jonas'], labels: [['plugins', 'c5def5']] })],
  ['rev', ghIssue(227, 'fix(restore): pace headless buffers on slow disks', { pr: true, who: ['ana'], labels: [['perf', '0e8a16']] })],
  ['rev', ghIssue(205, 'Keyboard-only navigation for the rail', { labels: [['accessibility', 'bfdadc']], who: ['ana'] })],
  ['done', ghIssue(190, 'Theme picker crashes on an empty themes folder', { state: 'CLOSED', labels: [['bug', 'd73a4a']], who: ['mira'], h: 50 })],
  ['done', ghIssue(201, 'feat(plugins): collapsible axn-dev groups', { pr: true, state: 'MERGED', who: ['jonas'], h: 70 })],
  ['', ghIssue(233, 'Docs: release checklist for the GitHub flow', { labels: [['docs', '0075ca']] })],
];

const GH_BOARD = {
  data: {
    node: {
      fields: { nodes: [{}, STATUS] },
      items: {
        pageInfo: { hasNextPage: false },
        nodes: BOARD_ITEMS.map(([col, content], i) => ({
          id: `PVTI_${i}`,
          fieldValues: { nodes: col ? [{ optionId: col, field: { id: 'F1' } }] : [] },
          content,
        })),
      },
    },
  },
};

/** "Bug triage": a large board (2,400 items) served 100 per page like the real API, to exercise progressive loading and scrolling. */
const BIG_TOTAL = 2400;
const BIG_WORDS = ['Crash', 'Flaky test', 'Slow render', 'Wrong cwd', 'Leak', 'Typo', 'Timeout', 'Bad scroll', 'Lost focus', 'Broken link'];
const BIG_AREAS = ['restore', 'rail', 'agent chat', 'themes', 'worktrees', 'remote', 'windows build', 'settings', 'search', 'tracker'];
const BIG_LABELS: [string, string][] = [['bug', 'd73a4a'], ['perf', '0e8a16'], ['windows', 'fbca04'], ['accessibility', 'bfdadc'], ['regression', 'b60205'], ['good first issue', '7057ff']];
const BIG_PEOPLE = ['mira', 'jonas', 'ana', 'tom', 'lena'];
const BIG_COLS = ['todo', 'todo', 'todo', 'prog', 'rev', 'done', 'done', ''];
function bigBoardPage(after: number) {
  const nodes = [];
  for (let i = after; i < Math.min(after + 100, BIG_TOTAL); i++) {
    const n = 1000 + i;
    const col = BIG_COLS[(i * 7) % BIG_COLS.length]!;
    nodes.push({
      id: `PVTI_B${i}`,
      fieldValues: { nodes: col ? [{ optionId: col, field: { id: 'F1' } }] : [] },
      content: ghIssue(n, `${BIG_WORDS[i % 10]} in ${BIG_AREAS[(i * 3) % 10]} (#${n})`, {
        repo: ['acme/terminal', 'acme/website', 'acme/mobile'][i % 3],
        pr: i % 9 === 0,
        state: col === 'done' ? 'CLOSED' : 'OPEN',
        labels: [BIG_LABELS[i % 6]!, ...(i % 4 === 0 ? [BIG_LABELS[(i + 2) % 6]!] : [])],
        who: i % 5 === 4 ? [] : [BIG_PEOPLE[i % 5]!],
        h: (i * 13) % 900,
      }),
    });
  }
  const next = after + 100;
  return {
    data: {
      viewer: { login: 'jonas' },
      node: {
        fields: { nodes: [{}, STATUS] },
        items: { totalCount: BIG_TOTAL, pageInfo: { hasNextPage: next < BIG_TOTAL, endCursor: String(next) }, nodes },
      },
    },
  };
}

const GH_PR_DETAIL = {
  data: {
    viewer: { login: 'jonas' },
    repository: {
      issueOrPullRequest: {
        ...ghIssue(227, 'fix(restore): pace headless buffers on slow disks', { pr: true, who: ['ana'], labels: [['perf', '0e8a16']] }),
        id: 'PR_227',
        createdAt: ago(30),
        author: ghUser('ana'),
        headRefName: 'fix/restore-pacing',
        baseRefName: 'main',
        reviewDecision: 'CHANGES_REQUESTED',
        mergeable: 'MERGEABLE',
        additions: 182,
        deletions: 47,
        changedFiles: 6,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
        body: 'Restores on slow disks starve the PTY reader. This paces the replay in 64 KiB slices.',
        comments: { totalCount: 1, nodes: [{ id: 'c1', body: 'Could we make the slice size adaptive?', createdAt: ago(4), author: ghUser('jonas') }] },
      },
    },
  },
};

const GH_PROJECTS = {
  data: {
    viewer: {
      projectsV2: { nodes: [{ id: 'PVT_1', number: 3, title: 'Terminal roadmap', url: 'https://github.com/orgs/acme/projects/3', owner: { login: 'acme' } }] },
      organizations: { nodes: [{ projectsV2: { nodes: [{ id: 'PVT_2', number: 1, title: 'Bug triage', url: 'https://github.com/orgs/acme/projects/1', owner: { login: 'acme' } }] } }] },
    },
  },
};

const notif = (id: string, reason: string, type: string, n: number, title: string, h: number, unread = true, repo = 'acme/terminal') => ({
  id,
  unread,
  reason,
  updated_at: ago(h),
  subject: { title, type, url: type === 'Release' ? null : `https://api.github.com/repos/${repo}/${type === 'PullRequest' ? 'pulls' : 'issues'}/${n}` },
  repository: { full_name: repo, html_url: `https://github.com/${repo}` },
});

const GH_NOTIFICATIONS = [
  notif('1', 'review_requested', 'PullRequest', 227, 'fix(restore): pace headless buffers on slow disks', 0.3),
  notif('2', 'mention', 'Issue', 212, 'Session search ignores tag filters', 1.2),
  notif('3', 'assign', 'Issue', 224, 'Windows: cwd tracking breaks in PowerShell 7.5', 3),
  notif('4', 'ci_activity', 'CheckSuite', 0, 'CI failed on main: tests / rust', 5),
  notif('5', 'comment', 'PullRequest', 231, 'feat(tracker): boards, inbox and issue drawer', 7, false),
  notif('6', 'review_requested', 'PullRequest', 88, 'chore(deps): bump vite to 7.1', 26, true, 'acme/website'),
  notif('7', 'subscribed', 'Release', 0, 'v0.4.0', 49, false),
  notif('8', 'state_change', 'Issue', 190, 'Theme picker crashes on an empty themes folder', 52, false),
];

const GH_DETAIL = {
  data: {
    viewer: { login: 'jonas' },
    repository: {
      issueOrPullRequest: {
        ...ghIssue(212, 'Session search ignores tag filters', { labels: [['bug', 'd73a4a'], ['session-panel', '1d76db']], who: ['mira'] }),
        id: 'I_212',
        createdAt: ago(80),
        author: ghUser('ana'),
        milestone: { title: 'v0.2 — tracker', url: 'https://github.com/acme/terminal/milestone/2' },
        closedByPullRequestsReferences: { nodes: [{ number: 231, url: 'https://github.com/acme/terminal/pull/231', repository: { nameWithOwner: 'acme/terminal' } }] },
        body:
          'Typing in the session search shows sessions that the **tag filter** already hides.\n\n### Steps\n1. Add a tag filter chip for `backend`\n2. Search for `api`\n3. Sessions without the tag come back\n\nExpected: search narrows *within* the filtered set.',
        comments: {
          totalCount: 14,
          nodes: [
            { id: 'c1', createdAt: ago(20), author: ghUser('mira'), body: 'Reproduced. `sessionSearch.ts` runs before the tag filter — swapping the order should do it.' },
            { id: 'c2', createdAt: ago(2), author: ghUser('jonas'), body: 'Picking this up next, the fix is small. Will add a test for the combined case.' },
          ],
        },
      },
    },
  },
};

// --- GitLab ----------------------------------------------------------------

const glUser = (username: string, id: number) => ({ id, username, name: username[0]!.toUpperCase() + username.slice(1), avatar_url: avatar(username) });
const glIssue = (iid: number, title: string, labels: string[], opts: { state?: string; who?: string[]; h?: number } = {}) => ({
  id: 1000 + iid,
  iid,
  title,
  state: opts.state ?? 'opened',
  web_url: `https://gitlab.com/acme/platform/api/-/issues/${iid}`,
  updated_at: ago(opts.h ?? iid % 30),
  references: { full: `acme/platform/api#${iid}` },
  labels: labels.map((name) => ({ name, color: { 'workflow::doing': '#e9be74', 'workflow::review': '#428bca', bug: '#dc143c', backend: '#6699cc', security: '#8b0000' }[name] ?? '#adb5bd' })),
  assignees: (opts.who ?? []).map((w, i) => glUser(w, i + 1)),
});

const GL_BOARD = { id: 7, name: 'Development', lists: [
  { id: 1, position: 0, label: { name: 'workflow::doing', color: '#e9be74' } },
  { id: 2, position: 1, label: { name: 'workflow::review', color: '#428bca' } },
] };
const GL_OPEN = [
  glIssue(41, 'Rate-limit the token refresh endpoint', ['backend', 'security']),
  glIssue(44, 'Migrate audit log to partitioned tables', ['backend']),
  glIssue(38, 'Webhook retries ignore the backoff header', ['workflow::doing', 'bug'], { who: ['lena'] }),
  glIssue(35, 'OpenAPI spec drifts from the router', ['workflow::doing'], { who: ['tom', 'lena'] }),
  glIssue(29, 'Paginate the merchants export', ['workflow::review', 'backend'], { who: ['tom'] }),
];
const GL_CLOSED = [glIssue(22, 'Health check returns 200 during migrations', ['bug'], { state: 'closed', h: 40 })];
const GL_TODOS = [
  { id: 91, action_name: 'review_requested', target_type: 'MergeRequest', target_url: 'https://gitlab.com/acme/platform/api/-/merge_requests/57', state: 'pending', updated_at: ago(0.5), author: { username: 'tom' }, project: { path_with_namespace: 'acme/platform/api' }, target: { iid: 57, title: 'Draft: partition audit_log by month' } },
  { id: 92, action_name: 'assigned', target_type: 'Issue', target_url: 'https://gitlab.com/acme/platform/api/-/issues/41', state: 'pending', updated_at: ago(4), author: { username: 'lena' }, project: { path_with_namespace: 'acme/platform/api' }, target: { iid: 41, title: 'Rate-limit the token refresh endpoint' } },
  { id: 93, action_name: 'build_failed', target_type: 'MergeRequest', target_url: 'https://gitlab.com/acme/platform/web/-/merge_requests/12', state: 'pending', updated_at: ago(9), author: { username: 'ci' }, project: { path_with_namespace: 'acme/platform/web' }, target: { iid: 12, title: 'feat: new checkout summary' } },
];

// --- Jira ------------------------------------------------------------------

const jiraIssue = (key: string, summary: string, status: [string, string, string], type: string, who?: string, extra: { sprint?: string; parent?: [string, string] } = {}) => ({
  key,
  fields: {
    summary,
    status: { id: status[0], name: status[1], statusCategory: { key: status[2] } },
    issuetype: { name: type },
    assignee: who ? { accountId: who, displayName: who[0]!.toUpperCase() + who.slice(1), avatarUrls: { '48x48': avatar(who) } } : null,
    labels: [],
    updated: ago(key.length),
    project: { key: 'PAY' },
    ...(extra.sprint ? { sprint: { state: extra.sprint } } : {}),
    ...(extra.parent ? { parent: { key: extra.parent[0], fields: { summary: extra.parent[1] } } } : {}),
  },
});
const TODO: [string, string, string] = ['1', 'To Do', 'new'];
const PROG: [string, string, string] = ['3', 'In Progress', 'indeterminate'];
const QA: [string, string, string] = ['10001', 'QA', 'indeterminate'];
const DONE: [string, string, string] = ['5', 'Done', 'done'];
const SPRINT = { sprint: 'active' };
const EPIC: [string, string] = ['PAY-430', 'Payments 2.0'];
const JIRA_ISSUES = [
  // the active sprint: the board
  jiraIssue('PAY-412', 'Card tokenization fails for 3DS2 challenge flow', PROG, 'Bug', 'sara', SPRINT),
  jiraIssue('PAY-420', 'Retry webhooks with exponential backoff', TODO, 'Task', undefined, SPRINT),
  jiraIssue('PAY-399', 'Refund API returns 500 on partial refunds', QA, 'Bug', 'jonas', { ...SPRINT, parent: EPIC }),
  jiraIssue('PAY-371', 'Dashboard: dispute timeline', DONE, 'Story', 'sara', SPRINT),
  jiraIssue('PAY-430', 'Payments 2.0: self-service refunds', PROG, 'Epic', 'jonas', SPRINT),
  jiraIssue('PAY-431', 'Refund form: validate the currency of partial amounts', PROG, 'Sub-task', 'jonas', { ...SPRINT, parent: EPIC }),
  jiraIssue('PAY-434', 'Cursor jumps when a refund note is pasted', QA, 'Bug', 'jonas', { ...SPRINT, parent: EPIC }),
  jiraIssue('PAY-436', 'Refund confirmation email', TODO, 'Story', 'sara', { ...SPRINT, parent: EPIC }),
  // not in the sprint: the backlog
  jiraIssue('PAY-418', 'Settlement report: add currency breakdown', TODO, 'Story', undefined, { sprint: 'future' }),
  jiraIssue('PAY-432', 'Make the settlement export resumable', TODO, 'Improvement', 'jonas'),
  jiraIssue('PAY-433', 'Spike: can we drop the card vault?', TODO, 'Spike', 'jonas'),
  jiraIssue('PAY-435', 'Chargeback webhook sometimes arrives twice', TODO, 'Bug', 'sara'),
];

/** The fake exec: gh / glab / curl command lines → canned output. */
export function trackerStoryExec(command: string): Promise<string> {
  const json = (v: unknown) => Promise.resolve(JSON.stringify(v));
  const jira = (v: unknown) => Promise.resolve(`${JSON.stringify(v)}\n200`);
  if (command.includes('curl -K -')) {
    // the swimlanes configured on the board (Jira's board settings): two JQL lanes and the default one
    if (command.includes('/editmodel')) return jira({ swimlanesConfig: { swimlaneStrategy: 'custom', swimlanes: [
      { id: 1, name: 'Critical priorities', query: 'priority >= Critical', position: 0 },
      { id: 2, name: 'High support score', query: '"Support Score" > 20', position: 1 },
      { id: 3, name: 'Standard delivery', query: '', isDefault: true, position: 2 },
    ] } });
    if (command.includes('/allData')) {
      const id = (key: string) => JIRA_ISSUES.findIndex((i) => i.key === key) + 1;
      const rest = JIRA_ISSUES.map((i) => id(i.key)).filter((n) => ![id('PAY-412'), id('PAY-399'), id('PAY-434')].includes(n));
      return jira({
        swimlanesData: { customSwimlanesData: { swimlanes: [
          { id: 3, name: 'Standard delivery', issueIds: rest, defaultSwimlane: true, position: 2 },
          { id: 1, name: 'Critical priorities', issueIds: [id('PAY-412'), id('PAY-399')], defaultSwimlane: false, position: 0 },
          { id: 2, name: 'High support score', issueIds: [id('PAY-434')], defaultSwimlane: false, position: 1 },
        ] } },
        issuesData: { issues: JIRA_ISSUES.map((i) => ({ id: id(i.key), key: i.key })) },
      });
    }
    if (command.includes('/rest/agile/1.0/board?')) return jira({ values: [{ id: 12, name: 'PAY board', location: { projectKey: 'PAY' } }] });
    if (command.includes('/configuration')) return jira({ type: 'scrum', columnConfig: { columns: [
      { name: 'To Do', statuses: [{ id: '1' }] },
      { name: 'In Progress', statuses: [{ id: '3' }] },
      { name: 'QA', statuses: [{ id: '10001' }] },
      { name: 'Done', statuses: [{ id: '5' }] },
    ] } });
    if (command.includes('/board/12/issue')) return jira({ issues: JIRA_ISSUES, total: JIRA_ISSUES.length });
    if (command.includes('/search/jql')) return jira({ issues: JIRA_ISSUES.filter((i) => i.fields.assignee?.accountId === 'jonas' || i.key === 'PAY-420') });
    if (command.includes('/myself')) return jira({ accountId: 'jonas' });
    if (command.includes('/transitions') && command.includes('request = "GET"')) return jira({ transitions: [
      { id: '11', name: 'To Do', to: { id: '1', statusCategory: { key: 'new' } } },
      { id: '21', name: 'Start progress', to: { id: '3', statusCategory: { key: 'indeterminate' } } },
      { id: '31', name: 'Send to QA', to: { id: '10001', statusCategory: { key: 'indeterminate' } } },
      { id: '41', name: 'Done', to: { id: '5', statusCategory: { key: 'done' } } },
    ] });
    if (command.includes('/rest/api/3/issue/') && command.includes('request = "GET"')) return jira({
      ...JIRA_ISSUES[0],
      fields: {
        ...JIRA_ISSUES[0]!.fields,
        created: ago(120),
        reporter: { accountId: 'lena', displayName: 'Lena', avatarUrls: { '48x48': avatar('lena') } },
        description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Issuers that send a challenge after the frictionless check get a ' }, { type: 'text', text: 'TOKEN_EXPIRED', marks: [{ type: 'code' }] }, { type: 'text', text: ' on the second leg.' }] }] },
        comment: { comments: [{ id: '1', created: ago(5), author: { accountId: 'sara', displayName: 'Sara', avatarUrls: { '48x48': avatar('sara') } }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Happens only with the sandbox ACS — checking prod logs.' }] }] } }] },
      },
    });
    return Promise.resolve('\n204');
  }
  if (command.includes('glab api')) {
    if (command.includes("'user'")) return json(glUser('lena', 2));
    if (/boards\/7'/.test(command)) return json(GL_BOARD);
    if (command.includes('/boards')) return json([{ ...GL_BOARD, project: { web_url: 'https://gitlab.com/acme/platform/api' } }]);
    if (command.includes('state=opened')) return json(GL_OPEN);
    if (command.includes('state=closed')) return json(GL_CLOSED);
    if (command.includes('todos')) return json(command.includes('mark_as_done') ? {} : GL_TODOS);
    if (command.includes('/notes')) return json([{ id: 1, body: 'Limit: 10 refreshes per minute per client.', created_at: ago(3), author: glUser('tom', 3) }]);
    if (command.includes('/issues/')) return json({ ...GL_OPEN[0], description: 'Refresh is unbounded today; a leaked refresh token can be hammered.', author: glUser('tom', 3), created_at: ago(60) });
    return json({});
  }
  if (command.includes('gh api')) {
    if (command.includes('notifications')) return command.includes('DELETE') ? Promise.resolve('') : json([GH_NOTIFICATIONS]);
    if (command.includes('projectsV2(first: 30')) return json(GH_PROJECTS);
    if (command.includes('items(first: $first')) {
      if (command.includes('PVT_2')) return json(bigBoardPage(Number(/after='?(\d+)/.exec(command)?.[1] ?? 0)));
      return json({ data: { viewer: { login: 'jonas' }, ...GH_BOARD.data } });
    }
    if (command.includes('issueOrPullRequest(number: $number) {\n')) return json(/number=227\b/.test(command) ? GH_PR_DETAIL : GH_DETAIL);
    if (command.includes('viewer { id }')) return json({ data: { viewer: { id: 'U1' }, repository: { issueOrPullRequest: { __typename: 'Issue', id: 'I_212' } } } });
    return json({ data: {} });
  }
  return Promise.reject(new Error(`no fixture for: ${command.slice(0, 120)}`));
}

export const TRACKER_STORY_PLUGINS_YAML = `gh-issues:
  enabled: true
glab-issues:
  enabled: true
  boards: acme/platform/api
jira:
  enabled: true
  base-url: https://acme.atlassian.net
  email: jonas@acme.io
  project-keys: PAY
  token: story
`;
