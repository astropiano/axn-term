import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isMac } from './platform';
import { Terminal, type ILink, type ILinkProvider } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { PathStat, PtySize, SessionBackend, Unsubscribe } from '@axn-term/session-backend';
import { PathActionMenu } from './PathActionMenu';
import { placeHoverCard } from './hoverCardPlacement';
import type { ShellSession } from './types';
import { useSettings } from './SettingsProvider';
import { getXtermColors, resolveShellFont } from './themes';
import { registerTerminal, serializeTerminal, setPendingReplay, takePendingReplay, takeReloadReplay, takePtyKeepAlive, unregisterTerminal, registerTerminalElement, terminalSelection, handleCopyShortcut, handleClipboardWrites, terminalHasFocus, registerTerminalInput, unregisterTerminalInput, registerSelectionResolver, unregisterSelectionResolver, claimSessionBuffer, releaseSessionBuffer, flushSessionBuffer, hasSessionBuffer, type SelectionResolver, type TerminalInput } from './terminalRegistry';
import { applyTerminalRenderer, createTerminalInput, isUserInput, OSC_REPORT_RAW_WAIT_MS, oscReportTarget, refitOnFontLoad, registerDeviceStatus, repaintTerminal, safely } from './terminalRenderer';
import { acquirePty, nudgePtyRedraw } from './ptyLifetime';
import { createPtyFit, type PtyFit } from './ptyFit';
import { attachTypedInput } from './typedInput';
import {
  createLookupCache,
  createOsc8LeakGuard,
  createOsc8LinkHandler,
  OSC8_CLOSE,
  extractLinkTokens,
  extendWrappedUrl,
  findWrappedUrlThrough,
  textOffsetToCell,
  wrappedPathCandidates,
  lookupLinkPath,
  URL_START_RE,
  type GetLinkLine,
  wrappedSelectionCandidates,
} from './terminalLinks';
import { agentInputPluginFor, agentInputPluginForTitle } from './app/session-plugins/agentHookBridge';
import { createHiddenCommandInput } from './app/hiddenCommands';
import { processCwdTracksLocation } from './app/shellTitle';
import { stampSpawnedShell } from './app/spawnedShell';
import { isAppChromeShortcut, isAppNavigationShortcut, isReloadShortcut } from './app/shortcuts';
import { useShellServices } from './services';
import { axnLog } from './app/log';
import { createFlowControl } from './flowControl';
import { TargetCard } from './app/TargetCard';
import { PathAmbiguousCard, PathViaNotice, type PathNotice } from './PathNotice';
import { readRelatedFolders } from './app/relatedFolders';
import {
  scanTextTargets,
  targetId,
  textTargetActions,
  textTargetFromUrl,
  type TargetAction,
  type TextTarget,
} from './app/textTargets';
import { setPtyPaused } from './app/ptyPause';
import { perfMark } from './perf';
import { timeOutput } from './app/outputStats';

import '@xterm/xterm/css/xterm.css';
import { useSurface } from './motion';

interface ShellTerminalProps {
  session: ShellSession;
  /** Environment backend — Tauri invoke/events on desktop, gateway WS online. */
  backend: SessionBackend;
  /**
   * Start the session's PTY at the view's size. What it runs (shell, folder,
   * sandbox container) is the session layer's to decide: whoever starts the
   * PTY first, the outcome is the same.
   */
  spawnSession: (sessionId: string, ptyId: string, size: { cols: number; rows: number }) => Promise<boolean>;
  onSessionNameChange?: (sessionId: string, name: string) => void;
  onEditorRequest?: (sessionId: string, path: string) => void;
  onBrowserRequest?: (sessionId: string, path: string) => void;
  onPreviewRequest?: (sessionId: string, path: string) => void;
  onIdeRequest?: (sessionId: string, path: string) => void;
  onSessionCommand?: (
    sessionId: string,
    line: string,
  ) => string | false | undefined | Promise<string | false | undefined>;
  /**
   * Tab-completion for `axn-*` hidden commands. Given the current input line,
   * resolves the full-line candidates; the terminal applies a unique match or
   * the longest common prefix.
   */
  onCompleteInput?: (sessionId: string, line: string) => Promise<string[]>;
  updateSession?: (sessionId: string, patch: Partial<ShellSession>) => void;
  /**
   * Fired on input the user produced (keys, paste, key bar, mouse reports)
   * — never for terminal-generated query replies. Used to clear the
   * session's attention flags once the user engages with it.
   */
  onUserInput?: (sessionId: string) => void;
  isVisible?: boolean;
  onSessionReady?: (session: ShellSession) => void;
}

interface HoverCardState {
  /** Pointer position relative to the terminal — the card's anchor. */
  x: number;
  y: number;
  /** Absolute file path — or the URL itself when `isUrl` is set. */
  resolvedPath: string;
  isDir: boolean;
  isUrl?: boolean;
  copyOnly?: boolean;
  /** A plugin-recognized target (ticket, …): the card is its `TargetCard`. */
  target?: TextTarget;
  targetActions?: TargetAction[];
  /** The path is not in the session itself: found in a related folder, or ambiguous between several. */
  notice?: PathNotice;
}

const URL_TOKEN = /^https?:\/\/\S+$/i;
const FILE_URL_TOKEN = /^file:\/\/\S+$/i;

const HOVER_DELAY_MS = 500;
const HOVER_HIDE_MS = 250;

/**
 * Terminals whose renderService addRefreshCallback is already wrapped — an
 * adopted session buffer is opened/mounted repeatedly and must not stack a
 * new wrapper per mount.
 */
const patchedRefreshTerms = new WeakSet<Terminal>();

export function stripAnsi(str: string): string {
  // Multi-char branches must come first — `[@-Z\\-_]` would otherwise eat
  // the `]`/`P`/`^`/`_`/`X` introducer as a one-char sequence and leave
  // OSC payloads (`7;file://…`, `2;title`) as literal text.
  // eslint-disable-next-line no-control-regex
  return str.replace(
    /\x1B(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1B\\)|\([A-Za-z0-9]|\)[A-Za-z0-9]|[@-_])/g,
    '',
  );
}

/**
 * PTY chunks split escape sequences mid-way (OSC 7 cwd / OSC 2 title land
 * as `\x1b]7;file://…` cut before the BEL — stripping alone leaves the
 * payload as literal text, which is how `7;file://` / `2;ls` fragments
 * end up in retained output). Split text into [complete, tail]: the tail
 * is a trailing ESC sequence that is still a plausible prefix of a valid
 * sequence — hold it back and prepend it to the next chunk before
 * stripping. Tails over 4 KiB are treated as garbage and flushed.
 */
const ANSI_TAIL_CAP = 4096;
const ANSI_COMPLETE_TAIL =
  // eslint-disable-next-line no-control-regex
  /^\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|\([A-Za-z0-9]|\)[A-Za-z0-9])$/;
const ANSI_PREFIX_TAIL =
  // eslint-disable-next-line no-control-regex
  /^\x1b$|^\x1b[\[\]()#%O*+]$|^\x1b\[[0-?]*[ -/]*$|^\x1b[()][A-Za-z0-9]?$|^\x1b\][^\x07\x1b]*$|^\x1b[PX^_][^\x1b]*$/;

export function splitAnsiTail(text: string): [complete: string, tail: string] {
  const lastEsc = text.lastIndexOf('\x1b');
  if (lastEsc < 0) return [text, ''];
  const tail = text.slice(lastEsc);
  if (tail.length > ANSI_TAIL_CAP || ANSI_COMPLETE_TAIL.test(tail)) {
    return [text, ''];
  }
  if (ANSI_PREFIX_TAIL.test(tail)) return [text.slice(0, lastEsc), tail];
  return [text, ''];
}

export function ShellTerminal({
  session,
  backend,
  spawnSession,
  onSessionNameChange,
  onEditorRequest,
  onBrowserRequest,
  onPreviewRequest,
  onIdeRequest,
  onSessionCommand,
  onCompleteInput,
  updateSession,
  onUserInput,
  isVisible,
  onSessionReady,
}: ShellTerminalProps) {
  const terminalRef = useRef<HTMLDivElement | null>(null);
  const terminal = useRef<Terminal | null>(null);
  const ptyFit = useRef<PtyFit | null>(null);
  const agentInputRef = useRef(session.agentInput);
  const cwdRef = useRef(session.cwd ?? '');
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const isVisibleRef = useRef(isVisible);
  const onEditorRequestRef = useRef(onEditorRequest);
  onEditorRequestRef.current = onEditorRequest;
  const onBrowserRequestRef = useRef(onBrowserRequest);
  onBrowserRequestRef.current = onBrowserRequest;
  const onPreviewRequestRef = useRef(onPreviewRequest);
  onPreviewRequestRef.current = onPreviewRequest;
  const onIdeRequestRef = useRef(onIdeRequest);
  onIdeRequestRef.current = onIdeRequest;
  const onSessionCommandRef = useRef(onSessionCommand);
  onSessionCommandRef.current = onSessionCommand;
  const onCompleteInputRef = useRef(onCompleteInput);
  onCompleteInputRef.current = onCompleteInput;
  const onSessionReadyRef = useRef(onSessionReady);
  onSessionReadyRef.current = onSessionReady;
  const spawnSessionRef = useRef(spawnSession);
  spawnSessionRef.current = spawnSession;
  const onUserInputRef = useRef(onUserInput);
  onUserInputRef.current = onUserInput;
  const { activeTheme, settings } = useSettings();
  const clipboardWritesRef = useRef(settings.terminalClipboardWrites);
  clipboardWritesRef.current = settings.terminalClipboardWrites;
  const { services } = useShellServices();
  // Disposes the active GPU renderer addon when the setting hot-swaps; the
  // addon itself is also disposed by term.dispose() on teardown.
  const rendererCleanupRef = useRef<(() => void) | null>(null);
  const rendererMountedRef = useRef(false);
  const [hoverCard, setHoverCard] = useState<HoverCardState | null>(null);
  // Measured placement of the visible card — below/right of the pointer, or
  // flipped above/left when it would leave the terminal.
  const [hoverCardPos, setHoverCardPos] = useState<{ left: number; top: number } | null>(null);
  const hoverCardRef = useRef<HoverCardState | null>(null);
  const hoverCardElRef = useRef<HTMLDivElement | null>(null);
  const lastHoverPathRef = useRef<string | null>(null);
  const hoverShowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHoverTimers = () => {
    if (hoverShowTimer.current) {
      clearTimeout(hoverShowTimer.current);
      hoverShowTimer.current = null;
    }
    if (hoverHideTimer.current) {
      clearTimeout(hoverHideTimer.current);
      hoverHideTimer.current = null;
    }
  };

  useEffect(() => {
    clearHoverTimers();
    setHoverCard(null);
  }, [session.id]);

  useEffect(() => {
    hoverCardRef.current = hoverCard;
  }, [hoverCard]);

  const showHoverCard = (
    event: MouseEvent,
    stat: PathStat,
    isUrl = false,
    delay = HOVER_DELAY_MS,
    copyOnly = false,
    notice?: PathNotice,
  ) => {
    clearHoverTimers();
    hoverShowTimer.current = setTimeout(() => {
      const rect = terminalRef.current?.getBoundingClientRect();
      if (!rect) return;
      // Placement relative to the card's measured size happens on render.
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      setHoverCard({ x, y, resolvedPath: stat.path, isDir: stat.isDir, isUrl, copyOnly, notice });
    }, delay);
  };

  /** The card of a plugin-recognized target; `url` when the hovered link is one. */
  const showTargetCard = (
    event: MouseEvent,
    target: TextTarget,
    url: string | undefined,
    delay = HOVER_DELAY_MS,
  ) => {
    clearHoverTimers();
    hoverShowTimer.current = setTimeout(() => {
      const rect = terminalRef.current?.getBoundingClientRect();
      if (!rect) return;
      setHoverCard({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        resolvedPath: url ?? `target:${targetId(target)}`,
        isDir: false,
        isUrl: url !== undefined,
        target,
        targetActions: textTargetActions(target, sessionRef.current.id),
      });
    }, delay);
  };

  const armHoverHide = (delay: number) => {
    if (hoverHideTimer.current) clearTimeout(hoverHideTimer.current);
    hoverHideTimer.current = setTimeout(() => {
      // Never hide while the pointer is over the card. `mouseenter` can be
      // missed entirely when the card materializes under a stationary cursor
      // (the y position is clamped near the bottom edge), and xterm re-fires
      // `leave` on every viewport re-render.
      if (hoverCardElRef.current?.matches(':hover')) return;
      setHoverCard(null);
    }, delay);
  };

  const scheduleHideHoverCard = (delay = HOVER_HIDE_MS) => {
    if (hoverShowTimer.current) {
      clearTimeout(hoverShowTimer.current);
      hoverShowTimer.current = null;
    }
    armHoverHide(delay);
  };

  const cancelHideHoverCard = () => {
    if (hoverHideTimer.current) {
      clearTimeout(hoverHideTimer.current);
      hoverHideTimer.current = null;
    }
  };

  useEffect(() => {
    cwdRef.current = session.cwd ?? '';
  }, [session.cwd]);

  useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);

  // The GPU renderer is attached only while the terminal is on screen —
  // hiding disposes it, returning the WebGL context to the pool.
  useEffect(() => {
    const term = terminal.current;
    if (!term) return;
    if (isVisible && !rendererCleanupRef.current) {
      rendererCleanupRef.current = applyTerminalRenderer(
        term,
        settings.terminalRenderer,
      ).dispose;
      repaintTerminal(term);
    } else if (!isVisible) {
      if (rendererCleanupRef.current) {
        safely('renderer detach', () => rendererCleanupRef.current?.());
        rendererCleanupRef.current = null;
      }
      // Hidden viewer: release the pty stream so the authority can relax
      // the shared geometry back to the owner's size.
      backend.releasePty?.(session.mainPtyId ?? session.id);
    }
  }, [isVisible]);

  useEffect(() => {
    agentInputRef.current = session.agentInput;
  }, [session.agentInput]);

  useEffect(() => {
    if (!terminalRef.current) return;

    const sessionId = session.id;
    const shellFont = resolveShellFont(settings);
    // A reload replay carries pre-reload scrollback — it must go into a
    // fresh terminal; the headless buffer's live tail would sit underneath.
    const reloadReplay = takeReloadReplay(sessionId);
    // Otherwise adopt the session's headless buffer as this view's
    // terminal: the session-level scheduler feed keeps it current, so a
    // session switch re-attaches a live terminal instead of serializing
    // its scrollback into a string and re-parsing it — the expensive part
    // of switching to a session with a long history. One claim per buffer:
    // a second concurrent view (broadcast tile) replays as before.
    const adoptedTerm = reloadReplay === undefined ? claimSessionBuffer(sessionId) : undefined;
    const term =
      adoptedTerm ??
      new Terminal({
        cursorBlink: true,
        fontSize: shellFont.size,
        fontFamily: shellFont.family,
        lineHeight: shellFont.lineHeight,
        allowProposedApi: true,
        // macOS defaults this on: a right-click would replace the selection
        // with the word under the pointer before the context menu's Copy.
        rightClickSelectsWord: false,
        theme: getXtermColors(activeTheme),
      });
    if (adoptedTerm) {
      // The buffer was created headless — apply the view's options.
      term.options.cursorBlink = true;
      term.options.rightClickSelectsWord = false;
      term.options.theme = getXtermColors(activeTheme);
      term.options.fontFamily = shellFont.family;
      term.options.fontSize = shellFont.size;
      term.options.lineHeight = shellFont.lineHeight;
      perfMark('adopted_session_buffer', sessionId);
    } else {
      // The session's headless buffer parses the same PTY bytes and answers
      // ESC[…n for it (see trackSessionBuffer) — a second reply from this
      // terminal would be read by the asker as stray typed input.
      registerDeviceStatus(term);
    }

    const fit = new FitAddon();
    term.loadAddon(fit);
    perfMark('term_open_start', session.id);
    // open() is a no-op on an already-opened terminal — a re-adopted buffer
    // just needs its element back in the DOM.
    if (term.element) {
      term.element.style.visibility = '';
      terminalRef.current.appendChild(term.element);
    } else {
      term.open(terminalRef.current);
    }
    // An adopted buffer can be behind: its PTY keeps emitting while the
    // paced scheduler feed queues output it has not parsed yet (the queue
    // grows until the PTY pauses at the high watermark). Played back on
    // screen that backlog looks like the terminal re-rendering its
    // history — so the element stays hidden while the flush runs and is
    // revealed once the buffer reports it fully parsed.
    if (adoptedTerm && term.element) {
      const element = term.element;
      // drain()'s done can fire synchronously (empty queue) — before the
      // `active` flag below exists — so the unmount guard is the element's
      // own attachment, which the teardown removes.
      const reveal = () => {
        element.style.visibility = '';
        if (element.isConnected) term.scrollToBottom();
      };
      if (flushSessionBuffer(sessionId, reveal)) element.style.visibility = 'hidden';
    }
    perfMark('term_open_done', session.id);
    // xterm@6 teardown race: refresh callbacks registered via
    // addRefreshCallback (Viewport._sync et al.) run inside xterm's own
    // rAF — once the renderer is torn down (WebGL context loss, fast
    // remote remount) `renderService.dimensions` dereferences the dead
    // renderer and throws an uncatchable pageerror that kills the view.
    // Wrap every registered callback so the throw is logged, not fatal.
    // The patch itself must never throw — a readonly/renamed internals
    // shape must not kill the rest of the mount.
    safely('patch refresh callbacks', () => {
      if (patchedRefreshTerms.has(term)) return;
      const core = (term as unknown as { _core?: { _renderService?: { addRefreshCallback?: (cb: FrameRequestCallback) => number } } })._core;
      const rs = core?._renderService;
      const orig = rs?.addRefreshCallback?.bind(rs);
      if (rs && orig) {
        patchedRefreshTerms.add(term);
        rs.addRefreshCallback = (cb: FrameRequestCallback) =>
          orig((time) => {
            try {
              cb(time);
            } catch (e) {
              axnLog('warn', 'terminal', `refresh callback failed: ${e instanceof Error ? e.message : String(e)}`);
            }
          });
      }
    });
    const unregisterElement = registerTerminalElement(terminalRef.current, term);
    // OSC 52: TUIs with their own mouse selection (Claude Code) copy this way.
    // Only the visible terminal the user is in may write the clipboard, and
    // the `terminalClipboardWrites` setting can turn it off.
    const clipboardWrites = handleClipboardWrites(
      term,
      (text) => {
        void Promise.resolve(services.copyText(text)).catch(() => {});
      },
      () => {
        const mode = clipboardWritesRef.current ?? 'focused';
        const ok = mode !== 'off' && isVisibleRef.current === true && terminalHasFocus(term);
        if (!ok) axnLog('info', 'terminal', `OSC 52 clipboard write ignored (${mode === 'off' ? 'disabled in settings' : 'terminal not focused'})`);
        return ok;
      },
    );
    registerTerminal(session.id, term);
    // A remount after the view was dropped (selection moved, broadcast
    // deck), a session moved in from another window, or a page reload with
    // live PTYs: show the restored screen first — the output listener
    // attaches later, so live output follows in order. An adopted buffer
    // IS the freshest source and needs no replay; for a fresh terminal the
    // headless session buffer is serialized, then the unmount stash covers
    // the rest. session.output is NOT a replay source — it is a plain-text
    // transcript for plugins/restore, and dumping it into the terminal
    // replays stale content (and any escape-sequence tails that survived
    // stripping) as literal text.
    const replay = adoptedTerm ? undefined : reloadReplay;
    if (replay) {
      term.write(replay);
    } else if (!adoptedTerm) {
      // The serialize waits for the buffer's queued writes to parse so the
      // snapshot keeps its tail; the unmount stash is the fallback when no
      // buffer exists. Live output stays ordered behind this write — xterm
      // queues writes in the order they arrive.
      void serializeTerminal(sessionId).then((data) => {
        if (!active) return;
        const tail = data ?? takePendingReplay(sessionId);
        if (tail) term.write(tail);
      });
    }
    // GPU renderers are demand-driven: hidden terminals keep xterm's DOM
    // renderer so a wall of mounted sessions doesn't exhaust the WebGL
    // context pool (iOS kills the whole webview past ~16 contexts).
    // Attach on the next frame: creating the WebGL context takes 100–200 ms,
    // and the PTY spawn below should not wait for it — the shell starts
    // while the GPU renderer comes up.
    let rendererFrame: number | null = null;
    if (isVisibleRef.current) {
      rendererFrame = requestAnimationFrame(() => {
        rendererFrame = null;
        if (!active || rendererCleanupRef.current || !isVisibleRef.current) return;
        rendererCleanupRef.current = applyTerminalRenderer(
          term,
          settings.terminalRenderer,
        ).dispose;
        perfMark('renderer_attached', session.id);
      });
    }

    // Backend PTY this view is bound to — normally the session itself, but a
    // promoted sub-shell takes over the pinned shell view while keeping its
    // own PTY id.
    const ptyId = session.mainPtyId ?? session.id;
    let started = false;
    const pushSize = ({ cols, rows }: PtySize) => {
      if (started && isVisibleRef.current) backend.resize(ptyId, cols, rows);
    };
    const view = createPtyFit({ id: sessionId, ptyId, term, addon: fit, backend, onFit: pushSize });
    // fit() reads _renderService.dimensions — undefined once the terminal
    // is disposed or before open() (remote mirrors remount fast); a throw
    // here escapes as an uncaught pageerror, so keep it inside safely.
    const safeFit = () => safely('fit', () => view.fit());
    const fitWindow = () => {
      if (isVisibleRef.current) safeFit();
    };
    window.addEventListener('resize', fitWindow);
    const stopFontRefit = refitOnFontLoad(term, fitWindow);

    let resizeObserver: ResizeObserver | undefined;
    if ('ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(() => {
        if (isVisibleRef.current) safeFit();
      });
      resizeObserver.observe(terminalRef.current);
    }

    // Copy / paste support. Handled via the DOM clipboard events in the
    // capture phase so the webview's native paste (Ctrl+V, Ctrl+Shift+V,
    // Cmd+V, context menu, …) and xterm's own paste listener are both
    // preempted — handling it in a keydown handler as well would paste twice.
    const termEl = terminalRef.current;
    const onCopy = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const selection = terminalSelection(term);
      if (!selection) return;
      // One writer per copy: the copy event's own clipboardData. Writing the
      // same text through services.copyText (desktop: the Tauri clipboard
      // plugin) as well took the pasteboard away from WebKit mid-write, and
      // AppKit crashed the app in -[NSPasteboard changeCount].
      if (e.clipboardData) {
        e.clipboardData.setData('text/plain', selection);
      } else {
        void Promise.resolve(services.copyText(selection)).catch(() => {});
      }
      term.clearSelection();
    };
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData?.getData('text/plain') ?? '';
      // Image clipboard content (screenshots): save it like a dropped file
      // and paste the path — the same convention agents already expect.
      // Text wins: a spreadsheet offers a picture of the copied cells too.
      const imageItem = text ? undefined : [...(e.clipboardData?.items ?? [])].find((i) =>
        i.type.startsWith('image/'),
      );
      const imageFile = imageItem?.getAsFile();
      if (imageFile && backend.saveDroppedFile) {
        void imageFile
          .arrayBuffer()
          .then((buf) =>
            backend.saveDroppedFile!(
              sessionId,
              imageFile.name || `paste-${Date.now()}.png`,
              new Uint8Array(buf),
            ),
          )
          .then((path) => {
            if (path) term.paste(`'${path.replace(/'/g, "'\\''")}' `);
          })
          .catch(() => {});
        return;
      }
      if (text) {
        term.paste(text);
      } else {
        services
          .pasteText?.()
          .then((clip) => {
            if (clip) term.paste(clip);
          })
          .catch(() => {});
      }
    };
    termEl?.addEventListener('copy', onCopy, true);
    termEl?.addEventListener('paste', onPaste, true);

    // xterm.js has no touch-scroll: the canvas screen covers the scrollable
    // viewport, so a one-finger drag lands on it and never scrolls.
    // Translate vertical drags into scrollLines — the desktop wheel path;
    // in the alt buffer it no-ops since there's no scrollback to move.
    let touchScrollId: number | null = null;
    let touchScrollY = 0;
    let touchScrollAcc = 0;
    let suppressClickUntil = 0;
    const onTermTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        touchScrollId = null;
        return;
      }
      const t = e.touches[0];
      touchScrollId = t.identifier;
      touchScrollY = t.clientY;
      touchScrollAcc = 0;
    };
    const onTermTouchMove = (e: TouchEvent) => {
      if (touchScrollId === null) return;
      const t = e.touches[0];
      if (t.identifier !== touchScrollId) return;
      const dy = touchScrollY - t.clientY;
      touchScrollY = t.clientY;
      touchScrollAcc += dy;
      const linePx = (termEl?.clientHeight ?? 0) / Math.max(1, view.size().rows);
      const lines = Math.trunc(touchScrollAcc / linePx);
      if (lines !== 0) {
        touchScrollAcc -= lines * linePx;
        term.scrollLines(lines);
        // Swallow the click Chrome synthesizes after a scroll-drag — without
        // it the gesture refocuses the terminal and pops the keyboard.
        suppressClickUntil = performance.now() + 400;
        e.preventDefault();
      }
    };
    const onTermTouchEnd = () => {
      touchScrollId = null;
    };
    const onTermClickCapture = (e: Event) => {
      if (performance.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    termEl?.addEventListener('touchstart', onTermTouchStart, { passive: true });
    termEl?.addEventListener('touchmove', onTermTouchMove, { passive: false });
    termEl?.addEventListener('touchend', onTermTouchEnd);
    termEl?.addEventListener('touchcancel', onTermTouchEnd);
    termEl?.addEventListener('click', onTermClickCapture, true);

    let onData: { dispose: () => void } | null = null;
    let onTitleChange: { dispose: () => void } | null = null;
    let inputHandle: TerminalInput | null = null;
    let linkProviderDisposable: { dispose: () => void } | null = null;
    let onSelectionMouseUp: ((event: MouseEvent) => void) | null = null;
    let hideOnContextMenu: (() => void) | null = null;
    let selectionResolve: SelectionResolver | null = null;
    let unlisten: Unsubscribe | null = null;
    let enterPollTimeout: ReturnType<typeof setTimeout> | null = null;
    let active = true;
    const decoder = new TextDecoder();
    let firstOutput = true;

    const flow = createFlowControl(
      () => setPtyPaused(backend, ptyId, 'view', true),
      () => setPtyPaused(backend, ptyId, 'view', false),
    );
    const pty = acquirePty(backend, ptyId, () => {
      if (isVisibleRef.current) safeFit();
      return spawnSessionRef.current(sessionId, ptyId, view.size());
    });

    (async () => {
      try {
        // Attach the title listener and shell-output listener before creating the
        // session so that early OSC title sequences (e.g. from an agent)
        // are not lost while the PTY starts up.
        onTitleChange = term.onTitleChange((title) => {
          if (title && onSessionNameChange) {
            onSessionNameChange(sessionId, title);
          }

          // Agents that set the terminal title mark the session before the
          // 1 s process poll has seen them (plugin `agentInput.title`).
          const agent = title ? agentInputPluginForTitle(title)?.id : undefined;
          if (agent && !agentInputRef.current && updateSession) {
            agentInputRef.current = agent;
            updateSession(sessionId, { agentInput: agent });
          }
        });

        // An unclosed OSC 8 hyperlink underlines every subsequent cell; the
        // guard injects a link-closer into the parser once the leak is big
        // enough to be certain it wasn't a merely long legitimate link.
        const osc8Guard = createOsc8LeakGuard(() => term.write(OSC8_CLOSE));
        unlisten = backend.onOutput(ptyId, (bytes) => timeOutput('visible', bytes.length, () => {
          // An adopted buffer is written once by the session-level
          // scheduler feed (paced, backpressured); here only the decoded
          // text is needed for the OSC 8 leak guard.
          if (!adoptedTerm) {
            if (firstOutput) {
              firstOutput = false;
              const done = flow.track(bytes.length);
              term.write(bytes, () => {
                done();
                requestAnimationFrame(() => perfMark('first_output_painted', sessionId));
              });
            } else {
              term.write(bytes, flow.track(bytes.length));
            }
          }

          const raw = decoder.decode(bytes, { stream: true });
          osc8Guard(raw);
          // Text retention and plugin onOutput hooks are fed by a
          // session-level subscription in ShellApp — they must not depend
          // on any mounted view.
        }));
        if (!active) return;

        // Spawn the PTY at the terminal's real size instead of the 80x24
        // default, so full-screen programs started right away (e.g. devin)
        // already see the correct width without needing a window resize.
        // Fit first so xterm has measured the container; otherwise proposeDimensions
        // may be undefined and term.cols/rows can be 0. Skip when the
        // container is hidden (display:none — restored background sessions
        // mount that way): there is no size to measure, proposeDimensions
        // would clamp to 2 cols, and the post-spawn resize below corrects
        // the size once visible anyway.
        // `false` = attached to an already-running PTY (promoted sub-shell or
        // adopted session) — not a fresh spawn, so plugin onSessionOpen hooks
        // must not fire (they assume an empty shell and e.g. inject restore
        // commands).
        perfMark('pty_spawn', session.id);
        const spawned = await pty.start();
        if (!active) return;

        if (spawned) {
          onSessionReadyRef.current?.(sessionRef.current);
          void stampSpawnedShell({
            backend,
            session: sessionRef.current,
            defaultShell: settings.defaultShell,
            update: (patch) => updateSession?.(sessionRef.current.id, patch),
          });
        }

        const pollCwd = async () => {
          try {
            // PowerShell/pwsh never move their process cwd — the backend's
            // PEB read stays at the spawn dir; their prompt title reports
            // the cwd instead (handled at session level).
            if (!processCwdTracksLocation(sessionRef.current.shell)) return;
            const cwd = (await backend.getCwd?.(ptyId)) ?? null;
            if (!active) return;
            if (cwd && cwd !== cwdRef.current) {
              cwdRef.current = cwd;
              // A cwd patch is structural — updateSession saves it eagerly.
              updateSession?.(sessionId, { cwd });
            }
          } catch {
            // ignore
          }
        };

        started = true;

        // The spawn-time fit can run on a hidden (display:none) or not yet
        // laid-out container — restored background sessions mount that way —
        // and proposeDimensions then clamps to 2 cols, so the PTY was spawned
        // nearly column-less ("text staffed to the left"). Re-fit now and push
        // the live size once, so the PTY converges on the real dimensions even
        // if an earlier fit came before the PTY could take a size.
        if (isVisibleRef.current) {
          safeFit();
          pushSize(view.size());
        }

        // Turn path-like tokens in the buffer into hoverable links. When the
        // mouse dwells on a resolved file, a preview card with an Edit button
        // appears; clicking the link opens the editor directly. URLs split
        // across a line break (soft wrap, or a wrapped table cell) are
        // reconstructed across the fragment rows so the full link opens.
        const getLinkLine: GetLinkLine = (index) => {
          const l = term.buffer.active.getLine(index);
          return l
            ? { text: l.translateToString(true), isWrapped: l.isWrapped }
            : undefined;
        };
        // Link ranges are cells, the tokens are found in the line's text.
        const cellAt = (index: number, offset: number) => {
          const line = term.buffer.active.getLine(index);
          return line ? textOffsetToCell(line, offset) : offset;
        };
        // Keyed by cwd + token; hits are kept (bounded), misses re-checked
        // after a few seconds so newly created files become links.
        const statCached = createLookupCache<PathStat>(async (key) => {
          const sep = key.indexOf('\n');
          return (await backend.statPath?.(ptyId, key.slice(0, sep), key.slice(sep + 1))) ?? null;
        });
        const statToken = (token: string): Promise<PathStat | null> =>
          statCached(`${cwdRef.current}\n${token}`);

        /** Resolve a raw token to a path stat, http(s) URL, or null. */
        const resolveToken = async (
          token: string,
        ): Promise<{ stat: PathStat; isUrl: boolean; notice?: PathNotice } | null> => {
          if (URL_TOKEN.test(token)) {
            return { stat: { path: token, isFile: false, isDir: false }, isUrl: true };
          }
          // file:///abs/path — stat the underlying path so it behaves
          // like any other discovered file/directory.
          let t = token;
          if (FILE_URL_TOKEN.test(t)) {
            const stripped = t.replace(/^file:\/\/[^/]*/i, '');
            try {
              t = decodeURIComponent(stripped) || stripped;
            } catch {
              t = stripped;
            }
          }
          // The session first; a relative path that is not there is looked up in the
          // session's related folders — one holder is the answer, several are ambiguous.
          const folders = readRelatedFolders(sessionRef.current).map((f) => ({ path: f.path, name: f.name }));
          const found = await lookupLinkPath(
            t,
            (p) => statToken(p),
            folders,
            (folder, p) => statCached(`${folder.path}\n${p}`),
          );
          if (!found) return null;
          if (found.kind === 'ambiguous') {
            return {
              // identity of the card: the token, not any one of the candidate files
              stat: { ...found.hits[0].stat, path: `ambiguous:${t}` },
              isUrl: false,
              notice: {
                kind: 'ambiguous',
                token: t,
                hits: found.hits.map((h) => ({ folderName: h.folder.name, path: h.stat.path })),
              },
            };
          }
          return {
            stat: found.stat,
            isUrl: false,
            notice: found.via
              ? {
                  kind: 'via',
                  folderName: found.via.name,
                  folderPath: found.via.path,
                  // Remote sessions (the paired-host roster) carry `remote`; a session without it is local.
                  host: (sessionRef.current as ShellSession & { remote?: { name?: string } }).remote?.name,
                }
              : undefined,
          };
        };

        const linkProvider: ILinkProvider = {
          provideLinks: (bufferLineNumber, callback) => {
            const lineIndex = bufferLineNumber - 1;
            const text = getLinkLine(lineIndex)?.text ?? '';
            const candidates = extractLinkTokens(text, 32, 2);
            // Plugin-recognized targets (bare ticket keys, …) — see
            // app/textTargets.ts. Ones inside a URL token belong to the URL.
            const targets = scanTextTargets(text);
            if (candidates.length === 0 && targets.length === 0) {
              callback(undefined);
              return;
            }
            // xterm 6 clears the hovered link and re-fires leave+hover on
            // every viewport re-render (output, scroll) and on resize —
            // restarting the 500ms show delay each time would starve it
            // forever. Once the card is visible just keep it alive — retarget
            // only to a different identity, since re-showing the same card at
            // the latest event position makes it chase the cursor (or jump
            // under it) while the user moves to click a button. While a show
            // is already pending, only cancel the pending hide. After a
            // synthetic leave ate the pending show, a re-hover of the same
            // target shows instantly.
            const onLinkHover = (identity: string, show: (delay?: number) => void) => {
              if (hoverCardRef.current) {
                cancelHideHoverCard();
                if (hoverCardRef.current.resolvedPath !== identity) show(0);
              } else if (hoverShowTimer.current) {
                cancelHideHoverCard();
              } else {
                const reHover = lastHoverPathRef.current === identity;
                lastHoverPathRef.current = identity;
                show(reHover ? 0 : undefined);
              }
            };
            void (async () => {
              const links: ILink[] = [];
              const urlRanges: Array<[number, number]> = [];
              for (const c of candidates) {
                const end = c.start + c.token.length;
                // A scheme token may continue onto the rows below; a plain
                // fragment may be the tail of a URL starting on a row above.
                let wrapped = URL_START_RE.test(c.token)
                  ? extendWrappedUrl(getLinkLine, lineIndex, c.start, end)
                  : findWrappedUrlThrough(getLinkLine, lineIndex, c.start, end);
                let resolved = wrapped ? await resolveToken(wrapped.url) : await resolveToken(c.token);
                // A file path the TUI cut at the row width: no row holds it whole,
                // so try the joins with the neighbouring rows — the first that exists wins.
                if (!wrapped && (!resolved || resolved.isUrl === false)) {
                  for (const cand of wrappedPathCandidates(getLinkLine, lineIndex, c.start, end)) {
                    const r = await resolveToken(cand.url);
                    if (r && !r.isUrl) {
                      wrapped = cand;
                      resolved = r;
                      break;
                    }
                  }
                }
                if (!resolved) continue;
                const { stat, isUrl, notice } = resolved;
                if (isUrl) urlRanges.push([c.start, end]);
                // A URL a plugin recognizes (a ticket page) gets the target
                // card when anyone offers an action on it: "Open link" first,
                // then the actions.
                const urlTarget = isUrl ? textTargetFromUrl(stat.path) : undefined;
                const withTarget =
                  urlTarget && textTargetActions(urlTarget, sessionRef.current.id).length > 0
                    ? urlTarget
                    : undefined;
                const last = wrapped?.segments[wrapped.segments.length - 1];
                const link: ILink = {
                  range:
                    wrapped && last
                      ? {
                          start: {
                            x: cellAt(wrapped.segments[0].line, wrapped.segments[0].start) + 1,
                            y: wrapped.segments[0].line + 1,
                          },
                          end: { x: cellAt(last.line, last.end), y: last.line + 1 },
                        }
                      : {
                          start: { x: cellAt(lineIndex, c.start) + 1, y: bufferLineNumber },
                          end: { x: cellAt(lineIndex, end), y: bufferLineNumber },
                        },
                  text: wrapped?.url ?? c.token,
                  // xterm activates a link on mouse-up of any button — a
                  // right-click opening the context menu must not navigate.
                  activate: isUrl
                    ? (event: MouseEvent) => {
                        if (event.button !== 0) return;
                        services.openExternal(stat.path);
                      }
                    : // A tap/click on a file link pops the action card right
                      // away — the only way to reach it on touch, and a
                      // shortcut to Edit/Preview on desktop.
                      (event) => {
                        showHoverCard(event, stat, isUrl, 0, false, notice);
                      },
                  decorations: { pointerCursor: true, underline: true },
                };
                // Files always get the preview card; a reconstructed URL gets
                // one too so the joined link can be seen and copied before
                // opening it.
                if (withTarget) {
                  link.hover = (event: MouseEvent) =>
                    onLinkHover(stat.path, (delay) => showTargetCard(event, withTarget, stat.path, delay));
                  link.leave = () => scheduleHideHoverCard();
                } else if (!isUrl || wrapped) {
                  link.hover = (event: MouseEvent) =>
                    onLinkHover(stat.path, (delay) => showHoverCard(event, stat, isUrl, delay, false, notice));
                  link.leave = () => scheduleHideHoverCard();
                }
                links.push(link);
              }
              for (const m of targets) {
                if (urlRanges.some(([a, b]) => m.start < b && m.end > a)) continue;
                const identity = `target:${targetId(m.target)}`;
                links.push({
                  range: {
                    start: { x: cellAt(lineIndex, m.start) + 1, y: bufferLineNumber },
                    end: { x: cellAt(lineIndex, m.end), y: bufferLineNumber },
                  },
                  text: text.slice(m.start, m.end),
                  // A click opens the card at once (also the touch path).
                  activate: (event: MouseEvent) => {
                    if (event.button !== 0) return;
                    showTargetCard(event, m.target, undefined, 0);
                  },
                  hover: (event: MouseEvent) =>
                    onLinkHover(identity, (delay) => showTargetCard(event, m.target, undefined, delay)),
                  leave: () => scheduleHideHoverCard(),
                  decorations: { pointerCursor: true, underline: true },
                });
              }
              callback(links.length > 0 ? links : undefined);
            })();
          },
        };
        linkProviderDisposable = term.registerLinkProvider(linkProvider);

        // OSC 8 declared links — clicks reach `linkHandler` with the URI,
        // and xterm's default handler is confirm() + window.open, dead in
        // a Tauri webview. Route them through the same seams as detected
        // links: http(s)/mailto open externally, file:// resolves like any
        // discovered path and pops the action card (set live — options are
        // read per click via rawOptions).
        term.options.linkHandler = createOsc8LinkHandler({
          open: (uri) => services.openExternal(uri),
          openFile: (event, path) => {
            void resolveToken(path).then((resolved) => {
              if (resolved) showHoverCard(event, resolved.stat, false, 0);
              else services.openExternal(path);
            });
          },
        });

        // Selected text gets the same path detection: after a mouse selection
        // ends, check whether the selection is a path/URL itself or contains
        // one, and show the action card at the cursor position right away.
        onSelectionMouseUp = (event: MouseEvent) => {
          if (event.button !== 0) return;
          const selection = term.getSelection().trim();
          if (selection.length < 2) return;
          void (async () => {
            const strip = (t: string) =>
              t
                .replace(/^[.,;:'"()[\]{}<>*]+/, '')
                .replace(/[.,;:'"()[\]{}<>*@|=]+$/, '');
            const tokens = selection.split(/\s+/).filter(Boolean);
            if (tokens.length === 1) {
              const resolved = await resolveToken(strip(tokens[0]));
              if (resolved && active) {
                showHoverCard(event, resolved.stat, resolved.isUrl, 0);
              }
            } else {
              // A selection across rows may hold a path/URL the terminal
              // wrapped (agent TUIs hard-wrap long paths onto an indented
              // continuation row): rejoin the rows and take the longest
              // candidate that resolves.
              for (const candidate of wrappedSelectionCandidates(selection)) {
                const resolved = await resolveToken(candidate);
                if (!active) return;
                if (resolved) {
                  showHoverCard(event, resolved.stat, resolved.isUrl, 0);
                  armHoverHide(4000);
                  return;
                }
              }
              if (!active) return;
              // Nothing path-like: offer a copy of the whole selected text.
              showHoverCard(
                event,
                { path: selection, isFile: false, isDir: false },
                false,
                0,
                true,
              );
            }
            // No link `leave` fires for a selection-triggered card — hide it
            // after a while unless the pointer moves onto the card (which
            // cancels the hide timer via onMouseEnter). armHoverHide, not
            // scheduleHideHoverCard: the 0ms show timer above hasn't fired
            // yet and must not be cleared.
            armHoverHide(4000);
          })();
        };
        termEl?.addEventListener('mouseup', onSelectionMouseUp);
        // The app context menu reuses the token resolution for manual
        // selections — and a right-click must show ONLY the menu, never the
        // hover card at the same time.
        selectionResolve = resolveToken;
        registerSelectionResolver(term, selectionResolve);
        hideOnContextMenu = () => {
          clearHoverTimers();
          setHoverCard(null);
        };
        termEl?.addEventListener('contextmenu', hideOnContextMenu);

        // One ordered writer per PTY: input after an OSC report waits until
        // the report's alive probe settles (DA1 must never overtake it).
        const ptyInput = createTerminalInput(
          (d) => backend.write(ptyId, d),
          backend.writeWhenRaw ? (d) => backend.writeWhenRaw!(ptyId, d, OSC_REPORT_RAW_WAIT_MS) : undefined,
          oscReportTarget(
            backend.getForegroundProcess
              ? (id) => backend.getForegroundProcess!(id)
              : undefined,
            ptyId,
          ),
        );
        // Track the current input line so "hidden commands" (axn-edit)
        // can be intercepted before they are submitted to the shell.
        // Agent input is tracked only to notify plugins before a manual /exit.
        const hiddenInput = createHiddenCommandInput({
          write: ptyInput.write,
          mode: () => {
            const process = sessionRef.current.process;
            if (!process) return 'full';
            return agentInputPluginFor(process) ? 'agent' : 'off';
          },
          onEditorRequest: (path) => onEditorRequestRef.current?.(sessionId, path),
          onBrowserRequest: (path) => onBrowserRequestRef.current?.(sessionId, path),
          onPreviewRequest: (path) => onPreviewRequestRef.current?.(sessionId, path),
          onIdeRequest: (path) => onIdeRequestRef.current?.(sessionId, path),
          writeDisplay: (d) => term.write(d),
          writeReport: ptyInput.send,
          onSessionCommand: (line) => onSessionCommandRef.current?.(sessionId, line),
          onCompleteInput: (line) =>
            active ? (onCompleteInputRef.current?.(sessionId, line) ?? Promise.resolve([])) : Promise.resolve([]),
        });

        // xterm.js sends a bare \r for both Enter and Shift+Enter, so the
        // shell/TUI cannot tell them apart. Intercept Shift+Enter and inject a
        // bracketed-paste wrapped newline (\x1b[200~\n\x1b[201~). Most modern
        // line editors (readline 8.1+, prompt_toolkit, Claude Code, etc.) treat
        // this as a literal newline insert instead of a submit. We suppress the
        // keydown *and* keypress/keyup paths so xterm.js never emits the bare
        // \r for Shift+Enter.
        term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
          if (handleCopyShortcut(event, term, services.copyText)) return false;
          // App navigation shortcuts must bubble to ShellApp's window
          // listener instead of becoming escape sequences.
          if (
            isAppNavigationShortcut(event) ||
            isReloadShortcut(event) ||
            isAppChromeShortcut(event, isMac)
          ) {
            return false;
          }
          const isShiftEnter =
            event.key === 'Enter' &&
            event.shiftKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey;
          if (isShiftEnter) {
            if (event.type === 'keydown') {
              onUserInputRef.current?.(sessionId);
              // Through the line tracker: the line has two rows from here on.
              const lineBreak = '\x1b[200~\n\x1b[201~';
              if (!hiddenInput(lineBreak)) ptyInput.write(lineBreak);
            }
            return false;
          }
          return true;
        });

        // Shared input path: xterm's onData and the touch key bar both feed
        // through here so hidden-command interception and the post-Enter cwd
        // poll apply identically to injected keys.
        const sendInput = (data: string) => {
          if (isUserInput(data)) onUserInputRef.current?.(sessionId);
          if (hiddenInput(data)) return;

          ptyInput.send(data);
          // Poll cwd shortly after the user presses Enter so cd changes are
          // persisted quickly instead of waiting for the next interval.
          if (data.includes('\r') || data.includes('\n')) {
            if (enterPollTimeout) clearTimeout(enterPollTimeout);
            enterPollTimeout = setTimeout(() => {
              if (active) void pollCwd();
            }, 120);
          }
        };
        const typed = attachTypedInput(term, sendInput);
        onData = typed;
        inputHandle = typed.input;
        registerTerminalInput(sessionId, inputHandle);

        if (isVisibleRef.current) {
          safeFit();
          // A fit only reports a size *change*; push the current size
          // unconditionally so the PTY is never left at the spawn dimensions.
          pushSize(view.size());
        }

        // cwd and foreground-process polling live at session level now —
        // sessions mount plugin-style (only the selected one has a view),
        // so the poll can't ride the view. pollCwd still runs right after
        // an Enter for a quick cd pick-up.
      } catch (e) {
        console.error(`[shell] session "${session.name}" (${ptyId}) failed to start`, e);
        if (!active) return;
        term.writeln(`\r\nFailed to start shell session "${session.name}".`);
        term.writeln(`\r\n${e instanceof Error ? e.message : String(e)}`);
      }
    })();

    terminal.current = term;
    ptyFit.current = view;

    return () => {
      active = false;
      if (rendererFrame !== null) cancelAnimationFrame(rendererFrame);
      if (enterPollTimeout) clearTimeout(enterPollTimeout);
      clearHoverTimers();
      setHoverCard(null);
      // Each step is guarded: an exception escaping this cleanup would take
      // the whole app down, and must not skip the PTY release either.
      safely('link provider', () => linkProviderDisposable?.dispose());
      termEl?.removeEventListener('copy', onCopy, true);
      termEl?.removeEventListener('paste', onPaste, true);
      termEl?.removeEventListener('touchstart', onTermTouchStart);
      termEl?.removeEventListener('touchmove', onTermTouchMove);
      termEl?.removeEventListener('touchend', onTermTouchEnd);
      termEl?.removeEventListener('touchcancel', onTermTouchEnd);
      termEl?.removeEventListener('click', onTermClickCapture, true);
      if (onSelectionMouseUp) termEl?.removeEventListener('mouseup', onSelectionMouseUp);
      if (selectionResolve) unregisterSelectionResolver(term, selectionResolve);
      if (hideOnContextMenu) termEl?.removeEventListener('contextmenu', hideOnContextMenu);
      window.removeEventListener('resize', fitWindow);
      stopFontRefit();
      resizeObserver?.disconnect();
      safely('size listener', () => view.dispose());
      safely('input listener', () => onData?.dispose());
      safely('title listener', () => onTitleChange?.dispose());
      safely('output listener', () => unlisten?.());
      safely('flow control', () => flow.dispose());
      // The session outlives this view: stash the serialized screen so the
      // next mount repaints it. Skipped while the session's headless buffer
      // lives — it is always the fresher replay source, and serializing the
      // whole scrollback here is the other slow half of switching.
      if (!hasSessionBuffer(sessionId)) {
        safely('screen stash', () => {
          void serializeTerminal(sessionId).then((data) => {
            if (data) setPendingReplay(sessionId, data);
          });
        });
      }
      // A PTY flagged keep-alive survives this unmount — it reattaches in a
      // different view (sub-shell promoted to main, demoted main re-shown as
      // a sub-shell tab).
      const keepAlive = takePtyKeepAlive(ptyId);
      safely('PTY release', () => pty.release(keepAlive));
      // Session-switch unmounts this view without ever flipping isVisible —
      // drop the viewer's viewport claim or the remote PTY stays pinned at
      // this device's geometry. Keep-alive PTYs remount elsewhere and
      // re-assert their size via resize(), so their claim survives.
      if (!keepAlive) safely('viewport release', () => backend.releasePty?.(ptyId));
      unregisterTerminal(sessionId, term);
      unregisterElement();
      safely('OSC 52 handler', () => clipboardWrites.dispose());
      // Dispose the renderer addon first: disposing an xterm with a live
      // WebGL addon can throw.
      safely('renderer', () => rendererCleanupRef.current?.());
      rendererCleanupRef.current = null;
      if (inputHandle) unregisterTerminalInput(sessionId, inputHandle);
      // The per-mount FitAddon must go explicitly now that the terminal can
      // outlive the view.
      safely('fit addon', () => fit.dispose());
      if (adoptedTerm) {
        // The buffer lives on as the session's headless screen — the view
        // only hands back the DOM (the element re-attaches on next mount).
        // Detached, xterm's IntersectionObserver pauses its renderer, so it
        // costs the same parse-only work as before the adoption.
        releaseSessionBuffer(sessionId);
        safely('detach terminal', () => term.element?.remove());
      } else {
        safely('terminal', () => term.dispose());
      }
      terminal.current = null;
      ptyFit.current = null;
    };
  }, [
    session.id,
    session.mainPtyId,
    backend,
    services,
    settings.defaultShell,
    onSessionNameChange,
    updateSession,
  ]);

  useEffect(() => {
    if (!terminal.current) return;
    const shellFont = resolveShellFont(settings);
    terminal.current.options.theme = getXtermColors(activeTheme);
    terminal.current.options.fontFamily = shellFont.family;
    terminal.current.options.fontSize = shellFont.size;
    terminal.current.options.lineHeight = shellFont.lineHeight;
    if (isVisibleRef.current) ptyFit.current?.fit();
  }, [activeTheme, settings.shellFontFamily, settings.shellFontSize, settings.shellLineHeight, settings.uiZoom]);

  // Renderer changes hot-swap the addon on the live terminal — the PTY effect
  // above can't react (its teardown would kill the session). Skipped on mount:
  // the PTY effect applies the initial choice.
  useEffect(() => {
    if (!rendererMountedRef.current) {
      rendererMountedRef.current = true;
      return;
    }
    // Hidden terminals hold no GPU renderer — the visibility effect applies
    // the latest choice when the terminal comes back on screen.
    if (!isVisibleRef.current) return;
    rendererCleanupRef.current?.();
    rendererCleanupRef.current = terminal.current
      ? applyTerminalRenderer(terminal.current, settings.terminalRenderer).dispose
      : null;
  }, [settings.terminalRenderer]);

  useEffect(() => {
    const view = ptyFit.current;
    if (!isVisible || !terminal.current || !view) return;
    view.fit();
    const ptyId = session.mainPtyId ?? session.id;
    // A backend that released the stream on hide gets it back here: at an
    // unchanged size fit() reports nothing, so nothing else would.
    if (backend.releasePty) {
      const { cols, rows } = view.size();
      backend.resize(ptyId, cols, rows);
    }
    // A display:none terminal pauses xterm's renderer (IntersectionObserver),
    // and the webview can drop the accelerated canvas' backing (and WebGL's
    // glyph atlas) meanwhile — repaint from freshly rasterized glyphs.
    repaintTerminal(terminal.current);
    // An agent or full-screen program may have drawn for another size or
    // left a stale screen (a remount replays a snapshot) — have it repaint.
    if (session.agentInput || terminal.current.buffer.active.type === 'alternate') {
      nudgePtyRedraw(backend, ptyId, () => ptyFit.current?.size());
    }
  }, [isVisible]);

  // Place the card from its real size, before paint, and again whenever it
  // grows (the preview loads after the card opens).
  useLayoutEffect(() => {
    const el = hoverCardElRef.current;
    const container = terminalRef.current;
    if (!hoverCard || !el || !container) {
      setHoverCardPos(null);
      return;
    }
    const place = () => {
      const rect = container.getBoundingClientRect();
      setHoverCardPos(
        placeHoverCard({
          anchorX: hoverCard.x,
          anchorY: hoverCard.y,
          width: el.offsetWidth,
          height: el.offsetHeight,
          containerWidth: rect.width,
          containerHeight: rect.height,
        }),
      );
    };
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hoverCard]);
  // The card lies over the terminal, it does not contain it.
  useSurface(hoverCardElRef, 'popover', hoverCard !== null && hoverCardPos !== null);

  return (
    <div className="relative h-full w-full bg-[var(--terminal-bg)] p-1.5">
      <div ref={terminalRef} className="h-full w-full" />
      {hoverCard && (
        <div
          ref={hoverCardElRef}
          className="absolute z-50 w-96 max-w-[calc(100%-8px)] rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] shadow-xl"
          style={{
            left: hoverCardPos?.left ?? hoverCard.x,
            top: hoverCardPos?.top ?? hoverCard.y,
            visibility: hoverCardPos ? 'visible' : 'hidden',
          }}
          onMouseEnter={cancelHideHoverCard}
          onMouseMove={cancelHideHoverCard}
          onMouseLeave={() => scheduleHideHoverCard()}
        >
          {hoverCard.target ? (
            <TargetCard
              target={hoverCard.target}
              actions={hoverCard.targetActions ?? []}
              url={hoverCard.isUrl ? hoverCard.resolvedPath : undefined}
              onDismiss={() => setHoverCard(null)}
            />
          ) : hoverCard.notice?.kind === 'ambiguous' ? (
            // Several related folders hold it: say so, offer nothing to act on.
            <PathAmbiguousCard notice={hoverCard.notice} />
          ) : (
            <>
              {hoverCard.notice?.kind === 'via' && <PathViaNotice notice={hoverCard.notice} />}
              <PathActionMenu
                resolvedPath={hoverCard.resolvedPath}
                isDir={hoverCard.isDir}
                isUrl={hoverCard.isUrl}
                sessionId={session.id}
                copyOnly={hoverCard.copyOnly}
                onEdit={(p) => onEditorRequestRef.current?.(session.id, p)}
                onPreview={(p) => onPreviewRequestRef.current?.(session.id, p)}
                // "Open" on a folder is the app's own browser tab; the OS file manager is the separate "Reveal" row.
                onOpenDir={onBrowserRequestRef.current ? (p) => onBrowserRequestRef.current?.(session.id, p) : undefined}
                onDismiss={() => setHoverCard(null)}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
