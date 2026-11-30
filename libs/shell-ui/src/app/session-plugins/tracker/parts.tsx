import { useEffect, useState, type ReactNode } from 'react';
import {
  Bell,
  CircleCheck,
  CircleDot,
  CircleSlash,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  StickyNote,
} from 'lucide-react';
import { previewContainStyle, previewLinkClick } from '../../preview-plugins/html';
import { renderMarkdown } from '../mrDescription';
import type { StateCategory, TrackerItem, TrackerKind, TrackerLabel, TrackerUser } from './model';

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

export const itemIcon = (item: TrackerItem, className?: string) => (
  <KindIcon kind={item.kind} status={item.status} category={item.category} className={className} />
);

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
