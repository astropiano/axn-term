import { describe, expect, it, vi } from 'vitest';
import type { ShellSession, Workspace } from '../types';
import { BUILTIN_COMMAND_NAMES } from './builtinCommands';
import {
  APP_COMMANDS,
  COMMAND_GROUPS,
  availableCommands,
  commandForShortcut,
  pluginCommands,
  settingsCommands,
  themeCommands,
  viewCommands,
  type AppCommand,
  type CommandContext,
} from './commands';
import { APP_SHORTCUTS, COMMAND_SHORTCUTS, shortcutTitle } from './shortcuts';

const session = (patch: Partial<ShellSession> = {}): ShellSession =>
  ({ id: 's1', name: 'api', workspaceId: 'w1', cwd: '/code/api', ...patch }) as ShellSession;
const workspace: Workspace = { id: 'w1', name: 'Work' } as Workspace;

/** An app with one session on screen; every action is a spy. */
function app(patch: Partial<CommandContext> = {}): CommandContext {
  const s = session();
  return {
    env: { mac: false, windowKeys: true },
    sessions: [s, session({ id: 's2', name: 'web' })],
    workspaces: [workspace, { id: 'w2', name: 'Play' } as Workspace],
    session: s,
    workspace,
    activeView: null,
    themeMode: 'auto',
    openPalette: vi.fn(),
    newSession: vi.fn(),
    selectSession: vi.fn(),
    closeSession: vi.fn(),
    duplicateSession: vi.fn(),
    renameSession: vi.fn(),
    editSummary: vi.fn(),
    moveSessionToWorkspace: vi.fn(),
    moveSessionToNewWindow: vi.fn(),
    turnIntoWorkspace: vi.fn(),
    browseFolder: vi.fn(),
    openIde: vi.fn(),
    copyPath: vi.fn(),
    selectAdjacentSession: vi.fn(),
    newSubShell: vi.fn(),
    closeTab: vi.fn(),
    selectAdjacentTab: vi.fn(),
    addWorkspace: vi.fn(),
    renameWorkspace: vi.fn(),
    selectAdjacentWorkspace: vi.fn(),
    saveWorkspaceSet: vi.fn(),
    loadWorkspaceSet: vi.fn(),
    openView: vi.fn(),
    openSettings: vi.fn(),
    setThemeMode: vi.fn(),
    setTheme: vi.fn(),
    togglePanel: vi.fn(),
    reloadWindow: vi.fn(),
    newWindow: vi.fn(),
    runBuiltin: vi.fn(),
    ...patch,
  };
}

const command = (id: string, list: AppCommand[] = APP_COMMANDS) => {
  const found = list.find((c) => c.id === id);
  if (!found) throw new Error(`no command ${id}`);
  return found;
};

describe('the command table', () => {
  it('has unique ids', () => {
    const ids = APP_COMMANDS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names every command and puts it in a known group', () => {
    const groups = new Set(COMMAND_GROUPS.map((g) => g.id));
    for (const c of APP_COMMANDS) {
      const title = typeof c.title === 'string' ? c.title : (c.title.message ?? c.title.id);
      expect(title, c.id).toBeTruthy();
      expect(groups.has(c.group), c.id).toBe(true);
    }
  });

  it('binds each shortcut to one command at most, and only shortcuts of the table', () => {
    const table = new Set(APP_SHORTCUTS.map((s) => s.id));
    const bound = APP_COMMANDS.flatMap((c) => (c.shortcut ? [c.shortcut] : []));
    expect(new Set(bound).size).toBe(bound.length);
    for (const id of bound) expect(table.has(id), id).toBe(true);
  });

  it('calls a command with a shortcut what the shortcut table calls it', () => {
    for (const c of APP_COMMANDS) {
      if (c.shortcut) expect(c.title, c.id).toBe(shortcutTitle(c.shortcut));
    }
  });

  it('has a command behind every shortcut the registry handles', () => {
    for (const id of COMMAND_SHORTCUTS) expect(commandForShortcut(id), id).toBeDefined();
  });

  it('runs only built-in axn-* commands that exist', () => {
    const words = APP_COMMANDS.flatMap((c) => (c.builtin ? [c.builtin] : []));
    expect(words.length).toBeGreaterThan(0);
    for (const word of words) expect(BUILTIN_COMMAND_NAMES, word).toContain(word);
  });

  it('lists the palette’s own shortcut as a key only, not as a row', () => {
    expect(command('palette.open').unlisted).toBe(true);
  });
});

describe('what the commands do', () => {
  it('calls the app for the session on screen', () => {
    const a = app();
    command('session.new').run(a);
    command('session.duplicate').run(a);
    command('session.close').run(a);
    command('tab.new').run(a);
    command('session.search').run(a);
    command('session.moveUp').run(a);
    expect(a.newSession).toHaveBeenCalledOnce();
    expect(a.duplicateSession).toHaveBeenCalledWith('s1');
    expect(a.closeSession).toHaveBeenCalledWith('s1');
    expect(a.newSubShell).toHaveBeenCalledWith('s1');
    expect(a.openPalette).toHaveBeenCalledWith('@');
    expect(a.runBuiltin).toHaveBeenCalledWith('s1', 'axn-session-up');
  });

  it('renames with the text typed', () => {
    const a = app();
    const rename = command('session.rename');
    expect(rename.input?.initial?.(a)).toBe('api');
    rename.run(a, 'backend');
    expect(a.renameSession).toHaveBeenCalledWith('s1', 'backend');
    command('workspace.rename').run(a, 'Office');
    expect(a.renameWorkspace).toHaveBeenCalledWith('w1', 'Office');
  });

  it('is not runnable without a session where it needs one', () => {
    const none = app({ session: undefined });
    for (const id of ['session.close', 'session.rename', 'session.duplicate', 'tab.new', 'tab.close', 'session.moveUp']) {
      expect(command(id).enabled?.(none), id).toBe(false);
    }
    expect(command('session.new').enabled?.(none) ?? true).toBe(true);
    // Running one anyway does nothing.
    command('session.close').run(none);
    expect(none.closeSession).not.toHaveBeenCalled();
  });

  it('closes a tab only where there is one to close: the main tab is the session', () => {
    const onMain = app();
    expect(command('tab.close').enabled?.(onMain)).toBe(false);
    command('tab.close').run(onMain);
    expect(onMain.closeTab).not.toHaveBeenCalled();

    const onSub = app({ session: session({ activeTab: 'sh-1', editors: [{ id: 'sh-1', path: '', kind: 'shell' }] }) });
    expect(command('tab.close').enabled?.(onSub)).toBe(true);
    command('tab.close').run(onSub);
    expect(onSub.closeTab).toHaveBeenCalledWith('s1', 'sh-1');
  });

  it('leaves out what the platform cannot do', () => {
    const web = app({ newWindow: undefined, moveSessionToNewWindow: undefined, copyPath: undefined });
    const ids = availableCommands(web).map((c) => c.id);
    expect(ids).not.toContain('window.new');
    expect(ids).not.toContain('session.moveToWindow');
    expect(ids).not.toContain('session.copyPath');
    expect(availableCommands(app()).map((c) => c.id)).toContain('window.new');
  });

  it('switches the mode and marks the one in use as not runnable', () => {
    const a = app({ themeMode: 'dark' });
    expect(command('theme.dark').enabled?.(a)).toBe(false);
    command('theme.light').run(a);
    expect(a.setThemeMode).toHaveBeenCalledWith('light');
  });
});

describe('contributed commands', () => {
  it('offers each rail view, the one on screen dimmed', () => {
    const list = viewCommands([
      { key: 'docker', title: 'Docker' },
      { key: 'gh-pr/mine', title: 'My pull requests' },
    ]);
    const a = app({ activeView: 'docker' });
    expect(list.map((c) => c.title)).toEqual(['Docker', 'My pull requests']);
    expect(list[0].enabled?.(a)).toBe(false);
    list[1].run(a);
    expect(a.openView).toHaveBeenCalledWith('gh-pr/mine');
  });

  it('opens Settings on a page', () => {
    const a = app();
    const [page] = settingsCommands([{ id: 'shortcuts', label: 'Keyboard shortcuts' }]);
    page.run(a);
    expect(a.openSettings).toHaveBeenCalledWith('shortcuts');
  });

  it('picks a theme for its mode', () => {
    const a = app();
    const list = themeCommands([
      { id: 'axn-light', name: 'Axn Light', mode: 'light' },
      { id: 'dracula', name: 'Dracula', mode: 'dark' },
    ]);
    expect(list.map((c) => c.group)).toEqual(['lightThemes', 'darkThemes']);
    list[1].run(a);
    expect(a.setTheme).toHaveBeenCalledWith('dark', 'dracula');
  });

  it('lists a plugin’s rows under the plugin’s name, each once', () => {
    const tag = vi.fn();
    const list = pluginCommands([
      { pluginId: 'tagging', pluginTitle: 'Tags', kind: 'menu', label: 'Edit tags…', run: tag },
      { pluginId: 'tagging', pluginTitle: 'Tags', kind: 'menu', label: 'Edit tags…', run: vi.fn() },
      { pluginId: 'claude', pluginTitle: 'Claude', kind: 'command', label: 'axn-claude-resume', run: vi.fn() },
    ]);
    expect(list.map((c) => [c.groupLabel, c.title])).toEqual([
      ['Tags', 'Edit tags…'],
      ['Claude', 'axn-claude-resume'],
    ]);
    list[0].run(app());
    expect(tag).toHaveBeenCalledOnce();
  });

  it('keeps every id unique across the table and the contributions', () => {
    const all = availableCommands(app(), [
      ...viewCommands([{ key: 'docker', title: 'Docker' }]),
      ...settingsCommands([{ id: 'general', label: 'General' }]),
      ...themeCommands([{ id: 'a', name: 'A', mode: 'light' }, { id: 'a', name: 'A', mode: 'dark' }]),
    ]);
    const ids = all.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
