import { useEffect, useMemo, useRef, useState } from 'react';
import type { SessionProcesses } from '@axn-term/session-backend';
import type { ShellSession } from '../../types';
import { ptyIdOf } from '../../types';
import { useSessionBackend } from '../../services';
import { useMemoryStats } from '../useMemoryStats';
import { refreshContainers, useDockerOverview } from './dockerView';
import { buildRamSnapshot, type RamSnapshot } from './ramModel';

/** How often the process lists are re-read while the view is open (cheap: one `ps`). */
const PROCESS_POLL_MS = 4000;
/** Docker is asked less often — `docker stats` takes a couple of seconds itself. */
const DOCKER_POLL_MS = 12000;

/**
 * Everything the RAM view shows, measured while it is mounted: the machine
 * totals (shared memory-stats poll), each session's process tree
 * (`backend.getSessionProcesses`, absent on backends that cannot list them —
 * then a session shows its total only) and the running docker-compose
 * containers (the docker plugin's overview store, refreshed from here too, so
 * both views benefit). `null` until the first totals arrive.
 */
export function useRamSnapshot(sessions: ShellSession[]): RamSnapshot | null {
  const backend = useSessionBackend();
  const stats = useMemoryStats();
  const docker = useDockerOverview();
  const [processes, setProcesses] = useState<SessionProcesses[] | null>(null);

  useEffect(() => {
    const list = backend.getSessionProcesses?.bind(backend);
    if (!list) return;
    let live = true;
    const poll = () =>
      list()
        .then((p) => live && setProcesses(p))
        .catch(() => {
          /* keep the last list */
        });
    void poll();
    const id = setInterval(poll, PROCESS_POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [backend]);

  // Like the docker view: the probe runs through any session's environment.
  const target = sessions.length > 0 ? ptyIdOf(sessions[0]) : '';
  const hasTarget = target !== '';
  const targetRef = useRef(target);
  targetRef.current = target;
  useEffect(() => {
    const run = backend.exec?.bind(backend);
    if (!run || !targetRef.current) return;
    const exec = (command: string) => run(targetRef.current, command);
    void refreshContainers(exec);
    const id = setInterval(() => void refreshContainers(exec), DOCKER_POLL_MS);
    return () => clearInterval(id);
  }, [backend, hasTarget]);

  return useMemo(
    () =>
      stats && stats.totalKb > 0
        ? buildRamSnapshot({
            stats,
            sessions: sessions.map((s) => ({ id: s.id, name: s.name, cwd: s.cwd, relatedFolders: s.relatedFolders })),
            processes: backend.getSessionProcesses ? processes : null,
            containers: docker.containers,
          })
        : null,
    [stats, sessions, processes, docker.containers, backend],
  );
}
