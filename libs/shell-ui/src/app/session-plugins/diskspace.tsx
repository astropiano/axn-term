import { t } from '@lingui/core/macro';
import { useEffect } from 'react';
import { HardDrive } from 'lucide-react';
import type { SessionViewPlugin } from './plugin';
import type { SessionAttention } from '../../types';
import { useDiskSpace, type DiskSpaceCandidate, type DiskSpaceReport } from '../useDiskSpace';
import { publishPanelStatus, type StatusGroup } from '../panelStatus';
import { RailItem } from '../RailItem';
import { BarStrip } from './ram';
import { DiskSpaceView } from './diskspaceView';

export function formatBytes(bytes: number): string {
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(1)} TB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;
  return `${bytes} B`;
}

/** Localized display name for a candidate id ('docker:Images', 'colima:default'). */
export function candidateLabel(candidate: DiskSpaceCandidate): string {
  const [kind, name] = candidate.id.split(':', 2);
  switch (kind) {
    case 'trash':
      return t`Trash`;
    case 'docker':
      switch (name) {
        case 'Images':
          return t`Docker images`;
        case 'Containers':
          return t`Docker containers`;
        case 'Local Volumes':
          return t`Docker volumes`;
        default:
          return t`Docker build cache`;
      }
    case 'colima':
      return t`Colima VM “${name}”`;
    case 'lima':
      return t`Lima VM “${name}”`;
    case 'podman-machines':
      return t`Podman machine images`;
    case 'pnpm-store':
      return t`pnpm store`;
    case 'npm-cache':
      return t`npm cache`;
    case 'brew-cache':
      return t`Homebrew cache`;
    case 'gradle-cache':
      return t`Gradle cache`;
    case 'cargo-registry':
      return t`Cargo registry`;
    case 'xcode-derived-data':
      return t`Xcode DerivedData`;
    case 'xcode-simulator-caches':
      return t`Simulator caches`;
    default:
      return kind;
  }
}

/** Candidates biggest-first — the analyzer's "what to reclaim" ordering. */
export function sortedCandidates(report: DiskSpaceReport | null): DiskSpaceCandidate[] {
  return [...(report?.candidates ?? [])].sort((a, b) => b.bytes - a.bytes);
}

export function reclaimableBytes(report: DiskSpaceReport | null): number {
  return sortedCandidates(report).reduce((n, c) => n + c.bytes, 0);
}

/** Share of the home volume in use, 0–100 (0 without a total). */
function usedPercent(report: DiskSpaceReport): number {
  return report.totalBytes > 0
    ? Math.min(100, Math.round(((report.totalBytes - report.availBytes) / report.totalBytes) * 100))
    : 0;
}

/** Amber for a filling disk, red nearly full — nothing subtler is needed. */
function diskColor(usedPct: number): string {
  return usedPct >= 95 ? 'var(--red)' : usedPct >= 85 ? 'var(--orange)' : usedPct >= 70 ? 'var(--yellow)' : 'var(--green)';
}

/**
 * Meters for the session panel's "System" accordion: the home volume's fill
 * and the total the candidates would free. `null` while there is no report
 * or nothing to reclaim.
 */
export function diskSpaceStatusGroup(report: DiskSpaceReport | null): StatusGroup | null {
  if (!report) return null;
  const meters: StatusGroup['meters'] = [];
  if (report.totalBytes > 0) {
    const usedPct = usedPercent(report);
    const used = report.totalBytes - report.availBytes;
    meters.push({
      label: 'Disk',
      value: `${usedPct}%`,
      detail: `${formatBytes(used)} of ${formatBytes(report.totalBytes)}`,
      pct: usedPct,
      color: diskColor(usedPct),
      level: usedPct >= 95 ? 3 : usedPct >= 85 ? 2 : usedPct >= 70 ? 1 : 0,
      tip: `Disk ${usedPct}% used (${formatBytes(used)} of ${formatBytes(report.totalBytes)})`,
    });
  }
  const reclaimable = reclaimableBytes(report);
  if (reclaimable > 0) {
    const top = sortedCandidates(report)[0];
    meters.push({
      label: t`Reclaimable`,
      value: formatBytes(reclaimable),
      detail: top ? t`largest: ${candidateLabel(top)}` : undefined,
      color: 'var(--blue)',
      tip: t`${formatBytes(reclaimable)} could be freed — open the Disk space view for the list`,
    });
  }
  return meters.length === 0 ? null : { title: 'Disk', system: true, meters };
}

/** The detailed rail item: drive icon, reclaimable total, the volume strip. */
function DiskRailDetail({ onToggle, active }: { onToggle?: () => void; active?: boolean }) {
  const report = useDiskSpace();
  if (!report || report.candidates.length === 0) return null;
  const usedPct = usedPercent(report);
  const reclaimable = reclaimableBytes(report);
  const color = diskColor(usedPct);
  const title = [
    report.totalBytes > 0
      ? `Disk ${usedPct}% used (${formatBytes(report.totalBytes - report.availBytes)} / ${formatBytes(report.totalBytes)})`
      : null,
    reclaimable > 0 ? `${formatBytes(reclaimable)} reclaimable` : null,
    ...sortedCandidates(report)
      .slice(0, 3)
      .map((c) => `${candidateLabel(c)} ${formatBytes(c.bytes)}`),
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={active}
      aria-label={t`Disk space`}
      data-tip={title}
      data-tip-side="right"
      className={`flex flex-col items-center gap-0.5 rounded-[9px] px-1 py-0.5 transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-1)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)] ${active ? 'bg-[var(--fill-accent)]' : ''}`}
    >
      <div className="flex items-center gap-0.5">
        <div className="flex flex-col items-center gap-0.5">
          <span className="select-none text-[8px] font-bold leading-none" style={{ color }}>
            {usedPct > 0 ? `${usedPct}%` : '—'}
          </span>
          <span className="select-none text-[8px] font-bold leading-none text-[var(--text-primary)]">
            {formatBytes(reclaimable)}
          </span>
        </div>
        <HardDrive className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
      </div>
      <div className="mt-0.5 overflow-hidden rounded-sm border border-[var(--border)]">
        <BarStrip pct={usedPct} color={color} tip={title} />
      </div>
    </button>
  );
}

/** The plain rail item — passive icon with the reclaimable total as status. */
function DiskRail({ onToggle, active }: { onToggle?: () => void; active?: boolean }) {
  const report = useDiskSpace();
  const usedPct = report ? usedPercent(report) : 0;
  const reclaimable = reclaimableBytes(report);
  return (
    <RailItem
      title={t`Disk space`}
      onClick={onToggle}
      active={active}
      status={reclaimable > 0 ? t`${formatBytes(reclaimable)} freeable` : usedPct > 0 ? `${usedPct}% used` : undefined}
      pip={usedPct >= 95 ? 'attention' : usedPct >= 85 ? 'warning' : undefined}
    >
      <HardDrive />
    </RailItem>
  );
}

/**
 * Headless status source: publishes the disk meters to the session panel's
 * "System" accordion and raises an app attention flag when the volume fills.
 * Renders nothing.
 */
function DiskStatus({ setAppAttention }: { setAppAttention: (a: SessionAttention | null) => void }) {
  const report = useDiskSpace();
  const group = diskSpaceStatusGroup(report);
  const usedPct = report ? usedPercent(report) : 0;

  useEffect(() => {
    publishPanelStatus('diskspace', group);
    return () => publishPanelStatus('diskspace', null);
  }, [group]);

  useEffect(() => {
    setAppAttention(
      usedPct >= 95
        ? { level: 'critical', message: `disk ${usedPct}% full` }
        : usedPct >= 85
          ? { level: 'warning', message: `disk ${usedPct}% used` }
          : null,
    );
    return () => setAppAttention(null);
  }, [usedPct, setAppAttention]);

  return null;
}

export const diskspacePlugin: SessionViewPlugin = {
  id: 'diskspace',
  title: 'Disk space',
  logo: 'HardDrive',
  version: '0.1.0',
  defaultEnabled: false,
  needsDiskSpace: true,
  panelStatus: ({ setAppAttention }) => <DiskStatus setAppAttention={setAppAttention} />,
  renderRail: ({ toggleView, viewActive }) => <DiskRail onToggle={toggleView} active={viewActive} />,
  renderRailDetail: ({ toggleView, viewActive }) => <DiskRailDetail onToggle={toggleView} active={viewActive} />,
  renderView: ({ close }) => <DiskSpaceView close={close} />,
};
