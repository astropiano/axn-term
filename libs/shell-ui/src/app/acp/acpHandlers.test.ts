import { expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import type { ShellSession } from '../../types';
import { acpHandlers, terminalCommandLine } from './acpHandlers';

it('builds the line of a terminal from program, arguments and environment', () => {
  const line = (params: Parameters<typeof terminalCommandLine>[0]) => terminalCommandLine(params, false);
  expect(line({ command: 'npm', args: ['run', 'lint'] })).toBe('npm run lint');
  expect(line({ command: 'git', args: ['commit', '-m', "it's $HOME; ls"] })).toBe(`git commit -m 'it'\\''s $HOME; ls'`);
  // Without arguments it may be a whole shell line.
  expect(line({ command: 'cd web && npm test', args: [] })).toBe('cd web && npm test');
  expect(line({ command: 'npm test', env: [{ name: 'CI', value: 'a b' }, { name: 'X;ls', value: '' }] }))
    .toBe("export CI='a b'; npm test");
});

it('quotes the line for cmd on Windows', () => {
  expect(
    terminalCommandLine({ command: 'C:\\Program Files\\x.exe', args: ['--a', 'b "c"'], env: [{ name: 'CI', value: '1' }] }, true),
  ).toBe('set "CI=1"&& "C:\\Program Files\\x.exe" --a "b ""c"""');
});

it('releases the terminals the agent left open', async () => {
  const unlisten = vi.fn();
  const backend = {
    createSubshell: vi.fn(async () => true),
    onOutput: () => () => {},
    onSubshellExit: () => unlisten,
    close: vi.fn(),
  };
  const session = { id: 's', cwd: '/repo' } as unknown as ShellSession;
  const { terminal, dispose } = acpHandlers(session, backend as unknown as SessionBackend);
  const released = await terminal!.create({ command: 'ls' });
  const left = await terminal!.create({ command: 'npm', args: ['run', 'dev'] });
  await terminal!.release(released);
  backend.close.mockClear();
  dispose!();
  expect(backend.close.mock.calls).toEqual([[left]]);
  expect(unlisten).toHaveBeenCalledOnce();
});
