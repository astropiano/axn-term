import { t } from '@lingui/core/macro';
import { HardDrive, X } from 'lucide-react';
import { PanelHeader, PanelHeaderButton, PanelHeaderChip } from '../PanelHeader';
import { EmptyState } from '../EmptyState';
import { surfaceRef } from '../../motion';
import { useDiskSpace, type DiskSpaceCandidate, type DiskSpaceReport } from '../useDiskSpace';
import { useSessionBackend } from '../../services';
import { candidateLabel, formatBytes, reclaimableBytes, sortedCandidates } from './diskspace';

/** The home volume's fill — the context every analyzer shows first. */
function VolumeBar({ report }: { report: DiskSpaceReport }) {
  const used = report.totalBytes - report.availBytes;
  const pct = report.totalBytes > 0 ? Math.min(100, Math.round((used / report.totalBytes) * 100)) : 0;
  return (
    <div className="flex flex-col gap-1.5 px-3.5 pb-2 pt-2.5">
      <div className="flex h-2 overflow-hidden rounded-full bg-[var(--fill-1)]">
        <span
          style={{ width: `${pct}%`, background: 'var(--fill-3)' }}
          data-tip={t`Disk in use: ${formatBytes(used)} of ${formatBytes(report.totalBytes)}`}
        />
      </div>
      <div className="flex text-[11px] text-[var(--text-secondary)]">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--fill-3)' }} />
          {t`Used`}{' '}
          <span className="tabular-nums text-[var(--text-primary)]">
            {formatBytes(used)} <span className="text-[var(--text-tertiary)]">/ {formatBytes(report.totalBytes)}</span>
          </span>
        </span>
        <span className="ml-auto">
          {t`Free`} <span className="tabular-nums text-[var(--text-primary)]">{formatBytes(report.availBytes)}</span>
        </span>
      </div>
    </div>
  );
}

/** One reclaimable spot: proportional bar, label, where it is, how to free it. */
function CandidateRow({ candidate, maxBytes }: { candidate: DiskSpaceCandidate; maxBytes: number }) {
  const width = maxBytes > 0 ? Math.max(2, Math.round((candidate.bytes / maxBytes) * 100)) : 0;
  return (
    <div className="flex flex-col gap-1 border-b border-[var(--hairline)] px-3.5 py-2.5 last:border-b-0">
      <div className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 break-words text-[13px] font-medium leading-[18px]">
          {candidateLabel(candidate)}
        </span>
        <span className="shrink-0 tabular-nums text-[13px] text-[var(--text-primary)]">
          {formatBytes(candidate.bytes)}
        </span>
      </div>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-[var(--fill-1)]">
        <span
          className="rounded-full"
          style={{ width: `${width}%`, background: 'var(--blue)' }}
          data-tip={`${candidateLabel(candidate)}: ${formatBytes(candidate.bytes)}`}
        />
      </div>
      <div className="flex flex-wrap items-baseline gap-x-3 text-[11px] text-[var(--text-secondary)]">
        {candidate.detail && <span className="min-w-0 break-all font-mono">{candidate.detail}</span>}
        {candidate.reclaim && (
          <span className="ml-auto inline-flex items-center gap-1 font-mono text-[var(--text-detail)]">
            → {candidate.reclaim}
          </span>
        )}
      </div>
    </div>
  );
}

export function DiskSpaceView({ close }: { close: () => void }) {
  const backend = useSessionBackend();
  const supported = typeof backend.getDiskSpace === 'function';
  const report = useDiskSpace();
  const candidates = sortedCandidates(report);
  const reclaimable = reclaimableBytes(report);
  const maxBytes = Math.max(...candidates.map((c) => c.bytes), 0);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader
        icon={<HardDrive />}
        title={t`Disk space`}
        meta={
          reclaimable > 0 ? (
            <PanelHeaderChip title={t`Total the candidates below would free`}>
              {t`${formatBytes(reclaimable)} reclaimable`}
            </PanelHeaderChip>
          ) : undefined
        }
      >
        <PanelHeaderButton title={t`Close`} onClick={close}>
          <X className="h-3.5 w-3.5" />
        </PanelHeaderButton>
      </PanelHeader>
      {!supported ? (
        <EmptyState icon={<HardDrive />} title={t`No disk scan on this backend`}>
          <p className="mt-2 text-[13px] text-[var(--text-secondary)]">
            {t`This session backend can't report reclaimable disk space — the desktop app can.`}
          </p>
        </EmptyState>
      ) : !report ? (
        <div className="p-6 text-xs text-[var(--text-secondary)]">{t`Scanning…`}</div>
      ) : (
        <div ref={surfaceRef('content')} className="min-h-0 flex-1 overflow-y-auto pb-2">
          {report.totalBytes > 0 && <VolumeBar report={report} />}
          {candidates.length === 0 ? (
            <EmptyState icon={<HardDrive />} title={t`Nothing to reclaim`}>
              <p className="mt-2 text-[13px] text-[var(--text-secondary)]">
                {t`No Trash, Docker leftovers, VM images or package caches worth freeing right now.`}
              </p>
            </EmptyState>
          ) : (
            candidates.map((c) => <CandidateRow key={c.id} candidate={c} maxBytes={maxBytes} />)
          )}
        </div>
      )}
    </div>
  );
}
