// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Terminal, type ILink, type ILinkProvider } from '@xterm/xterm';
import { ShellTerminal } from './ShellTerminal';
import { SettingsProvider } from './SettingsProvider';
import { ShellServicesProvider } from './services';
import { storyBackend, storySessions } from './app/storyMocks';
import { registerTargetHost, type TicketTarget } from './app/textTargets';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const openExternal = vi.fn();
const services = { copyText: () => Promise.resolve(), openExternal };
const fileReader = () => undefined;

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let off: (() => void) | undefined;
const providers: Array<{ term: Terminal; provider: ILinkProvider }> = [];
const run = vi.fn();

const ticket = (key: string): TicketTarget => ({
  kind: 'ticket',
  key,
  source: 'jira',
  url: `https://jira.example/browse/${key}`,
  summary: 'Fix the thing',
});

beforeEach(() => {
  vi.spyOn(Terminal.prototype, 'registerLinkProvider').mockImplementation(function (
    this: Terminal,
    provider: ILinkProvider,
  ) {
    providers.push({ term: this, provider });
    return { dispose: () => {} };
  });
  off = registerTargetHost({
    scan: (text) =>
      [...text.matchAll(/AIACC-\d+/g)].map((m) => ({
        start: m.index!,
        end: m.index! + m[0].length,
        target: ticket(m[0]),
      })),
    fromUrl: (url) => {
      const key = /\/browse\/(AIACC-\d+)$/.exec(url)?.[1];
      return key ? ticket(key) : undefined;
    },
    actions: () => [{ id: 'start', label: 'Start worktree', run }],
    pathActions: async () => [],
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  off?.();
  providers.length = 0;
  vi.restoreAllMocks();
  run.mockReset();
  openExternal.mockReset();
});

async function setup(line: string): Promise<ILink[]> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <SettingsProvider>
        <ShellServicesProvider services={services} fileReader={fileReader}>
          <ShellTerminal session={storySessions[0]} backend={storyBackend} isVisible />
        </ShellServicesProvider>
      </SettingsProvider>,
    ),
  );
  // The terminal's own provider — the last one registered.
  const { term, provider } = providers[providers.length - 1];
  await new Promise<void>((resolve) => term.write(`${line}\r\n`, resolve));
  const row = term.buffer.active.cursorY; // line written above the cursor
  return new Promise<ILink[]>((resolve) => provider.provideLinks(row, (links) => resolve(links ?? [])));
}

/** Like `setup`, for several rows and a backend that knows which paths exist; links of the 1-based `rowNo`-th row. */
async function setupRows(rows: string[], existing: Set<string>, rowNo: number): Promise<ILink[]> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const backend = {
    ...storyBackend,
    statPath: async (_s: string, _cwd: string, path: string) =>
      existing.has(path) ? { path, isFile: true, isDir: false } : null,
  };
  await act(async () =>
    root!.render(
      <SettingsProvider>
        <ShellServicesProvider services={services} fileReader={fileReader}>
          <ShellTerminal session={storySessions[0]} backend={backend} isVisible />
        </ShellServicesProvider>
      </SettingsProvider>,
    ),
  );
  const { term, provider } = providers[providers.length - 1];
  await new Promise<void>((resolve) => term.write(`${rows.join('\r\n')}\r\n`, resolve));
  const first = term.buffer.active.cursorY - rows.length + 1;
  return new Promise<ILink[]>((resolve) => provider.provideLinks(first + rowNo - 1, (links) => resolve(links ?? [])));
}

const mouse = () => new MouseEvent('mousemove', { clientX: 10, clientY: 10, button: 0 });

async function hover(link: ILink) {
  vi.useFakeTimers();
  await act(async () => {
    link.hover?.(mouse(), link.text);
    vi.advanceTimersByTime(600);
  });
  vi.useRealTimers();
}

it('underlines a bare key and opens its card with Open link first', async () => {
  const links = await setup('see AIACC-7 now');
  const link = links.find((l) => l.text === 'AIACC-7');
  expect(link?.range).toMatchObject({ start: { x: 5 }, end: { x: 11 } });
  await hover(link!);
  const buttons = [...document.querySelectorAll('button')].map((b) => b.textContent?.trim());
  expect(buttons.slice(0, 3)).toEqual(['Open link', 'Start worktree', 'Copy key']);
  expect(document.body.textContent).toContain('Fix the thing');

  const start = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Start worktree'))!;
  await act(async () => start.click());
  expect(run).toHaveBeenCalledOnce();
});

it('gives a claimed URL the target card, not the key inside it', async () => {
  const links = await setup('open https://jira.example/browse/AIACC-9 please');
  expect(links.map((l) => l.text)).toEqual(['https://jira.example/browse/AIACC-9']);
  await hover(links[0]);
  const buttons = [...document.querySelectorAll('button')].map((b) => b.textContent?.trim());
  expect(buttons.slice(0, 3)).toEqual(['Open link', 'Start worktree', 'Copy URL']);
  const open = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Open link'))!;
  await act(async () => open.click());
  expect(openExternal).toHaveBeenCalledWith('https://jira.example/browse/AIACC-9');
});

// A path a TUI cut at the row width (hard wrap, nothing marks the second row as
// wrapped) has to link from either row; every helper had unit tests, but the
// provider only ever joined URLs, so such a path got no hover card at all.
const LONG = '/Volumes/M/Git/worktrees/AIACC-891-input-to-config/.plans/AIACC-891-provider-settings-complexity/complexity.md';
const CUT = LONG.indexOf('complexity/complexity.md') - 3;

it.each([1, 2])('links a hard-wrapped absolute path from row %i across both rows', async (rowNo) => {
  const links = await setupRows(['❯ ' + LONG.slice(0, CUT), LONG.slice(CUT)], new Set([LONG]), rowNo);
  const link = links.find((l) => l.text === LONG);
  expect(link).toBeDefined();
  expect(link!.range.start.y).toBeLessThan(link!.range.end.y); // spans the two rows
  expect(link!.hover).toBeTypeOf('function'); // a file link gets the preview card
});

it('does not link a wrapped join that does not exist', async () => {
  const links = await setupRows(['❯ ' + LONG.slice(0, CUT), LONG.slice(CUT)], new Set(), 1);
  expect(links.find((l) => l.text === LONG)).toBeUndefined();
});
