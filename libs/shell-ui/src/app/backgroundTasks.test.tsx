// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publishActiveView, registerViewHost, resetViewHostForTests } from './viewHost';
import {
  dismissBackgroundTask,
  resetBackgroundTasksForTests,
  runBackgroundTask,
  useBackgroundTasks,
} from './backgroundTasks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const tasks = useBackgroundTasks();
  return <pre data-testid="t">{JSON.stringify(tasks.map((t) => [t.key, t.status, t.error ?? null]))}</pre>;
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const read = () => JSON.parse(host!.querySelector('[data-testid="t"]')!.textContent!) as [string, string, string | null][];

beforeEach(() => {
  resetViewHostForTests();
  resetBackgroundTasksForTests();
  registerViewHost({ select: () => true, describe: (key) => ({ pluginId: key, title: key, runtime: false }) });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Probe />));
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  resetViewHostForTests();
});

describe('runBackgroundTask', () => {
  it('is running while the body runs, gone on success, and not started twice under one key', async () => {
    let release!: () => void;
    const body = vi.fn(() => new Promise<undefined>((r) => (release = () => r(undefined))));
    let p!: Promise<void>;
    act(() => {
      p = runBackgroundTask({ key: 'k', label: 'Review !1', run: body });
    });
    expect(read()).toEqual([['k', 'running', null]]);
    expect(runBackgroundTask({ key: 'k', label: 'Review !1', run: body })).toBe(p);
    expect(body).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await p;
    });
    expect(read()).toEqual([]);
  });

  it('keeps going when the view it was started from goes away, and says so through stillHere', async () => {
    publishActiveView('glab-mr');
    let still!: () => boolean;
    let release!: () => void;
    let p!: Promise<void>;
    act(() => {
      p = runBackgroundTask({
        key: 'k',
        label: 'x',
        run: ({ stillHere }) => {
          still = stillHere;
          return new Promise<undefined>((r) => (release = () => r(undefined)));
        },
      });
    });
    expect(still()).toBe(true);
    act(() => publishActiveView('docker'));
    expect(still()).toBe(false);
    expect(read()).toEqual([['k', 'running', null]]); // still running, view-independent
    act(() => publishActiveView('glab-mr'));
    expect(still()).toBe(true);
    await act(async () => {
      release();
      await p;
    });
  });

  it('keeps a returned or thrown failure until dismissed; a failed key can run again', async () => {
    await act(async () => {
      await runBackgroundTask({ key: 'a', label: 'x', run: async () => 'worktree failed' });
      await runBackgroundTask({
        key: 'b',
        label: 'x',
        run: async () => {
          throw new Error('boom');
        },
      });
    });
    expect(read()).toEqual([
      ['a', 'failed', 'worktree failed'],
      ['b', 'failed', 'unexpected error: boom'],
    ]);
    act(() => dismissBackgroundTask('b'));
    expect(read().map((t) => t[0])).toEqual(['a']);
    const again = vi.fn(async () => undefined);
    await act(async () => {
      await runBackgroundTask({ key: 'a', label: 'x', run: again });
    });
    expect(again).toHaveBeenCalledTimes(1);
    expect(read()).toEqual([]);
  });

  it('does not dismiss a running task', async () => {
    let release!: () => void;
    let p!: Promise<void>;
    act(() => {
      p = runBackgroundTask({ key: 'k', label: 'x', run: () => new Promise<undefined>((r) => (release = () => r(undefined))) });
    });
    act(() => dismissBackgroundTask('k'));
    expect(read()).toEqual([['k', 'running', null]]);
    await act(async () => {
      release();
      await p;
    });
  });
});
