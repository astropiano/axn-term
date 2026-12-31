// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ShellApp } from './ShellApp';
import { editorDrafts } from './editorDrafts';
import { storyBackend, storyPlatform, storySessions } from './storyMocks';
import { dispatchSessionCommand } from './session-plugins/plugin';
import { registerSessionViewPlugin } from './session-plugins';
import { SettingsProvider } from '../SettingsProvider';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

async function mountApp(platform: ShellPlatform, backend = storyBackend) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SettingsProvider>
        <ShellApp
          backend={backend}
          services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
          platform={platform}
          fileReader={() => undefined}
        />
      </SettingsProvider>,
    ),
  );
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
});

it('gets from "Loading sessions…" to the loaded app without a hook-order crash', async () => {
  // Hold the state load so the first render is the loading screen.
  let release!: (state: WindowState | null) => void;
  const loadGate = new Promise<WindowState | null>((r) => (release = r));
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: { ...storyPlatform.stateStore, load: () => loadGate },
  };
  const errors: unknown[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args));

  await mountApp(platform);
  expect(container.textContent).toContain('Loading sessions…');

  await act(async () => {
    release(null);
    await loadGate;
  });

  expect(container.textContent).not.toContain('Loading sessions…');
  expect(container.textContent).not.toContain('unexpected error');
  expect(errors.map(String).join('\n')).not.toMatch(/Rendered more hooks|#310/);
});

it('says that the saved sessions could not be read and offers another try', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const load = vi.fn<() => Promise<unknown>>(() => Promise.reject('failed to read state.json'));
  await mountApp({ ...storyPlatform, stateStore: { ...storyPlatform.stateStore, load } });
  expect(container.textContent).toContain('Your saved sessions could not be read');
  expect(container.textContent).toContain('failed to read state.json');

  load.mockResolvedValue({
    id: 'main',
    workspaces: [{ id: 'w1', name: 'back again' }],
    sessions: storySessions,
  });
  const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
  await act(async () => retry.click());
  expect(container.textContent).toContain('back again');
});

it('toggles the settings dialog on the app menu event (Preferences…, ⌘,)', async () => {
  await mountApp(storyPlatform);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const dialog = () => container.ownerDocument.querySelector('.fixed.inset-0 h2');
  expect(dialog()).toBeNull();

  await act(async () => {
    window.dispatchEvent(new CustomEvent('axn:menu-settings'));
  });
  // The settings body is a lazy chunk — wait for it to resolve. On a busy
  // machine that import takes longer than waitFor's default second.
  await vi.waitFor(() => expect(dialog()?.textContent).toBe('Settings'), { timeout: 15_000 });

  // The same key closes it again — like the gear at the bottom of the rail.
  await act(async () => {
    window.dispatchEvent(new CustomEvent('axn:menu-settings'));
  });
  expect(dialog()).toBeNull();
}, 20_000);

it('keeps both sub-shell tabs when two are opened before a re-render', async () => {
  const session = { ...storySessions[0] };
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: {
      ...storyPlatform.stateStore,
      load: () =>
        Promise.resolve({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'ws' }],
          sessions: [session],
          selectedWorkspaceId: 'w1',
          selectedSessionId: session.id,
        }),
    },
  };
  await mountApp(platform);
  const tabCount = () => container.querySelectorAll('button[aria-label="Close tab"]').length;
  expect(tabCount()).toBe(0);

  // `axn-sh` opens a sub-shell tab synchronously; run it twice in one tick.
  await act(async () => {
    void dispatchSessionCommand(session.id, 'axn-sh');
    void dispatchSessionCommand(session.id, 'axn-sh');
  });

  expect(tabCount()).toBe(2);
});

it('keeps both plugin-hosted tabs when two are opened before a re-render', async () => {
  registerSessionViewPlugin({
    id: 'tab-test',
    title: 'Tab test',
    hostsTabs: true,
    renderRail: ({ toggleView }) => (
      <button type="button" data-testid="tab-test-rail" onClick={toggleView} />
    ),
    renderView: ({ openTab }) => (
      <button
        type="button"
        data-testid="tab-test-open"
        onClick={() => {
          openTab?.({ path: '/tmp/a.md', kind: 'preview' });
          openTab?.({ path: '/tmp/b.md', kind: 'preview' });
        }}
      />
    ),
  });
  const session = { ...storySessions[0] };
  await mountApp({
    ...storyPlatform,
    stateStore: {
      ...storyPlatform.stateStore,
      load: () =>
        Promise.resolve({
          id: 'main',
          workspaces: [{ id: 'w1', name: 'ws' }],
          sessions: [session],
          selectedWorkspaceId: 'w1',
          selectedSessionId: session.id,
        }),
    },
  });
  const click = (id: string) =>
    act(async () =>
      (container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click(),
    );
  await click('tab-test-rail');
  await click('tab-test-open');

  const tabs = container.querySelectorAll('[data-plugin-id="tab-test"][data-tab-id]');
  expect(tabs).toHaveLength(2);
});

it('says what to do when there is no session: the new-session action and the way to the palette', async () => {
  // An attach-only store never makes up a first session.
  const platform: ShellPlatform = {
    ...storyPlatform,
    windowShortcuts: true,
    stateStore: { ...storyPlatform.stateStore, attachOnly: true, load: () => Promise.resolve(null) },
  };
  await mountApp(platform);
  await act(async () => new Promise((r) => setTimeout(r, 0)));

  expect(container.textContent).toContain('No sessions yet');
  const newSession = container.querySelector<HTMLButtonElement>('[data-empty-action="new-session"]')!;
  expect(newSession.textContent).toBe('New session');
  // Its shortcut, and the palette's, as this platform writes them.
  const keys = [...container.querySelectorAll('kbd')].map((k) => k.textContent);
  expect(keys).toHaveLength(2);
  expect(newSession.getAttribute('aria-keyshortcuts')).toMatch(/Shift\+(Meta\+)?N$/);
  expect(container.textContent).toContain('Every action is in the command palette');

  // The palette opens from here, from the rail, and with its key.
  const palette = () => document.querySelector('[data-testid="command-palette"]');
  const allCommands = [...container.querySelectorAll('button')].find((b) => b.textContent === 'All commands')!;
  await act(async () => allCommands.click());
  expect(palette()).not.toBeNull();
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  expect(palette()).toBeNull();
  const rail = container.querySelector<HTMLButtonElement>('button[aria-label^="Command palette"]');
  expect(rail).not.toBeNull();
  await act(async () => rail!.click());
  expect(palette()).not.toBeNull();
});

it('shows no shortcut for an action the browser keeps the key of', async () => {
  const platform: ShellPlatform = {
    ...storyPlatform,
    stateStore: { ...storyPlatform.stateStore, attachOnly: true, load: () => Promise.resolve(null) },
  };
  await mountApp(platform);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const newSession = container.querySelector<HTMLButtonElement>('[data-empty-action="new-session"]')!;
  expect(newSession.hasAttribute('aria-keyshortcuts')).toBe(false);
  // Only the palette's key is left.
  expect(container.querySelectorAll('kbd')).toHaveLength(1);
});

it('keeps the last folder a Windows shell reported when an earlier check answers last', async () => {
  registerSessionViewPlugin({
    id: 'cwd-test',
    title: 'Cwd test',
    renderRail: ({ sessions }) => <span data-testid="cwd-test">{sessions[0]?.cwd}</span>,
  });
  const session = { ...storySessions[0], shell: 'pwsh.exe', cwd: 'C:\\start' };
  const outputs = new Set<(bytes: Uint8Array) => void>();
  const answer = new Map<string, () => void>();
  await mountApp(
    {
      ...storyPlatform,
      stateStore: {
        ...storyPlatform.stateStore,
        load: () =>
          Promise.resolve({
            id: 'main',
            workspaces: [{ id: 'w1', name: 'ws' }],
            sessions: [session],
            selectedWorkspaceId: 'w1',
            selectedSessionId: session.id,
          }),
      },
    },
    {
      ...storyBackend,
      onOutput: (_id, cb) => {
        outputs.add(cb);
        return () => outputs.delete(cb);
      },
      statPath: (_id, _cwd, path) =>
        new Promise((r) => answer.set(path, () => r({ path, isDir: true, isFile: false }))),
    },
  );
  const cwd = () => container.querySelector('[data-testid="cwd-test"]')?.textContent;
  for (const dir of ['C:\\slow', 'C:\\fast']) {
    outputs.forEach((cb) => cb(new TextEncoder().encode(`\x1b]0;${dir}\x07`)));
  }
  await vi.waitFor(() => expect(answer.has('C:\\fast')).toBe(true));

  await act(async () => answer.get('C:\\fast')!());
  expect(cwd()).toBe('C:\\fast');
  await act(async () => answer.get('C:\\slow')!());
  expect(cwd()).toBe('C:\\fast');
});

it('asks before a reload drops unsaved text, and only then', async () => {
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
  await mountApp(storyPlatform);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const press = () =>
    act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
  const dialog = () => document.querySelector('[data-testid="plugin-confirm"]');
  const click = (label: string) =>
    act(async () => {
      [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
  const draft = { host: '', path: '/notes.txt', text: 'typed', base: '' };

  editorDrafts.set(draft);
  try {
    await press();
    expect(dialog()?.textContent).toContain('/notes.txt');
    expect(reload).not.toHaveBeenCalled();
    await click('Cancel');
    expect(dialog()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    expect(editorDrafts.get(draft)?.text).toBe('typed');

    await press();
    await click('Discard and reload');
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    editorDrafts.drop(draft);
  }

  await press();
  expect(dialog()).toBeNull();
  expect(reload).toHaveBeenCalledTimes(2);
});
