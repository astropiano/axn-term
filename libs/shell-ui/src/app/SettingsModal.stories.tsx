import type { Meta, StoryObj } from '@storybook/react-vite';
import { SettingsModal } from './SettingsModal';
import { PluginSettingsProvider } from './PluginSettingsProvider';
import { SettingsProvider } from '../SettingsProvider';
import { SessionBackendProvider, ShellPlatformProvider } from '../services';
import { storyBackend, storyPlatform } from './storyMocks';
import type { ShellPlatform } from '../platform';
import type { SettingsPage } from './settings/pages';

const CONFIG = `darkTheme: axn-dark
lightTheme: axn-light
shellFontFamily: Monaspace Neon
shellFontSize: 14
defaultShell: /usr/bin/zsh
customIcons:
  claude: Bot
  vim: PenLine
  htop: Activity
`;

const PLUGINS = `claude:
  enabled: true
  restore-session: true
gh-pr:
  enabled: true
tagging:
  enabled: true
  colors:
    backend: blue
    urgent: red
`;

/** Everything the desktop app offers: installed fonts, a log folder, hosting. */
const desktop = {
  ...storyPlatform,
  listFonts: () =>
    Promise.resolve(['Inter', 'Noto Sans', 'Fira Code', 'JetBrainsMono Nerd Font', 'Monaspace Neon', 'DejaVu Sans Mono']),
  openLogDir: () => {},
  host: {},
  // The app owns the window's keys: new/close session and tab are bound.
  windowShortcuts: true,
} as unknown as ShellPlatform;

function Settings({
  embedded,
  web,
  config = CONFIG,
  language,
  page,
}: {
  embedded?: boolean;
  /** The page to open on. */
  page?: SettingsPage;
  /** Browser app: no fonts list, log folder or hosting, settings in localStorage. */
  web?: boolean;
  config?: string;
  language?: string;
}) {
  const theme = (globalThis as { __AXN_STORY_THEME__?: string }).__AXN_STORY_THEME__;
  const yaml = `${theme ? `theme: ${theme}\n` : ''}${language ? `language: ${language}\n` : ''}${config}`;
  const configStore = { load: () => Promise.resolve(yaml), save: () => Promise.resolve() };
  const pluginStore = { read: () => Promise.resolve(PLUGINS), write: () => Promise.resolve() };
  const platform = web ? storyPlatform : { ...desktop, configStore };
  const view = <SettingsModal open embedded={embedded} page={page} onClose={() => {}} />;
  return (
    <SessionBackendProvider backend={storyBackend}>
      <ShellPlatformProvider platform={platform}>
        <SettingsProvider configStore={configStore}>
          <PluginSettingsProvider store={pluginStore}>
            {embedded ? <div className="h-[calc(100vh-32px)]">{view}</div> : view}
          </PluginSettingsProvider>
        </SettingsProvider>
      </ShellPlatformProvider>
    </SessionBackendProvider>
  );
}

const meta = { title: 'app/Settings', component: Settings } satisfies Meta<typeof Settings>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The dialog over the app (Ctrl+, / the rail's gear). */
export const Dialog: Story = {};

/** The macOS Preferences window: the same settings without a dialog frame. */
export const PreferencesWindow: Story = { args: { embedded: true } };

/** The browser app has no log folder, no hosting and no installed-font list. */
export const Web: Story = { args: { web: true } };

/** Long labels. */
export const German: Story = { args: { language: 'de' } };

export const Japanese: Story = { args: { language: 'ja' } };

/**
 * Every shortcut, from the table in `app/shortcuts.ts`, written the way of
 * the platform the story runs on. Read-only. Found by the search too: try
 * "palette" or a key ("shift").
 */
export const KeyboardShortcuts: Story = { args: { page: 'shortcuts' } };

/** In a browser the tab and window chords are the browser's: those rows are gone. */
export const KeyboardShortcutsWeb: Story = { args: { page: 'shortcuts', web: true } };
