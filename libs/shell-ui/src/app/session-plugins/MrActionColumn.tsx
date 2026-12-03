import { useLingui } from '@lingui/react/macro';
import { SquareTerminal } from 'lucide-react';
import type { ShellSession } from '../../types';
import { mrActionProviders, type MrRef, type MrRowEnv } from './mrActions';

/** A session working on an MR — on its own branch, or through one of its related folders. */
export interface MrSessionLink {
  session: ShellSession;
  /** The related folder that carries the MR; absent when it is the session's own. */
  folder?: string;
}

/** The forge plugins' per-session state: own MRs/PRs, and per related folder. */
type ForgeState = {
  mrs?: Array<{ url?: string }>;
  prs?: Array<{ url?: string }>;
  related?: Record<string, { mrs?: Array<{ url?: string }>; prs?: Array<{ url?: string }> }>;
};

const FORGE_STATE_KEYS = ['glab-mr', 'gh-pr'];
const sameUrl = (a: string | undefined, b: string) => !!a && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
const hasUrl = (items: { mrs?: Array<{ url?: string }>; prs?: Array<{ url?: string }> } | undefined, url: string) =>
  [...(items?.mrs ?? []), ...(items?.prs ?? [])].some((m) => sameUrl(m.url, url));

/**
 * Every session working on the MR at `url`, from what glab-mr/gh-pr already
 * fetched per session: the MRs on the session's own branch first, then
 * sessions that have it through a related folder (`pluginState.related`).
 * A session is listed once — its own branch wins over a related folder.
 */
export function sessionsForMr(sessions: ShellSession[], url: string): MrSessionLink[] {
  const own: MrSessionLink[] = [];
  const related: MrSessionLink[] = [];
  for (const session of sessions) {
    const states = FORGE_STATE_KEYS.map((k) => session.pluginState?.[k] as ForgeState | undefined);
    if (states.some((st) => hasUrl(st, url))) {
      own.push({ session });
      continue;
    }
    for (const st of states) {
      const folder = Object.entries(st?.related ?? {}).find(([, s]) => hasUrl(s, url))?.[0];
      if (folder) {
        related.push({ session, folder });
        break;
      }
    }
  }
  return [...own, ...related];
}

const columnButton =
  'flex min-w-0 items-center gap-1 rounded border px-1 py-px text-left text-[11px] transition';

/**
 * The right-hand column of an MR/PR row in the overview: the sessions
 * working on it (jump buttons — dashed when the session has it through a
 * related folder), then the cross-plugin MR actions (dev-workflow's
 * workflow buttons), stacked. The widest button sets the column's width;
 * the others stretch to it.
 */
export function MrActionColumn({ mr, env }: { mr: MrRef; env: MrRowEnv }) {
  const { t } = useLingui();
  const providers = mrActionProviders();
  const links = sessionsForMr(env.sessions, mr.url);
  if (providers.length === 0 && links.length === 0) return null;
  return (
    <span className="flex max-w-44 shrink-0 flex-col items-stretch gap-0.5 pt-0.5" data-testid="mr-action-column">
      {links.map(({ session, folder }) => (
        <button
          key={session.id}
          type="button"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            env.selectSession(session.id);
          }}
          data-tip={folder ? t`Go to session ${session.name} — related folder ${folder}` : t`Go to session ${session.name}`}
          className={`${columnButton} ${
            folder ? 'border-dashed' : ''
          } border-[var(--border)] text-[var(--text-primary)] hover:border-[var(--accent)] hover:text-[var(--accent)]`}
        >
          <SquareTerminal className="h-2.5 w-2.5 shrink-0" />
          <span className="min-w-0 truncate">{session.name}</span>
        </button>
      ))}
      {providers.map((Provider, i) => (
        <Provider key={i} mr={mr} env={env} />
      ))}
    </span>
  );
}
