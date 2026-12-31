// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionBackend, SessionOpenRequest } from '@axn-term/session-backend';
import { createMirrorStateStore } from '../../../session-backend/src/MirrorStateStore';
import type { ShellPlatform, ShellStateStore } from '../platform';
import { SettingsProvider, useSettings } from '../SettingsProvider';
import { ShellApp } from './ShellApp';
import { registerSessionViewPlugin } from './session-plugins';
import type { PluginApi } from './session-plugins/plugin';
import type { ShellSession } from '../types';
import { applySharedState, openSessionSink } from './sharedStateApply';
import { storyBackend, storyPlatform } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let sessionApi: (id: string) => PluginApi | undefined;
let selected: string;
let sessions: ShellSession[];
let sessionIds: string[];
let settings: ReturnType<typeof useSettings>;

beforeAll(() => {
  registerSessionViewPlugin({
    id: 'test-rail',
    title: 'Test rail',
    renderRail: (ctx) => {
      sessionApi = ctx.sessionApi as typeof sessionApi;
      selected = ctx.selectedSessionId ?? '';
      sessions = ctx.sessions;
      sessionIds = sessions.map((s) => s.id);
      return <button type="button">rail</button>;
    },
  });
});
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await vi.advanceTimersByTimeAsync(100);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/** Small steps: one long act() would hold every render back until its end. */
const wait = async (ms: number) => {
  for (let t = 0; t < ms; t += 50) await act(async () => { await vi.advanceTimersByTimeAsync(50); });
};

const pty = (id: string) => ({ id, name: id, workspaceId: 'dw', status: 'running' });

/**
 * The desktop as its viewers see it: it takes each shared-state write and
 * patches the replica back, 30 ms per direction.
 */
function desktop(shared: Record<string, unknown>) {
  const states = new Map(Object.entries(shared).map(([key, value]) => [key, JSON.stringify(value)]));
  const replica = new Map(states);
  const listeners = new Set<() => void>();
  const writes: [key: string, value: unknown][] = [];
  const changed = () => listeners.forEach((cb) => cb());
  const ptys = [pty('p1'), pty('p2')];
  const session = {
    sessionId: 'desk',
    state: 'ready',
    invoke: (path: string, args: unknown[]) => {
      if (path === '/vm/setPluginState') {
        const [key, data] = args as [string, string];
        writes.push([key, JSON.parse(data)]);
        setTimeout(() => {
          states.set(key, data);
          setTimeout(() => { replica.set(key, data); changed(); }, 30);
        }, 30);
      }
      return Promise.resolve({ ok: true });
    },
    vm: () => ({
      ptys: [...ptys],
      workspaces: [{ id: 'dw', name: 'desk' }],
      pluginStates: [...replica].map(([key, data]) => ({ key, data })),
    }),
    onChange: (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    onStateChange: () => () => {},
  };
  return {
    session,
    writes,
    writtenTo: (key: string) => writes.filter(([k]) => k === key).map(([, value]) => value),
    now: (key: string) => JSON.parse(states.get(key)!) as unknown,
    publishSession: (id: string) => { ptys.push(pty(id)); changed(); },
  };
}

function SettingsProbe() {
  settings = useSettings();
  return null;
}

/** Open the remote view as apps/web does; the hub connection takes `ms`. */
async function openRemote(
  desk: ReturnType<typeof desktop>,
  ms: number,
  own: Partial<ShellPlatform> = {},
) {
  const ready = new Promise<typeof desk.session>((r) => setTimeout(() => r(desk.session), ms));
  const platform: ShellPlatform = {
    ...storyPlatform,
    remoteMirroring: true,
    stateStore: createMirrorStateStore(() => ready as never, { attachOnly: true }) as unknown as ShellStateStore,
    publishSharedState: (key, data) => {
      void ready.then((s) => s.invoke('/vm/setPluginState', [key, data])).catch(() => {});
    },
    ...own,
  };
  await act(async () =>
    root.render(
      <SettingsProvider>
        <SettingsProbe />
        <ShellApp
          backend={{ ...storyBackend, createSession: async () => true } as unknown as SessionBackend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
}

describe('shared settings on a mirror', () => {
  const shared = {
    'app:icons': { 'session:p1': 'rocket', claude: 'Bot' },
    'app:axn-rail': ['test-rail', 'files'],
    'app:axn-plugins': { files: true, git: true },
  };
  /** A phone with an icon and a plugin switch the desktop does not have. */
  const phone = () => {
    localStorage.setItem('axn-term:settings', JSON.stringify({ customIcons: { vibe: 'Zap' } }));
    let changed: (raw: string | null) => void = () => {};
    const store: ShellPlatform['pluginSettingsStore'] = {
      read: () => Promise.resolve('docker:\n  enabled: false\n'),
      write: () => Promise.resolve(),
      watch: (cb) => { changed = cb; return () => {}; },
    };
    return { platform: { pluginSettingsStore: store }, edit: (yaml: string) => changed(yaml) };
  };

  it.each([100, 1200])('opening a remote that connects in %i ms writes nothing to it', async (ms) => {
    const desk = desktop(shared);
    await openRemote(desk, ms, phone().platform);
    await wait(10_000);
    expect(sessionIds).toEqual(['p1', 'p2']);
    expect(desk.writes.filter(([key]) => key.startsWith('app:'))).toEqual([]);
  });

  it('sends an icon edited here on top of the icons of the desktop', async () => {
    const desk = desktop(shared);
    await openRemote(desk, 100, phone().platform);
    await wait(3000);
    await act(async () =>
      settings.updateSettings({ customIcons: { vibe: 'Zap', 'session:p1': 'star' } }),
    );
    await wait(5000);
    expect(desk.writtenTo('app:icons')).toEqual([{ 'session:p1': 'star', claude: 'Bot' }]);
    await act(async () => settings.updateSettings({ customIcons: { vibe: 'Zap' } }));
    await wait(5000);
    expect(desk.now('app:icons')).toEqual({ claude: 'Bot' });
  });

  it('sends no icons before those of the desktop have arrived', async () => {
    const desk = desktop(shared);
    await openRemote(desk, 1200, phone().platform);
    await wait(900);
    await act(async () => settings.updateSettings({ customIcons: { vibe: 'star' } }));
    await wait(5000);
    expect(desk.now('app:icons')).toEqual(shared['app:icons']);
  });

  it('does not take the plugin settings of this device, read late, for an edit', async () => {
    const desk = desktop(shared);
    const store = phone().platform.pluginSettingsStore;
    const read = () => new Promise<string>((r) => setTimeout(() => r('docker:\n  enabled: false\n'), 2000));
    await openRemote(desk, 100, { pluginSettingsStore: { ...store, read } });
    await wait(5000);
    expect(desk.writtenTo('app:axn-plugins')).toEqual([]);
  });

  it('sends a plugin switched here on top of the switches of the desktop', async () => {
    const desk = desktop(shared);
    const own = phone();
    await openRemote(desk, 100, own.platform);
    await wait(3000);
    await act(async () => own.edit('docker:\n  enabled: false\nfiles:\n  enabled: false\n'));
    await wait(5000);
    expect(desk.writtenTo('app:axn-plugins')).toEqual([{ files: false, git: true }]);
  });

  it('sends the rail order after a drag here, once', async () => {
    const desk = desktop({ 'app:axn-rail': ['test-rail', 'files'] });
    await openRemote(desk, 100);
    await wait(3000);
    const slots = [...document.querySelectorAll<HTMLElement>('[data-rail-slot][data-tip]')];
    slots.forEach((el, i) => {
      el.getBoundingClientRect = () => ({ top: i * 40, height: 40 }) as DOMRect;
    });
    expect(slots[0].dataset.railSlot).toBe('test-rail');
    const drag = (type: string, target: EventTarget, y: number, buttons: number) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, buttons, clientX: 5, clientY: y }));
    await act(async () => {
      drag('pointerdown', slots[0], 10, 1);
      drag('pointermove', window, 60, 1);
      drag('pointermove', window, slots.length * 40 + 60, 1);
      drag('pointerup', window, slots.length * 40 + 60, 0);
    });
    await wait(5000);
    // the bare list first — the form every desktop version applies
    const [first, ...rest] = desk.writtenTo('app:axn-rail') as [string[], ...unknown[]];
    expect(first.indexOf('test-rail')).toBeGreaterThan(first.indexOf(slots.at(-1)!.dataset.railSlot!));
    expect(rest).toEqual([{ order: first }]);
    expect([...document.querySelectorAll<HTMLElement>('[data-rail-slot][data-tip]')].at(-1)?.dataset.railSlot)
      .toBe('test-rail');
  });

  it('a desktop takes a rail order in either form, but never an empty one', async () => {
    const states: Record<string, string> = {};
    await openRemote(desktop({}), 0, {
      remoteMirroring: false,
      publishSharedState: (key, data) => { states[key] = data; },
    });
    await wait(1000);
    const apply = (data: unknown) => act(async () => applySharedState.current!('app:axn-rail', data));
    await apply(['b', 'a']);
    expect(states['app:axn-rail']).toBe('["b","a"]');
    await apply([]);
    expect(states['app:axn-rail']).toBe('["b","a"]');
    await apply({ order: ['a', 'b'] });
    expect(states['app:axn-rail']).toBe('["a","b"]');
  });
});

it('a desktop opens what a viewer asked for, without selecting it', async () => {
  await openRemote(desktop({}), 0, { remoteMirroring: false });
  await wait(1000);
  await act(async () => {
    openSessionSink.current!({ name: 'dev', workspaceId: 'dw', shell: 'fish', acpCommand: ['vibe'] });
  });
  expect(sessions.at(-1)).toMatchObject({ name: 'dev', shell: 'fish', acpCommand: ['vibe'] });
  expect(selected).toBe('p1');
});

describe('New session on a mirror', () => {
  let answer: { resolve: (id: string) => void; reject: (e: Error) => void };
  const openSession = vi.fn<(request: SessionOpenRequest) => Promise<string>>(() =>
    new Promise((resolve, reject) => { answer = { resolve, reject }; }));
  const snapshot = { role: 'viewer', state: 'ready', ptys: [], claims: {} };
  const remoteConsole = {
    get: () => snapshot,
    subscribe: () => () => {},
    openSession,
  } as unknown as NonNullable<ShellPlatform['remoteConsole']>;
  beforeEach(() => { openSession.mockClear(); });

  const open = async (own: Partial<ShellPlatform> = {}) => {
    const desk = desktop({});
    await openRemote(desk, 100, { remoteConsole, ...own });
    await wait(1000);
    expect(selected).toBe('p1');
    return desk;
  };
  const clickNew = () =>
    act(async () =>
      document.querySelector<HTMLElement>('[data-motion-key="new:dw"]')!.click(),
    );

  // A browser has no host id for its mirror; the phone app has one.
  it.each([undefined, 'desk-1'])('selects it once the desktop publishes it (host id %s)', async (id) => {
    const desk = await open({ remoteMirrorHostId: id });
    await clickNew();
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession.mock.calls[0][0]).toMatchObject({ workspaceId: 'dw' });
    await act(async () => answer.resolve('p3'));
    await wait(500);
    expect(selected).toBe('p1');
    desk.publishSession('p3');
    await wait(500);
    expect([sessionIds, selected]).toEqual([['p1', 'p2', 'p3'], 'p3']);
  });

  it('selects it when the replica was faster than the answer', async () => {
    const desk = await open();
    await clickNew();
    desk.publishSession('p3');
    await wait(500);
    expect(selected).toBe('p1');
    await act(async () => answer.resolve('p3'));
    await wait(50);
    expect(selected).toBe('p3');
  });

  it('leaves a session picked in the meantime selected', async () => {
    const desk = await open();
    await clickNew();
    await act(async () => document.querySelector<HTMLElement>('[role="treeitem"][aria-label^="p2"]')!.click());
    expect(selected).toBe('p2');
    await act(async () => answer.resolve('p3'));
    desk.publishSession('p3');
    await wait(500);
    expect([sessionIds.length, selected]).toEqual([3, 'p2']);
  });

  it('passes shell and agent view on, and leaves a background session unselected', async () => {
    const desk = await open();
    await act(async () => {
      sessionApi('p1')!.openSession('/repo', 'review', 'dw', true, {
        shell: 'fish', mainView: 'agent', acpCommand: ['vibe', '--acp'],
      });
    });
    expect(openSession).toHaveBeenCalledWith({
      name: 'review', cwd: '/repo', workspaceId: 'dw',
      shell: 'fish', mainView: 'agent', acpCommand: ['vibe', '--acp'],
    });
    await act(async () => answer.resolve('p3'));
    desk.publishSession('p3');
    await wait(500);
    expect([sessionIds.length, selected]).toEqual([3, 'p1']);
  });

  it('shows why the desktop did not open it', async () => {
    await open();
    await clickNew();
    await act(async () => answer.reject(new Error('session not opened')));
    expect(document.body.textContent).toContain(
      'Could not open a session on the remote: session not opened',
    );
    expect(selected).toBe('p1');
  });
});
