import { useEffect, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ContextMenu, menuItemClass } from '../../../ContextMenu';
import { SessionIconGlyph } from '../../iconGlyph';
import { useIconBag } from '../../iconModel';
import { StatusChip } from '../../StatusChip';
import { TONE_BY_CATEGORY } from '../jira';
import {
  Bell,
  Bookmark,
  Bug,
  CircleCheck,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  ListTree,
  Sparkles,
  SquareCheck,
  SquareTerminal,
  StickyNote,
  TrendingUp,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { previewContainStyle, previewLinkClick } from '../../preview-plugins/html';
import { renderMarkdown } from '../mrDescription';
import type { LinkedSession, StateCategory, TodoEntry, TrackerItem, TrackerKind, TrackerLabel, TrackerUser } from './model';

/** Category → the dot/icon colour used across board, inbox and detail. */
export const CATEGORY_COLOR: Record<StateCategory, string> = {
  new: 'var(--green)',
  indeterminate: 'var(--yellow)',
  done: 'var(--magenta)',
};

/** The state glyph GitHub/GitLab users already read: open, draft, merged, closed. */
export function KindIcon({
  kind,
  status,
  category,
  neutral,
  className = 'h-3.5 w-3.5',
}: {
  kind: TrackerKind;
  status?: string;
  category?: StateCategory;
  /** The state is unknown (inbox): draw the kind only, in the neutral tone. */
  neutral?: boolean;
  className?: string;
}) {
  const s = status?.toLowerCase();
  const style = (color: string) => ({ color: neutral ? 'var(--text-secondary)' : color });
  if (kind === 'draft') return <StickyNote className={className} style={style('var(--text-tertiary)')} />;
  if (kind === 'other') return <Bell className={className} style={style('var(--text-secondary)')} />;
  if (kind === 'pull') {
    if (s === 'merged') return <GitMerge className={className} style={style('var(--magenta)')} />;
    if (s === 'closed') return <GitPullRequestClosed className={className} style={style('var(--red)')} />;
    if (s === 'draft') return <GitPullRequestDraft className={className} style={style('var(--text-tertiary)')} />;
    return <GitPullRequest className={className} style={style('var(--green)')} />;
  }
  if (category === 'done') {
    if (s === 'not planned') return <CircleSlash className={className} style={style('var(--text-tertiary)')} />;
    return <CircleCheck className={className} style={style('var(--magenta)')} />;
  }
  return <CircleDot className={className} style={style(category === 'indeterminate' ? 'var(--yellow)' : 'var(--green)')} />;
}

/** The glyph of an issue type (Jira's Bug, Story, Task, Epic, Sub-task, …); undefined for an unknown one. */
export function issueTypeGlyph(type: string | undefined): { Icon: LucideIcon; color: string } | undefined {
  const t = type?.toLowerCase().trim();
  if (!t) return undefined;
  if (/bug|defect|incident/.test(t)) return { Icon: Bug, color: 'var(--red)' };
  if (/epic/.test(t)) return { Icon: Zap, color: 'var(--violet)' };
  if (/sub-?task/.test(t)) return { Icon: ListTree, color: 'var(--text-secondary)' };
  if (/story/.test(t)) return { Icon: Bookmark, color: 'var(--green)' };
  if (/improvement|enhancement/.test(t)) return { Icon: TrendingUp, color: 'var(--cyan)' };
  if (/feature/.test(t)) return { Icon: Sparkles, color: 'var(--green)' };
  if (/task|spike|chore|to-?do/.test(t)) return { Icon: SquareCheck, color: 'var(--blue)' };
  return undefined;
}

/** The icon-bag key of an issue type's custom icon: `ticket.bug`, `ticket.new-feature`. */
export function ticketIconKey(type: string): string {
  return `ticket.${type.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`;
}

/**
 * An issue type's icon: the one configured in the icon bag under
 * `ticket.<type>` (a Lucide name or an inline `<svg>`, `customIcons` in
 * config.yaml), else the built-in glyph for the common types (`issueTypeGlyph`),
 * else `fallback`. A custom icon takes the built-in colour of its type, or the
 * neutral one.
 */
export function IssueTypeIcon({
  type,
  fallback,
  className = 'h-3.5 w-3.5',
}: {
  type: string;
  /** Drawn when the type has neither a custom nor a built-in icon. */
  fallback?: ReactNode;
  className?: string;
}) {
  const bag = useIconBag();
  const g = issueTypeGlyph(type);
  const custom = bag[ticketIconKey(type)];
  if (custom) {
    return (
      <span className="inline-flex shrink-0" data-tip={type} style={{ color: g?.color ?? 'var(--text-secondary)' }}>
        <SessionIconGlyph value={custom} className={className} />
      </span>
    );
  }
  if (!g) return <>{fallback ?? null}</>;
  return (
    <span className="inline-flex shrink-0" data-tip={type}>
      <g.Icon className={className} style={{ color: g.color }} />
    </span>
  );
}

/**
 * An item's status as the chip the session panel already uses for a Jira
 * ticket (`StatusChip`): the status category's tone — to do gray, in progress
 * yellow, done green — or the colour configured for that status
 * (`status-colors`, via the provider's `statusColor`).
 */
export function StatusPill({ status, category, color }: { status?: string; category?: StateCategory; color?: string }) {
  if (!status) return null;
  return (
    <StatusChip tone={TONE_BY_CATEGORY[category ?? ''] ?? 'neutral'} color={color} tip={status}>
      <span className="truncate">{status}</span>
    </StatusChip>
  );
}

export const itemIcon = (item: TrackerItem, className?: string) =>
  item.kind === 'issue' && item.type ? (
    <IssueTypeIcon
      type={item.type}
      className={className}
      fallback={<KindIcon kind={item.kind} status={item.status} category={item.category} className={className} />}
    />
  ) : (
    <KindIcon kind={item.kind} status={item.status} category={item.category} className={className} />
  );

/** The inbox row's icon: the issue type when the tracker says it, else the neutral kind glyph. */
export const todoIcon = (todo: TodoEntry, className?: string) =>
  todo.kind === 'issue' && todo.type ? (
    <IssueTypeIcon type={todo.type} className={className} fallback={<KindIcon kind={todo.kind} neutral className={className} />} />
  ) : (
    <KindIcon kind={todo.kind} neutral className={className} />
  );

/**
 * "A session works on this", as a terminal icon that goes there: one session
 * — straight to it; several — a menu to pick from. Inside a card or row that
 * is itself a button, so it is a span with the button role and keeps the click
 * (and the pointer, for drag handles) to itself. The sessions are asked for
 * when it is clicked, so a list of many rows pays nothing for them.
 */
export function SessionJump({
  sessionsOf,
  onJump,
  count,
  tip,
  className = 'h-3 w-3',
}: {
  sessionsOf: () => LinkedSession[];
  /** Go to a session. */
  onJump: (sessionId: string) => void;
  /** More than one: shown next to the icon. */
  count?: number;
  /** Tooltip; default: "Go to the session working on this" (a menu when several). */
  tip?: string;
  className?: string;
}) {
  const { t } = useLingui();
  const [menu, setMenu] = useState<{ x: number; y: number; sessions: LinkedSession[] } | null>(null);
  const label = tip ?? ((count ?? 1) > 1 ? t`Sessions working on this — choose one` : t`Go to the session working on this`);
  const open = (x: number, y: number) => {
    const sessions = sessionsOf();
    if (sessions.length === 1) onJump(sessions[0]!.id);
    else if (sessions.length > 1) setMenu({ x, y, sessions });
  };
  // Events inside the menu are React children of the card/row: keep them from opening it.
  const swallow = { onClick: (e: React.SyntheticEvent) => e.stopPropagation(), onPointerDown: (e: React.SyntheticEvent) => e.stopPropagation() };
  return (
    <>
      <span
        role="button"
        tabIndex={0}
        data-tip={label}
        aria-label={label}
        aria-haspopup={(count ?? 1) > 1 ? 'menu' : undefined}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          open(r.left, r.bottom + 2);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            open(r.left, r.bottom + 2);
          }
        }}
        className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-0.5 rounded-[var(--radius-sm)] p-0.5 text-[var(--accent)] hover:bg-[var(--fill-2)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
      >
        <SquareTerminal className={className} />
        {(count ?? 0) > 1 && <span className="pr-0.5 text-[11px] tabular-nums leading-none">{count}</span>}
      </span>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} widthClass="w-72" onClose={() => setMenu(null)}>
          <div className="p-1" {...swallow}>
            {menu.sessions.map((s) => (
              <button
                key={s.id}
                type="button"
                className={menuItemClass}
                data-tip={s.tip}
                onClick={() => {
                  setMenu(null);
                  onJump(s.id);
                }}
              >
                <SquareTerminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span className="min-w-0 truncate">{s.label}</span>
              </button>
            ))}
          </div>
        </ContextMenu>
      )}
    </>
  );
}

const initials = (u: TrackerUser) =>
  (u.name || u.login)
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('') || '?';

/** Round avatar; initials on a neutral fill when there is no image or it fails. */
export function Avatar({ user, size = 18 }: { user: TrackerUser; size?: number }) {
  const [broken, setBroken] = useState(false);
  const label = user.name ? `${user.name} (${user.login})` : user.login;
  const box = { width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.42)) };
  if (user.avatarUrl && !broken) {
    return (
      <img
        src={user.avatarUrl}
        alt=""
        data-tip={label}
        onError={() => setBroken(true)}
        style={box}
        className="shrink-0 rounded-full bg-[var(--fill-2)] shadow-[0_0_0_1.5px_var(--raised)]"
      />
    );
  }
  return (
    <span
      data-tip={label}
      style={box}
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--fill-2)] font-semibold text-[var(--text-secondary)] shadow-[0_0_0_1.5px_var(--raised)]"
    >
      {initials(user)}
    </span>
  );
}

/** Up to three overlapping avatars plus a `+n`. */
export function AvatarStack({ users, size = 18 }: { users: TrackerUser[]; size?: number }) {
  if (users.length === 0) return null;
  const shown = users.slice(0, 3);
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      {shown.map((u) => (
        <Avatar key={u.login} user={u} size={size} />
      ))}
      {users.length > shown.length && (
        <span className="pl-2 text-[11px] tabular-nums text-[var(--text-tertiary)]">+{users.length - shown.length}</span>
      )}
    </span>
  );
}

/** A label as a quiet pill: the tracker's colour as a dot, never as a fill. */
export function LabelPill({ label }: { label: TrackerLabel }) {
  return (
    <span className="inline-flex h-[18px] max-w-[11rem] shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px] leading-none text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline-strong)]">
      {label.color && <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: label.color }} />}
      <span className="truncate">{label.name}</span>
    </span>
  );
}

/** Segmented control — the view's mode switch (Inbox/Board, provider tabs). */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: { value: T; label: string; icon?: ReactNode; count?: number }[];
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div role="tablist" aria-label={ariaLabel} className="flex h-7 shrink-0 items-center gap-0.5 rounded-[var(--radius-md)] bg-[var(--fill-1)] p-0.5">
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(o.value)}
            className={`inline-flex h-6 items-center gap-1.5 rounded-[var(--radius-sm)] px-2.5 text-xs transition-colors duration-[var(--dur-1)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)] ${
              on
                ? 'bg-[var(--elevated)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgb(0_0_0/0.25)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {o.icon && <span className="flex [&>*]:h-3.5 [&>*]:w-3.5">{o.icon}</span>}
            {o.label}
            {o.count !== undefined && o.count > 0 && (
              <span className={`tabular-nums text-[11px] ${on ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]'}`}>{o.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Full markdown (issue body, comment) — sanitized, links open externally. */
export function Markdown({ source, empty }: { source: string; empty?: string }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setHtml(null);
    if (source.trim()) void renderMarkdown(source).then((h) => live && setHtml(h));
    return () => {
      live = false;
    };
  }, [source]);
  if (!source.trim()) return <p className="text-xs italic text-[var(--text-tertiary)]">{empty}</p>;
  if (html === null) return <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-[var(--text-primary)]">{source}</div>;
  return (
    <div
      className="axn-prose axn-tracker-prose"
      style={previewContainStyle}
      onClick={previewLinkClick}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** Shimmering placeholder rows while the first load runs. */
export function Skeleton({ className }: { className: string }) {
  return <div className={`animate-pulse rounded-[var(--radius-sm)] bg-[var(--fill-1)] ${className}`} />;
}
