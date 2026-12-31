import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '@lingui/core/macro';
import { surfaceRef } from '../motion';
import { useSessionBackend, useShellServices } from '../services';
import { registerViewFocus } from './viewFocus';
import {
  GitBranch,
  GitCompareArrows,
  RefreshCw,
  Plus,
  Minus,
  FileDiff,
  Columns2,
  Rows2,
  Hourglass,
  Save,
  Sparkles,
  MessageSquare,
  Send,
  Check,
  Pause,
  Trash2,
  Undo2,
} from 'lucide-react';
import { useSettings } from '../SettingsProvider';
import { usePluginSettings } from './PluginSettingsProvider';
import { ContextMenu, menuItemClass, menuDividerClass } from '../ContextMenu';
import {
  actionableComments,
  buildCommentsPrompt,
  captureAnchor,
  commentsForFile,
  diffPromptSubject,
  nextCommentId,
  reanchorComments,
  sendCommentsPayload,
} from './diffComments';
import { pickFromList } from './pickerHost';
import { defaultTabLabel } from './subshellPromote';
import {
  buildExplainPrompt,
  buildTalkPrompt,
  explainCommand,
  explainKeyForCommit,
  explainKeyForCommitFile,
  explainKeyForWorktreeFile,
  fnv1a,
  loadExplanations,
  normalizeReviewAgent,
  removeExplanation,
  saveExplanation,
  talkCommand,
} from './gitReview';
import type { Explanation, ExplanationMap, ReviewAgent } from './gitReview';
import { monaco, applyAxnMonacoTheme, languageForPath, AXN_MONACO_THEME } from './monacoSetup';
import { bindEditorClipboard } from './monacoClipboard';
import { backendFileService, resolvePath } from './fileService';
import { editorDrafts, inFolder, type MountedEditor } from './editorDrafts';
import { fileText, replaceText } from './monacoText';
import { conflictMessage, saveFile, type SaveResult } from './saveFile';
import { GitGraph } from './GitGraph';
import {
  assignLanes,
  gitBackendHandle, git,
  historyRefs,
  indexBlob,
  parseLog,
  parseNameStatusZ,
  parsePorcelainZ,
  splitStatus,
  unstagedBaseSpecs,
  LOG_FORMAT,
} from './gitClient';
import type { CommitFile, GitCommit, StatusFile, WorktreeStatus } from './gitClient';
import { ptyIdOf } from '../types';
import type { DiffComment, EditorTab, ShellSession } from '../types';
import { isMac } from '../platform';

const diffSaveTip = isMac ? 'Save (⌘S / Ctrl+S)' : 'Save (Ctrl+S)';

const LOG_LIMIT = 400;
const MIN_HISTORY_H = 96;
const MAX_HISTORY_H = 560;

// ---------------------------------------------------------------------------
// Diff editor (Monaco)
// ---------------------------------------------------------------------------

interface DiffContent {
  title: string;
  language: string;
  original: string;
  modified: string;
  binary?: boolean;
  /** Message shown instead of the diff (identical files, nothing selected). */
  note?: string;
  /**
   * The worktree file the modified side mirrors — set only when the diff
   * shows the live file on disk (unstaged/untracked/conflicted), making the
   * modified editor writable.
   */
  file?: MountedEditor['file'];
  /** `modified` is text from earlier that was never written to the file. */
  unsaved?: boolean;
}

/** Handle parents use to save pending diff edits before swapping views. */
interface DiffEditorApi {
  isDirty(): boolean;
  /**
   * Write pending modified-side edits to disk; resolves immediately when
   * clean. False when the file changed meanwhile and stays as it is: the
   * edits are only in this editor then. `ask` lets the user decide.
   */
  flush(ask: boolean): Promise<boolean>;
  /** Center a line in the pane for `side` (comment navigation). */
  reveal(side: 'old' | 'new', line: number): void;
}

/** A non-empty text selection in one of the diff editor's panes. */
export interface DiffSelection {
  text: string;
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
}

function MonacoDiff({
  diff,
  sideBySide,
  onSave,
  apiRef,
  onDirtyChange,
  onDiscuss,
  onComment,
  comments,
}: {
  diff: DiffContent;
  sideBySide: boolean;
  /** Persist modified-side edits (of a diff with a `file`). */
  onSave: (file: MountedEditor['file'], contents: string, ask: boolean) => Promise<SaveResult>;
  apiRef?: { current: DiffEditorApi | null };
  onDirtyChange?: (dirty: boolean) => void;
  /** Open an agent conversation about the selected text (review-agent talk). */
  onDiscuss?: (sel: DiffSelection) => void;
  /** Anchor a review comment to the selected lines. */
  onComment?: (sel: DiffSelection) => void;
  /** Comments anchored on this file — rendered as line markers + hovers. */
  comments?: DiffComment[];
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const modelsRef = useRef<{
    original: monaco.editor.ITextModel;
    modified: monaco.editor.ITextModel;
  } | null>(null);
  const { activeTheme } = useSettings();
  const { services } = useShellServices();
  const [menu, setMenu] = useState<ViewMenu | null>(null);
  const dirtyRef = useRef(false);
  const decorRef = useRef<{
    orig: monaco.editor.IEditorDecorationsCollection;
    mod: monaco.editor.IEditorDecorationsCollection;
  } | null>(null);
  /** Swallow the content-change event a model swap produces. */
  const suppressDirty = useRef(false);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  /** The diff in the editor. */
  const shownRef = useRef<DiffContent | null>(null);

  const markDirty = (dirty: boolean) => {
    dirtyRef.current = dirty;
    onDirtyChangeRef.current?.(dirty);
  };

  const park = () => {
    const editor = editorRef.current;
    const file = shownRef.current?.file;
    if (editor && file && dirtyRef.current) {
      editorDrafts.set({ ...file, text: fileText(editor.getModifiedEditor()) });
    }
  };

  const pendingSave = useRef<Promise<boolean> | null>(null);
  const save = async (ask: boolean): Promise<boolean> => {
    const editor = editorRef.current;
    const file = shownRef.current?.file;
    if (!editor || !file || !dirtyRef.current) return true;
    const modified = editor.getModifiedEditor();
    const contents = fileText(modified);
    let result: SaveResult;
    try {
      result = await onSaveRef.current(file, contents, ask);
    } catch {
      return true; // the parent surfaced the error and kept the text as a draft
    }
    if (result.outcome === 'conflict') return false;
    if (shownRef.current?.file !== file) return true;
    if (result.outcome === 'reload') {
      replaceText(modified, result.text);
      markDirty(false);
    } else {
      markDirty(fileText(modified) !== contents);
    }
    return true;
  };
  const saveRef = useRef(save);
  saveRef.current = async (ask) => {
    // One at a time: the next one compares with what this one wrote.
    while (pendingSave.current) await pendingSave.current;
    const run = save(ask);
    pendingSave.current = run;
    try {
      return await run;
    } finally {
      pendingSave.current = null;
    }
  };

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = {
      isDirty: () => dirtyRef.current,
      flush: (ask) => saveRef.current(ask),
      reveal: (side, line) => {
        const editor = editorRef.current;
        if (!editor) return;
        const pane = side === 'new' ? editor.getModifiedEditor() : editor.getOriginalEditor();
        pane.revealLineInCenter(line);
        pane.setPosition({ lineNumber: line, column: 1 });
        editor.getModifiedEditor().focus();
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef]);

  useEffect(() => {
    if (!containerRef.current) return;
    applyAxnMonacoTheme(activeTheme);
    const editor = monaco.editor.createDiffEditor(containerRef.current, {
      theme: AXN_MONACO_THEME,
      readOnly: true,
      originalEditable: false,
      // Monaco's own context menu offers "Go to Definition" etc. — nonsense
      // in a read-only diff. Disabled; a plain DOM menu is bound below.
      contextmenu: false,
      renderSideBySide: sideBySide,
      automaticLayout: true,
      fontSize: 13,
      fontFamily:
        '"Monaspace Neon Var", "Monaspace Neon", "Fira Code", "Cascadia Code", monospace',
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      padding: { top: 8 },
      hideUnchangedRegions: { enabled: true },
    });
    editorRef.current = editor;
    const modifiedEditor = editor.getModifiedEditor();
    decorRef.current = {
      orig: editor.getOriginalEditor().createDecorationsCollection(),
      mod: modifiedEditor.createDecorationsCollection(),
    };
    const changeSub = modifiedEditor.onDidChangeModelContent(() => {
      if (suppressDirty.current || dirtyRef.current || !shownRef.current?.file) return;
      markDirty(true);
    });
    // CtrlCmd is Cmd on macOS / Ctrl elsewhere; WinCtrl is Ctrl on
    // macOS+Linux / Win on Windows — together both ⌘S and Ctrl+S save.
    const saveKey = () => void saveRef.current(true);
    modifiedEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveKey);
    modifiedEditor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyS, saveKey);
    bindEditorClipboard(modifiedEditor, services);
    bindEditorClipboard(editor.getOriginalEditor(), services);
    return () => {
      // The tab or session is being left: like a switch to another file, that
      // writes the edits. What cannot be written stays a draft.
      park();
      if (!pendingSave.current) void saveRef.current(false);
      shownRef.current = null;
      changeSub.dispose();
      modelsRef.current?.original.dispose();
      modelsRef.current?.modified.dispose();
      modelsRef.current = null;
      decorRef.current = null;
      editor.dispose();
      editorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Line markers + hovers for the file's anchored comments.
  useEffect(() => {
    const d = decorRef.current;
    if (!d) return;
    const toDecor = (side: 'old' | 'new') =>
      (comments ?? [])
        .filter((c) => c.side === side)
        .map((c) => ({
          range: new monaco.Range(c.range[0], 1, c.range[1], 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: `axn-cm axn-cm-${c.resolution}${
              c.status === 'stale' ? ' axn-cm-stale' : ''
            }`,
            hoverMessage: {
              value: `**${c.resolution}${c.status !== 'active' ? ` · ${c.status}` : ''}**\n\n${c.body}`,
            },
          },
        }));
    d.mod.set(toDecor('new'));
    d.orig.set(toDecor('old'));
  }, [comments]);

  useEffect(() => {
    applyAxnMonacoTheme(activeTheme);
  }, [activeTheme]);

  useEffect(() => {
    editorRef.current?.updateOptions({ renderSideBySide: sideBySide });
  }, [sideBySide]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    // The same file read again keeps its place.
    const view = shownRef.current?.title === diff.title ? editor.saveViewState() : null;
    shownRef.current = diff;
    markDirty(!!diff.unsaved);
    suppressDirty.current = true;
    modelsRef.current?.original.dispose();
    modelsRef.current?.modified.dispose();
    const original = monaco.editor.createModel(diff.original, diff.language);
    const modified = monaco.editor.createModel(diff.modified, diff.language);
    modelsRef.current = { original, modified };
    editor.setModel({ original, modified });
    if (view) editor.restoreViewState(view);
    editor.updateOptions({ readOnly: !diff.file });
    suppressDirty.current = false;
    if (!diff.file) return;
    return editorDrafts.mount({
      file: diff.file,
      opened: diff.modified,
      park,
      discard: () => markDirty(false),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diff]);

  return (
    <div
      className="h-full w-full"
      onContextMenu={(e) => {
        e.preventDefault();
        const editor = editorRef.current;
        if (!editor) return;
        const modified = editor.getModifiedEditor();
        const original = editor.getOriginalEditor();
        // The non-empty selection wins; right-clicking with no selection
        // still offers the whole-buffer copies.
        const selInfo = [modified, original]
          .map((ed, i): DiffSelection | null => {
            const sel = ed.getSelection();
            if (!sel || sel.isEmpty()) return null;
            const text = ed.getModel()?.getValueInRange(sel) ?? '';
            return text
              ? {
                  text,
                  side: i === 0 ? 'new' : 'old',
                  startLine: sel.startLineNumber,
                  endLine: sel.endLineNumber,
                }
              : null;
          })
          .find((s): s is DiffSelection => s != null);
        const selText = selInfo?.text ?? null;
        const items: ViewMenuItem[] = [
          {
            label: 'Copy selection',
            disabled: !selText,
            onClick: () => void services.copyText(selText!),
          },
          {
            label: 'Copy all (new)',
            onClick: () => void services.copyText(modified.getModel()?.getValue() ?? ''),
          },
          {
            label: 'Copy all (old)',
            onClick: () => void services.copyText(original.getModel()?.getValue() ?? ''),
          },
        ];
        if (onComment || onDiscuss) {
          items.push({
            label: 'Comment on selection',
            divider: true,
            disabled: !selInfo || !onComment,
            onClick: () => selInfo && onComment?.(selInfo),
          });
        }
        if (onDiscuss) {
          items.push({
            label: 'Discuss this change',
            divider: !onComment,
            disabled: !selInfo,
            onClick: () => selInfo && onDiscuss(selInfo),
          });
        }
        setMenu({ x: e.clientX, y: e.clientY, items });
      }}
    >
      <div ref={containerRef} className="h-full w-full" />
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.items.map((it, i) => (
            <button
              key={i}
              type="button"
              disabled={it.disabled}
              className={menuItemClass + (it.disabled ? ' opacity-40' : '')}
              onClick={() => {
                setMenu(null);
                it.onClick?.();
              }}
            >
              {it.label}
            </button>
          ))}
        </ContextMenu>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Data loading helpers
// ---------------------------------------------------------------------------

async function showBlob(sessionId: string, root: string, spec: string): Promise<string | null> {
  try {
    return await git(sessionId, root, ['show', spec, '--']);
  } catch {
    return null;
  }
}

async function readDisk(sessionId: string, root: string, path: string): Promise<string | null> {
  try {
    return await backendFileService(gitBackendHandle(), sessionId).readFile(path, root);
  } catch {
    return null;
  }
}

function isBinary(content: string | null): boolean {
  return content != null && (content.includes('\u0000') || content.includes('�'));
}

// -- review-agent diff sources -------------------------------------------------

/** Raw diff text for a worktree file — the prompt body for explain/talk. */
async function diffTextForWorktreeFile(
  sessionId: string,
  root: string,
  f: StatusFile,
  area: NonNullable<FileSel['area']>,
): Promise<string> {
  if (area === 'staged') return git(sessionId, root, ['diff', '--cached', '--', f.path]);
  if (area === 'unstaged' || area === 'conflicted')
    return git(sessionId, root, ['diff', '--', f.path]);
  const content = await readDisk(sessionId, root, f.path);
  return `new file ${f.path}:\n\n${content ?? '(file not readable)'}`;
}

/** Commit header + full patch — `git show` default format. */
async function diffTextForCommit(sessionId: string, root: string, c: GitCommit): Promise<string> {
  return git(sessionId, root, ['show', c.hash]);
}

/** Commit header + just this file's patch. */
async function diffTextForCommitFile(
  sessionId: string,
  root: string,
  sha: string,
  f: CommitFile,
): Promise<string> {
  return git(sessionId, root, ['show', sha, '--', f.path]);
}

function fileLetter(status: string): string {
  return status[0] ?? '?';
}

const LETTER_COLOR: Record<string, string> = {
  M: 'text-[var(--yellow)]',
  A: 'text-[var(--green)]',
  D: 'text-[var(--red)]',
  R: 'text-[var(--blue)]',
  C: 'text-[var(--blue)]',
  T: 'text-[var(--yellow)]',
  U: 'text-[var(--red)]',
  '?': 'text-[var(--orange)]',
};

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

type Selection = { kind: 'worktree' } | { kind: 'commit'; commit: GitCommit };

interface FileSel {
  path: string;
  oldPath?: string;
  /** Which worktree area the file was clicked in. */
  area?: 'staged' | 'unstaged' | 'untracked' | 'conflicted';
}

interface ViewMenuItem {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Render a divider above this item. */
  divider?: boolean;
}

interface ViewMenu {
  x: number;
  y: number;
  /** Optional dimmed header line (e.g. the clicked commit/file). */
  title?: string;
  items: ViewMenuItem[];
}

interface ExplainPop {
  x: number;
  y: number;
  key: string;
}

/** One explainable unit — a commit, a file in a commit, or a worktree file. */
interface ReviewTarget {
  /** Store key for the persisted explanation. */
  key: string;
  /** Short name for the agent sub-shell tab, e.g. "commit a1b2c3d". */
  name: string;
  /** Subject line inside the agent prompt. */
  subject: string;
  getDiff: () => Promise<string>;
}

export function GitInspectView({
  session,
  tab,
  isVisible,
  onOpenFile,
  onOpenSubShell,
  onUpdateTab,
  focusId,
}: {
  session: ShellSession;
  tab: EditorTab;
  isVisible: boolean;
  /** Opens a worktree file (absolute path) in an editor tab. */
  onOpenFile?: (path: string) => void;
  /** Opens a sub-shell tab running `command` in `cwd` (agent "talk" feature). */
  onOpenSubShell?: (command: string, cwd: string, label?: string, agent?: ReviewAgent) => void;
  /** Persists tab fields — comments live on `tab.comments`. */
  onUpdateTab?: (patch: Partial<EditorTab>) => void;
  /** Register the view as the tab's focus target for session switching. */
  focusId?: string;
}) {
  const backend = useSessionBackend();
  const { services } = useShellServices();
  const rootRef = useRef<HTMLDivElement | null>(null);

  // The tab's focus target for app navigation — session/tab switching
  // shortcuts land on the view so review keys keep going to this tab.
  useEffect(() => {
    if (!focusId) return;
    return registerViewFocus(focusId, () => rootRef.current?.focus());
  }, [focusId]);

  const root = tab.path;
  const base = tab.base?.trim() || undefined;
  const sessionId = session.id;
  const host = session.remote?.hostId ?? '';
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [head, setHead] = useState<string | null>(null);
  const [branch, setBranch] = useState<string | null>(null);
  const [sel, setSel] = useState<Selection>({ kind: 'worktree' });
  /**
   * `tab.base` compare target — resolved merge-base + commit count, or the
   * failure reason. Drives the "Changes vs <base>" section (three-dot diff,
   * i.e. what a merge request against that ref would introduce).
   */
  const [compare, setCompare] = useState<
    { base: string; mergeBase: string; commits: number } | { base: string; error: string } | null
  >(null);
  const [selFile, setSelFile] = useState<FileSel | null>(null);
  const [commitFiles, setCommitFiles] = useState<CommitFile[]>([]);
  const [diff, setDiff] = useState<DiffContent | null>(null);
  const [commitMsg, setCommitMsg] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sideBySide, setSideBySide] = useState(true);
  const [historyH, setHistoryH] = useState(220);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [viewMenu, setViewMenu] = useState<ViewMenu | null>(null);
  const diffApiRef = useRef<DiffEditorApi | null>(null);
  const [diffDirty, setDiffDirty] = useState(false);
  const [diffSaving, setDiffSaving] = useState(false);
  const [explanations, setExplanations] = useState<ExplanationMap>({});
  const [pendingExplain, setPendingExplain] = useState<Set<string>>(new Set());
  const [explainPop, setExplainPop] = useState<ExplainPop | null>(null);
  const lastLogRef = useRef<string | null>(null);
  const loadSeq = useRef(0);
  const selRef = useRef(sel);
  const selFileRef = useRef(selFile);
  selRef.current = sel;
  selFileRef.current = selFile;
  const diffRef = useRef(diff);
  diffRef.current = diff;

  const hasChanges =
    !!status &&
    (status.staged.length > 0 ||
      status.unstaged.length > 0 ||
      status.untracked.length > 0 ||
      status.conflicted.length > 0);

  // -- data loading ----------------------------------------------------------

  const refresh = useCallback(
    async (includeLog = true) => {
      try {
        const [statusOut, headOut, branchOut] = await Promise.all([
          git(sessionId, root, ['status', '--porcelain', '-z', '--untracked-files=all']),
          git(sessionId, root, ['rev-parse', '--verify', 'HEAD']).catch(() => ''),
          git(sessionId, root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
        ]);
        setStatus(splitStatus(parsePorcelainZ(statusOut)));
        setHead(headOut.trim() || null);
        setBranch(branchOut.trim() || null);
        // Compare target (merge-request style): merge-base(base, HEAD) vs
        // HEAD. Ref missing vs. no common ancestor get distinct messages.
        // A base that resolves also narrows the history to HEAD + base.
        let logBase: string | undefined;
        if (base) {
          const exists = await git(sessionId, root, [
            'rev-parse',
            '--verify',
            '--quiet',
            base,
          ]).catch(() => '');
          if (!exists.trim()) {
            setCompare({ base, error: `unknown ref: ${base}` });
          } else {
            logBase = base;
            const [mbOut, countOut] = await Promise.all([
              git(sessionId, root, ['merge-base', base, 'HEAD']).catch(() => ''),
              git(sessionId, root, ['rev-list', '--count', `${base}...HEAD`]).catch(
                () => '',
              ),
            ]);
            const mb = mbOut.trim();
            setCompare(
              mb
                ? { base, mergeBase: mb, commits: parseInt(countOut.trim(), 10) || 0 }
                : { base, error: `no common ancestor with ${base}` },
            );
          }
        } else {
          setCompare(null);
        }
        if (includeLog) {
          const logOut = await git(sessionId, root, [
            'log',
            ...historyRefs(logBase),
            '--topo-order',
            `-n${LOG_LIMIT}`,
            `--format=${LOG_FORMAT}`,
          ]).catch(() => '');
          // An unchanged log keeps its list, and with it the drawn graph.
          if (logOut !== lastLogRef.current) {
            lastLogRef.current = logOut;
            setCommits(parseLog(logOut));
          }
        }
        setError(null);
      } catch (e) {
        setError(String(e));
      }
    },
    [root, base],
  );

  /**
   * Persist the diff editor's pending edits, if any. Called before the diff
   * is swapped for another file/commit so edits are never silently dropped.
   * False: the file changed on disk and the user stays with the edits.
   */
  const flushDiff = useCallback(async () => (await diffApiRef.current?.flush(true)) ?? true, []);

  const saveDiff = useCallback(
    async (file: MountedEditor['file'], contents: string, ask: boolean) => {
      setDiffSaving(true);
      // Kept until it is written: the view may close, or the write fail.
      editorDrafts.set({ ...file, text: contents });
      try {
        const service = backendFileService(gitBackendHandle(), sessionId);
        const result = await saveFile(service, file, contents, ask);
        if (result.outcome === 'conflict') {
          setError(conflictMessage(result));
          return result;
        }
        if (result.outcome === 'reload') {
          editorDrafts.drop(file);
          file.base = result.text;
        } else {
          editorDrafts.saved(file, contents);
          file.base = contents;
        }
        setError(null);
        await refresh();
        return result;
      } catch (e) {
        setError(String(e));
        throw e;
      } finally {
        setDiffSaving(false);
      }
    },
    [refresh],
  );

  /** `again`: the shown file, after a refresh — replaced only if it changed. */
  const loadWorktreeDiff = useCallback(
    async (f: StatusFile, area: NonNullable<FileSel['area']>, again = false) => {
      const seq = ++loadSeq.current;
      const path = f.path;
      const oldPath = f.oldPath ?? f.path;
      let original = '';
      let modified: string | null = '';
      if (area === 'untracked') {
        modified = await readDisk(sessionId, root, path);
      } else if (area === 'staged') {
        original = (await showBlob(sessionId, root, `HEAD:${oldPath}`)) ?? '';
        modified =
          f.index === 'D' ? '' : ((await showBlob(sessionId, root, indexBlob(path))) ?? (await readDisk(sessionId, root, path)));
      } else {
        original = '';
        for (const spec of unstagedBaseSpecs(f)) {
          const blob = await showBlob(sessionId, root, spec);
          if (blob !== null) {
            original = blob;
            break;
          }
        }
        modified = f.worktree === 'D' ? '' : await readDisk(sessionId, root, path);
      }
      if (seq !== loadSeq.current) return;
      // The modified side mirrors the worktree file for unstaged/untracked/
      // conflicted rows — those are editable. Staged diffs show the index
      // blob, so editing there is not offered.
      const worktreeBacked =
        area === 'untracked' ||
        ((area === 'unstaged' || area === 'conflicted') && f.worktree !== 'D');
      const file =
        worktreeBacked && backend.writeFile
          ? { host, path: resolvePath(root, path), base: modified ?? '', diff: true }
          : undefined;
      const title = area === 'staged' ? `${path} — staged` : `${path} — working tree`;
      const current = diffRef.current;
      if (again && current?.title === title) {
        const base = current.file?.base ?? current.modified;
        if (diffApiRef.current?.isDirty()) {
          if (modified !== base) setError(conflictMessage({}));
          return;
        }
        if (current.original === original && modified === base) return;
      }
      const draft = file && editorDrafts.get(file);
      if (file && draft && draft.text !== modified) {
        if (draft.base !== modified) setError(conflictMessage({}));
        file.base = draft.base;
        setDiff({ title, language: languageForPath(path), original, modified: draft.text, file, unsaved: true });
        return;
      }
      if (draft) editorDrafts.drop(draft);
      if (isBinary(original) || isBinary(modified)) {
        setDiff({ title: path, language: 'plaintext', original: '', modified: '', binary: true });
        return;
      }
      if (modified === null) {
        const note = t`This file cannot be shown: it is not UTF-8 text, or it cannot be read.`;
        setDiff({ title, language: 'plaintext', original: '', modified: '', note });
        return;
      }
      setDiff({
        title,
        language: languageForPath(path),
        original,
        modified,
        note: original === modified ? 'No differences' : undefined,
        file,
      });
    },
    [root, backend, host],
  );

  const loadCommitDiff = useCallback(
    async (commit: GitCommit, f: CommitFile) => {
      const seq = ++loadSeq.current;
      const parent = commit.parents[0];
      const oldPath = f.oldPath ?? f.path;
      const original = parent
        ? ((await showBlob(sessionId, root, `${parent}:${oldPath}`)) ?? '')
        : '';
      const modified = f.status.startsWith('D')
        ? ''
        : ((await showBlob(sessionId, root, `${commit.hash}:${f.path}`)) ?? '');
      if (seq !== loadSeq.current) return;
      if (isBinary(original) || isBinary(modified)) {
        setDiff({ title: f.path, language: 'plaintext', original: '', modified: '', binary: true });
        return;
      }
      setDiff({
        title: `${f.path} @ ${commit.hash.slice(0, 7)}`,
        language: languageForPath(f.path),
        original,
        modified,
        note: original === modified ? 'No differences' : undefined,
      });
    },
    [root],
  );

  const selectCommit = useCallback(
    async (commit: GitCommit, initialPath?: string) => {
      if (!(await flushDiff())) return;
      setSel({ kind: 'commit', commit });
      setSelFile(null);
      if (commit.hash === '') {
        setSel({ kind: 'worktree' });
        setDiff(null);
        return;
      }
      setDiff(null);
      try {
        const out =
          commit.parents.length > 0
            ? await git(sessionId, root, [
                'diff',
                '--name-status',
                '-z',
                commit.parents[0],
                commit.hash,
              ])
            : await git(sessionId, root, [
                'diff-tree',
                '--root',
                '--no-commit-id',
                '--name-status',
                '-r',
                '-z',
                commit.hash,
              ]);
        const files = parseNameStatusZ(out);
        setCommitFiles(files);
        if (files.length > 0) {
          const picked = (initialPath ? files.find((f) => f.path === initialPath) : undefined) ?? files[0];
          setSelFile({ path: picked.path, oldPath: picked.oldPath });
          void loadCommitDiff(commit, picked);
        }
      } catch (e) {
        setError(String(e));
      }
    },
    [root, loadCommitDiff, flushDiff],
  );

  const selectWorktreeFile = useCallback(
    async (f: StatusFile, area: NonNullable<FileSel['area']>) => {
      if (!(await flushDiff())) return;
      setSel({ kind: 'worktree' });
      setSelFile({ path: f.path, oldPath: f.oldPath, area });
      void loadWorktreeDiff(f, area);
    },
    [loadWorktreeDiff, flushDiff],
  );

  const selectCommitFile = useCallback(
    async (f: CommitFile) => {
      if (sel.kind !== 'commit' || !(await flushDiff())) return;
      setSelFile({ path: f.path, oldPath: f.oldPath });
      void loadCommitDiff(sel.commit, f);
    },
    [sel, loadCommitDiff, flushDiff],
  );

  // "Show changes" deep link (a path action on a file's hover menu): once the
  // worktree status is known, preselect that file's diff — unstaged first, a
  // partially staged file lands on its working-copy side. The field is
  // one-shot, cleared whether or not the file still has changes.
  useEffect(() => {
    const want = tab.selectFile;
    if (!want || !status) return;
    const areas = ['unstaged', 'staged', 'conflicted', 'untracked'] as const;
    for (const area of areas) {
      const f = status[area].find((x) => x.path === want || x.oldPath === want);
      if (f) {
        selectWorktreeFile(f, area);
        break;
      }
    }
    onUpdateTab?.({ selectFile: undefined });
  }, [status, tab.selectFile, selectWorktreeFile, onUpdateTab]);

  // -- git actions -----------------------------------------------------------

  const runOp = useCallback(
    async (args: string[], includeLog = false) => {
      setBusy(true);
      setError(null);
      try {
        await git(sessionId, root, args);
        await refresh(includeLog);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [root, refresh],
  );

  const stage = (paths: string[]) => runOp(['add', '--', ...paths]);
  // `reset`, not `restore --staged`: it also works before the first commit.
  // A renamed file is two index entries, the new name and the old one's deletion.
  const unstage = (files: StatusFile[]) =>
    runOp([
      'reset', '-q', '--',
      ...files.flatMap((f) => (f.index === 'R' && f.oldPath ? [f.oldPath, f.path] : [f.path])),
    ]);

  const doCommit = async () => {
    const msg = commitMsg.trim();
    const args = amend
      ? msg
        ? ['commit', '--amend', '-m', msg]
        : ['commit', '--amend', '--no-edit']
      : ['commit', '-m', msg];
    setBusy(true);
    setError(null);
    try {
      await git(sessionId, root, args);
      setCommitMsg('');
      setAmend(false);
      await refresh(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  // -- agent review: explain / talk ------------------------------------------

  const { pluginSettings } = usePluginSettings();
  const reviewAgent: ReviewAgent | null = normalizeReviewAgent(
    (pluginSettings['git-inspect'] as { reviewAgent?: unknown } | undefined)?.reviewAgent,
  );
  const storage = services.storage;
  const canExplain = !!reviewAgent && !!backend.exec && !!storage;
  const canTalk = !!reviewAgent && !!onOpenSubShell;
  const explanationsRef = useRef(explanations);
  explanationsRef.current = explanations;

  useEffect(() => {
    if (!storage) return;
    void loadExplanations(storage).then(setExplanations);
  }, [storage]);

  /**
   * Single-shot agent explanation: runs `<agent> -p "<prompt>"` via exec
   * (the prompt travels inside the command as a quoted heredoc — no temp
   * file, no fs capability), then stores the answer under `key`.
   */
  const explainChange = useCallback(
    async (key: string, subject: string, getDiff: () => Promise<string>) => {
      if (!canExplain || !reviewAgent || pendingExplain.has(key)) return;
      setPendingExplain((s) => new Set(s).add(key));
      setError(null);
      try {
        const diffText = await getDiff();
        const cmd = explainCommand(reviewAgent, buildExplainPrompt(subject, diffText));
        const out = (await backend.exec!(ptyIdOf(session), cmd, root)).trim();
        const entry: Explanation = {
          text: out || '(no explanation returned)',
          agent: reviewAgent,
          diffHash: fnv1a(diffText),
          at: Date.now(),
        };
        const next = await saveExplanation(storage!, explanationsRef.current, key, entry);
        setExplanations(next);
      } catch (e) {
        setError(String(e));
      } finally {
        setPendingExplain((s) => {
          const n = new Set(s);
          n.delete(key);
          return n;
        });
      }
    },
    [canExplain, reviewAgent, pendingExplain, backend, session, root, storage],
  );

  /**
   * Interactive variant: opens a sub-shell tab running the agent REPL
   * seeded with the prompt (`devin --`/`claude` with the prompt embedded
   * as a quoted heredoc), then drops into a login shell when it exits.
   */
  const talkAbout = useCallback(
    async (t: ReviewTarget) => {
      if (!canTalk || !reviewAgent) return;
      setBusy(true);
      setError(null);
      try {
        const diffText = await t.getDiff();
        onOpenSubShell!(
          talkCommand(reviewAgent, buildTalkPrompt(t.subject, diffText)),
          root,
          `${reviewAgent}: ${t.name}`,
          reviewAgent,
        );
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [canTalk, reviewAgent, onOpenSubShell, root],
  );

  /**
   * "Discuss this change" on a diff-editor selection — the selection text is
   * the prompt body; subject names file, line range, diff side and context
   * (commit sha / worktree area) so the agent knows what it's looking at.
   */
  const discussSelection = useCallback(
    (s: DiffSelection) => {
      if (!selFile) return;
      const range = `L${s.startLine}${s.endLine !== s.startLine ? `-${s.endLine}` : ''}`;
      const side = s.side === 'old' ? 'old side' : 'new side';
      const where =
        sel.kind === 'commit'
          ? `commit ${sel.commit.hash.slice(0, 7)}`
          : (selFile.area ?? 'worktree');
      void talkAbout({
        key: `sel:${selFile.path}`,
        name: `${selFile.path.split('/').pop() ?? selFile.path} ${range}`,
        subject: `${selFile.path} ${range} (${side} of the diff, ${where})`,
        getDiff: () => Promise.resolve(s.text),
      });
    },
    [selFile, sel, talkAbout],
  );

  // -- anchored diff comments ------------------------------------------------
  //
  // Comments persist on the tab (state.json) and re-anchor by content on
  // every diff refresh — the agent keeps editing, so line numbers drift.
  // 'resolution' is user triage (open/done/deferred); 'status' is anchor
  // health (active/moved/stale).

  const isCompare =
    sel.kind === 'commit' &&
    !!compare &&
    'mergeBase' in compare &&
    !!head &&
    sel.commit.hash === head &&
    sel.commit.parents[0] === compare.mergeBase;
  const activeCommitHash = sel.kind === 'commit' && !isCompare ? sel.commit.hash : undefined;
  const comments = tab.comments ?? [];
  const fileComments = selFile ? commentsForFile(comments, selFile.path, activeCommitHash) : [];
  const openCount = actionableComments(comments).length;
  const hasAgentTarget =
    (session.editors ?? []).some((e) => e.kind === 'shell' && (e.agent || e.agentActive)) || canTalk;
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [composer, setComposer] = useState<DiffSelection | null>(null);
  const [composerBody, setComposerBody] = useState('');
  const pendingRevealRef = useRef<{ path: string; side: 'old' | 'new'; line: number } | null>(null);

  const patchComments = useCallback(
    (next: DiffComment[]) => onUpdateTab?.({ comments: next }),
    [onUpdateTab],
  );

  // Re-anchor the viewed file's comments whenever its diff content changes.
  useEffect(() => {
    if (!selFile || !diff || diff.binary || comments.length === 0) return;
    const next = reanchorComments(
      comments,
      selFile.path,
      {
        original: diff.original,
        modified: diff.modified,
      },
      { commitHash: activeCommitHash },
    );
    if (next) patchComments(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diff, selFile?.path, activeCommitHash]);

  // Reveal a comment line once its target file finishes loading into MonacoDiff.
  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending || !diff || selFile?.path !== pending.path) return;
    pendingRevealRef.current = null;
    if (!diff.binary && !diff.note) {
      diffApiRef.current?.reveal(pending.side, pending.line);
    }
  }, [diff, selFile?.path]);

  const addComment = useCallback(() => {
    if (!composer || !selFile) return;
    const sideLines = (composer.side === 'new' ? diff?.modified : diff?.original)?.split('\n');
    const body = composerBody.trim();
    if (!sideLines?.length || !body) return;
    const c: DiffComment = {
      id: nextCommentId(),
      path: selFile.path,
      oldPath: selFile.oldPath,
      side: composer.side,
      ...(sel.kind === 'worktree' && selFile.area ? { area: selFile.area } : {}),
      ...(activeCommitHash ? { commitHash: activeCommitHash } : {}),
      range: [composer.startLine, composer.endLine],
      anchor: captureAnchor(sideLines, composer.startLine, composer.endLine),
      body,
      status: 'active',
      resolution: 'open',
      createdAt: Date.now(),
    };
    patchComments([...comments, c]);
    setComposer(null);
    setComposerBody('');
    setCommentsOpen(true);
  }, [activeCommitHash, composer, composerBody, comments, diff, patchComments, sel.kind, selFile]);

  const revealComment = useCallback(
    (c: DiffComment) => {
      const targetReveal = { path: c.path, side: c.side, line: c.range[0] };
      if (
        c.path === selFile?.path &&
        (c.commitHash ?? undefined) === activeCommitHash &&
        (!c.area || sel.kind !== 'worktree' || c.area === selFile.area)
      ) {
        diffApiRef.current?.reveal(c.side, c.range[0]);
        return;
      }
      if (c.commitHash) {
        if (sel.kind === 'commit' && !isCompare && sel.commit.hash === c.commitHash) {
          const cf = commitFiles.find((f) => f.path === c.path);
          if (cf) {
            pendingRevealRef.current = targetReveal;
            selectCommitFile(cf);
            return;
          }
        } else {
          const targetCommit = commits.find((cm) => cm.hash === c.commitHash);
          if (targetCommit) {
            pendingRevealRef.current = targetReveal;
            void selectCommit(targetCommit, c.path);
            return;
          }
        }
        setError(`Commit ${c.commitHash.slice(0, 7)} or file ${c.path} is not available in the current view`);
        return;
      }
      if (sel.kind === 'commit' && isCompare) {
        const cf = commitFiles.find((f) => f.path === c.path);
        if (cf) {
          pendingRevealRef.current = targetReveal;
          selectCommitFile(cf);
          return;
        }
      }
      if (status) {
        const areas: Array<NonNullable<FileSel['area']>> = c.area
          ? [c.area, ...(['unstaged', 'conflicted', 'staged', 'untracked'] as const).filter((a) => a !== c.area)]
          : ['unstaged', 'conflicted', 'staged', 'untracked'];
        for (const area of areas) {
          const found = status[area].find((f) => f.path === c.path);
          if (found) {
            pendingRevealRef.current = targetReveal;
            selectWorktreeFile(found, area);
            return;
          }
        }
      }
      setError(`File ${c.path} is no longer in the current diff`);
    },
    [
      activeCommitHash,
      commitFiles,
      commits,
      isCompare,
      sel,
      selFile,
      selectCommit,
      selectCommitFile,
      selectWorktreeFile,
      status,
    ],
  );

  const setResolution = useCallback(
    (id: string, resolution: DiffComment['resolution']) => {
      patchComments(comments.map((c) => (c.id === id ? { ...c, resolution } : c)));
    },
    [comments, patchComments],
  );

  const removeComment = useCallback(
    (id: string) => patchComments(comments.filter((c) => c.id !== id)),
    [comments, patchComments],
  );

  /**
   * Send open + deferred comments into the session's agent sub-shell (picked
   * via the list picker when several run). Bracketed paste keeps the
   * multi-line prompt a single composer entry in the agent TUI; the closing
   * \r submits it. No agent tab → seed a fresh review-agent talk tab.
   */
  const sendComments = useCallback(async () => {
    const subject = diffPromptSubject({ commitHash: activeCommitHash, base });
    const prompt = buildCommentsPrompt(subject, comments);
    if (!prompt) return;
    const agentTabs = (session.editors ?? []).filter(
      (e) => e.kind === 'shell' && (e.agent || e.agentActive),
    );
    let target: EditorTab | undefined = agentTabs[0];
    if (agentTabs.length > 1) {
      const key = await pickFromList({
        title: 'Send comments to…',
        items: agentTabs.map((t) => ({ key: t.id, label: t.label ?? defaultTabLabel(t) })),
      });
      target = key ? agentTabs.find((t) => t.id === key) : undefined;
      if (!target) return; // dismissed
    }
    const payload = sendCommentsPayload(prompt);
    if (target) {
      if (backend.writeWhenRaw) {
        const ok = await backend.writeWhenRaw(target.id, payload).catch(() => false);
        if (!ok) {
          setError(
            `Agent tab "${target.label ?? defaultTabLabel(target)}" is not ready for input — make sure the agent is still running.`,
          );
          return;
        }
      } else {
        backend.write(target.id, payload);
      }
    } else if (reviewAgent && onOpenSubShell) {
      onOpenSubShell(talkCommand(reviewAgent, prompt), root, 'review comments', reviewAgent);
    } else {
      setError('No running agent tab found and no review agent is configured in Git Inspect settings.');
    }
  }, [activeCommitHash, backend, base, comments, onOpenSubShell, reviewAgent, root, session.editors]);

  /**
   * How to fetch the diff for each explanation key — registered on render
   * so the explanation popover can re-fetch the diff for "Talk about this"
   * even after a reload (the store keeps only the answer text).
   */
  const diffTargetsRef = useRef(new Map<string, ReviewTarget>());

  /** Menu rows shared by commit/file context menus. */
  const reviewItems = useCallback(
    (t: ReviewTarget): ViewMenuItem[] => {
      if (!reviewAgent) return [];
      diffTargetsRef.current.set(t.key, t);
      return [
        {
          label: 'Explain this change',
          divider: true,
          disabled: !canExplain || pendingExplain.has(t.key),
          onClick: () => void explainChange(t.key, t.subject, t.getDiff),
        },
        {
          label: 'Talk about this change',
          disabled: !canTalk,
          onClick: () => void talkAbout(t),
        },
      ];
    },
    [reviewAgent, canExplain, canTalk, pendingExplain, explainChange, talkAbout],
  );

  /**
   * Hover/click badge shown on rows with a pending or stored explanation.
   * `subject`/`getDiff` re-register the diff source so the popover's
   * "Talk about this" works without a context menu having been opened.
   */
  const explainBadge = useCallback(
    (t: ReviewTarget) => {
      diffTargetsRef.current.set(t.key, t);
      if (pendingExplain.has(t.key)) {
        return <Hourglass className="h-3 w-3 animate-spin text-[var(--accent)]" />;
      }
      if (!explanations[t.key]) return null;
      return (
        <span
          className="flex cursor-help items-center text-[var(--accent)]"
          data-tip="Agent explanation available — click to view"
          onMouseEnter={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setExplainPop({ x: r.left, y: r.bottom + 4, key: t.key });
          }}
          onClick={(e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            setExplainPop({ x: r.left, y: r.bottom + 4, key: t.key });
          }}
        >
          <Sparkles className="h-3 w-3" />
        </span>
      );
    },
    [pendingExplain, explanations],
  );

  // -- lifecycle: initial load, visibility, quiet-output refresh -------------

  useEffect(() => {
    if (isVisible) void refresh(true);
  }, [isVisible, refresh]);

  // The main PTY id differs from session.id after a sub-shell promotion.
  const ptyId = ptyIdOf(session);
  useEffect(() => {
    // Repo state can change through shell commands — refresh once the PTY
    // goes quiet (same trick as the git-status plugin). Keyed on the id: the
    // session object changes with every title or status, and re-subscribing
    // then would drop the refresh that is waiting.
    let timer: number | undefined;
    const unlisten = backend.onOutput(ptyId, () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (isVisible) void refresh(true);
      }, 600);
    });
    return () => {
      window.clearTimeout(timer);
      unlisten();
    };
  }, [backend, ptyId, isVisible, refresh]);

  // Follow the worktree status: the selected file is read again, or dropped
  // when it vanished from the status (committed or restored meanwhile).
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!status || selRef.current.kind !== 'worktree') return;
    const lists = [status.staged, status.unstaged, status.untracked, status.conflicted];
    const file = selFileRef.current;
    if (!file) {
      // Edits that could not be written when the view was left come back,
      // also those of a file git has no changes for by now.
      if (restoredRef.current || tab.selectFile) return;
      restoredRef.current = true;
      const [draft] = editorDrafts.collect((d) => !!d.diff && d.host === host && inFolder(root, d.path));
      if (!draft || diffRef.current) return;
      const path = draft.path.slice(root.replace(/\/+$/, '').length + 1);
      const area = (['unstaged', 'untracked', 'conflicted'] as const).find((a) =>
        status[a].some((f) => f.path === path),
      );
      const entry = area && status[area].find((f) => f.path === path);
      void selectWorktreeFile(entry ?? { path, index: ' ', worktree: 'M' }, area ?? 'unstaged');
      return;
    }
    if (lists.some((l) => l.some((f) => f.path === file.path))) {
      const entry = file.area && status[file.area].find((f) => f.path === file.path);
      if (file.area && entry) void loadWorktreeDiff(entry, file.area, true);
      return;
    }
    if (diffApiRef.current?.isDirty()) {
      // Written, the edits put the file back into the status. If they cannot
      // be, they stay on screen.
      void diffApiRef.current.flush(false);
      return;
    }
    setSelFile(null);
    setDiff(null);
    // Per status only: the callbacks change with the session's other state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // -- derived ----------------------------------------------------------------

  // The graph is up to LOG_LIMIT rows: everything it gets stays the same
  // object until the history, the selection or a badge really changes.
  const wipParent = hasChanges ? head : null;
  const { rows, laneCount } = useMemo(() => {
    if (!wipParent) return assignLanes(commits);
    const wip: GitCommit = {
      hash: '',
      parents: [wipParent],
      author: '',
      time: 0,
      refs: [],
      subject: 'Uncommitted changes',
    };
    return assignLanes([wip, ...commits]);
  }, [commits, wipParent]);

  const commitTarget = useCallback(
    (c: GitCommit): ReviewTarget => ({
      key: explainKeyForCommit(c.hash),
      name: `commit ${c.hash.slice(0, 7)}`,
      subject: `commit ${c.hash.slice(0, 7)}: ${c.subject}`,
      getDiff: () => diffTextForCommit(sessionId, root, c),
    }),
    [sessionId, root],
  );
  const graphRowExtra = useCallback(
    (c: GitCommit) => explainBadge(commitTarget(c)),
    [explainBadge, commitTarget],
  );
  const openCommitMenu = (c: GitCommit, pos: { x: number; y: number }) =>
    setViewMenu({
      x: pos.x,
      y: pos.y,
      title: `${c.hash.slice(0, 10)} ${c.subject}`,
      items: [
        { label: 'Copy commit hash', onClick: () => void services.copyText(c.hash) },
        ...reviewItems(commitTarget(c)),
      ],
    });
  const graphActionsRef = useRef({ selectCommit, openCommitMenu });
  graphActionsRef.current = { selectCommit, openCommitMenu };
  const onGraphSelect = useCallback((c: GitCommit) => void graphActionsRef.current.selectCommit(c), []);
  const onGraphContextMenu = useCallback(
    (c: GitCommit, pos: { x: number; y: number }) => graphActionsRef.current.openCommitMenu(c, pos),
    [],
  );

  /**
   * The compare section rides the commit-selection machinery: a synthetic
   * commit whose "parent" is the merge-base and whose "hash" is HEAD — the
   * file list (`diff <parent> <hash>`) and blob diffs (`<parent>:path` vs
   * `<hash>:path`) come out as exactly the three-dot MR diff.
   */
  const compareCommit: GitCommit | null =
    compare && 'mergeBase' in compare && head
      ? {
          hash: head,
          parents: [compare.mergeBase],
          author: '',
          time: 0,
          refs: [compare.base],
          subject: `Changes vs ${compare.base} (${compare.commits} commit${
            compare.commits === 1 ? '' : 's'
          })`,
        }
      : null;

  // A base-targeted tab (axn-git <ref>) opens *for* the comparison — select
  // it once the merge-base resolves so the MR changeset is open right away.
  // Re-armed on base change (retarget) but not on data refreshes.
  const autoCompareRef = useRef<string | null>(null);
  useEffect(() => {
    if (!base) {
      autoCompareRef.current = null;
      return;
    }
    if (autoCompareRef.current === base || !compareCommit) return;
    autoCompareRef.current = base;
    void selectCommit(compareCommit);
  }, [base, compareCommit, selectCommit]);

  const unstagedPaths = status?.unstaged.map((f) => f.path) ?? [];
  const untrackedPaths = status?.untracked.map((f) => f.path) ?? [];

  // -- render helpers ----------------------------------------------------------

  function fileRow(f: StatusFile, letter: string, area: NonNullable<FileSel['area']>, action: 'stage' | 'unstage' | null) {
    const selected =
      sel.kind === 'worktree' && selFile?.path === f.path && selFile?.area === area;
    const target: ReviewTarget = {
      key: explainKeyForWorktreeFile(f.path),
      name: f.path.split('/').pop() ?? f.path,
      subject: `${f.path} (${area} changes)`,
      getDiff: () => diffTextForWorktreeFile(sessionId, root, f, area),
    };
    return (
      <div
        key={`${area}-${f.path}`}
        role="button"
        tabIndex={0}
        onClick={() => selectWorktreeFile(f, area)}
        onContextMenu={(e) => {
          e.preventDefault();
          // A deleted file can't be opened — offer restoring the recorded
          // state instead (index version, or HEAD when the index dropped it).
          const deleted = area === 'staged' ? f.index === 'D' : f.worktree === 'D';
          const items: ViewMenuItem[] = [];
          if (action === 'stage') items.push({ label: 'Stage', onClick: () => void stage([f.path]) });
          if (action === 'unstage')
            items.push({ label: 'Unstage', onClick: () => void unstage([f]) });
          if (deleted)
            items.push({
              label: 'Restore deleted file',
              onClick: () =>
                void runOp(
                  area === 'staged'
                    ? ['restore', '--source=HEAD', '--worktree', '--', f.path]
                    : ['restore', '--', f.path],
                ),
            });
          else if (onOpenFile)
            items.push({ label: 'Open file', onClick: () => onOpenFile(`${root}/${f.path}`) });
          items.push({ label: 'Copy path', onClick: () => void services.copyText(f.path) });
          items.push(...reviewItems(target));
          setViewMenu({ x: e.clientX, y: e.clientY, title: f.path, items });
        }}
        data-tip={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        className={`group flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-0.5 text-left font-mono text-[11px] transition ${
          selected
            ? 'bg-[var(--surface)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]'
        }`}
      >
        <span className={`w-3 shrink-0 font-semibold ${LETTER_COLOR[letter] ?? ''}`}>
          {letter}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        </span>
        {explainBadge(target)}
        {action && (
          <button
            type="button"
            data-tip={action === 'stage' ? 'Stage' : 'Unstage'}
            aria-label={action === 'stage' ? 'Stage' : 'Unstage'}
            className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--accent)] group-hover:flex pointer-coarse:flex"
            onClick={(e) => {
              e.stopPropagation();
              if (action === 'stage') void stage([f.path]);
              else void unstage([f]);
            }}
          >
            {action === 'stage' ? (
              <Plus className="h-3 w-3" />
            ) : (
              <Minus className="h-3 w-3" />
            )}
          </button>
        )}
      </div>
    );
  }

  function section(
    title: string,
    files: StatusFile[],
    letterOf: (f: StatusFile) => string,
    area: NonNullable<FileSel['area']>,
    action: 'stage' | 'unstage' | null,
    allLabel?: string,
    onAll?: () => void,
  ) {
    if (files.length === 0) return null;
    return (
      <div className="mb-1">
        <div className="flex items-center justify-between px-2 pb-0.5 pt-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
          <span>
            {title} ({files.length})
          </span>
          {allLabel && onAll && (
            <button
              type="button"
              onClick={onAll}
              className="normal-case text-[var(--accent)] hover:underline"
            >
              {allLabel}
            </button>
          )}
        </div>
        {files.map((f) => fileRow(f, letterOf(f), area, action))}
      </div>
    );
  }

  const repo = session.repo;
  const repoName = repo?.name ?? root.split('/').filter(Boolean).pop() ?? root;

  // -- render -------------------------------------------------------------------

  return (
    <div ref={rootRef} tabIndex={-1} className="flex h-full w-full flex-col bg-[var(--terminal-bg)]">
      {/* toolbar */}
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2">
        <GitBranch className="h-3.5 w-3.5 text-[var(--cyan)]" />
        <span className="truncate font-semibold text-xs text-[var(--text-primary)]">
          {repoName}
        </span>
        <span className="max-w-48 truncate font-mono text-[11px] text-[var(--cyan)]">
          {branch === 'HEAD' ? '(detached)' : branch}
        </span>
        {base && (
          <span
            className="flex shrink-0 items-center gap-1 font-mono text-[11px] text-[var(--accent)]"
            data-tip="Compare base — the view diffs merge-base vs HEAD"
          >
            <GitCompareArrows className="h-3 w-3" />
            {base}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
          {root}
        </span>
        {hasChanges && (
          <span className="shrink-0 font-mono text-[11px] text-[var(--yellow)]">
            {status!.staged.length + status!.unstaged.length + status!.untracked.length + status!.conflicted.length}{' '}
            changed
          </span>
        )}
        <button
          type="button"
          onClick={() => void refresh(true)}
          disabled={busy}
          data-tip="Refresh"
          aria-label="Refresh"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--accent)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <div ref={surfaceRef('notice')} className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-3 py-1 font-mono text-[11px] text-[var(--red)]">
          {error}
        </div>
      )}

      {/* main row: left panel + diff */}
      <div className="flex min-h-0 flex-1">
        {/* left panel */}
        <div className="flex w-72 shrink-0 flex-col overflow-hidden border-r border-[var(--border)]">
          {sel.kind === 'worktree' ? (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {!status && (
                  <div className="px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                    loading…
                  </div>
                )}
                {status && !hasChanges && (
                  <div className="px-3 py-2 text-[11px] italic text-[var(--text-secondary)]">
                    working tree clean
                  </div>
                )}
                {base && (
                  <div className="px-2 pb-1">
                    <button
                      type="button"
                      disabled={!compareCommit}
                      onClick={() => compareCommit && void selectCommit(compareCommit)}
                      data-tip={
                        compare && 'error' in compare
                          ? compare.error
                          : 'Files this branch would change when merged into the base ref'
                      }
                      className={`flex w-full items-center gap-1.5 rounded border px-2 py-1 text-left text-[11px] transition ${
                        compare && 'error' in compare
                          ? 'border-[var(--border)] text-[var(--red)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                      } disabled:opacity-70`}
                    >
                      <GitCompareArrows className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                      <span className="min-w-0 flex-1 truncate">
                        {compareCommit
                          ? compareCommit.subject
                          : compare && 'error' in compare
                            ? `Changes vs ${base} — ${compare.error}`
                            : `Changes vs ${base}…`}
                      </span>
                    </button>
                  </div>
                )}
                {status && (
                  <>
                    {section(
                      'Conflicted',
                      status.conflicted,
                      (f) => fileLetter(f.index),
                      'conflicted',
                      'stage',
                    )}
                    {section(
                      'Staged',
                      status.staged,
                      (f) => fileLetter(f.index),
                      'staged',
                      'unstage',
                      'unstage all',
                      () => void unstage(status.staged),
                    )}
                    {section(
                      'Unstaged',
                      status.unstaged,
                      (f) => fileLetter(f.worktree),
                      'unstaged',
                      'stage',
                      'stage all',
                      () => void stage(unstagedPaths),
                    )}
                    {section(
                      'Untracked',
                      status.untracked,
                      () => '?',
                      'untracked',
                      'stage',
                      'stage all',
                      () => void stage(untrackedPaths),
                    )}
                  </>
                )}
              </div>
              {/* commit box */}
              <div className="shrink-0 border-t border-[var(--border)] p-2">
                <textarea
                  value={commitMsg}
                  onChange={(e) => setCommitMsg(e.currentTarget.value)}
                  placeholder={amend ? 'Amend message (empty keeps the old one)' : 'Commit message'}
                  rows={3}
                  className="w-full resize-none rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <div className="mt-1 flex items-center gap-2">
                  <label className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={amend}
                      onChange={(e) => setAmend(e.currentTarget.checked)}
                      className="h-3 w-3 accent-[var(--accent)]"
                    />
                    amend
                  </label>
                  <div className="flex-1" />
                  <button
                    type="button"
                    onClick={() => void doCommit()}
                    disabled={
                      busy ||
                      (!amend && (commitMsg.trim() === '' || !status?.staged.length))
                    }
                    className="rounded bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-[var(--text-inverted)] transition hover:opacity-90 disabled:opacity-40"
                  >
                    {amend ? 'Amend' : 'Commit'}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  void flushDiff().then((ok) => {
                    if (!ok) return;
                    setSel({ kind: 'worktree' });
                    setSelFile(null);
                    setDiff(null);
                  });
                }}
                className="m-2 shrink-0 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] transition hover:bg-[var(--surface-hover)]"
              >
                ← Working copy
              </button>
              <div className="border-b border-[var(--border)] px-3 pb-2">
                <div className="font-mono text-[11px] text-[var(--accent)]">
                  {sel.commit.hash.slice(0, 10)}
                </div>
                <div className="mt-0.5 text-xs font-semibold text-[var(--text-primary)]">
                  {sel.commit.subject}
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                  {sel.commit.author}
                  {sel.commit.time > 0 &&
                    ` · ${new Date(sel.commit.time * 1000).toLocaleString()}`}
                </div>
                {sel.commit.refs.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {sel.commit.refs.map((r) => (
                      <span
                        key={r}
                        className="rounded bg-[var(--surface-hover)] px-1 py-px font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        {r}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <div className="px-2 pb-0.5 pt-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                Files ({commitFiles.length})
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto pb-1">
                {commitFiles.map((f) => {
                  const target: ReviewTarget = {
                    key: explainKeyForCommitFile(sel.commit.hash, f.path),
                    name: f.path.split('/').pop() ?? f.path,
                    subject: `${f.path} @ ${sel.commit.hash.slice(0, 7)}`,
                    getDiff: () =>
                      diffTextForCommitFile(sessionId, root, sel.commit.hash, f),
                  };
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => selectCommitFile(f)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        // Files deleted AT this commit no longer exist in its
                        // tree — restore the last version (the parent's).
                        const deleted = fileLetter(f.status) === 'D';
                        const items: ViewMenuItem[] = [
                          {
                            label: deleted ? 'Restore deleted file' : 'Restore this state',
                            onClick: () =>
                              void runOp([
                                'restore',
                                `--source=${deleted ? `${sel.commit.hash}^` : sel.commit.hash}`,
                                '--worktree',
                                '--',
                                f.path,
                              ]),
                          },
                          {
                            label: 'Copy path',
                            onClick: () => void services.copyText(f.path),
                          },
                          ...reviewItems(target),
                        ];
                        setViewMenu({ x: e.clientX, y: e.clientY, title: f.path, items });
                      }}
                      data-tip={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      className={`flex w-full items-center gap-1.5 rounded px-2 py-0.5 text-left font-mono text-[11px] transition ${
                        selFile?.path === f.path
                          ? 'bg-[var(--surface)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span
                        className={`w-3 shrink-0 font-semibold ${LETTER_COLOR[fileLetter(f.status)] ?? ''}`}
                      >
                        {fileLetter(f.status)}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      </span>
                      {explainBadge(target)}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* diff pane */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2">
            <FileDiff className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
              {diff?.title ?? 'select a file or commit'}
            </span>
            {diff?.file && (
              <>
                {diffDirty && (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--orange)]"
                    data-tip="Unsaved changes"
                  />
                )}
                <button
                  type="button"
                  onClick={() => void diffApiRef.current?.flush(true)}
                  disabled={diffSaving || !diffDirty}
                  data-tip={diffSaveTip}
                  aria-label={diffSaveTip}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--accent)] disabled:opacity-50"
                >
                  <Save className="h-3 w-3" />
                </button>
              </>
            )}
            {comments.length > 0 && (
              <button
                type="button"
                onClick={() => setCommentsOpen((v) => !v)}
                data-tip={`${openCount} open comment${openCount === 1 ? '' : 's'} — show review comments`}
                aria-label="Show review comments"
                className={`flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-[11px] transition hover:bg-[var(--surface)] ${
                  comments.some((c) => c.resolution === 'deferred')
                    ? 'text-[var(--orange)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--accent)]'
                }`}
              >
                <MessageSquare className="h-3 w-3" />
                {openCount}
              </button>
            )}
            <button
              type="button"
              onClick={() => setSideBySide((v) => !v)}
              data-tip={sideBySide ? 'Inline diff' : 'Side-by-side diff'}
              aria-label={sideBySide ? 'Inline diff' : 'Side-by-side diff'}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--accent)]"
            >
              {sideBySide ? (
                <Rows2 className="h-3 w-3" />
              ) : (
                <Columns2 className="h-3 w-3" />
              )}
            </button>
          </div>
          {composer && selFile && (
            <div ref={surfaceRef('notice')} className="shrink-0 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1.5">
              <div className="mb-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
                comment on {selFile.path}:{composer.startLine}
                {composer.endLine !== composer.startLine ? `-${composer.endLine}` : ''} (
                {composer.side} side)
              </div>
              <div className="mb-1 max-h-20 overflow-y-auto whitespace-pre-wrap rounded bg-[var(--bg)] px-1.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
                {composer.text.length > 400 ? `${composer.text.slice(0, 400)}…` : composer.text}
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  autoFocus
                  value={composerBody}
                  onChange={(e) => setComposerBody(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') addComment();
                    if (e.key === 'Escape') {
                      setComposer(null);
                      setComposerBody('');
                    }
                  }}
                  placeholder="Comment for the agent…"
                  className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={addComment}
                  disabled={!composerBody.trim()}
                  className="shrink-0 rounded bg-[var(--accent)]/15 px-2 py-0.5 text-[11px] text-[var(--accent)] transition hover:bg-[var(--accent)]/25 disabled:opacity-40"
                >
                  Add
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setComposer(null);
                    setComposerBody('');
                  }}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface)]"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {commentsOpen && comments.length > 0 && (
            <div ref={surfaceRef('notice')} className="max-h-48 shrink-0 overflow-y-auto border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1">
              <div className="mb-0.5 flex items-center gap-1.5">
                <span className="flex-1 text-[11px] font-semibold text-[var(--text-secondary)]">
                  Review comments ({comments.length})
                </span>
                <button
                  type="button"
                  onClick={() => void sendComments()}
                  disabled={openCount === 0 || !hasAgentTarget}
                  data-tip={
                    hasAgentTarget
                      ? "Send open + deferred comments into the agent's input"
                      : 'Open an agent tab or configure a review agent in Git Inspect settings'
                  }
                  className="flex shrink-0 items-center gap-1 rounded bg-[var(--accent)]/15 px-1.5 py-0.5 text-[11px] text-[var(--accent)] transition hover:bg-[var(--accent)]/25 disabled:opacity-40"
                >
                  <Send className="h-3 w-3" />
                  Send {openCount} to agent
                </button>
              </div>
              {comments.map((c) => (
                <div
                  key={c.id}
                  className="mb-0.5 flex items-start gap-1.5 rounded px-1 py-0.5 text-[11px] hover:bg-[var(--surface)]"
                >
                  <button
                    type="button"
                    onClick={() => revealComment(c)}
                    data-tip={c.path}
                    className="max-w-40 shrink-0 truncate font-mono text-[var(--accent)] hover:underline"
                  >
                    {c.path.split('/').pop()}:{c.range[0]}
                    {c.range[1] !== c.range[0] ? `-${c.range[1]}` : ''}
                  </button>
                  <div className="min-w-0 flex-1">
                    <span
                      className={`break-words ${
                        c.resolution === 'done'
                          ? 'text-[var(--text-secondary)] line-through'
                          : 'text-[var(--text-primary)]'
                      }`}
                    >
                      {c.body}
                    </span>
                    {c.status !== 'active' && (
                      <span className="ml-1 text-[var(--orange)]">{c.status}</span>
                    )}
                    {c.resolution === 'deferred' && (
                      <span className="ml-1 rounded bg-[var(--orange)]/20 px-1 text-[var(--orange)]">
                        deferred
                      </span>
                    )}
                  </div>
                  {c.resolution === 'open' && (
                    <button
                      type="button"
                      data-tip="Defer — should be done, just not now (keeps re-entering sends)"
                      onClick={() => setResolution(c.id, 'deferred')}
                      className="shrink-0 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--orange)]"
                    >
                      <Pause className="h-3 w-3" />
                    </button>
                  )}
                  {c.resolution !== 'done' ? (
                    <button
                      type="button"
                      data-tip="Done"
                      onClick={() => setResolution(c.id, 'done')}
                      className="shrink-0 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--green)]"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-tip="Reopen"
                      onClick={() => setResolution(c.id, 'open')}
                      className="shrink-0 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--accent)]"
                    >
                      <Undo2 className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    data-tip="Delete comment"
                    onClick={() => removeComment(c.id)}
                    className="shrink-0 rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--red)]"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="min-h-0 flex-1">
            {diff?.binary || diff?.note ? (
              <div className="flex h-full w-full items-center justify-center text-[13px] text-[var(--text-secondary)]">
                {diff.binary ? 'Binary file — no diff to display' : diff.note}
              </div>
            ) : diff ? (
              <MonacoDiff
                diff={diff}
                sideBySide={sideBySide}
                onSave={saveDiff}
                apiRef={diffApiRef}
                onDirtyChange={setDiffDirty}
                onDiscuss={canTalk && selFile ? discussSelection : undefined}
                onComment={
                  onUpdateTab && selFile ? (s) => setComposer(s) : undefined
                }
                comments={fileComments}
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-[13px] text-[var(--text-secondary)]">
                Select a changed file or a commit to inspect the diff
              </div>
            )}
          </div>
        </div>
      </div>

      {/* history strip */}
      <div
        onMouseDown={(e) => {
          e.preventDefault();
          const startY = e.clientY;
          const startH = historyH;
          const onMove = (ev: MouseEvent) => {
            setHistoryH(
              Math.min(MAX_HISTORY_H, Math.max(MIN_HISTORY_H, startH + (startY - ev.clientY))),
            );
          };
          const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
          };
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        }}
        className="h-1 shrink-0 cursor-row-resize select-none hover:bg-[var(--accent)]"
        data-tip="Drag to resize history"
      />
      <div className="flex h-6 shrink-0 items-center border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2">
        <button
          type="button"
          onClick={() => setHistoryOpen((v) => !v)}
          className="text-[11px] font-semibold text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          {historyOpen ? '▾' : '▸'} History
          {commits.length > 0 && ` (${commits.length})`}
        </button>
      </div>
      {historyOpen && (
        <div ref={surfaceRef('page')} className="shrink-0 overflow-auto" style={{ height: historyH }}>
          {rows.length === 0 ? (
            <div className="px-3 py-2 text-[11px] italic text-[var(--text-secondary)]">
              no commits yet
            </div>
          ) : (
            <GitGraph
              rows={rows}
              laneCount={laneCount}
              selectedHash={
                sel.kind === 'commit' ? sel.commit.hash : wipParent ? '' : null
              }
              onSelect={onGraphSelect}
              onContextMenu={onGraphContextMenu}
              rowExtra={graphRowExtra}
              minute={Math.floor(Date.now() / 60_000)}
            />
          )}
        </div>
      )}

      {/* shared context menu (file rows, commit rows, diff pane) */}
      {viewMenu && (
        <ContextMenu x={viewMenu.x} y={viewMenu.y} onClose={() => setViewMenu(null)}>
          {viewMenu.title && (
            <div className="truncate px-2 pb-1 pt-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
              {viewMenu.title}
            </div>
          )}
          {viewMenu.items.map((it, i) => (
            <div key={i}>
              {it.divider && <div className={menuDividerClass} />}
              <button
                type="button"
                disabled={it.disabled}
                className={menuItemClass + (it.disabled ? ' opacity-40' : '')}
                onClick={() => {
                  setViewMenu(null);
                  it.onClick?.();
                }}
              >
                {it.label}
              </button>
            </div>
          ))}
        </ContextMenu>
      )}

      {/* stored agent explanation popover */}
      {explainPop && explanations[explainPop.key] && (
        <ContextMenu
          x={explainPop.x}
          y={explainPop.y}
          onClose={() => setExplainPop(null)}
          widthClass="w-80"
        >
          <div className="max-h-64 overflow-y-auto whitespace-pre-wrap px-3 pb-2 pt-2.5 text-xs leading-snug text-[var(--text-primary)]">
            {explanations[explainPop.key].text}
          </div>
          <div className="flex items-center gap-2 border-t border-[var(--border)] px-3 py-1.5">
            <span className="flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
              {explanations[explainPop.key].agent} ·{' '}
              {new Date(explanations[explainPop.key].at).toLocaleString()}
            </span>
            <button
              type="button"
              className={menuItemClass + ' w-auto shrink-0 px-1.5 py-0.5 text-[var(--accent)]'}
              onClick={() => {
                const t = diffTargetsRef.current.get(explainPop.key);
                setExplainPop(null);
                if (t) void talkAbout(t);
              }}
            >
              Talk about this
            </button>
            <button
              type="button"
              className={menuItemClass + ' w-auto shrink-0 px-1.5 py-0.5'}
              onClick={() => {
                if (storage)
                  void removeExplanation(storage, explanationsRef.current, explainPop.key).then(
                    setExplanations,
                  );
                setExplainPop(null);
              }}
            >
              Forget
            </button>
          </div>
        </ContextMenu>
      )}
    </div>
  );
}
