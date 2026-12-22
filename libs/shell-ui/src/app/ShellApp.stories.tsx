import { useMemo } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { SettingsProvider } from '../SettingsProvider';
import type { ShellPlatform } from '../platform';
import type { WindowState } from '../types';
import { ShellApp } from './ShellApp';
import { storyBackend, storyPlatform, storyPluginData, storySessions } from './storyMocks';

/**
 * The whole window on canned data: the place to look at how things move —
 * the rail mark, tool pages, the session panel, its blocks and sessions,
 * tabs, menus and dialogs. Turn on "reduce motion" in the browser to see the
 * short fades that replace it.
 */
function Window() {
  const platform = useMemo<ShellPlatform>(() => {
    const state = {
      id: 'main',
      workspaces: [
        { id: 'w1', name: 'axn-term' },
        { id: 'w2', name: 'docs' },
      ],
      sessions: storySessions,
      selectedWorkspaceId: 'w1',
      selectedSessionId: 'sess-1',
      pluginData: storyPluginData,
    } as unknown as WindowState;
    return {
      ...storyPlatform,
      stateStore: { ...storyPlatform.stateStore, load: () => Promise.resolve(state) },
    };
  }, []);
  const configStore = useMemo(() => {
    const theme = (globalThis as { __AXN_STORY_THEME__?: string }).__AXN_STORY_THEME__;
    return { load: () => Promise.resolve(theme ? `theme: ${theme}\n` : ''), save: () => Promise.resolve() };
  }, []);
  return (
    <SettingsProvider configStore={configStore}>
      <ShellApp
        backend={storyBackend}
        services={{ copyText: () => Promise.resolve(), openExternal: () => {} }}
        platform={platform}
        fileReader={() => undefined}
      />
    </SettingsProvider>
  );
}

const meta = {
  title: 'App/Window',
  component: Window,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Window>;
export default meta;

export const Default: StoryObj<typeof meta> = {};
