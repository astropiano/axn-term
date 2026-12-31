import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { Save, Search } from 'lucide-react';
import { useSettings } from '../SettingsProvider';
import { monaco, applyAxnMonacoTheme, languageForPath, AXN_MONACO_THEME } from './monacoSetup';
import { bindEditorClipboard } from './monacoClipboard';
import { resolvePath, type FileService } from './fileService';
import { editorDrafts, type MountedEditor } from './editorDrafts';
import { fileText, replaceText } from './monacoText';
import { conflictMessage, saveFile } from './saveFile';
import { registerViewFocus } from './viewFocus';
import { shellServices } from '../services';
import { isMac } from '../platform';

/** Quiet time after the last keystroke before `afterDelay` autosave writes. */
const AUTOSAVE_DELAY_MS = 1000;

const saveTip = isMac ? 'Save (⌘S / Ctrl+S)' : 'Save (Ctrl+S)';
const findTip = isMac ? 'Find (⌘F / Ctrl+F)' : 'Find (Ctrl+F)';

export interface EditorHandle {
  isDirty(): boolean;
  save(): Promise<boolean>;
  focus(): void;
  /** Focus the editor and open Monaco's find widget. */
  find(): void;
  /** Forget the unsaved text, so unmounting does not keep it as a draft. */
  discard(): void;
}

interface EditorViewProps {
  ref?: Ref<EditorHandle>;
  path: string;
  cwd?: string;
  /** Paired host `fileService` reads from; absent for this machine. */
  host?: string;
  isVisible?: boolean;
  fileService: FileService;
  onDirtyChange?: (dirty: boolean) => void;
  /** Register the editor as the tab's focus target for session/tab switching. */
  focusId?: string;
  /**
   * Shift+find (`⇧⌘F`/`Ctrl+Shift+F`) — a container-wide search owned by the
   * parent (the IDE view's folder tree); absent when there is none.
   */
  onGlobalSearch?: () => void;
}

export function EditorView({ ref, path, cwd, host = '', isVisible, fileService, onDirtyChange, focusId, onGlobalSearch }: EditorViewProps) {
  // Resolve relative paths once per file, against the directory at open time.
  // A session's live cwd is not part of an already-open buffer's identity.
  const fileRef = useRef({ path, host, resolvedPath: resolvePath(cwd, path) });
  if (fileRef.current.path !== path) {
    fileRef.current = { path, host, resolvedPath: resolvePath(cwd, path) };
  }
  const { resolvedPath, host: fileHost } = fileRef.current;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Saving is only allowed once the file was read: after a failed read the
  // buffer is empty, and writing it would truncate the file.
  const [loaded, setLoaded] = useState(false);
  const loadedRef = useRef(false);
  const dirtyRef = useRef(false);
  const discardedRef = useRef(false);
  const savingRef = useRef(false);
  const checkingRef = useRef(false);
  /** The mounted file with the disk text its buffer is based on. */
  const openRef = useRef<MountedEditor['file'] | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onGlobalSearchRef = useRef(onGlobalSearch);
  onGlobalSearchRef.current = onGlobalSearch;
  // Callers build the FileService inline, so it changes identity on every
  // render; keep it in a ref so the mount effect below doesn't tear down
  // and recreate the editor on every parent re-render.
  const fileServiceRef = useRef(fileService);
  fileServiceRef.current = fileService;
  const { activeTheme, settings } = useSettings();
  const autoSave = settings?.editorAutoSave ?? 'off';
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;

  const markDirty = useCallback((value: boolean) => {
    dirtyRef.current = value;
    setDirty(value);
    onDirtyChangeRef.current?.(value);
  }, []);

  const showDisk = useCallback(
    (editor: monaco.editor.IStandaloneCodeEditor, file: MountedEditor['file'], text: string) => {
      replaceText(editor, text);
      file.base = text;
      markDirty(false);
      editorDrafts.drop(file);
    },
    [markDirty],
  );

  /** An automatic save never asks: the text stays unsaved when the file changed. */
  const save = useCallback(async (automatic = false) => {
    const editor = editorRef.current;
    const file = openRef.current;
    if (!editor || !file || savingRef.current || !loadedRef.current) return false;
    const contents = fileText(editor);
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await saveFile(fileServiceRef.current, file, contents, !automatic);
      if (editorRef.current !== editor) {
        // Unmounted meanwhile: its text is a draft now.
        if (result.outcome === 'saved') editorDrafts.saved(file, contents);
        else if (result.outcome === 'reload') editorDrafts.drop(file);
        return false;
      }
      if (result.outcome === 'conflict') {
        setError(conflictMessage(result));
        return false;
      }
      setError(null);
      if (result.outcome === 'reload') {
        showDisk(editor, file, result.text);
        return false;
      }
      file.base = contents;
      const changed = fileText(editor) !== contents;
      markDirty(changed);
      if (!changed) editorDrafts.drop(file);
      return !changed;
    } catch (e) {
      if (editorRef.current === editor) setError(String(e));
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [markDirty, showDisk]);
  const saveRef = useRef(save);
  saveRef.current = save;

  /**
   * The file may have changed while the user was elsewhere (an agent, a
   * `git checkout`). A clean buffer follows it; unsaved text stays.
   */
  const recheck = useCallback(async () => {
    const editor = editorRef.current;
    const file = openRef.current;
    if (!editor || !file || !loadedRef.current || savingRef.current || checkingRef.current) return;
    const { base } = file;
    checkingRef.current = true;
    let disk: string;
    try {
      disk = await fileServiceRef.current.readFile(file.path);
    } catch {
      return;
    } finally {
      checkingRef.current = false;
    }
    // Saved or closed while the read was under way: it is outdated.
    if (disk === base || editorRef.current !== editor || savingRef.current || file.base !== base) return;
    if (dirtyRef.current) {
      setError(conflictMessage({}));
    } else {
      showDisk(editor, file, disk);
      setError(null);
    }
  }, [showDisk]);
  // Parent dirty-state updates replace callback refs. Keep the registered
  // handle stable so an in-flight Save-and-close still targets this editor.
  const handleRef = useRef<EditorHandle>({
    // Before the file is read, unsaved text is still in the draft.
    isDirty: () =>
      dirtyRef.current || (!loadedRef.current && !!openRef.current && editorDrafts.has(openRef.current)),
    save: () => saveRef.current(),
    focus: () => editorRef.current?.focus(),
    discard: () => {
      discardedRef.current = true;
    },
    find: () => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      editor.getAction('actions.find')?.run();
    },
  });
  useImperativeHandle(ref, () => handleRef.current, []);

  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;
    loadedRef.current = false;
    discardedRef.current = false;
    setLoaded(false);

    applyAxnMonacoTheme(activeTheme);
    const editor = monaco.editor.create(containerRef.current, {
      value: '',
      language: languageForPath(path),
      theme: AXN_MONACO_THEME,
      automaticLayout: false,
      fontSize: 13,
      fontFamily:
        '"Monaspace Neon Var", "Monaspace Neon", "Fira Code", "Cascadia Code", monospace',
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      padding: { top: 8 },
      readOnly: true,
    });
    editorRef.current = editor;

    // automaticLayout is off (it polls) — relayout on real container size
    // changes instead: orientation flips, sidebar toggles, keyboard open.
    const container = containerRef.current;
    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => editor.layout())
        : null;
    if (container) resizeObserver?.observe(container);

    let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
    const changeSub = editor.onDidChangeModelContent(() => {
      if (!dirtyRef.current) markDirty(true);
      if (autoSaveRef.current === 'afterDelay' && loadedRef.current) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = setTimeout(() => {
          if (dirtyRef.current) void saveRef.current(true);
        }, AUTOSAVE_DELAY_MS);
      }
    });

    // CtrlCmd is Cmd on macOS / Ctrl elsewhere; WinCtrl is Ctrl on
    // macOS+Linux / Win on Windows — together both ⌘S and Ctrl+S save.
    const saveKey = () => void saveRef.current();
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveKey);
    editor.addCommand(monaco.KeyMod.WinCtrl | monaco.KeyCode.KeyS, saveKey);
    // ⇧⌘F / Ctrl+Shift+F while typing bubbles out as the container-wide
    // search (IDE folder tree) — standalone Monaco has no binding for it.
    editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF,
      () => onGlobalSearchRef.current?.(),
    );

    const services = shellServices();
    if (services) bindEditorClipboard(editor, services);

    const unsaved = () => loadedRef.current && dirtyRef.current && !discardedRef.current;
    const file: MountedEditor['file'] = { host: fileHost, path: resolvedPath, base: '' };
    openRef.current = file;
    const mounted: MountedEditor = {
      file,
      opened: '',
      park: () => {
        if (unsaved()) editorDrafts.set({ ...file, text: fileText(editor) });
      },
      discard: () => {
        discardedRef.current = true;
      },
    };
    const unregisterDraft = editorDrafts.mount(mounted);
    const show = (text: string, base: string) => {
      file.base = base;
      mounted.opened = text;
      editor.setValue(text);
      markDirty(text !== base);
      editor.updateOptions({ readOnly: false });
      loadedRef.current = true;
      setLoaded(true);
    };

    fileServiceRef.current.readFile(resolvedPath).then(
      (contents) => {
        if (disposed) return;
        // Unsaved text from an earlier mount of this file wins over disk.
        const draft = editorDrafts.get(file);
        if (draft && draft.text !== contents) {
          show(draft.text, draft.base);
          setError(draft.base === contents ? null : conflictMessage({}));
        } else {
          editorDrafts.drop(file);
          show(contents, contents);
          setError(null);
        }
      },
      (e) => {
        if (disposed) return;
        // Without the file there is still the text typed into it.
        const draft = editorDrafts.get(file);
        if (draft) show(draft.text, draft.base);
        setError(draft ? String(e) : `${String(e)} (not loaded, saving disabled)`);
      },
    );

    return () => {
      disposed = true;
      unregisterDraft();
      clearTimeout(autoSaveTimer);
      if (unsaved()) {
        const contents = fileText(editor);
        editorDrafts.set({ ...file, text: contents });
        // Autosave also covers the editor being hidden or closed; the draft
        // stays when the write fails or the file changed on disk.
        if (autoSaveRef.current !== 'off') {
          void saveFile(fileServiceRef.current, file, contents, false)
            .then((result) => {
              if (result.outcome === 'saved') editorDrafts.saved(file, contents);
            })
            .catch(() => {});
        }
      } else if (discardedRef.current) {
        editorDrafts.drop(file);
      }
      resizeObserver?.disconnect();
      changeSub.dispose();
      editor.dispose();
      editorRef.current = null;
      openRef.current = null;
    };
  }, [resolvedPath, fileHost, markDirty]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    applyAxnMonacoTheme(activeTheme);
  }, [activeTheme]);

  useEffect(() => {
    if (isVisible && editorRef.current) {
      editorRef.current.layout();
      void recheck();
    }
  }, [isVisible, recheck]);

  useEffect(() => {
    if (!isVisible) return;
    const onFocus = () => void recheck();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isVisible, recheck]);

  // The tab's focus target for app navigation — session/tab switching
  // shortcuts land here instead of leaving focus in the panel.
  useEffect(() => {
    if (!focusId) return;
    return registerViewFocus(focusId, () => editorRef.current?.focus());
  }, [focusId]);

  return (
    <div
      className="flex h-full w-full flex-col bg-[var(--terminal-bg)]"
      // Monaco's own bindings only fire while its textarea is focused; this
      // catches ⌘S/Ctrl+S and ⌘F/Ctrl+F pressed with focus anywhere else in
      // the view (⇧⌘F delegates to the container-wide search, if any).
      onFocus={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) void recheck();
      }}
      onBlur={(event) => {
        if (autoSaveRef.current !== 'onFocusChange') return;
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        if (dirtyRef.current) void saveRef.current(true);
      }}
      onKeyDown={(event) => {
        if (!event.metaKey && !event.ctrlKey) return;
        const key = event.key.toLowerCase();
        if (key === 's' && !event.shiftKey) {
          event.preventDefault();
          void saveRef.current();
        } else if (key === 'f' && !event.shiftKey) {
          event.preventDefault();
          handleRef.current.find();
        } else if (key === 'f' && event.shiftKey && onGlobalSearchRef.current) {
          event.preventDefault();
          onGlobalSearchRef.current();
        }
      }}
    >
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[var(--bg-secondary)] px-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)]">
          {path}
        </span>
        {dirty && <span className="h-2 w-2 rounded-full bg-[var(--orange)]" data-tip="Unsaved" />}
        {error && (
          <span className="truncate text-[11px] text-[var(--red)]" data-tip={error}>
            {error}
          </span>
        )}
        <button
          type="button"
          // Monaco's find contribution is always bundled — this is just the
          // discoverable/touch trigger for it (mobile has no ⌘F).
          onClick={() => {
            const editor = editorRef.current;
            if (editor) {
              editor.focus();
              editor.getAction('actions.find')?.run();
            }
          }}
          disabled={!loaded}
          data-tip={findTip}
          aria-label={findTip}
          className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--accent)] disabled:opacity-50"
        >
          <Search className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving || !loaded}
          data-tip={saveTip}
          aria-label={saveTip}
          className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--accent)] disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
        </button>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1" />
    </div>
  );
}
