import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lastAgentSession } from './agentResume';
import { dispatchOutput, dispatchSessionOpen, makeHarness } from './agentTestkit';
import { opencodePlugin } from './opencode';

const last = { name: 'ses_OLD', cwd: '/p', command: "cd '/p' && opencode -s ses_OLD", at: 1 };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** An opencode session in /p; `exec` answers `opencode session list`. */
function setup(state: Record<string, unknown>, exec: () => Promise<string> = async () => '') {
  const h = makeHarness('opencode', { cwd: '/p' }, { last, ...state }, { restoreSession: true });
  const written: string[] = [];
  Object.assign(h.ctx, { exec, writeToSession: async (s: string) => void written.push(s) });
  return { ...h, written };
}

async function reopen(h: ReturnType<typeof setup>) {
  dispatchSessionOpen(opencodePlugin, h.ctx);
  await vi.advanceTimersByTimeAsync(1000);
}

it('restores the open conversation, not the one that ended before it', async () => {
  const h = setup({ opencodeSeen: true, opencodeActive: true, opencodeSessionId: 'ses_NEW' });
  await reopen(h);
  expect(h.written).toEqual(['opencode -s ses_NEW\r']);
});

it('captures the open conversation before the app closes', async () => {
  const h = setup(
    { opencodeSeen: true, opencodeActive: true, opencodeStartedAt: 1_000 },
    async () => {
      await new Promise((r) => setTimeout(r, 300));
      return JSON.stringify([{ id: 'ses_NEW', updated: 2_000 }]);
    },
  );
  const closing = Promise.resolve(opencodePlugin.onClose?.(h.ctx)).then(() =>
    lastAgentSession(h.ctx),
  );
  await vi.advanceTimersByTimeAsync(300);
  expect((await closing)?.name).toBe('ses_NEW');
  await reopen(h);
  expect(h.written).toEqual(['opencode -s ses_NEW\r']);
});

it('does not keep the app open when opencode does not answer', async () => {
  const h = setup({ opencodeSeen: true, opencodeActive: true }, () => new Promise(() => {}));
  let closed = false;
  void Promise.resolve(opencodePlugin.onClose?.(h.ctx)).then(() => { closed = true; });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(closed).toBe(true);
});

it('does not take the exit hint of the run before for the new conversation', async () => {
  const h = setup({});
  h.session.output = 'Continue the session with: opencode -s ses_OLD\r\n';
  dispatchOutput(opencodePlugin, h.ctx);
  h.session.process = undefined;
  opencodePlugin.onProcessEnd?.(h.ctx);
  await vi.advanceTimersByTimeAsync(0);

  opencodePlugin.onCommand?.(h.ctx, 'opencode');
  h.session.process = 'opencode';
  dispatchOutput(opencodePlugin, h.ctx);
  await reopen(h);
  expect(h.written).toEqual(['opencode -c\r']);

  // Resumed by hand or from the menu it is the open conversation again.
  for (const line of ['opencode -s ses_OLD', last.command]) {
    opencodePlugin.onCommand?.(h.ctx, 'opencode');
    opencodePlugin.onCommand?.(h.ctx, line);
    dispatchOutput(opencodePlugin, h.ctx);
    await reopen(h);
    expect(h.written.at(-1)).toBe('opencode -s ses_OLD\r');
  }
});
