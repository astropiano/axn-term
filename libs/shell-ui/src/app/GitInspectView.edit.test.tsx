// @vitest-environment happy-dom
// Editing a file in the diff and staging, against a real repository.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@lingui/react';
import { i18n } from '../i18n';
import { SettingsProvider } from '../SettingsProvider';
import { SessionBackendProvider, ShellPlatformProvider, ShellServicesProvider } from '../services';
import type { EditorTab, ShellSession } from '../types';
import { PluginSettingsProvider } from './PluginSettingsProvider';
import { GitInspectView } from './GitInspectView';
import { bindGitBackend } from './gitClient';
import { editorDrafts } from './editorDrafts';
import { SaveConflictHost } from './saveConflict';
import { storyBackend, storyPlatform } from './storyMocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// A stand-in for Monaco: one text model per side and the container it draws in.
const fake = vi.hoisted(() => {
  // Like Monaco: a byte order mark is kept apart from the text.
  const model = (text: string) => {
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    let v = text.slice(bom.length);
    return {
      getValue: (o?: { preserveBOM: boolean }) => (o?.preserveBOM ? bom : '') + v,
      setValue: (n: string) => (v = n),
      getFullModelRange: () => null,
      pushEOL: () => {},
      dispose: () => {},
    };
  };
  type Model = ReturnType<typeof model>;
  type Models = { original: Model; modified: Model } | null;
  const editors: { container: HTMLElement; model: Models; type(t: string): void }[] = [];
  return { model, editors };
});
vi.mock('./monacoSetup', () => ({
  monaco: {
    KeyMod: {}, KeyCode: {}, Range: class {},
    editor: {
      createModel: (v: string) => fake.model(v),
      createDiffEditor: (container: HTMLElement) => {
        const listeners: (() => void)[] = [];
        const pane = (side: 'original' | 'modified') => ({
          createDecorationsCollection: () => ({ set: () => {} }),
          onDidChangeModelContent: (cb: () => void) => (listeners.push(cb), { dispose: () => {} }),
          addCommand: () => {},
          getModel: () => ed.model?.[side],
          getValue: (o?: { preserveBOM: boolean }) => ed.model?.[side].getValue(o) ?? '',
          executeEdits: (_source: string, [edit]: { text: string }[]) => ed.type(edit.text),
          pushUndoStop: () => {},
          saveViewState: () => null,
          getSelection: () => null,
        });
        const panes = { original: pane('original'), modified: pane('modified') };
        const ed = {
          container,
          model: null as (typeof fake.editors)[number]['model'],
          type(t: string) {
            ed.model!.modified.setValue(t);
            listeners.forEach((l) => l());
          },
          getOriginalEditor: () => panes.original,
          getModifiedEditor: () => panes.modified,
          setModel: (m: (typeof fake.editors)[number]['model']) => void (ed.model = m),
          saveViewState: () => null,
          updateOptions: () => {},
          dispose: () => {},
        };
        fake.editors.push(ed);
        return ed;
      },
    },
  },
  applyAxnMonacoTheme: () => {},
  languageForPath: () => 'plaintext',
  AXN_MONACO_THEME: 'axn',
}));
vi.mock('./monacoClipboard', () => ({ bindEditorClipboard: () => {} }));

const env = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};
let dir = '';
const run = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const write = (p: string, text: string | Uint8Array) => writeFileSync(join(dir, p), text);
const read = (p: string) => readFileSync(join(dir, p), 'utf8');

const backend = {
  ...storyBackend,
  onOutput: () => () => {},
  execGit: (_id: string, cwd: string, args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    return r.status === 0 ? Promise.resolve(r.stdout) : Promise.reject(new Error(r.stderr));
  },
  // Same contract as the desktop's `fs_read_text`: strict UTF-8.
  readFile: async (_id: string, path: string) => {
    try {
      return { ok: true, contents: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)), resolved: path };
    } catch (e) {
      return { ok: false, error: String(e), resolved: path };
    }
  },
  writeFile: async (_id: string, path: string, contents: string) => {
    writeFileSync(path, contents);
    return { ok: true, resolved: path };
  },
};

const session: ShellSession = {
  id: 's1', workspaceId: 'w1', name: 'one', topic: '', summary: '', tasks: [], progress: 0, output: '',
};
let root: Root;
let host: HTMLDivElement;
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 2)); });
async function mount() {
  const tab = { id: 't1', kind: 'git', path: dir } as unknown as EditorTab;
  await act(async () =>
    root.render(
      <SessionBackendProvider backend={backend as never}>
        <ShellPlatformProvider platform={storyPlatform}>
          <ShellServicesProvider services={{ copyText: () => Promise.resolve(), openExternal: () => {} }} fileReader={() => undefined}>
            <SettingsProvider>
              <PluginSettingsProvider store={storyPlatform.pluginSettingsStore}>
                <I18nProvider i18n={i18n}>
                  <GitInspectView session={session} tab={tab} isVisible />
                  <SaveConflictHost />
                </I18nProvider>
              </PluginSettingsProvider>
            </SettingsProvider>
          </ShellServicesProvider>
        </ShellPlatformProvider>
      </SessionBackendProvider>,
    ),
  );
  await settle();
}
const row = (tip: string) => host.querySelector<HTMLElement>(`[role=button][data-tip="${tip}"]`)!;
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};
const button = (label: string, within: ParentNode = host) =>
  within.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)!;
/** The text the user sees in the diff pane, or null when nothing is drawn. */
const shown = () => {
  const ed = fake.editors.find((e) => host.contains(e.container));
  return ed?.model ? ed.model.modified.getValue() : null;
};

beforeEach(() => {
  fake.editors.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'axn-git-'));
  run('init', '-q', '-b', 'main');
  bindGitBackend(backend as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const draft of editorDrafts.collect(() => true)) editorDrafts.drop(draft);
  host.remove();
  rmSync(dir, { recursive: true, force: true });
});
const type = (text: string) =>
  act(async () => fake.editors.find((e) => host.contains(e.container))!.type(text));
const dialog = () => host.querySelector('[role=alertdialog]');
const answer = (label: string) =>
  click([...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!);
const leave = async () => {
  await act(async () => root.render(null));
  await settle();
};
const commitAll = () => { run('add', '-A'); run('commit', '-q', '-m', 'init'); };

it('shows a text diff after a binary file was selected', async () => {
  write('a.txt', 'one\n');
  write('pic.png', new Uint8Array([0x89, 0x50, 0, 1]));
  commitAll();
  write('a.txt', 'two\n');
  write('pic.png', new Uint8Array([0x89, 0x50, 0, 2]));
  await mount();
  await click(row('a.txt'));
  expect(shown()).toBe('two\n');
  await click(row('pic.png'));
  expect(host.textContent).toContain('Binary file');
  await click(row('a.txt'));
  expect(shown()).toBe('two\n');
});


/** `a.txt` with an uncommitted second line, open in the diff. */
async function openChanged() {
  write('a.txt', 'one\n');
  write('b.txt', 'one\n');
  commitAll();
  write('a.txt', 'one\ntwo\n');
  write('b.txt', 'two\n');
  await mount();
  await click(row('a.txt'));
}

it('reads the shown file again on a refresh, so an edit starts from what is there now', async () => {
  await openChanged();
  write('a.txt', 'one\ntwo\nthree by the agent\n');
  await click(button('Refresh'));
  await type(`${shown()}my line\n`);
  await click(button('Save'));
  expect(dialog()).toBeNull();
  expect(read('a.txt')).toBe('one\ntwo\nthree by the agent\nmy line\n');
  await type('again\n');
  await click(button('Save'));
  expect(dialog()).toBeNull();
  expect(read('a.txt')).toBe('again\n');
});

it('asks before an edit replaces what something else wrote meanwhile', async () => {
  await openChanged();
  await type('mine\n');
  write('a.txt', 'by the agent\n');
  await click(button('Refresh'));
  expect(shown()).toBe('mine\n');
  expect(host.textContent).toContain('Changed on disk');

  // Going to another file saves; staying keeps both versions.
  await click(row('b.txt'));
  await answer('Cancel');
  expect([shown(), read('a.txt')]).toEqual(['mine\n', 'by the agent\n']);

  await click(button('Save'));
  await answer('Overwrite');
  expect(read('a.txt')).toBe('mine\n');
  await click(row('b.txt'));
  expect(shown()).toBe('two\n');
});

it('loads the version on disk into the diff when asked to', async () => {
  await openChanged();
  await type('mine\n');
  write('a.txt', 'by the agent\n');
  await click(button('Save'));
  await answer('Load from disk');
  expect([shown(), read('a.txt')]).toEqual(['by the agent\n', 'by the agent\n']);
  expect(button('Save').disabled).toBe(true);
});

it('writes edits when the file is committed meanwhile', async () => {
  await openChanged();
  await type('one\ntwo\nmy unsaved line\n');
  commitAll();
  await click(button('Refresh'));
  expect(shown()).toBe('one\ntwo\nmy unsaved line\n');
  expect(read('a.txt')).toBe('one\ntwo\nmy unsaved line\n');
});

it('keeps edits on screen when the file was changed and committed meanwhile', async () => {
  await openChanged();
  await type('mine\n');
  write('a.txt', 'by the agent\n');
  commitAll();
  await click(button('Refresh'));
  expect([shown(), read('a.txt')]).toEqual(['mine\n', 'by the agent\n']);

  // Also when the view is left and opened again.
  await leave();
  expect(read('a.txt')).toBe('by the agent\n');
  await mount();
  expect(shown()).toBe('mine\n');
  await click(button('Save'));
  await answer('Overwrite');
  expect(read('a.txt')).toBe('mine\n');
});

it('writes edits when the view goes away (tab or session switch)', async () => {
  await openChanged();
  await type('one\ntwo\nmy unsaved line\n');
  await leave();
  expect(read('a.txt')).toBe('one\ntwo\nmy unsaved line\n');
  expect(editorDrafts.collect(() => true)).toEqual([]);
});

it('gives the edits back when the write failed', async () => {
  await openChanged();
  await type('mine\n');
  const write = vi.spyOn(backend, 'writeFile').mockRejectedValue(new Error('disk full'));
  await click(row('b.txt'));
  expect(shown()).toBe('two\n');
  write.mockRestore();
  await click(row('a.txt'));
  expect(shown()).toBe('mine\n');
  await click(button('Save'));
  expect(read('a.txt')).toBe('mine\n');
});

it('says so when a file is not readable as text, instead of showing it empty', async () => {
  write('a.txt', 'plain\n');
  commitAll();
  const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café"
  write('a.txt', latin1);
  await mount();
  await click(row('a.txt'));
  expect(host.textContent).toContain('cannot be shown');
  expect(shown()).toBeNull();
  expect(button('Save')).toBeNull();
});

it('keeps the byte order mark of an edited file', async () => {
  write('a.txt', '\uFEFFone\n');
  commitAll();
  write('a.txt', '\uFEFFtwo\n');
  await mount();
  await click(row('a.txt'));
  await type('three\n');
  await click(button('Save'));
  expect(dialog()).toBeNull();
  expect(read('a.txt')).toBe('\uFEFFthree\n');
});

it('unstages a file in a repository without commits', async () => {
  write('a.txt', 'one\n');
  run('add', '-A');
  await mount();
  await click(button('Unstage', row('a.txt')));
  expect(run('status', '--porcelain')).toBe('?? a.txt\n');
});

it('unstages both sides of a rename, but only the copy of a copied file', async () => {
  write('old.txt', 'one\ntwo\nthree\n');
  write('source.txt', 'four\nfive\nsix\n');
  commitAll();
  run('mv', 'old.txt', 'new.txt');
  run('config', 'status.renames', 'copies');
  write('source.txt', 'four\nfive\nsix\nseven\n');
  write('copy.txt', 'four\nfive\nsix\n');
  run('add', '-A');
  await mount();
  await click(button('Unstage', row('source.txt → copy.txt')));
  expect(run('diff', '--cached', '--name-status', '-M')).toBe('R100\told.txt\tnew.txt\nM\tsource.txt\n');
  await click(button('Unstage', row('old.txt → new.txt')));
  expect(run('diff', '--cached', '--name-status')).toBe('M\tsource.txt\n');
});
