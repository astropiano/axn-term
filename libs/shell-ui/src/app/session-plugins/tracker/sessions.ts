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
