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
