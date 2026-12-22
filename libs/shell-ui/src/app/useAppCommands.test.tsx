// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import { isMac } from '../platform';
import type { ShellSession, Workspace } from '../types';
import { Dialog } from './Dialog';
import type { SessionViewPlugin } from './session-plugins/plugin';
import { isAppChromeShortcut, shortcutChords, type Chord, type ShortcutId } from './shortcuts';
import { StoryShellProviders, storyBackend } from './storyMocks';
import { useAppCommands, type AppCommandDeps } from './useAppCommands';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sessions: ShellSession[] = [
  { id: 's1', name: 'api', workspaceId: 'w1', cwd: '/code/api' } as ShellSession,
  { id: 's2', name: 'web', workspaceId: 'w1', cwd: '/code/web' } as ShellSession,
];
const workspaces: Workspace[] = [{ id: 'w1', name: 'Work' } as Workspace];

function makeDeps(patch: Partial<AppCommandDeps> = {}): AppCommandDeps {
  return {
    backend: storyBackend,
    copyText: vi.fn(),
    windowKeys: true,
    sessions,
    workspaces,
    session: sessions[0],
    selectedWorkspaceId: 'w1',
    activeView: null,
    railViews: [{ key: 'docker', title: 'Docker' }],
    plugins: [],
    pluginSettings: {},
    buildPluginApi: vi.fn(),
    updateWorkspace: vi.fn(),
    confirm: vi.fn(() => Promise.resolve(true)),
    runSessionCommand: vi.fn(() => false as const),
    openSession: vi.fn(),
    selectSession: vi.fn(),
    closeSession: vi.fn(),
    duplicateSession: vi.fn(),
    renameSession: vi.fn(),
    updateSession: vi.fn(),
    requestMoveSession: vi.fn(),
    tearOffSession: vi.fn(),
    turnIntoWorkspace: vi.fn(),
    openBrowser: vi.fn(),
    openIde: vi.fn(),
    openSubShell: vi.fn(),
    closeTab: vi.fn(),
    selectAdjacentSession: vi.fn(),
    selectAdjacentWorkspace: vi.fn(),
    selectAdjacentTab: vi.fn(),
    addWorkspace: vi.fn(),
    renameWorkspace: vi.fn(),
    saveWorkspaceSet: vi.fn(),
    loadWorkspaceSet: vi.fn(),
    openView: vi.fn(),
    openSettings: vi.fn(),
    togglePanel: vi.fn(),
    reloadWindow: vi.fn(),
    newWindow: vi.fn(),
    focusSessionView: vi.fn(() => true),
    ...patch,
  };
}

let root: Root | undefined;
let container: HTMLDivElement;
let api: ReturnType<typeof useAppCommands>;

/** The app around the hook: a terminal, a text field, a code editor, a button. */
function Harness({ deps, modal }: { deps: AppCommandDeps; modal?: boolean }) {
  api = useAppCommands(deps);
  return (
    <>
      <div className="xterm">
        <textarea data-where="terminal" />
      </div>
      <input data-where="field" />
      <div className="monaco-editor">
        <textarea data-where="editor" />
      </div>
      <button data-where="button">A button</button>
      {modal && (
        <Dialog label="Another dialog">
          <input data-where="dialog" />
        </Dialog>
      )}
      {api.ui}
    </>
  );
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  localStorage.clear();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
});

async function mount(deps: AppCommandDeps, modal?: boolean) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <StoryShellProviders>
        <Harness deps={deps} modal={modal} />
      </StoryShellProviders>,
    ),
  );
  // Settings load asynchronously.
  await act(async () => new Promise((r) => setTimeout(r, 0)));
}

const where = (name: string) => container.querySelector<HTMLElement>(`[data-where="${name}"]`)!;
const palette = () => container.querySelector('[data-testid="command-palette"]');
const paletteInput = () => palette()?.querySelector<HTMLInputElement>('input');
const rowTitles = () =>
  [...container.querySelectorAll('[role="option"]')].map((row) => row.querySelector('span.truncate')?.textContent);

const env = (windowKeys = true) => ({ mac: isMac, windowKeys });

/** The chord of a shortcut on the platform the tests run on. */
function chord(id: ShortcutId, index = 0, windowKeys = true): Chord {
  const found = shortcutChords(id, env(windowKeys))[index];
  if (!found) throw new Error(`${id} has no chord ${index} here`);
  return found;
}

async function pressChord(c: Chord, on: Element = document.body) {
  const event = new KeyboardEvent('keydown', {
    key: c.shift && c.key.length === 1 ? c.key.toUpperCase() : c.key,
    metaKey: !!c.meta,
    ctrlKey: !!c.ctrl,
    altKey: !!c.alt,
    shiftKey: !!c.shift,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => void on.dispatchEvent(event));
  return event;
}

async function focusAndPress(name: string, c: Chord) {
  const el = where(name);
  await act(async () => el.focus());
  return pressChord(c, el);
}

async function type(text: string) {
  const el = paletteInput()!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const enter = () =>
  act(async () => {
    paletteInput()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    // Close-session waits for the confirmation.
    await Promise.resolve();
  });

/** The main chord works everywhere; the soft one (Ctrl+K, ⌘K) only where its scope says. */
const everywhere = () => chord('palette.open', isMac ? 1 : 0);
const soft = () => chord('palette.open', isMac ? 0 : 1);

describe('the palette shortcut', () => {
  it('opens the palette from a terminal, a text field and the code editor, and takes the key', async () => {
    for (const from of ['terminal', 'field', 'editor', 'button']) {
      await mount(makeDeps());
      const event = await focusAndPress(from, everywhere());
      expect(palette(), from).not.toBeNull();
      expect(event.defaultPrevented, from).toBe(true);
      expect(document.activeElement, from).toBe(paletteInput());
      await act(async () => root!.unmount());
      root = undefined;
      container.remove();
    }
  });

  it('leaves Ctrl+K to the shell and to text fields; ⌘K only to the code editor', async () => {
    await mount(makeDeps());
    const blocked = isMac ? ['editor'] : ['terminal', 'field', 'editor'];
    for (const from of blocked) {
      const event = await focusAndPress(from, soft());
      expect(palette(), from).toBeNull();
      expect(event.defaultPrevented, from).toBe(false);
    }
    await focusAndPress('button', soft());
    expect(palette()).not.toBeNull();
  });

  it('closes the palette again with the same key', async () => {
    await mount(makeDeps());
    await focusAndPress('terminal', everywhere());
    expect(palette()).not.toBeNull();
    await pressChord(everywhere(), paletteInput()!);
    expect(palette()).toBeNull();
  });

  it('does not open over another dialog, and leaves the key to it', async () => {
    const deps = makeDeps();
    await mount(deps, true);
    const event = await focusAndPress('dialog', everywhere());
    expect(palette()).toBeNull();
    expect(event.defaultPrevented).toBe(false);
    // Nor does any other command run under a dialog.
    await focusAndPress('dialog', chord('session.new'));
    await focusAndPress('dialog', chord('tab.new'));
    expect(deps.openSession).not.toHaveBeenCalled();
    expect(deps.openSubShell).not.toHaveBeenCalled();
  });

  it('opens on the sessions with "search sessions", also from an open palette', async () => {
    await mount(makeDeps());
    await focusAndPress('terminal', chord('sessions.search'));
    expect(paletteInput()!.value).toBe('@');
    expect(rowTitles()).toEqual(['api', 'web']);
    await pressChord(everywhere(), paletteInput()!);
    await focusAndPress('terminal', everywhere());
    expect(paletteInput()!.value).toBe('');
    await pressChord(chord('sessions.search'), paletteInput()!);
    expect(paletteInput()!.value).toBe('@');
  });
});

describe('the command shortcuts', () => {
  it('open a session and a sub-shell tab from the terminal', async () => {
    const deps = makeDeps();
    await mount(deps);
    const event = await focusAndPress('terminal', chord('session.new'));
    expect(deps.openSession).toHaveBeenCalledWith('w1');
    expect(event.defaultPrevented).toBe(true);
    await focusAndPress('terminal', chord('tab.new'));
    expect(deps.openSubShell).toHaveBeenCalledWith('s1');
  });

  it('do not repeat while the key is held', async () => {
    const deps = makeDeps();
    await mount(deps);
    const c = chord('session.new');
    const event = new KeyboardEvent('keydown', {
      key: c.key.toUpperCase(),
      metaKey: !!c.meta,
      ctrlKey: !!c.ctrl,
      shiftKey: !!c.shift,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => void where('terminal').dispatchEvent(event));
    expect(deps.openSession).not.toHaveBeenCalled();
    // Still not the shell's: a held key must not start typing ^N.
    expect(event.defaultPrevented).toBe(true);
  });

  it('are the browser’s where the app does not own the window’s keys', async () => {
    const deps = makeDeps({ windowKeys: false });
    await mount(deps);
    for (const id of ['session.new', 'tab.new', 'tab.close', 'session.close', 'window.new'] as const) {
      const event = await focusAndPress('button', chord(id));
      expect(event.defaultPrevented, id).toBe(false);
    }
    expect(deps.openSession).not.toHaveBeenCalled();
    expect(deps.openSubShell).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.newWindow).not.toHaveBeenCalled();
    // The palette still opens.
    await focusAndPress('button', everywhere());
    expect(palette()).not.toBeNull();
  });

  it('tell terminals which keys to let through, for as long as the app is up', async () => {
    const c = chord('tab.new');
    const event = { key: c.key.toUpperCase(), metaKey: !!c.meta, ctrlKey: !!c.ctrl, altKey: !!c.alt, shiftKey: !!c.shift };
    expect(isAppChromeShortcut(event, isMac)).toBe(false);
    await mount(makeDeps());
    expect(isAppChromeShortcut(event, isMac)).toBe(true);
    await act(async () => root!.unmount());
    root = undefined;
    expect(isAppChromeShortcut(event, isMac)).toBe(false);
  });

  it('open a new window with its key, but not from a terminal on Linux and Windows', async () => {
    const deps = makeDeps();
    await mount(deps);
    await focusAndPress('terminal', chord('window.new'));
    expect(deps.newWindow).toHaveBeenCalledTimes(isMac ? 1 : 0);
    await focusAndPress('button', chord('window.new'));
    expect(deps.newWindow).toHaveBeenCalledTimes(isMac ? 2 : 1);
  });

  it('close the tab on screen, and nothing on the main tab', async () => {
    const deps = makeDeps();
    await mount(deps);
    await focusAndPress('terminal', chord('tab.close'));
    expect(deps.closeTab).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();

    await act(async () => root!.unmount());
    container.remove();
    const onTab = { ...sessions[0], activeTab: 'sh-1', editors: [{ id: 'sh-1', path: '', kind: 'shell' }] } as ShellSession;
    const withTab = makeDeps({ session: onTab, sessions: [onTab, sessions[1]] });
    await mount(withTab);
    await focusAndPress('terminal', chord('tab.close'));
    expect(withTab.closeTab).toHaveBeenCalledWith(onTab, 'sh-1');
  });
});

describe('closing a session by key', () => {
  it('closes an idle session through the app’s own close', async () => {
    const deps = makeDeps();
    await mount(deps);
    await focusAndPress('terminal', chord('session.close'));
    await act(async () => Promise.resolve());
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
  });

  it('asks first while a program runs, as the session menu does, and closes only on yes', async () => {
    const busy = { ...sessions[0], process: 'npm' } as ShellSession;
    let answer!: (ok: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const deps = makeDeps({ session: busy, sessions: [busy, sessions[1]], confirm });
    await mount(deps);

    await focusAndPress('terminal', chord('session.close'));
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]).toEqual([
      expect.objectContaining({ title: 'Close session?', message: expect.stringContaining('npm is still running') }),
    ]);
    expect(deps.closeSession).not.toHaveBeenCalled();
    await act(async () => answer(false));
    expect(deps.closeSession).not.toHaveBeenCalled();

    await focusAndPress('terminal', chord('session.close'));
    await act(async () => answer(true));
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
  });

  it('asks from the palette too', async () => {
    const busy = { ...sessions[0], process: 'vim' } as ShellSession;
    const confirm = vi.fn(() => Promise.resolve(false));
    const deps = makeDeps({ session: busy, sessions: [busy, sessions[1]], confirm });
    await mount(deps);
    await act(async () => api.openPalette());
    await type('close session');
    await enter();
    expect(confirm).toHaveBeenCalledOnce();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(palette()).toBeNull();
  });
});

describe('the palette in the app', () => {
  it('lists the table’s commands with their shortcuts, the rail views, the Settings pages and the themes', async () => {
    await mount(makeDeps());
    await act(async () => api.openPalette());
    const titles = rowTitles();
    for (const title of ['New session', 'Close session', 'New sub-shell tab', 'Docker', 'Keyboard shortcuts', 'Appearance', 'Reload window']) {
      expect(titles, title).toContain(title);
    }
    // The palette does not list itself.
    expect(titles).not.toContain('Open the command palette');
    const row = [...container.querySelectorAll('[role="option"]')].find((o) => o.textContent?.startsWith('New session'))!;
    expect(row.querySelector('kbd')?.textContent).toBe(api.shortcut('session.new'));
    // Every row once.
    const ids = [...container.querySelectorAll('[role="option"]')].map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('leaves out the window actions the platform does not have, and shows no key that is not bound', async () => {
    await mount(makeDeps({ windowKeys: false, newWindow: undefined, tearOffSession: undefined }));
    await act(async () => api.openPalette());
    expect(rowTitles()).not.toContain('New window');
    expect(rowTitles()).not.toContain('Move session to new window');
    const row = [...container.querySelectorAll('[role="option"]')].find((o) => o.textContent?.startsWith('New session'))!;
    expect(row.querySelector('kbd')).toBeNull();
    expect(api.shortcut('session.new')).toBeUndefined();
    expect(api.shortcut('palette.open')).toBeDefined();
  });

  it('runs the command picked, closes, and hands the focus to the session', async () => {
    const deps = makeDeps();
    await mount(deps);
    await focusAndPress('terminal', everywhere());
    await type('duplicate');
    await enter();
    expect(deps.duplicateSession).toHaveBeenCalledWith('s1');
    expect(palette()).toBeNull();
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    expect(deps.focusSessionView).toHaveBeenCalled();
  });

  it('remembers what was run and lists it first the next time', async () => {
    await mount(makeDeps());
    await act(async () => api.openPalette());
    await type('reload window');
    await enter();
    await act(async () => api.openPalette());
    expect(container.querySelector('[role="group"] > [role="presentation"]')?.textContent).toBe('Recently used');
    expect(rowTitles()[0]).toBe('Reload window');
    expect(JSON.parse(localStorage.getItem('axn-term:palette-recent')!)).toEqual(['window.reload']);
  });

  it('jumps to a session by name and makes it the only selection', async () => {
    const deps = makeDeps();
    await mount(deps);
    await act(async () => api.openPalette('@'));
    await type('@web');
    await enter();
    expect(deps.selectSession).toHaveBeenCalledWith('s2');
    expect(palette()).toBeNull();
  });

  it('opens Settings on the page picked', async () => {
    const deps = makeDeps();
    await mount(deps);
    await act(async () => api.openPalette());
    await type('keyboard shortcuts');
    await enter();
    expect(deps.openSettings).toHaveBeenCalledWith('shortcuts');
  });

  it('runs a built-in through the session’s command dispatch and types nothing', async () => {
    const write = vi.fn();
    const runSessionCommand = vi.fn(() => "echo 'axn-broadcast-add: marked'");
    const deps = makeDeps({ runSessionCommand, backend: { ...storyBackend, write } as SessionBackend });
    await mount(deps);
    await act(async () => api.openPalette());
    await type('add session to broadcast');
    await enter();
    expect(runSessionCommand).toHaveBeenCalledWith('s1', 'axn-broadcast-add');
    await act(async () => Promise.resolve());
    expect(write).not.toHaveBeenCalled();
  });

  it('offers what the plugins contribute for the session: menu rows and commands without an argument', async () => {
    const tag = vi.fn();
    const plugin = {
      id: 'tagging',
      title: 'Tags',
      sessionMenuItems: () => [{ label: 'Edit tags…', onClick: tag }],
      workspaceActions: () => [{ label: 'Colour workspace…', onClick: vi.fn() }],
      commands: ['axn-listed-only', { name: 'axn-tag-clear', run: () => false }, { name: 'axn-tag', takesArg: true, run: () => false }],
    } as unknown as SessionViewPlugin;
    const broken = {
      id: 'broken',
      title: 'Broken',
      sessionMenuItems: () => {
        throw new Error('boom');
      },
    } as unknown as SessionViewPlugin;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runSessionCommand = vi.fn(() => 'tag --clear');
    const write = vi.fn();
    const deps = makeDeps({
      plugins: [plugin, broken],
      buildPluginApi: vi.fn(() => ({}) as never),
      runSessionCommand,
      backend: { ...storyBackend, write } as SessionBackend,
    });
    await mount(deps);
    await act(async () => api.openPalette());
    const titles = rowTitles();
    expect(titles).toContain('Edit tags…');
    expect(titles).toContain('Colour workspace…');
    expect(titles).toContain('axn-tag-clear');
    // Needs an argument, or has no handler: typed in a terminal only.
    expect(titles).not.toContain('axn-tag');
    expect(titles).not.toContain('axn-listed-only');
    const header = [...container.querySelectorAll('[role="group"]')].find((g) => g.textContent?.includes('Edit tags…'));
    expect(header?.querySelector('[role="presentation"]')?.textContent).toBe('Tags');

    await type('edit tags');
    await enter();
    expect(tag).toHaveBeenCalledOnce();

    // A plugin command's answer is a line for the shell.
    await act(async () => api.openPalette());
    await type('axn-tag-clear');
    await enter();
    await act(async () => Promise.resolve());
    expect(runSessionCommand).toHaveBeenCalledWith('s1', 'axn-tag-clear');
    expect(write).toHaveBeenCalledWith('s1', 'tag --clear\r');
  });
});
