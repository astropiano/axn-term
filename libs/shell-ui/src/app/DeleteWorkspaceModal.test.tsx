// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import type { ShellSession, Workspace } from '../types';
import { DeleteWorkspaceModal } from './DeleteWorkspaceModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
const onConfirm = vi.fn();
const onCancel = vi.fn();

// No layout in happy-dom: count every element as visible.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const workspace = { id: 'w1', name: 'Backend' } as Workspace;
const session = (id: string, process?: string) =>
  ({ id, name: id, workspaceId: 'w1', status: process ? 'running' : 'idle', process }) as unknown as ShellSession;

/** The session panel around the dialog: a terminal and the row that opens it. */
function Panel({ sessions }: { sessions: ShellSession[] }) {
  const [open, setOpen] = useState(false);
  return (
    <I18nProvider i18n={i18n}>
      <main>
        <textarea aria-label="Terminal" />
        <button onClick={() => setOpen(true)}>Delete workspace…</button>
      </main>
      {open && (
        <DeleteWorkspaceModal
          workspace={workspace}
          sessions={sessions}
          onCancel={() => {
            onCancel();
            setOpen(false);
          }}
          onConfirm={() => {
            onConfirm();
            setOpen(false);
          }}
        />
      )}
    </I18nProvider>
  );
}

const opener = () => container.querySelector<HTMLButtonElement>('main button')!;
const dialog = () => container.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (label: string) =>
  [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label) as HTMLButtonElement;

async function open(sessions: ShellSession[]) {
  root = createRoot(container);
  await act(async () => root!.render(<Panel sessions={sessions} />));
  opener().focus();
  await act(async () => opener().click());
}

async function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => void document.activeElement!.dispatchEvent(event));
  // What the browser does with Enter on a button nobody stopped.
  if (key === 'Enter' && !event.defaultPrevented && document.activeElement instanceof HTMLButtonElement) {
    const focused = document.activeElement;
    await act(async () => focused.click());
  }
  return event;
}

it('says what it deletes, as an alertdialog with a name and a description', async () => {
  await open([session('a', 'vim'), session('b', 'vim'), session('c', 'htop'), session('d')]);
  const el = dialog()!;
  expect(el.getAttribute('aria-modal')).toBe('true');
  expect(document.getElementById(el.getAttribute('aria-labelledby')!)!.textContent).toBe('Delete workspace “Backend”?');
  expect(document.getElementById(el.getAttribute('aria-describedby')!)!.textContent).toBe(
    'This closes 4 sessions inside it.3 running processes will be terminated: vim, htop',
  );
});

it('counts one session and one process as one', async () => {
  await open([session('a', 'vim')]);
  expect(dialog()!.textContent).toContain('This closes 1 session inside it.');
  expect(dialog()!.textContent).toContain('1 running process will be terminated: vim');
});

it('says so when the workspace is empty', async () => {
  await open([]);
  expect(dialog()!.textContent).toContain('No sessions inside.');
  expect(dialog()!.textContent).not.toContain('terminated');
});

it('takes the focus from the app behind, keeps it, and gives it back on Cancel', async () => {
  await open([session('a')]);
  const app = container.querySelector('main')!;
  expect(app.hasAttribute('inert')).toBe(true);
  expect(document.activeElement).toBe(button('Delete workspace'));

  // Tab past the last button comes round to the first, and back.
  const [before, after] = [...dialog()!.querySelectorAll<HTMLElement>('[data-dialog-edge]')];
  await act(async () => after.focus());
  expect(document.activeElement).toBe(button('Cancel'));
  await act(async () => before.focus());
  expect(document.activeElement).toBe(button('Delete workspace'));

  await act(async () => button('Cancel').click());
  expect(dialog()).toBeNull();
  expect(app.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(opener());
});

it('Enter on Cancel cancels: it does not delete the workspace', async () => {
  await open([session('a', 'vim')]);
  button('Cancel').focus();
  await press('Enter');
  expect(onConfirm).not.toHaveBeenCalled();
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(dialog()).toBeNull();
});

it('Enter on Delete workspace deletes, once', async () => {
  await open([session('a')]);
  await press('Enter');
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onCancel).not.toHaveBeenCalled();
});

it('Enter from the dialog’s text is the default action', async () => {
  await open([session('a')]);
  dialog()!.focus();
  await press('Enter');
  expect(onConfirm).toHaveBeenCalledTimes(1);
});

it('Escape cancels and the focus returns to the row that opened it', async () => {
  await open([session('a')]);
  await press('Escape');
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener());
});

it('a click on the scrim does not dismiss it', async () => {
  await open([session('a')]);
  await act(async () => dialog()!.parentElement!.click());
  expect(dialog()).not.toBeNull();
  expect(onCancel).not.toHaveBeenCalled();
});
