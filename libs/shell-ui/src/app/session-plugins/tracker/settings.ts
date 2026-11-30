import type { PluginSettings, PluginSettingsSection } from '../../pluginSettings';

/**
 * The `tracker` section of plugins.yaml:
 *
 * ```yaml
 * tracker:
 *   enabled: true
 *   github: true                 # Projects v2, notifications, issues/PRs (gh)
 *   github-host: github.com      # GHES host
 *   github-status-field: Status  # the single-select field that is the board column
 *   gitlab: true                 # issue boards, to-dos, issues/MRs (glab)
 *   gitlab-host: gitlab.com
 *   gitlab-boards: group/proj, group   # projects/groups whose boards to list
 *   jira: true                   # boards + assigned work; uses the jira section's login
 * ```
 */
export interface TrackerSection extends PluginSettingsSection {
  github?: boolean;
  githubHost?: string;
  githubStatusField?: string;
  gitlab?: boolean;
  gitlabHost?: string;
  gitlabBoards?: string;
  jira?: boolean;
}

export function trackerSection(settings: PluginSettings | undefined): TrackerSection {
  return (settings?.tracker ?? {}) as TrackerSection;
}

/** Comma/whitespace-separated list → trimmed entries without duplicates. */
export function splitList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[\s,]+/);
  return [...new Set(parts.map((p) => p.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))];
}
