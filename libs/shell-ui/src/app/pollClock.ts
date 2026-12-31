const polls = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Run `poll` once a second until the returned function is called. All polls
 * share one timer and run in the same task, so a backend can answer the
 * questions of every session and tab with one call (see `TauriBackend`).
 */
export function everySecond(poll: () => void): () => void {
  // An own entry per caller, so one function can be registered twice.
  const entry = () => poll();
  polls.add(entry);
  timer ??= setInterval(() => {
    for (const run of [...polls]) {
      if (!polls.has(run)) continue; // stopped by one before it
      try {
        run();
      } catch {
        // one broken poll must not stop the others
      }
    }
  }, 1000);
  return () => {
    polls.delete(entry);
    if (polls.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  };
}
