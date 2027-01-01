import type { EditorTab } from '../types';
import { resolvePath } from './fileService';

/** A file on a machine: the same path on another host is another file. */
export interface HostFile {
  /** The paired host it is on; empty for this machine. */
  host: string;
  /** Absolute path. */
  path: string;
  /** Text of the git view's diff editor, kept apart from the file editors'. */
  diff?: boolean;
}

export interface EditorDraft extends HostFile {
  text: string;
  /** What the file held when the text was begun — tells a save whether it changed since. */
  base: string;
}

/**
 * Unsaved editor text that outlives its `EditorView`.
 *
 * The view is unmounted whenever its tab is hidden by a session or view
 * switch, and a fresh mount re-reads the file from disk. Without this store
 * that read silently replaces whatever was typed and not yet saved. Drafts
 * are kept per file, in memory only, and dropped on save or when the user
 * discards the changes.
 */
const drafts = new Map<string, EditorDraft>();

export interface MountedEditor {
  /** The file being edited; `base` is kept up to date by saves. */
  file: HostFile & { base: string };
  /** The text it started from. */
  opened: string;
  /** Put the text into the store, if it is unsaved. */
  park(): void;
  /** Forget the unsaved text: unmounting must not park it any more. */
  discard(): void;
}
/** A mounted editor holds its text itself until it is asked for it. */
const mounted = new Set<MountedEditor>();

const keyOf = (file: HostFile) => `${file.diff ? 'diff' : 'file'}\0${file.host}\0${file.path}`;

export const editorDrafts = {
  get: (file: HostFile) => drafts.get(keyOf(file)),
  set: (draft: EditorDraft) => void drafts.set(keyOf(draft), { ...draft }),
  drop: (file: HostFile) => void drafts.delete(keyOf(file)),
  has: (file: HostFile) => drafts.has(keyOf(file)),
  /** `text` is on disk now: the draft is done, or continues from there. */
  saved: (file: HostFile, text: string) => {
    const draft = drafts.get(keyOf(file));
    if (draft?.text === text) drafts.delete(keyOf(file));
    else if (draft) draft.base = text;
    // An editor that was mounted again while the save was under way.
    for (const editor of mounted) {
      if (keyOf(editor.file) === keyOf(file) && editor.opened === text) editor.file.base = text;
    }
  },
  mount: (editor: MountedEditor) => {
    mounted.add(editor);
    return () => void mounted.delete(editor);
  },
  /** The unsaved text of the files `pick` accepts, that of open editors included. */
  collect: (pick: (file: HostFile) => boolean): EditorDraft[] => {
    for (const editor of mounted) editor.park();
    return [...drafts.values()].filter(pick);
  },
  /** The text went elsewhere: drop it here, in open editors too. */
  forget: (file: HostFile) => {
    for (const editor of mounted) if (keyOf(editor.file) === keyOf(file)) editor.discard();
    drafts.delete(keyOf(file));
  },
};

/** Whether the file is somewhere below the folder. */
export function inFolder(folder: string, file: string): boolean {
  return file.startsWith(folder === '/' ? folder : `${folder}/`);
}

/** Whether one of a session's (or plugin view's) tabs edits the file. */
export function tabsEditFile(
  owner: { host: string; cwd?: string; tabs?: readonly EditorTab[] },
  file: HostFile,
): boolean {
  if (owner.host !== file.host) return false;
  return !!owner.tabs?.some((tab) => {
    const path = resolvePath(owner.cwd, tab.path);
    if (file.diff) return tab.kind === 'git' && inFolder(path, file.path);
    if (tab.kind === 'ide') return inFolder(path, file.path);
    return (tab.kind ?? 'editor') === 'editor' && file.path === path;
  });
}
