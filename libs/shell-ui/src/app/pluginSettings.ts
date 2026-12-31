import { load as loadYaml, dump as dumpYaml } from 'js-yaml';

/** pluginData key the shared activation digest is folded into on viewers
 * (`app:axn-plugins` on the wire). */
export const PLUGINS_ENABLED_DATA_KEY = 'axn-plugins';
/** Shared-plane key the enabled-flag digest publishes under. */
export const PLUGINS_ENABLED_SHARED_KEY = 'app:axn-plugins';

export interface PluginSettingsSection {
  /** Whether the plugin is active. When unset, `plugin.defaultEnabled` applies. */
  enabled?: boolean;
  [key: string]: unknown;
}

/**
 * plugins.yaml sections keyed by plugin id (or `settingsKey`). Each section is
 * a free-form object; kebab-case keys are normalized to camelCase so YAML like
 * `restore-session: true` is read as `restoreSession`.
 */
export type PluginSettings = Record<string, PluginSettingsSection>;

export const defaultPluginSettings: PluginSettings = {
  devin: { restoreSession: false },
};

function kebabToCamel(key: string): string {
  return key.replace(/-([a-zA-Z])/g, (_, c: string) => c.toUpperCase());
}

function normalizeSection(raw: unknown): PluginSettingsSection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: PluginSettingsSection = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    out[kebabToCamel(key)] = value;
  }
  return out;
}

export function normalizePluginSettings(raw: unknown): PluginSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...defaultPluginSettings };
  }
  const out: PluginSettings = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const section = normalizeSection(value);
    if (section) out[key] = section;
  }
  // Keep the devin defaults merged so a partial devin section still resolves.
  out.devin = { ...defaultPluginSettings.devin, ...out.devin };
  return migrateLegacyTracker(out);
}

/**
 * The retired `tracker` plugin kept GitHub/GitLab/Jira settings in one
 * `tracker:` section; they now live in `gh-issues`, `glab-issues` and
 * `jira`. A legacy key fills its new home only while that is unset, and a
 * tracker that was on (`tracker.enabled` with its `github`/`gitlab`/`jira`
 * flag not false) turns its plugin on unless that plugin says otherwise.
 * Jira only counts when its section is set up (`base-url`). The `tracker`
 * section itself is left alone.
 */
export function migrateLegacyTracker(settings: PluginSettings): PluginSettings {
  const legacy = settings.tracker;
  if (!legacy) return settings;
  const out = { ...settings };
  const fill = (id: string, key: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return;
    const sec = out[id] ?? {};
    if (sec[key] !== undefined) return;
    out[id] = { ...sec, [key]: value };
  };
  const on = legacy.enabled === true;
  fill('gh-issues', 'hostname', legacy.githubHost);
  fill('gh-issues', 'statusField', legacy.githubStatusField);
  if (on && legacy.github !== false) fill('gh-issues', 'enabled', true);
  fill('glab-issues', 'hostname', legacy.gitlabHost);
  fill('glab-issues', 'boards', legacy.gitlabBoards);
  if (on && legacy.gitlab !== false) fill('glab-issues', 'enabled', true);
  if (on && legacy.jira !== false && out.jira?.baseUrl) fill('jira', 'enabled', true);
  return out;
}

function camelToKebab(key: string): string {
  return key.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * Convert normalized settings back into a YAML-friendly object — section keys
 * go back to kebab-case so a UI-written plugins.yaml keeps the documented
 * style (e.g. `restoreSession` → `restore-session`).
 */
export function pluginSettingsToYaml(
  settings: PluginSettings,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, section] of Object.entries(settings)) {
    const s: Record<string, unknown> = {};
    for (const [sk, sv] of Object.entries(section)) {
      s[camelToKebab(sk)] = sv;
    }
    out[key] = s;
  }
  return out;
}

/** The explicit enabled flags, as the `app:axn-plugins` digest carries them. */
export function enabledFlags(settings: PluginSettings): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (const [key, section] of Object.entries(settings)) {
    if (typeof section.enabled === 'boolean') flags[key] = section.enabled;
  }
  return flags;
}

/**
 * Merge a shared enabled-flag digest ({settingsKey: bool}) into a
 * plugins.yaml document — the authority-side apply of `app:axn-plugins`
 * shared-state writes. Flags merge per section, other keys and unknown
 * sections are kept. Returns the updated yaml text, or null when the
 * existing file is unparseable (the UI already flags that separately).
 */
export function mergePluginEnabledYaml(
  raw: string | null | undefined,
  flags: Record<string, boolean>,
): string | null {
  let parsed: unknown = null;
  if (raw?.trim()) {
    try {
      parsed = loadYaml(raw);
    } catch {
      return null;
    }
    if (parsed != null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      return null;
    }
  }
  const settings = normalizePluginSettings(parsed);
  for (const [key, enabled] of Object.entries(flags)) {
    settings[key] = { ...settings[key], enabled };
  }
  return dumpYaml(pluginSettingsToYaml(settings));
}
