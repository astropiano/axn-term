import { describe, expect, it } from 'vitest';
import { load as parse } from 'js-yaml';
import { normalizePluginSettings } from './pluginSettings';
import { githubSettings, gitlabSettings } from './session-plugins/tracker/settings';

const load = (yaml: string) => normalizePluginSettings(parse(yaml));

describe('legacy tracker settings', () => {
  it('fill the gh-issues / glab-issues sections and turn the plugins on', () => {
    const s = load(`tracker:
  enabled: true
  github-host: ghe.corp.io
  github-status-field: Stage
  gitlab-host: gl.corp.io
  gitlab-boards: team/api, team
`);
    expect(s['gh-issues']).toMatchObject({ enabled: true, hostname: 'ghe.corp.io', statusField: 'Stage' });
    expect(s['glab-issues']).toMatchObject({ enabled: true, hostname: 'gl.corp.io', boards: 'team/api, team' });
    expect(githubSettings(s)).toEqual({ host: 'ghe.corp.io', statusField: 'Stage', projects: [] });
    expect(gitlabSettings(s)).toMatchObject({ host: 'gl.corp.io', boards: ['team/api', 'team'], statusScope: 'workflow' });
  });

  it('never override the new keys', () => {
    const s = load(`tracker:
  enabled: true
  github-host: old.io
  gitlab-boards: old
gh-issues:
  enabled: false
  hostname: new.io
glab-issues:
  boards: new
`);
    expect(s['gh-issues']).toMatchObject({ enabled: false, hostname: 'new.io' });
    expect(s['glab-issues']).toMatchObject({ enabled: true, boards: 'new' });
  });

  it('respect the per-tracker flags and a disabled tracker', () => {
    const off = load(`tracker:
  enabled: true
  github: false
  gitlab: false
  jira: false
jira:
  base-url: https://x.atlassian.net
`);
    expect(off['gh-issues']?.enabled).toBeUndefined();
    expect(off['glab-issues']?.enabled).toBeUndefined();
    expect(off.jira?.enabled).toBeUndefined();
    const disabled = load(`tracker:
  github-host: ghe.corp.io
`);
    expect(disabled['gh-issues']).toEqual({ hostname: 'ghe.corp.io' });
  });

  it('turn jira on only when it is set up', () => {
    expect(load('tracker: { enabled: true }').jira).toBeUndefined();
    expect(load('tracker: { enabled: true }\njira: { base-url: https://x.atlassian.net }').jira?.enabled).toBe(true);
  });

  it('leave settings without a tracker section untouched', () => {
    expect(load('gh-issues: { enabled: true }')['gh-issues']).toEqual({ enabled: true });
  });
});
