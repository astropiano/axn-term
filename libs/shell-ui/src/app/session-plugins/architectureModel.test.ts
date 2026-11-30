import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirEntry } from '@axn-term/session-backend';
import {
  clearScanCache,
  dependents,
  levelLabel,
  levelWritten,
  loadArchitecture,
  loadScan,
  parseCurated,
  parseMeta,
  parseScan,
  resolveRepo,
  type ArchitectureIO,
} from './architectureModel';

const SCAN = {
  root: '/repo',
  name: 'repo',
  git: { branch: 'main', remote: 'git@example.com:x/repo.git' },
  readme: { path: 'README.md', excerpt: 'Hello' },
  manifests: [{ file: 'package.json', kind: 'npm' }],
  tree: ['apps/', 'libs/'],
  sources: { ts: 3 },
  notables: ['Dockerfile'],
};

describe('parseScan', () => {
  it('reads the JSON between surrounding log lines', () => {
    const scan = parseScan(`warming up\n${JSON.stringify(SCAN)}\n`);
    expect(scan.name).toBe('repo');
    expect(scan.sources).toEqual({ ts: 3 });
  });

  it('defaults optional fields', () => {
    const scan = parseScan(JSON.stringify({ root: '/a/b', tree: [], manifests: [] }));
    expect(scan).toMatchObject({ name: 'b', sources: {}, notables: [] });
  });

  it('rejects output without a scan', () => {
    expect(() => parseScan('command not found: axn-dev')).toThrow('command not found');
    expect(() => parseScan('{ nope }')).toThrow('not valid JSON');
    expect(() => parseScan('{"root": 1}')).toThrow('unrecognized');
  });
});

describe('parseCurated', () => {
  it('parses components and normalizes depends-on', () => {
    const { model, issues } = parseCurated(`
system: { name: demo, description: The demo }
components:
  - id: ui
    name: UI
    kind: app
    paths: [apps/ui]
    depends-on: [core]
  - id: core
    paths: libs/core
`);
    expect(issues).toEqual([]);
    expect(model.system).toEqual({ name: 'demo', description: 'The demo' });
    expect(model.components).toEqual([
      { id: 'ui', name: 'UI', kind: 'app', description: undefined, paths: ['apps/ui'], dependsOn: ['core'] },
      { id: 'core', name: 'core', kind: undefined, description: undefined, paths: ['libs/core'], dependsOn: [] },
    ]);
    expect(dependents(model, 'core').map((c) => c.id)).toEqual(['ui']);
  });

  it('reports invalid entries, duplicates and unknown dependencies', () => {
    const { model, issues } = parseCurated(`
components:
  - name: no id
  - id: a
    depends-on: [ghost]
  - id: a
  - 42
`);
    expect(model.components.map((c) => c.id)).toEqual(['a']);
    expect(issues).toEqual([
      'components[0] has no id.',
      "Component id 'a' is used more than once.",
      'components[3] is not a mapping.',
      "'a' depends on unknown component 'ghost'.",
    ]);
  });

  it('accepts an empty file and refuses broken YAML', () => {
    expect(parseCurated('').model.components).toEqual([]);
    expect(() => parseCurated('components: [')).toThrow('not valid YAML');
    expect(() => parseCurated('- a\n- b')).toThrow('must be a mapping');
  });
});

describe('c4 helpers', () => {
  it('labels level files', () => {
    expect(levelLabel('01-context.md')).toBe('Context');
    expect(levelLabel('03-components.md')).toBe('Components');
    expect(levelLabel('deployment_view.md')).toBe('Deployment view');
  });

  it('treats a stub comment as unwritten', () => {
    expect(levelWritten('<!-- Level 2 — Containers.\nAudience: … -->\n')).toBe(false);
    expect(levelWritten('<!-- stub -->\n# Containers\nThe app.')).toBe(true);
  });

  it('reads meta.yaml, including an unquoted date', () => {
    expect(parseMeta('title: "SSO"\ndate: 2026-11-27\n')).toEqual({ title: 'SSO', date: '2026-11-27' });
    expect(parseMeta(': :')).toEqual({});
  });
});

/** In-memory repo for the loader. */
function fakeIO(files: Record<string, string>, opts: { scan?: string | Error } = {}) {
  const exec = vi.fn(async (cmd: string) => {
    if (cmd.startsWith('git ')) return '/repo\nabc1234\n';
    if (cmd.startsWith('axn-dev ')) {
      if (opts.scan instanceof Error) throw opts.scan;
      return opts.scan ?? JSON.stringify(SCAN);
    }
    throw new Error(`unexpected ${cmd}`);
  });
  const has = (p: string) => p in files || Object.keys(files).some((f) => f.startsWith(`${p}/`));
  const io: ArchitectureIO = {
    exec,
    readFile: async (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
    listDir: async (p) => {
      if (!has(p)) return null;
      const names = new Map<string, DirEntry>();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(`${p}/`)) continue;
        const [name, ...rest] = f.slice(p.length + 1).split('/');
        names.set(name, { name, isFile: rest.length === 0, isDirectory: rest.length > 0, isSymlink: false });
      }
      return [...names.values()];
    },
    statPath: async (p) => (has(p) ? ({ path: p, isDirectory: !(p in files) } as never) : null),
  };
  return { io, exec };
}

describe('loader', () => {
  beforeEach(() => clearScanCache());

  it('resolves root and commit, and refuses a non-repo', async () => {
    const { io } = fakeIO({});
    await expect(resolveRepo(io, '/repo/sub')).resolves.toEqual({ root: '/repo', commit: 'abc1234' });
    const none: ArchitectureIO = { ...io, exec: async () => '' };
    await expect(resolveRepo(none, '/tmp')).rejects.toThrow('not-a-repo');
  });

  it('caches the scan per root and commit unless forced', async () => {
    const { io, exec } = fakeIO({});
    const repo = { root: '/repo', commit: 'abc1234' };
    await loadScan(io, repo);
    await loadScan(io, repo);
    await loadScan(io, { ...repo, commit: 'def5678' });
    await loadScan(io, repo, true);
    expect(exec.mock.calls.filter(([c]) => c.startsWith('axn-dev')).length).toBe(3);
  });

  it('loads curated files and c4 workdirs, flagging missing paths', async () => {
    const { io } = fakeIO({
      'apps/ui/main.ts': '',
      '.axn-dev/architecture/architecture.yaml':
        'components:\n  - id: ui\n    paths: [apps/ui, apps/gone]\n',
      '.axn-dev/c4model/sso/meta.yaml': 'title: SSO login\ndate: 2026-11-27\n',
      '.axn-dev/c4model/sso/levels/01-context.md': '# Context\n```mermaid\nC4Context\n```',
      '.axn-dev/c4model/sso/levels/02-containers.md': '<!-- stub -->',
      '.axn-dev/c4model/sso/c4-decomposition.md': '# SSO',
    });
    const snap = await loadArchitecture(io, { root: '/repo', commit: 'abc1234' }, 'run');
    expect(snap.scan?.name).toBe('repo');
    expect(snap.curated?.model.components.map((c) => c.id)).toEqual(['ui']);
    expect(snap.missingPaths).toEqual(['apps/gone']);
    expect(snap.c4).toEqual([
      {
        slug: 'sso',
        path: '.axn-dev/c4model/sso',
        title: 'SSO login',
        date: '2026-11-27',
        rendered: '.axn-dev/c4model/sso/c4-decomposition.md',
        levels: [
          {
            file: '01-context.md',
            path: '.axn-dev/c4model/sso/levels/01-context.md',
            label: 'Context',
            written: true,
            hasDiagram: true,
          },
          {
            file: '02-containers.md',
            path: '.axn-dev/c4model/sso/levels/02-containers.md',
            label: 'Containers',
            written: false,
            hasDiagram: false,
          },
        ],
      },
    ]);
  });

  it('keeps curated data when the scan fails, and the scan when the YAML is broken', async () => {
    const { io } = fakeIO(
      { '.axn-dev/architecture/architecture.yaml': 'components: [' },
      { scan: new Error('axn-dev: command not found') },
    );
    const snap = await loadArchitecture(io, { root: '/repo', commit: 'abc1234' }, 'run');
    expect(snap.scanError).toBe('axn-dev: command not found');
    expect(snap.curatedError).toContain('not valid YAML');
    expect(snap.c4).toEqual([]);

    const ok = fakeIO({ '.axn-dev/architecture/architecture.yaml': 'components: [' });
    const snap2 = await loadArchitecture(ok.io, { root: '/repo', commit: 'abc1234' }, 'run');
    expect(snap2.scan).toBeDefined();
    expect(snap2.curated).toBeUndefined();
  });

  it('never runs axn-dev unless asked, but reuses an earlier scan', async () => {
    const { io, exec } = fakeIO({});
    const repo = { root: '/repo', commit: 'abc1234' };
    expect((await loadArchitecture(io, repo)).scan).toBeUndefined();
    expect(exec.mock.calls.some(([c]) => c.startsWith('axn-dev'))).toBe(false);
    await loadArchitecture(io, repo, 'run');
    expect((await loadArchitecture(io, repo)).scan?.name).toBe('repo');
    expect(exec.mock.calls.filter(([c]) => c.startsWith('axn-dev')).length).toBe(1);
  });

  it('reports no curated data for a repo without .axn-dev', async () => {
    const { io } = fakeIO({});
    const snap = await loadArchitecture(io, { root: '/repo', commit: 'abc1234' });
    expect(snap.curated).toBeUndefined();
    expect(snap.curatedError).toBeUndefined();
    expect(snap).toMatchObject({ c4: [], missingPaths: [] });
  });
});
