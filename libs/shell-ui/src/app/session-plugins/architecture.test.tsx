// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '@lingui/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../i18n';
import {
  ArchitectureView,
  CURATE_PROMPT,
  UPDATE_CURATED_PROMPT,
  agentLaunchLine,
  architecturePlugin,
  decomposePrompt,
  openArchitectureTab,
} from './architecture';
import { clearScanCache } from './architectureModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  clearScanCache();
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  root = undefined;
});

const SCAN = JSON.stringify({
  root: '/repo',
  name: 'repo',
  git: { branch: 'main' },
  manifests: [{ file: 'package.json', kind: 'npm' }],
  tree: ['apps/'],
  sources: { ts: 2 },
  notables: [],
});

function fakeApi(files: Record<string, string>, opts: { repo?: boolean } = {}) {
  const has = (p: string) => p in files || Object.keys(files).some((f) => f.startsWith(`${p}/`));
  return {
    session: { id: 's1', cwd: '/repo/apps' },
    pluginSettings: {},
    getCwd: async () => '/repo/apps',
    exec: vi.fn(async (cmd: string) => {
      if (cmd.startsWith('git ')) return opts.repo === false ? '' : '/repo\nabc1234\n';
      return SCAN;
    }),
    readFile: async (p: string) => files[p] ?? Promise.reject(new Error('ENOENT')),
    listDir: async () => null,
    statPath: async (p: string) => (has(p) ? { path: p } : null),
    openTab: vi.fn(),
    openSubShell: vi.fn(),
  };
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function renderWith(api: ReturnType<typeof fakeApi>, path = '/repo', agent = 'claude') {
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <I18nProvider i18n={i18n}>
        <ArchitectureView
          tab={{ id: 'pl-1', kind: 'plugin', plugin: 'architecture', path }}
          api={api as never}
          isVisible
          agent={agent}
        />
      </I18nProvider>,
    );
  });
  await settle();
}

const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

describe('architecture tab', () => {
  it('shows curated components and scans only on request', async () => {
    const api = fakeApi({
      'apps/ui/x.ts': '',
      '.axn-dev/architecture/architecture.yaml':
        'system: { name: Demo }\ncomponents:\n  - id: ui\n    name: UI app\n    paths: [apps/ui, apps/gone]\n',
    });
    await renderWith(api);
    const text = host.textContent ?? '';
    expect(text).toContain('Demo');
    expect(text).toContain('UI app');
    expect(text).toContain('1 referenced paths do not exist');
    expect(api.exec.mock.calls.some(([c]) => c.startsWith('axn-dev'))).toBe(false);

    act(() => button('apps/ui')!.click());
    expect(api.openTab).toHaveBeenCalledWith({ path: '/repo/apps/ui', kind: 'browser' });

    act(() => button('Scan repository')!.click());
    await settle();
    expect(host.textContent).toContain('package.json');
    expect(host.textContent).toContain('repo · main @ abc1234');
    expect(api.exec.mock.calls.filter(([c]) => c.startsWith('axn-dev')).length).toBe(1);
  });

  it('prepares the curated file with the configured agent', async () => {
    const api = fakeApi({});
    await renderWith(api);
    expect(host.textContent).toContain('Copy agent prompt');
    act(() => button('Prepare with agent')!.click());
    expect(api.openSubShell).toHaveBeenCalledWith(
      agentLaunchLine('claude', CURATE_PROMPT),
      '/repo',
      'Architecture agent',
      'claude',
    );
  });

  it('titles the curated card and re-runs the agent on an existing file', async () => {
    const api = fakeApi({
      '.axn-dev/architecture/architecture.yaml': 'system: { name: Demo }\ncomponents:\n  - id: ui\n    name: UI app\n',
    });
    await renderWith(api);
    const card = [...host.querySelectorAll('section')].find((s) => s.textContent?.includes('UI app'))!;
    expect(card.querySelector('h3')?.textContent).toContain('Components');
    expect(card.querySelector('h3')?.textContent).not.toContain('Demo');
    act(() => button('Update with agent')!.click());
    expect(api.openSubShell).toHaveBeenCalledWith(
      agentLaunchLine('claude', UPDATE_CURATED_PROMPT),
      '/repo',
      'Architecture agent',
      'claude',
    );
    act(() => button('Edit file')!.click());
    expect(api.openTab).toHaveBeenCalledWith({ path: '/repo/.axn-dev/architecture/architecture.yaml', kind: 'editor' });
  });

  it('runs axn-dev c4model init and render from the C4 card', async () => {
    const api = fakeApi({
      '.axn-dev/c4model/sso/meta.yaml': 'title: SSO\n',
      '.axn-dev/c4model/sso/levels/01-context.md': '# Context',
    });
    api.listDir = (async (p: string) => {
      if (p === '.axn-dev/c4model') return [{ name: 'sso', isFile: false, isDirectory: true, isSymlink: false }];
      if (p.endsWith('/levels')) return [{ name: '01-context.md', isFile: true, isDirectory: false, isSymlink: false }];
      return null;
    }) as never;
    await renderWith(api);
    act(() => button('Render')!.click());
    await settle();
    expect(api.exec).toHaveBeenCalledWith(`axn-dev c4model render --dir '.axn-dev/c4model/sso'`, '/repo');
    act(() => button('Scaffold')!.click());
    await settle();
    expect(api.exec).toHaveBeenCalledWith(`axn-dev c4model init --title 'repo system'`, '/repo');
    act(() => button('Decompose with agent')!.click());
    expect(api.openSubShell).toHaveBeenCalledWith(
      agentLaunchLine('claude', decomposePrompt('repo system')),
      '/repo',
      'C4 agent',
      'claude',
    );
  });

  it('lists the rendered document and every level as one list', async () => {
    const api = fakeApi({
      '.axn-dev/c4model/sso/meta.yaml': 'title: SSO\n',
      '.axn-dev/c4model/sso/c4-decomposition.md': '# SSO',
      '.axn-dev/c4model/sso/levels/01-context.md': '# Context',
      '.axn-dev/c4model/sso/levels/02-containers.md': '<!-- stub -->',
    });
    api.listDir = (async (p: string) => {
      if (p === '.axn-dev/c4model') return [{ name: 'sso', isFile: false, isDirectory: true, isSymlink: false }];
      if (p.endsWith('/levels'))
        return ['01-context.md', '02-containers.md'].map((name) => ({
          name,
          isFile: true,
          isDirectory: false,
          isSymlink: false,
        }));
      return null;
    }) as never;
    await renderWith(api);
    const rows = [...host.querySelectorAll('[data-testid="c4-documents"] li')].map((li) => li.textContent);
    expect(rows).toEqual([
      'Full documentc4-decomposition.md',
      'Level 1 · Context01-context.md',
      'Level 2 · Containersstub02-containers.md',
    ]);
    expect(button('Open document')).toBeUndefined();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="c4-documents"] li button')!.click());
    expect(api.openTab).toHaveBeenCalledWith({ path: '/repo/.axn-dev/c4model/sso/c4-decomposition.md', kind: 'preview' });
  });

  it('shows a failed axn-dev call on the C4 card', async () => {
    const api = fakeApi({});
    api.exec.mockImplementation(async (cmd: string) => {
      if (cmd.startsWith('git ')) return '/repo\nabc1234\n';
      throw new Error('axn-dev: command not found');
    });
    await renderWith(api);
    act(() => button('Scaffold')!.click());
    await settle();
    expect(host.textContent).toContain('axn-dev: command not found');
  });

  it('hides the agent button when no agent is set', async () => {
    await renderWith(fakeApi({}), '/repo', '');
    expect(button('Prepare with agent')).toBeUndefined();
    expect(button('Decompose with agent')).toBeUndefined();
  });

  it('explains a directory outside a repository', async () => {
    await renderWith(fakeApi({}, { repo: false }), '/tmp/x');
    expect(host.textContent).toContain('Not inside a Git repository');
    expect(host.textContent).toContain('/tmp/x');
  });
});

describe('entry point', () => {
  it('opens one tab per repo from the session menu, at the repo root', async () => {
    const api = fakeApi({});
    const items = architecturePlugin.sessionMenuItems!(api as never, {} as never);
    expect(items.map((i) => i.label)).toEqual(['Architecture']);
    await openArchitectureTab(api as never);
    expect(api.openTab).toHaveBeenCalledWith({ kind: 'plugin', path: '/repo', label: 'Architecture' });
  });

  it('is not a rail tool', () => {
    expect(architecturePlugin.renderRail).toBeUndefined();
    expect(architecturePlugin.renderView).toBeUndefined();
  });

  it('builds launch lines per agent CLI', () => {
    expect(agentLaunchLine('claude', "it's")).toBe(`claude 'it'\\''s'`);
    expect(agentLaunchLine('devin', 'x')).toBe(`devin -- 'x'`);
    expect(agentLaunchLine('agy', 'x')).toBe(`agy -i 'x'`);
  });
});
