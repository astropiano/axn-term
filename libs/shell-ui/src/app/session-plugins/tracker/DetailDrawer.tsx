import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { ArrowRight, Copy, ExternalLink, GitFork, UserMinus, UserPlus, X } from 'lucide-react';
import { ghostButtonClass, primaryButtonClass, quietButtonClass, secondaryButtonClass } from '../../chromeStyles';
import { Dropdown } from '../../Dropdown';
import type { ItemDetail, TrackerItem } from './model';
import { shortAge } from './model';
import { Avatar, AvatarStack, CATEGORY_COLOR, LabelPill, Markdown, Skeleton, itemIcon } from './parts';

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="pt-0.5 text-[11px] text-[var(--text-tertiary)]">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-[var(--text-primary)]">{children}</dd>
    </>
  );
}

export interface DetailActions {
  onTransition?: (id: string) => Promise<void>;
  onAssign?: (assign: boolean) => Promise<void>;
  onComment?: (body: string) => Promise<void>;
  onStartWorktree?: () => void;
  onBrowser?: (url: string) => void;
  onCopy?: (text: string) => void;
  /** The board's columns, when the item sits on the board shown: picking one moves the card. */
  board?: { columns: { id: string; name: string }[]; current?: string; onMove: (columnId: string) => void };
}

/**
 * The detail drawer: header with the item's ref, then title, state, meta,
 * actions, the body and the conversation, and a composer pinned at the
 * bottom. It sits beside the board/inbox (no modal) so the list stays
 * usable — pick another card and the drawer follows.
 */
export function DetailDrawer({
  item,
  detail,
  loading,
  error,
  busy,
  actions,
  onClose,
  onRetry,
  sessions = [],
}: {
  /** What the list already knows — shown while the detail loads. */
  item?: TrackerItem;
  detail?: ItemDetail;
  loading: boolean;
  error?: string;
  /** An action is running: its buttons disable. */
  busy?: string;
  actions: DetailActions;
  onClose: () => void;
  onRetry: () => void;
  /** Sessions working on this item. */
  sessions?: { id: string; label: string; branch?: string; onSelect: () => void }[];
}) {
  const shown = detail?.item ?? item;
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | undefined>();
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraft('');
    setActionError(undefined);
    scroller.current?.scrollTo({ top: 0 });
  }, [shown?.key]);

  const guard = async (fn: () => Promise<void>) => {
    setActionError(undefined);
    try {
      await fn();
    } catch (e) {
      setActionError(String(e instanceof Error ? e.message : e).slice(0, 300));
    }
  };

  const send = async () => {
    const body = draft.trim();
    if (!body || !actions.onComment) return;
    setSending(true);
    await guard(async () => {
      await actions.onComment!(body);
      setDraft('');
    });
    setSending(false);
  };

  const transitions = detail?.transitions ?? [];
  const many = transitions.length > 1;

  return (
    <aside
      aria-label={t`Issue details`}
      className="axn-tracker-drawer flex h-full w-[440px] max-w-[48%] shrink-0 flex-col bg-[var(--chrome)] shadow-[inset_1px_0_0_var(--hairline)]"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 pl-4 pr-1.5 shadow-[inset_0_-1px_0_var(--hairline)]">
        {shown && itemIcon(shown, 'h-3.5 w-3.5 shrink-0')}
        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--text-secondary)]">{shown?.ref}</span>
        <span className="flex-1" />
        {shown && actions.onCopy && (
          <button type="button" className={ghostButtonClass} onClick={() => actions.onCopy!(shown.url ?? shown.ref)} data-tip={t`Copy link`} aria-label={t`Copy link`}>
            <Copy className="h-3.5 w-3.5" />
          </button>
        )}
        {shown?.url && actions.onBrowser && (
          <button type="button" className={ghostButtonClass} onClick={() => actions.onBrowser!(shown.url!)} data-tip={t`Open in browser`} aria-label={t`Open in browser`}>
            <ExternalLink className="h-3.5 w-3.5" />
          </button>
        )}
        <button type="button" className={ghostButtonClass} onClick={onClose} data-tip={t`Close`} aria-label={t`Close`}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div ref={scroller} className="axn-tracker-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 px-4 pb-6 pt-4">
          <header className="flex flex-col gap-2">
            <h2 className="text-[15px] font-semibold leading-snug text-[var(--text-primary)] [text-wrap:balance]">
              {shown?.title || (loading ? <Skeleton className="h-4 w-3/4" /> : t`Untitled`)}
            </h2>
            {shown && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                <span
                  className="inline-flex h-5 items-center gap-1.5 rounded-full px-2 font-medium"
                  style={{
                    color: CATEGORY_COLOR[shown.category],
                    background: `color-mix(in srgb, ${CATEGORY_COLOR[shown.category]} 14%, transparent)`,
                  }}
                >
                  {shown.status || shown.category}
                </span>
                {detail?.author && (
                  <span className="inline-flex items-center gap-1.5">
                    <Avatar user={detail.author} size={16} />
                    {detail.author.name ?? detail.author.login}
                    {detail.createdAt && <span className="text-[var(--text-tertiary)]">· {shortAge(detail.createdAt)}</span>}
                  </span>
                )}
              </div>
            )}
          </header>

          {shown && (
            <dl className="grid grid-cols-[84px_1fr] gap-x-3 gap-y-2">
              {actions.board && actions.board.current !== undefined && (
                <Meta label={t`Status`}>
                  <Dropdown
                    ariaLabel={t`Status`}
                    value={actions.board.current}
                    widthClass="w-56"
                    options={actions.board.columns.map((c) => ({ value: c.id, label: c.name }))}
                    onChange={(id) => id !== actions.board!.current && actions.board!.onMove(id)}
                  />
                </Meta>
              )}
              {shown.project && (
                <Meta label={t`Project`}>
                  <span className="truncate font-mono text-[11px]">{shown.project}</span>
                </Meta>
              )}
              <Meta label={t`Assignees`}>
                {shown.assignees.length ? (
                  <>
                    <AvatarStack users={shown.assignees} size={18} />
                    <span className="truncate text-[var(--text-secondary)]">
                      {shown.assignees.map((a) => a.name ?? a.login).join(', ')}
                    </span>
                  </>
                ) : (
                  <span className="text-[var(--text-tertiary)]">{t`Nobody`}</span>
                )}
              </Meta>
              {shown.type && <Meta label={t`Type`}>{shown.type}</Meta>}
              {shown.labels.length > 0 && (
                <Meta label={t`Labels`}>
                  {shown.labels.map((l) => (
                    <LabelPill key={l.name} label={l} />
                  ))}
                </Meta>
              )}
              {sessions.length > 0 && (
                <Meta label={t`Sessions`}>
                  {sessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={s.onSelect}
                      data-tip={s.branch}
                      className="inline-flex h-5 max-w-full items-center gap-1.5 rounded-full bg-[var(--fill-accent)] px-2 text-[11px] text-[var(--text-primary)] transition-colors duration-[var(--dur-1)] hover:bg-[color-mix(in_srgb,var(--accent)_26%,transparent)]"
                    >
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
                      <span className="truncate">{s.label}</span>
                    </button>
                  ))}
                </Meta>
              )}
              {shown.updatedAt && (
                <Meta label={t`Updated`}>
                  {new Date(shown.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                </Meta>
              )}
            </dl>
          )}

          {detail && (
            <div className="flex flex-wrap items-center gap-1.5">
              {actions.onStartWorktree && shown?.kind !== 'draft' && (
                <button type="button" className={primaryButtonClass} onClick={actions.onStartWorktree}>
                  <GitFork className="h-3.5 w-3.5" />
                  {t`Start worktree`}
                </button>
              )}
              {actions.onAssign && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={!!busy}
                  onClick={() => guard(() => actions.onAssign!(!detail.assignedToMe))}
                >
                  {detail.assignedToMe ? <UserMinus className="h-3.5 w-3.5" /> : <UserPlus className="h-3.5 w-3.5" />}
                  {detail.assignedToMe ? t`Unassign me` : t`Assign me`}
                </button>
              )}
              {actions.onTransition && transitions.length > 0 &&
                (many ? (
                  <span className="inline-flex items-center gap-1.5">
                    <ArrowRight className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />
                    <Dropdown
                      ariaLabel={t`Move to`}
                      value=""
                      options={[{ value: '', label: t`Change state…` }, ...transitions.map((tr) => ({ value: tr.id, label: tr.name }))]}
                      onChange={(id) => id && guard(() => actions.onTransition!(id))}
                    />
                  </span>
                ) : (
                  transitions.map((tr) => (
                    <button
                      key={tr.id}
                      type="button"
                      className={quietButtonClass}
                      disabled={!!busy}
                      onClick={() => guard(() => actions.onTransition!(tr.id))}
                    >
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: CATEGORY_COLOR[tr.category ?? 'indeterminate'] }} />
                      {tr.name}
                    </button>
                  ))
                ))}
            </div>
          )}

          {(actionError || error) && (
            <div role="alert" className="flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--fill-attention)] px-3 py-2 text-xs text-[var(--text-primary)]">
              <span className="min-w-0 flex-1 break-words">{actionError ?? error}</span>
              {error && !actionError && (
                <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={onRetry}>
                  {t`Retry`}
                </button>
              )}
            </div>
          )}

          <section className="flex flex-col gap-2">
            {detail ? (
              <Markdown source={detail.body} empty={t`No description.`} />
            ) : loading ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-11/12" />
                <Skeleton className="h-3 w-4/5" />
              </div>
            ) : null}
          </section>

          {detail && detail.comments.length > 0 && (
            <section className="flex flex-col gap-3">
              <h3 className="text-xs font-semibold text-[var(--text-primary)]">
                {t`Comments`} <span className="font-normal tabular-nums text-[var(--text-tertiary)]">{detail.comments.length}</span>
              </h3>
              <ol className="flex flex-col gap-3">
                {detail.comments.map((c) => (
                  <li key={c.id} className="flex gap-2.5">
                    <Avatar user={c.author} size={22} />
                    <div className="min-w-0 flex-1 rounded-[var(--radius-md)] bg-[var(--raised)] px-3 py-2 shadow-[inset_0_0_0_1px_var(--hairline)]">
                      <div className="mb-1 flex items-center gap-1.5 text-[11px]">
                        <span className="font-medium text-[var(--text-primary)]">{c.author.name ?? c.author.login}</span>
                        <span className="text-[var(--text-tertiary)]">{shortAge(c.createdAt)}</span>
                      </div>
                      <Markdown source={c.body} />
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </div>

      {detail && actions.onComment && (
        <div className="shrink-0 p-3 shadow-[inset_0_1px_0_var(--hairline)]">
          <div className="rounded-[var(--radius-md)] bg-[var(--bg)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus-within:shadow-[inset_0_0_0_1px_var(--accent),0_0_0_3px_var(--ring)]">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
              rows={3}
              placeholder={t`Leave a comment`}
              aria-label={t`Comment`}
              className="block w-full resize-none bg-transparent px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)]"
            />
            <div className="flex items-center justify-between gap-2 px-2 pb-2">
              <span className="text-[11px] text-[var(--text-tertiary)]">{t`Ctrl+Enter to send`}</span>
              <button type="button" className={primaryButtonClass} disabled={!draft.trim() || sending} onClick={() => void send()}>
                {sending ? t`Sending…` : t`Comment`}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
