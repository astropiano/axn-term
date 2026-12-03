// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ShellSession } from '../types';
import { RELATED_CHECK_INTERVAL_MS, useRelatedFolderChecks } from './useRelatedFolderChecks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: ShellSession = {
  id: 's1',
  workspaceId: 'w',
  name: 's',
  topic: '',
  summary: '',
  tasks: [],
  progress: 0,
  output: '',
  relatedFolders: ['/w/here', '/w/gone'],
};

let dirs: Set<string>;
const backend = {
  statPath: vi.fn(async (_pty: string, _cwd: string, path: string) =>
    dirs.has(path) ? { path, isDir: true, isFile: false } : null,
  ),
};

function Probe({ sessions, update }: { sessions: ShellSession[]; update: (id: string, p: Partial<ShellSession>) => void }) {
  useRelatedFolderChecks(sessions, backend as never, update);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  dirs = new Set(['/w/here']);
  backend.statPath.mockClear();
});
afterEach(() => vi.useRealTimers());

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

it('checks on mount and again on the interval, writing only a changed result', async () => {
  const update = vi.fn();
  const root = createRoot(document.createElement('div'));
  let session = base;
  const render = () => act(() => root.render(<Probe sessions={[session]} update={update} />));
  await render();
  await act(flush);
  expect(update).toHaveBeenCalledWith('s1', {
    relatedFolderInfo: { '/w/here': { exists: true }, '/w/gone': { exists: false } },
  });

  // the stored info matches: the next tick writes nothing
  session = { ...base, relatedFolderInfo: update.mock.calls[0][1].relatedFolderInfo };
  await render();
  update.mockClear();
  await act(async () => {
    vi.advanceTimersByTime(RELATED_CHECK_INTERVAL_MS);
    await flush();
  });
  expect(backend.statPath).toHaveBeenCalledTimes(4);
  expect(update).not.toHaveBeenCalled();

  // the folder is deleted: the next tick greys it out
  dirs.clear();
  await act(async () => {
    vi.advanceTimersByTime(RELATED_CHECK_INTERVAL_MS);
    await flush();
  });
  expect(update).toHaveBeenCalledWith('s1', {
    relatedFolderInfo: { '/w/here': { exists: false }, '/w/gone': { exists: false } },
  });
  act(() => root.unmount());
});

it('does nothing for sessions without related folders', async () => {
  const update = vi.fn();
  const root = createRoot(document.createElement('div'));
  await act(() => root.render(<Probe sessions={[{ ...base, relatedFolders: [] }]} update={update} />));
  await act(flush);
  expect(backend.statPath).not.toHaveBeenCalled();
  act(() => root.unmount());
});
