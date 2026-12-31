// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RoutingBackend, type SessionBackend } from '@axn-term/session-backend';
import { SettingsProvider, ShellApp, type ShellPlatform } from '@axn-term/shell-ui';
import { LocalPtyBackend } from './localPty';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// docs/remote.md: "Local work is unaffected … Switching back restores the
// local model untouched." App.tsx builds a new RoutingBackend(local) and a
// new stateStore whenever the rail selects another context; this drives
// ShellApp through exactly those props over the real LocalPtyBackend.

/** PtyPlugin.java: `start` attaches to a running id; the plugin outlives the page. */
class FakePtyPlugin {
  log: string[] = [];
  pid = 0;
  running = new Map<number, string>();
  map = new Map<string, number>();
  start = vi.fn(async (o: { id: string }) => {
    if (this.map.has(o.id)) return { spawned: false };
    const pid = ++this.pid;
    this.log.push(`fork pid=${pid} id=${o.id}`);
    this.running.set(pid, o.id);
    this.map.set(o.id, pid);
    return { spawned: true };
  });
  kill = vi.fn(async (o: { id: string }) => {
    const pid = this.map.get(o.id);
    if (pid === undefined) return;
    this.log.push(`SIGKILL pid=${pid} id=${o.id}`);
    this.running.delete(pid);
    this.map.delete(o.id);
  });
  list = async () => ({ ids: [...this.map.keys()] });
  write = async () => {};
  resize = async () => {};
  exec = async () => ({ stdout: '', stderr: '', code: 0 });
  addListener = async () => ({ remove: async () => {} });
}

const session = (id: string) => ({
  id, workspaceId: 'w1', name: id, topic: '', summary: '', tasks: [], progress: 0, output: '',
});
const store = (ids: string[], attachOnly = false) => ({
  attachOnly,
  load: () =>
    Promise.resolve({
      id: 'main',
      workspaces: [{ id: 'w1', name: 'one' }],
      sessions: ids.map((id) =>
        attachOnly ? { ...session(id), remote: { hostId: 'kado', name: 'kado' } } : session(id),
      ),
      selectedWorkspaceId: 'w1',
      selectedSessionId: ids[0],
    }),
  save: () => Promise.resolve(),
});
const platform = (stateStore: unknown) =>
  ({
    homeDir: () => Promise.resolve('/'),
    stateStore,
    pluginSettingsStore: { read: () => Promise.resolve(null), write: () => Promise.resolve() },
    workspaceSetStorage: { save: () => Promise.resolve(), load: () => Promise.resolve(null) },
    configFileStorage: { save: () => Promise.resolve(), load: () => Promise.resolve(null) },
  }) as unknown as ShellPlatform;

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

const mirror = {
  createSession: async () => false, write() {}, resize() {}, close() {}, onOutput: () => () => {},
} as unknown as SessionBackend;
const services = { copyText: () => Promise.resolve(), openExternal: () => {} };
const render = async (backend: SessionBackend, p: ShellPlatform) => {
  await act(async () =>
    root.render(
      <SettingsProvider>
        <ShellApp
          backend={backend}
          services={services}
          platform={p}
          remoteBackendFor={() => mirror}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
  await act(async () => { await new Promise((r) => setTimeout(r, 1500)); });
};

it('Local → remote → Local keeps the on-device shells running', async () => {
  const plugin = new FakePtyPlugin();
  const local = new LocalPtyBackend(plugin as never);
  const localPlatform = () => platform(local.reclaimOnLoad(store(['shell-a', 'shell-b'])));
  await render(new RoutingBackend(local), localPlatform());
  const before = [...plugin.running.keys()];

  const routing = new RoutingBackend(local.inBackground());
  routing.addRemote(mirror);
  await render(routing, platform(store(['remote-1'], true)));
  const during = [...plugin.running.keys()];

  await render(new RoutingBackend(local), localPlatform());

  expect(before).toEqual([1, 2]);
  expect(during).toEqual(before);
  expect([...plugin.running.keys()]).toEqual(before);
}, 30_000);

it('a reloaded page gets its shells back and ends the ones without a session', async () => {
  const plugin = new FakePtyPlugin();
  const page1 = new LocalPtyBackend(plugin as never);
  await render(new RoutingBackend(page1), platform(page1.reclaimOnLoad(store(['shell-a', 'shell-b']))));
  expect([...plugin.running.values()]).toEqual(['shell-a', 'shell-b']);

  // `location.reload()` runs no React cleanup; only the last saved state is left.
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const page2 = new LocalPtyBackend(plugin as never);
  await render(new RoutingBackend(page2), platform(page2.reclaimOnLoad(store(['shell-a']))));
  expect([...plugin.running]).toEqual([[1, 'shell-a']]);
}, 30_000);
