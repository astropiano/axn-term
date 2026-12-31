import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliTimeoutMarker, forgeShellCommand } from './forge';
import { ghIssueAdapter } from './ghIssues';

// Runs the generated command lines in a real sh, with a fake `gh` on PATH:
// matching parts of the text did not notice that the query never ran.
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'axn-gh-issues-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(command: string, gh: string) {
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$*" >> "${dir}/calls"\n${gh}\n`, { mode: 0o755 });
  const res = spawnSync('/bin/sh', ['-c', command], {
    env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir },
    encoding: 'utf8',
    timeout: 20_000,
  });
  return { ...res, calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') };
}

const commands = {
  search: ghIssueAdapter.searchCommand('repo:o/r is:open', 'github.com'),
  issue: ghIssueAdapter.projectIssueCommand('o/r', 5, 'github.com'),
};

describe.each(Object.entries(commands))('gh-issues %s command', (_name, command) => {
  it('asks once and prints the answer when the project fields are allowed', () => {
    const res = run(command, `echo '{"data":1}'`);
    expect(res).toMatchObject({ status: 0, stdout: '{"data":1}\n', stderr: '' });
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]).toMatch(/^api graphql .*projectItems/);
  });

  it('asks again without them when the first query fails, and drops its partial answer', () => {
    const res = run(command, `case "$*" in *projectItems*) echo partial; echo scope >&2; exit 1;; *) echo ok;; esac`);
    expect(res).toMatchObject({ status: 0, stdout: 'ok\n', stderr: '' });
    expect(res.calls).toHaveLength(2);
  });

  it('fails with the error of the second query', () => {
    const res = run(command, 'echo "HTTP 401" >&2; exit 4');
    expect(res).toMatchObject({ status: 4, stdout: '', stderr: 'HTTP 401\n' });
  });
});

it('stops a gh that hangs inside a composed command at the deadline', () => {
  const started = Date.now();
  const res = run(forgeShellCommand('gh', '{ out=$(gh first 2>/dev/null) && echo "$out" || gh second; }', 1), 'exec sleep 30');
  expect(Date.now() - started).toBeLessThan(6000);
  expect(res.status).not.toBe(0);
  expect(res.stderr).toContain(cliTimeoutMarker('gh'));
  expect(res.calls).toEqual(['first']);
});
