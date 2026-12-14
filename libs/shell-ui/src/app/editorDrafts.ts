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

export const editorDrafts = {
  get: (path: string) => drafts.get(path),
  set: (path: string, contents: string) => void drafts.set(path, contents),
  drop: (path: string) => void drafts.delete(path),
  has: (path: string) => drafts.has(path),
};
