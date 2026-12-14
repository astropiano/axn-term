// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { TabContextMenu } from './TabContextMenu';
import { tabFsPath } from './tabPaths';
import { SettingsProvider } from '../SettingsProvider';
import type { EditorTab } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tab = (t: Partial<EditorTab>): EditorTab => ({ id: 't1', path: '', ...t }) as EditorTab;

it('gives the path of editor, browser, preview, git and ide tabs, and none for shells and agents', () => {
  expect(tabFsPath(tab({ kind: 'editor', path: '/w/a.md' }))).toBe('/w/a.md');
  expect(tabFsPath(tab({ path: '/w/a.md' }))).toBe('/w/a.md'); // kind absent = editor
  expect(tabFsPath(tab({ kind: 'browser', path: '/w/docs' }))).toBe('/w/docs');
  expect(tabFsPath(tab({ kind: 'preview', path: '/w/x.pdf' }))).toBe('/w/x.pdf');
  expect(tabFsPath(tab({ kind: 'git', path: '/w' }))).toBe('/w');
  expect(tabFsPath(tab({ kind: 'ide', path: '/w' }))).toBe('/w');
  expect(tabFsPath(tab({ kind: 'shell', path: '/w' }))).toBeUndefined();
  expect(tabFsPath(tab({ kind: 'acp', path: '/w' }))).toBeUndefined();
  expect(tabFsPath(tab({ kind: 'editor', path: '  ' }))).toBeUndefined();
});

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  document.body.querySelectorAll('[role="menu"]').forEach((n) => n.remove());
});

async function open(props: Partial<React.ComponentProps<typeof TabContextMenu>>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <SettingsProvider>
        <TabContextMenu tab={tab({ kind: 'browser', path: '/w/docs' })} position={{ x: 5, y: 5 }} onClose={() => {}} onCloseTab={() => {}} {...props} />
      </SettingsProvider>,
    ),
  );
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLElement | undefined;

it('shows Copy path and the file manager row when the host provides them, and runs them', async () => {
  const onCopyPath = vi.fn();
  const onReveal = vi.fn();
  const onClose = vi.fn();
  await open({ onCopyPath, onReveal, revealLabel: 'Reveal in Finder', onClose });
  expect(button('Copy path')).toBeDefined();
  await act(async () => button('Reveal in Finder')!.click());
  expect(onReveal).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalled();
  expect(onCopyPath).not.toHaveBeenCalled();
});

it('hides the file manager row without a reveal handler', async () => {
  await open({ onCopyPath: () => {}, revealLabel: 'Reveal in Finder' });
  expect(button('Copy path')).toBeDefined();
  expect(button('Reveal in Finder')).toBeUndefined();
});
