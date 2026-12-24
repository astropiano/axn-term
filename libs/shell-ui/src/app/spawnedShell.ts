import type { SessionBackend } from '@axn-term/session-backend';
import type { ShellSession } from '../types';

/**
 * Record which shell a just-spawned session actually runs. `session.shell`
 * is otherwise only set by an explicit "Start session with…" pick — a
 * session created against the default shell stored nothing and a later
 * restore would re-resolve whatever `defaultShell` says *then*. Stamping
 * the resolved value at first spawn makes restore replay the same shell.
 *
 * Skips remote sessions (the host's default wins and a local path is
 * meaningless there) and sessions that already carry an explicit shell —
 * resolution is idempotent, so stamping only what was absent keeps the
 * recorded value equal to what the backend spawned: the configured
 * `defaultShell`, else the backend's resolved default. A configured path
 * that no longer exists is still the right record: `resolve_shell` skips
 * missing paths identically on restore.
 */
export async function stampSpawnedShell(opts: {
  backend: Pick<SessionBackend, 'getDefaultShell'>;
  session: Pick<ShellSession, 'remote' | 'shell'>;
  defaultShell?: string;
  update: (patch: { shell: string }) => void;
}): Promise<void> {
  if (opts.session.remote || opts.session.shell?.trim()) return;
  const shell =
    opts.defaultShell?.trim() ||
    (await opts.backend.getDefaultShell?.().catch(() => undefined))?.trim();
  if (shell) opts.update({ shell });
}
