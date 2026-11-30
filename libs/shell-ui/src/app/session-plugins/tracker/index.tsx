import { t } from '@lingui/core/macro';
import { RailItem } from '../../RailItem';
import { PluginIcon } from '../../SessionPanel';
import { usePluginSettings } from '../../PluginSettingsProvider';
import type { PluginSettings } from '../../pluginSettings';
import type { SessionViewPlugin } from '../plugin';
import { githubProvider } from './github';
import { gitlabProvider } from './gitlab';
import { jiraProvider } from './jira';
import { registerTrackerProvider, type TodoEntry, type TrackerProvider } from './model';
import { useResource, useStoreVersion } from './store';
import { lazyView } from '../../lazyView';
import { enabledProviders, todosKey, todosLoader, unreadTodos } from './todos';
import type { TrackerAppState } from './TrackerView';

// The view body (boards, drawer, dnd-kit) loads on first open.
const TrackerView = lazyView(() => import('./TrackerView').then((m) => m.TrackerView));

/**
 * tracker — one view over the issue trackers a developer works in: an
 * Inbox (GitHub notifications, GitLab to-dos, Jira work assigned to you),
 * Boards (GitHub Projects v2, GitLab issue boards, Jira agile boards) with
 * drag-to-move between states, and an issue drawer with the conversation,
 * close/reopen or workflow transitions, assign-me, comments and "Start
 * worktree". GitHub/GitLab go through the gh/glab logins; Jira reuses the
 * jira plugin's. Providers live in `./github`, `./gitlab`, `./jira` behind
 * the generic `TrackerProvider` (`./model`).
 */

registerTrackerProvider(githubProvider);
registerTrackerProvider(gitlabProvider);
registerTrackerProvider(jiraProvider);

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

function TrackerRail({ viewActive, toggleView }: { viewActive: boolean; toggleView: () => void }) {
  const { pluginSettings: settings } = usePluginSettings();
  useStoreVersion();
  const providers = enabledProviders(settings).filter((p) => p.listTodos);
  const unread = unreadTodos(settings);
  return (
    <>
      {providers.map((p) => (
        <TodoPoller key={p.id} provider={p} settings={settings} />
      ))}
      <RailItem
        title={t`Tracker`}
        status={unread > 0 ? t`${unread} unread to-dos` : undefined}
        onClick={toggleView}
        active={viewActive}
        badge={unread > 0 ? unread : undefined}
        badgeTone="accent"
      >
        <PluginIcon plugin={trackerPlugin} />
      </RailItem>
    </>
  );
}

export const trackerPlugin: SessionViewPlugin = {
  id: 'tracker',
  title: 'Tracker',
  logo: 'KanbanSquare',
  defaultEnabled: false,
  settings: [
    { key: 'github', label: 'GitHub', description: 'Projects, notifications and issues through your gh login.', type: 'boolean', default: true },
    { key: 'githubHost', label: 'GitHub host', description: 'GitHub Enterprise host. Empty: github.com.', type: 'string', default: '' },
    {
      key: 'githubStatusField',
      label: 'GitHub board field',
      description: 'The single-select project field whose options are the board columns.',
      type: 'string',
      default: 'Status',
    },
    { key: 'gitlab', label: 'GitLab', description: 'Issue boards, to-dos and issues through your glab login.', type: 'boolean', default: true },
    { key: 'gitlabHost', label: 'GitLab host', description: 'Self-managed GitLab host. Empty: gitlab.com.', type: 'string', default: '' },
    {
      key: 'gitlabBoards',
      label: 'GitLab boards',
      description: 'Projects or groups whose issue boards to show, comma-separated (group/project, group).',
      type: 'string',
      default: '',
    },
    { key: 'jira', label: 'Jira', description: "Boards and assigned work through the Jira plugin's login.", type: 'boolean', default: true },
  ],
  renderRail: ({ viewActive, toggleView }) => <TrackerRail viewActive={viewActive} toggleView={toggleView} />,
  renderView: ({ appState, updateAppState, sessions, selectedSessionId, selectSession, close }) => (
    <TrackerView
      appState={(appState ?? {}) as TrackerAppState}
      updateAppState={updateAppState}
      sessions={sessions}
      selectedSessionId={selectedSessionId}
      selectSession={selectSession}
      close={close}
    />
  ),
};
