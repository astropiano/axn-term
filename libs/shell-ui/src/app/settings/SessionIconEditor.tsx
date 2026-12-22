import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { MotionList } from '../../motion';
import { IconButton } from '../IconButton';
import { SessionIconGlyph } from '../iconGlyph';
import { fieldClass } from '../chromeStyles';
import { primaryBtn, quietBtn, secondaryBtn } from '../pageParts';

const SVG_HINT_EXAMPLE =
  '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M2 2l12 6-12 6z"/></svg>';

export function SessionIconEditor({
  icons,
  updateIcons,
}: {
  icons: Record<string, string>;
  /** Write one entry (value) or remove it (value undefined) — hits `customIcons` and clears any legacy-map shadow. */
  updateIcons: (key: string, value: string | undefined) => void;
}) {
  const { t } = useLingui();
  const keys = Object.keys(icons).sort((a, b) => a.localeCompare(b));
  const [editing, setEditing] = useState<{ key: string; isNew: boolean } | null>(null);
  const [draftKey, setDraftKey] = useState('');
  const [draftValue, setDraftValue] = useState('');

  function openAdd() {
    setEditing({ key: '', isNew: true });
    setDraftKey('');
    setDraftValue('');
  }

  function openEdit(key: string) {
    setEditing({ key, isNew: false });
    setDraftKey(key);
    setDraftValue(icons[key] ?? '');
  }

  function remove(key: string) {
    updateIcons(key, undefined);
    if (editing?.key === key) setEditing(null);
  }

  function save() {
    const key = draftKey.trim().toLowerCase();
    if (!key || !editing) return;
    if (!editing.isNew && key !== editing.key) updateIcons(editing.key, undefined);
    updateIcons(key, draftValue);
    setEditing(null);
  }

  const form = editing && (
    <div
      data-motion-key="form"
      data-motion-fold=""
      className="flex flex-col gap-2 rounded-[var(--radius-md)] bg-[var(--fill-1)] p-2.5"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        // Only leave the form — the settings dialog stays open.
        e.stopPropagation();
        setEditing(null);
      }}
    >
      <input
        value={draftKey}
        onChange={(e) => setDraftKey(e.currentTarget.value)}
        aria-label={t`Program or plugin id`}
        placeholder={t`Program, e.g. claude`}
        autoFocus={editing.isNew}
        spellCheck={false}
        className={`${fieldClass} w-full font-mono pointer-coarse:h-10`}
      />
      <div className="flex gap-2">
        <textarea
          value={draftValue}
          onChange={(e) => setDraftValue(e.currentTarget.value)}
          rows={3}
          aria-label={t`Icon`}
          placeholder="GitFork"
          autoFocus={!editing.isNew}
          spellCheck={false}
          className={`${fieldClass} h-auto flex-1 py-1.5 font-mono`}
        />
        <div
          aria-hidden
          className="flex w-14 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--bg)] shadow-[inset_0_0_0_1px_var(--hairline)]"
        >
          <SessionIconGlyph value={draftValue.trim() || 'SquareTerminal'} className="h-5 w-5" />
        </div>
      </div>
      <p className="text-xs leading-[17px] text-[var(--text-secondary)]">
        <Trans>
          A Lucide icon name (e.g. <code>GitFork</code>) or an inline SVG tag, e.g.{' '}
          <code className="break-all">{SVG_HINT_EXAMPLE}</code>
        </Trans>
      </p>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={() => setEditing(null)} className={quietBtn}>
          <Trans>Cancel</Trans>
        </button>
        <button type="button" onClick={save} disabled={!draftKey.trim()} className={primaryBtn}>
          <Trans>Save</Trans>
        </button>
      </div>
    </div>
  );

  return (
    <MotionList
      arrangement={[editing ? `${editing.isNew}:${editing.key}` : '', ...keys].join('\n')}
      className="flex flex-col gap-2"
    >
      {keys.length === 0 && !editing && (
        <p className="text-xs text-[var(--text-secondary)]">
          <Trans>No icons configured — every session shows the default terminal icon.</Trans>
        </p>
      )}
      {keys.length > 0 && (
        <ul className="divide-y divide-[var(--hairline)] rounded-[var(--radius-md)] bg-[var(--bg)] shadow-[inset_0_0_0_1px_var(--hairline)]">
          {keys.map((key) =>
            editing?.key === key ? (
              <li key={key} data-motion-key={`icon:${key}`} className="p-1">
                {form}
              </li>
            ) : (
              <li key={key} data-motion-key={`icon:${key}`} className="flex items-center gap-2 py-0.5 pl-2.5 pr-1">
                <SessionIconGlyph value={icons[key]} className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs" data-tip={key}>
                  {key}
                </span>
                <span className="flex pointer-coarse:gap-2 pointer-coarse:py-1 pointer-coarse:[&>button]:h-10 pointer-coarse:[&>button]:w-10">
                  <IconButton title={t`Edit icon for ${key}`} onClick={() => openEdit(key)}>
                    <Pencil className="h-3.5 w-3.5" />
                  </IconButton>
                  <IconButton title={t`Remove icon for ${key}`} danger onClick={() => remove(key)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </IconButton>
                </span>
              </li>
            ),
          )}
        </ul>
      )}
      {editing?.isNew && form}
      {!editing && (
        <button type="button" data-motion-key="add" onClick={openAdd} className={`${secondaryBtn} self-start`}>
          <Plus aria-hidden className="h-3.5 w-3.5" />
          <Trans>Add icon</Trans>
        </button>
      )}
    </MotionList>
  );
}
