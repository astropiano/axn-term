import { afterEach, describe, expect, it } from 'vitest';
import type { ShellSession } from '../../../types';
import { setTrackerExec } from './exec';
import {
  NO_STATUS,
  boardFromPages,
  columnsOf as ghColumns,
  detailOf as ghDetail,
  githubProvider,
  notificationToTodo,
  optionCategory,
  parseGhKey,
  projectRefs,
} from './github';
import {
  CLOSED_COL,
  OPEN_COL,
  columnsOfBoard,
  gitlabProvider,
  issueToItem as glItem,
  parseBoardId,
  parseGlKey,
  placeIssues,
  todoToEntry,
} from './gitlab';
import { backlogAsBoard, boardBands, swimlanesOf } from './model';
import { boardSwimlanes, swimlaneStrategyOf } from './jira';
import { jiraConfig } from '../jira';
import { columnOfDropId } from './BoardView';
import { sessionChipLabel, sessionChipLabels } from './sessions';
import { adfToText, columnsOf as jiraColumns, issueToItem as jiraItem, jiraProvider, textToAdf } from './jira';
import { boardColumns, matchesFilter, shortAge, withPlacement, type Board, type TrackerItem } from './model';
import { sessionItemKeys } from './sessions';
import { worktreeKey } from './TrackerView';

afterEach(() => setTrackerExec(undefined));

/** Records every command; answers with the first matching responder. */
function stubExec(responders: [RegExp, string | ((cmd: string) => string)][]) {
  const calls: string[] = [];
  setTrackerExec(async (cmd) => {
    calls.push(cmd);
    for (const [re, out] of responders) if (re.test(cmd)) return typeof out === 'string' ? out : out(cmd);
    throw new Error(`unexpected command: ${cmd.slice(0, 200)}`);
  });
  return calls;
}

const item = (over: Partial<TrackerItem> = {}): TrackerItem => ({
  key: 'github.com/o/r#1',
  ref: 'o/r#1',
  kind: 'issue',
  title: 'Fix login',
  status: 'open',
  category: 'new',
  project: 'o/r',
  assignees: [{ login: 'ada', name: 'Ada Lovelace' }],
  labels: [{ name: 'bug', color: '#f00' }],
  ...over,
});

describe('model', () => {
  it('groups items into columns and moves them', () => {
    const board: Board = {
      ref: { id: 'b', title: 'B' },
      columns: [
        { id: 'a', name: 'Todo' },
        { id: 'b', name: 'Done' },
      ],
      placement: { 'github.com/o/r#1': 'a' },
      items: [item()],
    };
    expect(boardColumns(board).map((c) => c.items.length)).toEqual([1, 0]);
    const moved = withPlacement(board, 'github.com/o/r#1', 'b', 'done');
    expect(boardColumns(moved).map((c) => c.items.length)).toEqual([0, 1]);
    expect(moved.items[0].category).toBe('done');
  });

  it('filters on every word across ref, title, labels and people', () => {
    expect(matchesFilter(item(), 'login bug')).toBe(true);
    expect(matchesFilter(item(), 'lovelace')).toBe(true);
    expect(matchesFilter(item(), 'o/r#1')).toBe(true);
    expect(matchesFilter(item(), 'login feature')).toBe(false);
  });

  it('formats short ages', () => {
    const now = Date.parse('2026-11-30T12:00:00Z');
    expect(shortAge('2026-11-30T11:59:30Z', now)).toBe('now');
    expect(shortAge('2026-11-30T11:15:00Z', now)).toBe('45m');
    expect(shortAge('2026-11-29T12:00:00Z', now)).toBe('1d');
    expect(shortAge('2026-01-01T00:00:00Z', now)).toBe('2026-01-01');
    expect(shortAge(undefined, now)).toBe('');
  });

  it('derives worktree keys the issue plugins recognize', () => {
    expect(worktreeKey(item())).toBe('issue-1');
    expect(worktreeKey(item({ ref: 'g/p!7', kind: 'pull' }))).toBe('mr-7');
    expect(worktreeKey(item({ ref: 'ABC-12' }))).toBe('ABC-12');
  });
});

describe('github', () => {
  it('parses keys', () => {
    expect(parseGhKey('github.com/o/r#12')).toEqual({ host: 'github.com', owner: 'o', name: 'r', number: 12 });
    expect(parseGhKey('o/r#12')).toBeUndefined();
  });

  it('lists open projects of the viewer and their orgs once', () => {
    const refs = projectRefs({
      viewer: {
        projectsV2: { nodes: [{ id: 'P1', title: 'Mine', owner: { login: 'me' } }, { id: 'P2', title: 'Old', closed: true }] },
        organizations: { nodes: [{ projectsV2: { nodes: [{ id: 'P3', title: 'Team', owner: { login: 'org' } }, { id: 'P1', title: 'Mine' }] } }] },
      },
    });
    expect(refs.map((r) => [r.id, r.scope])).toEqual([
      ['P1', 'me'],
      ['P3', 'org'],
    ]);
  });

  it('maps status options to categories', () => {
    expect(optionCategory('Todo', 0, 3)).toBe('new');
    expect(optionCategory('In Progress', 1, 3)).toBe('indeterminate');
    expect(optionCategory('Done', 2, 3)).toBe('done');
    expect(optionCategory('Shipping', 3, 4)).toBe('done');
  });

  it('builds a board from project pages', () => {
    const field = { id: 'F', name: 'Status', options: [{ id: 'o1', name: 'Todo', color: 'GREEN' }, { id: 'o2', name: 'Done', color: 'PURPLE' }] };
    const board = boardFromPages(
      'github.com',
      { id: 'P1', title: 'Mine' },
      [
        {
          node: {
            fields: { nodes: [{}, field] },
            items: {
              pageInfo: { hasNextPage: true },
              nodes: [
                {
                  id: 'I1',
                  fieldValues: { nodes: [{ optionId: 'o2', field: { id: 'F' } }] },
                  content: { __typename: 'Issue', number: 3, title: 'A', url: 'u', state: 'CLOSED', repository: { nameWithOwner: 'o/r' }, labels: { nodes: [{ name: 'bug', color: 'ff0000' }] } },
                },
                { id: 'I2', fieldValues: { nodes: [] }, content: { __typename: 'PullRequest', number: 4, title: 'B', state: 'OPEN', isDraft: true, repository: { nameWithOwner: 'o/r' } } },
                { id: 'I3', fieldValues: { nodes: [] }, content: { __typename: 'DraftIssue', title: 'Idea' } },
                { id: 'I4', isArchived: true, content: { __typename: 'Issue', number: 5, repository: { nameWithOwner: 'o/r' } } },
                { id: 'I5', content: {} },
              ],
            },
          },
        },
      ],
      'status',
    );
    expect(board.columns.map((c) => c.name)).toEqual(['No status', 'Todo', 'Done']);
    expect(board.columns[1].color).toBe('#3fb950');
    expect(board.items.map((i) => i.key)).toEqual(['github.com/o/r#3', 'github.com/o/r#4', 'draft:I3']);
    expect(board.placement).toEqual({ 'github.com/o/r#3': 'o2', 'github.com/o/r#4': NO_STATUS, 'draft:I3': NO_STATUS });
    expect(board.items[0].labels[0].color).toBe('#ff0000');
    expect(board.items[1]).toMatchObject({ kind: 'pull', status: 'draft', handle: 'I2' });
    expect(board.truncated).toBe(true);
    expect(board.meta).toEqual({ projectId: 'P1', fieldId: 'F' });
  });

  it('gives a project without a single-select field one undroppable lane', () => {
    expect(ghColumns(undefined)).toEqual([{ id: NO_STATUS, name: 'No status', category: 'new', droppable: false }]);
  });

  it('maps notifications to to-dos with web URLs and item keys', () => {
    const todo = notificationToTodo('github.com', {
      id: '9',
      unread: true,
      reason: 'review_requested',
      updated_at: '2026-11-30T01:00:00Z',
      subject: { title: 'feat: x', url: 'https://api.github.com/repos/o/r/pulls/302', type: 'PullRequest' },
      repository: { full_name: 'o/r', html_url: 'https://github.com/o/r' },
    });
    expect(todo).toMatchObject({
      id: '9',
      reason: 'review_requested',
      kind: 'pull',
      url: 'https://github.com/o/r/pull/302',
      itemKey: 'github.com/o/r#302',
      unread: true,
    });
    const release = notificationToTodo('github.com', {
      id: '10',
      reason: 'subscribed',
      subject: { title: 'v1', url: null, type: 'Release' },
      repository: { full_name: 'o/r', html_url: 'https://github.com/o/r' },
    });
    expect(release).toMatchObject({ kind: 'other', url: 'https://github.com/o/r/releases', itemKey: undefined, reason: 'subscribed' });
  });

  it('offers close/reopen transitions by state', () => {
    const base = { __typename: 'Issue', number: 1, title: 'T', url: 'u', repository: { nameWithOwner: 'o/r' }, assignees: { nodes: [{ login: 'me' }] } };
    const open = ghDetail('github.com', { viewer: { login: 'me' }, repository: { issueOrPullRequest: { ...base, state: 'OPEN', body: 'hi' } } });
    expect(open.transitions.map((t) => t.id)).toEqual(['close', 'close_not_planned']);
    expect(open.assignedToMe).toBe(true);
    expect(open.body).toBe('hi');
    const closedPr = ghDetail('github.com', {
      viewer: { login: 'x' },
      repository: { issueOrPullRequest: { ...base, __typename: 'PullRequest', state: 'CLOSED' } },
    });
    expect(closedPr.transitions).toEqual([{ id: 'reopen', name: 'Reopen pull request', category: 'new' }]);
    const merged = ghDetail('github.com', { repository: { issueOrPullRequest: { ...base, __typename: 'PullRequest', state: 'MERGED' } } });
    expect(merged.transitions).toEqual([]);
    expect(merged.item.status).toBe('merged');
  });

  it('moves a card with the field mutation, or clears it for No status', async () => {
    const calls = stubExec([[/graphql/, '{"data":{}}']]);
    const board = { ref: { id: 'P1', title: 'B' }, columns: [], placement: {}, items: [], meta: { projectId: 'P1', fieldId: 'F' } };
    await githubProvider.moveItem!(board, item({ handle: 'I1' }), { id: 'o2', name: 'Done' }, {});
    await githubProvider.moveItem!(board, item({ handle: 'I1' }), { id: NO_STATUS, name: 'No status' }, {});
    expect(calls[0]).toContain('updateProjectV2ItemFieldValue');
    expect(calls[0]).toContain("-f o='o2'");
    expect(calls[1]).toContain('clearProjectV2ItemFieldValue');
  });

  it('surfaces GraphQL errors', async () => {
    stubExec([[/graphql/, '{"errors":[{"message":"Resource not accessible"}]}']]);
    await expect(githubProvider.listBoards!({})).rejects.toThrow('Resource not accessible');
  });

  it('marks a notification done with DELETE', async () => {
    const calls = stubExec([[/notifications\/threads/, '']]);
    await githubProvider.markTodoDone!({ id: '42', title: '', reason: 'other', kind: 'issue', unread: true, updatedAt: '' }, {});
    expect(calls[0]).toMatch(/-X DELETE 'notifications\/threads\/42'/);
  });

  it('closes issues as not planned and assigns the viewer', async () => {
    const calls = stubExec([
      [/viewer \{ id \}/, '{"data":{"viewer":{"id":"U1"},"repository":{"issueOrPullRequest":{"__typename":"Issue","id":"N1"}}}}'],
      [/closeIssue|addAssignees/, '{"data":{}}'],
    ]);
    await githubProvider.transition!('github.com/o/r#1', 'close_not_planned', {});
    await githubProvider.assignMe!('github.com/o/r#1', true, {});
    expect(calls[1]).toContain('stateReason: NOT_PLANNED');
    expect(calls[3]).toContain('addAssigneesToAssignable');
    expect(calls[3]).toContain("-f u='U1'");
  });

  it('honours a GHES host', async () => {
    const calls = stubExec([[/graphql/, '{"data":{"viewer":{}}}']]);
    await githubProvider.listBoards!({ 'gh-issues': { hostname: 'ghe.corp.io' } });
    expect(calls[0]).toContain("--hostname 'ghe.corp.io'");
  });
});

describe('gitlab', () => {
  it('parses keys and board ids', () => {
    expect(parseGlKey('gitlab.com/g/sub/p#3')).toEqual({ host: 'gitlab.com', project: 'g/sub/p', iid: 3, mr: false });
    expect(parseGlKey('gitlab.com/g/p!7')).toMatchObject({ mr: true, iid: 7 });
    expect(parseBoardId('group:g/sub:12')).toEqual({ scope: 'group', path: 'g/sub', board: 12 });
  });

  it('builds Open, label lists in position order, Closed', () => {
    const cols = columnsOfBoard({
      lists: [
        { position: 1, label: { name: 'Doing', color: '#00f' } },
        { position: 0, label: { name: 'Next', color: '#0f0' } },
        { position: 2, label: null },
      ],
    });
    expect(cols.map((c) => c.id)).toEqual([OPEN_COL, 'label:Next', 'label:Doing', CLOSED_COL]);
  });

  it('places issues by state, then the first list label in board order', () => {
    const cols = columnsOfBoard({ lists: [{ position: 0, label: { name: 'Next' } }, { position: 1, label: { name: 'Doing' } }] });
    const a = glItem('gitlab.com', { iid: 1, references: { full: 'g/p#1' }, labels: ['Doing', 'Next'] })!;
    const b = glItem('gitlab.com', { iid: 2, references: { full: 'g/p#2' }, labels: ['bug'] })!;
    const c = glItem('gitlab.com', { iid: 3, references: { full: 'g/p#3' }, state: 'closed', labels: ['Doing'] })!;
    expect(placeIssues(cols, [a, b, c])).toEqual({
      'gitlab.com/g/p#1': 'label:Next',
      'gitlab.com/g/p#2': OPEN_COL,
      'gitlab.com/g/p#3': CLOSED_COL,
    });
  });

  it('reads the project from the web URL when references are missing', () => {
    const i = glItem('gitlab.com', { iid: 4, web_url: 'https://gitlab.com/g/sub/p/-/issues/4', labels: [{ name: 'x', color: '#123456' }] });
    expect(i).toMatchObject({ key: 'gitlab.com/g/sub/p#4', ref: 'g/sub/p#4', labels: [{ name: 'x', color: '#123456' }] });
  });

  it('maps to-dos', () => {
    const todo = todoToEntry('gitlab.com', {
      id: 5,
      action_name: 'review_requested',
      target_type: 'MergeRequest',
      target_url: 'https://gitlab.com/g/p/-/merge_requests/7',
      state: 'pending',
      updated_at: '2026-11-30T00:00:00Z',
      author: { username: 'bob' },
      project: { path_with_namespace: 'g/p' },
      target: { iid: 7, title: 'Add thing' },
    });
    expect(todo).toMatchObject({ id: '5', reason: 'review_requested', kind: 'pull', itemKey: 'gitlab.com/g/p!7', unread: true, actor: 'bob', title: 'Add thing' });
  });

  it('moves between lists by swapping list labels, and to Closed by closing', async () => {
    const calls = stubExec([[/glab api -X PUT/, '{}']]);
    const board: Board = {
      ref: { id: 'project:g/p:1', title: 'B' },
      columns: columnsOfBoard({ lists: [{ position: 0, label: { name: 'Next' } }, { position: 1, label: { name: 'Doing' } }] }),
      placement: {},
      items: [],
    };
    const open = glItem('gitlab.com', { iid: 1, references: { full: 'g/p#1' } })!;
    await gitlabProvider.moveItem!(board, open, board.columns[2], {});
    expect(calls[0]).toContain("'projects/g%2Fp/issues/1'");
    expect(calls[0]).toContain("-f 'add_labels=Doing'");
    expect(calls[0]).toContain("-f 'remove_labels=Next'");
    await gitlabProvider.moveItem!(board, open, board.columns[3], {});
    expect(calls[1]).toContain("-f 'state_event=close'");
    expect(calls[1]).not.toContain('add_labels');
    const closed = { ...open, category: 'done' as const };
    await gitlabProvider.moveItem!(board, closed, board.columns[0], {});
    expect(calls[2]).toContain("-f 'state_event=reopen'");
    expect(calls[2]).toContain("-f 'remove_labels=Next,Doing'");
  });

  it('loads a board from its lists and issues', async () => {
    stubExec([
      [/boards\/1'/, JSON.stringify({ id: 1, lists: [{ position: 0, label: { name: 'Doing', color: '#00f' } }] })],
      [/state=opened/, JSON.stringify([{ iid: 1, references: { full: 'g/p#1' }, labels: ['Doing'], title: 'One' }])],
      [/state=closed/, JSON.stringify([{ iid: 2, references: { full: 'g/p#2' }, state: 'closed', title: 'Two' }])],
    ]);
    const board = await gitlabProvider.loadBoard!({ id: 'project:g/p:1', title: 'Dev' }, {});
    expect(board.items.map((i) => i.title)).toEqual(['One', 'Two']);
    expect(board.placement).toEqual({ 'gitlab.com/g/p#1': 'label:Doing', 'gitlab.com/g/p#2': CLOSED_COL });
    expect(board.items[0].labels[0].color).toBe('#00f');
  });

  it('falls back from project to group boards', async () => {
    const calls = stubExec([
      [/projects\/team\/boards/, () => { throw new Error('404 Not Found'); }],
      [/groups\/team\/boards/, JSON.stringify([{ id: 3, name: 'Team board', group: { web_url: 'https://gitlab.com/groups/team' } }])],
    ]);
    const refs = await gitlabProvider.listBoards!({ 'glab-issues': { boards: 'team' } });
    expect(refs).toEqual([{ id: 'group:team:3', title: 'Team board', scope: 'team', url: 'https://gitlab.com/groups/team/-/boards/3' }]);
    expect(calls).toHaveLength(2);
  });
});

describe('jira', () => {
  const settings = {
    jira: { enabled: true, baseUrl: 'https://acme.atlassian.net', email: 'me@acme.io', projectKeys: 'ABC', token: 'tok' },
  };

  it('maps board columns to their statuses', () => {
    const { columns, statusToColumn, meta } = jiraColumns({
      columnConfig: { columns: [{ name: 'To Do', statuses: [{ id: '1' }] }, { name: 'Doing', statuses: [{ id: '3' }, { id: '4' }] }, { name: 'Done', statuses: [{ id: '5' }] }, { name: 'Parked', statuses: [] }] },
    });
    expect(columns.map((c) => [c.name, c.category, c.droppable])).toEqual([
      ['To Do', 'new', true],
      ['Doing', 'indeterminate', true],
      ['Done', 'indeterminate', true],
      ['Parked', 'done', false],
    ]);
    expect(statusToColumn.get('4')).toBe('col:1');
    expect(meta['col:1']).toBe('3,4');
  });

  it('says which statuses are in progress and how to colour them', () => {
    const base = { jira: { ...settings.jira } };
    // default: the "in progress" category
    expect(jiraProvider.isActive!('Integrated', 'indeterminate', base)).toBe(true);
    expect(jiraProvider.isActive!('To Do', 'new', base)).toBe(false);
    // a configured list wins over the category
    const listed = { jira: { ...settings.jira, inFlightStatuses: 'In Progress, In Review', statusColors: 'Integrated: blue' } };
    expect(jiraProvider.isActive!('Integrated', 'indeterminate', listed)).toBe(false);
    expect(jiraProvider.isActive!('in review', 'indeterminate', listed)).toBe(true);
    // status-colors: the status name first, else nothing (the category tone applies)
    expect(jiraProvider.statusColor!('Integrated', 'indeterminate', listed)).toBe('blue');
    expect(jiraProvider.statusColor!('QA', 'indeterminate', listed)).toBeUndefined();
  });

  describe('backlog apart from the board', () => {
    const issue = (key: string, statusId: string, cat: string, sprint?: string) => ({
      key,
      fields: { summary: key, status: { id: statusId, name: `S${statusId}`, statusCategory: { key: cat } }, issuetype: { name: 'Task' }, project: { key: 'K' }, ...(sprint ? { sprint: { state: sprint } } : {}) },
    });
    const board = (type: string, columns: { name: string; statuses: { id: string }[] }[], issues: unknown[]) => {
      const reply = (v: unknown) => `${JSON.stringify(v)}\n200`;
      stubExec([
        [/\/configuration/, reply({ type, columnConfig: { columns } })],
        [/\/myself/, reply({ accountId: 'me' })],
        [/board\/7\/issue/, reply({ issues, total: issues.length })],
      ]);
      return jiraProvider.loadBoard!({ id: '7', title: 'B' }, settings);
    };

    it('scrum: the active sprint is the board, the rest of the unfinished work the backlog', async () => {
      const b = await board(
        'scrum',
        [{ name: 'To Do', statuses: [{ id: '1' }] }, { name: 'Doing', statuses: [{ id: '3' }] }, { name: 'Done', statuses: [{ id: '5' }] }],
        [issue('K-1', '3', 'indeterminate', 'active'), issue('K-2', '1', 'new', 'future'), issue('K-3', '1', 'new'), issue('K-4', '5', 'done')],
      );
      expect(b.items.map((i) => i.key)).toEqual(['K-1']);
      expect(b.backlog!.map((i) => i.key)).toEqual(['K-2', 'K-3']); // K-4 is finished work, no backlog
      expect(b.placement).toEqual({ 'K-1': 'col:1' });
    });

    it('kanban: a Backlog column is the backlog, not a lane', async () => {
      const b = await board(
        'kanban',
        [{ name: 'Backlog', statuses: [{ id: '10' }] }, { name: 'To Do', statuses: [{ id: '1' }] }, { name: 'Done', statuses: [{ id: '5' }] }],
        [issue('K-1', '10', 'new'), issue('K-2', '1', 'new'), issue('K-5', '99', 'new')],
      );
      expect(b.columns.map((c) => c.name)).toEqual(['To Do', 'Done']);
      expect(b.items.map((i) => i.key)).toEqual(['K-2']);
      expect(b.backlog!.map((i) => i.key)).toEqual(['K-1']);
      // a status the board does not map is on neither
    });

    it('kanban without a Backlog column has no backlog view', async () => {
      const b = await board('kanban', [{ name: 'To Do', statuses: [{ id: '1' }] }], [issue('K-1', '1', 'new')]);
      expect(b.backlog).toBeUndefined();
      expect(b.items).toHaveLength(1);
    });

    it('shows the backlog as a one-column board for the list view', () => {
      const bl = backlogAsBoard({ ref: { id: '1', title: 'B' }, columns: [], placement: {}, items: [], backlog: [jiraItem('https://x', { key: 'K-1', fields: { summary: 'S' } }) as never] });
      expect(bl.items.map((i) => i.key)).toEqual(['K-1']);
      expect(bl.columns.map((c) => c.name)).toEqual(['Backlog']);
      expect(bl.placement).toEqual({ 'K-1': 'backlog' });
    });
  });

  it('lists only the configured board, asking Jira for just that one', async () => {
    const one = { jira: { ...settings.jira, projectKeys: 'ABC, MGNL', board: 'https://acme.atlassian.net/jira/software/c/projects/ABC/boards/155' } };
    const calls = stubExec([[/board\/155/, `${JSON.stringify({ id: 155, name: 'ABC board', location: { projectKey: 'ABC' } })}\n200`]]);
    const refs = await jiraProvider.listBoards!(one);
    expect(refs).toEqual([{ id: '155', title: 'ABC board', scope: 'ABC', url: 'https://acme.atlassian.net/jira/software/projects/ABC/boards/155' }]);
    // no per-project board search, so a stale project key cannot matter
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('projectKeyOrId');
  });

  it('lists the boards of the good project keys when one key is rejected', async () => {
    const multi = { jira: { ...settings.jira, projectKeys: 'ABC, MGNL, XYZ' } };
    const rejected = `{"errorMessages":["No project could be found with key 'MGNL'."],"errors":{}}\n400`;
    stubExec([
      [/projectKeyOrId=ABC/, `${JSON.stringify({ values: [{ id: 1, name: 'ABC board', location: { projectKey: 'ABC' } }] })}\n200`],
      [/projectKeyOrId=MGNL/, rejected],
      [/projectKeyOrId=XYZ/, `${JSON.stringify({ values: [{ id: 2, name: 'XYZ board', location: { projectKey: 'XYZ' } }, { id: 1, name: 'ABC board' }] })}\n200`],
    ]);
    const refs = await jiraProvider.listBoards!(multi);
    // in key order, a board two keys share only once, nothing from the rejected key
    expect(refs.map((r) => [r.id, r.scope])).toEqual([['1', 'ABC'], ['2', 'XYZ']]);
  });

  it('names the rejected keys when no key works', async () => {
    const multi = { jira: { ...settings.jira, projectKeys: 'ABC, MGNL' } };
    stubExec([
      [/projectKeyOrId=ABC/, '{"errorMessages":["Unauthorized"]}\n401'],
      [/projectKeyOrId=MGNL/, `{"errorMessages":["No project could be found with key 'MGNL'."],"errors":{}}\n400`],
    ]);
    await expect(jiraProvider.listBoards!(multi)).rejects.toThrow(/ABC: .*401.*; MGNL: .*No project could be found/);
  });

  it('maps issues', () => {
    const i = jiraItem('https://acme.atlassian.net', {
      key: 'ABC-1',
      fields: { summary: 'S', status: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } }, assignee: { accountId: 'a1', displayName: 'Ada' }, issuetype: { name: 'Bug' }, labels: ['x'] },
    });
    expect(i).toMatchObject({ key: 'ABC-1', url: 'https://acme.atlassian.net/browse/ABC-1', category: 'indeterminate', type: 'Bug', handle: '3', assignees: [{ login: 'a1', name: 'Ada' }] });
  });

  it('flattens ADF and builds it back', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Steps' }] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'open', marks: [{ type: 'code' }] }] }] }] },
        { type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Ada' } }, { type: 'text', text: ' see ' }, { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://x.io' } }] }] },
      ],
    };
    expect(adfToText(doc).trim()).toBe('## Steps\n\n- `open`\n\n@Ada see [docs](https://x.io)');
    expect(textToAdf('a\nb\n\nc')).toEqual({
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'c' }] },
      ],
    });
  });

  it('is enabled only with a working jira config', () => {
    expect(jiraProvider.enabled({})).toBe(false);
    expect(jiraProvider.enabled(settings)).toBe(true);
  });

  it('runs the transition that lands in the target column', async () => {
    const calls = stubExec([
      [/transitions[\s\S]*request = "GET"/, '{"transitions":[{"id":"11","to":{"id":"1"}},{"id":"21","to":{"id":"4"}}]}\n200'],
      [/transitions[\s\S]*request = "POST"/, '\n204'],
    ]);
    const board: Board = { ref: { id: '7', title: 'B' }, columns: [], placement: {}, items: [], meta: { 'col:1': '3,4' } };
    await jiraProvider.moveItem!(board, item({ key: 'ABC-1', status: 'To Do' }), { id: 'col:1', name: 'Doing' }, settings);
    expect(calls[1]).toContain('transition\\\\":{\\\\"id\\\\":\\\\"21');
  });

  it('explains a move the workflow does not allow', async () => {
    stubExec([[/transitions/, '{"transitions":[{"id":"11","to":{"id":"1"}}]}\n200']]);
    const board: Board = { ref: { id: '7', title: 'B' }, columns: [], placement: {}, items: [], meta: { 'col:2': '5' } };
    await expect(
      jiraProvider.moveItem!(board, item({ key: 'ABC-1', status: 'To Do' }), { id: 'col:2', name: 'Done' }, settings),
    ).rejects.toThrow('no transition from “To Do” to “Done”');
  });
});

describe('sessions', () => {
  const session = (over: Partial<ShellSession>): ShellSession => ({ id: 's1', name: '', ...over }) as ShellSession;

  it('links sessions to issues of their repo and to Jira keys', () => {
    const a = session({
      id: 'a',
      repo: { name: 'r', branch: 'wt/issue-12-fix', root: '/x', remote: 'git@github.com:o/r.git', ahead: 0, behind: 0, dirty: false, untracked: 0, remoteBranchMissing: false },
    });
    const b = session({ id: 'b', name: 'ABC-7 login' });
    const keys = sessionItemKeys([a, b], { jira: { enabled: true, baseUrl: 'https://x.atlassian.net', email: 'e', projectKeys: 'ABC', token: 't' } });
    expect([...keys.keys()].sort()).toEqual(['ABC-7', 'github.com/o/r#12']);
    expect(keys.get('github.com/o/r#12')?.[0].id).toBe('a');
  });
});

describe('session chip labels', () => {
  const s = (over: object) => ({ name: '✳ AIACC-683', ...over }) as never;

  it('uses the name the user gave, else the branch, else the title without its status glyph', () => {
    expect(sessionChipLabel(s({ customName: 'swarm review' }))).toBe('swarm review');
    expect(sessionChipLabel(s({ repo: { branch: 'fix/AIACC-683-x' } }))).toBe('fix/AIACC-683-x');
    expect(sessionChipLabel(s({}))).toBe('AIACC-683');
    expect(sessionChipLabel(s({ name: '' }))).toBe('…');
  });

  it('tells several sessions on one ticket apart', () => {
    const same = [
      s({ repo: { branch: 'fix/A-1', name: 'repo-a' } }),
      s({ repo: { branch: 'fix/A-1', name: 'repo-b' } }),
      s({ customName: 'other' }),
    ];
    expect(sessionChipLabels(same)).toEqual(['fix/A-1 · repo-a', 'fix/A-1 · repo-b', 'other']);
    // identical even by folder: numbered
    const twin = [s({ repo: { branch: 'fix/A-1', name: 'r' } }), s({ repo: { branch: 'fix/A-1', name: 'r' } })];
    expect(sessionChipLabels(twin)).toEqual(['fix/A-1 · r #1', 'fix/A-1 · r #2']);
  });
});

describe('swimlanes', () => {
  const item = (key: string, over: Partial<import('./model').TrackerItem> = {}) =>
    ({ key, ref: key, kind: 'issue', title: key, status: 'S', category: 'new', assignees: [], labels: [], ...over }) as import('./model').TrackerItem;
  const items = [
    item('A-1', { assignees: [{ login: 'zed', name: 'Zed' }], type: 'Bug', parent: { key: 'E-2', title: 'Beta' } }),
    item('A-2', { assignees: [{ login: 'amy', name: 'Amy' }], type: 'Task', parent: { key: 'E-1', title: 'Alpha' } }),
    item('A-3', { type: 'Bug' }),
    item('A-4', { assignees: [{ login: 'amy', name: 'Amy' }, { login: 'zed' }], type: 'Bug' }),
  ];

  it('none is one nameless lane with everything', () => {
    const [only, ...rest] = swimlanesOf(items, 'none');
    expect(rest).toHaveLength(0);
    expect(only!.name).toBe('');
    expect(only!.items).toHaveLength(4);
  });

  it('groups by assignee (first one), named lanes alphabetically, the unassigned last', () => {
    const lanes = swimlanesOf(items, 'assignee');
    expect(lanes.map((l) => [l.name, l.items.map((i) => i.key)])).toEqual([
      ['Amy', ['A-2', 'A-4']],
      ['Zed', ['A-1']],
      ['', ['A-3']],
    ]);
  });

  it('groups by type and by epic / parent', () => {
    expect(swimlanesOf(items, 'type').map((l) => [l.name, l.items.length])).toEqual([['Bug', 3], ['Task', 1]]);
    expect(swimlanesOf(items, 'parent').map((l) => [l.name, l.items.map((i) => i.key)])).toEqual([
      ['E-1 · Alpha', ['A-2']],
      ['E-2 · Beta', ['A-1']],
      ['', ['A-3', 'A-4']],
    ]);
  });

  it('names a drop target by its column, for plain lanes and swimlane cells', () => {
    expect(columnOfDropId('col:1')).toBe('col:1');
    expect(columnOfDropId('amy::col:1')).toBe('col:1');
    expect(columnOfDropId('::col:2')).toBe('col:2'); // the no-value swimlane
    expect(columnOfDropId(undefined)).toBeUndefined();
  });

  it('maps a Jira parent onto the item', () => {
    const i = jiraItem('https://x', { key: 'K-1', fields: { summary: 'S', parent: { key: 'K-9', fields: { summary: 'Epic nine' } } } });
    expect(i!.parent).toEqual({ key: 'K-9', title: 'Epic nine' });
    expect(jiraItem('https://x', { key: 'K-2', fields: { summary: 'S' } })!.parent).toBeUndefined();
  });
});

describe('the swimlanes configured on a Jira board', () => {
  const settings = { jira: { enabled: true, baseUrl: 'https://acme.atlassian.net', email: 'me@acme.io', projectKeys: 'KK', token: 'tok' } };
  const cfgOf = () => {
    const r = jiraConfig(settings.jira as never);
    if (!r.ok) throw new Error('config');
    return r.config;
  };
  const reply = (v: unknown) => `${JSON.stringify(v)}\n200`;
  const lanes = [
    { id: 4659, name: 'High score', query: '"Score" > 20', position: 1 },
    { id: 782, name: 'Critical', query: 'priority >= Critical', position: 0 },
    { id: 783, name: 'BAU', query: '', isDefault: true, position: 2 },
  ];

  it('maps Jira’s swimlane methods onto the view’s groupings', () => {
    expect(swimlaneStrategyOf('assignee')).toBe('assignee');
    expect(swimlaneStrategyOf('assigneeUnassignedFirst')).toBe('assignee');
    expect(swimlaneStrategyOf('epic')).toBe('parent');
    expect(swimlaneStrategyOf('parentChild')).toBe('parent');
    expect(swimlaneStrategyOf('project')).toBe('project');
    expect(swimlaneStrategyOf('none')).toBe('none');
    expect(swimlaneStrategyOf(undefined)).toBe('none');
    expect(swimlaneStrategyOf('somethingNew')).toBeUndefined();
  });

  it('reads JQL lanes in order, with Jira’s own assignment of the issues', async () => {
    const calls = stubExec([
      [/editmodel/, reply({ swimlanesConfig: { swimlaneStrategy: 'custom', swimlanes: lanes } })],
      [/allData/, reply({
        swimlanesData: { customSwimlanesData: { swimlanes: [
          { id: 783, name: 'BAU', issueIds: [3, 4], defaultSwimlane: true, position: 2 },
          { id: 782, name: 'Critical', issueIds: [1], defaultSwimlane: false, position: 0 },
          { id: 4659, name: 'High score', issueIds: [2], defaultSwimlane: false, position: 1 },
        ] } },
        issuesData: { issues: [{ id: 1, key: 'K-1' }, { id: 2, key: 'K-2' }, { id: 3, key: 'K-3' }, { id: 4, key: 'K-4' }] },
      })],
    ]);
    const sw = await boardSwimlanes(cfgOf(), '155');
    expect(calls).toHaveLength(2);
    expect(sw).toEqual({
      strategy: 'custom',
      lanes: [{ id: '782', name: 'Critical' }, { id: '4659', name: 'High score' }, { id: '783', name: 'BAU' }],
      laneOf: { 'K-1': '782', 'K-2': '4659', 'K-3': '783', 'K-4': '783' },
      defaultLane: '783',
    });
  });

  it('a grouping method needs no second request', async () => {
    const calls = stubExec([[/editmodel/, reply({ swimlanesConfig: { swimlaneStrategy: 'assignee' } })]]);
    expect(await boardSwimlanes(cfgOf(), '155')).toEqual({ strategy: 'assignee' });
    expect(calls).toHaveLength(1);
  });

  it('is undefined when Jira does not answer (the view then offers its own grouping)', async () => {
    stubExec([[/editmodel/, '{"message":"nope"}\n404']]);
    expect(await boardSwimlanes(cfgOf(), '155')).toBeUndefined();
  });

  it('puts the items into the lanes — an unplaced one in the default lane', () => {
    const item = (key: string) => ({ key, ref: key, kind: 'issue', title: key, status: 'S', category: 'new', assignees: [], labels: [] }) as import('./model').TrackerItem;
    const sw = { strategy: 'custom' as const, lanes: [{ id: '1', name: 'Critical' }, { id: '2', name: 'BAU' }], laneOf: { 'K-1': '1', 'K-2': '2' }, defaultLane: '2' };
    const bands = boardBands([item('K-1'), item('K-2'), item('K-9')], 'board', sw)!;
    expect(bands.map((b) => [b.name, b.items.map((i) => i.key)])).toEqual([['Critical', ['K-1']], ['BAU', ['K-2', 'K-9']]]);
    // a configured grouping, a chosen one, and none
    expect(boardBands([item('K-1')], 'board', { strategy: 'assignee' })![0]!.grouping).toBe('assignee');
    expect(boardBands([item('K-1')], 'type')![0]!.grouping).toBe('type');
    expect(boardBands([item('K-1')], 'none')).toBeUndefined();
    expect(boardBands([item('K-1')], 'board', undefined)).toEqual([expect.objectContaining({ name: '' })]);
    expect(boardBands([item('K-1')], 'board', { strategy: 'none' })).toHaveLength(1);
  });
});
