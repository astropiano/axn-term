import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { useMemo, type ReactNode } from 'react';
import type {
  PtySpawnOptions,
  SessionBackend,
  SubshellSpawnOptions,
  Unsubscribe,
} from '@axn-term/session-backend';
import { KeycloakContext, type KeycloakContextValue } from '../app/KeycloakContext';
import { isNative } from './native';

/**
 * Local on-device PTYs — the "work on this machine" role of the phone.
 * PtyPlugin (android/…/PtyPlugin.java + pty.c) forks /system/bin/sh on a
 * real pty in the app sandbox; output/exit stream back as events.
 * Android only — iOS forbids fork/exec, so `localBackend()` returns null
 * there and the app stays a pure client.
 */
interface LocalPtyPlugin {
  start(o: {
    id: string;
    cols: number;
    rows: number;
    shell?: string;
    command?: string;
    cwd?: string;
  }): Promise<{ ok: boolean }>;
  write(o: { id: string; data: string }): Promise<void>;
  resize(o: { id: string; cols: number; rows: number }): Promise<void>;
  kill(o: { id: string }): Promise<void>;
  exec(o: { command: string; cwd?: string }): Promise<{ stdout: string; stderr: string; code: number }>;
  addListener(
    event: 'data',
    cb: (e: { id: string; data: string }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: 'exit',
    cb: (e: { id: string; code: number }) => void,
  ): Promise<PluginListenerHandle>;
}

// Registered unconditionally — in a plain browser registerPlugin returns
// an unimplemented stub that only rejects on call; the `hasLocalShell`
// gate below is what actually decides whether sessions can spawn.
const Pty = isNative ? registerPlugin<LocalPtyPlugin>('LocalPty') : null;

/** True on platforms that can spawn a local shell (Android for now). */
export const hasLocalShell = Pty !== null && Capacitor.getPlatform() === 'android';

const b64encode = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

const b64decode = (s: string): Uint8Array =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const encoder = new TextEncoder();

/**
 * `SessionBackend` over on-device PTYs. Sessions are plain `/system/bin/sh`
 * in the app's sandbox — no fs ops (the sandbox has nothing worth
 * browsing), `exec` works for `axn-*` tooling that probes the environment.
 */
export class LocalPtyBackend implements SessionBackend {
  // Sessions run on this device — a dropped path would be valid inside
  // them (Android has no file drops today, but the semantic is true).
  readonly localFiles = true;

  private output = new Map<string, Set<(d: Uint8Array) => void>>();
  private anyOutput = new Set<(id: string, d: Uint8Array) => void>();
  private sessionExit = new Set<(id: string) => void>();
  private subshellExit = new Set<(id: string, code: number | null) => void>();
  /** Ids spawned via createSubshell — their exit is a sub-shell exit. */
  private subshells = new Set<string>();
  private ready: Promise<void>;

  constructor(private plugin: LocalPtyPlugin) {
    this.ready = Promise.all([
      plugin.addListener('data', (e) => {
        const bytes = b64decode(e.data);
        for (const cb of this.output.get(e.id) ?? []) cb(bytes);
        for (const cb of this.anyOutput) cb(e.id, bytes);
      }),
      plugin.addListener('exit', (e) => {
        this.output.delete(e.id);
        if (this.subshells.delete(e.id)) {
          for (const cb of this.subshellExit) cb(e.id, e.code >= 0 ? e.code : null);
        } else {
          for (const cb of this.sessionExit) cb(e.id);
        }
      }),
    ]).then(() => undefined);
  }

  private spawn(id: string, opts: PtySpawnOptions & { command?: string }): Promise<boolean> {
    return this.ready.then(() =>
      this.plugin
        .start({ id, cols: opts.cols, rows: opts.rows, shell: opts.shell, command: opts.command, cwd: opts.cwd })
        .then(() => true),
    );
  }

  createSession(sessionId: string, opts: PtySpawnOptions): Promise<boolean> {
    return this.spawn(sessionId, opts);
  }

  createSubshell(ptyId: string, opts: SubshellSpawnOptions): Promise<boolean> {
    this.subshells.add(ptyId);
    return this.spawn(ptyId, opts);
  }

  setSubshellParent(subshellId: string, parentId: string | null): void {
    // Promotion detaches a tab from its session — it becomes a main PTY,
    // so its exit is a session exit, not a sub-shell exit.
    if (parentId === null) this.subshells.delete(subshellId);
    else this.subshells.add(subshellId);
  }

  write(sessionId: string, data: string): void {
    void this.plugin.write({ id: sessionId, data: b64encode(encoder.encode(data)) }).catch(() => {});
  }

  resize(sessionId: string, cols: number, rows: number): void {
    void this.plugin.resize({ id: sessionId, cols, rows }).catch(() => {});
  }

  close(sessionId: string): void {
    void this.plugin.kill({ id: sessionId }).catch(() => {});
  }

  onOutput(sessionId: string, cb: (data: Uint8Array) => void): Unsubscribe {
    let set = this.output.get(sessionId);
    if (!set) this.output.set(sessionId, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  onAnyOutput(cb: (sessionId: string, data: Uint8Array) => void): Unsubscribe {
    this.anyOutput.add(cb);
    return () => this.anyOutput.delete(cb);
  }

  onSessionExit(cb: (ptyId: string) => void): Unsubscribe {
    this.sessionExit.add(cb);
    return () => this.sessionExit.delete(cb);
  }

  onSubshellExit(cb: (ptyId: string, exitCode: number | null) => void): Unsubscribe {
    this.subshellExit.add(cb);
    return () => this.subshellExit.delete(cb);
  }

  getDefaultShell(): Promise<string> {
    return Promise.resolve('/system/bin/sh');
  }

  getShells(): Promise<string[]> {
    return Promise.resolve(['/system/bin/sh']);
  }

  /** `sh -c` in the sandbox — for `axn-*` probes (resolveProcess etc.). */
  async exec(_sessionId: string, command: string, cwd?: string): Promise<string> {
    const res = await this.plugin.exec({ command, cwd });
    if (res.code !== 0) throw new Error(res.stderr || `exit ${res.code}`);
    return res.stdout.trim();
  }

  async resolveProcess(_sessionId: string, names: string[]): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const name of names) {
      try {
        const res = await this.plugin.exec({ command: `command -v ${name}` });
        out[name] = res.code === 0 && res.stdout.trim().length > 0;
      } catch {
        out[name] = false;
      }
    }
    return out;
  }
}

/** The local backend on Android; null elsewhere (iOS, plain browser). */
export function localBackend(): LocalPtyBackend | null {
  return Pty ? new LocalPtyBackend(Pty) : null;
}

/**
 * No-server mode — "Work locally" on the connect screen. Sessions are
 * real but on-device only; there is no account and nothing to sign in
 * to. `updateToken` resolves undefined, which every consumer already
 * treats as "anonymous".
 */
export function LocalAuthProvider({ children }: { children: ReactNode }) {
  const value = useMemo<KeycloakContextValue>(
    () => ({
      authenticated: true,
      token: null,
      username: null,
      login: () => {},
      updateToken: () => Promise.resolve(undefined),
    }),
    [],
  );
  return <KeycloakContext.Provider value={value}>{children}</KeycloakContext.Provider>;
}
