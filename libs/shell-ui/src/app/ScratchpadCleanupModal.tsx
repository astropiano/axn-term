import { useMemo, useState } from 'react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { dialogPanelClass, primaryButtonClass, quietButtonClass } from './chromeStyles';
import { Dialog, DialogTitle } from './Dialog';
import { Dropdown } from './Dropdown';
import { CLEANUP_AGES, olderThan, type DraftEntry } from './session-plugins/scratchpadDrafts';

/**
 * Scratchpad cleanup: pick how old a draft has to be and see, live, how many
 * would be moved to the trash. Drafts of unknown age are never picked.
 * Escape cancels, except while the drafts are being moved.
 */
export function ScratchpadCleanupModal({
  entries,
  scope,
  onCancel,
  onConfirm,
  now = Date.now(),
}: {
  /** The drafts in scope (already limited to the selected repo). */
  entries: DraftEntry[];
  /** Where they come from, for the sentence: "all repos" or a repo name. */
  scope: string;
  onCancel: () => void;
  /** Move the picked drafts to the trash; rejects with a message to show. */
  onConfirm: (picked: DraftEntry[]) => Promise<void>;
  now?: number;
}) {
  const { t } = useLingui();
  const [ageIndex, setAgeIndex] = useState(3);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const age = CLEANUP_AGES[ageIndex];
  const picked = useMemo(() => olderThan(entries, age.ms, now), [entries, age.ms, now]);
  const unknown = entries.filter((e) => e.modifiedAt === undefined).length;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(picked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const ageLabel = age.label;
  const count = picked.length;

  return (
    <Dialog onClose={onCancel} closeOnEscape={!busy} className={`${dialogPanelClass} w-96`}>
      <DialogTitle>
        <Trans>Clean up drafts</Trans>
      </DialogTitle>
      <div className="mb-3 flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
        <Trans>Older than</Trans>
        <Dropdown
          ariaLabel={t`Older than`}
          value={String(ageIndex)}
          onChange={(v) => !busy && setAgeIndex(Number(v))}
          options={CLEANUP_AGES.map((a, i) => ({ value: String(i), label: a.label }))}
          widthClass="w-36"
          className="w-28"
        />
      </div>
      <p className="mb-1 text-[13px] text-[var(--text-primary)]" data-testid="cleanup-count">
        {count === 0 ? (
          <Trans>
            No drafts older than {ageLabel} in {scope}.
          </Trans>
        ) : (
          <Plural
            value={count}
            one={`# draft older than ${ageLabel} in ${scope} will be moved to the trash.`}
            other={`# drafts older than ${ageLabel} in ${scope} will be moved to the trash.`}
          />
        )}
      </p>
      {unknown > 0 && (
        <p className="mb-1 text-[11px] text-[var(--text-tertiary)]">
          <Plural
            value={unknown}
            one="# draft of unknown age is kept."
            other="# drafts of unknown age are kept."
          />
        </p>
      )}
      {error && (
        <p role="alert" className="mb-1 text-[13px] text-[var(--red)]">
          {error}
        </p>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className={quietButtonClass}>
          <Trans>Cancel</Trans>
        </button>
        <button
          type="button"
          onClick={() => void confirm()}
          disabled={busy || count === 0}
          className={primaryButtonClass}
        >
          {busy ? <Trans>Moving…</Trans> : count === 0 ? <Trans>Move to trash</Trans> : <Trans>Move {count} to trash</Trans>}
        </button>
      </div>
    </Dialog>
  );
}
