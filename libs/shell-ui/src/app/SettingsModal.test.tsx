// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from './SettingsModal';
import { isMoving, loadMotion, resetMotion, settleAll } from '../motion/engine';
import { SettingsProvider } from '../SettingsProvider';
import { PluginSettingsProvider } from './PluginSettingsProvider';
import { SessionBackendProvider, ShellPlatformProvider } from '../services';
import { StoryShellProviders, storyBackend, storyPlatform } from './storyMocks';
import type { ShellPlatform } from '../platform';
import { load as loadYaml } from 'js-yaml';
import { isMac } from '../platform';
import type { SettingsPage } from './settings/pages';
import { APP_SHORTCUTS, SHORTCUT_GROUPS, shortcutLabels } from './shortcuts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

// No layout in happy-dom: every element counts as visible, as in the wide
// layout with both columns on screen.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  vi.restoreAllMocks();
});

async function render(embedded?: boolean, onClose = () => {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <StoryShellProviders>
        <SettingsModal open embedded={embedded} onClose={onClose} />
      </StoryShellProviders>,
    ),
  );
  return container;
}

/** Mirrors apps/desktop's authorityStatus: plain object, this-bound methods. */
function makeStatusStore() {
  return {
    _state: 'connecting' as 'idle' | 'connecting' | 'connected' | 'failed',
    _error: undefined as string | undefined,
    _snapshot: { state: 'connecting', error: undefined } as {
      state: 'idle' | 'connecting' | 'connected' | 'failed';
      error?: string;
    },
    _cbs: new Set<() => void>(),
    get() {
      return this._snapshot;
    },
    set(state: 'idle' | 'connecting' | 'connected' | 'failed', error?: string) {
      this._state = state;
      this._error = error;
      this._snapshot = { state, error };
      this._cbs.forEach((cb) => cb());
    },
    subscribe(cb: () => void) {
      this._cbs.add(cb);
      return () => this._cbs.delete(cb);
    },
  };
}

const remoteConfigStore = {
  load: () => Promise.resolve("remoteAuthorityUrl: 'wss://hub/remote'\n"),
  save: () => Promise.resolve(),
};

async function renderWithAuthority(platform: ShellPlatform) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SessionBackendProvider backend={storyBackend}>
        <ShellPlatformProvider platform={platform}>
          <SettingsProvider configStore={remoteConfigStore}>
            <PluginSettingsProvider store={storyPlatform.pluginSettingsStore}>
              <SettingsModal open onClose={() => {}} />
            </PluginSettingsProvider>
          </SettingsProvider>
        </ShellPlatformProvider>
      </SessionBackendProvider>,
    ),
  );
  // configStore.load() resolves async — let it flush.
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  return container;
}

/** Settings over in-memory files; `config()`/`plugins()` read what was saved last. */
async function renderWithFiles({
  config = '',
  plugins = '',
  platform = {},
  page,
}: { config?: string; plugins?: string; platform?: Partial<ShellPlatform>; page?: SettingsPage } = {}) {
  const saved = { config, plugins };
  const configStore = {
    load: () => Promise.resolve(config || 'theme: dark\n'),
    save: (yaml: string) => {
      saved.config = yaml;
      return Promise.resolve();
    },
  };
  const pluginStore = {
    read: () => Promise.resolve(plugins || '# none\n'),
    write: (yaml: string) => {
      saved.plugins = yaml;
      return Promise.resolve();
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SessionBackendProvider backend={storyBackend}>
        <ShellPlatformProvider platform={{ ...storyPlatform, ...platform }}>
          <SettingsProvider configStore={configStore}>
            <PluginSettingsProvider store={pluginStore}>
              <SettingsModal open onClose={() => {}} page={page} />
            </PluginSettingsProvider>
          </SettingsProvider>
        </ShellPlatformProvider>
      </SessionBackendProvider>,
    ),
  );
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  return {
    config: () => loadYaml(saved.config || '{}') as Record<string, unknown>,
    plugins: () => loadYaml(saved.plugins || '{}') as Record<string, Record<string, unknown>>,
  };
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => {
  const el = container.querySelector<T>(selector);
  if (!el) throw new Error(`nothing matches ${selector}`);
  return el;
};
const click = (selector: string) => act(async () => $(selector).click());
const openPage = (id: string) => click(`[data-page="${id}"]`);

/** What typing into a React-controlled field amounts to. */
async function type(selector: string, value: string) {
  const el = $<HTMLInputElement>(selector);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
const press = (selector: string, key: string) =>
  act(async () => {
    $(selector).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

const SEARCH = 'input[aria-label="Search settings"]';
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-setting]')].map((el) => el.dataset.setting);

it('opens on General in modal mode', async () => {
  const el = await render();
  expect(el.textContent).toContain('Settings');
  expect($('[data-page="general"]').getAttribute('aria-current')).toBe('page');
  expect(rows()).toContain('language');
});

it('renders embedded (preferences window) mode', async () => {
  const el = await render(true);
  expect(rows()).toContain('language');
  expect(el.querySelector('[role="dialog"]')).toBeNull();
  expect(el.querySelector('button[aria-label="Close"]')).toBeNull();
});

it('Escape closes the modal (not in embedded mode)', async () => {
  const onClose = vi.fn();
  const el = await render(false, onClose);
  const modal = el.querySelector('.fixed.inset-0')!;
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(modal).toBeTruthy();

  await act(async () => root?.unmount());
  const onCloseEmbedded = vi.fn();
  await render(true, onCloseEmbedded);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });
  expect(onCloseEmbedded).not.toHaveBeenCalled();
});

it('backdrop click closes only in modal mode', async () => {
  const onClose = vi.fn();
  const el = await render(false, onClose);
  const backdrop = el.querySelector('.fixed.inset-0') as HTMLElement;
  expect(backdrop).toBeTruthy();
  await click('[data-page="terminal"]');
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => {
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  // Embedded has no backdrop to click through.
  await act(async () => root?.unmount());
  const onCloseEmbedded = vi.fn();
  const el2 = await render(true, onCloseEmbedded);
  expect(el2.querySelector('.fixed.inset-0')).toBeNull();
});

it('offers the remote switch while an authority is configured', async () => {
  const statusStore = makeStatusStore();
  const platform = { ...storyPlatform, remoteAuthorityStatus: statusStore };
  const el = await renderWithAuthority(platform);
  await openPage('remote');
  // The status itself lives on the rail icon. A configured server counts as
  // enabled until the switch says otherwise.
  expect(el.textContent).toContain('Enable remote');
  expect($('#setting-remote-enabled').getAttribute('aria-checked')).toBe('true');
});

describe('saving', () => {
  it('every page together offers every setting, each under its old key', async () => {
    const files = await renderWithFiles({ platform: { openLogDir: () => {}, host: {} as ShellPlatform['host'] } });

    await type('#setting-language', 'de');
    await type('#setting-new-session-button', 'list');
    await click('#setting-session-summaries');
    await click('#setting-allow-external-commands');
    await click('#setting-devin-task-parser');
    await type('#setting-editor-autosave', 'afterDelay');
    await type('#setting-language', 'en');

    await openPage('appearance');
    await click('input[type="radio"][value="auto"]');
    await click('[data-setting="theme-dark"] button');
    await click('input[type="radio"][value="nord"]');
    await click('[data-setting="theme-light"] button');
    await click('input[type="radio"][value="github-light"]');
    await type('#setting-ui-zoom', '120');
    await type('#setting-panel-font-size', '13');

    await openPage('terminal');
    await type('#setting-default-shell', '/bin/fish');
    await type('#setting-shell-font-size', '16');
    await type('#setting-shell-line-height', '1.4');
    await type('#setting-terminal-clipboard', 'off');
    await type('#setting-terminal-renderer', 'dom');

    await openPage('remote');
    await click('#setting-remote-enabled');
    await click('#setting-host-auto-start');

    await openPage('files');
    await type('#setting-log-level', 'debug');

    expect(files.config()).toMatchObject({
      language: 'en',
      newSessionButton: 'list',
      sessionSummaries: false,
      allowExternalCommands: true,
      devinTaskParserEnabled: false,
      editorAutoSave: 'afterDelay',
      theme: 'auto',
      darkTheme: 'nord',
      lightTheme: 'github-light',
      uiZoom: 120,
      panelFontSize: 13,
      defaultShell: '/bin/fish',
      shellFontSize: 16,
      shellLineHeight: 1.4,
      terminalClipboardWrites: 'off',
      terminalRenderer: 'dom',
      remoteEnabled: true,
      hostAutoStart: true,
      logLevel: 'debug',
    });
  });

  it('a number is saved in range, clamped on leaving, and reset to unset', async () => {
    const files = await renderWithFiles();
    await openPage('terminal');
    const field = '#setting-shell-font-size';
    await type(field, '1');
    expect(files.config().shellFontSize).toBeUndefined();
    await type(field, '16');
    expect(files.config().shellFontSize).toBe(16);
    await type(field, '99');
    await press(field, 'Enter');
    expect(files.config().shellFontSize).toBe(40);
    await click('button[aria-label="Decrease Text size"]');
    expect(files.config().shellFontSize).toBe(39);
    await click('button[aria-label="Reset Text size to 14"]');
    expect(files.config().shellFontSize).toBeUndefined();
    expect(document.activeElement).toBe($(field));
  });

  it('session icons are added, renamed and removed in customIcons', async () => {
    const files = await renderWithFiles({ config: 'sessionIcons:\n  vim: PenLine\n' });
    await openPage('appearance');
    await click('button[aria-label="Edit icon for vim"]');
    await type('input[aria-label="Program or plugin id"]', 'NVim');
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Save')!.click());
    expect(files.config()).toMatchObject({ customIcons: { nvim: 'PenLine' }, sessionIcons: {} });
    await click('button[aria-label="Remove icon for nvim"]');
    expect(files.config()).toMatchObject({ customIcons: {} });
  });

  it('leaves out what the platform cannot do', async () => {
    await renderWithFiles();
    await openPage('files');
    expect(rows()).toEqual(['config-file']);
    await openPage('remote');
    expect(rows()).toEqual(['remote-enabled']);
  });
});

describe('plugins', () => {
  it('switches a plugin from the list', async () => {
    const files = await renderWithFiles();
    await openPage('plugins');
    const claude = 'button[role="switch"][aria-label="claude"]';
    expect($(claude).getAttribute('aria-checked')).toBe('false');
    await click(claude);
    expect($(claude).getAttribute('aria-checked')).toBe('true');
    expect(files.plugins().claude).toEqual({ enabled: true });
  });

  it('opens a plugin, saves its options and goes back to the same place', async () => {
    const files = await renderWithFiles({ plugins: 'claude:\n  enabled: true\n' });
    await openPage('plugins');
    await click('[data-plugin="session:claude"]');
    expect($('[data-settings-heading]').textContent).toBe('claude');
    await click('#setting-plugin-restoreSession');
    expect(files.plugins().claude).toEqual({ enabled: true, 'restore-session': true });
    await click('button[aria-label="All plugins"]');
    expect(document.activeElement).toBe($('[data-plugin="session:claude"]'));
  });
});

describe('search', () => {
  it('finds live settings across pages by title, detail and keyword', async () => {
    const files = await renderWithFiles();
    await type(SEARCH, 'font');
    expect(rows()).toEqual(expect.arrayContaining(['ui-font', 'panel-font', 'shell-font', 'shell-font-size']));
    expect(rows()).not.toContain('language');
    await type('#setting-shell-font-size', '18');
    expect(files.config().shellFontSize).toBe(18);
    await type(SEARCH, 'osc 52');
    expect(rows()).toEqual(['terminal-clipboard']);
  });

  it('finds a plugin by one of its options and opens it', async () => {
    await renderWithFiles();
    await type(SEARCH, 'auto-resume codex');
    const hit = $('[data-plugin="session:codex"]');
    expect(hit.textContent).toContain('Auto-resume Codex sessions');
    await act(async () => hit.click());
    expect($('[data-settings-heading]').textContent).toBe('codex');
    expect($<HTMLInputElement>(SEARCH).value).toBe('');
  });

  it('works in the language on screen', async () => {
    await renderWithFiles({ config: 'theme: dark\nlanguage: de\n' });
    // The catalog is its own chunk — wait until German is on screen.
    await act(async () => {
      await vi.waitFor(() => $('input[aria-label="Einstellungen suchen"]'), { timeout: 15_000 });
    });
    try {
      await type('input[aria-label="Einstellungen suchen"]', 'zwischenablage');
      expect(rows()).toEqual(['terminal-clipboard']);
    } finally {
      await type('input[aria-label="Einstellungen suchen"]', '');
      await openPage('general');
      await type('#setting-language', 'en');
    }
  }, 20_000);

  it('says so when nothing matches', async () => {
    const el = await render();
    await type(SEARCH, 'zzz');
    expect(el.textContent).toContain('Nothing matches “zzz”');
  });

  it('Escape clears the search before it closes the dialog', async () => {
    const onClose = vi.fn();
    await render(false, onClose);
    await type(SEARCH, 'font');
    await press(SEARCH, 'Escape');
    expect($<HTMLInputElement>(SEARCH).value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
    await press(SEARCH, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('takes the focus into the dialog and gives it back', async () => {
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  const el = await render();
  expect(el.querySelector('[role="dialog"]')!.getAttribute('aria-modal')).toBe('true');
  expect(document.activeElement).toBe($(SEARCH));
  await act(async () => root?.unmount());
  root = undefined;
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it('every control has a name', async () => {
  const el = await render();
  for (const page of ['general', 'appearance', 'terminal', 'shortcuts', 'remote', 'plugins', 'files']) {
    await openPage(page);
    for (const control of el.querySelectorAll<HTMLInputElement>('button, input, select, textarea')) {
      const name = control.getAttribute('aria-label') || control.textContent || control.labels?.[0]?.textContent;
      expect(name?.trim(), `${page}: ${control.outerHTML.slice(0, 120)}`).toBeTruthy();
    }
  }
});

describe('keyboard shortcuts', () => {
  const keysOf = (id: string) =>
    [...$(`[data-setting="shortcut-${id}"]`).querySelectorAll('kbd')].map((k) => k.textContent);

  it.each([
    ['in a browser', false],
    ['on the desktop', true],
  ])('lists every shortcut of the table that is bound %s, by group, with its keys', async (_name, windowKeys) => {
    await renderWithFiles({ platform: { windowShortcuts: windowKeys } });
    await openPage('shortcuts');
    const env = { mac: isMac, windowKeys };
    const bound = APP_SHORTCUTS.filter((s) => s.chords(env).length > 0);
    // In table order within the groups' order: nothing added, nothing left out.
    const expected = SHORTCUT_GROUPS.flatMap((g) => bound.filter((s) => s.group === g.id).map((s) => `shortcut-${s.id}`));
    expect(rows()).toEqual(expected);
    for (const shortcut of bound) expect(keysOf(shortcut.id), shortcut.id).toEqual(shortcutLabels(shortcut.id, env));
    // The shortcuts a browser keeps for itself are listed only where they work.
    expect(rows().includes('shortcut-session.new')).toBe(windowKeys);
    expect(rows().includes('shortcut-tab.close')).toBe(windowKeys);
    expect(rows()).toContain('shortcut-palette.open');
    const headings = [...container.querySelectorAll('[data-settings-page] h3')].map((h) => h.textContent);
    expect(headings).toEqual(expect.arrayContaining(['General', 'Sessions and workspaces', 'Tabs', 'Views']));
  });

  it('names each shortcut and only shows it: nothing to change', async () => {
    await renderWithFiles({ platform: { windowShortcuts: true } });
    await openPage('shortcuts');
    expect($('[data-setting="shortcut-palette.open"]').textContent).toContain('Open the command palette');
    expect($('[data-setting="shortcut-session.new"]').textContent).toContain('New session');
    expect(container.querySelectorAll('[data-settings-page] :is(input, select, textarea, button)')).toHaveLength(0);
  });

  it('opens on the page it is asked for', async () => {
    await renderWithFiles({ page: 'shortcuts' });
    expect($('[data-page="shortcuts"]').getAttribute('aria-current')).toBe('page');
    expect(rows()).toContain('shortcut-palette.open');
  });

  it('is covered by the settings search: by what a shortcut does, and by its keys', async () => {
    await renderWithFiles({ platform: { windowShortcuts: true } });
    await type(SEARCH, 'command palette');
    expect(rows()).toEqual(['shortcut-palette.open']);
    const keys = shortcutLabels('tab.new', { mac: isMac, windowKeys: true })[0];
    await type(SEARCH, keys);
    expect(rows()).toEqual(['shortcut-tab.new']);
    await type(SEARCH, 'keyboard shortcuts');
    expect(rows().length).toBeGreaterThan(10);
    expect(rows().every((id) => id?.startsWith('shortcut-'))).toBe(true);
  });
});

describe('motion', () => {
  /** The content of the page on screen. */
  const content = () => $('[data-settings-page]');

  beforeEach(async () => {
    // Before GSAP loads: it keeps the clock it finds.
    vi.useFakeTimers();
    await loadMotion();
    await render();
    settleAll();
  });

  afterEach(() => {
    resetMotion();
    vi.useRealTimers();
  });

  it('plays a page in when it opens, not when something on it changes', async () => {
    await openPage('terminal');
    expect(isMoving(content())).toBe(true);
    settleAll();
    await click('#setting-terminal-clipboard');
    expect(isMoving(content())).toBe(false);
    await openPage('plugins');
    settleAll();
    await click('[data-plugin="session:claude"]');
    expect(isMoving(content())).toBe(true);
  });

  it('plays the results in once, then follows the typing at once', async () => {
    await type(SEARCH, 'f');
    expect(isMoving(content())).toBe(true);
    settleAll();
    await type(SEARCH, 'font');
    expect(isMoving(content())).toBe(false);
    expect(container.querySelector('[data-motion-ghost]')).toBeNull();
  });

  it('uncovers the theme gallery and lets go of it at once', async () => {
    await openPage('appearance');
    settleAll();
    await click('[data-setting="theme-dark"] button');
    expect(isMoving($('#theme-gallery-dark').parentElement!)).toBe(true);
    await click('[data-setting="theme-dark"] button');
    expect(container.querySelector('#theme-gallery-dark')).toBeNull();
    settleAll();
    expect(container.querySelector('[data-motion-ghost]')).toBeNull();
  });
});
