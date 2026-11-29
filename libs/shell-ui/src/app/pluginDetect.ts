import type { PluginSettings } from './pluginSettings';
import type { SessionViewPlugin } from './session-plugins/plugin';

/** An opt-in plugin whose tool was found on the session PATH. */
export interface PluginDetection {
  plugin: SessionViewPlugin;
  /** The plugin's `detect` names that resolved. */
  found: string[];
}

/**
 * Attention-action id prefix for detect flags:
 * `plugin-detect:<enable|dismiss>:<pluginId>` — routed in ShellApp's
 * onAction, never to the (disabled) plugin itself.
 */
export const PLUGIN_DETECT_ACTION = 'plugin-detect:';

/**
 * Plugins the enable suggestion flags: opt-in (`defaultEnabled`
 * unset/false), `<id>.enabled` not written in plugins.yaml (a written
 * value — true or false — is a decision and is never re-suggested),
 * `detect` declared, and at least one declared executable resolved by
 * `SessionBackend.resolveProcess` in the session environment.
 */
export function pluginDetections(
  plugins: readonly SessionViewPlugin[],
  settings: PluginSettings,
  resolved: Record<string, boolean>,
): PluginDetection[] {
  return plugins
    .filter(
      (p) =>
        (p.detect?.length ?? 0) > 0 &&
        p.defaultEnabled !== true &&
        typeof settings[p.settingsKey ?? p.id]?.enabled !== 'boolean',
    )
    .map((plugin) => ({
      plugin,
      found: plugin.detect!.filter((n) => resolved[n]),
    }))
    .filter((d) => d.found.length > 0);
}
