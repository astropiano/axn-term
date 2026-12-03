import type { ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { RailItem } from '../../RailItem';
import { usePluginSettings } from '../../PluginSettingsProvider';
import { lazyView } from '../../lazyView';
import type { PluginSettings } from '../../pluginSettings';
import type { TodoEntry, TrackerProvider } from './model';
import { useResource, useStoreVersion } from './store';
import { todosKey, todosLoader, unreadTodos } from './todos';
import type { TrackerAppState, TrackerViewProps } from './TrackerView';

/**
 * The pieces a tracker plugin (gh-issues, glab-issues, jira) shows its
 * tracker with: a rail item whose badge is the provider's unread to-dos
 * (kept fresh by a poller while the view is closed), and the shared
 * board/inbox/drawer view scoped to that one provider. The rail and the
 * poller are eager; the view body (boards, drawer, dnd-kit) is a lazy chunk.
 */

const LazyTrackerView = lazyView(() => import('./TrackerView').then((m) => m.TrackerView));

export const preloadTrackerView = () => LazyTrackerView.preload();

const RAIL_POLL = 2 * 60_000;

/** Keeps one provider's to-dos fresh for the badge while the view is closed. */
function TodoPoller({ provider, settings }: { provider: TrackerProvider; settings: PluginSettings }) {
  useResource<TodoEntry[]>(todosKey(provider), todosLoader(provider, settings), {
    ttl: RAIL_POLL,
    poll: RAIL_POLL,
    sk: provider.settingsKey?.(settings) ?? '',
  });
  return null;
}

export function TrackerRail({
  provider,
  title,
  icon,
  viewActive,
  toggleView,
}: {
  provider: TrackerProvider;
  title: string;
  icon: ReactNode;
  viewActive: boolean;
  toggleView: () => void;
}) {
  const { pluginSettings: settings } = usePluginSettings();
  useStoreVersion();
  const polling = !!provider.listTodos && provider.enabled(settings);
  const unread = unreadTodos(provider, settings);
  return (
    <>
      {polling && <TodoPoller provider={provider} settings={settings} />}
      <RailItem
        title={title}
        status={unread > 0 ? t`${unread} unread to-dos` : undefined}
        onClick={toggleView}
        active={viewActive}
        badge={unread > 0 ? unread : undefined}
        badgeTone="accent"
      >
        {icon}
      </RailItem>
    </>
  );
}

export function TrackerPluginView(
  props: Omit<TrackerViewProps, 'appState'> & { appState?: unknown },
) {
  return <LazyTrackerView {...props} appState={(props.appState ?? {}) as TrackerAppState} />;
}
