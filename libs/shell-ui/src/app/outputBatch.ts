/**
 * Collects text per session and hands it over in batches: per-chunk updates
 * re-rendered the whole app thousands of times a second during bursts (`cat`
 * of a big file, build logs).
 */
export interface OutputBatch {
  push(sessionId: string, text: string): void;
  /** Text of a session that no batch carried yet. */
  pending(sessionId: string): string;
  /** Hand over everything now instead of at the end of the interval. */
  flush(): void;
  /** Drop the timer; waiting text is not handed over. */
  dispose(): void;
}

export function createOutputBatch(options: {
  intervalMs: number;
  /** Characters kept per session and batch — the newest win. */
  max: number;
  onFlush: (batch: [sessionId: string, text: string][]) => void;
}): OutputBatch {
  const waiting = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const dispose = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const flush = () => {
    dispose();
    if (waiting.size === 0) return;
    const batch = [...waiting];
    waiting.clear();
    options.onFlush(batch);
  };
  return {
    push(sessionId, text) {
      if (!text) return;
      const combined = (waiting.get(sessionId) ?? '') + text;
      waiting.set(sessionId, combined.length > options.max ? combined.slice(-options.max) : combined);
      timer ??= setTimeout(flush, options.intervalMs);
    },
    pending: (sessionId) => waiting.get(sessionId) ?? '',
    flush,
    dispose,
  };
}
