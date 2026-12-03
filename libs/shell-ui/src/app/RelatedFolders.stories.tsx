import { dump } from 'js-yaml';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { SessionItem } from './SessionPanel';
import { PluginSettingsProvider } from './PluginSettingsProvider';
import { StoryShellProviders } from './storyMocks';
import { TooltipHost } from './Tooltip';
import type { RelatedFolderCardLayout, SessionCardLayout } from './sessionCardLayout';
import type { RelatedFolderInfo, RepoInfo, ShellSession } from '../types';
import type { SessionViewPlugin } from './session-plugins/plugin';
import { gitStatusPlugin } from './session-plugins/gitStatus';
import { glabMrPlugin } from './session-plugins/glabMr';
import { ghPrPlugin } from './session-plugins/ghPr';
import { worktreesPlugin } from './session-plugins/worktrees';

/**
 * Related folders on the session card: a session's own MR chip in the title
 * row, then each related folder's MR/PR chip with a dashed border; the
 * `core.related` element lists every related folder in a dashed box with the
 * rows `relatedFolderCard` places. Real plugins, canned state — the
 * `relatedCard` and `sessionCard` controls swap the two config.yaml settings.
 */

const repo = (name: string, branch: string, extra: Partial<RepoInfo> = {}): RepoInfo => ({
  name,
  group: 'ai',
  branch,
  ahead: 0,
  behind: 0,
  dirty: false,
  untracked: 0,
  remoteBranchMissing: false,
  root: `/work/${name}`,
  ...extra,
});

const mr = (iid: number, title: string, extra: Record<string, unknown> = {}) => ({
  iid,
  reference: `!${iid}`,
  title,
  url: `https://gitlab.example.com/ai/ai-accelerator/-/merge_requests/${iid}`,
  draft: false,
  conflicts: false,
  discussionsResolved: true,
  openThreads: 0,
  mergeStatus: 'not_approved',
  pipeline: 'success',
  ...extra,
});

const pr = (number: number, title: string, extra: Record<string, unknown> = {}) => ({
  number,
  reference: `#${number}`,
  title,
  url: `https://github.com/example/vectordb/pull/${number}`,
  draft: false,
  conflicts: false,
  discussionsResolved: true,
  openThreads: 0,
  mergeStatus: 'clean',
  checks: 'success',
  reviewDecision: 'REVIEW_REQUIRED',
  ...extra,
});

const DOCS = '/work/worktrees/ai-accelerator-docs-AIACC-755';
const UI = '/work/worktrees/ai-accelerator-ui-AIACC-755';
const VECTORDB = '/work/vectordb';
const GONE = '/work/worktrees/ai-accelerator-old-spike';

const found = (r?: RepoInfo): RelatedFolderInfo => (r ? { exists: true, repo: r } : { exists: true });

const base = (id: string, name: string, extra: Partial<ShellSession>): ShellSession => ({
  id,
  workspaceId: 'w1',
  name,
  topic: '',
  summary: '',
  tasks: [],
  progress: 0,
  output: '',
  process: 'claude',
  ...extra,
});

const SESSIONS: ShellSession[] = [
  // Own MR + two related MRs (GitLab and GitHub) + a folder that is gone.
  base('related', '!622 fix(AIACC-755): C2PA content credentials', {
    status: 'running',
    summary: 'Signing manifests on upload; docs and UI MRs follow the same ticket.',
    cwd: '/work/worktrees/ai-accelerator-AIACC-755',
    repo: repo('ai-accelerator', 'feature/AIACC-755-c2pa', { ahead: 2, dirty: true }),
    relatedFolders: [DOCS, VECTORDB, GONE],
    relatedFolderInfo: {
      [DOCS]: found(repo('ai-accelerator', 'feature/AIACC-755-docs', { root: DOCS })),
      [VECTORDB]: found(repo('vectordb', 'feat/c2pa-search', { root: VECTORDB })),
      [GONE]: { exists: false },
    },
    pluginState: {
      'glab-mr': {
        mrs: [mr(622, 'fix(AIACC-755): C2PA content credentials', { pipeline: 'failed', mergeStatus: 'ci_must_pass' })],
        related: {
          [DOCS]: { mrs: [mr(631, 'docs(AIACC-755): document content credentials', { openThreads: 2, discussionsResolved: false })] },
        },
      },
      'gh-pr': {
        related: {
          [VECTORDB]: { prs: [pr(83, 'feat: keep C2PA metadata in search results')] },
        },
      },
    },
  }),
  // Claude started in another folder: no MR of its own, the related one carries it.
  base('elsewhere', 'review notes', {
    status: 'idle',
    cwd: '/work/notes',
    relatedFolders: [UI],
    relatedFolderInfo: { [UI]: found(repo('ai-accelerator', 'feature/AIACC-755-ui', { root: UI })) },
    pluginState: {
      'glab-mr': { related: { [UI]: { mrs: [mr(640, 'feat(AIACC-755): show content credentials', { draft: true, mergeStatus: 'draft_status' })] } } },
    },
  }),
  // A related folder with no MR yet: its box shows name + branch only.
  base('nomr', 'ai-accelerator', {
    process: 'zsh',
    repo: repo('ai-accelerator', 'feature/AIACC-891-declared-model'),
    relatedFolders: [VECTORDB],
    relatedFolderInfo: { [VECTORDB]: found(repo('vectordb', 'main', { root: VECTORDB })) },
  }),
  // No related folders: the card is unchanged.
  base('plain', 'scratch shell', { process: 'zsh' }),
];

const PLUGINS: SessionViewPlugin[] = [gitStatusPlugin, glabMrPlugin, ghPrPlugin, worktreesPlugin];

/** `relatedFolderCard` presets. */
const RELATED: Record<string, RelatedFolderCardLayout | undefined> = {
  default: undefined,
  'chips-only': { panel: [] },
  'panel-only': { title: [] },
  'gitlab-only': { title: ['glab-mr.mr'], panel: [['glab-mr.mrs']] },
};

/** `sessionCard` presets: where the related-folders elements sit. */
const CARD: Record<string, SessionCardLayout | undefined> = {
  default: undefined,
  /** Related folders on every card, not only the selected one. */
  'related-always': { always: [['core.summary'], ['core.related']] },
  /** Hide the related chips from the title row; the section stays. */
  'no-title-chips': { hidden: ['core.relatedChips'] },
};

function Panel({ selected }: { relatedCard: string; sessionCard: string; selected: string }) {
  return (
    <PluginSettingsProvider store={{ read: () => Promise.resolve(''), write: () => Promise.resolve() }}>
      <div className="w-80 bg-[var(--bg)] p-2">
        {SESSIONS.map((s) => (
          <SessionItem
            key={s.id}
            session={s}
            workspaces={[{ id: 'w1', name: 'ai-accelerator' }]}
            allSessions={SESSIONS}
            isSelected={s.id === selected}
            taskState={null}
            onSelect={() => {}}
            onOpenIde={() => {}}
            onAddSession={() => {}}
            onRename={() => {}}
            onDuplicate={() => {}}
            onCloseSession={() => {}}
            onOpenSubShell={() => undefined}
            onTurnIntoWorkspace={() => {}}
            updateSession={() => {}}
            mergePluginState={() => {}}
            plugins={PLUGINS}
            onOpenBrowser={() => {}}
            onOpenTab={() => {}}
            pluginData={{}}
            mergePluginData={() => {}}
            isDragging={false}
            dropBefore={false}
            onDragStart={() => {}}
            onDragEnd={() => {}}
            onDragOver={() => {}}
            onDrop={() => {}}
          />
        ))}
      </div>
    </PluginSettingsProvider>
  );
}

const configYaml = (relatedCard: string, sessionCard: string): string =>
  dump(
    {
      ...(RELATED[relatedCard] ? { relatedFolderCard: RELATED[relatedCard] } : {}),
      ...(CARD[sessionCard] ? { sessionCard: CARD[sessionCard] } : {}),
    },
    { sortKeys: false },
  );

const meta = {
  title: 'app/Session panel/Related folders',
  component: Panel,
  decorators: [
    (Story, ctx) => {
      const a = ctx.args as { relatedCard: string; sessionCard: string };
      return (
        <StoryShellProviders configYaml={configYaml(a.relatedCard, a.sessionCard)}>
          <Story />
          <TooltipHost />
        </StoryShellProviders>
      );
    },
  ],
  argTypes: {
    relatedCard: { control: 'inline-radio', options: Object.keys(RELATED) },
    sessionCard: { control: 'inline-radio', options: Object.keys(CARD) },
    selected: { control: 'select', options: SESSIONS.map((s) => s.id) },
  },
  args: { relatedCard: 'default', sessionCard: 'default', selected: 'related' },
} satisfies Meta<typeof Panel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Own MR chip, then the related folders' dashed chips; the section on the selected card. */
export const Default: Story = {};

/** Claude started elsewhere: the related folder's MR is the only one. */
export const StartedElsewhere: Story = { args: { selected: 'elsewhere' } };

/** Only the dashed title chips — no related-folders rows in the section boxes. */
export const ChipsOnly: Story = { args: { relatedCard: 'chips-only' } };

/** Only the section — no related chips in the title row. */
export const PanelOnly: Story = { args: { relatedCard: 'panel-only' } };

/** The section on every card (`sessionCard.always`). */
export const OnEveryCard: Story = { args: { sessionCard: 'related-always' } };
