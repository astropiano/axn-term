// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { RemoteAuthority } from '@axn-term/session-backend/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const save = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@axn-term/session-backend/tauri', () => ({ tauriBackend: {} }));
vi.mock('./platform', () => ({
  desktopPlatform: { stateStore: { splitOutput: true, load: async () => null, save } },
}));
const { useAuthorityPlatform } = await import('./remoteAuthority');

type Platform = ReturnType<typeof useAuthorityPlatform>;
const authority = () =>
  ({ reflectPtys: vi.fn(), remoteConsole: {}, setSharedState: vi.fn() }) as unknown as RemoteAuthority;

it('keeps the state store while the authority comes and goes, and publishes to the current one', async () => {
  const seen: Platform[] = [];
  const Probe = ({ a }: { a?: RemoteAuthority }) => {
    seen.push(useAuthorityPlatform(a, undefined));
    return null;
  };
  const root = createRoot(document.createElement('div'));
  const [first, second] = [authority(), authority()];
  const state = { workspaces: [{ id: 'w1', name: 'one' }], sessions: [{ id: 's1', name: 'a', cwd: '/', workspaceId: 'w1' }] };
  const store = async () => {
    await seen[seen.length - 1].stateStore.save('main', state);
    return seen[seen.length - 1].stateStore;
  };

  // Another store object closes every shell: see ShellStateStore.
  const stores = [];
  for (const a of [undefined, first, undefined, second]) {
    await act(async () => root.render(<Probe a={a} />));
    stores.push(await store());
  }
  expect(new Set(stores).size).toBe(1);
  expect(stores[0].splitOutput).toBe(true);
  expect(save).toHaveBeenCalledTimes(4);
  expect(first.reflectPtys).toHaveBeenCalledTimes(1);
  expect(second.reflectPtys).toHaveBeenCalledTimes(1);
  expect(seen[seen.length - 1].remoteConsole).toBe(second.remoteConsole);
  await act(async () => root.unmount());
});
