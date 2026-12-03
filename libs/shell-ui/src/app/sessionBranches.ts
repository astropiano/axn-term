import type { ShellSession } from '../types';
import type { SessionIdentifier } from './session-plugins/plugin';
import { readRelatedFolders } from './relatedFolders';

/**
 * The core's `branch` identifiers: one per checkout a session works in — its
 * own, and each related folder that exists and is a git checkout.
 *
 * `value` is the branch; `data` says where: `root` (the checkout), `remote`
 * (its `origin` URL) and `folder` (the related folder's path, empty for the
 * session's own). Plugins that look things up by branch (MR/PR lists) read
 * these with `getSessionIdentifiers('branch')` instead of each session
 * fetching for itself.
 */
export function branchIdentifiers(session: ShellSession): SessionIdentifier[] {
  const out: SessionIdentifier[] = [];
  const own = session.repo;
  if (own?.root && own.branch) {
    out.push({
      kind: 'branch',
      value: own.branch,
      source: 'core',
      label: own.name,
      data: { root: own.root, remote: own.remote ?? '', folder: '' },
    });
  }
  for (const folder of readRelatedFolders(session)) {
    const r = folder.repo;
    if (!r?.root || !r.branch) continue;
    out.push({
      kind: 'branch',
      value: r.branch,
      source: 'core',
      label: folder.name,
      data: { root: r.root, remote: r.remote ?? '', folder: folder.path },
    });
  }
  return out;
}
