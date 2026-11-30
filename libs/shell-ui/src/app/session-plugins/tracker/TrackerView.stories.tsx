import { useEffect, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipHost } from '../../Tooltip';
import { StoryShellProviders, storySessions } from '../../storyMocks';
import { setTrackerExec } from './exec';
import { resetTrackerStore } from './store';
import { TRACKER_STORY_PLUGINS_YAML, trackerStoryExec } from './storyFixtures';
import { TrackerView, type TrackerAppState } from './TrackerView';
import { trackerPlugin } from './index';

/**
 * The tracker view against canned GitHub / GitLab / Jira responses — the
 * real providers parse them, only `exec` is faked. Drag cards between
 * columns, open a card or a to-do for the drawer, switch trackers in the
 * header.
 */
function TrackerExample({ initial, withRail }: { initial: TrackerAppState; withRail?: boolean }) {
  const [open, setOpen] = useState(!withRail);
  const [state, setState] = useState<TrackerAppState>(initial);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    resetTrackerStore();
    setTrackerExec((cmd) => new Promise((r) => setTimeout(() => r(trackerStoryExec(cmd)), 250)));
    setReady(true);
    return () => setTrackerExec(undefined);
  }, []);
  if (!ready) return null;
  return (
    <StoryShellProviders pluginsYaml={TRACKER_STORY_PLUGINS_YAML}>
      <TooltipHost />
      <div className="flex h-[720px] w-[1280px] overflow-hidden rounded border border-[var(--border)]">
        {withRail && (
          <div className="flex w-[var(--rail-w)] shrink-0 flex-col items-center gap-1 bg-[var(--chrome)] py-2 shadow-[inset_-1px_0_0_var(--hairline)]">
            {trackerPlugin.renderRail!({
              backend: undefined as never,
              pluginSettings: {},
              setAppAttention: () => {},
              viewActive: open,
              toggleView: () => setOpen((v) => !v),
              appState: state,
              updateAppState: () => {},
              sessions: storySessions,
              sessionApi: () => undefined,
            })}
          </div>
        )}
        <div className="min-w-0 flex-1">
        {open && withRail ? (
          // Through the plugin, like the app: the view body is a lazy chunk.
          trackerPlugin.renderView!({
            appState: state,
            updateAppState: (patch: Partial<TrackerAppState>) => setState((s) => ({ ...s, ...patch })),
            sessions: storySessions,
            selectedSessionId: storySessions[0]?.id,
            selectSession: () => {},
            close: () => setOpen(false),
          } as never)
        ) : open ? <TrackerView
          appState={state}
          updateAppState={(patch) => setState((s) => ({ ...s, ...patch }))}
          sessions={storySessions}
          selectedSessionId={storySessions[0]?.id}
          selectSession={() => {}}
          close={() => setOpen(false)}
        /> : <div className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">Session area</div>}
        </div>
      </div>
    </StoryShellProviders>
  );
}

const meta = {
  title: 'plugins/Tracker',
  component: TrackerExample,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof TrackerExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const GitHubBoard: Story = { args: { initial: { provider: 'github', mode: 'board' } } };
export const GitHubInbox: Story = { args: { initial: { provider: 'github', mode: 'inbox' } } };
/** 2,400 items in 24 pages: lanes fill as pages land, then render more on scroll. */
export const GitHubLargeBoard: Story = { args: { initial: { provider: 'github', mode: 'board', boards: { github: 'PVT_2' } } } };
export const GitHubLargeList: Story = { args: { initial: { provider: 'github', mode: 'board', layout: 'list', boards: { github: 'PVT_2' } } } };
export const GitLabBoard: Story = { args: { initial: { provider: 'gitlab', mode: 'board' } } };
export const GitLabInbox: Story = { args: { initial: { provider: 'gitlab', mode: 'inbox' } } };
export const JiraBoard: Story = { args: { initial: { provider: 'jira', mode: 'board' } } };
export const InAppFrame: Story = { args: { initial: { provider: 'github', mode: 'inbox' }, withRail: true } };
