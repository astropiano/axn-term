// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { i18n } from '../../i18n';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import { SessionBackendProvider } from '../../services';
import { MemoryStatsProvider } from '../useMemoryStats';
import { storyBackend, storySessions } from '../storyMocks';
import type { ShellSession } from '../../types';
import { useRamSnapshot } from './ramData';
import { RamView } from './ramView';
import { ramPlugin } from './ram';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sessions: ShellSession[] = [
  { ...storySessions[0], id: 'a', name: 'shop-frontend', cwd: '/w/shop' },
  { ...storySessions[1], id: 'b', name: 'notes', cwd: '/w/notes' },
];

const PS = [
  JSON.stringify({ ID: 'c1', Names: 'shop-web-1', Image: 'img', State: 'running', Status: 'Up', Ports: '', Labels: 'com.docker.compose.project=shop,com.docker.compose.service=web,com.docker.compose.project.working_dir=/w/shop/deploy' }),
  '==stats==',
  JSON.stringify({ Name: 'shop-web-1', CPUPerc: '1%', MemUsage: '512MiB / 8GiB' }),
].join('\n');

const backend = {
  ...storyBackend,
  getMemoryStats: async () => ({ totalKb: 8_000_000, availableKb: 3_000_000, swapTotalKb: 0, swapFreeKb: 0, appRssKb: 100_000, sessions: [{ sessionId: 'a', rssKb: 900 }, { sessionId: 'b', rssKb: 100 }] }),
  getSessionProcesses: async () => [
    { sessionId: 'a', processes: [{ pid: 1, ppid: 0, name: 'zsh', command: '-zsh', rssKb: 300 }, { pid: 2, ppid: 1, name: 'node', command: 'node dev.js', rssKb: 600 }] },
    { sessionId: 'b', processes: [{ pid: 3, ppid: 0, name: 'zsh', command: '-zsh', rssKb: 100 }] },
  ],
  exec: async () => PS,
} as unknown as SessionBackend;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function Probe() {
  const snap = useRamSnapshot(sessions);
  return <pre data-testid="s">{snap ? JSON.stringify({ sessions: snap.sessions.map((s) => [s.name, s.processes[0]?.name, s.processes[0]?.children.map((c) => c.name), s.stacks.map((x) => [x.stack.project, x.via.kind, x.stack.containers[0].rssKb])]) }) : 'null'}</pre>;
}

describe('useRamSnapshot', () => {
  it('combines the memory totals, each session’s process tree and the docker stacks', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionBackendProvider backend={backend}>
          <MemoryStatsProvider active>
            <Probe />
          </MemoryStatsProvider>
        </SessionBackendProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(JSON.parse(host.querySelector('[data-testid="s"]')!.textContent!)).toEqual({
      sessions: [
        ['shop-frontend', 'zsh', ['node'], [['shop', 'cwd', 512 * 1024]]],
        ['notes', 'zsh', [], []],
      ],
    });
  });
});

describe('the plugin', () => {
  it('has a view, which says it is measuring until data arrives', async () => {
    expect(ramPlugin.renderView).toBeTypeOf('function');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <I18nProvider i18n={i18n}>
          <RamView snapshot={null} onSelectSession={() => {}} appState={{}} updateAppState={() => {}} close={() => {}} />
        </I18nProvider>,
      ),
    );
    expect(host.textContent).toContain('Measuring');
  });
});
