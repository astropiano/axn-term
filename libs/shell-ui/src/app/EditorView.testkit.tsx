import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { vi } from 'vitest';

const { editors, createEditor } = vi.hoisted(() => {
  const editors: Array<{
    getValue: () => string;
    setValue: (text: string) => void;
    /** Replace the text, as the user would. */
    type: (text: string) => void;
    dispose: ReturnType<typeof vi.fn>;
    command?: () => void;
    commands: Array<{ key: number; cb: () => void }>;
  }> = [];
  const createEditor = vi.fn(() => {
    // Like Monaco: a byte order mark is kept apart from the text.
    let bom = '';
    let value = '';
    let changed = () => {};
    const setText = (text: string) => { value = text; changed(); };
    const editor = {
      getValue: (options?: { preserveBOM: boolean }) => (options?.preserveBOM ? bom : '') + value,
      setValue: (text: string) => {
        bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
        setText(text.slice(bom.length));
      },
      type: setText,
      getModel: () => ({ getFullModelRange: () => null, pushEOL: () => {} }),
      executeEdits: (_source: string, [edit]: Array<{ text: string }>) => setText(edit.text),
      pushUndoStop: () => {},
      saveViewState: () => null,
      onDidChangeModelContent: (cb: () => void) => { changed = cb; return { dispose: vi.fn() }; },
      addCommand: (key: number, cb: () => void) => {
        editor.command = cb;
        editor.commands.push({ key, cb });
      },
      command: undefined as (() => void) | undefined,
      commands: [] as Array<{ key: number; cb: () => void }>,
      layout: vi.fn(),
      updateOptions: vi.fn(),
      dispose: vi.fn(),
    };
    editors.push(editor);
    return editor;
  });
  return { editors, createEditor };
});
export { editors, createEditor };
vi.mock('./monacoSetup', () => ({
  monaco: {
    editor: { create: createEditor },
    KeyMod: { CtrlCmd: 1, WinCtrl: 4, Shift: 8 },
    KeyCode: { KeyS: 16, KeyF: 32 },
  },
  applyAxnMonacoTheme: vi.fn(), languageForPath: () => 'text', AXN_MONACO_THEME: 'test',
}));
vi.mock('../SettingsProvider', () => ({ useSettings: () => ({ activeTheme: {}, settings: { editorAutoSave: (globalThis as { __autoSave?: string }).__autoSave } }) }));
import { I18nProvider } from '@lingui/react';
import { i18n } from '../i18n';
import { EditorView } from './EditorView';
import { SaveConflictHost } from './saveConflict';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
export const container = document.createElement('div');
export async function renderEditor(props: ComponentProps<typeof EditorView>) {
  root ??= createRoot(container);
  await act(async () => { root!.render(<I18nProvider i18n={i18n}><EditorView {...props} /><SaveConflictHost /></I18nProvider>); });
}
export async function cleanupEditor() {
  await act(async () => root?.unmount());
  root = undefined;
  editors.length = 0;
  createEditor.mockClear();
}
export async function edit(text: string) {
  await act(async () => editors[editors.length - 1].type(text));
}
/** Press a button of the "changed on disk" dialog. */
export async function answer(label: string) {
  const buttons = Array.from(container.querySelectorAll('[role=alertdialog] button'));
  await act(async () => (buttons.find((b) => b.textContent === label) as HTMLButtonElement).click());
}
export async function saveEditor() {
  const editor = editors[editors.length - 1];
  // The editor binds several chords — save is the one carrying KeyS.
  const cmd = editor.commands.find((c) => (c.key & 16) === 16);
  await act(async () => (cmd ?? { cb: editor.command }).cb?.());
}
