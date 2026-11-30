import type { PluginSettings, PluginSettingsSection } from '../../pluginSettings';
import { forgeHost } from '../forge';
import type { StateCategory } from './model';

/**
 * Tracker settings live in the plugin that surfaces each tracker:
 *
 * ```yaml
 * gh-issues:
 *   hostname: github.com          # GHES host
 *   status-field: Status          # the single-select project field = board columns / workflow status
 *   projects: acme/3, Roadmap     # projects whose status feeds dev-workflow (empty: any)
 * glab-issues:
 *   hostname: gitlab.com
 *   boards: group/proj, group     # projects/groups whose issue boards to list
 *   status-labels: Doing, Review  # board-list labels that are a workflow status, in order
 *   status-scope: workflow        # scoped labels (workflow::in progress) that are a workflow status
 * ```
 *
 * The old `tracker:` section (`github-host`, `github-status-field`,
 * `gitlab-host`, `gitlab-boards`, and the `github`/`gitlab`/`jira` flags)
 * is folded into these sections when plugins.yaml loads — see
 * `migrateLegacyTracker` in pluginSettings.ts.
 */

const section = (settings: PluginSettings | undefined, id: string): PluginSettingsSection =>
  (settings?.[id] ?? {}) as PluginSettingsSection;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Comma/whitespace-separated list → trimmed entries without duplicates. */
export function splitList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[\s,]+/);
  return [...new Set(parts.map((p) => p.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))];
}

/** Comma-separated list whose entries may hold spaces (`In progress, Review`). */
export function splitNames(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.map(String) : String(value ?? '').split(',');
  return [...new Set(parts.map((p) => p.trim()).filter(Boolean))];
}

export interface GithubTrackerSettings {
  host: string;
  /** The single-select field whose options are board columns and the workflow status. */
  statusField: string;
  /** Projects (`owner/number`, number or title) whose status counts; empty: any project. */
  projects: string[];
}

export function githubSettings(settings: PluginSettings | undefined): GithubTrackerSettings {
  const s = section(settings, 'gh-issues');
  return {
    host: forgeHost(s.hostname) ?? 'github.com',
    statusField: str(s.statusField) || 'Status',
    projects: splitNames(s.projects),
  };
}

export interface GitlabTrackerSettings {
  host: string;
  boards: string[];
  /** Board-list labels that are a status, in board order. */
  statusLabels: string[];
  /** Scoped-label scope whose value is the status (`workflow` → `workflow::doing`); empty: off. */
  statusScope: string;
}

export function gitlabSettings(settings: PluginSettings | undefined): GitlabTrackerSettings {
  const s = section(settings, 'glab-issues');
  return {
    host: forgeHost(s.hostname) ?? 'gitlab.com',
    boards: splitList(s.boards),
    statusLabels: splitNames(s.statusLabels),
    statusScope: s.statusScope === undefined ? 'workflow' : str(s.statusScope),
  };
}

/**
 * A status name → its category: done-ish names (`Done`, `Closed`, `Shipped`)
 * are done, todo-ish ones (`Todo`, `Backlog`, `Ready`) new; otherwise the
 * position decides — the first column is new, the last done, the rest in
 * progress. `index`/`count` unknown (-1/0): in progress.
 */
export function optionCategory(name: string, index: number, count: number): StateCategory {
  const n = name.toLowerCase();
  if (/done|closed|complete|shipped|merged|released|resolved/.test(n)) return 'done';
  if (/todo|to do|backlog|new|triage|inbox|icebox|ready/.test(n)) return 'new';
  if (index === 0) return 'new';
  if (index === count - 1 && count > 1) return 'done';
  return 'indeterminate';
}
