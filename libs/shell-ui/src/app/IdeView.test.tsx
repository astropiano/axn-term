/** @vitest-environment happy-dom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { editors } from './EditorView.testkit';
import type { EditorTab } from '../types';

let openFile: (path: string) => void;
vi.mock('./BrowserView', () => ({
  BrowserView: (p: { onOpenFile: (path: string) => void }) => {
    openFile = p.onOpenFile;
    return null;
  },
}));
import { IdeView } from './IdeView';
import { useEditorClose } from './useEditorClose';
import { editorDrafts } from './editorDrafts';

const container = document.createElement('div');
let root: Root;
let tab: EditorTab;
let guard: ReturnType<typeof useEditorClose>;
let disk: Record<string, string>;
const fileService = {
  readFile: async (path: string) => disk[path],
  writeFile: async (path: string, _cwd: string | undefined, text: string) => void (disk[path] = text),
};
function App({ selected }: { selected: boolean }) {
  guard = useEditorClose();
  return (
    <>
      {selected && (
        <IdeView
          ref={(h) => guard.registerEditor(tab.id, h)}
          path="/repo"
          isVisible
          dirty={tab.dirty}
          fileService={fileService}
          onDirtyChange={(dirty) => { tab = { ...tab, dirty }; }}
        />
      )}
      {guard.dialog}
    </>
  );
}
// As ShellApp mounts it: only while its session is selected.
const render = (selected: boolean) =>
  act(async () => root.render(<I18nProvider i18n={i18n}><App selected={selected} /></I18nProvider>));
const press = (label: string) =>
  act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!.click());

beforeEach(async () => {
  tab = { id: 'ide', path: '/repo', kind: 'ide' };
  disk = { '/repo/a.txt': 'on disk', '/other/b.txt': 'other' };
  editorDrafts.set({ host: '', path: '/other/b.txt', text: 'not in the folder', base: 'other' });
  root = createRoot(container);
  await render(true);
  await act(async () => openFile('/repo/a.txt'));
  await act(async () => editors[editors.length - 1].setValue('on disk + my work'));
  await render(false);
  await render(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const draft of editorDrafts.collect(() => true)) editorDrafts.drop(draft);
});

it('opens the unsaved files again after a session switch and saves them on close', async () => {
  expect(tab.dirty).toBe(true);
  expect(editors[editors.length - 1].getValue()).toBe('on disk + my work');
  const close = vi.fn();
  await act(async () => guard.requestClose(tab, close));
  expect(close).not.toHaveBeenCalled();
  await press('Save');
  expect(close).toHaveBeenCalledOnce();
  expect(disk).toEqual({ '/repo/a.txt': 'on disk + my work', '/other/b.txt': 'other' });
});

it('forgets the unsaved files of its folder on Discard', async () => {
  const close = vi.fn(() => { tab = { ...tab, dirty: false }; });
  await act(async () => guard.requestClose(tab, close));
  await press('Discard');
  expect(close).toHaveBeenCalledOnce();
  await render(false);
  expect(editorDrafts.collect(() => true).map((d) => d.path)).toEqual(['/other/b.txt']);
});

it('drops an unsaved mark whose text is gone (restart)', async () => {
  await render(false);
  editorDrafts.drop({ host: '', path: '/repo/a.txt' });
  await render(true);
  expect(tab.dirty).toBe(false);
});
