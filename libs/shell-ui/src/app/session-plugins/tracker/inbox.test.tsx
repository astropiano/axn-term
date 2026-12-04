// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../../i18n';
import { IconBagContext, type IconBag } from '../../iconModel';
import { inFlight, inboxIn, inboxShown, InboxView } from './InboxView';
import type { TodoEntry } from './model';
import { IssueTypeIcon, issueTypeGlyph, ticketIconKey } from './parts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const todo = (key: string, extra: Partial<TodoEntry> = {}): TodoEntry => ({
  id: key,
  title: `title ${key}`,
  reason: 'assigned',
  kind: 'issue',
  itemKey: key,
  ref: key,
  unread: false,
  updatedAt: '2026-12-01T10:00:00Z',
  ...extra,
});

describe('in flight', () => {
  const list = [
    todo('A-1', { category: 'new', status: 'To Do' }),
    todo('A-2', { category: 'indeterminate', status: 'In Progress' }),
    todo('A-3', { category: 'new', status: 'To Do', updatedAt: '2026-12-03T10:00:00Z' }),
    todo('A-4', { category: 'done' }),
  ];

  it('is in progress in the tracker, or worked on by a session', () => {
    const linked = new Set(['A-3']);
    expect(list.map((t) => inFlight(t, { linkedKeys: linked }))).toEqual([false, true, true, false]);
    expect(list.filter((t) => inboxIn(t, 'inflight', { linkedKeys: linked })).map((t) => t.id)).toEqual(['A-2', 'A-3']);
    expect(inboxIn(list[0], 'all')).toBe(true);
  });

  it('lists the ones with a session first, then the newest', () => {
    const shown = inboxShown(list, 'inflight', '', { linkedKeys: new Set(['A-3']) });
    expect(shown.map((t) => t.id)).toEqual(['A-3', 'A-2']);
    // the All tab keeps unread first, then newest, and ignores sessions: A-3 is the newest
    expect(inboxShown(list, 'all', '', { linkedKeys: new Set(['A-2']) }).map((t) => t.id)).toEqual(['A-3', 'A-1', 'A-2', 'A-4']);
  });

  it('lets the tracker say which statuses are in progress', () => {
    const two = [todo('B-1', { category: 'indeterminate', status: 'In Progress' }), todo('B-2', { category: 'indeterminate', status: 'Integrated' })];
    // by default the whole "in progress" category counts, Integrated included
    expect(inboxShown(two, 'inflight', '').map((t) => t.id)).toEqual(['B-1', 'B-2']);
    // a configured list narrows it; a session still makes a ticket in flight
    const isActive = (status: string) => status === 'In Progress';
    expect(inboxShown(two, 'inflight', '', { isActive }).map((t) => t.id)).toEqual(['B-1']);
    expect(inboxShown(two, 'inflight', '', { isActive, linkedKeys: new Set(['B-2']) }).map((t) => t.id)).toEqual(['B-2', 'B-1']);
  });

  it('finds a to-do by key, status or type', () => {
    const withType = [todo('PAY-9', { type: 'Bug', status: 'QA' }), todo('PAY-10', { type: 'Story', status: 'Done' })];
    expect(inboxShown(withType, 'all', 'pay-9').map((t) => t.id)).toEqual(['PAY-9']);
    expect(inboxShown(withType, 'all', 'done').map((t) => t.id)).toEqual(['PAY-10']);
    expect(inboxShown(withType, 'all', 'bug').map((t) => t.id)).toEqual(['PAY-9']);
  });
});

describe('issue type icons', () => {
  it('has a glyph for the usual Jira types and none for others', () => {
    for (const type of ['Bug', 'Story', 'Task', 'Epic', 'Sub-task', 'Subtask', 'Improvement', 'New Feature', 'Incident']) {
      expect(issueTypeGlyph(type), type).toBeDefined();
    }
    expect(issueTypeGlyph('Bug')!.color).toBe('var(--red)');
    expect(issueTypeGlyph('Release')).toBeUndefined();
    expect(issueTypeGlyph(undefined)).toBeUndefined();
  });

  it('keys the icon bag as ticket.<type>', () => {
    expect(ticketIconKey('Bug')).toBe('ticket.bug');
    expect(ticketIconKey('New Feature')).toBe('ticket.new-feature');
    expect(ticketIconKey(' Sub-task ')).toBe('ticket.sub-task');
  });
});

describe('IssueTypeIcon', () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });
  const render = (node: React.ReactNode, bag: IconBag = {}) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<I18nProvider i18n={i18n}><IconBagContext.Provider value={bag}>{node}</IconBagContext.Provider></I18nProvider>));
    return host;
  };

  it('draws the built-in glyph, the fallback for an unknown type, and a configured icon over both', () => {
    expect(render(<IssueTypeIcon type="Bug" />).querySelector('svg')?.getAttribute('class')).toContain('lucide-bug');
    act(() => root?.unmount());
    host?.remove();
    expect(render(<IssueTypeIcon type="Release" fallback={<i data-testid="fb" />} />).querySelector('[data-testid="fb"]')).not.toBeNull();
    act(() => root?.unmount());
    host?.remove();
    // an inline <svg> in the bag (config.yaml customIcons) wins over the built-in glyph
    const custom = render(<IssueTypeIcon type="Bug" />, { 'ticket.bug': '<svg viewBox="0 0 24 24"><path id="mine" d="M0 0h24v24H0z"/></svg>' });
    expect(custom.querySelector('#mine')).not.toBeNull();
    expect(custom.querySelector('.lucide-bug')).toBeNull();
    act(() => root?.unmount());
    host?.remove();
    // ... and gives an unknown type an icon too
    expect(render(<IssueTypeIcon type="Release" />, { 'ticket.release': '<svg viewBox="0 0 24 24"><path id="rel" d="M0 0"/></svg>' }).querySelector('#rel')).not.toBeNull();
  });
});

describe('InboxView', () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
  });

  it('shows the key, the status and a chip that goes to the session', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onJump = vi.fn();
    const todos = [todo('PAY-9', { type: 'Bug', status: 'In Progress', category: 'indeterminate', project: 'PAY' }), todo('PAY-10', { status: 'To Do', category: 'new' })];
    act(() =>
      root!.render(
        <I18nProvider i18n={i18n}>
          <InboxView
            todos={todos}
            filter="all"
            text=""
            doneIds={new Set()}
            canDone={false}
            linkedKeys={new Set(['PAY-9'])}
            sessionsOf={(k) => (k === 'PAY-9' ? [{ id: 's1', label: 'payments · claude' }] : [])}
            onOpen={() => {}}
            onDone={() => {}}
            onBrowser={() => {}}
            onJump={onJump}
          />
        </I18nProvider>,
      ),
    );
    const text = host.textContent ?? '';
    expect(text).toContain('PAY-9');
    expect(text).toContain('In Progress');
    // the status is the session panel's chip, not plain text
    expect(host.querySelector('.axn-chip')?.textContent).toBe('In Progress');
    // the project prefix of the key is not repeated on the second line
    expect(text).not.toMatch(/Assigned\s*·\s*PAY(?!-)/);
    const chip = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('payments · claude'))!;
    act(() => chip.click());
    expect(onJump).toHaveBeenCalledWith('s1');
    // no chip on the row without a session
    expect(host.querySelectorAll('button[aria-label^="Go to session"]')).toHaveLength(1);
  });
});
