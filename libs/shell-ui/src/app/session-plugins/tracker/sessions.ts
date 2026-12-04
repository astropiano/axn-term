import type { PluginSettings, PluginSettingsSection } from '../../pluginSettings';
import { findIssueKeys } from '../../ticketKeys';
import type { ShellSession } from '../../../types';
import { parseRemote } from '../forge';
import { findLocalIssueNumbers } from '../forgeIssues';
import { jiraConfig } from '../jira';

/**
 * Which sessions work on which tracker item: a session's branch or name
 * names an issue of its own repo (`123-slug`, `issue-123`, `#123`) or a
 * Jira key. Keys are the providers' item keys (`host/owner/repo#123`,
 * `ABC-1`), so the board can mark cards and the drawer can jump to them.
 */
export function sessionItemKeys(sessions: ShellSession[], settings: PluginSettings): Map<string, ShellSession[]> {
  const jira = jiraConfig(settings.jira as PluginSettingsSection | undefined);
  const projectKeys = jira.ok ? jira.config.projectKeys : [];
  const out = new Map<string, ShellSession[]>();
  const add = (key: string, s: ShellSession) => {
    const list = out.get(key) ?? [];
    if (!list.includes(s)) out.set(key, [...list, s]);
  };
  for (const s of sessions) {
    const text = [s.repo?.branch ?? '', s.name ?? '', s.autoName ?? ''].join('\n');
    const remote = parseRemote(s.repo?.remote);
    if (remote) {
      for (const n of findLocalIssueNumbers(s.repo?.branch ?? '')) add(`${remote.host}/${remote.path}#${n}`, s);
    }
    for (const key of findIssueKeys(text, projectKeys)) add(key, s);
  }
  return out;
}

/**
 * What a session chip says. A session's own name is its terminal title
 * (`✳ AIACC-683`), the same for every session on a ticket, so: the name the
 * user gave it, else its branch — what ties it to the ticket and differs
 * between worktrees — else the title without its leading status glyph.
 */
export function sessionChipLabel(s: Pick<ShellSession, 'customName' | 'name' | 'repo'>): string {
  const custom = s.customName?.trim();
  if (custom) return custom;
  const branch = s.repo?.branch?.trim();
  if (branch) return branch;
  return (s.name ?? '').replace(/^[^\p{L}\p{N}]+/u, '').trim() || '…';
}

/**
 * Chip labels for the sessions of one item, made distinct: two sessions that
 * read the same get their folder appended, then a counter.
 */
export function sessionChipLabels(sessions: Pick<ShellSession, 'customName' | 'name' | 'repo' | 'cwd'>[]): string[] {
  const base = sessions.map(sessionChipLabel);
  const folder = (s: Pick<ShellSession, 'repo' | 'cwd'>) => (s.repo?.name || s.cwd?.replace(/\/+$/, '').split('/').pop() || '').trim();
  const dup = (labels: string[], i: number) => labels.filter((l) => l === labels[i]).length > 1;
  const withFolder = base.map((l, i) => (dup(base, i) && folder(sessions[i]) ? `${l} · ${folder(sessions[i])}` : l));
  const seen = new Map<string, number>();
  return withFolder.map((l, i) => {
    if (!dup(withFolder, i)) return l;
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return `${l} #${n}`;
  });
}
