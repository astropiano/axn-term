import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Fold } from '../../motion';
import { FontPicker } from '../FontPicker';
import { collectIconBag } from '../iconModel';
import { ErrorText, secondaryBtn } from '../pageParts';
import { availableLocales, localeNames } from '../../i18n';
import { useSessionBackend, useShellPlatform } from '../../services';
import { settingsFromYaml, settingsToYaml, useSettings } from '../../SettingsProvider';
import { defaultShellLineHeight, type AppSettings, type ThemeMode } from '../../themes';
import { SessionIconEditor } from './SessionIconEditor';
import {
  NumberControl,
  SegmentedControl,
  SelectControl,
  SwitchControl,
  TextControl,
  WithRow,
  type SettingGroup,
} from './SettingRow';
import { ThemeControl, ThemeGallery, useThemeChoice } from './ThemeControl';
import type { SettingsPage } from './pages';
import { shortcutSettings } from './shortcutSettings';
import { isMac } from '../../platform';

export type SettingsPageId = Exclude<SettingsPage, 'plugins'>;

/**
 * Every app setting (config.yaml), by page and section. A setting the
 * platform cannot offer is left out rather than disabled.
 */
export function useSettingsPages(): Record<SettingsPageId, SettingGroup[]> {
  const { t, i18n } = useLingui();
  const { settings, setTheme, updateSettings } = useSettings();
  const platform = useShellPlatform();
  const shell = useDefaultShell();
  const config = useConfigFile();
  const [gallery, setGallery] = useState<'light' | 'dark' | null>(null);
  const light = useThemeChoice('light', settings.lightTheme);
  const dark = useThemeChoice('dark', settings.darkTheme);

  const themeSetting = (mode: 'light' | 'dark') => {
    const { themes, selected, current } = mode === 'light' ? light : dark;
    const title = mode === 'light' ? t`Light theme` : t`Dark theme`;
    const open = gallery === mode;
    const galleryId = `theme-gallery-${mode}`;
    return {
      id: `theme-${mode}`,
      title,
      detail: current?.name ?? selected,
      keywords: `color colour scheme palette ${themes.map((theme) => theme.name).join(' ')}`,
      inline: true,
      group: true,
      control: (
        <ThemeControl
          theme={current}
          name={title}
          open={open}
          galleryId={galleryId}
          onToggle={() => setGallery(open ? null : mode)}
        />
      ),
      below: (
        <Fold open={open}>
          <ThemeGallery
            id={galleryId}
            label={title}
            themes={themes}
            selected={selected}
            onSelect={(id) => updateSettings(mode === 'light' ? { lightTheme: id } : { darkTheme: id })}
          />
        </Fold>
      ),
    };
  };

  return {
    general: [
      {
        title: t`App`,
        settings: [
          {
            id: 'language',
            title: t`Language`,
            keywords: `language locale translation ${Object.values(localeNames).join(' ')}`,
            control: (
              <SelectControl<NonNullable<AppSettings['language']>>
                value={settings.language ?? 'system'}
                options={[
                  { value: 'system', label: t`System` },
                  ...availableLocales.map((loc) => ({ value: loc, label: localeNames[loc] })),
                ]}
                onChange={(language) => updateSettings({ language })}
              />
            ),
          },
        ],
      },
      {
        title: t`Sessions`,
        settings: [
          {
            id: 'new-session-button',
            title: t`New session button`,
            detail: t`Where the + appears in the session panel.`,
            keywords: 'new session button placement workspace header list both plus',
            control: (
              <SelectControl
                value={settings.newSessionButton ?? 'both'}
                options={[
                  { value: 'both', label: t`List and workspace header` },
                  { value: 'list', label: t`End of session list` },
                  { value: 'header', label: t`Workspace header` },
                ]}
                onChange={(newSessionButton) => updateSettings({ newSessionButton })}
              />
            ),
          },
          {
            id: 'session-summaries',
            title: t`Session summaries`,
            detail: t`Show the text a program sets with axn-session-summary.`,
            keywords: 'session summaries axn-session-summary render',
            inline: true,
            control: (
              <SwitchControl
                checked={settings.sessionSummaries ?? true}
                onChange={(sessionSummaries) => updateSettings({ sessionSummaries })}
              />
            ),
          },
          {
            id: 'allow-external-commands',
            title: t`Let other programs start commands in new sessions`,
            detail: t`For launchers that use axn-term command axn-session create … --command. Any program running as you can then start a command here.`,
            keywords: 'allow external commands axn-term command session create dashboard launcher security',
            inline: true,
            control: (
              <SwitchControl
                checked={settings.allowExternalCommands ?? false}
                onChange={(allowExternalCommands) => updateSettings({ allowExternalCommands })}
              />
            ),
          },
          {
            id: 'devin-task-parser',
            title: t`Enable devin task parser`,
            keywords: 'devin task parser enable',
            inline: true,
            control: (
              <SwitchControl
                checked={settings.devinTaskParserEnabled ?? false}
                onChange={(devinTaskParserEnabled) => updateSettings({ devinTaskParserEnabled })}
              />
            ),
          },
        ],
      },
      {
        title: t`Editor`,
        settings: [
          {
            id: 'editor-autosave',
            title: t`Editor autosave`,
            detail: t`Unsaved text is always kept while you switch views.`,
            keywords: 'editor auto save autosave files',
            control: (
              <SelectControl
                value={settings.editorAutoSave ?? 'off'}
                options={[
                  { value: 'off', label: t`Off` },
                  { value: 'afterDelay', label: t`After a short delay` },
                  { value: 'onFocusChange', label: t`When focus leaves the editor` },
                ]}
                onChange={(editorAutoSave) => updateSettings({ editorAutoSave })}
              />
            ),
          },
        ],
      },
    ],

    appearance: [
      {
        title: t`Theme`,
        settings: [
          {
            id: 'theme-mode',
            title: t`Mode`,
            detail: t`Auto follows your system.`,
            keywords: 'theme light dark auto appearance color scheme',
            group: true,
            control: (
              <SegmentedControl<ThemeMode>
                value={settings.theme}
                options={[
                  { value: 'light', label: t`Light` },
                  { value: 'dark', label: t`Dark` },
                  { value: 'auto', label: t`Auto` },
                ]}
                onChange={setTheme}
              />
            ),
          },
          ...(settings.theme !== 'dark' ? [themeSetting('light')] : []),
          ...(settings.theme !== 'light' ? [themeSetting('dark')] : []),
        ],
      },
      {
        title: t`Interface`,
        settings: [
          {
            id: 'ui-zoom',
            title: t`UI zoom`,
            detail: t`In percent. The terminal has its own text size.`,
            keywords: 'ui zoom scale percent size bigger smaller',
            inline: true,
            control: (
              <NumberControl
                value={settings.uiZoom}
                fallback={100}
                min={50}
                max={200}
                step={10}
                onChange={(uiZoom) => updateSettings({ uiZoom })}
              />
            ),
          },
          {
            id: 'ui-font',
            title: t`Interface font`,
            detail: t`For the rail, session panel, tabs and dialogs.`,
            keywords: 'interface font ui font family chrome system',
            below: (
              <WithRow>
                {(row) => (
                  <FontPicker
                    id={row.id}
                    describedBy={row.detailId}
                    kind="ui"
                    value={settings.uiFontFamily ?? ''}
                    onCommit={(uiFontFamily) => updateSettings({ uiFontFamily })}
                    placeholder={t`System font`}
                    defaultLabel={t`System font`}
                  />
                )}
              </WithRow>
            ),
          },
        ],
      },
      {
        title: t`Session panel`,
        settings: [
          {
            id: 'panel-font-size',
            title: t`Panel text size`,
            detail: t`In pixels. The rest of the panel scales with it.`,
            keywords: 'panel font size',
            inline: true,
            control: (
              <NumberControl
                value={settings.panelFontSize}
                fallback={12}
                min={6}
                max={30}
                onChange={(panelFontSize) => updateSettings({ panelFontSize })}
              />
            ),
          },
          {
            id: 'panel-font',
            title: t`Panel font`,
            keywords: 'panel font family',
            below: (
              <WithRow>
                {(row) => (
                  <FontPicker
                    id={row.id}
                    kind="ui"
                    value={settings.panelFontFamily ?? ''}
                    onCommit={(panelFontFamily) => updateSettings({ panelFontFamily })}
                    placeholder={t`Interface font`}
                    defaultLabel={t`Interface font`}
                  />
                )}
              </WithRow>
            ),
          },
          {
            id: 'session-icons',
            title: t`Session icons`,
            detail: t`The icon a session shows while a program runs in it.`,
            keywords: 'session icons lucide svg executable mapping plugin',
            group: true,
            below: (
              <SessionIconEditor
                icons={collectIconBag(settings)}
                updateIcons={(key, value) => {
                  const customIcons = { ...(settings.customIcons ?? {}) };
                  const sessionIcons = { ...(settings.sessionIcons ?? {}) };
                  const pluginIcons = { ...(settings.pluginIcons ?? {}) };
                  if (value === undefined) delete customIcons[key];
                  else customIcons[key] = value;
                  delete sessionIcons[key];
                  delete pluginIcons[key];
                  updateSettings({ customIcons, sessionIcons, pluginIcons });
                }}
              />
            ),
          },
        ],
      },
    ],

    terminal: [
      {
        title: t`Shell`,
        settings: [
          {
            id: 'default-shell',
            title: t`Default shell`,
            detail: t`For new sessions. Leave it empty to use the system $SHELL.`,
            keywords: 'default shell bash zsh fish program path',
            below: (
              <div className="flex flex-wrap items-center gap-2">
                <TextControl mono value={shell.value} placeholder="/bin/bash" onChange={shell.set} />
                <button type="button" onClick={shell.useSystem} className={secondaryBtn}>
                  <Trans>Use system shell</Trans>
                </button>
              </div>
            ),
          },
        ],
      },
      {
        title: t`Text`,
        settings: [
          {
            id: 'shell-font',
            title: t`Terminal font`,
            keywords: 'shell font terminal font family nerd monospace',
            below: (
              <WithRow>
                {(row) => (
                  <FontPicker
                    id={row.id}
                    kind="mono"
                    value={settings.shellFontFamily ?? ''}
                    onCommit={(shellFontFamily) => updateSettings({ shellFontFamily })}
                    placeholder={t`Built-in font`}
                    defaultLabel={t`Built-in font`}
                  />
                )}
              </WithRow>
            ),
          },
          {
            id: 'shell-font-size',
            title: t`Text size`,
            detail: t`In pixels.`,
            keywords: 'shell terminal font size',
            inline: true,
            control: (
              <NumberControl
                value={settings.shellFontSize}
                fallback={14}
                min={6}
                max={40}
                onChange={(shellFontSize) => updateSettings({ shellFontSize })}
              />
            ),
          },
          {
            id: 'shell-line-height',
            title: t`Line height`,
            detail: t`As a multiple of the text size.`,
            keywords: 'shell terminal font line height spacing',
            inline: true,
            control: (
              <NumberControl
                value={settings.shellLineHeight}
                fallback={defaultShellLineHeight}
                min={1}
                max={2}
                step={0.05}
                onChange={(shellLineHeight) => updateSettings({ shellLineHeight })}
              />
            ),
          },
        ],
      },
      {
        title: t`Behavior`,
        settings: [
          {
            id: 'terminal-clipboard',
            title: t`Clipboard writes from programs`,
            detail: t`Programs such as Claude Code copy text for you (OSC 52). Only the terminal you are in can replace your clipboard.`,
            keywords: 'terminal clipboard osc 52 copy programs',
            control: (
              <SelectControl
                value={settings.terminalClipboardWrites ?? 'focused'}
                options={[
                  { value: 'focused', label: t`Only from the focused terminal` },
                  { value: 'off', label: t`Off` },
                ]}
                onChange={(terminalClipboardWrites) => updateSettings({ terminalClipboardWrites })}
              />
            ),
          },
          {
            id: 'terminal-renderer',
            title: t`Terminal renderer`,
            detail: t`Auto draws with the GPU and falls back by itself. Change it only if text looks wrong.`,
            keywords: 'terminal renderer webgl canvas dom auto gpu glitch',
            control: (
              <SelectControl
                value={settings.terminalRenderer ?? 'auto'}
                options={[
                  { value: 'auto', label: t`Auto (WebGL → canvas → DOM)` },
                  { value: 'webgl', label: 'WebGL' },
                  { value: 'canvas', label: 'Canvas' },
                  { value: 'dom', label: 'DOM' },
                ]}
                onChange={(terminalRenderer) => updateSettings({ terminalRenderer })}
              />
            ),
          },
        ],
      },
    ],

    shortcuts: shortcutSettings({ mac: isMac, windowKeys: platform.windowShortcuts === true }, (descriptor) =>
      i18n._(descriptor),
    ),
    remote: [
      {
        title: t`Remote access`,
        settings: [
          {
            id: 'remote-enabled',
            title: t`Enable remote`,
            detail: t`Shows Remote in the rail, where you pair devices and share this one. Off also stops sharing through a server.`,
            keywords: 'remote access ramphastos authority session token url hosting publish rail',
            inline: true,
            control: (
              <SwitchControl
                checked={settings.remoteEnabled ?? Boolean(settings.remoteAuthorityUrl)}
                onChange={(remoteEnabled) => updateSettings({ remoteEnabled })}
              />
            ),
          },
          ...(platform.host
            ? [
                {
                  id: 'host-auto-start',
                  title: t`Start hosting automatically`,
                  detail: t`Devices on your network can connect again as soon as axn-term opens. Paired devices stay paired.`,
                  keywords: 'remote access hosting start automatically share sidecar',
                  inline: true,
                  control: (
                    <SwitchControl
                      checked={Boolean(settings.hostAutoStart)}
                      onChange={(on) => updateSettings({ hostAutoStart: on || undefined })}
                    />
                  ),
                },
              ]
            : []),
        ],
      },
    ],

    files: [
      {
        title: t`Config file`,
        settings: [
          {
            id: 'config-file',
            title: t`Import or export settings`,
            detail: t`Import replaces all settings with the picked config.yaml.`,
            keywords: 'config file import export yaml backup',
            group: true,
            control: (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => void config.importFile()} className={secondaryBtn}>
                  <Trans>Import…</Trans>
                </button>
                <button type="button" onClick={() => void config.exportFile()} className={secondaryBtn}>
                  <Trans>Export…</Trans>
                </button>
              </div>
            ),
            below: (
              <>
                <p className="break-words text-xs text-[var(--text-secondary)]">
                  {platform.configStore
                    ? t`Stored in ~/.axn-term/config.yaml`
                    : t`Stored in browser localStorage`}{' '}
                  <span role="status" className="text-[var(--text-primary)]">
                    {config.note}
                  </span>
                </p>
                {config.error && <ErrorText>{config.error}</ErrorText>}
              </>
            ),
          },
        ],
      },
      ...(platform.openLogDir
        ? [
            {
              title: t`Logs`,
              settings: [
                {
                  id: 'log-level',
                  title: t`Log level`,
                  detail: t`Applies at once. The LOG_LEVEL environment variable overrides it.`,
                  keywords: 'log level logging debug trace diagnostics',
                  control: (
                    <SelectControl
                      value={settings.logLevel ?? 'info'}
                      options={(['error', 'warn', 'info', 'debug', 'trace'] as const).map((value) => ({
                        value,
                        label: value,
                      }))}
                      onChange={(logLevel) => updateSettings({ logLevel })}
                    />
                  ),
                },
                {
                  id: 'log-folder',
                  title: t`Log folder`,
                  keywords: 'log folder directory open diagnostics',
                  group: true,
                  inline: true,
                  control: (
                    <button type="button" onClick={() => platform.openLogDir?.()} className={secondaryBtn}>
                      <Trans>Open log folder…</Trans>
                    </button>
                  ),
                },
              ],
            },
          ]
        : []),
    ],
  };
}

/** The shell field: shows the system's shell while none is configured. */
function useDefaultShell() {
  const { settings, updateSettings } = useSettings();
  const backend = useSessionBackend();
  const [value, setValue] = useState(settings.defaultShell ?? '');

  useEffect(() => {
    setValue(settings.defaultShell ?? '');
  }, [settings.defaultShell]);

  useEffect(() => {
    if (settings.defaultShell) return;
    backend.getDefaultShell?.()
      .then((shell) => setValue(shell))
      .catch(() => {});
  }, [settings.defaultShell, backend]);

  const set = (next: string) => {
    setValue(next);
    updateSettings({ defaultShell: next });
  };
  const useSystem = async () => {
    try {
      set((await backend.getDefaultShell?.()) ?? '');
    } catch {
      // ignore
    }
  };
  return { value, set, useSystem: () => void useSystem() };
}

function useConfigFile() {
  const { t } = useLingui();
  const { settings, replaceSettings } = useSettings();
  const platform = useShellPlatform();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  async function importFile() {
    setError(null);
    setNote(null);
    const text = await platform.configFileStorage.load().catch(() => null);
    if (text === null) return;
    try {
      const parsed = settingsFromYaml(text);
      if (!parsed) {
        setError(t`Not a valid config.yaml — expected a YAML mapping.`);
        return;
      }
      replaceSettings(parsed);
      setNote(t`Imported.`);
    } catch {
      setError(t`Could not parse the file as YAML.`);
    }
  }

  async function exportFile() {
    setError(null);
    setNote(null);
    try {
      await platform.configFileStorage.save(settingsToYaml(settings), 'config.yaml');
      setNote(t`Exported.`);
    } catch {
      setError(t`Export failed.`);
    }
  }

  return { error, note, importFile, exportFile };
}
