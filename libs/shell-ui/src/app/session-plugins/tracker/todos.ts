import type { PluginSettings } from '../../pluginSettings';
import { trackerProviders, type TodoEntry, type TrackerProvider } from './model';
import { peek } from './store';

// Rail-side helpers (badge + pollers). Kept out of TrackerView.tsx so the
// plugin's eager entry does not pull the view body (boards, drawer, dnd-kit).

export function enabledProviders(settings: PluginSettings): TrackerProvider[] {
  return trackerProviders().filter((p) => p.enabled(settings));
}

export const todosKey = (p: TrackerProvider) => `todos:${p.id}`;

/** The todos loader the rail badge and the inbox share. */
export const todosLoader = (p: TrackerProvider, settings: PluginSettings) => () => p.listTodos!(settings);

/** Unread to-dos across providers — the rail badge. */
export function unreadTodos(settings: PluginSettings): number {
  let n = 0;
  for (const p of enabledProviders(settings)) {
    if (!p.listTodos) continue;
    const res = peek<TodoEntry[]>(todosKey(p));
    if (res.sk !== (p.settingsKey?.(settings) ?? '')) continue;
    n += (res.data ?? []).filter((x) => x.unread).length;
  }
  return n;
}
