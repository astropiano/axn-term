import type { PathStat } from '@axn-term/session-backend';
import type { RelatedFolderInfo, RepoInfo, ShellSession } from '../types';
import type { RelatedFolder } from './session-plugins/plugin';

/**
 * Related folders — other folders a session works with (a second checkout,
 * the worktree of a related MR). The session stores plain paths
 * (`relatedFolders`); everything that shows or acts on them goes through
 * this module, so a folder is only ever handed on after it was checked to
 * exist (`checkRelatedFolders` → `relatedFolderInfo`).
 */

const basename = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

/** Normalize a user-given path: trimmed, no trailing slash; null unless absolute. */
export function normalizeRelatedPath(path: string): string | null {
  const p = path.trim().replace(/(.)\/+$/, '$1');
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) ? p : null;
}

/** The session's related folders that were checked and exist, in stored order. */
export function readRelatedFolders(session: ShellSession): RelatedFolder[] {
  const info = session.relatedFolderInfo ?? {};
  return (session.relatedFolders ?? [])
    .filter((path) => info[path]?.exists === true)
    .map((path) => ({ path, name: basename(path), repo: info[path].repo }));
}

/** Related folders that were checked and are gone (shown greyed out, removable). */
export function missingRelatedFolders(session: ShellSession): string[] {
  const info = session.relatedFolderInfo ?? {};
  return (session.relatedFolders ?? []).filter((path) => info[path]?.exists === false);
}

/**
 * Check every related folder on disk: it must exist and be a directory;
 * when it does, its git checkout (if any) is read too.
 */
export async function checkRelatedFolders(
  paths: string[],
  statPath: (path: string) => Promise<PathStat | null>,
  readRepo: (path: string) => Promise<RepoInfo | null>,
): Promise<Record<string, RelatedFolderInfo>> {
  const entries = await Promise.all(
    paths.map(async (path): Promise<[string, RelatedFolderInfo]> => {
      const stat = await statPath(path).catch(() => null);
      if (!stat?.isDir) return [path, { exists: false }];
      const repo = await readRepo(path).catch(() => null);
      return [path, repo ? { exists: true, repo } : { exists: true }];
    }),
  );
  return Object.fromEntries(entries);
}

/** `relatedFolders` with `path` added (deduplicated); unchanged for an invalid path. */
export function addRelatedFolder(session: ShellSession, path: string): string[] {
  const list = session.relatedFolders ?? [];
  const p = normalizeRelatedPath(path);
  if (!p || list.includes(p) || p === session.cwd) return list;
  return [...list, p];
}

/**
 * The session patch that relates `dir` — a folder just picked from a
 * listing, so it is marked existing until the check loop reads its repo.
 * Null when it is already related, the session's own folder, or not absolute.
 */
export function relateFolderPatch(session: ShellSession, dir: string): Partial<ShellSession> | null {
  const next = addRelatedFolder(session, dir);
  if (next === (session.relatedFolders ?? [])) return null;
  const path = next[next.length - 1];
  return { relatedFolders: next, relatedFolderInfo: { ...session.relatedFolderInfo, [path]: { exists: true } } };
}

export function removeRelatedFolder(session: ShellSession, path: string): string[] {
  return (session.relatedFolders ?? []).filter((p) => p !== path);
}
