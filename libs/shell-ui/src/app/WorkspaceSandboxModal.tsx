import { useEffect, useRef, useState } from 'react';
import { Trans } from '@lingui/react/macro';
import type { Workspace } from '../types';
import { surfaceRef } from '../motion';

/**
 * "Sandbox container…" from the workspace context menu: the `docker exec`
 * target the workspace's sessions spawn into, overriding the host's
 * configured `sandbox.container`. The container is user-managed (axn-term
 * execs into it; it never creates one), so the name is not validated — a
 * missing container surfaces as a failed session spawn.
 */
export function WorkspaceSandboxModal({
  workspace,
  onSave,
  onCancel,
}: {
  workspace: Workspace;
  /** Trimmed input; '' clears the override (sessions use the host default). */
  onSave: (container: string) => void;
  onCancel: () => void;
}) {
  const [container, setContainer] = useState(workspace.sandbox?.container ?? '');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const save = () => onSave(container.trim());

  return (
    <div ref={surfaceRef('dialog')} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="w-96 max-w-[90vw] rounded border border-[var(--border)] bg-[var(--surface)] p-4 shadow-lg">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-[var(--text-primary)]">
          <Trans>Sandbox container</Trans>
        </h2>
        <p className="mb-3 text-xs text-[var(--text-secondary)]">
          <Trans>
            Sessions in “{workspace.name}” run inside this docker container. Leave empty for the
            host’s configured default.
          </Trans>
        </p>
        <input
          ref={inputRef}
          type="text"
          value={container}
          onChange={(e) => setContainer(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
          }}
          placeholder="axn-sbx"
          className="mb-3 w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded border border-[var(--border)] bg-[var(--bg)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
          >
            <Trans>Cancel</Trans>
          </button>
          <button
            type="button"
            onClick={save}
            className="rounded bg-[var(--accent)] px-3 py-1.5 text-xs text-[var(--text-inverted)] hover:opacity-90"
          >
            <Trans>Save</Trans>
          </button>
        </div>
      </div>
    </div>
  );
}
