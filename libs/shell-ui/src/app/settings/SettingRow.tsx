import { createContext, useContext, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown, Minus, Plus, RotateCcw } from 'lucide-react';
import { fieldClass, ghostButtonClass } from '../chromeStyles';
import { Switch } from '../pageParts';

/**
 * One setting: what it is called, what it does, and the control that changes
 * it. Pages are lists of these, so search can look at every setting's text —
 * in the language on screen — and show the live row wherever it matches.
 */
export interface Setting {
  /** Unique within Settings; also the control's DOM id. */
  id: string;
  title: string;
  detail?: ReactNode;
  /** Words to find it by that the title and detail do not contain. */
  keywords?: string;
  /** Sits right of the title, or below it where the row is narrow. */
  control?: ReactNode;
  /** A switch or a small button: stays beside the title at every width. */
  inline?: boolean;
  /** Full-width content under the title. */
  below?: ReactNode;
  /** The control is a group (radios, buttons, a list) and has no single field to label. */
  group?: boolean;
}

export interface SettingGroup {
  title: string;
  settings: Setting[];
}

/** Does every word of `query` appear in the setting's own text? */
export function matchesQuery(query: string, ...texts: (string | undefined | false)[]): boolean {
  const text = texts.filter(Boolean).join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

const RowContext = createContext<{ id: string; title: string; detailId?: string }>({ id: '', title: '' });

/** What ties a control to its row: its id, name and description. */
function useRow() {
  return useContext(RowContext);
}

/** `text` with the part that matches `query` marked. */
function Marked({ text, query }: { text: string; query?: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0 || !query) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-[3px] bg-[var(--fill-accent)] text-inherit">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

export function SettingRow({ setting, query }: { setting: Setting; query?: string }) {
  const { title, detail, control, below, inline, group } = setting;
  const id = `setting-${setting.id}`;
  const detailId = detail ? `${id}-detail` : undefined;
  const name = <Marked text={title} query={query} />;
  const nameClass = 'block break-words text-[13px] font-semibold leading-[18px]';
  return (
    <RowContext.Provider value={{ id, title, detailId }}>
      <div data-setting={setting.id} className="flex flex-col gap-2.5 px-3.5 py-3">
        <div
          className={
            !control
              ? undefined
              : inline
                ? 'flex min-h-7 items-center gap-4'
                : 'flex min-h-7 flex-col gap-2 @md:flex-row @md:items-center @md:gap-4'
          }
        >
          <div className={inline ? 'min-w-0 flex-1' : 'min-w-0 @md:flex-1'}>
            {group ? (
              <div id={`${id}-title`} className={nameClass}>
                {name}
              </div>
            ) : (
              <label htmlFor={id} className={nameClass}>
                {name}
              </label>
            )}
            {detail ? (
              <div id={detailId} className="break-words text-xs leading-[17px] text-[var(--text-secondary)]">
                {detail}
              </div>
            ) : null}
          </div>
          {control ? <div className={inline ? 'shrink-0' : 'min-w-0 @md:shrink-0'}>{control}</div> : null}
        </div>
        {below}
      </div>
    </RowContext.Provider>
  );
}

const controlClass = `${fieldClass} w-full @md:w-56 pointer-coarse:h-10`;

export function SwitchControl({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  const { id, title, detailId } = useRow();
  return (
    <Switch id={id} label={title} describedBy={detailId} checked={checked} onChange={() => onChange(!checked)} />
  );
}

export function SelectControl<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  const { id, detailId } = useRow();
  return (
    <div className="relative">
      <select
        id={id}
        aria-describedby={detailId}
        value={value}
        onChange={(e) => onChange(e.currentTarget.value as T)}
        className={`${controlClass} appearance-none truncate pr-7`}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]"
      />
    </div>
  );
}

export function TextControl({
  value,
  onChange,
  type = 'text',
  mono,
  ...rest
}: {
  value: string | number;
  onChange: (next: string) => void;
  type?: 'text' | 'number' | 'password';
  mono?: boolean;
  placeholder?: string;
  onBlur?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const { id, detailId } = useRow();
  return (
    <input
      {...rest}
      id={id}
      aria-describedby={detailId}
      type={type}
      autoComplete={type === 'password' ? 'off' : undefined}
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      className={`${controlClass} ${mono ? 'font-mono' : ''}`}
    />
  );
}

/** Radios drawn as one segmented control; the arrow keys move between them. */
export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  const { id, detailId } = useRow();
  return (
    <div
      role="radiogroup"
      aria-labelledby={`${id}-title`}
      aria-describedby={detailId}
      className="flex gap-0.5 rounded-[var(--radius-md)] bg-[var(--fill-1)] p-0.5"
    >
      {options.map((o) => (
        <label
          key={o.value}
          className="relative flex h-6 flex-1 cursor-pointer items-center justify-center whitespace-nowrap rounded-[var(--radius-sm)] px-3.5 text-xs text-[var(--text-secondary)] transition-colors duration-[var(--dur-1)] hover:text-[var(--text-primary)] has-checked:bg-[var(--fill-accent)] has-checked:font-semibold has-checked:text-[var(--text-primary)] has-focus-visible:outline-2 has-focus-visible:outline-[var(--ring)] pointer-coarse:h-9"
        >
          <input
            type="radio"
            name={id}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
            className="sr-only"
          />
          {o.label}
        </label>
      ))}
    </div>
  );
}

/**
 * Number field with −/+ buttons that move exactly one step per click. The
 * native number spinner auto-repeats while the button is held, and every
 * step re-fonts all terminals — a slow main thread delays the mouse-up, so
 * one click ran several steps (14 → 7). Native spinners are hidden; arrow
 * keys still step one at a time.
 *
 * Unset (`undefined`) shows `fallback`, the size in effect. A number typed
 * outside min–max waits until the field is left and is then clamped —
 * clamping per keystroke turned the "1" of "16" into the minimum.
 */
export function NumberControl({
  value,
  fallback,
  min,
  max,
  step = 1,
  onChange,
}: {
  value: number | undefined;
  fallback: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number | undefined) => void;
}) {
  const { t } = useLingui();
  const { id, title, detailId } = useRow();
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  // Two decimals, so repeated 0.05 steps don't collect float noise.
  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)) * 100) / 100;
  const current = value ?? fallback;
  const move = (delta: number) => {
    setDraft(null);
    onChange(clamp(current + delta * step));
  };
  const settle = () => {
    if (draft !== null && draft !== '' && Number.isFinite(Number(draft))) {
      const next = clamp(Number(draft));
      if (next !== value) onChange(next);
    }
    setDraft(null);
  };
  const button = `${ghostButtonClass} pointer-coarse:h-10 pointer-coarse:w-10`;
  return (
    <div className="flex items-center gap-1">
      {value !== undefined && value !== fallback && (
        <button
          type="button"
          className={button}
          aria-label={t`Reset ${title} to ${fallback}`}
          data-tip={t`Reset to ${fallback}`}
          onClick={() => {
            setDraft(null);
            onChange(undefined);
            // This button goes away with the override; keep the focus here.
            field.current?.focus();
          }}
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
      )}
      <div className="flex items-center rounded-[var(--radius-md)] bg-[var(--bg)] shadow-[inset_0_0_0_1px_var(--hairline-strong)] focus-within:shadow-[inset_0_0_0_1px_var(--accent)]">
        <button
          type="button"
          className={button}
          onClick={() => move(-1)}
          disabled={current <= min}
          aria-label={t`Decrease ${title}`}
        >
          <Minus className="h-3 w-3" />
        </button>
        <input
          ref={field}
          id={id}
          aria-describedby={detailId}
          type="number"
          min={min}
          max={max}
          step={step}
          value={draft ?? value ?? ''}
          placeholder={String(fallback)}
          onChange={(e) => {
            // Half-typed ("1.") reads as empty; it is not a cleared field.
            if (e.currentTarget.validity?.badInput) return;
            const text = e.currentTarget.value;
            setDraft(text);
            const next = Number(text);
            if (text === '') onChange(undefined);
            else if (next === clamp(next)) onChange(next);
          }}
          onBlur={settle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') settle();
          }}
          className="h-7 w-11 bg-transparent text-center text-xs tabular-nums text-[var(--text-primary)] outline-none [appearance:textfield] placeholder:text-[var(--text-primary)] pointer-coarse:h-10 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
        <button
          type="button"
          className={button}
          onClick={() => move(1)}
          disabled={current >= max}
          aria-label={t`Increase ${title}`}
        >
          <Plus className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

/** Hands the row's ids to a control that has its own markup (the font picker). */
export function WithRow({ children }: { children: (row: { id: string; detailId?: string }) => ReactNode }) {
  return children(useRow());
}
