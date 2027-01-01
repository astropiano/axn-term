import { describe, expect, it } from 'vitest';
import type { DiskSpaceReport } from '../useDiskSpace';
import {
  candidateLabel,
  diskSpaceStatusGroup,
  formatBytes,
  reclaimableBytes,
  sortedCandidates,
} from './diskspace';

const GB = 1e9;

function report(partial?: Partial<DiskSpaceReport>): DiskSpaceReport {
  return {
    totalBytes: 460 * GB,
    availBytes: 80 * GB,
    candidates: [
      { id: 'trash', bytes: 2 * GB },
      { id: 'docker:Images', bytes: 8 * GB, reclaim: 'docker image prune -a' },
      { id: 'colima:default', bytes: 12 * GB },
    ],
    ...partial,
  };
}

describe('sortedCandidates / reclaimableBytes', () => {
  it('sorts biggest first and sums the total', () => {
    const r = report();
    expect(sortedCandidates(r).map((c) => c.id)).toEqual(['colima:default', 'docker:Images', 'trash']);
    expect(reclaimableBytes(r)).toBe(22 * GB);
  });

  it('handles a missing report', () => {
    expect(sortedCandidates(null)).toEqual([]);
    expect(reclaimableBytes(null)).toBe(0);
  });
});

describe('diskSpaceStatusGroup', () => {
  it('is null without a report', () => {
    expect(diskSpaceStatusGroup(null)).toBeNull();
  });

  it('reports the volume fill and the reclaimable total', () => {
    const group = diskSpaceStatusGroup(report())!;
    expect(group.system).toBe(true);
    const [disk, reclaim] = group.meters;
    expect(disk.value).toBe('83%');
    expect(disk.pct).toBe(83);
    expect(reclaim.value).toBe('22.0 GB');
    expect(reclaim.detail).toContain('Colima');
  });

  it('drops the disk meter when the volume is unknown but keeps reclaimable', () => {
    const group = diskSpaceStatusGroup(report({ totalBytes: 0, availBytes: 0 }))!;
    expect(group.meters).toHaveLength(1);
    expect(group.meters[0].label).not.toBe('Disk');
  });

  it('is null when there is nothing to show', () => {
    expect(diskSpaceStatusGroup(report({ totalBytes: 0, availBytes: 0, candidates: [] }))).toBeNull();
  });
});

describe('candidateLabel', () => {
  it('maps known ids to labels', () => {
    expect(candidateLabel({ id: 'trash', bytes: 1 })).toBe('Trash');
    expect(candidateLabel({ id: 'docker:Images', bytes: 1 })).toBe('Docker images');
    expect(candidateLabel({ id: 'docker:Build Cache', bytes: 1 })).toBe('Docker build cache');
    expect(candidateLabel({ id: 'colima:default', bytes: 1 })).toContain('default');
    expect(candidateLabel({ id: 'podman-machines', bytes: 1 })).toBe('Podman machine images');
  });

  it('falls back to the id prefix', () => {
    expect(candidateLabel({ id: 'unknown-thing:rest', bytes: 1 })).toBe('unknown-thing');
  });
});

describe('formatBytes', () => {
  it('scales units', () => {
    expect(formatBytes(155)).toBe('155 B');
    expect(formatBytes(38_100)).toBe('38 KB');
    expect(formatBytes(8.2 * GB)).toBe('8.2 GB');
    expect(formatBytes(2.4e12)).toBe('2.4 TB');
  });
});
