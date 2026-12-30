import { useState } from 'react';
import { plural, t } from '@lingui/core/macro';
import type { ShellSession } from '../../types';
import { TooltipHost } from '../Tooltip';
import { StoryShellProviders } from '../storyMocks';
import { MrMap, type MrMapSet } from './mrMap';
import type { MrMapItem } from './mrMapModel';
import { extractTicketFromTitle } from '../ticketKeys';
import { mrStatusTone, mrTodoCount, openThreads, type GlabMrItem } from './mrModel';
import { prTodoCount, type GhPrItem } from './ghPr';
import type { MrRowEnv } from './mrActions';

/**
 * Canned merge/pull requests for the MrMap stories — several repositories,
 * single assignees, unassigned (author) MRs, shared multi-assignee sets, and
 * one item per status tone. `MrMapStoryExample` wraps the map in the usual
 * story chrome; each forge plugin gets its own story file.
 */

let seq = 0;

function mr(over: Partial<GlabMrItem> & { project: string; title: string }): GlabMrItem {
  const n = ++seq;
  return {
    key: `${over.project}!${n}`,
    iid: n,
    reference: `!${n}`,
    description: '',
    url: `https://gitlab.example.com/${over.project}/-/merge_requests/${n}`,
    sourceBranch: `feat/story-${n}`,
    targetBranch: 'main',
    draft: false,
    conflicts: false,
    mergeStatus: 'ci_still_running',
    pipeline: 'success',
    approved: false,
    approvedBy: [],
    author: 'me',
    assignees: [],
    reviewers: [],
    updatedAt: '2026-12-11T09:00:00Z',
    discussions: [],
    ...over,
  };
}

function pr(over: Partial<GhPrItem> & { project: string; title: string }): GhPrItem {
  const n = ++seq;
  return {
    ...mr(over),
    key: `${over.project}#${n}`,
    reference: `#${n}`,
    url: `https://github.com/${over.project}/pull/${n}`,
    reviewDecision: '',
    ...over,
  };
}

let glabAssignedCache: GlabMrItem[] | undefined;
let glabReviewCache: GlabMrItem[] | undefined;
let ghAssignedCache: GhPrItem[] | undefined;
let ghReviewCache: GhPrItem[] | undefined;

// The lists are cached so `url`s stay stable across calls — story sessions
// point at them for the popover's jump actions.

/** "Assigned to me / authored without assignee" — the glab-mr `mine` list. */
export function glabAssignedFixtures(): GlabMrItem[] {
  glabAssignedCache ??= [
    // platform/api — three ways to own an MR
    mr({
      project: 'platform/api',
      title: '[PLAT-1024] Add retry budget to the gateway client',
      author: 'sara',
      assignees: ['me'],
      conflicts: true,
      openThreadCount: 2,
      threadSummary: { waitingForMe: 1, waitingForOther: 1 },
    }),
    mr({
      project: 'platform/api',
      title: 'Split the session model from the runtime',
      pipeline: 'running',
    }),
    mr({
      project: 'platform/api',
      title: 'chore: bump serde to 1.0.228',
      approved: true,
      approvedBy: ['kai'],
      mergeStatus: 'mergeable',
    }),
    // platform/web — a shared multi-assignee set
    mr({
      project: 'platform/web',
      title: 'Keep panel headers inside the chrome',
      assignees: ['me', 'kai'],
      draft: true,
      pipeline: null,
      mergeStatus: 'draft',
    }),
    mr({
      project: 'platform/web',
      title: 'Theme tokens for raised surfaces',
      assignees: ['kai', 'me'],
      pipeline: 'failed',
    }),
    mr({ project: 'platform/web', title: 'Empty state copy pass' }),
    // tools/cli — another multi set, three people
    mr({
      project: 'tools/cli',
      title: 'worktree prune --dry-run',
      author: 'ravi',
      assignees: ['ravi'],
      approved: true,
      approvedBy: ['me'],
      mergeStatus: 'mergeable',
    }),
    mr({
      project: 'tools/cli',
      title: '[OPS-77] scenario: pin the node image',
      assignees: ['ravi', 'mei', 'tom'],
      openThreadCount: 2,
      threadSummary: { waitingForMe: 0, waitingForOther: 2 },
    }),
  ];
  return glabAssignedCache;
}

/** "Review requested" — the glab-mr `review` list. */
export function glabReviewFixtures(): GlabMrItem[] {
  glabReviewCache ??= [
    mr({
      project: 'platform/api',
      title: 'Backfill remote roles onto existing sessions',
      author: 'jana',
      assignees: ['jana'],
      openThreadCount: 1,
      threadSummary: { waitingForMe: 1, waitingForOther: 0 },
    }),
    mr({
      project: 'platform/api',
      title: 'ws heartbeat tuning',
      author: 'otto',
      mergeStatus: 'mergeable',
    }),
    mr({
      project: 'platform/web',
      title: 'Rail a11y pass',
      author: 'ravi',
      assignees: ['ravi', 'mei'],
      mergeStatus: 'need_rebase',
      pipeline: null,
    }),
    mr({
      project: 'docs/site',
      title: 'Plugins guide refresh',
      author: 'mei',
      assignees: ['mei'],
      mergeStatus: 'blocked_status',
    }),
  ];
  return glabReviewCache;
}

/** "Assigned to me / authored without assignee" — the gh-pr `mine` list. */
export function ghAssignedFixtures(): GhPrItem[] {
  ghAssignedCache ??= [
    pr({
      project: 'axn/app',
      title: '[AXN-512] Recreate the PTY on a broken transport',
      author: 'sara',
      assignees: ['me'],
      reviewDecision: 'changes_requested',
      openThreadCount: 2,
      mergeStatus: 'dirty',
    }),
    pr({ project: 'axn/app', title: 'Shared sunburst layout for map views', pipeline: 'pending' }),
    pr({
      project: 'axn/app',
      title: 'chore: bump vite to 7.2',
      approved: true,
      approvedBy: ['kai'],
      mergeStatus: 'clean',
    }),
    pr({
      project: 'axn/docs',
      title: 'Session internals: PTY lifetime',
      assignees: ['me', 'otto'],
      draft: true,
      pipeline: null,
      mergeStatus: 'draft',
    }),
    pr({
      project: 'axn/docs',
      title: 'Plugin API examples',
      assignees: ['otto', 'me'],
      pipeline: 'failed',
      mergeStatus: 'unstable',
    }),
    pr({
      project: 'axn/website',
      title: 'Landing page lighthouse pass',
      author: 'mei',
      assignees: ['mei', 'ravi', 'tom'],
      openThreadCount: 2,
      threadSummary: { waitingForMe: 0, waitingForOther: 2 },
    }),
  ];
  return ghAssignedCache;
}

/** "Review requested" — the gh-pr `review` list. */
export function ghReviewFixtures(): GhPrItem[] {
  ghReviewCache ??= [
    pr({
      project: 'axn/app',
      title: 'Per-worktree compose project names',
      author: 'jana',
      assignees: ['jana'],
      openThreadCount: 1,
      threadSummary: { waitingForMe: 1, waitingForOther: 0 },
    }),
    pr({
      project: 'axn/app',
      title: 'Gateway connection limits',
      author: 'otto',
      mergeStatus: 'clean',
    }),
    pr({
      project: 'axn/docs',
      title: 'Flow test reference',
      author: 'ravi',
      assignees: ['ravi', 'mei'],
      mergeStatus: 'behind',
      pipeline: null,
    }),
  ];
  return ghReviewCache;
}

/** Sessions "working on" fixture MRs/PRs — gives the dot popover its jump actions. */
export function mrMapStorySessions(forge: 'gitlab' | 'github'): ShellSession[] {
  const [assigned, review] =
    forge === 'gitlab' ? [glabAssignedFixtures(), glabReviewFixtures()] : [ghAssignedFixtures(), ghReviewFixtures()];
  const key = forge === 'gitlab' ? 'glab-mr' : 'gh-pr';
  const field = forge === 'gitlab' ? 'mrs' : 'prs';
  const on = (id: string, name: string, url: string): ShellSession => ({
    id,
    workspaceId: 'w1',
    name,
    topic: '',
    summary: '',
    tasks: [],
    progress: 0,
    output: '',
    pluginState: { [key]: { [field]: [{ url }] } },
  });
  return [
    on('s-1', 'api · review', review[0].url),
    on('s-2', 'app · tokens', assigned[4].url),
    on('s-3', 'web · fixes', assigned[0].url),
    on('s-4', 'web · fixes 2', assigned[1].url),
  ];
}

const glabStatusOf = (m: GlabMrItem) =>
  mrStatusTone({
    draft: m.draft,
    conflicts: m.conflicts,
    pipeline: m.pipeline,
    mergeStatus: m.mergeStatus,
    openThreads: openThreads(m),
    threadSummary: m.threadSummary,
  });

const ghStatusOf = (p: GhPrItem) =>
  mrStatusTone({
    draft: p.draft,
    conflicts: p.conflicts,
    pipeline: p.pipeline,
    mergeStatus: p.mergeStatus,
    openThreads: openThreads(p),
    threadSummary: p.threadSummary,
    changesRequested: p.reviewDecision === 'changes_requested',
  });

/** The stories pretend every plugin is configured with the usual `KEY-123` ticket regex. */
const storyTicketOf = (m: MrMapItem) => extractTicketFromTitle(m.title, '[A-Z]+-\\d+');

/**
 * The map in the usual story chrome: fixed-size panel, story sessions for the
 * popover's jump actions. `sets` overrides the fixture lists (empty, single
 * repo, …).
 */
export function MrMapStoryExample({
  forge,
  width = 1180,
  initialSet = 'assigned',
  sets,
}: {
  forge: 'gitlab' | 'github';
  width?: number;
  initialSet?: string;
  sets?: MrMapSet<GlabMrItem>[] | MrMapSet<GhPrItem>[];
}) {
  const [activeSet, setActiveSet] = useState(initialSet);
  const env: MrRowEnv = {
    sessions: mrMapStorySessions(forge),
    apiFor: () => undefined,
    selectSession: () => {},
    checkouts: () => Promise.resolve([]),
  };
  const shown =
    sets ??
    (forge === 'gitlab'
      ? [
          { id: 'assigned', label: 'Assigned', mrs: glabAssignedFixtures() },
          { id: 'review', label: 'Review', mrs: glabReviewFixtures() },
        ]
      : [
          { id: 'assigned', label: 'Assigned', mrs: ghAssignedFixtures() },
          { id: 'review', label: 'Review', mrs: ghReviewFixtures() },
        ]);
  return (
    <StoryShellProviders>
      <TooltipHost />
      <div className="flex h-[720px] overflow-hidden rounded border border-[var(--border)] bg-[var(--bg)]" style={{ width }}>
        <div className="min-w-0 flex-1">
          {forge === 'gitlab' ? (
            <MrMap
              sets={shown as MrMapSet<GlabMrItem>[]}
              activeSet={activeSet}
              onSetChange={setActiveSet}
              statusOf={glabStatusOf}
              todoOf={mrTodoCount}
              ticketOf={storyTicketOf}
              env={env}
              itemCount={(n) => (n === 1 ? t`1 merge request` : t`${n} merge requests`)}
              itemCountShort={(n) => plural(n, { one: '# MR', other: '# MRs' })}
            />
          ) : (
            <MrMap
              sets={shown as MrMapSet<GhPrItem>[]}
              activeSet={activeSet}
              onSetChange={setActiveSet}
              statusOf={ghStatusOf}
              todoOf={prTodoCount}
              ticketOf={storyTicketOf}
              env={env}
              itemCount={(n) => (n === 1 ? t`1 pull request` : t`${n} pull requests`)}
              itemCountShort={(n) => plural(n, { one: '# PR', other: '# PRs' })}
              mapAriaLabel={t`Pull requests by repository`}
              setAriaLabel={t`Which pull requests to map`}
            />
          )}
        </div>
      </div>
    </StoryShellProviders>
  );
}

export type { MrMapItem };
