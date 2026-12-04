import { describe, expect, it } from 'vitest';
import type { RepoInfo, ShellSession } from '../types';
import { branchIdentifiers } from './sessionBranches';

const repo = (root: string, branch: string, remote?: string): RepoInfo => ({
  name: root.split('/').pop()!, group: 'g', branch, ahead: 0, behind: 0, dirty: false, untracked: 0,
  remoteBranchMissing: false, root, remote,
});

const session = (extra: Partial<ShellSession>): ShellSession => ({
  id: 's', workspaceId: 'w', name: 's', topic: '', summary: '', tasks: [], progress: 0, output: '', ...extra,
});

describe('branchIdentifiers', () => {
  it('publishes the own branch and each existing related checkout, kind branch', () => {
    const s = session({
      repo: repo('/w/own', 'feat/a', 'git@h:g/own.git'),
      relatedFolders: ['/w/docs', '/w/gone', '/w/plain'],
      relatedFolderInfo: {
        '/w/docs': { exists: true, repo: repo('/w/docs', 'feat/docs', 'git@h:g/docs.git') },
        '/w/gone': { exists: false },
        '/w/plain': { exists: true }, // exists, but not a git checkout
      },
    });
    expect(branchIdentifiers(s)).toEqual([
      { kind: 'branch', value: 'feat/a', source: 'core', label: 'own', data: { root: '/w/own', remote: 'git@h:g/own.git', folder: '' } },
      { kind: 'branch', value: 'feat/docs', source: 'core', label: 'docs', data: { root: '/w/docs', remote: 'git@h:g/docs.git', folder: '/w/docs' } },
    ]);
  });

  it('is empty without a checkout', () => {
    expect(branchIdentifiers(session({}))).toEqual([]);
  });
});
