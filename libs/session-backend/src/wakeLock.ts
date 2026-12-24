/**
 * One Screen Wake Lock shared by per-PTY claims — the browser counterpart
 * of the desktop's OS sleep inhibitor (`set_stay_awake`). A single sentinel
 * is held while any claim exists; the browser drops it while the tab is
 * hidden, so it is re-requested on the next visible change.
 */
export class ScreenWakeLock {
  private claims = new Set<string>();
  private sentinel: WakeLockSentinel | null = null;
  private acquirePromise: Promise<boolean> | null = null;

  constructor() {
    document.addEventListener('visibilitychange', () => {
      if (
        !document.hidden &&
        this.claims.size > 0 &&
        (!this.sentinel || this.sentinel.released)
      ) {
        void this.acquire();
      }
    });
  }

  static supported(): boolean {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  /** Record or drop a claim; resolves whether the screen lock is held after. */
  async set(key: string, on: boolean): Promise<boolean> {
    if (on) {
      this.claims.add(key);
      return this.acquire();
    }
    this.claims.delete(key);
    if (!this.claims.size) {
      const sentinel = this.sentinel;
      this.sentinel = null;
      await sentinel?.release().catch(() => {});
    }
    return false;
  }

  private acquire(): Promise<boolean> {
    if (this.sentinel && !this.sentinel.released) return Promise.resolve(true);
    this.acquirePromise ??= navigator.wakeLock
      .request('screen')
      .then((s) => {
        this.sentinel = s;
        s.onrelease = () => {
          if (this.sentinel === s) this.sentinel = null;
        };
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.acquirePromise = null;
      });
    return this.acquirePromise;
  }
}
