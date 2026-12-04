import { useEffect, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipHost } from '../../Tooltip';
import { IconBagContext, type IconBag } from '../../iconModel';
import { StoryShellProviders, storySessions } from '../../storyMocks';
import type { ShellSession } from '../../../types';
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

/** Sessions whose branches name Jira tickets — what makes a ticket "in flight". */
const JIRA_SESSIONS = [
  { id: 'jira-1', name: 'payments · claude', branch: 'fix/PAY-399-partial-refund-500' },
  { id: 'jira-2', name: 'refund form · claude', branch: 'feature/PAY-431-currency-validation' },
  { id: 'jira-3', name: 'refund form review', branch: 'feature/PAY-431-currency-validation' },
  { id: 'jira-4', name: 'export · devin', branch: 'PAY-432-resumable-export' },
].map(
  (s) =>
    ({ id: s.id, workspaceId: 'w1', name: s.name, topic: '', summary: '', tasks: [], progress: 0, output: '', repo: { branch: s.branch } }) as unknown as ShellSession,
);

function TrackerExample({
  plugin,
  initial,
  withRail,
  withSessions,
  icons,
}: {
  plugin: keyof typeof PLUGINS;
  initial: TrackerAppState;
  withRail?: boolean;
  /** Sessions whose branches name tickets (Jira). */
  withSessions?: boolean;
  /** The icon bag (config.yaml `customIcons`), e.g. `ticket.spike`. */
  icons?: IconBag;
}) {
  const sessions = withSessions ? JIRA_SESSIONS : storySessions;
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
      <IconBagContext.Provider value={icons ?? {}}>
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
              sessions,
              selectedSessionId: sessions[0]?.id,
              selectSession: () => {},
              close: () => setOpen(false),
            } as never)
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-tertiary)]">Session area</div>
          )}
        </div>
      </div>
      </IconBagContext.Provider>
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
/** Tickets a session works on carry a chip that goes there; the In flight tab lists them with the ones in progress. */
export const JiraInboxInFlight: Story = { args: { plugin: 'jira', initial: { mode: 'inbox' }, withSessions: true } };
/** `ticket.spike` in the icon bag (config.yaml `customIcons`) replaces the fallback glyph; any type can be set the same way. */
export const JiraInboxCustomIcons: Story = {
  args: { plugin: 'jira', initial: { mode: 'inbox' }, withSessions: true, icons: { 'ticket.spike': 'FlaskConical', 'ticket.epic': 'Rocket' } },
};
/** Backlog, Board and List: the sprint's issues on the board, the rest in the backlog (the toggle left of Board and List). */
export const JiraBacklog: Story = { args: { plugin: 'jira', initial: { mode: 'board', layout: 'backlog' }, withSessions: true } };
/** The board shows the swimlanes configured on it (here JQL lanes with a default one, as Jira's board settings define them). */
export const JiraSwimlanes: Story = { args: { plugin: 'jira', initial: { mode: 'board' }, withSessions: true } };
/** Or a grouping picked in the toolbar: one band per assignee / type / epic. */
export const JiraAssigneeSwimlanes: Story = { args: { plugin: 'jira', initial: { mode: 'board', swimlanes: 'assignee' }, withSessions: true } };
export const JiraEpicSwimlanes: Story = { args: { plugin: 'jira', initial: { mode: 'board', swimlanes: 'parent' } } };
export const JiraList: Story = { args: { plugin: 'jira', initial: { mode: 'board', layout: 'list' }, withSessions: true } };
export const InAppFrame: Story = { args: { plugin: 'gh-issues', initial: { mode: 'inbox' }, withRail: true } };
