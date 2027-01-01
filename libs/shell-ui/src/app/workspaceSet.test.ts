import { expect, it } from 'vitest';
import type { WindowState } from '../types';
import { buildWorkspaceSet, keepPluginSecrets } from './workspaceSet';

const plugins = [
  {
    id: 'jira',
    settings: [
      { key: 'baseUrl', label: 'URL', type: 'string' as const },
      { key: 'token', label: 'Token', type: 'string' as const, secret: true },
    ],
  },
];
const state: WindowState = { id: 'main', workspaces: [], sessions: [] };

it('leaves tokens out of the file', () => {
  const set = buildWorkspaceSet(
    state,
    { theme: 'dark', remoteAuthorityToken: 'hush' },
    { jira: { enabled: true, baseUrl: 'https://jira.example', token: 'hush' }, devin: {} },
    plugins,
  );
  expect(JSON.stringify(set)).not.toContain('hush');
  expect(set.settings).toEqual({ theme: 'dark' });
  expect(set.pluginSettings).toEqual({ jira: { enabled: true, baseUrl: 'https://jira.example' }, devin: {} });
});

it('keeps the tokens of this device when a set without them is opened', () => {
  const current = { jira: { baseUrl: 'https://old.example', token: 'mine' } };
  expect(keepPluginSecrets({ jira: { baseUrl: 'https://new.example' } }, current, plugins)).toEqual({
    jira: { baseUrl: 'https://new.example', token: 'mine' },
  });
  // Files from before tokens were left out still bring theirs.
  expect(keepPluginSecrets({ jira: { token: 'theirs' } }, current, plugins).jira.token).toBe('theirs');
});
