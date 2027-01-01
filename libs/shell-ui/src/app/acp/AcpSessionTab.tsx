import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { SessionBackend } from '@axn-term/session-backend';
import type { EditorTab, ShellSession, Task } from '../../types';
import type { PlanEntry } from './types';
import { AcpChat, acpChatFor } from './acpChat';
import { acpHandlers } from './acpHandlers';
import { AcpChatView } from './AcpChatView';
import { Trans, useLingui } from '@lingui/react/macro';
import { dialogButtonClass } from '../chromeStyles';
import { classifySpawnError } from './spawnError';

const noSubscription = () => () => {};

/** ACP plan entries → the tab's `Task[]` + done-share badge. */
export function planToTasks(entries: PlanEntry[]): { tasks: Task[]; progress: number } {
  const tasks: Task[] = entries.map((e, i) => ({
    id: `acp-${i}`,
    title: e.content,
    done: e.status === 'completed',
  }));
  const progress = tasks.length
    ? Math.round((tasks.filter((t) => t.done).length / tasks.length) * 100)
    : 0;
  return { tasks, progress };
}

/**
 * A `kind: 'acp'` session tab: starts the tab's `AcpChat` (the agent
 * process, through `backend.spawnProcess`) on first show, hosts `AcpChatView`, and maps ACP state onto the
 * shared tab chrome — turn lifecycle → `hookStatus`, pending permission →
 * `hookAttention` (rolls into session attention + OS notify), plan →
 * `tasks`/`progress`, and the assigned ACP session id → `acpSessionId` so the
 * next app start resumes via `session/load`.
 */
export function AcpSessionTab({
  session,
  tab,
  backend,
  isVisible,
  focusId,
  onUpdateTab,
  notify,
  onAxnCommand,
}: {
  session: ShellSession;
  tab: EditorTab;
  backend: SessionBackend;
  isVisible: boolean;
  focusId?: string;
  onUpdateTab?: (patch: Partial<EditorTab>) => void;
  notify?: (title: string, message?: string) => void;
  /** `/axn-*` composer lines → axn-term command dispatch. */
  onAxnCommand?: (line: string) => Promise<string | false | undefined>;
}) {
  const { t } = useLingui();
  const [chat, setChat] = useState<AcpChat | null>(null);
  const latest = useRef({ tab, sessionName: session.name, onUpdateTab, notify });
  latest.current = { tab, sessionName: session.name, onUpdateTab, notify };
  const visibleRef = useRef(isVisible);
  const command = tab.acpCommand ?? [];
  const problem = !backend.spawnProcess
    ? 'agent chat needs a process backend — not supported in this environment yet'
    : command.length === 0
      ? 'no agent command configured for this tab'
      : null;

  // The chat outlives this view: ShellApp ends it when the tab is gone. The
  // callbacks of the last view stay in use while another session is shown.
  useEffect(() => {
    if (problem) {
      setChat(null);
      return;
    }
    const next = acpChatFor(tab.id, command, () => {
      // Left from an agent that ended with its window.
      latest.current.onUpdateTab?.({ hookStatus: undefined, hookAttention: null });
      const cwd = tab.cwd ?? session.cwd;
      return new AcpChat(() => backend.spawnProcess!(command[0], command.slice(1), cwd), {
        cwd,
        resumeSessionId: tab.acpSessionId,
        handlers: acpHandlers(session, backend),
      });
    });
    next.host = {
      onSessionId: (id) => {
        if (latest.current.tab.acpSessionId !== id) latest.current.onUpdateTab?.({ acpSessionId: id });
      },
      onTurn: (status) => latest.current.onUpdateTab?.({ hookStatus: status }),
      onPlan: (entries) => {
        const { tasks, progress } = planToTasks(entries);
        latest.current.onUpdateTab?.({ tasks, progress });
      },
      onAttention: (attention) => {
        latest.current.onUpdateTab?.({ hookAttention: attention });
        if (attention && !visibleRef.current) {
          const { sessionName, tab: { label }, notify: show } = latest.current;
          show?.(`${sessionName} · ${label ?? 'agent'}`, attention.message);
        }
      },
    };
    setChat(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.acpCommand, backend]);

  useEffect(() => {
    visibleRef.current = isVisible;
    return () => {
      visibleRef.current = false;
    };
  }, [isVisible]);

  const spawnError = useSyncExternalStore(
    chat?.subscribe ?? noSubscription,
    () => chat?.getState().spawnError,
  );

  const spawnMessage = (command: string, raw: string) => {
    switch (classifySpawnError(raw)) {
      case 'not-found':
        return t`Agent command "${command}" was not found. Install it, or fix the acpAgents command in Settings → plugins.`;
      case 'permission-denied':
        return t`Permission denied running agent command "${command}". Make it executable, or fix the acpAgents command in Settings → plugins.`;
      default:
        return t`Could not start agent command "${command}".`;
    }
  };

  return chat && spawnError === undefined ? (
    <AcpChatView key={tab.id} chat={chat} focusId={focusId} onAxnCommand={onAxnCommand} />
  ) : (
    <div className="flex h-full items-center justify-center p-4 text-sm text-[var(--text-secondary)]">
      {spawnError !== undefined ? (
        <div className="flex max-w-lg flex-col items-center gap-1.5 text-center">
          <div className="text-[var(--text-primary)]">{spawnMessage(command[0], spawnError)}</div>
          <div className="font-mono text-[11px] break-all text-[var(--text-secondary)] opacity-80">
            {spawnError}
          </div>
          <button type="button" onClick={() => chat?.restart()} className={dialogButtonClass}>
            <Trans>Restart agent</Trans>
          </button>
        </div>
      ) : (
        (problem ?? 'starting agent…')
      )}
    </div>
  );
}
