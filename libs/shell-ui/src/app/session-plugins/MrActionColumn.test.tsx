// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import type { ShellSession } from '../../types';
import { MrActionColumn, sessionsForMr } from './MrActionColumn';
import { registerMrActions } from './mrActions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const URL622 = 'https://gitlab.example.com/ai/acc/-/merge_requests/622';
const s = (id: string, pluginState?: Record<string, unknown>): ShellSession =>
  ({ id, workspaceId: 'w', name: `session ${id}`, topic: '', summary: '', tasks: [], progress: 0, output: '', pluginState }) as ShellSession;

const SESSIONS = [
  s('related', { 'glab-mr': { related: { '/w/docs': { mrs: [{ url: URL622 }] } } } }),
  s('own', { 'glab-mr': { mrs: [{ url: `${URL622}/` }] } }),
  s('other', { 'glab-mr': { mrs: [{ url: 'https://gitlab.example.com/ai/acc/-/merge_requests/1' }] } }),
  s('pr', { 'gh-pr': { prs: [{ url: URL622 }] } }),
  s('plain'),
  s('bound', { 'dev-workflow': { vars: { mr: URL622, mr_iid: '622' } } }),
  s('bound-other', { 'dev-workflow': { vars: { mr: 'https://gitlab.example.com/ai/acc/-/merge_requests/2' } } }),
];

describe('sessionsForMr', () => {
  it('lists own-branch sessions first, then related-folder ones, each once', () => {
    expect(sessionsForMr(SESSIONS, URL622).map((l) => [l.session.id, l.folder])).toEqual([
      ['own', undefined],
      ['pr', undefined],
      ['bound', undefined],
      ['related', '/w/docs'],
    ]);
    expect(sessionsForMr(SESSIONS, 'https://nowhere/1')).toEqual([]);
  });
});

describe('MrActionColumn', () => {
  let root: Root | undefined;
  afterEach(async () => {
    await act(async () => root?.unmount());
  });

  it('stacks the session jump buttons over the workflow buttons; a click selects the session', async () => {
    registerMrActions('test-workflow', () => <button type="button">Review</button>);
    const selectSession = vi.fn();
    const host = document.createElement('div');
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <I18nProvider i18n={i18n}>
          <MrActionColumn
            mr={{ iid: 622, reference: '!622', title: 't', url: URL622 }}
            env={{ sessions: SESSIONS, apiFor: () => undefined, selectSession }}
          />
        </I18nProvider>,
      ),
    );
    const column = host.querySelector('[data-testid="mr-action-column"]')!;
    expect(column.className).toContain('flex-col');
    const labels = [...column.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels.slice(0, 4)).toEqual(['session own', 'session pr', 'session bound', 'session related']);
    expect(labels).toContain('Review');
    const related = [...column.querySelectorAll('button')].find((b) => b.textContent === 'session related')!;
    expect(related.className).toContain('border-dashed');
    await act(async () => related.click());
    expect(selectSession).toHaveBeenCalledWith('related');
  });
});
