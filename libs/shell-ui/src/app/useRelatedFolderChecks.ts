import { useEffect, useRef } from 'react';
import type { SessionBackend } from '@axn-term/session-backend';
import { ptyIdOf, type ShellSession } from '../types';
import { repoInfo } from './gitClient';
import { checkRelatedFolders } from './relatedFolders';

/** How often every session's related folders are re-checked on disk. */
export const RELATED_CHECK_INTERVAL_MS = 30_000;

/** The sessions' related-folder lists, as one comparable key. */
const listsKey = (sessions: readonly ShellSession[]) =>
  sessions
    .filter((s) => (s.relatedFolders?.length ?? 0) > 0)
    .map((s) => `${s.id}:${s.relatedFolders!.join('\n')}`)
    .join('\0');

/**
 * Keeps `relatedFolderInfo` current: each session's related folders are
 * stat'ed (and their git checkout read) when the list changes and every
 * `RELATED_CHECK_INTERVAL_MS` — a folder that was deleted greys out, a
 * branch switch in it reaches the MR plugins. Only a changed result is
 * written back (runtime state, no eager save).
 */
export function useRelatedFolderChecks(
  sessions: readonly ShellSession[],
  backend: Pick<SessionBackend, 'statPath'>,
  updateSession: (sessionId: string, patch: Partial<ShellSession>) => void,
): void {
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const deps = useRef({ backend, updateSession });
  deps.current = { backend, updateSession };
  const key = listsKey(sessions);

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const run = async () => {
      for (const session of sessionsRef.current) {
        const paths = session.relatedFolders ?? [];
        if (paths.length === 0) continue;
        const pty = ptyIdOf(session);
        const { backend: b } = deps.current;
        const info = await checkRelatedFolders(
          paths,
          (path) => b.statPath?.(pty, '/', path) ?? Promise.resolve(null),
          (path) => repoInfo(pty, path),
        );
        if (cancelled) return;
        // the list may have changed while the check ran — keep only its paths
        const live = sessionsRef.current.find((s) => s.id === session.id);
        if (!live) continue;
        const next = Object.fromEntries(
          (live.relatedFolders ?? []).filter((p) => info[p]).map((p) => [p, info[p]]),
        );
        if (JSON.stringify(next) !== JSON.stringify(live.relatedFolderInfo ?? {})) {
          deps.current.updateSession(session.id, { relatedFolderInfo: next });
        }
      }
    };
    void run();
    const timer = setInterval(() => void run(), RELATED_CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [key]);
}
