import type { SessionBackend } from '@axn-term/session-backend';
import { splitAnsiTail, stripAnsi } from '../ShellTerminal';
import { foregroundStatusPatch } from '../foregroundStatus';
import { shareSessionBuffer, trackSessionBuffer, writeSessionBuffer } from '../terminalRegistry';
import { createTerminalInput, OSC_REPORT_RAW_WAIT_MS, oscReportTarget, safely } from '../terminalRenderer';
import { ptyIdOf, type ShellSession } from '../types';
import { timeOutput } from './outputStats';
import { everySecond } from './pollClock';
import { setPtyPaused } from './ptyPause';
import { agentInputPluginFor } from './session-plugins/agentHookBridge';
import { processCwdTracksLocation, windowsCwdFromTitle } from './shellTitle';

export interface SessionFeedOptions {
  backend: SessionBackend;
  sessionId: string;
  /** The session's main PTY — a promoted sub-shell has another id. */
  ptyId: string;
  /** The session as it is now; undefined once it is closed. */
  getSession: () => ShellSession | undefined;
  updateSession: (patch: Partial<ShellSession>) => void;
  /** Any output arrived, before it is looked at. */
  onOutput: () => void;
  /** Output as plain text, never with a cut-off escape sequence. */
  onText: (text: string) => void;
  /** The `defaultShell` setting; the backend's own default without it. */
  defaultShell: string | undefined;
  /** Shell name by session id. Outlives the feed, which is re-attached often. */
  shellNames: Map<string, string>;
}

/**
 * Everything a session learns from its PTY, whether or not a view shows it:
 * the headless screen buffer, plain text for plugins, the working directory
 * and the foreground program. Returns the detach function.
 */
export function attachSessionFeed({
  backend,
  sessionId,
  ptyId,
  getSession,
  updateSession,
  onOutput,
  onText,
  defaultShell,
  shellNames,
}: SessionFeedOptions): () => void {
  const offs: (() => void)[] = [];
  // The headless buffer keeps the session's screen current while no
  // view is mounted — plugins read it via getScreenLines, a remount
  // serializes it for the repaint. It also answers terminal queries
  // (ConPTY shells block on the startup cursor-position query); those
  // replies are PTY input like any other, so they go through the same
  // ordered writer rather than a bare backend.write.
  const bufferInput = createTerminalInput(
    (d) => backend.write(ptyId, d),
    backend.writeWhenRaw ? (d) => backend.writeWhenRaw!(ptyId, d, OSC_REPORT_RAW_WAIT_MS) : undefined,
    oscReportTarget(
      backend.getForegroundProcess ? (id) => backend.getForegroundProcess!(id) : undefined,
      ptyId,
    ),
  );
  const bufferTerm = trackSessionBuffer(sessionId, {
    pause: () => setPtyPaused(backend, ptyId, 'buffer', true),
    resume: () => setPtyPaused(backend, ptyId, 'buffer', false),
    write: (d) => bufferInput.send(d),
  });
  const offSize = backend.onPtySize?.(ptyId, (size) => shareSessionBuffer(sessionId, size));
  if (offSize) offs.push(offSize);
  // Windows shells whose prompt we inject with a cwd report (cmd's
  // PROMPT, the PowerShell prompt function): the OSC 0 title is then
  // exactly the working directory — the only live cwd source for
  // PowerShell, whose process cwd never leaves the spawn dir.
  let lastReported: string | undefined;
  const titleSub = bufferTerm.onTitleChange((title) => {
    const session = getSession();
    const reported = session && windowsCwdFromTitle(title, session.shell);
    if (!session || !reported) return;
    lastReported = reported;
    if (reported === session.cwd) return;
    const adopt = () => updateSession({ cwd: reported });
    if (!backend.statPath) return adopt();
    void backend
      .statPath(ptyIdOf(session), '', reported)
      .then((stat) => {
        // Stats of a slow and a fast folder can answer out of order.
        if (stat?.isDir && reported === lastReported) adopt();
      })
      .catch(() => {});
  });
  offs.push(() => titleSub.dispose());
  const decoder = new TextDecoder();
  // PTY chunks split escape sequences mid-way — hold back a trailing
  // incomplete sequence so stripAnsi never leaks `7;file://` /
  // `2;ls` fragments into retained output and plugin hooks.
  let pending = '';
  offs.push(
    backend.onOutput(ptyId, (bytes) =>
      timeOutput('headless', bytes.length, () => {
        onOutput();
        writeSessionBuffer(sessionId, bytes);
        const [complete, tail] = splitAnsiTail(
          pending + decoder.decode(bytes, { stream: true }),
        );
        pending = tail;
        const text = stripAnsi(complete);
        if (text) onText(text);
      }),
    ),
  );

  // cwd + foreground-process polling used to ride each session's
  // hidden view — sessions own it now (background sessions must still
  // track agent exits and where devin actually ran for restore).
  if (backend.getCwd) {
    // In-flight guard: a host slow to answer must not get a new
    // request stacked on every tick.
    let cwdBusy = false;
    const pollCwd = async () => {
      if (cwdBusy) return;
      cwdBusy = true;
      try {
        const current = getSession();
        // PowerShell/pwsh never move their process cwd — the PEB read
        // stays at the spawn dir and would overwrite the title-reported
        // cwd with a stale value. Their title is authoritative.
        if (!current || !processCwdTracksLocation(current.shell)) return;
        const cwd = (await backend.getCwd!(ptyId)) ?? null;
        // A cwd patch is structural — updateSession saves it eagerly.
        if (cwd && cwd !== current.cwd) updateSession({ cwd });
      } catch {
        // ignore
      } finally {
        cwdBusy = false;
      }
    };
    void pollCwd();
    offs.push(everySecond(() => void pollCwd()));
  }
  if (backend.getForegroundProcess) {
    let processBusy = false;
    const pollProcess = async () => {
      if (processBusy) return;
      processBusy = true;
      try {
        const process = (await backend.getForegroundProcess!(ptyId)) ?? null;
        const session = getSession();
        if (!session) return;
        const processName = process?.toLowerCase() ?? '';
        if (!shellNames.has(sessionId)) {
          const resolved =
            defaultShell?.trim() || (await backend.getDefaultShell?.()) || 'sh';
          shellNames.set(
            sessionId,
            resolved.split(/[/\\]/).pop()!.toLowerCase(),
          );
        }
        const isShell =
          !processName || processName === shellNames.get(sessionId);
        const agent = isShell ? undefined : agentInputPluginFor(processName)?.id;
        const processDisplay = isShell ? undefined : (process ?? undefined);
        const patch = foregroundStatusPatch(session, processDisplay);
        if (agent !== session.agentInput) patch.agentInput = agent;
        if (Object.keys(patch).length > 0) updateSession(patch);
      } catch {
        // ignore
      } finally {
        processBusy = false;
      }
    };
    void pollProcess();
    offs.push(everySecond(() => void pollProcess()));
  }
  return () => {
    for (const off of offs) safely('session output listener', off);
  };
}
