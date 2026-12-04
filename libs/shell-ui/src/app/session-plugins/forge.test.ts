import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  splitByRole,
  authCommand,
  authStatusHint,
  classifyCliError,
  compactCliError,
  cliMissingMarker,
  cliTimeoutMarker,
  forgeCliCommand,
  forgeHost,
  forgeOfRemote,
  forgeRailMode,
  isAuthHintRelevant,
  parseRemote,
  remoteOwner,
} from './forge';

describe('parseRemote / remoteOwner', () => {
  it('parses https, ssh and scp-like remotes', () => {
    expect(parseRemote('https://github.com/BurntSushi/ripgrep.git')).toEqual({
      host: 'github.com',
      path: 'BurntSushi/ripgrep',
    });
    expect(parseRemote('git@github.com:junegunn/fzf.git')).toEqual({
      host: 'github.com',
      path: 'junegunn/fzf',
    });
    expect(parseRemote('ssh://git@gitlab.example.com:2222/group/sub/proj.git')).toEqual({
      host: 'gitlab.example.com',
      path: 'group/sub/proj',
    });
    expect(parseRemote('https://user:token@GitHub.com/a/b/')).toEqual({ host: 'github.com', path: 'a/b' });
  });

  it('rejects local paths and empty values', () => {
    expect(parseRemote('/srv/git/repo.git')).toBeUndefined();
    expect(parseRemote('../sibling')).toBeUndefined();
    expect(parseRemote('')).toBeUndefined();
    expect(parseRemote(undefined)).toBeUndefined();
  });

  it('takes the owner from the first path segment, lowercased', () => {
    expect(remoteOwner('git@github.com:BurntSushi/ripgrep.git')).toBe('burntsushi');
    expect(remoteOwner('/local/path')).toBeUndefined();
  });
});

describe('forgeOfRemote', () => {
  it('recognizes github and gitlab hosts', () => {
    expect(forgeOfRemote('git@github.com:a/b.git')).toBe('github');
    expect(forgeOfRemote('https://gitlab.com/g/p.git')).toBe('gitlab');
    expect(forgeOfRemote('git@gitlab.company.net:g/p.git')).toBe('gitlab');
  });

  it('honours a configured hostname (GHES / self-hosted GitLab)', () => {
    expect(forgeOfRemote('git@code.acme.io:a/b.git')).toBeUndefined();
    expect(forgeOfRemote('git@code.acme.io:a/b.git', { github: 'code.acme.io' })).toBe('github');
    expect(forgeOfRemote('https://git.acme.io/g/p', { gitlab: 'GIT.ACME.IO' })).toBe('gitlab');
  });

  it('is undefined for unknown or missing remotes', () => {
    expect(forgeOfRemote('https://bitbucket.org/a/b.git')).toBeUndefined();
    expect(forgeOfRemote(undefined)).toBeUndefined();
  });
});

describe('classifyCliError', () => {
  // Messages captured from real runs (gh 2.x / glab 1.x, bash and dash).
  it('detects a missing CLI', () => {
    expect(classifyCliError('gh', cliMissingMarker('gh'))).toBe('missing');
    expect(classifyCliError('gh', 'sh: line 1: gh: command not found')).toBe('missing');
    expect(classifyCliError('glab', 'sh: 1: glab: not found')).toBe('missing');
  });

  it('detects a signed-out CLI', () => {
    expect(
      classifyCliError(
        'gh',
        'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.',
      ),
    ).toBe('signed-out');
    expect(classifyCliError('glab', '{"errors":[{"message":"Invalid token"}]}glab: Invalid token')).toBe(
      'signed-out',
    );
    expect(classifyCliError('glab', 'no currentUser — run `glab auth login`')).toBe('signed-out');
  });

  it('keeps everything else an error', () => {
    expect(
      classifyCliError('gh', 'gh: This query requests up to 620,640 possible nodes which exceeds the maximum limit of 500,000.'),
    ).toBe('error');
    expect(classifyCliError('glab', 'glab: 404 Not Found')).toBe('error');
    expect(classifyCliError('gh', 'error connecting to api.github.com')).toBe('error');
  });

  it("does not mistake one CLI's marker for the other's", () => {
    expect(classifyCliError('gh', cliMissingMarker('glab'))).toBe('error');
  });
});

describe('forgeCliCommand', () => {
  it('fails with the missing marker through a real sh when the CLI is absent', () => {
    const res = spawnSync('/bin/sh', ['-c', forgeCliCommand('gh', 'api graphql')], {
      env: { PATH: '/nonexistent' },
      encoding: 'utf8',
    });
    expect(res.status).toBe(127);
    expect(classifyCliError('gh', res.stderr.trim())).toBe('missing');
  });

  it('stops a CLI that never answers at its deadline and says so', () => {
    // A fake glab that, like glab on a dead connection, waits forever.
    const dir = mkdtempSync(join(tmpdir(), 'axn-forge-'));
    writeFileSync(join(dir, 'glab'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const started = Date.now();
    const res = spawnSync('/bin/sh', ['-c', forgeCliCommand('glab', 'api user', 1)], {
      env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir },
      encoding: 'utf8',
      timeout: 20_000,
    });
    const elapsed = Date.now() - started;
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(cliTimeoutMarker('glab'));
    expect(elapsed).toBeLessThan(6_000);
    expect(classifyCliError('glab', res.stderr)).toBe('error');
    expect(isAuthHintRelevant('glab', res.stderr)).toBe(false);
    // The marker file is gone again.
    expect(readdirSync(dir)).toEqual(['glab']);
  });

  // A fake glab: detach a child (its pid lands in $CHILD_PID_FILE) and then
  // hang like the real CLI on a dead connection. $childTrap/$selfTrap of
  // `trap '' TERM` makes that process ignore TERM — ignored dispositions
  // survive exec, so the sleep under it needs the KILL sweep. Children
  // redirect to /dev/null so a surviving one can't hang the exec on a held
  // pipe; the pid file tells us whether it was actually killed.
  function hangingCli(dir: string, opts: { childIgnoresTerm?: boolean; selfIgnoresTerm?: boolean }) {
    const ignore = 'trap "" TERM; ';
    writeFileSync(
      join(dir, 'glab'),
      '#!/bin/sh\n' +
        (opts.selfIgnoresTerm ? ignore : '') +
        `( ${opts.childIgnoresTerm ? ignore : ''}exec sleep 30 ) >/dev/null 2>&1 &\n` +
        'echo $! > "$CHILD_PID_FILE"\n' +
        'exec sleep 30\n',
      { mode: 0o755 },
    );
    const childPidFile = join(dir, 'child.pid');
    const started = Date.now();
    const res = spawnSync('/bin/sh', ['-c', forgeCliCommand('glab', 'api user', 1)], {
      env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir, CHILD_PID_FILE: childPidFile },
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { res, elapsed: Date.now() - started, childPid: Number(readFileSync(childPidFile, 'utf8')) };
  }

  // KILL is delivered before `sh` exits, but the reparented child reaps
  // asynchronously — poll for ESRCH instead of asserting synchronously.
  async function expectDead(pid: number) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      if (Date.now() > deadline) throw new Error(`pid ${pid} still alive after 5s`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it('stops children the CLI spawned too, so they cannot outlive the kill', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'axn-forge-'));
    const { res, elapsed, childPid } = hangingCli(dir, {});
    expect(res.stderr).toContain(cliTimeoutMarker('glab'));
    expect(elapsed).toBeLessThan(6_000);
    // ESRCH: the detached child did not outlive its parent. Without the
    // pgrep pass the 30 s sleep would still be running here.
    await expectDead(childPid);
  });

  it('still stops a TERM-ignoring child whose parent died to TERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'axn-forge-'));
    // The parent dies to TERM, so the main line kills the watchdog inside
    // its grace sleep — the owed KILL on the child rides the trap.
    const { res, elapsed, childPid } = hangingCli(dir, { childIgnoresTerm: true });
    expect(res.stderr).toContain(cliTimeoutMarker('glab'));
    expect(elapsed).toBeLessThan(6_000);
    await expectDead(childPid);
  });

  it('escalates to KILL when the CLI and its child both ignore TERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'axn-forge-'));
    const { res, elapsed, childPid } = hangingCli(dir, { selfIgnoresTerm: true, childIgnoresTerm: true });
    expect(res.stderr).toContain(cliTimeoutMarker('glab'));
    // deadline (1 s) + grace (2 s) + slack
    expect(elapsed).toBeLessThan(6_000);
    await expectDead(childPid);
  });

  it('passes a fast CLI through without waiting for the deadline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'axn-forge-'));
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho "out:$*"\necho err >&2\nexit 3\n', { mode: 0o755 });
    const started = Date.now();
    const res = spawnSync('/bin/sh', ['-c', forgeCliCommand('gh', "api 'a b'", 30)], {
      env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(res.status).toBe(3);
    expect(res.stdout).toBe('out:api a b\n');
    expect(res.stderr).toBe('err\n');
  });

  it('runs the CLI when present', () => {
    const res = spawnSync('/bin/sh', ['-c', forgeCliCommand('glab' as const, 'x').replace(/glab/g, 'echo')], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('x');
  });
});

describe('forgeRailMode', () => {
  it('hides the rail without the CLI', () => {
    expect(forgeRailMode({ failure: 'missing' })).toBe('hidden');
  });

  it('is there from the start: a loading item before the first result', () => {
    expect(forgeRailMode({})).toBe('loading');
  });

  it('shows a muted sign-in hint, a red error, or the counters', () => {
    expect(forgeRailMode({ failure: 'signed-out' })).toBe('signed-out');
    expect(forgeRailMode({ failure: 'error', fetchedAt: 1 })).toBe('error');
    expect(forgeRailMode({ fetchedAt: 1 })).toBe('counts');
  });
});

describe('auth hints name the queried host', () => {
  it('normalizes the hostname setting', () => {
    expect(forgeHost('  gitlab.acme.io ')).toBe('gitlab.acme.io');
    expect(forgeHost('   ')).toBeUndefined();
    expect(forgeHost(undefined)).toBeUndefined();
    expect(forgeHost(42)).toBeUndefined();
  });

  it('adds --hostname when a host was queried', () => {
    expect(authCommand('glab', 'status', 'gitlab.acme.io')).toBe('glab auth status --hostname gitlab.acme.io');
    expect(authCommand('gh', 'login')).toBe('gh auth login');
  });

  it('says the default host was queried when no hostname is set', () => {
    expect(authStatusHint('glab', 'GitLab', 'gitlab.acme.io')).toBe(
      'Check `glab auth status --hostname gitlab.acme.io` in a shell.',
    );
    const hint = authStatusHint('glab', 'GitLab');
    expect(hint).toContain('Check `glab auth status` in a shell.');
    expect(hint).toContain('default host');
    expect(hint).toContain('GitLab hostname');
  });
});

describe('compactCliError', () => {
  it('collapses a GraphQL timeout dump into counts per field', () => {
    const dump = 'glab: ' + 'Timeout on ResolvableInterface.resolvable '.repeat(54) +
      'Timeout on MergeRequest.iid '.repeat(12) + 'Timeout on BaseNoteInterface.author'.concat(' ').repeat(400);
    const out = compactCliError(dump.trim());
    expect(out).toBe(
      'glab: the server timed out answering the query (466 fields: ' +
        'ResolvableInterface.resolvable ×54, MergeRequest.iid ×12, BaseNoteInterface.author ×400)',
    );
  });

  it('keeps a single timeout and short messages as they are', () => {
    expect(compactCliError('glab: Timeout on MergeRequest.iid')).toBe('glab: Timeout on MergeRequest.iid');
    expect(compactCliError('glab: 502 Bad Gateway')).toBe('glab: 502 Bad Gateway');
  });

  it('cuts other long messages', () => {
    const out = compactCliError('x'.repeat(1000));
    expect(out).toHaveLength(601);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('splitByRole', () => {
  const item = (key: string, p: Partial<{ author: string; assignees: string[]; reviewers: string[] }> = {}) => ({
    key,
    author: 'bob',
    assignees: [] as string[],
    reviewers: [] as string[],
    ...p,
  });

  it('puts each item in one section by the viewer role', () => {
    const assignedAndReviewer = item('1', { assignees: ['me'], reviewers: ['me'] });
    const ownNoAssignee = item('2', { author: 'me' });
    const ownButReviewer = item('3', { author: 'me', reviewers: ['me'] });
    const reviewOnly = item('4', { assignees: ['bob'], reviewers: ['me'] });
    const { mine, review } = splitByRole(
      [assignedAndReviewer, ownNoAssignee, ownButReviewer],
      [assignedAndReviewer, ownButReviewer, reviewOnly],
      'me',
    );
    expect(mine.map((m) => m.key)).toEqual(['1', '2']);
    expect(review.map((m) => m.key)).toEqual(['3', '4']);
  });

  it('reads people through the mapper (GitHub approvers count as reviewers)', () => {
    const pr = { ...item('1', { author: 'me' }), approvedBy: ['me'] };
    const { mine, review } = splitByRole([pr], [], 'me', (p) => ({
      ...p,
      reviewers: p.approvedBy,
    }));
    expect(mine).toEqual([]);
    expect(review).toEqual([pr]);
  });
});
