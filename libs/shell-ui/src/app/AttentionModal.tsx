import { useEffect } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { AlertOctagon, AlertTriangle, ChevronRight } from 'lucide-react';
import type { RailFlag } from './attention';
import { dialogPanelClass } from './chromeStyles';
import { Dialog, DialogTitle } from './Dialog';

interface AttentionModalProps {
  /** Every raised flag — session flags offer a "Go to session" button. */
  flags: RailFlag[];
  onClose: () => void;
  /** Navigate to the session a flag belongs to. */
  onNavigate?: (sessionId: string) => void;
  /** Run a declared attention action (`goto-session:<id>` handled by caller). */
  onAction?: (flag: RailFlag, actionId: string) => void;
}

/**
 * Modal listing every raised "needs attention" flag — opened from the
 * warning button in the session panel's toolbar. Esc or clicking the
 * backdrop closes it.
 * Session-bound flags are clickable and jump to that session.
 */
export function AttentionModal({ flags, onClose, onNavigate, onAction }: AttentionModalProps) {
  const { t } = useLingui();
  // `keepOpen` actions clear flags without closing — once the last one is
  // gone the list is empty and the modal closes itself.
  useEffect(() => {
    if (flags.length === 0) onClose();
  }, [flags, onClose]);

  return (
    <Dialog onClose={onClose} closeOnScrim className={`${dialogPanelClass} flex w-96 flex-col`}>
      <div className="mb-3 flex items-center justify-between">
        <DialogTitle className="text-sm font-semibold text-[var(--text-primary)]">
          <Trans>Needs attention</Trans>
        </DialogTitle>
        <button
          type="button"
          aria-label={t`Close`}
          onClick={onClose}
          className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          esc
        </button>
      </div>
      <ul className="-mx-2 flex min-h-0 flex-col gap-1 overflow-y-auto px-2">
        {flags.map((flag) => {
          const critical = flag.attention.level !== 'warning';
          const icon = critical ? (
            <AlertOctagon aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--red)]" />
          ) : (
            <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--orange)]" />
          );
          const body = (
            <>
              {icon}
              <div className="min-w-0">
                <div className="font-semibold text-[var(--text-primary)]">{flag.source}</div>
                {flag.attention.message && (
                  <div className="text-[var(--text-secondary)]">{flag.attention.message}</div>
                )}
              </div>
            </>
          );
          // Buttons only — a flag with no declared action and no
          // session/app binding is inert (no implicit navigation).
          const buttons: { key: string; label: string; run: () => void; keepOpen?: boolean }[] = [];
          if (flag.sessionId && onNavigate) {
            buttons.push({
              key: 'goto',
              label: flag.sessionName ? t`Go to ${flag.sessionName}` : t`Go to session`,
              run: () => onNavigate(flag.sessionId!),
            });
          }
          for (const a of flag.attention.actions ?? []) {
            buttons.push({
              key: `a:${a.id}`,
              label: a.label,
              run: () => onAction?.(flag, a.id),
              keepOpen: a.keepOpen,
            });
          }
          if (flag.onClick) {
            buttons.push({ key: 'app', label: t`Open`, run: flag.onClick });
          }
          return (
            <li key={flag.source}>
              <div className="flex items-start gap-2 px-1.5 py-1 text-[13px]">
                {body}
              </div>
              {buttons.length > 0 && (
                <div className="mb-1 ml-7 flex flex-wrap gap-1">
                  {buttons.map((b) => (
                    <button
                      key={b.key}
                      type="button"
                      onClick={() => {
                        b.run();
                        if (!b.keepOpen) onClose();
                      }}
                      className="flex items-center gap-1 rounded border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--accent)] transition hover:bg-[var(--surface-hover)]"
                    >
                      {b.label}
                      <ChevronRight aria-hidden className="h-3 w-3" />
                    </button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
