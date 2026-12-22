import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Check, FolderPlus, Layers, Search } from 'lucide-react';
import { dialogBackdropTopClass } from './chromeStyles';
import { Dialog, DialogTitle } from './Dialog';

/** One row of a `SearchPickerModal`. */
export interface PickerItem {
  key: string;
  label: string;
  /** Secondary text after the label (description, cli · model, …). */
  detail?: string;
  /** Rows sharing a group render under one header, in first-seen order. */
  group?: string;
  /** Leading glyph — replaces the check/spacer slot. */
  icon?: ReactNode;
  /** Shown but not pickable — e.g. the session's current workspace. */
  disabled?: boolean;
  /** Short trailing marker, e.g. "current". */
  badge?: ReactNode;
  /** The row's keyboard shortcut: its chords as written (`⇧⌘P`) and as `aria-keyshortcuts`. */
  shortcut?: { labels: string[]; aria?: string };
}

/** Case-insensitive match on label, detail or group. */
export function filterPickerItems(items: PickerItem[], query: string): PickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((it) =>
    [it.label, it.detail, it.group].some((field) => field?.toLowerCase().includes(q)),
  );
}

/** How far Page Up / Page Down move the highlight. */
const PAGE = 8;

/** A key or a chord as a small key cap. */
export function KeyCap({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-[var(--radius-sm)] bg-[var(--fill-1)] px-1.5 py-px font-[family-name:var(--font-ui)] text-[11px] text-[var(--text-secondary)] shadow-[inset_0_0_0_1px_var(--hairline)]">
      {children}
    </kbd>
  );
}

/**
 * Searchable list picker — the shared modal behind "Move to workspace…",
 * "New session with agent…", "Start workflow…" and the command palette. Rows
 * can be grouped (headers), disabled, badged and carry a shortcut; an optional
 * create row offers the typed text as a new entry.
 *
 * The text field is a combobox over the list: the focus stays in it, ↑/↓,
 * Page Up/Down and Home/End move the highlight (`aria-activedescendant`),
 * Enter picks the highlighted row, Esc or a backdrop click closes.
 */
export function SearchPickerModal({
  title,
  placeholder,
  items,
  onPick,
  onClose,
  createLabel,
  onCreate,
  filter = filterPickerItems,
  initialQuery = '',
  selectInitial,
  empty,
  footer,
  groupIcon = <Layers className="h-3 w-3" />,
  createIcon = <FolderPlus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />,
  wide,
  instant,
  testId,
}: {
  title: ReactNode;
  placeholder?: string;
  items: PickerItem[];
  onPick: (item: PickerItem) => void;
  onClose: () => void;
  /** Label of the create row for the typed text; null hides the row. */
  createLabel?: (query: string) => ReactNode | null;
  onCreate?: (query: string) => void;
  /** The rows for a query, in the order shown. Default: `filterPickerItems`. */
  filter?: (items: PickerItem[], query: string) => PickerItem[];
  /** What the field holds when the picker opens. */
  initialQuery?: string;
  /** That text starts out selected: typing replaces it (a name to change). */
  selectInitial?: boolean;
  /** What to say when nothing matches. Default: "No matches." */
  empty?: (query: string) => ReactNode;
  /** A line under the list: hints. */
  footer?: ReactNode;
  /** Glyph of the group headers; null for none. */
  groupIcon?: ReactNode;
  /** Glyph of the create row. */
  createIcon?: ReactNode;
  /** A wider box, for rows with a shortcut column. */
  wide?: boolean;
  /** Opens without motion — see `Dialog`. */
  instant?: boolean;
  testId?: string;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const listId = useId();

  const matches = filter(items, query);
  const trimmed = query.trim();
  const createRow = trimmed && onCreate ? createLabel?.(trimmed) ?? null : null;
  const rowCount = matches.length + (createRow ? 1 : 0);
  const rowId = (index: number) => `${listId}-row-${index}`;
  // The list can get shorter under the highlight without the query changing.
  const current = Math.min(active, rowCount - 1);
  const activeId = rowCount > 0 ? rowId(current) : undefined;

  useEffect(() => setActive(0), [query]);

  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (selectInitial) field.current?.select();
    // Once, when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The highlighted row stays in view while the keys move it.
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  const choose = (index: number) => {
    if (index < matches.length) {
      if (!matches[index].disabled) onPick(matches[index]);
    } else if (createRow) {
      onCreate?.(trimmed);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const last = rowCount - 1;
    const move = (to: number) => {
      e.preventDefault();
      setActive(Math.max(0, Math.min(to, last)));
    };
    if (e.key === 'ArrowDown') move(current + 1);
    else if (e.key === 'ArrowUp') move(current - 1);
    else if (e.key === 'PageDown') move(current + PAGE);
    else if (e.key === 'PageUp') move(current - PAGE);
    else if (e.key === 'Home' && !e.shiftKey) move(0);
    else if (e.key === 'End' && !e.shiftKey) move(last);
    else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(current);
    }
  };

  // Rows under one header are one group for a screen reader.
  const sections: { group?: string; rows: { item: PickerItem; index: number }[] }[] = [];
  matches.forEach((item, index) => {
    const lastSection = sections[sections.length - 1];
    if (lastSection && lastSection.group === item.group) lastSection.rows.push({ item, index });
    else sections.push({ group: item.group, rows: [{ item, index }] });
  });

  const rowClass = (index: number, disabled?: boolean) =>
    `flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
      current === index ? 'bg-[var(--surface-hover)]' : ''
    } ${disabled ? 'cursor-default text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'}`;

  return (
    <Dialog
      onClose={onClose}
      closeOnScrim
      instant={instant}
      testId={testId}
      backdropClassName={dialogBackdropTopClass}
      className={`flex max-h-[60vh] ${wide ? 'w-[560px]' : 'w-[420px]'} max-w-[92vw] flex-col overflow-hidden rounded-[var(--radius-xl)] bg-[var(--elevated)] shadow-[var(--shadow-pop)]`}
      onKeyDown={onKeyDown}
    >
      <div className="border-b border-[var(--border)] px-3 py-2">
        <DialogTitle className="mb-1.5 truncate text-xs font-normal text-[var(--text-secondary)]">{title}</DialogTitle>
        <div className="flex items-center gap-2 rounded border border-[var(--border)] bg-[var(--bg)] px-2 focus-within:border-[var(--accent)]">
          <Search aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          <input
            ref={field}
            data-autofocus
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-label={placeholder ?? t`Search…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={placeholder ?? t`Search…`}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            className="min-w-0 flex-1 bg-transparent py-1 text-[13px] text-[var(--text-primary)] outline-none"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {rowCount === 0 && (
          <div role="status" className="px-2 py-2 text-xs text-[var(--text-secondary)]">
            {empty ? empty(trimmed) : <Trans>No matches.</Trans>}
          </div>
        )}
        <div id={listId} role="listbox" aria-label={placeholder ?? t`Search…`}>
          {sections.map((section, s) => {
            const headerId = `${listId}-group-${s}`;
            const rows = section.rows.map(({ item, index }) => (
              <button
                key={item.key}
                id={rowId(index)}
                type="button"
                role="option"
                aria-selected={current === index}
                aria-disabled={item.disabled || undefined}
                aria-keyshortcuts={item.shortcut?.aria}
                // The focus stays in the text field.
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => choose(index)}
                className={rowClass(index, item.disabled)}
              >
                {item.icon ?? (item.disabled ? (
                  <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                ) : (
                  <span className="h-3.5 w-3.5 shrink-0" />
                ))}
                <span className="min-w-0 truncate">{item.label}</span>
                {item.detail && (
                  <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-secondary)]">
                    {item.detail}
                  </span>
                )}
                {!item.detail && <span className="flex-1" />}
                {item.badge && <span className="shrink-0 text-[11px]">{item.badge}</span>}
                {item.shortcut && (
                  <span className="flex shrink-0 items-center gap-1">
                    {item.shortcut.labels.map((label) => (
                      <KeyCap key={label}>{label}</KeyCap>
                    ))}
                  </span>
                )}
              </button>
            ));
            if (section.group === undefined) return <div key={`rows-${s}`}>{rows}</div>;
            return (
              <div key={`group-${s}`} role="group" aria-labelledby={headerId}>
                <div
                  id={headerId}
                  role="presentation"
                  className="flex items-center gap-1.5 px-2 pb-0.5 pt-2 text-[11px] text-[var(--text-secondary)]"
                >
                  {groupIcon}
                  {section.group}
                </div>
                {rows}
              </div>
            );
          })}
          {createRow && (
            <button
              id={rowId(matches.length)}
              type="button"
              role="option"
              aria-selected={current === matches.length}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActive(matches.length)}
              onClick={() => choose(matches.length)}
              className={`mt-1 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-[var(--text-primary)] ${
                current === matches.length ? 'bg-[var(--surface-hover)]' : ''
              }`}
            >
              {createIcon}
              <span className="min-w-0 flex-1 truncate">{createRow}</span>
            </button>
          )}
        </div>
      </div>
      {footer && (
        <div className="shrink-0 border-t border-[var(--border)] px-3 py-1.5 text-[11px] text-[var(--text-secondary)]">
          {footer}
        </div>
      )}
    </Dialog>
  );
}
