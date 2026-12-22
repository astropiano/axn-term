import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRight } from 'lucide-react';
import { useSettings } from '../../SettingsProvider';
import type { ShellSession, Workspace } from '../../types';
import { SessionIconGlyph, PluginIcon } from '../iconGlyph';
import { collectIconBag, pluginIconKey, pluginIconOverride } from '../iconModel';
import { Card, CardNote, Section, Switch } from '../pageParts';
import { usePanelStatus } from '../panelStatus';
import { usePluginSettings } from '../PluginSettingsProvider';
import { getFilePreviewPlugins, isFilePreviewEnabled, type FilePreviewPlugin } from '../preview-plugins';
import {
  getSessionViewPlugins,
  isPluginEnabled,
  pluginDependencies,
  type PluginSettingField,
  type SessionViewPlugin,
} from '../session-plugins';
import { isSandboxedPlugin } from '../session-plugins/sandbox';
import { matchesQuery, SelectControl, SettingRow, SwitchControl, TextControl, type Setting } from './SettingRow';

export type PluginEntry =
  | { kind: 'session'; plugin: SessionViewPlugin }
  | { kind: 'preview'; plugin: FilePreviewPlugin };

export const pluginKey = (entry: PluginEntry) => `${entry.kind}:${entry.plugin.id}`;

const sectionKey = (entry: PluginEntry) => entry.plugin.settingsKey ?? entry.plugin.id;

const fieldsOf = (entry: PluginEntry): readonly PluginSettingField[] =>
  (entry.kind === 'session' && entry.plugin.settings) || [];

export function pluginEntries(): PluginEntry[] {
  return [
    ...getSessionViewPlugins().map((plugin): PluginEntry => ({ kind: 'session', plugin })),
    ...getFilePreviewPlugins().map((plugin): PluginEntry => ({ kind: 'preview', plugin })),
  ];
}

/** Plugins found by name or id, or by one of the options they offer. */
export function matchingPlugins(query: string): PluginEntry[] {
  return pluginEntries().filter(
    (entry) =>
      matchesQuery(query, entry.plugin.title, entry.plugin.id, entry.plugin.settingsKey) ||
      matchingFields(entry, query).length > 0,
  );
}

const matchingFields = (entry: PluginEntry, query: string) =>
  fieldsOf(entry).filter((field) => matchesQuery(query, entry.plugin.title, field.label, field.description));

/** Whether a plugin runs, what keeps it from running, and the call that switches it. */
function usePluginState() {
  const { pluginSettings, updatePluginSection } = usePluginSettings();
  const all = getSessionViewPlugins();
  const dependencies = (entry: PluginEntry) =>
    entry.kind === 'session' ? pluginDependencies(entry.plugin, pluginSettings, all) : [];
  return {
    enabled: (entry: PluginEntry) =>
      entry.kind === 'session'
        ? isPluginEnabled(entry.plugin, pluginSettings, all)
        : isFilePreviewEnabled(entry.plugin, pluginSettings),
    dependencies,
    /** Names of the plugins it needs that are off or missing. */
    missing: (entry: PluginEntry) =>
      dependencies(entry)
        .filter(({ met }) => !met)
        .map(({ dep }) => all.find((p) => p.id === dep.id || p.settingsKey === dep.id)?.title ?? dep.id)
        .join(', '),
    setEnabled: (entry: PluginEntry, enabled: boolean) => updatePluginSection(sectionKey(entry), { enabled }),
  };
}

/** A card of plugins: the row opens a plugin's options, the switch turns it on or off. */
export function PluginList({
  title,
  entries,
  query,
  onOpen,
}: {
  title: string;
  entries: readonly PluginEntry[];
  /** While searching: name the options that matched. */
  query?: string;
  onOpen: (entry: PluginEntry) => void;
}) {
  const { t } = useLingui();
  const { enabled, missing, setEnabled } = usePluginState();
  if (entries.length === 0) return null;
  const on = entries.filter(enabled).length;
  const total = entries.length;
  return (
    <Section title={title} note={query ? undefined : t`${on} of ${total} on`}>
      <Card>
        {entries.map((entry) => {
          const { plugin } = entry;
          const active = enabled(entry);
          const needs = missing(entry);
          const found = query ? matchingFields(entry, query).map((field) => field.label) : [];
          return (
            <div key={pluginKey(entry)} className="flex items-center pr-3.5">
              <button
                type="button"
                data-plugin={pluginKey(entry)}
                onClick={() => onOpen(entry)}
                className="group flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-[var(--radius-lg)] py-2 pl-3.5 pr-3 text-left pointer-coarse:min-h-12"
              >
                <span className={`flex shrink-0 ${active ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'}`}>
                  <PluginIcon plugin={plugin} className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-[13px] font-medium leading-[18px]">{plugin.title}</span>
                  {needs ? (
                    <span className="block break-words text-xs text-[var(--text-secondary)]">{t`Needs ${needs}`}</span>
                  ) : null}
                  {found.length > 0 ? (
                    <span className="block break-words text-xs text-[var(--text-secondary)]">{found.join(' · ')}</span>
                  ) : null}
                </span>
                <ChevronRight
                  aria-hidden
                  className="h-4 w-4 shrink-0 text-[var(--text-tertiary)] group-hover:text-[var(--text-primary)]"
                />
              </button>
              <Switch label={plugin.title} checked={active} onChange={() => setEnabled(entry, !active)} />
            </div>
          );
        })}
      </Card>
    </Section>
  );
}

/** One plugin: what it is, its switch, and every option it declares. */
export function PluginPage({
  entry,
  sessions,
  workspaces,
}: {
  entry: PluginEntry;
  sessions: readonly ShellSession[];
  workspaces: readonly Workspace[];
}) {
  const { t } = useLingui();
  const { pluginSettings, updatePluginSection } = usePluginSettings();
  const { enabled, dependencies, setEnabled } = usePluginState();
  // Plugins currently publishing a panel status group — they get the
  // Status display choice even without a detailed rail item.
  const statusSources = new Set(usePanelStatus().map((g) => g.source));
  const { plugin } = entry;
  const key = sectionKey(entry);
  const section = pluginSettings[key] ?? {};
  const session = entry.kind === 'session' ? entry.plugin : null;
  const active = enabled(entry);

  const fields = [...fieldsOf(entry)];
  // Standard choice for plugins with status in the panel's stack or a
  // heavier rail form: the panel accordion, or the rail only — the detailed
  // rail item where the plugin has one, else its plain icon. Unset ('auto')
  // means the rail on touch devices for detailed items and the panel
  // otherwise.
  if (session && (session.renderRailDetail || statusSources.has(session.id))) {
    fields.push({
      key: 'statusDisplay',
      label: t`Status display`,
      description: session.renderRailDetail
        ? t`Where this plugin's status meters appear. Auto uses the rail on touch devices and the session panel otherwise.`
        : t`Show this plugin's status as an accordion in the session panel, or keep only its rail icon.`,
      type: 'string',
      default: 'auto',
      options: [
        { value: 'auto', label: t`Auto` },
        { value: 'panel', label: t`Panel accordion` },
        { value: 'rail', label: session.renderRailDetail ? t`Rail item` : t`Rail icon only` },
      ],
    });
  }
  const custom = session?.renderSettings?.({
    settings: section,
    update: (patch) => updatePluginSection(key, patch),
    sessions,
    workspaces,
  });

  return (
    <>
      <div className="flex items-center gap-3">
        <span
          aria-hidden
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] ${
            active ? 'bg-[var(--fill-accent)] text-[var(--accent)]' : 'bg-[var(--fill-1)] text-[var(--text-secondary)]'
          }`}
        >
          <PluginIcon plugin={plugin} className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0 flex-1 text-xs leading-[17px] text-[var(--text-secondary)]">
          <label htmlFor="plugin-enabled" className="block break-words text-[13px] font-semibold leading-[18px] text-[var(--text-primary)]">
            {active ? t`On` : t`Off`}
          </label>
          <div className="break-words">
            {session ? t`Session plugin` : t`File preview`} · <span className="font-mono text-[11px]">{key}</span>
            {plugin.version && (
              <>
                {' · v'}
                <span className="font-mono text-[11px]">{plugin.version}</span>
              </>
            )}
          </div>
          {dependencies(entry).map(({ dep, met }) => (
            <div key={dep.id} className={met ? undefined : 'text-[var(--orange)]'}>
              {t`requires ${dep.id}${dep.version ? ` ${dep.version}` : ''}`}
              {met ? '' : ` — ${t`unmet, plugin disabled`}`}
            </div>
          ))}
          {session && isSandboxedPlugin(session) && (
            <div>
              {session.sandbox.manifest.permissions?.length ? (
                <>
                  <Trans>permissions:</Trans>{' '}
                  <span className="font-mono text-[11px] text-[var(--text-primary)]">
                    {session.sandbox.manifest.permissions.join(', ')}
                  </span>
                </>
              ) : (
                <Trans>sandboxed — no permissions (no shell, files or terminal access)</Trans>
              )}
            </div>
          )}
        </div>
        <Switch id="plugin-enabled" label={plugin.title} checked={active} onChange={() => setEnabled(entry, !active)} />
      </div>

      <Card>
        {fields.map((field) => (
          <SettingRow
            key={field.key}
            setting={fieldSetting(field, section, (value) => updatePluginSection(key, { [field.key]: value }))}
          />
        ))}
        {plugin.logo !== undefined && <PluginLogo plugin={plugin} />}
        {custom ? <div className="p-3.5">{custom}</div> : null}
        {fields.length === 0 && plugin.logo === undefined && !custom ? (
          <CardNote>
            <Trans>This plugin declares no settings.</Trans>
          </CardNote>
        ) : null}
      </Card>

      <p className="text-xs text-[var(--text-secondary)]">
        <Trans>Stored in ~/.axn-term/plugins.yaml</Trans>
      </p>
    </>
  );
}

function fieldSetting(
  field: PluginSettingField,
  section: Record<string, unknown>,
  onChange: (value: boolean | number | string) => void,
): Setting {
  const value = section[field.key] ?? field.default;
  const row = { id: `plugin-${field.key}`, title: field.label, detail: field.description };
  if (field.type === 'boolean') {
    return { ...row, inline: true, control: <SwitchControl checked={value !== false} onChange={onChange} /> };
  }
  if (field.options) {
    return {
      ...row,
      control: (
        <SelectControl value={typeof value === 'string' ? value : ''} options={field.options} onChange={onChange} />
      ),
    };
  }
  return {
    ...row,
    control: (
      <TextControl
        type={field.secret ? 'password' : field.type === 'number' ? 'number' : 'text'}
        value={typeof value === 'number' || typeof value === 'string' ? value : ''}
        onChange={(text) => onChange(field.type === 'number' ? Number(text) : text)}
      />
    ),
  };
}

/**
 * Editable logo override — only rendered for plugins that declare `logo`
 * (the has-an-icon capability). Reads the merged icon bag so an entry set
 * through the Session icons editor shows here too; for agent plugins the
 * plugin id is the process name, so this field and that row edit the same
 * icon.
 */
function PluginLogo({
  plugin,
}: {
  plugin: { id: string; iconKey?: string; logo?: string; processPattern?: RegExp };
}) {
  const { t } = useLingui();
  const { settings, updateSettings } = useSettings();
  const key = pluginIconKey(plugin);
  const override = pluginIconOverride(collectIconBag(settings), plugin) ?? '';
  const [draft, setDraft] = useState<string | null>(null);

  function commit() {
    if (draft === null) return;
    const value = draft.trim();
    const customIcons = { ...(settings.customIcons ?? {}) };
    const sessionIcons = { ...(settings.sessionIcons ?? {}) };
    const pluginIcons = { ...(settings.pluginIcons ?? {}) };
    if (value) customIcons[key] = value;
    else delete customIcons[key];
    // the key itself, and an entry an earlier version left under the id
    for (const k of new Set([key, plugin.id])) {
      if (k !== key) delete customIcons[k];
      delete sessionIcons[k];
      delete pluginIcons[k];
    }
    updateSettings({ customIcons, sessionIcons, pluginIcons });
    setDraft(null);
  }

  const value = draft ?? override;
  return (
    <SettingRow
      setting={{
        id: 'plugin-logo',
        title: t`Logo`,
        detail: plugin.processPattern
          ? t`Also used as the session icon while this process is foreground.`
          : t`A Lucide icon name or an SVG tag.`,
        control: (
          <div className="flex items-center gap-2">
            <SessionIconGlyph value={value.trim() || plugin.logo || 'Puzzle'} className="h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <TextControl
                mono
                value={value}
                placeholder={plugin.logo ?? 'Puzzle'}
                onChange={setDraft}
                onBlur={commit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commit();
                  if (e.key === 'Escape' && draft !== null) {
                    // Only drop the edit — the settings dialog stays open.
                    e.stopPropagation();
                    setDraft(null);
                  }
                }}
              />
            </div>
          </div>
        ),
      }}
    />
  );
}
