// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { answer, cleanupEditor, container, edit, editors, renderEditor, saveEditor } from './EditorView.testkit';
import { editorDrafts } from './editorDrafts';
afterEach(async () => {
  await cleanupEditor();
  for (const draft of editorDrafts.collect(() => true)) editorDrafts.drop(draft);
});

const setAutoSave = (v?: string) => { (globalThis as { __autoSave?: string }).__autoSave = v; };
/** A file that others can change as well. */
function mkDisk(text: string) {
  const disk = { text };
  const fileService = {
    readFile: vi.fn(async () => disk.text),
    writeFile: vi.fn(async (_p: string, _c: string | undefined, t: string) => { disk.text = t; }),
  };
  return { disk, fileService };
}
const shown = () => editors[editors.length - 1].getValue();
const dialog = () => container.querySelector('[role=alertdialog]');

it('keeps edits made during a write dirty and saves them on the next save', async () => {
  let finish!: () => void;
  let disk = 'disk';
  const fileService = {
    readFile: vi.fn(async () => disk),
    writeFile: vi.fn((_p: string, _c: string | undefined, text: string) =>
      new Promise<void>((r) => { finish = () => { disk = text; r(); }; })),
  };
  const onDirtyChange = vi.fn();
  await renderEditor({ path: '/note.txt', fileService, onDirtyChange });
  await edit('A');
  await saveEditor();
  await edit('B');
  await act(async () => finish());
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(fileService.writeFile).toHaveBeenLastCalledWith('/note.txt', undefined, 'A');
  await saveEditor();
  await act(async () => finish());
  expect(fileService.writeFile).toHaveBeenLastCalledWith('/note.txt', undefined, 'B');
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

it('serializes keyboard saves while a write is in flight', async () => {
  let finish!: () => void;
  const fileService = { readFile: vi.fn(async () => ''), writeFile: vi.fn(() => new Promise<void>((r) => { finish = r; })) };
  await renderEditor({ path: '/note.txt', fileService });
  await edit('A');
  await saveEditor();
  await edit('B');
  await saveEditor();
  expect(fileService.writeFile).toHaveBeenCalledTimes(1);
  await act(async () => finish());
});

it('preserves dirty state and exposes failed writes', async () => {
  const onDirtyChange = vi.fn();
  await renderEditor({ path: '/note.txt', onDirtyChange, fileService: {
    readFile: async () => '', writeFile: async () => { throw new Error('disk full'); },
  } });
  await edit('A');
  await saveEditor();
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(container.textContent).toContain('disk full');
});

it('does not clear a different file while the previous file finishes saving', async () => {
  let finish!: () => void;
  const onDirtyChange = vi.fn();
  const fileService = { readFile: async () => '', writeFile: () => new Promise<void>((r) => { finish = r; }) };
  await renderEditor({ path: '/a.txt', onDirtyChange, fileService });
  await edit('A');
  await saveEditor();
  await renderEditor({ path: '/b.txt', onDirtyChange, fileService });
  await edit('B');
  await act(async () => finish());
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
});

it('asks before it overwrites a file something else changed, and keeps both versions until then', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService });
  await edit('mine');
  disk.text = 'work of the agent';
  await saveEditor();
  expect(dialog()?.textContent).toContain('/note.txt');
  await answer('Cancel');
  expect([disk.text, shown()]).toEqual(['work of the agent', 'mine']);
  expect(container.querySelector('[data-tip="Unsaved"]')).not.toBeNull();

  await saveEditor();
  await answer('Overwrite');
  expect(disk.text).toBe('mine');
  expect(container.querySelector('[data-tip="Unsaved"]')).toBeNull();
  await edit('mine, more');
  await saveEditor();
  expect(dialog()).toBeNull();
  expect(disk.text).toBe('mine, more');
});

it('loads the version on disk when asked to', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService });
  await edit('mine');
  disk.text = 'work of the agent';
  await saveEditor();
  await answer('Load from disk');
  expect(shown()).toBe('work of the agent');
  expect(fileService.writeFile).not.toHaveBeenCalled();
  await edit('work of the agent and me');
  await saveEditor();
  expect(disk.text).toBe('work of the agent and me');
});

it('asks again when the file changes once more behind the question', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService });
  await edit('mine');
  disk.text = 'v2';
  await saveEditor();
  disk.text = 'v3';
  await answer('Overwrite');
  expect(disk.text).toBe('v3');
  expect(dialog()).not.toBeNull();
  await answer('Overwrite');
  expect(disk.text).toBe('mine');
});

it('asks before it saves a file that is gone', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService });
  await edit('mine');
  fileService.readFile.mockRejectedValue(new Error('no such file'));
  await saveEditor();
  expect(dialog()?.textContent).toContain('no such file');
  expect(disk.text).toBe('v1');
  await answer('Save anyway');
  expect(disk.text).toBe('mine');
});

it('follows the file when the window or the tab is looked at again, but keeps unsaved text', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService, isVisible: true });
  disk.text = 'v2';
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(shown()).toBe('v2');
  expect(container.querySelector('[data-tip="Unsaved"]')).toBeNull();

  await renderEditor({ path: '/note.txt', fileService, isVisible: false });
  disk.text = 'v3';
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(shown()).toBe('v2'); // hidden: not read
  await renderEditor({ path: '/note.txt', fileService, isVisible: true });
  expect(shown()).toBe('v3');

  await edit('v3 and mine');
  disk.text = 'v4';
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(shown()).toBe('v3 and mine');
  expect(container.textContent).toContain('Changed on disk');
  expect(dialog()).toBeNull();
});

it('does not take a reading from before its own save for news', async () => {
  const { disk, fileService } = mkDisk('v1');
  await renderEditor({ path: '/note.txt', fileService, isVisible: true });
  await edit('mine');
  let late!: (text: string) => void;
  fileService.readFile.mockImplementationOnce(() => new Promise((r) => { late = r; }));
  await act(async () => window.dispatchEvent(new Event('focus')));
  await saveEditor();
  await act(async () => late('v1'));
  expect([disk.text, shown()]).toEqual(['mine', 'mine']);
});

it('never lets autosave replace a file that changed', async () => {
  setAutoSave('onFocusChange');
  try {
    const { disk, fileService } = mkDisk('v1');
    await renderEditor({ path: '/note.txt', fileService });
    await edit('mine');
    disk.text = 'work of the agent';
    await act(async () => {
      container.firstElementChild!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain('Changed on disk');
    await cleanupEditor(); // hidden: saves too
    expect(disk.text).toBe('work of the agent');

    await renderEditor({ path: '/note.txt', fileService });
    expect(shown()).toBe('mine');
    expect(container.textContent).toContain('Changed on disk');
    await saveEditor();
    expect(dialog()).not.toBeNull();
    await answer('Cancel');
  } finally {
    setAutoSave(undefined);
  }
});

it.each(['a\r\nb\r\n', 'a\r\nb\n', '\uFEFFa\nb\n'])('saves %j twice without a question and keeps its byte order mark', async (text) => {
  const { disk, fileService } = mkDisk(text);
  await renderEditor({ path: '/note.txt', fileService });
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  for (const typed of ['one', 'two']) {
    await edit(typed);
    await saveEditor();
    expect(disk.text).toBe(bom + typed);
  }
  expect(dialog()).toBeNull();
});
