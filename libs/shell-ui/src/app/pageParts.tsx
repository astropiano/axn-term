import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import {
  fieldClass,
  ghostButtonClass,
  primaryButtonClass,
  quietButtonClass,
  secondaryButtonClass,
} from './chromeStyles';
import { surfaceRef } from '../motion';
import { shellServices } from '../services';

/**
 * Building blocks shared by the full pages of the app (Remote, Settings): a
 * headline, titled sections, and cards of rows that all share one shape —
 * icon tile, name over a detail line, state and controls on the right,
 * optional content below. Settings rows have no icon tile and take their
 * control from the setting: `settings/SettingRow.tsx`.
 */

/** The app's buttons and fields, grown to a finger-sized target on touch. */
const TOUCH = 'pointer-coarse:h-10';
export const primaryBtn = `${primaryButtonClass} ${TOUCH}`;
export const secondaryBtn = `${secondaryButtonClass} ${TOUCH}`;
export const quietBtn = `${quietButtonClass} ${TOUCH}`;
export const ghostBtn = `${ghostButtonClass} pointer-coarse:h-10 pointer-coarse:w-10`;
export const textField = `${fieldClass} ${TOUCH} flex-1`;

/** What the page has to say in one line, and one sentence of detail. */
export function Lead({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h2 className="break-words text-lg font-semibold leading-6 tracking-[-0.01em]">{title}</h2>
      {children ? (
        <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">{children}</p>
      ) : null}
    </div>
  );
}

export function Section({
  title,
  note,
  action,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex min-h-7 items-center gap-2">
        <h3 className="shrink-0 text-[13px] font-semibold">{title}</h3>
        <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-secondary)]">{note}</span>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Card({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-[var(--hairline)] rounded-[var(--radius-lg)] bg-[var(--raised)] shadow-[0_0_0_1px_var(--hairline)]">
      {children}
    </div>
  );
}

/** An empty card's one line: what will show up here. */
export function CardNote({ children }: { children: ReactNode }) {
  return <p className="px-3.5 py-4 text-xs leading-relaxed text-[var(--text-secondary)]">{children}</p>;
}

export function Row({
  icon,
  on,
  title,
  detail,
  trailing,
  children,
}: {
  icon: ReactNode;
  /** Tints the icon tile — this way in is open, this device is here. */
  on?: boolean;
  title: ReactNode;
  detail?: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex gap-3 p-3.5">
      <span
        aria-hidden
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] [&>*]:h-4 [&>*]:w-4 ${
          on ? 'bg-[var(--fill-accent)] text-[var(--accent)]' : 'bg-[var(--fill-1)] text-[var(--text-secondary)]'
        }`}
      >
        {icon}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-[1_1_11rem]">
            <div className="break-words text-[13px] font-semibold leading-[18px]">{title}</div>
            {detail ? (
              <div className="break-words text-xs leading-[17px] text-[var(--text-secondary)]">{detail}</div>
            ) : null}
          </div>
          {trailing ? <div className="flex flex-wrap items-center gap-x-3 gap-y-2">{trailing}</div> : null}
        </div>
        {children}
      </div>
    </div>
  );
}

export type Tone = 'ok' | 'busy' | 'bad' | 'off';

const DOT: Record<Tone, string> = {
  ok: 'bg-[var(--green)]',
  busy: 'bg-[var(--yellow)] motion-safe:animate-pulse',
  bad: 'bg-[var(--red)]',
  off: 'bg-[var(--text-tertiary)]',
};

/** A state in words; the dot only repeats it. */
export function StateText({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-[var(--text-secondary)]">
      <span aria-hidden className={`h-[7px] w-[7px] shrink-0 rounded-full ${DOT[tone]}`} />
      {children}
    </span>
  );
}

export function Switch({
  id,
  checked,
  label,
  describedBy,
  disabled,
  onChange,
}: {
  /** For a `<label htmlFor>` next to it — clicking that toggles too. */
  id?: string;
  checked: boolean;
  label: string;
  /** Id of the text that explains the switch. */
  describedBy?: string;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      id={id}
      role="switch"
      aria-describedby={describedBy}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      // The pseudo-element widens the hit area without growing the switch.
      className={`relative flex h-5 w-[34px] shrink-0 items-center rounded-full p-0.5 transition-colors duration-[var(--dur-2)] after:absolute after:-inset-2.5 disabled:opacity-50 ${
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--hairline-strong)]'
      }`}
    >
      <span
        className={`h-4 w-4 rounded-full transition-transform duration-[var(--dur-2)] ease-[var(--ease-out)] ${
          checked ? 'translate-x-3.5 bg-[var(--text-inverted)]' : 'bg-[var(--text-primary)]'
        }`}
      />
    </button>
  );
}

/** Addresses and ids — selectable, monospace, out of the way. */
export function Mono({ children }: { children: ReactNode }) {
  return <span className="select-all break-all font-mono text-[11px] text-[var(--text-secondary)]">{children}</span>;
}

/** One line of a row's details. */
export function Fact({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-[var(--text-secondary)]">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  return (
    <p ref={surfaceRef('notice')} role="alert" className="break-words text-xs leading-relaxed text-[var(--red)]">
      {children}
    </p>
  );
}

/** Copies `text`; confirms in place. `label` absent = icon only. */
export function CopyButton({ text, label, name }: { text: string; label?: string; name: string }) {
  const { t } = useLingui();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  // Through the shell's clipboard, never `navigator.clipboard`: the desktop
  // webview on Linux has none. Confirms only once the copy went through.
  const copy = () => {
    const services = shellServices();
    if (!services) return;
    void Promise.resolve()
      .then(() => services.copyText(text))
      .then(
        () => setCopied(true),
        () => {},
      );
  };
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label ? undefined : copied ? t`Copied` : name}
      data-tip={label ? undefined : name}
      className={label ? secondaryBtn : ghostBtn}
    >
      <Icon aria-hidden className="h-3.5 w-3.5" />
      {label ? (copied ? t`Copied` : label) : null}
    </button>
  );
}
