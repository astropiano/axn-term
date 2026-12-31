// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserView } from './BrowserView';
import { SettingsProvider } from '../SettingsProvider';
import { SessionBackendProvider, ShellPlatformProvider, ShellServicesProvider } from '../services';
import { storyBackend, storyPlatform } from './storyMocks';

const services = { copyText: () => Promise.resolve(), openExternal: vi.fn() };

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Folder and file listings the fake backend serves; `mkdir`/`writeFile` add to them.
let tree: Record<string, { name: string; isDirectory: boolean }[]>;
const mkdir = vi.fn(async (_s: string, path: string) => {
  const i = path.lastIndexOf('/');
  tree[path.slice(0, i) || '/']?.push({ name: path.slice(i + 1), isDirectory: true });
  tree[path] = [];
});
const writeFile = vi.fn(async (_s: string, path: string) => {
  const i = path.lastIndexOf('/');
  tree[path.slice(0, i) || '/']?.push({ name: path.slice(i + 1), isDirectory: false });
  return { ok: true as const, resolved: path };
});
const onOpenFile = vi.fn();

const backend = {
  ...storyBackend,
  listDir: async (_s: string, path: string) =>
    (tree[path] ?? []).map((e) => ({ ...e, isFile: !e.isDirectory, isSymlink: false })),
  mkdir,
  writeFile,
  fsExists: async (_s: string, path: string) => {
    const i = path.lastIndexOf('/');
    return (tree[path.slice(0, i) || '/'] ?? []).some((e) => e.name === path.slice(i + 1));
  },
};

const view = (
  <SessionBackendProvider backend={backend as never}>
    <ShellPlatformProvider platform={storyPlatform}>
      <ShellServicesProvider services={services} fileReader={() => undefined}>
        <SettingsProvider>
          <BrowserView path="/w" isVisible onOpenFile={onOpenFile} sessionId="s1" />
        </SettingsProvider>
      </ShellServicesProvider>
    </ShellPlatformProvider>
  </SessionBackendProvider>
);

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(async () => {
  tree = {
    '/w': [{ name: 'docs', isDirectory: true }, { name: 'a.txt', isDirectory: false }],
    '/w/docs': [{ name: 'old.md', isDirectory: false }],
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(view),
  );
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  document.body.querySelectorAll('[role="menu"], [data-testid]').forEach((n) => n.remove());
  mkdir.mockClear();
  writeFile.mockClear();
  onOpenFile.mockClear();
});

it('does not call a folder empty before its files are here', () => {
  const first = renderToString(view);
  expect(first).toContain('loading...');
  expect(first).not.toContain('empty directory');
});

const rowButton = (name: string) =>
  [...document.querySelectorAll('li button')].find((b) => b.textContent?.trim() === name) as HTMLElement;
const menuButton = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLElement | undefined;
const input = () => document.querySelector('input[type="text"]') as HTMLInputElement | null;

async function rightClick(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
  });
}
async function type(value: string) {
  const el = input()!;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const enter = () =>
  act(async () => {
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });

it('offers New file and New folder on a folder row, and not on a file row', async () => {
  await rightClick(rowButton('a.txt'));
  expect(menuButton('New file')).toBeUndefined();
  await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await rightClick(rowButton('docs'));
  expect(menuButton('New file')).toBeDefined();
  expect(menuButton('New folder')).toBeDefined();
});

it('creates a folder inside the folder that was right-clicked, under its row', async () => {
  await rightClick(rowButton('docs'));
  await act(async () => menuButton('New folder')!.click());
  expect(input()).not.toBeNull();
  // the input sits under the "docs" row, indented as a child
  const li = input()!.closest('li')!;
  expect(li.previousElementSibling?.textContent).toContain('docs');
  await type('sub');
  await enter();
  expect(mkdir).toHaveBeenCalledWith('s1', '/w/docs/sub');
  expect(tree['/w/docs'].map((e) => e.name)).toContain('sub');
});

it('creates a file inside the folder and opens it', async () => {
  await rightClick(rowButton('docs'));
  await act(async () => menuButton('New file')!.click());
  await type('new.md');
  await enter();
  expect(writeFile).toHaveBeenCalledWith('s1', '/w/docs/new.md', '');
  expect(onOpenFile).toHaveBeenCalledWith('/w/docs/new.md');
});

it('refuses a name the folder already has, and a path', async () => {
  await rightClick(rowButton('docs'));
  await act(async () => menuButton('New file')!.click());
  // the folder's listing loads when it opens
  await act(async () => {});
  await type('old.md');
  await enter();
  expect(writeFile).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("'old.md' already exists");
  await type('a/b');
  await enter();
  expect(document.body.textContent).toContain('enter a plain name');
});

it('shows the current folder when an earlier listing answers last', async () => {
  let answerSlow!: () => void;
  const slow = new Promise<void>((r) => (answerSlow = r));
  tree['/w/docs/sub'] = [{ name: 'new.md', isDirectory: false }];
  const listDir = vi.spyOn(backend, 'listDir').mockImplementation(async (_s, path) => {
    if (path === '/w/docs') await slow;
    return tree[path].map((e) => ({ ...e, isFile: !e.isDirectory, isSymlink: false }));
  });
  const goTo = async (path: string) => {
    await act(async () => document.querySelector<HTMLElement>('span[data-tip$="(click to edit)"]')!.click());
    await type(path);
    await enter();
  };
  await goTo('/w/docs');
  await goTo('/w/docs/sub');
  expect(rowButton('new.md')).toBeTruthy();
  await act(async () => answerSlow());
  expect(rowButton('old.md')).toBeUndefined();
  expect(rowButton('new.md')).toBeTruthy();
  listDir.mockRestore();
});
