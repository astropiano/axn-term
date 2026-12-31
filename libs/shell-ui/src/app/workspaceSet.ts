import type { AppSettings } from '../themes';
import type { WindowState } from '../types';
import type { PluginSettings } from './pluginSettings';
import type { SessionViewPlugin } from './session-plugins';

/**
 * A workspace set is a file people keep and pass on: tokens stay out of it,
 * and opening one keeps the tokens this device has.
 */

type SecretFields = readonly Pick<SessionViewPlugin, 'id' | 'settingsKey' | 'settings'>[];

function secretKeys(plugins: SecretFields): [section: string, key: string][] {
  return plugins.flatMap((p) =>
    (p.settings ?? [])
      .filter((field) => field.secret)
      .map((field): [string, string] => [p.settingsKey ?? p.id, field.key]),
  );
}

export function buildWorkspaceSet(
  windowState: WindowState,
  settings: AppSettings,
  pluginSettings: PluginSettings,
  plugins: SecretFields,
) {
  const publicPluginSettings = { ...pluginSettings };
  for (const [section, key] of secretKeys(plugins)) {
    if (!publicPluginSettings[section]) continue;
    const { [key]: _secret, ...rest } = publicPluginSettings[section];
    publicPluginSettings[section] = rest;
  }
  const { remoteAuthorityToken: _token, ...publicSettings } = settings;
  return { version: 1, windowState, settings: publicSettings, pluginSettings: publicPluginSettings };
}

/** `imported` with the secrets it does not name taken from `current`. */
export function keepPluginSecrets(
  imported: PluginSettings,
  current: PluginSettings,
  plugins: SecretFields,
): PluginSettings {
  const out = { ...imported };
  for (const [section, key] of secretKeys(plugins)) {
    const secret = current[section]?.[key];
    if (secret === undefined || out[section]?.[key] !== undefined) continue;
    out[section] = { ...out[section], [key]: secret };
  }
  return out;
}
