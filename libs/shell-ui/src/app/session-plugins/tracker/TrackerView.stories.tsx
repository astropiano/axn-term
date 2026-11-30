import { useEffect, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipHost } from '../../Tooltip';
import { StoryShellProviders, storySessions } from '../../storyMocks';
import { ghIssuesPlugin } from '../ghIssues';
import { glabIssuesPlugin } from '../glabIssues';
import { jiraPlugin } from '../jira';
import type { SessionViewPlugin } from '../plugin';
import { setTrackerExec } from './exec';
import { resetTrackerStore } from './store';
import { TRACKER_STORY_PLUGINS_YAML, trackerStoryExec } from './storyFixtures';
import type { TrackerAppState } from './TrackerView';

/**
 * Each issue plugin's tracker view (gh-issues, glab-issues, jira — the
 * shared tracker library scoped to one provider) against canned GitHub /
 * GitLab / Jira responses: the real providers parse them, only `exec` is
 * faked. Rendered through the plugin, like the app (the view body is a
 * lazy chunk). Drag cards between columns, open a card or a to-do for the
 * drawer.
 */
const PLUGINS: Record<string, SessionViewPlugin> = {
  'gh-issues': ghIssuesPlugin,
  'glab-issues': glabIssuesPlugin,
  jira: jiraPlugin,
};

function TrackerExample({
  plugin,
  initial,
  withRail,
}: {
  plugin: keyof typeof PLUGINS;
  initial: TrackerAppState;
  withRail?: boolean;
}) {
  const p = PLUGINS[plugin]!;
  const [open, setOpen] = useState(true);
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
            {p.renderRail!({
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
          {open ? (
            p.renderView!({
              appState: state,
              updateAppState: (patch: Partial<TrackerAppState>) => setState((s) => ({ ...s, ...patch })),
              sessions: storySessions,
              selectedSessionId: storySessions[0]?.id,
              selectSession: () => {},
              close: () => setOpen(false),
            } as never)
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">Session area</div>
          )}
        </div>
      </div>
    </StoryShellProviders>
  );
}

const meta = {
  title: 'plugins/Issue trackers',
  component: TrackerExample,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof TrackerExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const GitHubBoard: Story = { args: { plugin: 'gh-issues', initial: { mode: 'board' } } };
export const GitHubInbox: Story = { args: { plugin: 'gh-issues', initial: { mode: 'inbox' } } };
/** 2,400 items in 24 pages: lanes fill as pages land, then render more on scroll. */
export const GitHubLargeBoard: Story = { args: { plugin: 'gh-issues', initial: { mode: 'board', boards: { github: 'PVT_2' } } } };
export const GitHubLargeList: Story = {
  args: { plugin: 'gh-issues', initial: { mode: 'board', layout: 'list', boards: { github: 'PVT_2' } } },
};
export const GitLabBoard: Story = { args: { plugin: 'glab-issues', initial: { mode: 'board' } } };
export const GitLabInbox: Story = { args: { plugin: 'glab-issues', initial: { mode: 'inbox' } } };
export const JiraBoard: Story = { args: { plugin: 'jira', initial: { mode: 'board' } } };
export const JiraInbox: Story = { args: { plugin: 'jira', initial: { mode: 'inbox' } } };
export const InAppFrame: Story = { args: { plugin: 'gh-issues', initial: { mode: 'inbox' }, withRail: true } };
