import type { ComponentProps } from 'react';
import { SessionItem, usePanelPluginApi } from './SessionPanel';

const noop = () => {};
const actions = {
  onSelect: noop,
  onOpenIde: noop,
  onRename: noop,
  onDuplicate: noop,
  onCloseSession: noop,
  onOpenSubShell: () => undefined,
  onTurnIntoWorkspace: noop,
  updateSession: noop,
  onOpenBrowser: noop,
  onDragStart: noop,
  onDragEnd: noop,
  onDragOver: noop,
  onDrop: noop,
};

/** A session card for stories: real plugin fields, actions that do nothing. */
export function StorySessionItem(
  props: Pick<ComponentProps<typeof SessionItem>, 'session' | 'allSessions' | 'isSelected' | 'taskState' | 'plugins'>,
) {
  const workspaces = [{ id: 'w1', name: 'ai-accelerator' }];
  const pluginApi = usePanelPluginApi({
    ...actions,
    workspaces,
    plugins: props.plugins,
    mergePluginState: noop,
    onOpenTab: noop,
    onAddSession: noop,
    pluginData: {},
    mergePluginData: noop,
  });
  return (
    <SessionItem
      {...actions}
      {...props}
      workspaces={workspaces}
      pluginApi={pluginApi}
      isDragging={false}
      dropBefore={false}
    />
  );
}
