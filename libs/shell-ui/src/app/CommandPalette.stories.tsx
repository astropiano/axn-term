import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { secondaryButtonClass } from './chromeStyles';
import { CommandPalette, type PaletteCommand, type PaletteSession } from './CommandPalette';
import { shortcutAria, shortcutLabels, type ShortcutEnv, type ShortcutId } from './shortcuts';
import { StoryShellProviders } from './storyMocks';

/** The rows the app would hand it, for one platform. */
function commandsFor(env: ShortcutEnv): PaletteCommand[] {
  const keys = (id: ShortcutId) => {
    const labels = shortcutLabels(id, env);
    return labels.length > 0 ? { labels, aria: shortcutAria(id, env) } : undefined;
  };
  return [
    { id: 'session.new', title: 'New session', group: 'Sessions', shortcut: keys('session.new') },
    { id: 'session.search', title: 'Search sessions', group: 'Sessions', shortcut: keys('sessions.search') },
    {
      id: 'session.rename',
      title: 'Rename session',
      group: 'Sessions',
      shortcut: keys('session.rename'),
      input: { placeholder: 'New name for the session', initial: 'api server', submit: (text) => `Rename to “${text}”` },
    },
    { id: 'session.duplicate', title: 'Duplicate session', group: 'Sessions' },
    { id: 'session.moveUp', title: 'Move session up', group: 'Sessions', detail: 'axn-session-up', keywords: 'axn-session-up' },
    { id: 'broadcast.add', title: 'Add session to broadcast', group: 'Sessions', detail: 'axn-broadcast-add' },
    { id: 'session.close', title: 'Close session', group: 'Sessions', shortcut: keys('session.close') },
    { id: 'tab.new', title: 'New sub-shell tab', group: 'Tabs', shortcut: keys('tab.new') },
    { id: 'tab.close', title: 'Close tab', group: 'Tabs', shortcut: keys('tab.close'), disabled: true },
    { id: 'workspace.new', title: 'New workspace', group: 'Workspaces' },
    { id: 'view.open:docker', title: 'Docker', group: 'Views' },
    { id: 'view.open:gh-pr', title: 'Pull requests', group: 'Views' },
    { id: 'panel.toggle', title: 'Show or hide the session panel', group: 'Window', shortcut: keys('panel.toggle') },
    { id: 'window.reload', title: 'Reload window', group: 'Window', shortcut: keys('window.reload') },
    { id: 'settings.open', title: 'Open settings', group: 'Settings', shortcut: keys('settings.open') },
    { id: 'settings.page:appearance', title: 'Appearance', group: 'Settings' },
    { id: 'settings.page:shortcuts', title: 'Keyboard shortcuts', group: 'Settings' },
    { id: 'theme.dark', title: 'Switch to dark mode', group: 'Appearance' },
    { id: 'theme.use:dark:nord', title: 'Nord', group: 'Dark themes' },
    { id: 'theme.use:dark:dracula', title: 'Dracula', group: 'Dark themes' },
    { id: 'plugin:tagging:menu:Edit tags…', title: 'Edit tags…', group: 'Tags' },
    { id: 'plugin:claude:command:axn-claude-resume', title: 'axn-claude-resume', group: 'Claude' },
  ];
}

const SESSIONS: PaletteSession[] = [
  { id: 's1', name: 'api server', workspace: 'Work', detail: 'node · api', current: true },
  { id: 's2', name: 'web', workspace: 'Work', detail: 'vite · web' },
  { id: 's3', name: 'migrations', workspace: 'Work', detail: 'db' },
  { id: 's4', name: 'notes', workspace: 'Play', detail: 'nvim · notes' },
];

function Palette({
  platform = 'linux',
  initialQuery,
  recent,
  noSessions,
}: {
  /** Whose keys the rows show. `web`: the tab and window chords are unbound. */
  platform?: 'mac' | 'linux' | 'web';
  initialQuery?: string;
  recent?: string[];
  noSessions?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [last, setLast] = useState('—');
  const env = { mac: platform === 'mac', windowKeys: platform !== 'web' };
  const done = (what: string) => {
    setLast(what);
    setOpen(false);
  };
  return (
    <StoryShellProviders>
      <div className="flex h-screen flex-col items-start gap-3 bg-[var(--bg)] p-6 text-[13px] text-[var(--text-primary)]">
        <button type="button" className={secondaryButtonClass} onClick={() => setOpen(true)}>
          Open the palette
        </button>
        <p className="text-[var(--text-secondary)]">Last: {last}</p>
        {open && (
          <CommandPalette
            commands={commandsFor(env)}
            sessions={noSessions ? [] : SESSIONS}
            recent={recent}
            initialQuery={initialQuery}
            onRun={(id, text) => done(text === undefined ? id : `${id} (“${text}”)`)}
            onSelectSession={(id) => done(`go to ${id}`)}
            onClose={() => done('closed')}
          />
        )}
      </div>
    </StoryShellProviders>
  );
}

const meta = { title: 'app/CommandPalette', component: Palette } satisfies Meta<typeof Palette>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Every command by group, its shortcut beside it. Type to filter; ↑ ↓ Home End move, Enter runs. */
export const Commands: Story = {};

/** The keys as macOS writes them. */
export const MacKeys: Story = { args: { platform: 'mac' } };

/** In a browser: the commands are all there, the tab and window chords are not. */
export const Web: Story = { args: { platform: 'web' } };

/** What was run last comes first, with the group it belongs to. */
export const RecentlyUsed: Story = {
  args: { recent: ['settings.page:appearance', 'tab.new', 'theme.use:dark:nord'] },
};

/** `@` lists the sessions by workspace: "search sessions". */
export const Sessions: Story = { args: { initialQuery: '@' } };

/** A fuzzy query: letters in order, not necessarily together. */
export const Filtered: Story = { args: { initialQuery: 'nws' } };

/** Nothing matches. */
export const NoMatch: Story = { args: { initialQuery: 'deploy to production' } };

/** `@` with no session open yet. */
export const NoSessions: Story = { args: { initialQuery: '@', noSessions: true } };
