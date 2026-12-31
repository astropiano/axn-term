import type { SessionViewPlugin } from './plugin';
import { registerIconPlugin } from '../iconModel';

/**
 * The registered session-view plugins. A leaf module: plugin files that need
 * the list import it from here, never from ./index (which imports them).
 * The list is empty until index.ts seeds it with the built-ins.
 */
let plugins: SessionViewPlugin[] = [];

/** Called once by index.ts with the built-in plugins, in list order. */
export function seedSessionViewPlugins(defaultPlugins: readonly SessionViewPlugin[]): void {
  plugins = [...defaultPlugins];

  plugins.forEach(registerIconPlugin);
}

export function getSessionViewPlugins(): readonly SessionViewPlugin[] {
  return plugins;
}

export function registerSessionViewPlugin(plugin: SessionViewPlugin): void {
  plugins = [...plugins.filter((p) => p.id !== plugin.id), plugin];
  registerIconPlugin(plugin);
}
