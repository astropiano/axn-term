import type { EditorTab } from '../types';
import { resolvePath } from './fileService';

/**
 * Unsaved editor text that outlives its `EditorView`.
 *
 * The view is unmounted whenever its tab is hidden by a session or view
 * switch, and a fresh mount re-reads the file from disk. Without this store
 * that read silently replaces whatever was typed and not yet saved. Drafts
 * are kept per resolved file path, in memory only, and dropped on save or when
 * the user discards the changes.
 */
const drafts = new Map<string, string>();

interface MountedEditor {
  path: string;
  /** Put the text into the store, if it is unsaved. */
  park(): void;
  /** Forget the unsaved text: unmounting must not park it any more. */
  discard(): void;
}
/** A mounted editor holds its text itself until it is asked for it. */
const mounted = new Set<MountedEditor>();

export const editorDrafts = {
  get: (path: string) => drafts.get(path),
  set: (path: string, contents: string) => void drafts.set(path, contents),
  drop: (path: string) => void drafts.delete(path),
  has: (path: string) => drafts.has(path),
  mount: (editor: MountedEditor) => {
    mounted.add(editor);
    return () => void mounted.delete(editor);
  },
  /** The unsaved text of the files `pick` accepts, that of open editors included. */
  collect: (pick: (path: string) => boolean): Record<string, string> => {
    for (const editor of mounted) editor.park();
    return Object.fromEntries([...drafts].filter(([path]) => pick(path)));
  },
  /** The text went elsewhere: drop it here, in open editors too. */
  forget: (path: string) => {
    for (const editor of mounted) if (editor.path === path) editor.discard();
    drafts.delete(path);
  },
};

/** Whether one of a session's (or plugin view's) tabs edits the file. */
export function tabsEditFile(
  tabs: readonly EditorTab[] | undefined,
  cwd: string | undefined,
  file: string,
): boolean {
  return !!tabs?.some((tab) => {
    const path = resolvePath(cwd, tab.path);
    if (tab.kind === 'ide') return file.startsWith(path === '/' ? path : `${path}/`);
    return (tab.kind ?? 'editor') === 'editor' && file === path;
  });
}
