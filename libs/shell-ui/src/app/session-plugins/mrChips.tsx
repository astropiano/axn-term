/**
 * The MR/PR chips and the thread indicator shared by the glab-mr and gh-pr
 * plugins. The rules behind their colours are in mrModel.ts.
 */
import type { ReactNode } from 'react';
import { MessageSquare } from 'lucide-react';
import { mrStatusTone, type MrStatusFacts, type MrThreadSummary } from './mrModel';
import { mergedVerdict, type SessionMerged } from './mrMerged';
import { MrStatusChip, worstTone } from './mrStatus';
import { relativeAgo } from './relativeTime';

/** The chip for a branch whose MR/PR already merged (see `mrMerged.ts`). */
export function SessionMergedChip({
  forge,
  icon,
  merged,
}: {
  forge: 'GitLab' | 'GitHub';
  icon: ReactNode;
  merged: SessionMerged;
}) {
  const { tone, reasons } = mergedVerdict(merged);
  const tip = [forge, `${merged.reference} ${merged.title}`, `  ${reasons.join(' · ')}`].join('\n');
  return (
    <MrStatusChip tone={tone} href={merged.url} tip={tip} icon={icon}>
      {merged.reference} {tone === 'violet' ? 'merged' : 'merged+'}
    </MrStatusChip>
  );
}

/** The shared header chip for a session's MRs/PRs: first ref (+N), worst tone, reasons per item. */
export function SessionMrChip({
  forge,
  icon,
  items,
  label,
}: {
  forge: 'GitLab' | 'GitHub';
  icon: ReactNode;
  items: Array<MrStatusFacts & { reference: string; title: string; url: string }>;
  /** A related folder's name: the tooltip says whose MR it is. */
  label?: string;
}) {
  const verdicts = items.map((m) => ({ m, v: mrStatusTone(m) }));
  const tone = worstTone(verdicts.map((x) => x.v.tone));
  const tip = [
    label ? `${forge} · related folder ${label}` : forge,
    ...verdicts.map(({ m, v }) => `${m.reference} ${m.title}\n  ${v.reasons.join(' · ')}`),
  ].join('\n');
  const first = items[0];
  return (
    <MrStatusChip tone={tone} href={first.url} tip={tip} icon={icon}>
      {first.reference}
      {items.length > 1 ? `+${items.length - 1}` : ''}
    </MrStatusChip>
  );
}

export function threadSummaryTip(open: number, summary?: MrThreadSummary, now = Date.now()): string {
  const plural = (n: number) => `${n} open thread${n === 1 ? '' : 's'}`;
  if (!summary) return `${plural(open)} · last commenter unavailable`;
  const lines = [plural(open)];
  if (summary.waitingForMe > 0) lines.push(`• ${summary.waitingForMe} last answered by someone else — your move`);
  if (summary.waitingForOther > 0) lines.push(`• ${summary.waitingForOther} last answered by you — waiting on others`);
  const unknown = open - summary.waitingForMe - summary.waitingForOther;
  if (unknown > 0) lines.push(`• ${unknown} without a loaded last comment`);
  if (summary.lastComment) {
    const ago = relativeAgo(summary.lastComment.at, now);
    lines.push(`Last comment by ${summary.lastComment.author}${ago ? ` · ${ago}` : ''}`);
  }
  return lines.join('\n');
}

function threadSummaryColor(summary?: MrThreadSummary): string {
  if (!summary) return 'var(--orange)';
  if (summary.waitingForMe > 0) return 'var(--red)';
  if (summary.waitingForOther > 0) return 'var(--yellow)';
  return 'var(--orange)';
}

export function ThreadIndicator({
  open,
  summary,
  children,
}: {
  open: number;
  summary?: MrThreadSummary;
  children: ReactNode;
}) {
  return (
    <span
      className="flex shrink-0 items-center gap-0.5"
      data-tip={threadSummaryTip(open, summary)}
      style={{ color: threadSummaryColor(summary) }}
    >
      <MessageSquare className="h-3 w-3" />
      {children}
    </span>
  );
}
