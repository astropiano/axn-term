import { describe, expect, it } from 'vitest';
import { RoutingBackend } from './RoutingBackend';
import type { PtySpawnOptions, SessionBackend, Unsubscribe } from './types';

function stubBackend(tag: string): SessionBackend & { calls: string[] } {
  const calls: string[] = [];
  const listeners = new Map<string, Set<(d: Uint8Array) => void>>();
  return {
    calls,
    createSession(id: string, _opts: PtySpawnOptions) {
      calls.push(`${tag}:create:${id}`);
      return Promise.resolve(true);
    },
    write(id: string, data: string) {
      calls.push(`${tag}:write:${id}:${data}`);
    },
    resize(id: string) {
      calls.push(`${tag}:resize:${id}`);
    },
    close(id: string) {
      calls.push(`${tag}:close:${id}`);
    },
    onOutput(id: string, cb: (d: Uint8Array) => void): Unsubscribe {
      let set = listeners.get(id);
      if (!set) listeners.set(id, (set = new Set()));
      set.add(cb);
      return () => set.delete(cb);
    },
    createSubshell(id: string, opts: { parentId: string }) {
      calls.push(`${tag}:subshell:${id}:${opts.parentId}`);
      return Promise.resolve(true);
    },
    emit(id: string, data: Uint8Array) {
      listeners.get(id)?.forEach((cb) => cb(data));
    },
  } as unknown as SessionBackend & { calls: string[] };
}

const OPTS: PtySpawnOptions = { cols: 80, rows: 24 };

describe('RoutingBackend', () => {
  it('routes unrouted ids to the local backend', async () => {
    const local = stubBackend('local');
    const mux = new RoutingBackend(local);
    await mux.createSession('a', OPTS);
    mux.write('a', 'x');
    expect(local.calls).toEqual(['local:create:a', 'local:write:a:x']);
  });

  it('routes resolved ids to the remote backend', async () => {
    const local = stubBackend('local');
    const remote = stubBackend('remote');
    const mux = new RoutingBackend(local);
    mux.resolve = (id) => (id.startsWith('remote-') ? remote : undefined);
    await mux.createSession('remote-1', OPTS);
    await mux.createSession('local-1', OPTS);
    mux.write('remote-1', 'hi');
    mux.write('local-1', 'hi');
    expect(remote.calls).toEqual(['remote:create:remote-1', 'remote:write:remote-1:hi']);
    expect(local.calls).toEqual(['local:create:local-1', 'local:write:local-1:hi']);
  });

  it('re-resolves each call — a late-registered backend is picked up', async () => {
    const local = stubBackend('local');
    const remote = stubBackend('remote');
    const mux = new RoutingBackend(local);
    let paired = false;
    mux.resolve = () => (paired ? remote : undefined);
    await mux.createSession('s1', OPTS); // falls to local
    paired = true;
    mux.write('s1', 'x'); // now remote
    expect(local.calls).toEqual(['local:create:s1']);
    expect(remote.calls).toEqual(['remote:write:s1:x']);
  });

  it('sub-shells inherit their parent route and bind eagerly', async () => {
    const local = stubBackend('local');
    const remote = stubBackend('remote');
    const mux = new RoutingBackend(local);
    // Parent bound to remote via resolver; the new id is not yet in the
    // session state (resolver can't see it) — the parent's route must win.
    mux.resolve = (id) => (id === 'remote-pty' ? remote : undefined);
    await mux.createSubshell!('sub-1', { parentId: 'remote-pty', cols: 80, rows: 24 });
    mux.write('sub-1', 'y');
    expect(remote.calls).toEqual(['remote:subshell:sub-1:remote-pty', 'remote:write:sub-1:y']);
    expect(local.calls).toEqual([]);
  });

  it('releasePty exists and routes even when local lacks it', () => {
    const local = stubBackend('local'); // no releasePty — like tauri/Android local
    const released: string[] = [];
    const remote = stubBackend('remote');
    remote.releasePty = (id) => released.push(id);
    const mux = new RoutingBackend(local);
    mux.resolve = (id) => (id === 'remote-pty' ? remote : undefined);
    // The viewport-claim release must reach the remote or its claim pins
    // the host's geometry after the viewer switches sessions.
    expect(mux.releasePty).toBeDefined();
    mux.releasePty!('remote-pty');
    mux.releasePty!('local-pty'); // resolves to local — no-op, no throw
    expect(released).toEqual(['remote-pty']);
  });

  it('offers what a joined remote can do, and says so for sessions that cannot', async () => {
    const local = stubBackend('local'); // the phone's own shells: no files
    const remote = stubBackend('remote');
    remote.readFile = async (_id, path) => ({ ok: true, contents: path });
    remote.listDir = async () => [];
    remote.pause = (id) => void remote.calls.push(`pause:${id}`);
    const mux = new RoutingBackend(local);
    mux.resolve = (id) => (id === 'remote-pty' ? remote : undefined);
    expect(mux.readFile).toBeUndefined();
    mux.addRemote(remote);
    expect(await mux.readFile!('remote-pty', '/etc/hosts')).toEqual({ ok: true, contents: '/etc/hosts' });
    expect(await mux.readFile!('local-pty', '/etc/hosts')).toMatchObject({ ok: false });
    await expect(mux.listDir!('local-pty', '/')).rejects.toThrow('not available');
    mux.pause!('remote-pty');
    mux.pause!('local-pty');
    expect(remote.calls).toEqual(['pause:remote-pty']);
    expect(mux.getCwd).toBeUndefined(); // neither has it
  });

  it('keeps a method the session layer wrapped when a remote joins', () => {
    const local = stubBackend('local');
    local.getCwd = async () => '/local';
    const mux = new RoutingBackend(local);
    const wrapped = (mux.getCwd = async () => '/wrapped');
    const remote = stubBackend('remote');
    remote.getCwd = async () => '/remote';
    mux.addRemote(remote);
    expect(mux.getCwd).toBe(wrapped);
  });

  it('close clears the explicit route and hits the bound backend', async () => {
    const local = stubBackend('local');
    const remote = stubBackend('remote');
    const mux = new RoutingBackend(local);
    mux.resolve = () => remote;
    await mux.createSession('s', OPTS);
    mux.close('s');
    mux.resolve = undefined;
    mux.write('s', 'after-close'); // route cleared → local
    expect(remote.calls).toEqual(['remote:create:s', 'remote:close:s']);
    expect(local.calls).toEqual(['local:write:s:after-close']);
  });

  it('broadcast events fan in across local and remotes', () => {
    const mk = (tag: string) => {
      const b = stubBackend(tag) as unknown as SessionBackend & {
        fireExit: (id: string) => void;
      };
      const cbs = new Set<(id: string) => void>();
      b.onSessionExit = (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      };
      b.fireExit = (id) => cbs.forEach((cb) => cb(id));
      return b;
    };
    const local = mk('local');
    const remote = mk('remote');
    const mux = new RoutingBackend(local);
    mux.addRemote(remote);
    const seen: string[] = [];
    mux.onSessionExit!((id) => seen.push(id));
    local.fireExit('l1');
    remote.fireExit('r1');
    expect(seen).toEqual(['l1', 'r1']);
  });

  it('defunctBackend emits its line and never spawns', async () => {
    const { defunctBackend } = await import('./RoutingBackend');
    const b = defunctBackend('gone');
    const out: Uint8Array[] = [];
    b.onOutput('s', (d) => out.push(d));
    expect(await b.createSession('s', OPTS)).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(new TextDecoder().decode(out[0])).toContain('gone');
  });
});
