import type { SessionBackend } from '@axn-term/session-backend';
import { ptyIdOf, type ShellSession } from '../../types';
import type { AcpHandlers, AcpTerminalParams } from './acpClient';
import { shellQuote, shellWord } from '../../shellQuote';
import { isWindows } from '../../platform';

/** Cap the retained terminal output per agent terminal (~1 MB). */
const MAX_TERM_BUFFER = 1_000_000;

/**
 * The line a sub-shell runs (`sh -c`, `cmd /C` on Windows) for a
 * `terminal/create`. Without `args` the command may be a whole shell line.
 */
export function terminalCommandLine(
  { command, args = [], env = [] }: AcpTerminalParams,
  windows = isWindows,
): string {
  const word = (value: string) => {
    if (!windows) return shellWord(value);
    return /^[\w./:\\@=-]+$/.test(value) ? value : `"${value.replace(/"/g, '""')}"`;
  };
  const vars = env
    .filter(({ name }) => /^[A-Za-z_]\w*$/.test(name))
    .map(({ name, value }) =>
      windows ? `set "${name}=${value}"&& ` : `export ${name}=${shellQuote(value)}; `,
    );
  return vars.join('') + (args.length ? [command, ...args].map(word).join(' ') : command);
}

/**
 * ACP agent→client `terminal/*` methods over real backend PTYs: each
 * `terminal/create` spawns an invisible `createSubshell` PTY (no UI tab),
 * `output` drains the accumulated text, `wait_for_exit` resolves on the
 * PTY's exit. The terminal id is the PTY id.
 */
export function acpTerminalHandlers(
  session: ShellSession,
  backend: SessionBackend,
): { terminal: NonNullable<AcpHandlers['terminal']>; dispose(): void } {
  interface Term {
    buf: string;
    exit?: number | null;
    waiters: ((code: number | null) => void)[];
    un?: () => void;
  }
  const terms = new Map<string, Term>();
  let next = 0;
  const decoder = new TextDecoder();
  const onExit = (ptyId: string, code: number | null) => {
    const t = terms.get(ptyId);
    if (!t) return;
    t.exit = code;
    for (const w of t.waiters) w(code);
    t.waiters = [];
  };
  let unlistenExit: (() => void) | undefined;
  const need = (id: string): Term => {
    const t = terms.get(id);
    if (!t) throw new Error(`no such terminal: ${id}`);
    return t;
  };
  const drop = (id: string, t: Term) => {
    t.un?.();
    terms.delete(id);
    backend.close(id);
  };
  const terminal: AcpHandlers['terminal'] = {
    async create({ cwd, ...params }) {
      unlistenExit ??= backend.onSubshellExit?.(onExit);
      const ptyId = `acp-term-${++next}-${crypto.randomUUID().slice(0, 8)}`;
      const t: Term = { buf: '', waiters: [] };
      terms.set(ptyId, t);
      t.un = backend.onOutput(ptyId, (data) => {
        t.buf += decoder.decode(data, { stream: true });
        if (t.buf.length > MAX_TERM_BUFFER) t.buf = t.buf.slice(-MAX_TERM_BUFFER);
      });
      const ok = await backend.createSubshell!(ptyId, {
        parentId: ptyIdOf(session),
        command: terminalCommandLine(params),
        cwd: cwd ?? session.cwd,
        cols: 80,
        rows: 24,
      });
      if (!ok) {
        t.un?.();
        terms.delete(ptyId);
        throw new Error('terminal spawn failed');
      }
      if (!terms.has(ptyId)) {
        backend.close(ptyId);
        throw new Error('the agent ended');
      }
      return ptyId;
    },
    async output(terminalId) {
      const t = need(terminalId);
      return {
        output: t.buf,
        truncated: false,
        ...(t.exit !== undefined ? { exit_status: { exit_code: t.exit } } : {}),
      };
    },
    async kill(terminalId) {
      need(terminalId);
      backend.close(terminalId);
    },
    async release(terminalId) {
      drop(terminalId, need(terminalId));
    },
    async waitForExit(terminalId) {
      const t = need(terminalId);
      if (t.exit !== undefined) return { exit_code: t.exit };
      const code = await new Promise<number | null>((r) => t.waiters.push(r));
      return { exit_code: code };
    },
  };
  return {
    terminal,
    dispose: () => {
      for (const [id, t] of [...terms]) drop(id, t);
      unlistenExit?.();
      unlistenExit = undefined;
    },
  };
}

/**
 * The full `AcpHandlers` for a session: `fs/*` over the backend file port,
 * `terminal/*` over invisible PTYs. Each tier is absent when the backend
 * can't serve it — the client then answers -32601 for those methods.
 */
export function acpHandlers(session: ShellSession, backend: SessionBackend): AcpHandlers {
  const terminals = backend.createSubshell ? acpTerminalHandlers(session, backend) : undefined;
  return {
    fs:
      backend.readFile && backend.writeFile
        ? {
            readTextFile: async (path) => {
              const r = await backend.readFile!(session.id, path);
              if (!r.ok) throw new Error(r.error ?? 'read failed');
              return r.contents ?? '';
            },
            writeTextFile: async (path, contents) => {
              const r = await backend.writeFile!(session.id, path, contents);
              if (!r.ok) throw new Error(r.error ?? 'write failed');
            },
          }
        : undefined,
    ...terminals,
  };
}
