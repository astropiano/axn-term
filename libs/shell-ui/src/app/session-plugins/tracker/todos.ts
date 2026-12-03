import type { PluginSettings } from '../../pluginSettings';
import type { TodoEntry, TrackerProvider } from './model';
import { peek } from './store';

// Rail-side helpers (badge + poller). Kept out of TrackerView.tsx so a
// plugin's eager entry does not pull the view body (boards, drawer, dnd-kit).

export const todosKey = (p: TrackerProvider) => `todos:${p.id}`;

/** The todos loader the rail badge and the inbox share. */
export const todosLoader = (p: TrackerProvider, settings: PluginSettings) => () => p.listTodos!(settings);

/** Unread to-dos of `provider` — its plugin's rail badge. */
export function unreadTodos(provider: TrackerProvider, settings: PluginSettings): number {
  if (!provider.listTodos || !provider.enabled(settings)) return 0;
  const res = peek<TodoEntry[]>(todosKey(provider));
  if (res.sk !== (provider.settingsKey?.(settings) ?? '')) return 0;
  return (res.data ?? []).filter((x) => x.unread).length;
}
