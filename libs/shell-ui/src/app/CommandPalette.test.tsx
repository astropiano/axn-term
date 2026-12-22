// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../i18n';
import { CommandPalette, paletteRows, type PaletteCommand, type PaletteSession } from './CommandPalette';
import { loadMotion, resetMotion } from '../motion/engine';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const commands: PaletteCommand[] = [
  { id: 'session.new', title: 'New session', group: 'Sessions', shortcut: { labels: ['Ctrl+Shift+N'], aria: 'Control+Shift+N' } },
  {
    id: 'session.rename',
    title: 'Rename session',
    group: 'Sessions',
    input: { placeholder: 'New name for the session', initial: 'api', submit: (text) => `Rename to “${text}”` },
  },
  { id: 'session.close', title: 'Close session', group: 'Sessions', disabled: true },
  { id: 'session.moveUp', title: 'Move session up', group: 'Sessions', detail: 'axn-session-up', keywords: 'axn-session-up' },
  { id: 'tab.new', title: 'New sub-shell tab', group: 'Tabs', shortcut: { labels: ['Ctrl+Shift+T'] } },
  { id: 'settings.page:general', title: 'General', group: 'Settings' },
];

const sessions: PaletteSession[] = [
  { id: 's1', name: 'api server', workspace: 'Work', detail: 'node · api', current: true },
  { id: 's2', name: 'web', workspace: 'Work' },
  { id: 's3', name: 'notes', workspace: 'Play' },
];

let root: Root | undefined;
let container: HTMLDivElement;
let terminal: HTMLTextAreaElement;

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  // The app behind the palette: a terminal with the focus.
  const app = document.createElement('main');
  terminal = document.createElement('textarea');
  app.append(terminal);
  container = document.createElement('div');
  document.body.append(app, container);
  terminal.focus();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  resetMotion();
});

interface Handlers {
  onRun: ReturnType<typeof vi.fn<(id: string, text?: string) => void>>;
  onSelectSession: ReturnType<typeof vi.fn<(id: string) => void>>;
  onClose: ReturnType<typeof vi.fn<() => void>>;
}

async function open(props: { recent?: string[]; initialQuery?: string; sessions?: PaletteSession[] } = {}): Promise<Handlers> {
  const handlers: Handlers = { onRun: vi.fn(), onSelectSession: vi.fn(), onClose: vi.fn() };
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <I18nProvider i18n={i18n}>
        <CommandPalette commands={commands} sessions={props.sessions ?? sessions} {...props} {...handlers} />
      </I18nProvider>,
    ),
  );
  return handlers;
}

const input = () => container.querySelector<HTMLInputElement>('input')!;
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const labels = () => options().map((o) => o.querySelector('span.truncate')?.textContent ?? o.textContent);
const active = () => document.getElementById(input().getAttribute('aria-activedescendant') ?? '');
const headers = () => [...container.querySelectorAll('[role="group"] > [role="presentation"]')].map((h) => h.textContent);

async function type(text: string) {
  const el = input();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => void (document.activeElement ?? document.body).dispatchEvent(event));
  return event;
}

describe('CommandPalette', () => {
  it('opens with the focus in the field, at once, also while motion is on', async () => {
    await loadMotion();
    await open();
    expect(document.activeElement).toBe(input());
    // No entrance to wait for: the scrim is not a motion surface.
    const scrim = container.querySelector<HTMLElement>('[data-testid="command-palette"]')!;
    expect(scrim.style.opacity).toBe('');
    expect(scrim.style.transform).toBe('');
  });

  it('is a combobox over a listbox, the highlighted row its active descendant', async () => {
    await open();
    const field = input();
    expect(field.getAttribute('role')).toBe('combobox');
    expect(field.getAttribute('aria-expanded')).toBe('true');
    expect(field.getAttribute('aria-autocomplete')).toBe('list');
    const list = document.getElementById(field.getAttribute('aria-controls')!)!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(list.contains(options()[0])).toBe(true);
    expect(active()).toBe(options()[0]);
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    expect(options()[1].getAttribute('aria-selected')).toBe('false');
    // The dialog is named.
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toBe('Command palette');
    // Rows never take the focus from the field.
    expect(options().every((o) => o.tabIndex === -1)).toBe(true);
  });

  it('groups the rows under headers that name the group', async () => {
    await open();
    expect(headers()).toEqual(['Sessions', 'Tabs', 'Settings']);
    const group = container.querySelector('[role="group"]')!;
    expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('Sessions');
  });

  it('shows a row’s shortcut and says it to assistive tech', async () => {
    await open();
    const row = options().find((o) => o.textContent?.includes('New session'))!;
    expect(row.querySelector('kbd')?.textContent).toBe('Ctrl+Shift+N');
    expect(row.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+N');
  });

  it('moves the highlight with the arrow keys, Home and End, and stops at the ends', async () => {
    await open();
    const rows = options();
    await press('ArrowDown');
    expect(active()).toBe(rows[1]);
    await press('ArrowUp');
    await press('ArrowUp');
    expect(active()).toBe(rows[0]);
    const end = await press('End');
    expect(end.defaultPrevented).toBe(true);
    expect(active()).toBe(rows[rows.length - 1]);
    await press('ArrowDown');
    expect(active()).toBe(rows[rows.length - 1]);
    await press('Home');
    expect(active()).toBe(rows[0]);
    await press('PageDown');
    expect(active()).toBe(rows[rows.length - 1]);
    // The focus never left the field.
    expect(document.activeElement).toBe(input());
  });

  it('runs the highlighted command on Enter', async () => {
    const { onRun } = await open();
    for (let i = 0; i < 4; i++) await press('ArrowDown');
    await press('Enter');
    expect(onRun).toHaveBeenCalledWith('tab.new');
  });

  it('runs a command on click', async () => {
    const { onRun } = await open();
    await act(async () => options().find((o) => o.textContent?.includes('New session'))!.click());
    expect(onRun).toHaveBeenCalledWith('session.new');
  });

  it('lists a command that cannot run now, dimmed, and does not run it', async () => {
    const { onRun } = await open();
    await type('close');
    expect(labels()).toEqual(['Close session']);
    expect(options()[0].getAttribute('aria-disabled')).toBe('true');
    await press('Enter');
    expect(onRun).not.toHaveBeenCalled();
  });

  it('filters as you type, fuzzily, and starts again at the first row', async () => {
    await open();
    await press('ArrowDown');
    await type('nst');
    expect(labels()).toEqual(['New sub-shell tab']);
    expect(active()).toBe(options()[0]);
    await type('axn-session-up');
    expect(labels()).toEqual(['Move session up']);
  });

  it('says so when nothing matches', async () => {
    await open();
    await type('zzzz');
    expect(options()).toHaveLength(0);
    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('No command matches “zzzz”');
    expect(input().hasAttribute('aria-activedescendant')).toBe(false);
    // Enter on nothing does nothing.
    await press('Enter');
  });

  it('lists the recently used first, under their own header, with the group they come from', async () => {
    await open({ recent: ['settings.page:general', 'tab.new'] });
    expect(headers()[0]).toBe('Recently used');
    expect(labels().slice(0, 2)).toEqual(['General', 'New sub-shell tab']);
    expect(options()[0].textContent).toContain('Settings');
    // Not a second time further down.
    expect(labels().filter((l) => l === 'General')).toHaveLength(1);
  });

  it('closes on Escape and gives the focus back to the terminal', async () => {
    const { onClose } = await open();
    await press('Escape');
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root!.render(<I18nProvider i18n={i18n}>{null}</I18nProvider>));
    expect(document.activeElement).toBe(terminal);
  });

  it('keeps the app behind it out of reach', async () => {
    await open();
    expect(terminal.closest('main')!.hasAttribute('inert')).toBe(true);
  });

  describe('sessions', () => {
    it('lists the sessions after @, by workspace, and jumps to the one picked', async () => {
      const { onSelectSession, onRun } = await open({ initialQuery: '@' });
      expect(input().value).toBe('@');
      expect(headers()).toEqual(['Work', 'Play']);
      expect(labels()).toEqual(['api server', 'web', 'notes']);
      expect(options()[0].textContent).toContain('current');
      await type('@not');
      expect(labels()).toEqual(['notes']);
      await press('Enter');
      expect(onSelectSession).toHaveBeenCalledWith('s3');
      expect(onRun).not.toHaveBeenCalled();
    });

    it('finds a session by name from a plain query too, after the commands', async () => {
      await open();
      await type('web');
      expect(headers()).toEqual(['Go to session']);
      expect(labels()).toEqual(['web']);
    });

    it('says when there is none to find', async () => {
      await open({ initialQuery: '@', sessions: [] });
      expect(container.querySelector('[role="status"]')!.textContent).toBe('No sessions yet.');
      await root!.unmount();
      root = undefined;
      await open({ initialQuery: '@' });
      await type('@zzz');
      expect(container.querySelector('[role="status"]')!.textContent).toBe('No session matches “zzz”.');
    });
  });

  describe('a command that needs text', () => {
    it('asks in the same field, the old value selected, and runs with what is typed', async () => {
      const { onRun } = await open();
      await type('rename');
      await press('Enter');
      expect(onRun).not.toHaveBeenCalled();
      const field = input();
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe('api');
      expect(field.selectionStart).toBe(0);
      expect(field.selectionEnd).toBe(3);
      expect(field.getAttribute('aria-label')).toBe('New name for the session');
      expect(labels()).toEqual(['Rename to “api”']);
      await type('backend');
      expect(labels()).toEqual(['Rename to “backend”']);
      await press('Enter');
      expect(onRun).toHaveBeenCalledWith('session.rename', 'backend');
    });

    it('does not run on an empty text', async () => {
      const { onRun } = await open();
      await type('rename');
      await press('Enter');
      await type('  ');
      await press('Enter');
      expect(onRun).not.toHaveBeenCalled();
    });
  });
});

describe('paletteRows', () => {
  const names = { recent: 'Recently used', sessions: 'Go to session', current: 'current' };

  it('lists commands only without a query', () => {
    expect(paletteRows('', commands, sessions, [], names).map((r) => r.key)).toEqual(commands.map((c) => c.id));
  });

  it('lists sessions only after @', () => {
    expect(paletteRows('@', commands, sessions, [], names).map((r) => r.key)).toEqual([
      'session:s1',
      'session:s2',
      'session:s3',
    ]);
  });
});
