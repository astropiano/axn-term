import { useEffect, useRef } from 'react';
import { isMac } from '../platform';
import { Terminal } from '@xterm/xterm';
import type { PtySize } from '@axn-term/session-backend';
import { FitAddon } from '@xterm/addon-fit';
import { useSessionBackend, useShellServices } from '../services';
import { backendFileService } from './fileService';
import { everySecond } from './pollClock';
import { createTabHookWatcher } from './subShellHooks';
import { useSettings } from '../SettingsProvider';
import { getXtermColors, resolveShellFont } from '../themes';
import {
  getScreenLines,
  handleClipboardWrites,
  terminalHasFocus,
  registerTerminal,
  serializeTerminal,
  setPendingReplay,
  takePendingReplay,
  takeReloadReplay,
  registerTerminalElement,
  takePtyKeepAlive,
  unregisterTerminal,
  registerTerminalInput,
  unregisterTerminalInput,
  handleCopyShortcut,
} from '../terminalRegistry';
import { tabTaskPatch } from './subShellTasks';
import { agentInputPluginFor } from './session-plugins/agentHookBridge';
import { createHiddenCommandInput } from './hiddenCommands';
import { createOsc8LeakGuard, createOsc8LinkHandler, OSC8_CLOSE } from '../terminalLinks';
import { applyTerminalRenderer, createTerminalInput, isUserInput, OSC_REPORT_RAW_WAIT_MS, oscReportTarget, refitOnFontLoad, repaintTerminal, safely } from '../terminalRenderer';
import { acquirePty, nudgePtyRedraw } from '../ptyLifetime';
import { createPtyFit, type PtyFit } from '../ptyFit';
import { attachTypedInput } from '../typedInput';
import {
  agentOfProcess,
  captureAgentResume,
  registerSubShellCloser,
  subShellSpawnCommand,
  withLoginShell,
} from './subShellAgents';
import { talkResumeCommand } from './gitReview';
import { isAppChromeShortcut, isAppNavigationShortcut, isReloadShortcut } from './shortcuts';
import type { EditorTab, ShellSession } from '../types';
import { createFlowControl } from '../flowControl';
import { axnLog } from './log';

/** Exited sub-shells whose view was dropped since: they wait for Enter, a new
 *  view must not run their command again by itself. */
const exitedTabs = new Set<string>();

/**
 * A sub-shell sub-view: a child PTY of the session spawned via
 * `create_subshell` — `sh -c <command>` for one-shot commands, or the default
 * shell when `tab.command` is unset. Runs in the session's live cwd. After the
 * child exits the tab holds its output: Enter re-runs, Esc closes the tab.
 */
export function SubShellView({
  session,
  sandboxContainer,
  tab,
  isVisible,
  startSize,
  onSpawned,
  onClose,
  onRename,
  onUpdateTab,
  onEditorRequest,
  onBrowserRequest,
  onPreviewRequest,
  onIdeRequest,
  onSessionCommand,
  onCompleteInput,
  onUserInput,
}: {
  session: ShellSession;
  /** Where the session's shells run (`sandboxContainerOf`). */
  sandboxContainer: string | undefined;
  tab: EditorTab;
  isVisible: boolean;
  /** Start (or re-run) now in this size, also while hidden: another device
   *  asked for the tab. */
  startSize?: PtySize;
  /** The sub-shell runs, or could not be started. */
  onSpawned?: (error?: unknown) => void;
  onClose: () => void;
  /** Rename this tab (`axn-rename`); empty label resets to the default. */
  onRename?: (label: string) => void;
  /** Persist a patch onto this tab (agent tabs store their resumeCommand). */
  onUpdateTab?: (patch: Partial<EditorTab>) => void;
  onEditorRequest?: (sessionId: string, path: string, ptyId?: string) => void;
  onBrowserRequest?: (sessionId: string, path: string, ptyId?: string) => void;
  onPreviewRequest?: (sessionId: string, path: string, ptyId?: string) => void;
  onIdeRequest?: (sessionId: string, path: string, ptyId?: string) => void;
  onSessionCommand?: (
    sessionId: string,
    line: string,
    ptyId?: string,
  ) => string | false | undefined | Promise<string | false | undefined>;
  onCompleteInput?: (sessionId: string, line: string, ptyId?: string) => Promise<string[]>;
  /**
   * Fired on input the user produced (keys, paste, key bar, mouse reports)
   * — never for terminal-generated query replies. Used to clear the
   * session's attention flags once the user engages with it.
   */
  onUserInput?: (sessionId: string) => void;
}) {
  const backend = useSessionBackend();
  const terminalRef = useRef<HTMLDivElement | null>(null);
  const term = useRef<Terminal | null>(null);
  const ptyFit = useRef<PtyFit | null>(null);
  /** The size was given up while hidden. */
  const releasedRef = useRef(false);
  const spawnedRef = useRef(false);
  const exitedRef = useRef(exitedTabs.has(tab.id));
  const spawnRef = useRef<(initial?: boolean) => void>(() => {});
  // Foreground process of this sub-shell's PTY — gates axn-* interception.
  const foregroundRef = useRef<string | null>(null);
  // Agent conversations in this tab (see subShellAgents.ts): the output tail
  // the exit hint is parsed from, a waiter the close-time capture resolves,
  // and whether the app's close is stopping the agent (that exit must not
  // count as the user leaving it).
  const agentTailRef = useRef('');
  const hintWaiterRef = useRef<(() => void) | null>(null);
  const closingRef = useRef(false);
  const shellNameRef = useRef('');
  const isVisibleRef = useRef(isVisible);
  const startSizeRef = useRef(startSize);
  const onSpawnedRef = useRef(onSpawned);
  const onCloseRef = useRef(onClose);
  const onRenameRef = useRef(onRename);
  const onUpdateTabRef = useRef(onUpdateTab);
  const sessionRef = useRef(session);
  const tabRef = useRef(tab);
  const onEditorRequestRef = useRef(onEditorRequest);
  const onBrowserRequestRef = useRef(onBrowserRequest);
  const onPreviewRequestRef = useRef(onPreviewRequest);
  const onIdeRequestRef = useRef(onIdeRequest);
  const onSessionCommandRef = useRef(onSessionCommand);
  const onCompleteInputRef = useRef(onCompleteInput);
  const onUserInputRef = useRef(onUserInput);
  isVisibleRef.current = isVisible;
  startSizeRef.current = startSize;
  onSpawnedRef.current = onSpawned;
  onCloseRef.current = onClose;
  onRenameRef.current = onRename;
  onUpdateTabRef.current = onUpdateTab;
  sessionRef.current = session;
  const sandboxContainerRef = useRef(sandboxContainer);
  sandboxContainerRef.current = sandboxContainer;
  tabRef.current = tab;
  onEditorRequestRef.current = onEditorRequest;
  onBrowserRequestRef.current = onBrowserRequest;
  onPreviewRequestRef.current = onPreviewRequest;
  onIdeRequestRef.current = onIdeRequest;
  onSessionCommandRef.current = onSessionCommand;
  onCompleteInputRef.current = onCompleteInput;
  onUserInputRef.current = onUserInput;
  const { activeTheme, settings } = useSettings();
  const clipboardWritesRef = useRef(settings.terminalClipboardWrites);
  clipboardWritesRef.current = settings.terminalClipboardWrites;
  const { services } = useShellServices();
  const notifyRef = useRef(services.notify);
  notifyRef.current = services.notify;
  // Disposes the active GPU renderer addon when the setting hot-swaps.
  const rendererCleanupRef = useRef<(() => void) | null>(null);
  const rendererMountedRef = useRef(false);

  useEffect(() => {
    if (!terminalRef.current) return;

    const shellFont = resolveShellFont(settings);
    const t = new Terminal({
      ...startSizeRef.current,
      cursorBlink: true,
      fontSize: shellFont.size,
      fontFamily: shellFont.family,
      lineHeight: shellFont.lineHeight,
      allowProposedApi: true,
      // macOS defaults this on: a right-click would replace the selection
      // with the word under the pointer before the context menu's Copy.
      rightClickSelectsWord: false,
      theme: getXtermColors(activeTheme),
      // OSC 8 declared links — xterm's default is confirm()+window.open,
      // dead in a Tauri webview.
      linkHandler: createOsc8LinkHandler({
        open: (uri) => services.openExternal(uri),
      }),
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(terminalRef.current);
    const unregisterElement = registerTerminalElement(terminalRef.current, t);
    // OSC 52: TUIs with their own mouse selection (Claude Code) copy this way.
    // Same gate as the main terminal — only the visible, focused terminal may
    // write the clipboard, and the setting can turn it off.
    const clipboardWrites = handleClipboardWrites(
      t,
      (text) => {
        void Promise.resolve(services.copyText(text)).catch(() => {});
      },
      () => {
        const mode = clipboardWritesRef.current ?? 'focused';
        const ok = mode !== 'off' && isVisibleRef.current === true && terminalHasFocus(t);
        if (!ok) axnLog('info', 'terminal', `OSC 52 clipboard write ignored (${mode === 'off' ? 'disabled in settings' : 'terminal not focused'})`);
        return ok;
      },
    );
    // keyed by the tab id: screen scans (subShellTasks.ts) read this PTY's view
    registerTerminal(tab.id, t);
    // A tab moved in with its session from another window, or the page
    // reloaded with live PTYs: history first.
    const replay = takePendingReplay(tab.id) ?? takeReloadReplay(tab.id);
    if (replay) t.write(replay);
    // App navigation shortcuts must bubble to ShellApp's window listener
    // instead of becoming escape sequences.
    t.attachCustomKeyEventHandler(
      (event) =>
        !handleCopyShortcut(event, t, services.copyText) &&
        !isAppNavigationShortcut(event) &&
        !isReloadShortcut(event) &&
        !isAppChromeShortcut(event, isMac),
    );
    term.current = t;
    // Only a tab on screen has a size to ask for.
    const pushSize = ({ cols, rows }: PtySize) => {
      if (isVisibleRef.current) backend.resize(tab.id, cols, rows);
    };
    const view = createPtyFit({ id: tab.id, ptyId: tab.id, term: t, addon: fit, backend, onFit: pushSize });
    ptyFit.current = view;
    // GPU renderers are demand-driven (see ShellTerminal) — a hidden tab
    // keeps the DOM renderer instead of holding a WebGL context.
    if (isVisibleRef.current) {
      rendererCleanupRef.current = applyTerminalRenderer(
        t,
        settings.terminalRenderer,
      ).dispose;
    }

    const fitWindow = () => {
      if (isVisibleRef.current) view.fit();
    };
    window.addEventListener('resize', fitWindow);
    const stopFontRefit = refitOnFontLoad(t, fitWindow);

    let resizeObserver: ResizeObserver | undefined;
    const termEl = terminalRef.current;
    if ('ResizeObserver' in window && termEl) {
      resizeObserver = new ResizeObserver(fitWindow);
      resizeObserver.observe(termEl);
    }

    let active = true;
    const pty = acquirePty(backend, tab.id, () => {
      const current = tabRef.current;
      return backend.createSubshell?.(current.id, {
        // Parent resolves the cwd — the session's current main PTY, which may
        // be a promoted sub-shell.
        parentId: sessionRef.current.mainPtyId ?? sessionRef.current.id,
        // Agent tabs resume their conversation once the tab has run; the
        // seed `command` only ever runs on the very first spawn.
        command: subShellSpawnCommand(current),
        shell: session.remote
          ? undefined /* host's default shell */
          : settings.defaultShell?.trim() || undefined,
        cwd: current.cwd ?? undefined,
        // Stateless transports need it explicitly (desktop inherits the
        // parent's anyway).
        sandboxContainer: sandboxContainerRef.current,
        ...((!isVisibleRef.current && startSizeRef.current) || view.size()),
      }) ?? Promise.resolve(false);
    });
    const spawn = (initial = false) => {
      exitedRef.current = false;
      exitedTabs.delete(tab.id);
      (initial ? pty.start() : pty.restart()).then(() => {
        if (!active) return;
        onSpawnedRef.current?.();
        // The seed ran at least once — store the fallback resume line so a
        // respawn (restart, Enter re-run) continues the agent conversation
        // even when no session name was captured.
        const spawned = tabRef.current;
        if (spawned.agent && !spawned.resumeCommand) {
          onUpdateTabRef.current?.({ resumeCommand: talkResumeCommand(spawned.agent) });
        }
        // The pre-spawn fit can run before the just-unhidden container is
        // laid out; push the live size once more so the PTY never stays at
        // the clamped 2 cols.
        if (exitedRef.current) return;
        if (isVisibleRef.current) view.fit();
        pushSize(view.size());
      }).catch((e) => {
        if (!active) return;
        exitedRef.current = true;
        onSpawnedRef.current?.(e);
        t.writeln(`\r\nFailed to start sub-shell: ${String(e)}`);
      });
    };
    spawnRef.current = spawn;

    // One ordered writer per PTY: input after an OSC report waits until
    // the report's alive probe settles (DA1 must never overtake it).
    const ptyInput = createTerminalInput(
      (d) => backend.write(tab.id, d),
      backend.writeWhenRaw ? (d) => backend.writeWhenRaw!(tab.id, d, OSC_REPORT_RAW_WAIT_MS) : undefined,
      oscReportTarget(
        backend.getForegroundProcess
          ? (id) => backend.getForegroundProcess!(id)
          : undefined,
        tab.id,
      ),
    );
    // Same hidden-command interception as the main terminal: axn-rename is
    // handled locally (it renames this tab, never the session); all other
    // axn-* commands delegate to the session-level dispatch. Interception is
    // gated on the sub-shell's own foreground process so input typed into a
    // running program (vim, devin, …) is never stolen.
    const hiddenInput = createHiddenCommandInput({
      write: ptyInput.write,
      mode: () => {
        const fg = foregroundRef.current;
        if (!fg) return 'full';
        return agentInputPluginFor(fg) ? 'agent' : 'off';
      },
      onLocalCommand: (line) => {
        const m = /^\s*axn-rename(?:\s+(.*?))?\s*$/.exec(line);
        if (!m) return false;
        // Rename the tab instead of executing anything in the sub-shell
        // (the handler clears the typed line).
        onRenameRef.current?.(m[1]?.trim().replace(/^["']+|["']+$/g, '') ?? '');
        return true;
      },
      onEditorRequest: (path) =>
        onEditorRequestRef.current?.(sessionRef.current.id, path, tab.id),
      onBrowserRequest: (path) =>
        onBrowserRequestRef.current?.(sessionRef.current.id, path, tab.id),
      onPreviewRequest: (path) =>
        onPreviewRequestRef.current?.(sessionRef.current.id, path, tab.id),
      onIdeRequest: (path) =>
        onIdeRequestRef.current?.(sessionRef.current.id, path, tab.id),
      writeDisplay: (d) => term.current?.write(d),
      writeReport: ptyInput.send,
      onSessionCommand: (line) => {
        // `/exit` inside a sub-shell must not reach session-level dispatch:
        // the devin plugin's exit capture is bound to the session's main PTY
        // and would clear the session's remembered name while never seeing
        // this tab's resume line (plugin onOutput gets main-PTY output only).
        if (line.trim() === '/exit') return undefined;
        return onSessionCommandRef.current?.(sessionRef.current.id, line, tab.id);
      },
      onCompleteInput: (line) =>
        onCompleteInputRef.current?.(sessionRef.current.id, line, tab.id) ??
        Promise.resolve([]),
    });
    // Shared input path — the touch key bar sends through this too, so
    // hidden commands, exit-state re-run (Enter) and Esc-to-close all behave
    // exactly like typed input.
    const sendInput = (data: string) => {
      if (isUserInput(data)) onUserInputRef.current?.(sessionRef.current.id);
      if (!exitedRef.current) {
        if (hiddenInput(data)) return;
        ptyInput.send(data);
        return;
      }
      if (data === '\r') {
        t.reset();
        spawn();
      } else if (data === '\x1b') {
        onCloseRef.current?.();
      }
    };
    const typed = attachTypedInput(t, sendInput);
    const inputHandle = typed.input;
    registerTerminalInput(tab.id, inputHandle);

    // Poll the sub-shell's foreground process — hidden commands are only
    // intercepted at a bare shell prompt (same rule as the main terminal).
    let stopFgPoll: (() => void) | undefined;
    // Hook status of an agent running in this tab (subShellHooks.ts). A
    // previous run's non-final status/flag is stale by now.
    if (tabRef.current.hookAttention || (tabRef.current.hookStatus ?? 'completed') !== 'completed') {
      onUpdateTabRef.current?.({ hookStatus: undefined, hookAttention: null });
    }
    const hookWatcher = createTabHookWatcher({
      tabId: tab.id,
      read: (path) => backendFileService(backend, tab.id).readFile(path),
      stat: async (path) => (await backend.statPath?.(tab.id, '/', path)) ?? null,
      stateDir: async () =>
        (await backend.exec?.(tab.id, 'printf %s "${AXN_TERM_STATE_DIR:-$HOME/.axn-term}"'))?.trim() || undefined,
      getTab: () => tabRef.current,
      update: (patch) => {
        const looking = isVisibleRef.current && document.hasFocus();
        // a "needs input" warning while the user watches this tab says nothing new
        if (patch.hookAttention?.level === 'warning' && looking) delete patch.hookAttention;
        if (Object.keys(patch).length === 0) return;
        onUpdateTabRef.current?.(patch);
        if (patch.hookAttention && !looking) {
          const label = tabRef.current.label ?? 'sub-shell';
          notifyRef.current?.(`${sessionRef.current.name} · ${label}`, patch.hookAttention.message);
        }
      },
    });
    if (backend.getForegroundProcess) {
      void backend
        .getDefaultShell?.()
        .then((s) => {
          shellNameRef.current = (s.split(/[/\\]/).pop() ?? s).toLowerCase();
        })
        .catch(() => {});
      stopFgPoll = everySecond(() => {
        void backend
          .getForegroundProcess?.(tab.id)
          .then((p) => {
            const name = p?.toLowerCase() ?? '';
            const isShell = !name || name === shellNameRef.current;
            foregroundRef.current = isShell ? null : p;
            // Track the agent running in this tab: a fresh start forgets the
            // id of an earlier run; an exit the app did not drive means the
            // user left the agent — nothing to resume next time.
            const agent = agentOfProcess(foregroundRef.current);
            const current = tabRef.current;
            if (agent && current.agentActive !== agent) {
              agentTailRef.current = '';
              onUpdateTabRef.current?.({ agentActive: agent, agentResume: undefined });
            } else if (!agent && current.agentActive && !closingRef.current) {
              onUpdateTabRef.current?.({ agentActive: undefined });
            }
            void hookWatcher.tick(foregroundRef.current);
            const tasks = tabTaskPatch(tabRef.current, foregroundRef.current, () =>
              getScreenLines(tab.id),
            );
            if (tasks) onUpdateTabRef.current?.(tasks);
          })
          .catch(() => {});
      });
    }

    // An unclosed OSC 8 hyperlink underlines every subsequent cell; the
    // guard injects a link-closer into the parser once the leak is big
    // enough to be certain it wasn't a merely long legitimate link.
    const outputDecoder = new TextDecoder();
    const osc8Guard = createOsc8LeakGuard(() => t.write(OSC8_CLOSE));
    const flow = createFlowControl(
      () => backend.pause?.(tab.id),
      () => backend.resume?.(tab.id),
    );
    const unlistenOut = backend.onOutput(tab.id, (data) => {
      t.write(data, flow.track(data.length));
      const text = outputDecoder.decode(data, { stream: true });
      osc8Guard(text);
      // Capture the agent's exit hint (exact conversation id/name): a talk
      // tab stores it as its resumeCommand, a plain tab as agentResume.
      const current = tabRef.current;
      const agent =
        current.agent === 'claude' || current.agent === 'devin'
          ? current.agent
          : current.agentActive ?? agentOfProcess(foregroundRef.current);
      if (!agent) return;
      agentTailRef.current = (agentTailRef.current + text).slice(-16_384);
      const resume = captureAgentResume(agent, agentTailRef.current);
      if (!resume) return;
      if (current.agent === agent) {
        const resumeCommand = withLoginShell(resume);
        if (current.resumeCommand !== resumeCommand) onUpdateTabRef.current?.({ resumeCommand });
      } else if (current.agentResume !== resume) {
        onUpdateTabRef.current?.({ agentResume: resume });
      }
      hintWaiterRef.current?.();
    });
    // On app close, stop a running agent gracefully so it prints its resume
    // hint — the same Ctrl-C pairs the claude/devin plugins send to the main
    // shell — and keep agentActive so the next start resumes it.
    const unregisterCloser = registerSubShellCloser(tab.id, async () => {
      if (!agentOfProcess(foregroundRef.current)) return;
      closingRef.current = true;
      const hint = new Promise<void>((resolve) => {
        hintWaiterRef.current = resolve;
      });
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let round = 0; round < 2; round++) {
        await backend.write(tab.id, '\x03');
        await pause(250);
        await backend.write(tab.id, '\x03');
        if ((await Promise.race([hint.then(() => true), pause(1_500).then(() => false)])) === true) break;
      }
      await Promise.race([hint, pause(2_000)]);
      hintWaiterRef.current = null;
    });
    const unlistenExit = backend.onSubshellExit?.((ptyId, exitCode) => {
      if (ptyId !== tab.id) return;
      exitedRef.current = true;
      exitedTabs.add(tab.id);
      t.writeln(
        `\r\n\x1b[2m[process exited${exitCode != null ? ` (${exitCode})` : ''} — Enter to re-run, Esc to close]\x1b[0m`,
      );
    });

    // A StrictMode replay retains the lazy-start flag, so the replacement
    // view must attach its completion handler to the shared pending spawn.
    if (spawnedRef.current && !exitedRef.current) spawn(true);

    return () => {
      active = false;
      // Each step is guarded: closing a tab must never take the app down, and
      // one failing disposal must not skip the rest (the PTY release above all).
      safely('sub-shell output listener', () => unlistenOut?.());
      safely('sub-shell flow control', () => flow.dispose());
      safely('sub-shell agent closer', () => unregisterCloser());
      // The session outlives this view: stash the serialized screen so the
      // next mount repaints it (sessions mount plugin-style — only the
      // selected one — so a session switch drops every tab view).
      safely('sub-shell screen stash', () => {
        void serializeTerminal(tab.id).then((data) => {
          if (data) setPendingReplay(tab.id, data);
        });
      });
      unregisterElement();
      safely('OSC 52 handler', () => clipboardWrites.dispose());
      unregisterTerminal(tab.id, t);
      safely('sub-shell exit listener', () => unlistenExit?.());
      stopFgPoll?.();
      safely('sub-shell input listener', () => typed.dispose());
      safely('sub-shell size listener', () => view.dispose());
      window.removeEventListener('resize', fitWindow);
      stopFontRefit();
      resizeObserver?.disconnect();
      // Keep-alive PTYs survive the unmount: a promoted sub-shell becomes the
      // session's main view, a demoted main re-shows here, and "turn into
      // workspace" tabs reattach as standalone sessions.
      const keepAlive = takePtyKeepAlive(tab.id);
      safely('sub-shell PTY release', () => pty.release(keepAlive));
      if (!keepAlive) safely('sub-shell size release', () => backend.releasePty?.(tab.id, { keepOutput: true }));
      // Dispose the renderer addon first: disposing an xterm with a live
      // WebGL addon can throw.
      safely('sub-shell renderer', () => rendererCleanupRef.current?.());
      rendererCleanupRef.current = null;
      unregisterTerminalInput(tab.id, inputHandle);
      safely('sub-shell terminal', () => t.dispose());
      term.current = null;
      ptyFit.current = null;
    };
  }, [tab.id, session.id, tab.command]);

  useEffect(() => {
    if (!term.current) return;
    const shellFont = resolveShellFont(settings);
    term.current.options.theme = getXtermColors(activeTheme);
    term.current.options.fontFamily = shellFont.family;
    term.current.options.fontSize = shellFont.size;
    term.current.options.lineHeight = shellFont.lineHeight;
    if (isVisibleRef.current) ptyFit.current?.fit();
  }, [activeTheme, settings.shellFontFamily, settings.shellFontSize, settings.shellLineHeight, settings.uiZoom]);

  // Renderer changes hot-swap the addon on the live terminal — recreating the
  // PTY would kill the sub-shell. Skipped on mount; the PTY effect applies
  // the initial choice.
  useEffect(() => {
    if (!rendererMountedRef.current) {
      rendererMountedRef.current = true;
      return;
    }
    if (!isVisibleRef.current) return;
    rendererCleanupRef.current?.();
    rendererCleanupRef.current = term.current
      ? applyTerminalRenderer(term.current, settings.terminalRenderer).dispose
      : null;
  }, [settings.terminalRenderer]);

  // Attach the GPU renderer only while visible — hiding disposes it and
  // returns the WebGL context to the pool (see ShellTerminal).
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    if (isVisible && !rendererCleanupRef.current) {
      rendererCleanupRef.current = applyTerminalRenderer(
        t,
        settings.terminalRenderer,
      ).dispose;
      repaintTerminal(t);
    } else if (!isVisible && rendererCleanupRef.current) {
      safely('renderer detach', () => rendererCleanupRef.current?.());
      rendererCleanupRef.current = null;
    }
    // Hidden: other devices may have the terminal in their size. Its output
    // is still read for the agent's resume hint and the exit.
    if (!isVisible && spawnedRef.current) {
      releasedRef.current = true;
      backend.releasePty?.(tab.id, { keepOutput: true });
    }
  }, [isVisible]);

  // Spawn lazily on first activation so restored tabs don't all fork at once.
  useEffect(() => {
    if (!isVisible || spawnedRef.current) return;
    spawnedRef.current = true;
    ptyFit.current?.fit();
    if (!exitedRef.current) spawnRef.current(true);
  }, [isVisible]);

  useEffect(() => {
    if (!startSize) return;
    const again = exitedRef.current;
    spawnedRef.current = true;
    if (again) term.current?.reset();
    spawnRef.current(!again);
  }, [startSize]);

  // Looking at the tab acknowledges its agent's "needs input" warning; a
  // critical flag (pending permission) waits for the agent's next event.
  useEffect(() => {
    if (isVisible && tab.hookAttention?.level === 'warning') onUpdateTab?.({ hookAttention: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible || !term.current) return;
    ptyFit.current?.fit();
    // Same as ShellTerminal: the webview may drop the accelerated canvas'
    // backing (and WebGL's glyph atlas) while display:none — repaint.
    repaintTerminal(term.current);
    const size = ptyFit.current?.size();
    if (size && releasedRef.current && backend.releasePty) backend.resize(tab.id, size.cols, size.rows);
    releasedRef.current = false;
    if (spawnedRef.current && (tab.agentActive || term.current.buffer.active.type === 'alternate')) {
      nudgePtyRedraw(backend, tab.id, () => ptyFit.current?.size());
    }
  }, [isVisible]);

  return (
    <div className="relative h-full w-full bg-[var(--terminal-bg)] p-1.5">
      <div ref={terminalRef} className="h-full w-full" />
    </div>
  );
}
