// @vitest-environment happy-dom
import { editors } from './EditorView.testkit';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { EditorView } from './EditorView';
import { SaveConflictHost } from './saveConflict';
import { useEditorClose } from './useEditorClose';

it('keeps a real editor open for edits made during Save-and-close, then saves and closes', async () => {
  let finish!: () => void;
  let disk = '';
  const fileService = {
    readFile: async () => disk,
    writeFile: (_path: string, _cwd: string | undefined, contents: string) => new Promise<void>((resolve) => {
      finish = () => { disk = contents; resolve(); };
    }),
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    const [dirty, setDirty] = useState(false);
    const guard = useEditorClose();
    return <>
      {open && <EditorView path="/note.txt" fileService={fileService} onDirtyChange={setDirty}
        ref={(handle) => guard.registerEditor('editor', handle)} />}
      <button onClick={() => guard.requestClose({ id: 'editor', path: '/note.txt', dirty }, () => setOpen(false))}>Close tab</button>
      {guard.dialog}
    </>;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  const click = async (label: string) => {
    await act(async () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)!.click());
  };
  try {
    await act(async () => root.render(<I18nProvider i18n={i18n}><Harness /></I18nProvider>));
    const editor = editors[editors.length - 1];
    await act(async () => editor.setValue('A'));
    await click('Close tab');
    await click('Save');
    await act(async () => editor.setValue('B'));
    await act(async () => finish());
    expect(disk).toBe('A');
    expect(editor.dispose).not.toHaveBeenCalled();
    expect(container.querySelector('[role=alertdialog]')).not.toBeNull();
    await click('Save');
    await act(async () => finish());
    expect(disk).toBe('B');
    expect(editor.dispose).toHaveBeenCalledOnce();
    expect(container.querySelector('[role=alertdialog]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    editors.length = 0;
  }
});

it('stays open to show the version on disk when that was chosen over the unsaved text', async () => {
  let disk = 'v1';
  const fileService = { readFile: async () => disk, writeFile: vi.fn(async () => {}) };
  const close = vi.fn();
  let guard!: ReturnType<typeof useEditorClose>;
  function Harness() {
    guard = useEditorClose();
    return <>
      <EditorView path="/note.txt" fileService={fileService} ref={(handle) => guard.registerEditor('editor', handle)} />
      {guard.dialog}
      <SaveConflictHost />
    </>;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  const click = (label: string) =>
    act(async () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === label)!.click());
  try {
    await act(async () => root.render(<I18nProvider i18n={i18n}><Harness /></I18nProvider>));
    await act(async () => editors[editors.length - 1].setValue('mine'));
    disk = 'v2';
    await act(async () => guard.requestClose({ id: 'editor', path: '/note.txt' }, close));
    await click('Save');
    await click('Load from disk');
    expect(container.querySelector('[role=alertdialog]')).toBeNull();
    expect(editors[editors.length - 1].getValue()).toBe('v2');
    expect(close).not.toHaveBeenCalled();
    expect(fileService.writeFile).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    editors.length = 0;
  }
});
