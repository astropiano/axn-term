import { useSyncExternalStore } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { secondaryBtn } from '../pageParts';
import { isSeasonNow, subscribeThemes, themeDefinitions, themesVersion, type ThemeDefinition } from '../../themes';

/** The themes offered for one mode, and the one in use. */
export function useThemeChoice(mode: 'light' | 'dark', value: string | undefined) {
  // User themes (~/.axn-term/themes) load after startup and on file changes.
  useSyncExternalStore(subscribeThemes, themesVersion);
  // Seasonal themes only appear while their season is on — but the currently
  // selected one stays listed (a config.yaml pick is always honored).
  const themes = themeDefinitions.filter(
    (theme) =>
      theme.mode === mode &&
      (!theme.seasons || theme.seasons.some((s) => isSeasonNow(s)) || theme.id === value),
  );
  const selected = value ?? themes[0]?.id;
  return { themes, selected, current: themes.find((theme) => theme.id === selected) };
}

const dots = ({ colors }: ThemeDefinition) =>
  [colors.red, colors.green, colors.yellow, colors.blue].map((c) => c ?? colors.foreground);

function Dots({ theme }: { theme: ThemeDefinition }) {
  return (
    <span aria-hidden className="flex gap-1">
      {dots(theme).map((color, i) => (
        <span key={i} className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
}

/** The theme in use as a colour chip, and the button that opens the gallery. */
export function ThemeControl({
  theme,
  name,
  open,
  galleryId,
  onToggle,
}: {
  theme: ThemeDefinition | undefined;
  /** Title of the setting — two rows have this button in auto mode. */
  name: string;
  open: boolean;
  galleryId: string;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex items-center gap-2">
      {theme && (
        <span
          className="flex h-6 items-center rounded-[var(--radius-sm)] px-2 shadow-[inset_0_0_0_1px_var(--hairline-strong)]"
          style={{ backgroundColor: theme.colors.background }}
        >
          <Dots theme={theme} />
        </span>
      )}
      <button
        type="button"
        className={secondaryBtn}
        aria-expanded={open}
        aria-controls={open ? galleryId : undefined}
        aria-label={open ? t`Done: ${name}` : t`Change: ${name}`}
        onClick={onToggle}
      >
        {open ? <Trans>Done</Trans> : <Trans>Change</Trans>}
      </button>
    </div>
  );
}

/**
 * Every theme painted in its own colours. The tiles are radios: a click
 * applies one, and arrowing through them tries them on the whole app.
 */
export function ThemeGallery({
  id,
  label,
  themes,
  selected,
  onSelect,
}: {
  id: string;
  label: string;
  themes: readonly ThemeDefinition[];
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  return (
    <div
      id={id}
      role="radiogroup"
      aria-label={label}
      className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-2"
    >
      {themes.map((theme) => (
        <label
          key={theme.id}
          className="relative flex h-14 min-w-0 cursor-pointer flex-col justify-between rounded-[var(--radius-md)] px-2.5 py-2 shadow-[inset_0_0_0_1px_var(--hairline-strong)] has-checked:shadow-[0_0_0_2px_var(--accent)] has-focus-visible:outline-2 has-focus-visible:outline-offset-3 has-focus-visible:outline-[var(--ring)]"
          style={{ backgroundColor: theme.colors.background, color: theme.colors.foreground }}
        >
          <input
            type="radio"
            name={id}
            value={theme.id}
            checked={theme.id === selected}
            onChange={() => onSelect(theme.id)}
            className="sr-only"
          />
          <span className="truncate text-xs font-medium">{theme.name}</span>
          <Dots theme={theme} />
        </label>
      ))}
    </div>
  );
}
