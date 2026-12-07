import { useLingui } from '@lingui/react/macro';
import { SquareTerminal } from 'lucide-react';
import { useLayoutEffect, useRef, type RefObject } from 'react';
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

/**
 * A session a workflow was started on this MR for (the MR-row / `axn-workflow
 * start` bindings record the MR url in their vars). Independent of the forge
 * plugins' per-session fetch, which can lag or fail (offline, signed out) and
 * lists nothing meanwhile — the binding is known the moment the session opens.
 */
const boundToMr = (session: ShellSession, url: string): boolean => {
  const vars = (session.pluginState?.['dev-workflow'] as { vars?: Record<string, unknown> } | undefined)?.vars;
  return !!vars && Object.values(vars).some((v) => typeof v === 'string' && sameUrl(v, url));
};
const sameUrl = (a: string | undefined, b: string) => !!a && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
const hasUrl = (items: { mrs?: Array<{ url?: string }>; prs?: Array<{ url?: string }> } | undefined, url: string) =>
  [...(items?.mrs ?? []), ...(items?.prs ?? [])].some((m) => sameUrl(m.url, url));

/**
 * Every session working on the MR at `url`, from what glab-mr/gh-pr already
 * fetched per session: the MRs on the session's own branch first, then
 * sessions that have it through a related folder (`pluginState.related`).
 * Sessions bound to the MR by a dev-workflow start (its url in the binding's
 * vars) count as own even before that fetch lands.
 * A session is listed once — its own branch wins over a related folder.
 */
export function sessionsForMr(sessions: ShellSession[], url: string): MrSessionLink[] {
  const own: MrSessionLink[] = [];
  const related: MrSessionLink[] = [];
  for (const session of sessions) {
    const states = FORGE_STATE_KEYS.map((k) => session.pluginState?.[k] as ForgeState | undefined);
    if (states.some((st) => hasUrl(st, url)) || boundToMr(session, url)) {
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

const COLUMN_SELECTOR = '[data-mr-action-column]';
/** The CSS variable carrying the widest column's width to every column. */
const COLUMN_WIDTH_VAR = '--mr-action-col-w';

/**
 * One width for every action column under the returned ref's element: the
 * widest column's natural width (its longest button, capped by the column's
 * own `max-w`). Columns read `--mr-action-col-w`; without it they size to
 * their content, which is what gets measured. Re-measured when anything
 * below changes — rows come and go, and the workflow buttons arrive late.
 */
export function useSharedActionColumnWidth<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const measure = () => {
      root.style.removeProperty(COLUMN_WIDTH_VAR);
      let widest = 0;
      for (const col of root.querySelectorAll<HTMLElement>(COLUMN_SELECTOR)) {
        widest = Math.max(widest, col.offsetWidth);
      }
      if (widest > 0) root.style.setProperty(COLUMN_WIDTH_VAR, `${widest}px`);
    };
    measure();
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    // attributes are not observed: setting the variable must not retrigger
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return ref;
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
    <span
      className="flex max-w-44 shrink-0 flex-col items-stretch gap-0.5 pt-0.5"
      style={{ width: `var(${COLUMN_WIDTH_VAR}, max-content)` }}
      data-mr-action-column=""
      data-testid="mr-action-column"
    >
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
