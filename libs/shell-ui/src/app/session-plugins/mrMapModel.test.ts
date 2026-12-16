import { describe, expect, it } from 'vitest';
import { mrMapNodes, repoShort, type MrMapItem } from './mrMapModel';
import type { MrTone } from './mrStatus';

function item(over: Partial<MrMapItem> = {}): MrMapItem {
  return {
    key: `${over.project ?? 'group/proj'}${over.reference ?? '!1'}`,
    iid: 1,
    reference: '!1',
    title: 'Fix the thing',
    url: 'https://gitlab.example.com/group/proj/-/merge_requests/1',
    project: 'group/proj',
    sourceBranch: 'fix/thing',
    targetBranch: 'main',
    author: 'alice',
    assignees: [],
    draft: false,
    ...over,
  };
}

const statusOf = () => ({ tone: 'green' as MrTone, reasons: [] });

describe('repoShort', () => {
  it('drops the first path segment', () => {
    expect(repoShort('group/proj')).toBe('proj');
    expect(repoShort('group/sub/proj')).toBe('sub/proj');
    expect(repoShort('proj')).toBe('proj');
  });
});

describe('mrMapNodes', () => {
  it('groups by repository, biggest first, hue = index', () => {
    const nodes = mrMapNodes(
      [item({ project: 'g/a', reference: '!1' }), item({ project: 'g/b', reference: '!2' }), item({ project: 'g/b', reference: '!3' })],
      statusOf,
    );
    expect(nodes.map((n) => n.id)).toEqual(['repo:g/b', 'repo:g/a']);
    expect(nodes[0].value).toBe(2);
    expect(nodes[0].hue).toBe(0);
    expect(nodes[1].hue).toBe(1);
  });

  it('middle ring: single assignee wins, author fills in when unassigned', () => {
    const nodes = mrMapNodes(
      [
        item({ reference: '!1', assignees: ['bob'] }),
        item({ reference: '!2', assignees: [], author: 'alice' }),
      ],
      statusOf,
    );
    const persons = nodes[0].children;
    expect(persons.map((p) => [p.label, p.role])).toEqual([
      ['alice', 'author'],
      ['bob', 'assignee'],
    ]);
  });

  it('a shared multi-assignee set becomes one "N assignees" node', () => {
    const nodes = mrMapNodes(
      [
        item({ reference: '!1', assignees: ['bob', 'carol'] }),
        item({ reference: '!2', assignees: ['carol', 'bob'] }),
        item({ reference: '!3', assignees: ['bob', 'dave'] }),
      ],
      statusOf,
    );
    const persons = nodes[0].children;
    expect(persons.map((p) => p.label)).toEqual(['2 assignees', '2 assignees']);
    expect(persons[0].children).toHaveLength(2);
    expect(persons[0].value).toBe(2);
    expect(persons[0].people).toEqual(['bob', 'carol']);
    expect(persons[0].role).toBe('assignees');
    expect(persons[1].people).toEqual(['bob', 'dave']);
  });

  it('leaves carry the MR, equal shares, most urgent first', () => {
    const mrs = [
      item({ reference: '!1', title: 'b', assignees: ['bob'] }),
      item({ reference: '!2', title: 'a', assignees: ['bob'] }),
    ];
    const tones: Record<string, MrTone> = { '!1': 'green', '!2': 'red' };
    const nodes = mrMapNodes(mrs, (m) => ({ tone: tones[m.reference] ?? 'gray', reasons: [] }));
    const leaves = nodes[0].children[0].children;
    expect(leaves.map((l) => l.mr?.reference)).toEqual(['!2', '!1']);
    expect(leaves.every((l) => l.kind === 'mr' && l.value === 1)).toBe(true);
  });

  it('leaves carry the ticket key when ticketOf spots one', () => {
    const nodes = mrMapNodes(
      [item({ reference: '!1', title: 'Fix the thing' }), item({ reference: '!2', title: '[KEY-9] Other' })],
      statusOf,
      (m) => /KEY-\d+/.exec(m.title)?.[0],
    );
    const leaves = nodes[0].children[0].children;
    expect(leaves.map((l) => l.ticket)).toEqual(['KEY-9', undefined]);
  });

  it('empty input maps to no nodes', () => {
    expect(mrMapNodes([], statusOf)).toEqual([]);
  });
});
