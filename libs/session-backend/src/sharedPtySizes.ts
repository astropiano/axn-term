import type { PtySize, Unsubscribe } from './types';

/** The sizes behind `SessionBackend.onPtySize`, told to whoever shows the PTY. */
export class SharedPtySizes {
  private readonly sizes = new Map<string, PtySize>();
  private readonly listeners = new Map<string, Set<(size: PtySize | undefined) => void>>();

  set(id: string, size: PtySize | undefined): void {
    const cur = this.sizes.get(id);
    if (cur?.cols === size?.cols && cur?.rows === size?.rows) return;
    if (size) this.sizes.set(id, { cols: size.cols, rows: size.rows });
    else this.sizes.delete(id);
    for (const cb of [...(this.listeners.get(id) ?? [])]) cb(size);
  }

  /** Take over a whole published set; what is not in it is not shared. */
  replace(sizes: Record<string, PtySize>): void {
    for (const id of [...this.sizes.keys()]) if (!sizes[id]) this.set(id, undefined);
    for (const [id, size] of Object.entries(sizes)) if (size?.cols > 0 && size.rows > 0) this.set(id, size);
  }

  on(id: string, cb: (size: PtySize | undefined) => void): Unsubscribe {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(cb);
    const size = this.sizes.get(id);
    if (size) cb(size);
    return () => {
      set.delete(cb);
      if (!set.size && this.listeners.get(id) === set) this.listeners.delete(id);
    };
  }
}
