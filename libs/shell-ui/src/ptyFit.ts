import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import type { PtySize, SessionBackend } from '@axn-term/session-backend';
import { fittedSize, resizeSessionBuffer, setFittedSize, smallerSize } from './terminalRegistry';

export interface PtyFit {
  /** Measure the container and draw as large as it and the PTY allow. */
  fit(): void;
  /** What the container fits — the size to ask the backend for. The terminal
   *  itself may be smaller, asking for that would never let it grow back. */
  size(): PtySize;
  dispose(): void;
}

/**
 * Sizes a view's terminal. Without other devices that is what its container
 * fits; a PTY shared with a smaller one is drawn in the size it really has.
 * `onFit` gets the container's size when it changed, never the PTY's.
 */
export function createPtyFit(opts: {
  /** The terminal's id in the registry. */
  id: string;
  ptyId: string;
  term: Terminal;
  addon: FitAddon;
  backend: SessionBackend;
  onFit: (size: PtySize) => void;
}): PtyFit {
  const { id, term, addon } = opts;
  let own = fittedSize(term);
  let shared: PtySize | undefined;
  const draw = () => {
    const { cols, rows } = smallerSize(own, shared);
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    resizeSessionBuffer(id, cols, rows);
  };
  const off = opts.backend.onPtySize?.(opts.ptyId, (size) => {
    shared = size;
    draw();
  });
  return {
    fit() {
      const next = addon.proposeDimensions();
      if (!next || Number.isNaN(next.cols) || Number.isNaN(next.rows)) return;
      const changed = next.cols !== own.cols || next.rows !== own.rows;
      own = next;
      setFittedSize(id, term, own);
      if (!shared) addon.fit();
      draw();
      if (changed) opts.onFit(own);
    },
    size: () => own,
    dispose: () => off?.(),
  };
}
