import { useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { FolderOpen, FolderPlus, FolderX, MoreHorizontal, SquareTerminal, X } from 'lucide-react';
import { ContextMenu, menuItemClass } from '../ContextMenu';
import type { RelatedFolder } from './session-plugins/plugin';

/**
 * The `core.related` card element: one dashed box per related folder — its
 * name and branch, then the rows the `relatedFolderCard` layout places
 * (`panel`) — and a greyed line per folder that is gone. The dashed outline
 * is the related-folder mark, the same one the folder's title chips carry.
 * Right-click (or the ⋯ button) opens a sub-shell there, browses it, or
 * removes it.
 */
export function RelatedFoldersSection({
  folders,
  missing,
  rowsFor,
  onOpenSubShell,
  onBrowse,
  onRemove,
  onAdd,
}: {
  folders: RelatedFolder[];
  missing: string[];
  /** The rendered `panel` rows for one folder (empty rows already dropped). */
  rowsFor: (folder: RelatedFolder) => ReactNode[];
  onOpenSubShell?: (folder: RelatedFolder) => void;
  onBrowse?: (folder: RelatedFolder) => void;
  onRemove?: (path: string) => void;
  onAdd?: () => void;
}) {
  const { t } = useLingui();
  const [menu, setMenu] = useState<{ x: number; y: number; folder: RelatedFolder } | null>(null);
  if (folders.length === 0 && missing.length === 0 && !onAdd) return null;
  const close = () => setMenu(null);
  return (
    <div className="mb-2 flex flex-col gap-1 text-[11px]" data-testid="related-folders">
      {folders.map((folder) => {
        const rows = rowsFor(folder);
        return (
          <div
            key={folder.path}
            className="axn-related-box flex min-w-0 flex-col gap-0.5 overflow-hidden rounded-[var(--radius-sm)] px-1.5 py-1"
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenu({ x: e.clientX, y: e.clientY, folder });
            }}
          >
            <div className="flex min-w-0 items-center gap-1">
              <span className="min-w-0 shrink truncate font-medium text-[var(--text-primary)]" data-tip={t`Related folder: ${folder.path}`}>
                {folder.name}
              </span>
              {folder.repo?.branch && (
                <span className="min-w-0 shrink-[2] truncate font-mono text-[var(--text-secondary)]" data-tip={folder.repo.branch}>
                  {folder.repo.branch}
                </span>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ x: r.left, y: r.bottom, folder });
                }}
                className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)]"
                aria-label={t`Related folder actions`}
              >
                <MoreHorizontal className="h-3 w-3" />
              </button>
            </div>
            <div className="flex min-w-0 flex-col gap-0.5 [&_a]:min-w-0">{rows}</div>
          </div>
        );
      })}
      {missing.map((path) => (
        <div
          key={path}
          className="axn-related-box flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-1 text-[var(--text-secondary)] opacity-60"
          data-tip={t`${path} no longer exists`}
        >
          <FolderX className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate line-through">{path}</span>
          {onRemove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(path);
              }}
              className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-[var(--radius-sm)] hover:bg-[var(--fill-2)]"
              aria-label={t`Remove`}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      ))}
      {onAdd && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onAdd();
          }}
          className="axn-related-box flex items-center gap-1 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]"
          data-tip={t`Add a related folder`}
        >
          <FolderPlus className="h-3 w-3 shrink-0" />
          <Trans>Add a related folder</Trans>
        </button>
      )}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={close} className="rounded-[var(--radius-lg)] bg-[var(--elevated)] p-1 shadow-[var(--shadow-pop)]">
          {onOpenSubShell && (
            <button
              type="button"
              className={menuItemClass}
              onClick={() => {
                onOpenSubShell(menu.folder);
                close();
              }}
            >
              <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
              <Trans>Open sub-shell here</Trans>
            </button>
          )}
          {onBrowse && (
            <button
              type="button"
              className={menuItemClass}
              onClick={() => {
                onBrowse(menu.folder);
                close();
              }}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              <Trans>Browse folder</Trans>
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              className={menuItemClass}
              onClick={() => {
                onRemove(menu.folder.path);
                close();
              }}
            >
              <X className="h-3.5 w-3.5 shrink-0" />
              <Trans>Remove related folder</Trans>
            </button>
          )}
        </ContextMenu>
      )}
    </div>
  );
}
