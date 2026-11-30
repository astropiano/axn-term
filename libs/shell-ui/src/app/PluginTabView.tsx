import { useMemo } from 'react';
import { Trans } from '@lingui/react/macro';
import { Puzzle } from 'lucide-react';
import type { EditorTab, ShellSession } from '../types';
import { EmptyState } from './EmptyState';
import type { PluginApi, SessionViewContext, SessionViewPlugin } from './session-plugins/plugin';

/**
 * A session tab drawn by a plugin (`editors[].kind === 'plugin'`): hands the
 * plugin's `renderTab` its api bound to the owning session. `plugin` is
 * unset while the plugin is disabled or no longer registered — the tab then
 * stays (it is persisted with the session) and says why it is empty.
 */
export function PluginTabView({
  plugin,
  session,
  tab,
  isVisible,
  buildApi,
}: {
  plugin: SessionViewPlugin | undefined;
  session: ShellSession;
  tab: EditorTab;
  isVisible: boolean;
  buildApi: (session: ShellSession, plugin: SessionViewPlugin) => SessionViewContext & PluginApi;
}) {
  // Rebuilt with the session snapshot; views must not key effects on `api`.
  const api = useMemo(
    () => (plugin ? buildApi(session, plugin) : undefined),
    [plugin, session, buildApi],
  );
  if (!plugin?.renderTab || !api) {
    const id = tab.plugin ?? '?';
    return (
      <EmptyState
        icon={<Puzzle />}
        title={<Trans>Plugin not available</Trans>}
        description={
          <Trans>
            This tab belongs to the <b>{id}</b> plugin, which is disabled or not installed. Enable it in Settings →
            Plugins, or close the tab.
          </Trans>
        }
      />
    );
  }
  return <>{plugin.renderTab({ tab, isVisible, api })}</>;
}
