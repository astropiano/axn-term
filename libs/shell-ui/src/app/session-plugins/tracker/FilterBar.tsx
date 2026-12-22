import { useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '@lingui/core/macro';
import { Check, ChevronDown, X } from 'lucide-react';
import { ContextMenu, menuItemClass } from '../../../ContextMenu';
import { fieldClass } from '../../chromeStyles';
import type { Facet } from './model';

/**
 * A quick-filter chip: shows `label` when unset, `label: value` when set.
 * Opens a searchable list of the board's values with their card counts, so
 * a board with 300 labels stays usable. Picking writes a `key:value` term
 * into the filter field — the field stays the single source of truth.
 */
export function FacetMenu({
  label,
  icon,
  value,
  facets,
  extra,
  onPick,
}: {
  label: string;
  icon?: ReactNode;
  /** Current value (lower-cased, from the filter). */
  value?: string;
  facets: Facet[];
  /** Options above the facets (`Assigned to me`, `No label`). */
  extra?: { value: string; label: string }[];
  onPick: (value: string | undefined) => void;
}) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const [q, setQ] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const active = value !== undefined;
  const shownLabel =
    extra?.find((e) => e.value === value)?.label ??
    facets.find((f) => f.value.toLowerCase() === value)?.label ??
    value;

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const hits = needle ? facets.filter((f) => f.label.toLowerCase().includes(needle) || f.value.toLowerCase().includes(needle)) : facets;
    return hits;
  }, [facets, q]);

  const close = () => {
    setAt(null);
    setQ('');
  };
  const pick = (v: string | undefined) => {
    onPick(v);
    close();
  };

  return (
    <>
      <span
        className={`flex h-7 shrink-0 items-center rounded-[var(--radius-md)] text-xs transition-colors duration-[var(--dur-1)] ${
          active
            ? 'bg-[var(--fill-accent)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--ring)]'
            : 'text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]'
        }`}
      >
        <button
          ref={trigger}
          type="button"
          aria-haspopup="listbox"
          aria-expanded={at !== null}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (at) return close();
            const r = trigger.current?.getBoundingClientRect();
            setAt({ x: r?.left ?? 0, y: (r?.bottom ?? 0) + 4 });
          }}
          className="flex h-full max-w-[220px] items-center gap-1.5 pl-2 pr-1.5 focus-visible:outline-none"
        >
          {icon && <span className="flex shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>}
          <span className="min-w-0 truncate">{active ? `${label}: ${shownLabel}` : label}</span>
          {!active && <ChevronDown className="h-3 w-3 shrink-0" />}
        </button>
        {active && (
          <button
            type="button"
            onClick={() => onPick(undefined)}
            aria-label={t`Clear ${label}`}
            className="flex h-full items-center pr-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </span>
      {at && (
        <ContextMenu x={at.x} y={at.y} onClose={close} widthClass="w-64" kind="popup">
          <div className="p-1">
            {facets.length > 8 && (
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && list[0]) pick(list[0].value);
                }}
                placeholder={t`Search ${label.toLowerCase()}`}
                aria-label={t`Search ${label.toLowerCase()}`}
                className={`${fieldClass} mb-1 w-full`}
              />
            )}
            <div role="listbox" aria-label={label} className="axn-tracker-scroll max-h-[320px] overflow-y-auto">
              {!q &&
                extra?.map((e) => (
                  <Option key={e.value} label={e.label} selected={value === e.value} onPick={() => pick(e.value)} />
                ))}
              {list.map((f) => (
                <Option
                  key={f.value}
                  label={f.label}
                  hint={f.label !== f.value ? f.value : undefined}
                  count={f.count}
                  selected={value === f.value.toLowerCase()}
                  onPick={() => pick(f.value)}
                />
              ))}
              {list.length === 0 && (!extra || q) && (
                <p className="px-2 py-1.5 text-xs text-[var(--text-tertiary)]">{t`No matches`}</p>
              )}
            </div>
          </div>
        </ContextMenu>
      )}
    </>
  );
}

function Option({ label, hint, count, selected, onPick }: { label: string; hint?: string; count?: number; selected: boolean; onPick: () => void }) {
  return (
    <button type="button" role="option" aria-selected={selected} onClick={onPick} className={menuItemClass}>
      <Check className={`h-3.5 w-3.5 shrink-0 ${selected ? 'text-[var(--accent)]' : 'invisible'}`} />
      <span className="min-w-0 flex-1 truncate">
        {label}
        {hint && <span className="ml-1.5 font-mono text-[11px] text-[var(--text-tertiary)]">{hint}</span>}
      </span>
      {count !== undefined && <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-tertiary)]">{count}</span>}
    </button>
  );
}

/** A two-state chip (`Hide empty`, `Mine`). */
export function ToggleChip({ label, icon, on, onChange }: { label: string; icon?: ReactNode; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      className={`flex h-7 shrink-0 items-center gap-1.5 rounded-[var(--radius-md)] px-2 text-xs transition-colors duration-[var(--dur-1)] [&>svg]:h-3.5 [&>svg]:w-3.5 ${
        on
          ? 'bg-[var(--fill-accent)] text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--ring)]'
          : 'text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}
