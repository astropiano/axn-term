import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import type { ThemeMode } from '../themes';
import { shownTab, type ShellSession, type Workspace } from '../types';
import { shortcutTitle, type ShortcutEnv, type ShortcutId } from './shortcuts';

/**
 * The command registry: every action of the app that needs no pointer, one
 * entry each. The command palette lists them, the shortcut handler
 * (`useAppCommands`) runs the ones bound to a key, and the Settings page
 * "Keyboard shortcuts" reads the same shortcut table (`shortcuts.ts`).
 *
 * A command holds no logic of its own: `run` calls into `CommandContext`,
 * which ShellApp fills with the very callbacks its menus and buttons use.
 * To add an action, add an entry here — and a `CommandContext` method only
 * if the app does not have one for it yet.
 */

export type CommandGroup =
  | 'sessions'
  | 'tabs'
  | 'workspaces'
  | 'views'
  | 'settings'
  | 'appearance'
  | 'lightThemes'
  | 'darkThemes'
  | 'window'
  | 'plugins';

/** The palette's headers, in the order the groups are listed without a query. */
export const COMMAND_GROUPS: { id: CommandGroup; title: MessageDescriptor }[] = [
  { id: 'sessions', title: msg`Sessions` },
  { id: 'tabs', title: msg`Tabs` },
  { id: 'workspaces', title: msg`Workspaces` },
  { id: 'views', title: msg`Views` },
  { id: 'window', title: msg`Window` },
  { id: 'settings', title: msg`Settings` },
  { id: 'appearance', title: msg`Appearance` },
  { id: 'lightThemes', title: msg`Light themes` },
  { id: 'darkThemes', title: msg`Dark themes` },
  { id: 'plugins', title: msg`Plugins` },
];

/** A view of the rail, as the palette offers it. */
export interface CommandView {
  key: string;
  title: string;
}

/** What the app is showing and what it can do — everything a command may use. */
export interface CommandContext {
  env: ShortcutEnv;
  sessions: readonly ShellSession[];
  workspaces: readonly Workspace[];
  /** The session on screen. None while a view of the rail covers it, or without a selection. */
  session?: ShellSession;
  /** That session's workspace, else the selected one. */
  workspace?: Workspace;
  /** The key of the rail view on screen, or null on a session. */
  activeView: string | null;
  themeMode: ThemeMode;

  /** Open the palette, the field holding `query` (`@` lists the sessions). */
  openPalette(query?: string): void;

  newSession(): void;
  selectSession(id: string): void;
  /** Asks first where closing ends a running program or a session on another device. */
  closeSession(id: string): void;
  duplicateSession(id: string): void;
  /** An empty name goes back to the one the running program reports. */
  renameSession(id: string, name: string): void;
  editSummary(id: string): void;
  /** Opens the workspace picker. */
  moveSessionToWorkspace(id: string): void;
  /** Absent where the app cannot open windows. */
  moveSessionToNewWindow?(id: string): void;
  turnIntoWorkspace(id: string): void;
  browseFolder(id: string): void;
  openIde(id: string): void;
  /** Absent where the backend cannot tell a shell's folder. */
  copyPath?(id: string): void;
  selectAdjacentSession(direction: -1 | 1): void;

  newSubShell(sessionId: string): void;
  /** Asks first where the tab holds unsaved changes. */
  closeTab(sessionId: string, tabId: string): void;
  selectAdjacentTab(direction: -1 | 1): void;

  addWorkspace(): void;
  renameWorkspace(id: string, name: string): void;
  selectAdjacentWorkspace(direction: -1 | 1): void;
  saveWorkspaceSet(): void;
  loadWorkspaceSet(): void;

  /** A rail view by key; null returns to the session. */
  openView(key: string | null): void;
  /** Settings, on `page` when given. */
  openSettings(page?: string): void;
  setThemeMode(mode: ThemeMode): void;
  /** Pick the theme of one mode and show that mode. */
  setTheme(mode: 'light' | 'dark', id: string): void;

  togglePanel(): void;
  reloadWindow(): void;
  /** Absent where the app cannot open windows (a browser tab). */
  newWindow?(): void;

  /**
   * Run a built-in `axn-*` line for a session, as if it had been typed in
   * its terminal — through the same dispatch, without typing anything.
   */
  runBuiltin(sessionId: string, line: string): void;
}

/** A command that asks for a line of text before it runs (a new name). */
export interface CommandInput {
  placeholder: MessageDescriptor;
  /** What the field holds to start with. */
  initial?: (app: CommandContext) => string;
  /** The row that runs it, for the text typed so far. */
  submit: (text: string) => MessageDescriptor;
}

export interface AppCommand {
  /** Stable and unique: also what "recently used" remembers. */
  id: string;
  /** A fixed command's name is a message; one made from data (a theme, a plugin's row) brings its text. */
  title: MessageDescriptor | string;
  group: CommandGroup;
  /** The header to list it under instead of the group's own — a plugin's name. */
  groupLabel?: string;
  /** Its key binding, an entry of the shortcut table. */
  shortcut?: ShortcutId;
  /** The `axn-*` word it runs: shown next to the title, so the typed form is learned too. */
  builtin?: string;
  /** Words to find it by that the title does not contain. */
  keywords?: string;
  /** Offered at all? Default: yes. An action the platform lacks is left out. */
  when?: (app: CommandContext) => boolean;
  /** Runnable now? Default: yes. Otherwise it is listed, dimmed. */
  enabled?: (app: CommandContext) => boolean;
  /** Not a row of the palette: reached by its key only. */
  unlisted?: boolean;
  input?: CommandInput;
  /** `text`: what was typed, for a command with `input`. */
  run: (app: CommandContext, text?: string) => void;
}

const hasSession = (app: CommandContext) => app.session !== undefined;
const hasWorkspace = (app: CommandContext) => app.workspace !== undefined;
const activeTabOf = (app: CommandContext) => (app.session ? shownTab(app.session) : 'shell');
const subShells = (session: ShellSession | undefined) => (session?.editors ?? []).filter((e) => e.kind === 'shell');

/** A command that runs a built-in `axn-*` line for the session on screen. */
function builtin(
  id: string,
  title: MessageDescriptor,
  group: CommandGroup,
  line: string,
  more: Partial<AppCommand> = {},
): AppCommand {
  return {
    id,
    title,
    group,
    builtin: line.split(' ')[0],
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.runBuiltin(app.session.id, line);
    },
    ...more,
  };
}

export const APP_COMMANDS: AppCommand[] = [
  // ---- Sessions ----------------------------------------------------------
  {
    id: 'session.new',
    title: shortcutTitle('session.new'),
    group: 'sessions',
    shortcut: 'session.new',
    keywords: 'terminal shell open create add',
    run: (app) => app.newSession(),
  },
  {
    id: 'session.search',
    title: shortcutTitle('sessions.search'),
    group: 'sessions',
    shortcut: 'sessions.search',
    keywords: 'find go to jump switch',
    enabled: (app) => app.sessions.length > 0,
    run: (app) => app.openPalette('@'),
  },
  {
    id: 'session.rename',
    title: shortcutTitle('session.rename'),
    group: 'sessions',
    shortcut: 'session.rename',
    keywords: 'name title',
    enabled: hasSession,
    input: {
      placeholder: msg`New name for the session`,
      initial: (app) => app.session?.name ?? '',
      submit: (text) => msg`Rename to “${text}”`,
    },
    run: (app, text) => {
      if (app.session && text) app.renameSession(app.session.id, text);
    },
  },
  {
    id: 'session.resetName',
    title: msg`Reset session name to the process name`,
    group: 'sessions',
    enabled: (app) => !!app.session?.customName,
    run: (app) => {
      if (app.session) app.renameSession(app.session.id, '');
    },
  },
  {
    id: 'session.editSummary',
    title: msg`Edit session summary…`,
    group: 'sessions',
    keywords: 'description note',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.editSummary(app.session.id);
    },
  },
  {
    id: 'session.duplicate',
    title: msg`Duplicate session`,
    group: 'sessions',
    keywords: 'copy clone',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.duplicateSession(app.session.id);
    },
  },
  {
    id: 'session.move',
    title: msg`Move session to workspace…`,
    group: 'sessions',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.moveSessionToWorkspace(app.session.id);
    },
  },
  {
    id: 'session.moveToWindow',
    title: msg`Move session to new window`,
    group: 'sessions',
    keywords: 'tear off detach',
    when: (app) => app.moveSessionToNewWindow !== undefined,
    // The window's only session has nowhere to leave an empty window for.
    enabled: (app) => hasSession(app) && app.sessions.length > 1,
    run: (app) => {
      if (app.session) app.moveSessionToNewWindow?.(app.session.id);
    },
  },
  {
    id: 'session.turnIntoWorkspace',
    title: msg`Turn session into workspace`,
    group: 'sessions',
    // As in the session menu: only with sub-shell tabs to turn into sessions.
    enabled: (app) => subShells(app.session).length > 0,
    run: (app) => {
      if (app.session) app.turnIntoWorkspace(app.session.id);
    },
  },
  builtin('session.moveUp', msg`Move session up`, 'sessions', 'axn-session-up', { keywords: 'reorder' }),
  builtin('session.moveDown', msg`Move session down`, 'sessions', 'axn-session-down', { keywords: 'reorder' }),
  {
    id: 'session.browse',
    title: msg`Browse session folder`,
    group: 'sessions',
    keywords: 'files directory explorer',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.browseFolder(app.session.id);
    },
  },
  {
    id: 'session.ide',
    title: msg`Open IDE view`,
    group: 'sessions',
    keywords: 'editor files tree code',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.openIde(app.session.id);
    },
  },
  {
    id: 'session.copyPath',
    title: msg`Copy session path`,
    group: 'sessions',
    keywords: 'folder directory cwd clipboard',
    when: (app) => app.copyPath !== undefined,
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.copyPath?.(app.session.id);
    },
  },
  builtin('broadcast.add', msg`Add session to broadcast`, 'sessions', 'axn-broadcast-add', {
    keywords: 'mark fan out type into several',
  }),
  builtin('broadcast.remove', msg`Remove session from broadcast`, 'sessions', 'axn-broadcast-rm', {
    keywords: 'unmark',
  }),
  builtin('broadcast.clear', msg`Clear broadcast`, 'sessions', 'axn-broadcast-clear', { keywords: 'unmark all' }),
  {
    id: 'session.next',
    title: shortcutTitle('session.next'),
    group: 'sessions',
    shortcut: 'session.next',
    enabled: (app) => app.sessions.length > 1,
    run: (app) => app.selectAdjacentSession(1),
  },
  {
    id: 'session.previous',
    title: shortcutTitle('session.previous'),
    group: 'sessions',
    shortcut: 'session.previous',
    enabled: (app) => app.sessions.length > 1,
    run: (app) => app.selectAdjacentSession(-1),
  },
  {
    id: 'session.close',
    title: shortcutTitle('session.close'),
    group: 'sessions',
    shortcut: 'session.close',
    keywords: 'end quit kill exit',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.closeSession(app.session.id);
    },
  },

  // ---- Tabs --------------------------------------------------------------
  {
    id: 'tab.new',
    title: shortcutTitle('tab.new'),
    group: 'tabs',
    shortcut: 'tab.new',
    keywords: 'terminal shell split',
    enabled: hasSession,
    run: (app) => {
      if (app.session) app.newSubShell(app.session.id);
    },
  },
  builtin('tab.shell', msg`Show the session's main tab`, 'tabs', 'axn-focus shell', { keywords: 'terminal first' }),
  {
    id: 'tab.next',
    title: shortcutTitle('tab.next'),
    group: 'tabs',
    shortcut: 'tab.next',
    run: (app) => app.selectAdjacentTab(1),
  },
  {
    id: 'tab.previous',
    title: shortcutTitle('tab.previous'),
    group: 'tabs',
    shortcut: 'tab.previous',
    run: (app) => app.selectAdjacentTab(-1),
  },
  {
    id: 'tab.close',
    title: shortcutTitle('tab.close'),
    group: 'tabs',
    shortcut: 'tab.close',
    // The main tab is the session: closing that is "Close session".
    enabled: (app) => hasSession(app) && activeTabOf(app) !== 'shell',
    run: (app) => {
      if (app.session && activeTabOf(app) !== 'shell') app.closeTab(app.session.id, activeTabOf(app));
    },
  },

  // ---- Workspaces --------------------------------------------------------
  {
    id: 'workspace.new',
    title: msg`New workspace`,
    group: 'workspaces',
    keywords: 'add create group',
    run: (app) => app.addWorkspace(),
  },
  {
    id: 'workspace.rename',
    title: msg`Rename workspace`,
    group: 'workspaces',
    enabled: hasWorkspace,
    input: {
      placeholder: msg`New name for the workspace`,
      initial: (app) => app.workspace?.name ?? '',
      submit: (text) => msg`Rename to “${text}”`,
    },
    run: (app, text) => {
      if (app.workspace && text) app.renameWorkspace(app.workspace.id, text);
    },
  },
  builtin('workspace.moveUp', msg`Move workspace up`, 'workspaces', 'axn-workspace-up', { keywords: 'reorder' }),
  builtin('workspace.moveDown', msg`Move workspace down`, 'workspaces', 'axn-workspace-down', {
    keywords: 'reorder',
  }),
  {
    id: 'workspace.next',
    title: shortcutTitle('workspace.next'),
    group: 'workspaces',
    shortcut: 'workspace.next',
    enabled: (app) => app.workspaces.length > 1,
    run: (app) => app.selectAdjacentWorkspace(1),
  },
  {
    id: 'workspace.previous',
    title: shortcutTitle('workspace.previous'),
    group: 'workspaces',
    shortcut: 'workspace.previous',
    enabled: (app) => app.workspaces.length > 1,
    run: (app) => app.selectAdjacentWorkspace(-1),
  },
  {
    id: 'workspace.saveSet',
    title: msg`Save workspace set`,
    group: 'workspaces',
    keywords: 'export file',
    run: (app) => app.saveWorkspaceSet(),
  },
  {
    id: 'workspace.loadSet',
    title: msg`Load workspace set`,
    group: 'workspaces',
    keywords: 'import open file',
    run: (app) => app.loadWorkspaceSet(),
  },

  // ---- Views -------------------------------------------------------------
  {
    id: 'view.session',
    title: msg`Back to the session`,
    group: 'views',
    keywords: 'terminal close view',
    enabled: (app) => app.activeView !== null,
    run: (app) => app.openView(null),
  },

  // ---- Window ------------------------------------------------------------
  {
    id: 'palette.open',
    title: shortcutTitle('palette.open'),
    group: 'window',
    shortcut: 'palette.open',
    unlisted: true,
    run: (app) => app.openPalette(),
  },
  {
    id: 'panel.toggle',
    title: shortcutTitle('panel.toggle'),
    group: 'window',
    shortcut: 'panel.toggle',
    run: (app) => app.togglePanel(),
  },
  {
    id: 'window.new',
    title: shortcutTitle('window.new'),
    group: 'window',
    shortcut: 'window.new',
    when: (app) => app.newWindow !== undefined,
    run: (app) => app.newWindow?.(),
  },
  {
    id: 'window.reload',
    title: shortcutTitle('window.reload'),
    group: 'window',
    shortcut: 'window.reload',
    run: (app) => app.reloadWindow(),
  },

  // ---- Settings ----------------------------------------------------------
  {
    id: 'settings.open',
    title: shortcutTitle('settings.open'),
    group: 'settings',
    shortcut: 'settings.open',
    keywords: 'preferences options configuration',
    run: (app) => app.openSettings(),
  },

  // ---- Appearance --------------------------------------------------------
  {
    id: 'theme.auto',
    title: msg`Follow the system's light or dark mode`,
    group: 'appearance',
    keywords: 'theme automatic',
    enabled: (app) => app.themeMode !== 'auto',
    run: (app) => app.setThemeMode('auto'),
  },
  {
    id: 'theme.light',
    title: msg`Switch to light mode`,
    group: 'appearance',
    keywords: 'theme bright day',
    enabled: (app) => app.themeMode !== 'light',
    run: (app) => app.setThemeMode('light'),
  },
  {
    id: 'theme.dark',
    title: msg`Switch to dark mode`,
    group: 'appearance',
    keywords: 'theme night',
    enabled: (app) => app.themeMode !== 'dark',
    run: (app) => app.setThemeMode('dark'),
  },
];

/** One command per view of the rail, in rail order. */
export function viewCommands(views: readonly CommandView[]): AppCommand[] {
  return views.map((view) => ({
    id: `view.open:${view.key}`,
    title: view.title,
    group: 'views',
    enabled: (app) => app.activeView !== view.key,
    run: (app) => app.openView(view.key),
  }));
}

/** One command per Settings page. */
export function settingsCommands(pages: readonly { id: string; label: string }[]): AppCommand[] {
  return pages.map((page) => ({
    id: `settings.page:${page.id}`,
    title: page.label,
    group: 'settings',
    keywords: 'preferences options',
    run: (app) => app.openSettings(page.id),
  }));
}

/** One command per installed theme. */
export function themeCommands(
  themes: readonly { id: string; name: string; mode: 'light' | 'dark' }[],
): AppCommand[] {
  return themes.map((theme) => ({
    id: `theme.use:${theme.mode}:${theme.id}`,
    title: theme.name,
    group: theme.mode === 'light' ? 'lightThemes' : 'darkThemes',
    keywords: 'theme colour color scheme',
    run: (app) => app.setTheme(theme.mode, theme.id),
  }));
}

/** A row a plugin contributes: a menu item of the session or its workspace, or a hidden command. */
export interface PluginAction {
  pluginId: string;
  pluginTitle: string;
  /** `menu`: a row of the session or workspace menu; `command`: an `axn-*` command of the plugin. */
  kind: 'menu' | 'command';
  label: string;
  run: () => void;
}

/** The plugins' rows, each plugin under its own name. */
export function pluginCommands(actions: readonly PluginAction[]): AppCommand[] {
  const seen = new Set<string>();
  return actions.flatMap((action) => {
    const id = `plugin:${action.pluginId}:${action.kind}:${action.label}`;
    // Two rows with one label (a session row and a workspace row): the first stands.
    if (seen.has(id)) return [];
    seen.add(id);
    return [
      {
        id,
        title: action.label,
        group: 'plugins' as const,
        groupLabel: action.pluginTitle,
        run: () => action.run(),
      },
    ];
  });
}

/** The commands on offer right now: the table plus what the app contributes, minus what it cannot do. */
export function availableCommands(app: CommandContext, contributed: readonly AppCommand[] = []): AppCommand[] {
  return [...APP_COMMANDS, ...contributed].filter((command) => !command.when || command.when(app));
}

/** The command bound to a shortcut of the table. */
export function commandForShortcut(id: ShortcutId): AppCommand | undefined {
  return APP_COMMANDS.find((command) => command.shortcut === id);
}
