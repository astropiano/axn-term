import { afterEach, describe, expect, it } from 'vitest';
import { bindAppRuntime } from '../appRuntime';
import { cardEnrichers } from './cardEnrichers';
import { parseWorkflows, ticketRange } from './devWorkflow';
import './ghIssues';
import './glabIssues';
import { ticketSource } from './ticketSources';

/**
 * GitHub project status and GitLab board/scoped-label status reach
 * dev-workflow: the card enricher's `<source>.status` fields and the ticket
 * source's tickets carry them, and a workflow's `status-map` maps them.
 */

const [def] = parseWorkflows({
  workflows: {
    development: {
      start: 'triage',
      states: ['triage', 'implement', 'review', 'done'],
      tickets: {
        source: 'gh-issues',
        'status-map': { Todo: 'triage', 'In progress': 'implement', 'In review': 'review', closed: 'done' },
      },
    },
  },
});

const ghIssue = (n: number, status: string) => ({
  number: n,
  title: `Issue ${n}`,
  state: 'OPEN',
  url: `https://github.com/o/r/issues/${n}`,
  repository: { nameWithOwner: 'o/r' },
  assignees: { nodes: [] },
  labels: { nodes: [] },
  projectItems: {
    nodes: [
      {
        project: { number: 1, title: 'Board', owner: { login: 'o' } },
        fieldValueByName: { name: status, field: { options: [{ name: 'Todo' }, { name: 'In progress' }, { name: 'In review' }, { name: 'Done' }] } },
      },
    ],
  },
});

function runtime(answer: (command: string) => string) {
  bindAppRuntime({ exec: async (cmd) => answer(cmd), statPath: async () => null, resolveSessionId: () => null });
}

afterEach(() => bindAppRuntime(null));

describe('forge issue status → dev-workflow', () => {
  it('github: the enricher exposes the project status, the status-map maps it', async () => {
    runtime(() => JSON.stringify({ data: { repository: { issue: ghIssue(7, 'In review') } } }));
    const enricher = cardEnrichers().find((e) => e.id === 'gh-issues')!;
    const out = await enricher.enrich(['github.com/o/r#7'], { 'gh-issues': { enabled: true } });
    const fields = out['github.com/o/r#7']?.fields ?? {};
    expect(fields['gh-issues.status']).toBe('In review');
    expect(fields['gh-issues.statusCategory']).toBe('indeterminate');
    expect(ticketRange(def, fields['gh-issues.status'], fields['gh-issues.statusCategory'])).toEqual({
      entry: 'review',
      states: ['review'],
    });
  });

  it('github: the ticket source pages through the search with statuses', async () => {
    const commands: string[] = [];
    runtime((cmd) => {
      commands.push(cmd);
      const more = commands.length === 1;
      return JSON.stringify({
        data: {
          search: {
            pageInfo: { hasNextPage: more, endCursor: 'next' },
            nodes: [ghIssue(commands.length, more ? 'Todo' : 'In progress')],
          },
        },
      });
    });
    const tickets = await ticketSource('gh-issues')!.search('repo:o/r is:open', { 'gh-issues': { enabled: true } });
    expect(tickets.map((t) => [t.key, t.status, t.statusCategory])).toEqual([
      ['github.com/o/r#1', 'Todo', 'new'],
      ['github.com/o/r#2', 'In progress', 'indeterminate'],
    ]);
    expect(tickets.map((t) => ticketRange(def, t.status, t.statusCategory)?.entry)).toEqual(['triage', 'implement']);
  });

  it('gitlab: the scoped label is the status the ticket source and enricher report', async () => {
    const issue = {
      iid: 4,
      title: 'T',
      state: 'opened',
      web_url: 'https://gitlab.com/g/p/-/issues/4',
      references: { full: 'g/p#4' },
      labels: ['backend', 'workflow::In review'],
    };
    runtime((cmd) => JSON.stringify(cmd.includes("'issues?") ? [issue] : issue));
    const settings = { 'glab-issues': { enabled: true } };
    const [ticket] = await ticketSource('glab-issues')!.search('state=opened', settings);
    expect(ticket).toMatchObject({ key: 'gitlab.com/g/p#4', status: 'In review', statusCategory: 'indeterminate' });
    const out = await cardEnrichers().find((e) => e.id === 'glab-issues')!.enrich(['gitlab.com/g/p#4'], settings);
    expect(out['gitlab.com/g/p#4']?.fields?.['glab-issues.status']).toBe('In review');
    expect(ticketRange(def, ticket.status, ticket.statusCategory)?.entry).toBe('review');
  });
});
