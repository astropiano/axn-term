import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MessageDescriptor } from '@lingui/core';
import { useLingui } from '@lingui/react/macro';
import type { SessionBackend } from '@axn-term/session-backend';
import { isMac } from '../platform';
import { parseEchoReply } from '../shellQuote';
import { useSettings } from '../SettingsProvider';
import { terminalInput } from '../terminalRegistry';
import { getEffectiveMode } from '../themes';
import { ptyIdOf, sessionDisplayName, type ShellSession, type Workspace } from '../types';
import { broadcastSet } from './broadcastSet';
import { CommandPalette, SESSION_PREFIX, type PaletteCommand, type PaletteSession } from './CommandPalette';
import {
  availableCommands,
  COMMAND_GROUPS,
  commandForShortcut,
  pluginCommands as pluginActionCommands,
  settingsCommands,
  themeCommands,
  viewCommands,
  type AppCommand,
  type CommandContext,
  type CommandView,
  type PluginAction,
} from './commands';
import { recentAfter } from './commandSearch';
import { EditSessionSummaryModal } from './EditSessionSummaryModal';
import {
  pluginCommands as declaredCommands,
  type PluginApi,
  type PluginConfirmRequest,
  type SessionViewContext,
  type SessionViewPlugin,
} from './session-plugins/plugin';
import { SETTINGS_PAGES, type SettingsPage } from './settings/pages';
import { useThemeChoice } from './settings/ThemeControl';
import {
  COMMAND_SHORTCUTS,
  isTextEntryTarget,
  registerShortcutEnv,
  shortcutAria,
  shortcutLabel,
  shortcutLabels,
  shortcutMatches,
  type ShortcutEnv,
  type ShortcutId,
} from './shortcuts';

type CommandOutcome = string | false | undefined;

/**
 * What ShellApp hands the command registry: its state and the callbacks its
 * own menus, buttons and key handlers use. Nothing here is new behaviour —
 * the registry only gives these a name, a row in the palette and a key.
 */
export interface AppCommandDeps {
  backend: SessionBackend;
  copyText: (text: string) => unknown;
  /** `ShellPlatform.windowShortcuts`: the app owns the window's keys (desktop). */
  windowKeys: boolean;
  sessions: readonly ShellSession[];
  workspaces: readonly Workspace[];
  /** The session on screen; undefined while a rail view covers it. */
  session: ShellSession | undefined;
  selectedWorkspaceId: string | undefined;
  /** The key of the rail view on screen. */
  activeView: string | null;
  /** The rail's views, in rail order. */
  railViews: readonly CommandView[];
  plugins: readonly SessionViewPlugin[];
  pluginSettings: Record<string, unknown>;
  buildPluginApi: (session: ShellSession, plugin: SessionViewPlugin) => SessionViewContext & PluginApi;
  updateWorkspace: (id: string, patch: Partial<Workspace>) => void;
  /** The app's confirmation dialog. */
  confirm: (request: PluginConfirmRequest) => Promise<boolean>;
  /** The hidden-command dispatch a typed `axn-*` line goes through. */
  runSessionCommand: (sessionId: string, line: string) => CommandOutcome | Promise<CommandOutcome>;

  openSession: (workspaceId?: string) => unknown;
  selectSession: (id: string) => void;
  /** Closes for good — after the plugins' own goodbyes and the remote warning. */
  closeSession: (id: string) => unknown;
  duplicateSession: (id: string) => void;
  renameSession: (id: string, name: string) => void;
  updateSession: (id: string, patch: Partial<ShellSession>) => void;
  requestMoveSession: (id: string) => void;
  tearOffSession?: (id: string) => unknown;
  turnIntoWorkspace: (id: string) => void;
  openBrowser: (sessionId: string, path: string) => void;
  openIde: (sessionId: string, path: string) => void;
  openSubShell: (sessionId: string) => unknown;
  closeTab: (session: ShellSession, tabId: string) => void;
  selectAdjacentSession: (direction: -1 | 1) => void;
  selectAdjacentWorkspace: (direction: -1 | 1) => void;
  selectAdjacentTab: (direction: -1 | 1) => void;
  addWorkspace: () => unknown;
  renameWorkspace: (id: string, name: string) => void;
  saveWorkspaceSet: () => unknown;
  loadWorkspaceSet: () => unknown;
  openView: (key: string | null) => void;
  openSettings: (page?: SettingsPage) => void;
  togglePanel: () => void;
  reloadWindow: () => unknown;
  newWindow?: () => unknown;
  /**
   * Put the focus in the view of the session on screen. False while that
   * view is not there yet (still mounting); true when done or when there is
   * nothing to focus (a rail view is up).
   */
  focusSessionView: () => boolean;
}

const RECENT_KEY = 'axn-term:palette-recent';

function readRecent(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeRecent(recent: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    // Private mode, quota: the list just does not outlive the window.
  }
}

/** A modal dialog is up: the keyboard is its own. */
const modalOpen = () => document.querySelector('[aria-modal="true"]') !== null;

/** `~/code/api` → `api`; what a session row shows of its folder. */
const folderName = (cwd: string | undefined) => cwd?.replace(/\/+$/, '').split('/').pop() || cwd;

/** The rows the plugins contribute for the session on screen and its workspace. */
function pluginActions(
  deps: AppCommandDeps,
  workspace: Workspace | undefined,
  runPluginCommand: (session: ShellSession, line: string) => void,
): PluginAction[] {
  const { session } = deps;
  const actions: PluginAction[] = [];
  for (const plugin of deps.plugins) {
    const rows: { label: string; onClick: () => void }[] = [];
    // A plugin's hook that throws contributes nothing, as in the menus.
    const collect = (get: () => { label: string; onClick: () => void }[] | undefined) => {
      try {
        rows.push(...(get() ?? []));
      } catch (e) {
        console.warn(`[plugin:${plugin.id}] palette rows failed:`, e);
      }
    };
    if (session) {
      const api = deps.buildPluginApi(session, plugin);
      collect(() =>
        plugin.sessionMenuItems?.(api, {
          targets: [api],
          sessions: [...deps.sessions],
          workspaces: [...deps.workspaces],
        }),
      );
      if (workspace) collect(() => plugin.workspaceMenuItems?.(api, workspace));
    }
    if (workspace) {
      const key = plugin.settingsKey ?? plugin.id;
      collect(() =>
        plugin.workspaceActions?.({
          workspace,
          pluginSettings: deps.pluginSettings[key],
          sessions: [...deps.sessions],
          workspaces: [...deps.workspaces],
          updateWorkspaceState: (patch) =>
            deps.updateWorkspace(workspace.id, {
              pluginState: {
                ...workspace.pluginState,
                [key]: { ...(workspace.pluginState?.[key] as Record<string, unknown> | undefined), ...patch },
              },
            }),
        }),
      );
    }
    for (const row of rows) {
      actions.push({ pluginId: plugin.id, pluginTitle: plugin.title, kind: 'menu', label: row.label, run: row.onClick });
    }
    // Hidden commands that run without an argument; the others need the terminal.
    if (session) {
      for (const command of declaredCommands(plugin)) {
        if (command.takesArg || !(command.run || command.appRun)) continue;
        actions.push({
          pluginId: plugin.id,
          pluginTitle: plugin.title,
          kind: 'command',
          label: command.name,
          run: () => runPluginCommand(session, command.name),
        });
      }
    }
  }
  return actions;
}

/**
 * The command registry at work in ShellApp: fills `CommandContext` from the
 * app's own callbacks, runs the registry's shortcuts (`COMMAND_SHORTCUTS`,
 * on `window` in capture, like the other app shortcuts) and renders the
 * palette. Returns what ShellApp shows: the palette (`ui`), a way to open
 * it, and the label of a shortcut on this platform.
 */
export function useAppCommands(deps: AppCommandDeps): {
  ui: ReactNode;
  openPalette: (query?: string) => void;
  /** The main chord of a shortcut as written here (`⇧⌘N`); undefined where it is unbound. */
  shortcut: (id: ShortcutId) => string | undefined;
  /** `aria-keyshortcuts` of a shortcut. */
  ariaShortcut: (id: ShortcutId) => string | undefined;
} {
  const { t, i18n } = useLingui();
  const { settings, setTheme, updateSettings } = useSettings();
  const light = useThemeChoice('light', settings.lightTheme);
  const dark = useThemeChoice('dark', settings.darkTheme);

  const latest = useRef(deps);
  latest.current = deps;
  const latestSettings = useRef({ settings, setTheme, updateSettings });
  latestSettings.current = { settings, setTheme, updateSettings };

  const env = useMemo<ShortcutEnv>(() => ({ mac: isMac, windowKeys: deps.windowKeys }), [deps.windowKeys]);
  // Terminals ask `isAppChromeShortcut` which keys to let through.
  useEffect(() => {
    registerShortcutEnv(env);
    return () => registerShortcutEnv(null);
  }, [env]);

  // `opening` counts the openings: each one is a fresh palette.
  const [palette, setPalette] = useState<{ query: string; opening: number } | null>(null);
  const paletteOpen = useRef(false);
  paletteOpen.current = palette !== null;
  const [recent, setRecent] = useState(readRecent);
  const [summaryFor, setSummaryFor] = useState<string | null>(null);

  const openings = useRef(0);
  const openPalette = useCallback((query = '') => setPalette({ query, opening: ++openings.current }), []);

  /**
   * After a command: the focus goes to the session on screen — unless a
   * dialog took it, or a text field that is not a terminal has it. The view
   * of a session just opened or selected may still be mounting, so retry.
   */
  const focusSessionSoon = useCallback(() => {
    let tries = 0;
    const attempt = () => {
      if (modalOpen()) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && isTextEntryTarget(focused) && !focused.closest('.xterm')) return;
      if (latest.current.focusSessionView()) return;
      if (++tries < 40) setTimeout(attempt, 50);
    };
    setTimeout(attempt, 0);
  }, []);

  const tr = useCallback((text: MessageDescriptor | string) => (typeof text === 'string' ? text : i18n._(text)), [i18n]);

  /** The app as the commands see it, read at the moment of use. */
  const context = useCallback((): CommandContext => {
    const d = latest.current;
    const { session } = d;
    const workspace =
      d.workspaces.find((w) => w.id === session?.workspaceId) ??
      d.workspaces.find((w) => w.id === d.selectedWorkspaceId) ??
      d.workspaces[0];
    const find = (id: string) => latest.current.sessions.find((s) => s.id === id);
    return {
      env,
      sessions: d.sessions,
      workspaces: d.workspaces,
      session,
      workspace,
      activeView: d.activeView,
      themeMode: latestSettings.current.settings.theme,
      openPalette,
      newSession: () => void d.openSession(workspace?.id),
      selectSession: (id) => {
        // As a plain click in the panel: it is the only selection then.
        broadcastSet.replaceAll([id]);
        d.selectSession(id);
      },
      closeSession: (id) => {
        void (async () => {
          const target = find(id);
          if (!target) return;
          // The session menu asks before it ends a running program; so does the key.
          if (target.process) {
            const process = target.process;
            const ok = await d.confirm({
              title: t`Close session?`,
              message: t`${process} is still running — it will be terminated.`,
              confirmLabel: t`Close`,
            });
            if (!ok) return;
          }
          await latest.current.closeSession(id);
          focusSessionSoon();
        })();
      },
      duplicateSession: d.duplicateSession,
      renameSession: d.renameSession,
      editSummary: setSummaryFor,
      moveSessionToWorkspace: d.requestMoveSession,
      moveSessionToNewWindow: d.tearOffSession ? (id) => void d.tearOffSession?.(id) : undefined,
      turnIntoWorkspace: d.turnIntoWorkspace,
      // `.` is the shell's live folder; a session that never reported one starts at home.
      browseFolder: (id) => d.openBrowser(id, find(id)?.cwd ? '.' : '~'),
      openIde: (id) => d.openIde(id, find(id)?.cwd ? '.' : '~'),
      copyPath: d.backend.getCwd
        ? (id) => {
            void (async () => {
              const target = find(id);
              if (!target) return;
              const cwd = (await d.backend.getCwd?.(ptyIdOf(target)).catch(() => null)) ?? target.cwd;
              if (cwd) await d.copyText(cwd);
            })();
          }
        : undefined,
      selectAdjacentSession: d.selectAdjacentSession,
      newSubShell: (id) => void d.openSubShell(id),
      closeTab: (sessionId, tabId) => {
        const target = find(sessionId);
        if (target) d.closeTab(target, tabId);
      },
      selectAdjacentTab: d.selectAdjacentTab,
      addWorkspace: () => void d.addWorkspace(),
      renameWorkspace: d.renameWorkspace,
      selectAdjacentWorkspace: d.selectAdjacentWorkspace,
      saveWorkspaceSet: () => void d.saveWorkspaceSet(),
      loadWorkspaceSet: () => void d.loadWorkspaceSet(),
      openView: d.openView,
      openSettings: (page) => d.openSettings(page as SettingsPage | undefined),
      setThemeMode: (mode) => latestSettings.current.setTheme(mode),
      setTheme: (mode, id) => {
        const { settings: now, updateSettings: update } = latestSettings.current;
        update({
          ...(mode === 'light' ? { lightTheme: id } : { darkTheme: id }),
          // Show what was picked: leave "follow the system" alone while it
          // already shows this mode.
          ...(getEffectiveMode(now.theme) === mode ? {} : { theme: mode }),
        });
      },
      togglePanel: d.togglePanel,
      reloadWindow: () => void d.reloadWindow(),
      newWindow: d.newWindow ? () => void d.newWindow?.() : undefined,
      // A built-in answers with `echo '…'` for the shell to print. Nothing is
      // typed from here: an agent may own the terminal's foreground.
      runBuiltin: (sessionId, line) => void Promise.resolve(d.runSessionCommand(sessionId, line)).catch(() => {}),
    };
  }, [env, openPalette, focusSessionSoon, t]);

  // The registry's shortcuts. Capture phase, like rail views and reload:
  // editors and inputs must not swallow them; terminals let them through.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const id = COMMAND_SHORTCUTS.find((shortcut) => shortcutMatches(shortcut, event, env, event.target));
      if (!id) return;
      const open = paletteOpen.current;
      // Another dialog is up: the key is not the app's to take.
      if (!open && modalOpen()) return;
      const command = commandForShortcut(id);
      const app = context();
      // An action this platform does not have leaves the key alone.
      if (!command || (command.when && !command.when(app))) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (open) {
        // The palette's own keys: its shortcut closes it again, "search
        // sessions" turns it to the sessions. Nothing else runs under it.
        if (id === 'palette.open') {
          setPalette(null);
          focusSessionSoon();
        } else if (id === 'sessions.search') {
          openPalette(SESSION_PREFIX);
        }
        return;
      }
      if (command.enabled && !command.enabled(app)) return;
      command.run(app);
      if (id !== 'session.close') focusSessionSoon();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [env, context, openPalette, focusSessionSoon]);

  const closePalette = useCallback(() => {
    setPalette(null);
    focusSessionSoon();
  }, [focusSessionSoon]);

  // What a plugin command answers with is a line for the shell (its
  // replacement command), as on the remote-control path: it goes through the
  // terminal's own input, so the usual interception sees it.
  const runPluginCommand = useCallback((session: ShellSession, line: string) => {
    void Promise.resolve(latest.current.runSessionCommand(session.id, line))
      .then((outcome) => {
        if (typeof outcome !== 'string' || parseEchoReply(outcome) !== undefined) return;
        const input = terminalInput(session.id);
        if (input) input.send(`${outcome}\r`);
        else void latest.current.backend.write(ptyIdOf(session), `${outcome}\r`);
      })
      .catch((e) => console.warn(`[palette] ${line} failed:`, e));
  }, []);

  // The commands of one opening: plugin hooks run once per opening, as they
  // do once per menu.
  const opening = palette?.opening;
  const offered = useMemo(() => {
    if (opening === undefined) return null;
    const d = latest.current;
    const app = context();
    const contributed: AppCommand[] = [
      ...viewCommands(d.railViews),
      ...settingsCommands(SETTINGS_PAGES.map((page) => ({ id: page.id, label: i18n._(page.label) }))),
      ...themeCommands([
        ...light.themes.map((theme) => ({ id: theme.id, name: theme.name, mode: 'light' as const })),
        ...dark.themes.map((theme) => ({ id: theme.id, name: theme.name, mode: 'dark' as const })),
      ]),
      ...pluginActionCommands(pluginActions(d, app.workspace, runPluginCommand)),
    ];
    const commands = availableCommands(app, contributed);
    const rows: PaletteCommand[] = commands
      .filter((command) => !command.unlisted)
      .map((command) => {
        const labels = command.shortcut ? shortcutLabels(command.shortcut, env) : [];
        const group = COMMAND_GROUPS.find((g) => g.id === command.group);
        const { input } = command;
        return {
          id: command.id,
          title: tr(command.title),
          group: command.groupLabel ?? (group ? i18n._(group.title) : ''),
          detail: command.builtin,
          keywords: [command.keywords, command.builtin].filter(Boolean).join(' '),
          disabled: command.enabled ? !command.enabled(app) : false,
          shortcut:
            command.shortcut && labels.length > 0
              ? { labels, aria: shortcutAria(command.shortcut, env) }
              : undefined,
          input: input && {
            placeholder: i18n._(input.placeholder),
            initial: input.initial?.(app) ?? '',
            submit: (text: string) => i18n._(input.submit(text)),
          },
        };
      });
    return { commands, rows };
    // One list per opening; what changes under an open palette is not chased.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening]);

  const run = useCallback(
    (id: string, text?: string) => {
      const command = offered?.commands.find((c) => c.id === id);
      setPalette(null);
      if (!command) return;
      setRecent((list) => {
        const next = recentAfter(list, id);
        writeRecent(next);
        return next;
      });
      command.run(context(), text);
      if (id !== 'session.close') focusSessionSoon();
    },
    [offered, context, focusSessionSoon],
  );

  const sessionRows: PaletteSession[] = palette
    ? deps.sessions.map((session) => ({
        id: session.id,
        name: sessionDisplayName(session),
        workspace: deps.workspaces.find((w) => w.id === session.workspaceId)?.name ?? '',
        detail: [session.process, folderName(session.cwd)].filter(Boolean).join(' · ') || undefined,
        current: session.id === deps.session?.id,
      }))
    : [];

  const summarySession = summaryFor ? deps.sessions.find((s) => s.id === summaryFor) : undefined;

  const ui = (
    <>
      {palette && offered && (
        <CommandPalette
          key={palette.opening}
          commands={offered.rows}
          sessions={sessionRows}
          recent={recent}
          initialQuery={palette.query}
          onRun={run}
          onSelectSession={(id) => {
            setPalette(null);
            context().selectSession(id);
            focusSessionSoon();
          }}
          onClose={closePalette}
        />
      )}
      {summarySession && (
        <EditSessionSummaryModal
          session={summarySession}
          onSave={(summary) => {
            latest.current.updateSession(summarySession.id, { summary });
            setSummaryFor(null);
          }}
          onCancel={() => setSummaryFor(null)}
        />
      )}
    </>
  );

  return {
    ui,
    openPalette,
    shortcut: useCallback((id: ShortcutId) => shortcutLabel(id, env), [env]),
    ariaShortcut: useCallback((id: ShortcutId) => shortcutAria(id, env), [env]),
  };
}
