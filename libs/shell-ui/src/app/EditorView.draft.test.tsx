// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { cleanupEditor, container, edit, editors, renderEditor, saveEditor } from './EditorView.testkit';
import { editorDrafts } from './editorDrafts';
import type { EditorHandle } from './EditorView';

const note = { host: '', path: '/note.txt' };
const mkService = (disk = { text: 'on disk' }) => ({
  readFile: vi.fn(async () => disk.text),
  writeFile: vi.fn(async (_p: string, _c: string | undefined, text: string) => { disk.text = text; }),
});

afterEach(async () => {
  await cleanupEditor();
  editorDrafts.drop(note);
});

it('restores unsaved text, still marked unsaved, when the editor is mounted again', async () => {
  const fileService = mkService();
  const dirty = vi.fn();
  await renderEditor({ path: '/note.txt', fileService, onDirtyChange: dirty });
  await edit('typed, not saved');
  await cleanupEditor(); // the view switch unmounts it

  await renderEditor({ path: '/note.txt', fileService, onDirtyChange: dirty });
  expect(editors[editors.length - 1].getValue()).toBe('typed, not saved');
  expect(dirty).toHaveBeenLastCalledWith(true);
  expect(container.querySelector('[data-tip="Unsaved"]')).not.toBeNull();
  expect(fileService.writeFile).not.toHaveBeenCalled();
});

it('forgets the draft once saved', async () => {
  const fileService = mkService();
  await renderEditor({ path: '/note.txt', fileService });
  await edit('saved text');
  await saveEditor();
  await cleanupEditor();
  expect(editorDrafts.has(note)).toBe(false);
  await renderEditor({ path: '/note.txt', fileService });
  expect(editors[editors.length - 1].getValue()).toBe('saved text');
});

it('keeps nothing when the changes were discarded', async () => {
  const fileService = mkService();
  const ref = createRef<EditorHandle>();
  await renderEditor({ path: '/note.txt', fileService, ref });
  await edit('throw away');
  await act(async () => ref.current!.discard());
  await cleanupEditor();
  await renderEditor({ path: '/note.txt', fileService });
  expect(editors[editors.length - 1].getValue()).toBe('on disk');
});

it('keeps nothing for an editor that was never changed', async () => {
  await renderEditor({ path: '/note.txt', fileService: mkService() });
  await cleanupEditor();
  expect(editorDrafts.has(note)).toBe(false);
});

const setAutoSave = (v?: string) => { (globalThis as { __autoSave?: string }).__autoSave = v; };

it('autosaves after a short delay when enabled', async () => {
  vi.useFakeTimers();
  setAutoSave('afterDelay');
  try {
    const fileService = mkService();
    await renderEditor({ path: '/note.txt', fileService });
    await edit('auto');
    expect(fileService.writeFile).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(fileService.writeFile).toHaveBeenCalledWith('/note.txt', undefined, 'auto');
  } finally {
    setAutoSave(undefined);
    vi.useRealTimers();
  }
});

it('autosaves on focus leaving, and when hidden, but not when off', async () => {
  setAutoSave('onFocusChange');
  try {
    const fileService = mkService();
    await renderEditor({ path: '/note.txt', fileService });
    await edit('blurred');
    await act(async () => {
      container.firstElementChild!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(fileService.writeFile).toHaveBeenCalledWith('/note.txt', undefined, 'blurred');
    await edit('hidden');
    await cleanupEditor();
    expect(fileService.writeFile).toHaveBeenLastCalledWith('/note.txt', undefined, 'hidden');
  } finally {
    setAutoSave(undefined);
  }
  const off = mkService();
  await renderEditor({ path: '/note.txt', fileService: off });
  await edit('manual');
  await cleanupEditor();
  expect(off.writeFile).not.toHaveBeenCalled();
});

it('gives away the text of an open editor and keeps none of it', async () => {
  const fileService = mkService();
  await renderEditor({ path: '/note.txt', fileService });
  await edit('typed, not saved');
  expect(editorDrafts.collect((file) => file.path === '/other.txt')).toEqual([]);
  expect(editorDrafts.collect((file) => file.path === '/note.txt')).toEqual([
    { ...note, text: 'typed, not saved', base: 'on disk' },
  ]);

  editorDrafts.forget(note);
  await cleanupEditor();
  expect(editorDrafts.has(note)).toBe(false);
});

it("does not show one machine's unsaved text in the same path of another", async () => {
  const remote = mkService({ text: 'remote config' });
  const local = mkService({ text: 'local config' });
  await renderEditor({ path: '/note.txt', host: 'h1', fileService: remote });
  await edit('remote config, edited');
  await cleanupEditor();
  await renderEditor({ path: '/note.txt', fileService: local });
  expect(editors[editors.length - 1].getValue()).toBe('local config');
  await cleanupEditor();
  await renderEditor({ path: '/note.txt', host: 'h1', fileService: remote });
  expect(editors[editors.length - 1].getValue()).toBe('remote config, edited');
  editorDrafts.drop({ host: 'h1', path: '/note.txt' });
});

it('still shows unsaved text when the file cannot be read any more', async () => {
  const fileService = mkService();
  const ref = createRef<EditorHandle>();
  await renderEditor({ path: '/note.txt', fileService });
  await edit('typed, not saved');
  await cleanupEditor();
  fileService.readFile.mockRejectedValue(new Error('no such file'));
  await renderEditor({ path: '/note.txt', fileService, ref });
  expect(editors[editors.length - 1].getValue()).toBe('typed, not saved');
  expect(ref.current!.isDirty()).toBe(true);
  expect(container.textContent).toContain('no such file');
});
