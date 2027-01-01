import { t } from '@lingui/core/macro';
import { GitCompareArrows } from 'lucide-react';
import { i18n } from '../../i18n';
import { git } from '../gitClient';
import { echoReply } from '../../shellQuote';
import type { TargetAction } from '../textTargets';
import type { PluginApi, SessionViewContext, SessionViewPlugin } from './plugin';

/**
 * Verdict of probing whether a hovered path has worktree changes — null when
 * it is not in a repo or clean. `selectFile` is the repo-relative path the
 * inspect view preselects (absent for directory probes).
 */
type PathProbe = { root: string; selectFile?: string } | null;

/**
 * Probing is two exec calls (toplevel + per-file status) run on every hover —
 * remember the verdict briefly so re-hovering the same path is instant. The
 * TTL also means a file saved between hovers shows the row within seconds.
 */
const pathProbeCache = new Map<string, { probe: PathProbe; at: number }>();
const PATH_PROBE_TTL_MS = 5_000;

function showChangesAction(
  api: SessionViewContext & PluginApi,
  root: string,
  selectFile?: string,
): TargetAction {
  return {
    id: 'git.show-changes',
    label: i18n._(t`Show changes`),
    tip: i18n._(t`Open the diff in the repo inspect view`),
    icon: <GitCompareArrows className="h-3.5 w-3.5" />,
    run: () => api.openTab({ path: root, kind: 'git', selectFile }),
  };
}

/**
 * Repo inspect plugin: contributes the "Git changes…" row to the git-status
 * repo context menu (opens a `git` session tab — a GitKraken-style view with
 * the working-copy diff, commit/amend UI, and the lane-graph history) and the
 * `axn-git` hidden command doing the same from the shell.
 *
 * The tab view itself lives in the app (`app/GitInspectView.tsx`, rendered
 * for `editors[].kind === 'git'`), so persisted git tabs keep working even
 * when this plugin is disabled — the plugin only owns the entry points.
 */
export const gitInspectPlugin: SessionViewPlugin = {
  id: 'git-inspect',
  title: 'git inspect',
  logo: 'GitCompareArrows',
  version: '0.1.0',
  dependsOn: [{ id: 'git-status', version: '>=0.1.0' }],
  settings: [
    {
      key: 'reviewAgent',
      label: 'Review agent',
      description:
        'Agent powering "Explain this change"/"Talk about this change" in the git view ' +
        '(runs in the session environment; the CLI must be on PATH there).',
      type: 'string',
      options: [
        { value: '', label: 'Off' },
        { value: 'devin', label: 'Devin' },
        { value: 'claude', label: 'Claude' },
        { value: 'agy', label: 'Antigravity' },
        { value: 'codex', label: 'Codex' },
      ],
      default: '',
    },
  ],
  repoMenuItems: (ctx, repo) => [
    {
      label: 'Git changes…',
      onClick: () => ctx.openTab({ path: repo.root, kind: 'git' }),
    },
  ],
  pathActions: async (path, ctx) => {
    const api = ctx.api();
    if (!api) return [];
    const cached = pathProbeCache.get(path.resolvedPath);
    if (cached && Date.now() - cached.at < PATH_PROBE_TTL_MS) {
      return cached.probe ? [showChangesAction(api, cached.probe.root, cached.probe.selectFile)] : [];
    }
    const remember = (probe: PathProbe): TargetAction[] => {
      pathProbeCache.set(path.resolvedPath, { probe, at: Date.now() });
      if (pathProbeCache.size > 64) {
        pathProbeCache.delete(pathProbeCache.keys().next().value!);
      }
      return probe ? [showChangesAction(api, probe.root, probe.selectFile)] : [];
    };
    try {
      const dir = path.isDir
        ? path.resolvedPath
        : path.resolvedPath.slice(0, Math.max(1, path.resolvedPath.lastIndexOf('/')));
      const root = (
        await git(api.session.id, dir, ['rev-parse', '--show-toplevel'])
      ).trim();
      if (!root) return remember(null);
      // Any porcelain line for the path means worktree changes — modified,
      // staged, renamed, conflicted, or untracked.
      const dirty = await git(api.session.id, root, [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--',
        path.resolvedPath,
      ]);
      if (!dirty.trim()) return remember(null);
      // A file under the root deep-links its diff; a changed directory (or a
      // path outside it) just opens the repo view.
      const selectFile =
        !path.isDir && path.resolvedPath.startsWith(`${root}/`)
          ? path.resolvedPath.slice(root.length + 1)
          : undefined;
      return remember({ root, selectFile });
    } catch {
      return remember(null);
    }
  },
  commands: [
    {
      name: 'axn-git',
      takesArg: true,
      run: async (ctx, arg) => {
        const cwd = (await ctx.getCwd()) ?? ctx.session.cwd;
        if (!cwd) return echoReply('axn-git: no working directory');
        try {
          const root = (
            await git(ctx.session.id, cwd, ['rev-parse', '--show-toplevel'])
          ).trim();
          if (!root) throw new Error('empty toplevel');
          // Optional arg is a compare ref (`axn-git origin/develop`) — the
          // view shows a "Changes vs <ref>" section (merge-base diff). An
          // unresolvable ref still opens the tab, minus the section.
          let warn: string | undefined;
          let base = arg || undefined;
          if (base) {
            const ok = await git(ctx.session.id, root, [
              'rev-parse',
              '--verify',
              '--quiet',
              base,
            ]).catch(() => '');
            if (!ok.trim()) {
              warn = `axn-git: unknown ref ${base}`;
              base = undefined;
            }
          }
          ctx.openTab({ path: root, kind: 'git', base });
          return warn ? echoReply(warn) : false;
        } catch {
          return echoReply('axn-git: not inside a git repository');
        }
      },
    },
  ],
};
