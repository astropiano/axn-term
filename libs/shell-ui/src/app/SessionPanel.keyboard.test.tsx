// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionPanel } from './SessionPanel';
import { StoryShellProviders } from './storyMocks';
import { ShellServicesProvider } from '../services';
import type { ShellSession, Workspace } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspaces: Workspace[] = [
  { id: 'ws-1', name: 'api', collapsed: false },
  { id: 'ws-2', name: 'web', collapsed: true },
];
const session = (id: string, name: string, workspaceId = 'ws-1'): ShellSession => ({
  id,
  workspaceId,
  name,
  topic: '',
  summary: '',
  tasks: [],
  progress: 0,
  output: '',
});
const sessions = [session('s-1', 'server'), session('s-2', 'tests'), session('s-3', 'site', 'ws-2')];

let root: Root | undefined;
let container: HTMLDivElement;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
});

async function render(props: Partial<ComponentProps<typeof SessionPanel>> = {}) {
  const noop = () => {};
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <StoryShellProviders>
        <ShellServicesProvider services={{ copyText: noop, openExternal: noop }} fileReader={() => undefined}>
          <SessionPanel
            workspaces={workspaces}
            sessions={sessions}
            selectedSessionId="s-1"
            taskState={null}
            onSelectWorkspace={noop}
            onSelectSession={noop}
            onAddWorkspace={noop}
            onSaveWorkspaceSet={noop}
            onLoadWorkspaceSet={noop}
            onRenameWorkspace={noop}
            onDeleteWorkspace={noop}
            onToggleWorkspace={noop}
            updateWorkspace={noop}
            onAddSession={noop}
            onMoveSession={noop}
            onReorderWorkspace={noop}
            onMoveWorkspace={noop}
            onRenameSession={noop}
            onDuplicateSession={noop}
            onCloseSession={noop}
            updateSession={noop}
            mergePluginState={noop}
            plugins={[]}
            onOpenBrowser={noop}
            onOpenTab={noop}
            onOpenSubShell={() => undefined}
            onTurnIntoWorkspace={noop}
            pluginData={{}}
            mergePluginData={noop}
            onOpenIde={noop}
            {...props}
          />
        </ShellServicesProvider>
      </StoryShellProviders>,
    ),
  );
}

const tree = () => container.querySelector('[role="tree"]') as HTMLElement;
const row = (key: string) => container.querySelector(`[data-roving-item="${key}"]`) as HTMLElement;
const tabStops = () => [...tree().querySelectorAll<HTMLElement>('[data-roving-item][tabindex="0"]')];
const focusedKey = () => document.activeElement?.getAttribute('data-roving-item');
const menu = () => document.body.querySelector('[role="menu"]') as HTMLElement | null;

const press = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
const focus = (el: HTMLElement) => act(async () => el.focus());

it('is a tree of workspaces and sessions that says which session is showing', async () => {
  await render();
  expect(tree().getAttribute('aria-label')).toBe('Sessions');
  const ws = row('workspace:ws-1');
  expect(ws.getAttribute('role')).toBe('treeitem');
  expect(ws.getAttribute('aria-level')).toBe('1');
  expect(ws.getAttribute('aria-expanded')).toBe('true');
  expect(row('workspace:ws-2').getAttribute('aria-expanded')).toBe('false');
  const selected = row('session:s-1');
  expect(selected.getAttribute('role')).toBe('treeitem');
  expect(selected.getAttribute('aria-level')).toBe('2');
  expect(selected.getAttribute('aria-current')).toBe('true');
  expect(selected.getAttribute('aria-selected')).toBe('true');
  expect(selected.getAttribute('aria-label')).toContain('server');
  expect(row('session:s-2').getAttribute('aria-current')).toBeNull();
  expect(row('session:s-2').getAttribute('aria-selected')).toBe('false');
  // The collapsed workspace's session is not in the tree.
  expect(row('session:s-3')).toBeNull();
});

it('has one tab stop, on the session that is showing', async () => {
  await render();
  expect(tabStops().map((el) => el.getAttribute('data-roving-item'))).toEqual(['session:s-1']);
  // Its own controls follow it in the tab order; other rows' controls do not.
  const actions = (key: string) => row(key).querySelector('button[aria-haspopup="menu"]') as HTMLElement;
  expect(actions('session:s-1').getAttribute('tabindex')).toBe('0');
  expect(actions('session:s-2').getAttribute('tabindex')).toBe('-1');
});

it('moves focus between rows with the arrow keys, Home and End, without switching sessions', async () => {
  const onSelectSession = vi.fn();
  await render({ onSelectSession });
  await focus(row('session:s-1'));
  await press('ArrowDown');
  expect(focusedKey()).toBe('session:s-2');
  expect(tabStops().map((el) => el.getAttribute('data-roving-item'))).toEqual(['session:s-2']);
  await press('ArrowDown');
  expect(focusedKey()).toBe('new:ws-1');
  await press('ArrowDown');
  expect(focusedKey()).toBe('workspace:ws-2');
  await press('ArrowDown');
  expect(focusedKey()).toBe('workspace:ws-2');
  await press('Home');
  expect(focusedKey()).toBe('workspace:ws-1');
  await press('ArrowRight');
  expect(focusedKey()).toBe('session:s-1');
  await press('ArrowDown');
  await press('ArrowLeft');
  expect(focusedKey()).toBe('workspace:ws-1');
  await press('End');
  expect(focusedKey()).toBe('workspace:ws-2');
  expect(onSelectSession).not.toHaveBeenCalled();
});

it('leaves the app shortcuts alone', async () => {
  await render();
  await focus(row('session:s-1'));
  await press('ArrowDown', { ctrlKey: true, altKey: true });
  expect(focusedKey()).toBe('session:s-1');
});

it('selects the focused session with Enter or Space and asks for focus to follow', async () => {
  const onSelectSession = vi.fn();
  const onSelectWorkspace = vi.fn();
  await render({ onSelectSession, onSelectWorkspace });
  await focus(row('session:s-2'));
  await press('Enter');
  expect(onSelectSession).toHaveBeenLastCalledWith('s-2', { focus: true });
  expect(onSelectWorkspace).toHaveBeenLastCalledWith('ws-1');
  await focus(row('session:s-1'));
  await press(' ');
  expect(onSelectSession).toHaveBeenLastCalledWith('s-1', { focus: true });
});

it('still selects on a click, without asking for focus', async () => {
  const onSelectSession = vi.fn();
  await render({ onSelectSession });
  await act(async () => row('session:s-2').click());
  expect(onSelectSession).toHaveBeenLastCalledWith('s-2', undefined);
});

it('toggles a workspace with Enter, Space, Right on a closed one and Left on an open one', async () => {
  const onToggleWorkspace = vi.fn();
  await render({ onToggleWorkspace });
  await focus(row('workspace:ws-1'));
  await press('Enter');
  await press(' ');
  await press('ArrowLeft');
  expect(onToggleWorkspace.mock.calls).toEqual([['ws-1'], ['ws-1'], ['ws-1']]);
  await focus(row('workspace:ws-2'));
  await press('ArrowRight');
  expect(onToggleWorkspace).toHaveBeenLastCalledWith('ws-2');
});

it('opens the session menu with Shift+F10 and the Menu key, and gives focus back to the row', async () => {
  await render();
  await focus(row('session:s-2'));
  await press('F10', { shiftKey: true });
  expect(menu()).not.toBeNull();
  expect(menu()!.getAttribute('aria-label')).toBe('tests');
  expect(document.activeElement?.getAttribute('role')).toBe('menuitem');
  expect(menu()!.textContent).toContain('Duplicate session');
  await press('Escape');
  expect(menu()).toBeNull();
  expect(focusedKey()).toBe('session:s-2');
  await press('ContextMenu');
  expect(menu()).not.toBeNull();
  await press('Escape');
});

it('opens the workspace menu with Shift+F10 on a workspace header', async () => {
  await render();
  await focus(row('workspace:ws-1'));
  await press('F10', { shiftKey: true });
  expect(menu()!.getAttribute('aria-label')).toBe('api');
  expect(menu()!.textContent).toContain('Rename workspace');
  // First workspace: "Move up" is skipped by the arrow keys.
  const moveUp = [...menu()!.querySelectorAll('button')].find((b) => b.textContent?.includes('Move up'))!;
  expect(moveUp.getAttribute('aria-disabled')).toBe('true');
  await press('Escape');
  expect(focusedKey()).toBe('workspace:ws-1');
});

it('renames the focused row with F2 — not the selected one — and returns focus to it', async () => {
  const onRenameSession = vi.fn();
  await render({ onRenameSession });
  await focus(row('session:s-2'));
  await press('F2');
  const inputs = container.querySelectorAll<HTMLInputElement>('input[aria-label="Rename session"]');
  expect(inputs).toHaveLength(1);
  expect(row('session:s-2').contains(inputs[0])).toBe(true);
  // Keys typed in the field are the field's: the row neither moves nor selects.
  await press('ArrowDown');
  expect(document.activeElement).toBe(inputs[0]);
  await press('Escape');
  expect(focusedKey()).toBe('session:s-2');
  expect(onRenameSession).not.toHaveBeenCalled();
});
