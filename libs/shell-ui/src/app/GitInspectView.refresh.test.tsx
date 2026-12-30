// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsProvider } from '../SettingsProvider';
import { SessionBackendProvider, ShellPlatformProvider, ShellServicesProvider } from '../services';
import type { EditorTab, ShellSession } from '../types';
import { PluginSettingsProvider } from './PluginSettingsProvider';
import { GitInspectView } from './GitInspectView';
import * as gitClient from './gitClient';
import { storyBackend, storyPlatform } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./monacoSetup', () => ({
  monaco: {},
  applyAxnMonacoTheme: () => {},
  languageForPath: () => 'plaintext',
  AXN_MONACO_THEME: 'axn',
}));
vi.mock('./monacoClipboard', () => ({ bindEditorClipboard: () => {} }));
vi.mock('./gitClient', async (original) => {
  const real = await original<typeof import('./gitClient')>();
  return { ...real, assignLanes: vi.fn(real.assignLanes), git: vi.fn() };
});

const HASH = 'a'.repeat(40);
let log: string;
let status: string;
const session: ShellSession = {
  id: 's1', workspaceId: 'w1', name: 'one', topic: '', summary: '', tasks: [], progress: 0, output: '',
};
const tab = { id: 't1', kind: 'git', path: '/repo' } as unknown as EditorTab;

let emit: () => void;
let root: Root;
let host: HTMLDivElement;
const backend = {
  ...storyBackend,
  onOutput: (_id: string, cb: (bytes: Uint8Array) => void) => {
    emit = () => cb(new Uint8Array([10]));
    return () => {};
  },
};

const render = (s: ShellSession) =>
  act(async () =>
    root.render(
      <SessionBackendProvider backend={backend as never}>
        <ShellPlatformProvider platform={storyPlatform}>
          <ShellServicesProvider
            services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
            fileReader={() => undefined}
          >
            <SettingsProvider>
              <PluginSettingsProvider store={storyPlatform.pluginSettingsStore}>
                <GitInspectView session={s} tab={tab} isVisible />
              </PluginSettingsProvider>
            </SettingsProvider>
          </ShellServicesProvider>
        </ShellPlatformProvider>
      </SessionBackendProvider>,
    ),
  );
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const statusRuns = () =>
  vi.mocked(gitClient.git).mock.calls.filter(([, , args]) => args[0] === 'status').length;

beforeEach(async () => {
  vi.useFakeTimers();
  log = LOG(HASH, 'first commit');
  status = '';
  vi.mocked(gitClient.git).mockImplementation(async (_s, _r, args) => {
    if (args[0] === 'status') return status;
    if (args[0] === 'log') return log;
    return args.includes('--abbrev-ref') ? 'main\n' : `${HASH}\n`;
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await render(session);
  await advance(1000);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** One record in the format `parseLog` reads. */
function LOG(hash: string, subject: string): string {
  const fields: Record<string, string> = { H: hash, P: '', an: 'Ada', at: '1700000000', D: '', s: subject };
  return gitClient.LOG_FORMAT.replace(/%x([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/%(an|at|H|P|D|s)/g, (_m, k: string) => fields[k]) + '\n';
}

it('draws the history once: a re-render of the app leaves the graph alone', async () => {
  expect(host.textContent).toContain('first commit');
  vi.mocked(gitClient.assignLanes).mockClear();
  for (let i = 0; i < 5; i++) await render({ ...session, progress: i });
  expect(gitClient.assignLanes).not.toHaveBeenCalled();
});

it('keeps the graph through a refresh that finds nothing new, and follows one that does', async () => {
  vi.mocked(gitClient.assignLanes).mockClear();
  emit();
  await advance(700);
  expect(gitClient.assignLanes).not.toHaveBeenCalled();

  log = LOG('b'.repeat(40), 'second commit');
  emit();
  await advance(700);
  expect(host.textContent).toContain('second commit');

  // The row for uncommitted changes comes and goes with the status.
  status = ' M a.txt\0';
  emit();
  await advance(700);
  expect(host.textContent).toContain('Uncommitted changes');
});

it('still refreshes when the session changes while the output settles', async () => {
  const before = statusRuns();
  emit();
  await advance(300);
  await render({ ...session, name: 'new title' });
  await advance(400);
  expect(statusRuns()).toBe(before + 1);
});
