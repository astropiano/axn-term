import type { SessionOpenRequest, SubShellOpenRequest } from '@axn-term/session-backend';

/** Shared-plane key the rail order publishes under (pluginData `axn-rail`
 *  folded back on viewers). */
export const RAIL_ORDER_SHARED_KEY = 'app:axn-rail';

/**
 * Sink for incoming shared-state writes that mutate live window state
 * rather than a file — e.g. `app:axn-rail` rail order, which lives in
 * pluginData (window state), not config.yaml/plugins.yaml. ShellApp binds
 * it to mergePluginData; the desktop authority's onSharedState calls it
 * for keys it doesn't persist elsewhere.
 */
export const applySharedState: {
  current: ((key: string, data: unknown) => void) | undefined;
} = { current: undefined };

/**
 * Sink for `/vm/openSession` invokes on the authority: a remote viewer asks
 * the host to open a session in the shared model. ShellApp binds it to its
 * openSession; the desktop authority's `onOpenSession` calls it. Returns
 * the new session id (undefined = not opened).
 */
export const openSessionSink: {
  current: ((opts: SessionOpenRequest) => string | undefined) | undefined;
} = { current: undefined };

/**
 * Sinks for `/vm/openSubShell` and `/vm/closeSubShell`, bound and called the
 * same way: a viewer opens or closes a sub-shell tab in the shared model.
 */
export const openSubShellSink: {
  current: ((opts: SubShellOpenRequest) => Promise<void>) | undefined;
} = { current: undefined };
export const closeSubShellSink: {
  current: ((id: string) => void) | undefined;
} = { current: undefined };

/**
 * What a mirror sends when this device's own values went from `before` to
 * `own`: the remote's entries with just those changes on top. Undefined when
 * nothing changed here — opening a remote must not write anything to it.
 */
export function sharedAfterLocalEdit<T>(
  before: Record<string, T>,
  own: Record<string, T>,
  shared: Record<string, T>,
): Record<string, T> | undefined {
  const edited = [...new Set([...Object.keys(before), ...Object.keys(own)])].filter(
    (key) => before[key] !== own[key],
  );
  if (edited.length === 0) return undefined;
  const next = { ...shared };
  for (const key of edited) {
    if (key in own) next[key] = own[key];
    else delete next[key];
  }
  return next;
}
