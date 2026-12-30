// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionBackend } from '@axn-term/session-backend';
import { SessionBackendProvider } from '../../services';
import { storyBackend } from '../storyMocks';
import { DOCKER_STATS_CMD, dockerPlugin, parseDockerAvailability, parseDockerLive } from './docker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('DOCKER_STATS_CMD run by sh', () => {
  let dir = '';
  const log = () => readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean);
  const infoCalls = () => log().filter((line) => line.startsWith('info')).length;

  /**
   * A `docker` that logs its argv. `info` prints `infoJson` for `--format` and
   * exits with `formatExit`; plain `info` exits with `plainExit`.
   */
  function fakeDocker(opts: { infoJson: string; formatExit?: number; plainExit?: number }) {
    writeFileSync(join(dir, 'info.json'), `${opts.infoJson}\n`);
    writeFileSync(
      join(dir, 'docker'),
      `#!/bin/sh
echo "$*" >>'${dir}/log'
case "$1 $2" in
  'info --format') cat '${dir}/info.json'; exit ${opts.formatExit ?? 0} ;;
  'info '*) exit ${opts.plainExit ?? 0} ;;
  'ps -a') printf 'running\\nexited\\n' ;;
  'ps -q') echo c1 ;;
  'stats '*) echo '50.00%|1GiB / 8GiB' ;;
  'exec '*) printf '6\\nMemTotal: 1000 kB\\nMemAvailable: 400 kB\\ncpu  1 2 3 4 5\\n' ;;
esac
`,
      { mode: 0o755 },
    );
  }

  function runProbe(path = `${dir}:${process.env.PATH}`): string {
    const r = spawnSync('/bin/sh', ['-c', DOCKER_STATS_CMD], { env: { PATH: path }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'axn-docker-'));
    writeFileSync(join(dir, 'log'), '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('asks for docker info once and passes its JSON on unchanged', () => {
    // The escapes must survive the shell: dash's echo would expand them.
    const infoJson = String.raw`{"NCPU":4,"MemTotal":8000,"Name":"colima","Warnings":["a\nb \\ \"ServerErrors\": c"]}`;
    fakeDocker({ infoJson });
    const out = runProbe();
    expect(infoCalls()).toBe(1);
    expect(out.split('\n')).toContain(infoJson);
    expect(parseDockerAvailability(out)).toBe('ok');
    expect(parseDockerLive(out)).toMatchObject({
      running: 1,
      stopped: 1,
      cpuPercent: 50,
      cpuCount: 6,
      memTotalBytes: 1000 * 1024,
      vmBacked: true,
    });
  });

  it('passes podman info on, the fallback when no container can be probed', () => {
    fakeDocker({ infoJson: '{"host":{"cpus":20,"memTotal":4096}}' });
    const limits = runProbe().replace(/==vm==[^]*/, '==vm==\nunavailable');
    expect(parseDockerLive(limits)).toMatchObject({ cpuCount: 20, memTotalBytes: 4096 });
  });

  // docker 19.03 to 27 exit 0 for `info --format` without a daemon and only
  // say so in ServerErrors; 18.09, 28+ and podman exit non-zero.
  it.each([
    { cli: 'exits 0 with ServerErrors', infoJson: '{"NCPU":0,"ServerErrors":["Cannot connect"],"ClientInfo":{}}', formatExit: 0 },
    { cli: 'exits 1 with client-only JSON', infoJson: '{"NCPU":0,"ClientInfo":{}}', formatExit: 1 },
    { cli: 'exits 125 without output', infoJson: '', formatExit: 125 },
  ])('reports daemon-down when docker info $cli', ({ infoJson, formatExit }) => {
    fakeDocker({ infoJson, formatExit, plainExit: 1 });
    const out = runProbe();
    expect(parseDockerAvailability(out)).toBe('daemon-down');
    expect(parseDockerLive(out)).toBeNull();
    expect(log()).toHaveLength(1);
  });

  it('reports no-cli without a docker on PATH', () => {
    expect(parseDockerAvailability(runProbe(dir))).toBe('no-cli');
  });
});

describe('the rail while the app is hidden', () => {
  let root: Root;
  let host: HTMLDivElement;
  let live = 0;
  let disk = 0;
  const backend = {
    ...storyBackend,
    exec: async (_id: string, command: string) => {
      if (command === DOCKER_STATS_CMD) live += 1;
      else disk += 1;
      return '==states==\nrunning\n';
    },
  } as unknown as SessionBackend;

  let hidden = false;
  const setHidden = (value: boolean) => {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const counts = () => ({ live, disk });

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    hidden = false;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const rail = dockerPlugin.renderRail!({
      sessions: [],
      pluginSettings: {},
      setAppAttention: () => {},
      viewActive: false,
      toggleView: () => {},
    } as unknown as Parameters<NonNullable<typeof dockerPlugin.renderRail>>[0]);
    await act(async () => root.render(<SessionBackendProvider backend={backend}>{rail}</SessionBackendProvider>));
    live = 0;
    disk = 0;
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('polls while visible', async () => {
    await advance(60_000);
    expect(counts()).toEqual({ live: 4, disk: 1 });
  });

  it('runs no probe while hidden and catches up once', async () => {
    setHidden(true);
    await advance(60_000);
    expect(counts()).toEqual({ live: 0, disk: 0 });
    await act(async () => setHidden(false));
    expect(counts()).toEqual({ live: 1, disk: 1 });
    await advance(15_000);
    expect(counts()).toEqual({ live: 2, disk: 1 });
  });

  it('does not probe on becoming visible when no tick was missed', async () => {
    setHidden(true);
    await advance(5_000);
    await act(async () => setHidden(false));
    expect(counts()).toEqual({ live: 0, disk: 0 });
  });

  it('stops listening on unmount', async () => {
    setHidden(true);
    await advance(60_000);
    act(() => root.unmount());
    setHidden(false);
    expect(counts()).toEqual({ live: 0, disk: 0 });
  });
});
