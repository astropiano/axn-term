import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { DiskSpaceReport } from '@axn-term/session-backend';
import { useSessionBackend } from '../services';

export type { DiskSpaceReport, DiskSpaceCandidate } from '@axn-term/session-backend';

const DiskSpaceContext = createContext<DiskSpaceReport | null>(null);

/**
 * Polls `backend.getDiskSpace` while `active` is true — i.e. while an
 * enabled plugin declares `needsDiskSpace`. Components read the latest
 * report via `useDiskSpace()`; it is null until the first scan returns —
 * and stays null on backends without disk-space scanning.
 *
 * Slower cadence than memory: the scan walks Trash and several cache
 * directories and spawns `docker system df`.
 */
export function DiskSpaceProvider({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const backend = useSessionBackend();
  const [report, setReport] = useState<DiskSpaceReport | null>(null);

  useEffect(() => {
    const getReport = backend.getDiskSpace?.bind(backend);
    if (!active || !getReport) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const r = await getReport();
        if (!cancelled) setReport(r);
      } catch {
        // Keep the last report — a failed scan must not blank the UI.
      }
    };
    void poll();
    const id = setInterval(poll, 30000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [active, backend]);

  return <DiskSpaceContext.Provider value={report}>{children}</DiskSpaceContext.Provider>;
}

export function useDiskSpace(): DiskSpaceReport | null {
  return useContext(DiskSpaceContext);
}
