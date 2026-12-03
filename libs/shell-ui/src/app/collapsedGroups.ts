import { useSyncExternalStore } from 'react';

/**
 * Collapsed view-section keys, shared by the docker, axn-dev and forge views.
 * Module-level so collapse survives closing and reopening a plugin's view.
 * Callers namespace their keys (`docker:<project>`, `glab-mr:mine`, …).
 */
const collapsed = new Set<string>();
const listeners = new Set<() => void>();

export function toggleCollapsedGroup(key: string) {
  if (collapsed.has(key)) collapsed.delete(key);
  else collapsed.add(key);
  for (const listener of listeners) listener();
}

export function useCollapsedGroup(key: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => collapsed.has(key),
  );
}
