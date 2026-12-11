import { Trans } from '@lingui/react/macro';
import { AlertTriangle, FolderTree } from 'lucide-react';

/** Why a path link is not a plain one — shown in the hover card. */
export type PathNotice =
  /** Not in the session, found in one of its related folders. */
  | { kind: 'via'; folderName: string; folderPath: string; /** The paired host the session runs on, when it is a remote session. */ host?: string }
  /** Not in the session, but in several related folders: we cannot tell which one is meant. */
  | { kind: 'ambiguous'; token: string; hits: { folderName: string; path: string }[] };

/** The card's first line for a path found in a related folder. */
export function PathViaNotice({ notice }: { notice: Extract<PathNotice, { kind: 'via' }> }) {
  return (
    <div className="flex items-start gap-1.5 border-b border-[var(--border)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
      <FolderTree className="mt-px h-3 w-3 shrink-0" />
      <span className="min-w-0 break-words">
        {notice.host ? (
          <Trans>
            In related folder <b>{notice.folderName}</b> ({notice.folderPath}) on remote host <b>{notice.host}</b>
          </Trans>
        ) : (
          <Trans>
            In related folder <b>{notice.folderName}</b> ({notice.folderPath})
          </Trans>
        )}
      </span>
    </div>
  );
}

/** The whole card for an ambiguous path: an error, no actions. */
export function PathAmbiguousCard({ notice }: { notice: Extract<PathNotice, { kind: 'ambiguous' }> }) {
  return (
    <div role="alert" className="px-2.5 py-2 text-xs text-[var(--red)]">
      <div className="flex items-start gap-1.5 font-medium">
        <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          <Trans>
            <code>{notice.token}</code> is not in this session, and exists in {notice.hits.length} related folders — which one is meant is unknown.
          </Trans>
        </span>
      </div>
      <ul className="mt-1.5 space-y-0.5 pl-5 font-mono text-[11px] text-[var(--text-secondary)]">
        {notice.hits.map((h) => (
          <li key={h.path} className="break-all">
            {h.path}
          </li>
        ))}
      </ul>
    </div>
  );
}
