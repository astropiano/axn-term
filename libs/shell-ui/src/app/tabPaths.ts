import type { EditorTab } from '../types';

/**
 * The file or folder a tab shows, for the tab menu's "Copy path" / "Reveal":
 * editor, browser (folder), preview, git inspect (repo root), IDE (tree root)
 * and plugin tabs that carry a path (the architecture view's repo root).
 * Sub-shell and agent tabs show no path of their own (a sub-shell's cwd is
 * live, its own copy action reads it from the PTY).
 */
export function tabFsPath(tab: EditorTab): string | undefined {
  if (tab.kind === 'shell' || tab.kind === 'acp') return undefined;
  const path = tab.path?.trim();
  return path ? path : undefined;
}
