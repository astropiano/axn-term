import { useEffect, useRef, useState, type ReactNode } from 'react';
import { surfaceRef } from '../../../motion';
import { t } from '@lingui/core/macro';
import { ArrowRight, Copy, ExternalLink, GitFork, UserMinus, UserPlus, X } from 'lucide-react';
import type { TargetAction } from '../../textTargets';
import { ghostButtonClass, primaryButtonClass, quietButtonClass, secondaryButtonClass } from '../../chromeStyles';
import { Dropdown } from '../../Dropdown';
import type { DetailFact, FactKind, ItemDetail, TrackerItem } from './model';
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

function factLabel(kind: FactKind): string {
  switch (kind) {
    case 'branch':
      return t`Branch`;
    case 'review':
      return t`Review`;
    case 'checks':
      return t`Checks`;
    case 'changes':
      return t`Changes`;
    case 'mergeable':
      return t`Merge`;
    case 'milestone':
      return t`Milestone`;
    case 'priority':
      return t`Priority`;
    case 'due':
      return t`Due`;
    case 'weight':
      return t`Weight`;
    case 'estimate':
      return t`Estimate`;
    default:
      return t`Linked`;
  }
}

type Tone = 'success' | 'danger' | 'attention' | 'neutral';
const TONE: Record<Tone, string> = {
  success: 'bg-[color-mix(in_srgb,var(--green)_16%,transparent)] text-[var(--green)]',
  danger: 'bg-[color-mix(in_srgb,var(--red)_16%,transparent)] text-[var(--red)]',
  attention: 'bg-[color-mix(in_srgb,var(--yellow)_16%,transparent)] text-[var(--yellow)]',
  neutral: 'bg-[var(--fill-1)] text-[var(--text-secondary)]',
};

/** Status-like facts read as a coloured pill with a translated word. */
function factStatus(f: DetailFact): { text: string; tone: Tone } | undefined {
  if (f.kind === 'review') {
    if (f.value === 'approved') return { text: t`Approved`, tone: 'success' };
    if (f.value === 'changes_requested') return { text: t`Changes requested`, tone: 'danger' };
    return { text: t`Review required`, tone: 'attention' };
  }
  if (f.kind === 'checks') {
    if (f.value === 'success') return { text: t`Passing`, tone: 'success' };
    if (f.value === 'failure' || f.value === 'error') return { text: t`Failing`, tone: 'danger' };
    return { text: t`Running`, tone: 'attention' };
  }
  if (f.kind === 'mergeable') {
    if (f.value === 'conflicting') return { text: t`Conflicts`, tone: 'danger' };
    if (f.value === 'blocked') return { text: t`Blocked`, tone: 'attention' };
    return { text: t`Ready to merge`, tone: 'success' };
  }
  return undefined;
}

/** GitHub sends `+182 −47 · 6`, GitLab a bare file count. */
function changesText(value: string): string {
  const m = /^(?:(.*) · )?(\d+)$/.exec(value);
  if (!m) return value;
  const files = Number(m[2]);
  const n = files.toLocaleString();
  const filesText = files === 1 ? t`1 file` : t`${n} files`;
  return m[1] ? `${m[1]} · ${filesText}` : filesText;
}

function FactValue({ fact, onBrowser, onCopy }: { fact: DetailFact; onBrowser?: (url: string) => void; onCopy?: (text: string) => void }) {
  const status = factStatus(fact);
  const body = status ? (
    <span className={`inline-flex h-[18px] items-center rounded-full px-1.5 text-[11px] font-medium ${TONE[status.tone]}`}>{status.text}</span>
  ) : fact.kind === 'branch' ? (
    <span className="min-w-0 truncate font-mono text-[11px]">{fact.value}</span>
  ) : fact.kind === 'changes' ? (
    <span className="tabular-nums">{changesText(fact.value)}</span>
  ) : fact.kind === 'due' ? (
    <span>{new Date(`${fact.value}T00:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })}</span>
  ) : (
    <span className="min-w-0 truncate">{fact.value}</span>
  );
  if (fact.url && onBrowser) {
    return (
      <button type="button" onClick={() => onBrowser(fact.url!)} className="inline-flex min-w-0 max-w-full items-center gap-1 hover:underline" data-tip={fact.url}>
        {body}
      </button>
    );
  }
  if (fact.kind === 'branch' && onCopy) {
    const head = fact.value.split(' → ')[0]!;
    return (
      <span className="flex min-w-0 items-center gap-1">
        {body}
        <button type="button" className={ghostButtonClass} onClick={() => onCopy(head)} data-tip={t`Copy branch name`} aria-label={t`Copy branch name`}>
          <Copy className="h-3 w-3" />
        </button>
      </span>
    );
  }
  return body;
}

export interface DetailActions {
  onTransition?: (id: string) => Promise<void>;
  onAssign?: (assign: boolean) => Promise<void>;
  onComment?: (body: string) => Promise<void>;
  /** Plugin buttons for this ticket (`textTargetActions`): the worktrees plugin's, a workflow's, … */
  ticketActions?: TargetAction[];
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
      ref={surfaceRef('rightPane')}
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
              {(() => {
                // Several facts of one kind (linked PRs, fix versions) share a row.
                const byKind = new Map<FactKind, DetailFact[]>();
                for (const f of detail?.facts ?? []) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
                return [...byKind].map(([kind, facts]) => (
                  <Meta key={kind} label={factLabel(kind)}>
                    {facts.map((f, i) => (
                      <FactValue key={i} fact={f} onBrowser={actions.onBrowser} onCopy={actions.onCopy} />
                    ))}
                  </Meta>
                ));
              })()}
              {shown.updatedAt && (
                <Meta label={t`Updated`}>
                  {new Date(shown.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                </Meta>
              )}
            </dl>
          )}

          {detail && (
            <div ref={surfaceRef('page')} className="flex flex-wrap items-center gap-1.5">
              {shown?.kind !== 'draft' &&
                actions.ticketActions?.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className={a.id === 'start-worktree' ? primaryButtonClass : secondaryButtonClass}
                    data-tip={a.tip}
                    onClick={() => void a.run()}
                  >
                    {a.icon ?? <GitFork className="h-3.5 w-3.5" />}
                    {a.label}
                  </button>
                ))}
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
            <div ref={surfaceRef('notice')} role="alert" className="flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--fill-attention)] px-3 py-2 text-xs text-[var(--text-primary)]">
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
              <div ref={surfaceRef('page')}>
                <Markdown source={detail.body} empty={t`No description.`} />
              </div>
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
                {t`Comments`}{' '}
                <span className="font-normal tabular-nums text-[var(--text-tertiary)]">{Math.max(detail.commentCount ?? 0, detail.comments.length)}</span>
              </h3>
              {(detail.commentCount ?? 0) > detail.comments.length && shown?.url && actions.onBrowser && (
                <button type="button" className={`${quietButtonClass} self-start`} onClick={() => actions.onBrowser!(shown.url!)}>
                  {t`${detail.commentCount! - detail.comments.length} earlier comments — open in browser`}
                </button>
              )}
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
