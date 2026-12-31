import { describe, expect, it } from 'vitest';
import { mergeMirrorSessions } from './useShellSessions';
import { shownTab, type ShellSession } from '../types';

const session = (id: string, over: Partial<ShellSession> = {}): ShellSession => ({
  id,
  workspaceId: 'w1',
  name: id,
  topic: '',
  summary: '',
  tasks: [],
  progress: 0,
  output: '',
  cwd: '/repo',
  ...over,
});

const repo = { root: '/repo', name: 'repo', branch: 'main', ahead: 0, behind: 0, dirty: false, untracked: 0, remoteBranchMissing: false };

describe('mergeMirrorSessions', () => {
  it('keeps a locally probed repo across mirror reloads', () => {
    const prev = [session('s1', { repo })];
    const fresh = [session('s1')];
    expect(mergeMirrorSessions(prev, fresh)[0].repo).toBe(repo);
  });

  it('drops the repo when the session cwd moved', () => {
    const prev = [session('s1', { repo })];
    const fresh = [session('s1', { cwd: '/elsewhere' })];
    expect(mergeMirrorSessions(prev, fresh)[0].repo).toBeUndefined();
  });

  it('lets mirror data win when it carries a repo', () => {
    const other = { ...repo, branch: 'other' };
    const prev = [session('s1', { repo })];
    const fresh = [session('s1', { repo: other })];
    expect(mergeMirrorSessions(prev, fresh)[0].repo).toBe(other);
  });

  it('keeps locally derived runtime state across mirror reloads', () => {
    const prev = [
      session('s1', {
        output: 'retained pty text',
        tasks: [{ id: 't1', title: 'do it', done: false }],
        progress: 42,
        summary: 'agent summary',
        topic: 'investigate',
        agentInput: 'devin',
        activeTab: 'sh-1',
      }),
    ];
    const fresh = [session('s1')];
    const merged = mergeMirrorSessions(prev, fresh)[0];
    expect(merged.output).toBe('retained pty text');
    expect(merged.tasks).toHaveLength(1);
    expect(merged.progress).toBe(42);
    expect(merged.summary).toBe('agent summary');
    expect(merged.topic).toBe('investigate');
    expect(merged.agentInput).toBe('devin');
    expect(merged.activeTab).toBe('sh-1');
  });

  it('keeps a sub-shell the computer is still opening, until it lists it', () => {
    const tab = { id: 'sh-9', path: '', kind: 'shell' as const, command: 'make' };
    const prev = [session('s1', { editors: [{ ...tab, pending: true }], activeTab: 'sh-9' })];
    const waiting = mergeMirrorSessions(prev, [session('s1')]);
    expect(waiting[0].editors).toEqual([{ ...tab, pending: true }]);
    expect(shownTab(waiting[0])).toBe('sh-9');
    const listed = mergeMirrorSessions(waiting, [session('s1', { editors: [tab] })]);
    expect(listed[0].editors).toEqual([tab]);
    expect(mergeMirrorSessions(listed, [session('s1')])[0].editors).toBeUndefined();
  });

  it('keeps tabs opened on this device; sub-shells follow the mirror', () => {
    const file = { id: 'ed-1', path: '/repo/a.ts', kind: 'editor' as const };
    const view = { id: 'br-1', path: '/repo', kind: 'browser' as const };
    const shell = (id: string, label: string) => ({ id, path: id, kind: 'shell' as const, label });
    const prev = [session('s1', { editors: [shell('sh-1', 'old'), file, shell('sh-2', 'closed'), view], activeTab: 'br-1' })];
    const fresh = [session('s1', { editors: [shell('sh-1', 'renamed'), shell('sh-3', 'new')] })];
    const merged = mergeMirrorSessions(prev, fresh)[0];
    expect(merged.editors).toEqual([shell('sh-1', 'renamed'), shell('sh-3', 'new'), file, view]);
    expect(shownTab(merged)).toBe('br-1');
  });

  it('shows the terminal when the active sub-shell was closed on the other side', () => {
    const prev = [session('s1', { editors: [{ id: 'sh-1', path: 'sh-1', kind: 'shell' }], activeTab: 'sh-1' })];
    expect(shownTab(prev[0])).toBe('sh-1');
    expect(shownTab(mergeMirrorSessions(prev, [session('s1', { editors: [] })])[0])).toBe('shell');
  });

  it('keeps the authority-owned fields from the mirror', () => {
    const prev = [
      session('s1', { name: 'old', status: 'idle', process: 'zsh', cwd: '/a' }),
    ];
    const fresh = [
      session('s1', { name: 'new', status: 'running', process: 'devin', cwd: '/b' }),
    ];
    const merged = mergeMirrorSessions(prev, fresh)[0];
    expect(merged.name).toBe('new');
    expect(merged.status).toBe('running');
    expect(merged.process).toBe('devin');
    expect(merged.cwd).toBe('/b');
  });

  it('merges pluginState — mirror keys win, device-local keys survive', () => {
    const prev = [
      session('s1', {
        pluginState: {
          'dev-workflow': { state: 'review', banner: { level: 'info' } },
          'local-only': { a: 1 },
        },
      }),
    ];
    const fresh = [
      session('s1', {
        pluginState: { 'dev-workflow': { state: 'verdict' } },
      }),
    ];
    const merged = mergeMirrorSessions(prev, fresh)[0].pluginState as Record<
      string,
      Record<string, unknown>
    >;
    expect(merged['dev-workflow'].state).toBe('verdict');
    expect(merged['dev-workflow'].banner).toEqual({ level: 'info' });
    expect(merged['local-only'].a).toBe(1);
  });

  it('drops device-local sessions — they live in the Local context, not the mirror', () => {
    // A selected remote is a context, not a merge: while mirroring kado
    // the panel shows exactly kado's model. The phone's own sessions live
    // in the local state store and reappear when Local is selected.
    const prev = [
      session('local1'),
      session('mirror1', { remote: { hostId: 'h1', name: 'desk' } }),
    ];
    const fresh = [session('mirror1', { remote: { hostId: 'h1', name: 'desk' } })];
    const merged = mergeMirrorSessions(prev, fresh);
    expect(merged.map((s) => s.id)).toEqual(['mirror1']);
  });

  it('still drops mirror-stamped sessions the replica removed', () => {
    const prev = [
      session('local1'),
      session('gone1', { remote: { hostId: 'h1' } }),
      session('mirror1', { remote: { hostId: 'h1' } }),
    ];
    const fresh = [session('mirror1', { remote: { hostId: 'h1' } })];
    const merged = mergeMirrorSessions(prev, fresh);
    expect(merged.map((s) => s.id)).toEqual(['mirror1']);
  });

  it('drops unstamped sessions on a pure viewer (no local backend)', () => {
    // mirrorHostId unset: nothing here is device-owned — stale sessions go.
    const prev = [session('s1'), session('s2')];
    const fresh = [session('s1')];
    expect(mergeMirrorSessions(prev, fresh).map((s) => s.id)).toEqual(['s1']);
  });

  it('drops sessions stamped to a different remote — the context shows only the selected model', () => {
    // While mirroring kado you see what a user at kado sees; a session
    // routed to another host is a local-model row and reappears under
    // Local, not inside this remote's mirror.
    const prev = [
      session('r1', { remote: { hostId: 'other-host' } }),
      session('m1', { remote: { hostId: 'h1' } }),
    ];
    const fresh = [session('m1', { remote: { hostId: 'h1' } })];
    expect(mergeMirrorSessions(prev, fresh).map((s) => s.id)).toEqual(['m1']);
  });
});
