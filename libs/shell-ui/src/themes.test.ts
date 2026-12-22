import { describe, it, expect } from 'vitest';
import {
  isSeasonNow,
  safeGradient,
  resolveThemeEffect,
  TAG_SLOTS,
  defaultSettings,
  mixHex,
  resolveTheme,
  resolveUiFont,
  themeDefinitions,
  themeMap,
  themeTagPalette,
  timezoneHemisphere,
  type ThemeDefinition,
} from './themes';

describe('themes', () => {
  it('defaults to the axn dark theme', () => {
    const theme = resolveTheme(defaultSettings);
    expect(theme.id).toBe('axn-dark');
    expect(theme.mode).toBe('dark');
    expect(themeMap.has('axn-dark')).toBe(true);
  });

  it('falls back to the same mode when a stored theme no longer ships', () => {
    expect(resolveTheme({ ...defaultSettings, theme: 'light', lightTheme: 'gone' }).id).toBe('axn-light');
    expect(resolveTheme({ ...defaultSettings, theme: 'dark', darkTheme: 'gone' }).id).toBe('axn-dark');
  });

  it('keeps a chosen theme that exists', () => {
    expect(resolveTheme({ ...defaultSettings, theme: 'dark', darkTheme: 'dracula' }).id).toBe('dracula');
  });
});

// WCAG contrast ratio of two #rrggbb colours.
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const TEXT = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'] as const;
const BRIGHT = ['brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan'] as const;

describe('bundled themes stay legible', () => {
  it('ships every theme with a full ui block and unique ids', () => {
    expect(themeDefinitions.length).toBeGreaterThanOrEqual(33);
    expect(new Set(themeDefinitions.map((t) => t.id)).size).toBe(themeDefinitions.length);
    for (const t of themeDefinitions) {
      for (const k of ['bg', 'surface', 'surfaceHover', 'text', 'textSecondary', 'border', 'accent'] as const) {
        expect(t.ui?.[k], `${t.id} ui.${k}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
    }
  });

  for (const t of themeDefinitions) {
    it(`${t.id}: text colours meet their contrast targets`, () => {
      const c = t.colors;
      const bg = c.background;
      const at = (k: keyof typeof c, min: number) =>
        expect(contrast(c[k] as string, bg), `${t.id} ${String(k)}`).toBeGreaterThanOrEqual(min);
      at('foreground', t.id.startsWith('solarized') ? 6 : 7);
      for (const k of TEXT) at(k, 4.5);
      for (const k of BRIGHT) at(k, t.mode === 'dark' ? 4.5 : 3);
      at('brightBlack', 3.5);
      if (t.mode === 'dark') at('white', 4.5);
      expect(contrast(c.foreground, c.selectionBackground!), `${t.id} selection`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.ui!.textSecondary!, t.ui!.bg!), `${t.id} ui.textSecondary`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t.ui!.accent!, t.ui!.bg!), `${t.id} ui.accent`).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe('bundled themes credit their source palette', () => {
  const raw = import.meta.glob('../themes/*.yaml', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

  it('names the upstream source and licence in every ported theme', () => {
    const ported = Object.entries(raw).filter(([path]) => !/\/axn-[^/]+\.yaml$/.test(path));
    expect(ported.length).toBeGreaterThan(0);
    for (const [path, text] of ported) {
      expect(text, path).toMatch(/^# Palette: .+ <https?:\/\/[^>]+>, .+\.$/m);
    }
  });
});

// The chrome tokens in styles.css are derived with color-mix, so no theme
// file lists them — these floors keep every bundled theme usable with them.
describe('derived chrome tokens', () => {
  it('mixHex matches CSS color-mix(in srgb)', () => {
    expect(mixHex('#141110', '#E9E5E2', 0.94)).toBe('#211e1d');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('rgb(0 0 0)', '#ffffff', 0.5)).toBeUndefined();
    expect(mixHex(undefined, '#ffffff', 0.5)).toBeUndefined();
  });

  for (const t of themeDefinitions) {
    it(`${t.id}: text stays readable on the derived chrome`, () => {
      const ui = t.ui!;
      // Same shares as styles.css: --chrome, --raised, --text-detail, --text-tertiary.
      const chrome = ui.chrome ?? mixHex(ui.bg, ui.text, 0.94)!;
      const tertiary = mixHex(ui.textSecondary, ui.bg, 0.86)!;
      const detail = mixHex(ui.textSecondary, ui.text, 0.5)!;
      const raised = ui.raised ?? mixHex(ui.bg, ui.text, 0.955)!;
      expect(contrast(ui.text!, chrome), `${t.id} text on chrome`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ui.textSecondary!, chrome), `${t.id} secondary on chrome`).toBeGreaterThanOrEqual(3.9);
      // Explanations (Settings) are small text that has to be read.
      expect(contrast(detail, chrome), `${t.id} detail on chrome`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(detail, raised), `${t.id} detail on raised`).toBeGreaterThanOrEqual(4.5);
      // Tertiary only carries decoration (counts, placeholders) — large-text floor.
      expect(contrast(tertiary, chrome), `${t.id} tertiary on chrome`).toBeGreaterThanOrEqual(3);
      expect(contrast(ui.accent!, chrome), `${t.id} accent on chrome`).toBeGreaterThanOrEqual(3.5);
    });
  }
});

describe('interface font', () => {
  it('is unset by default — the stylesheet system stack applies', () => {
    expect(resolveUiFont(defaultSettings)).toBeUndefined();
    expect(resolveUiFont({ ...defaultSettings, uiFontFamily: '   ' })).toBeUndefined();
  });

  it('appends a generic fallback to a configured family', () => {
    // No layout engine here: the probe stays permissive, the stack is kept.
    expect(resolveUiFont({ ...defaultSettings, uiFontFamily: 'Inter' })).toBe('Inter, system-ui, sans-serif');
    expect(resolveUiFont({ ...defaultSettings, uiFontFamily: 'Inter, sans-serif' })).toBe('Inter, sans-serif');
  });
});

describe('themeTagPalette', () => {
  const hex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

  it('gives every shipped theme a valid hex for all eight tag slots', () => {
    for (const theme of themeDefinitions) {
      const palette = themeTagPalette(theme);
      expect(Object.keys(palette)).toEqual([...TAG_SLOTS]);
      for (const slot of TAG_SLOTS) expect(palette[slot], `${theme.id}.${slot}`).toMatch(hex);
    }
  });

  it('takes the terminal colours, mixes orange and violet when absent, and lets tagColors win', () => {
    const theme: ThemeDefinition = {
      id: 't',
      name: 't',
      mode: 'dark',
      colors: { red: '#ff0000', yellow: '#ffff00', blue: '#0000ff', magenta: '#ff00ff', green: '#00ff00', cyan: '#00ffff' },
      tagColors: { green: '#123456' },
    } as ThemeDefinition;
    const palette = themeTagPalette(theme);
    expect(palette.red).toBe('#ff0000');
    expect(palette.orange).toBe(mixHex('#ff0000', '#ffff00', 0.5));
    expect(palette.violet).toBe(mixHex('#0000ff', '#ff00ff', 0.5));
    expect(palette.green).toBe('#123456');
  });

  it('falls back to a fixed colour for a slot with no usable value', () => {
    const theme = { id: 't', name: 't', mode: 'dark', colors: { red: 'rgb(1,2,3)' } } as unknown as ThemeDefinition;
    expect(themeTagPalette(theme).red).toMatch(hex);
    expect(themeTagPalette(theme).red).not.toBe('rgb(1,2,3)');
  });
});

describe('user themes', () => {
  const yaml = [
    'id: test-user-dark',
    'name: Test User Dark',
    'mode: dark',
    'colors:',
    "  background: '#17151b'",
    "  foreground: '#f5f4f6'",
  ].join('\n');

  it('adds valid files next to the built-ins and notifies subscribers', async () => {
    const { setUserThemes, subscribeThemes, themesVersion } = await import('./themes');
    const builtins = themeDefinitions.length;
    let calls = 0;
    const off = subscribeThemes(() => calls++);
    const before = themesVersion();
    const res = setUserThemes([
      { name: 'test-user-dark.yaml', content: yaml },
      { name: 'broken.yaml', content: 'id: [unclosed' },
      { name: 'not-a-theme.json', content: '{"hello":1}' },
    ]);
    off();
    expect(res).toEqual({ loaded: ['test-user-dark'], failed: ['broken.yaml', 'not-a-theme.json'] });
    expect(themeDefinitions).toHaveLength(builtins + 1);
    expect(themeMap.get('test-user-dark')).toMatchObject({ name: 'Test User Dark', user: true });
    expect(calls).toBe(1);
    expect(themesVersion()).toBe(before + 1);
    // resolving a stored user theme id now finds it
    expect(resolveTheme({ ...defaultSettings, theme: 'dark', darkTheme: 'test-user-dark' }).id).toBe(
      'test-user-dark',
    );
    // replacing the set removes themes whose file is gone
    setUserThemes([]);
    expect(themeMap.has('test-user-dark')).toBe(false);
    expect(themeDefinitions).toHaveLength(builtins);
  });

  it('lets a user file replace a built-in theme of the same id', async () => {
    const { setUserThemes } = await import('./themes');
    const builtin = themeMap.get('axn-dark')!;
    setUserThemes([
      {
        name: 'axn-dark.json',
        content: JSON.stringify({ ...builtin, user: undefined, name: 'My Axn Dark' }),
      },
    ]);
    expect(themeMap.get('axn-dark')).toMatchObject({ name: 'My Axn Dark', user: true });
    setUserThemes([]);
    expect(themeMap.get('axn-dark')?.name).toBe(builtin.name);
  });
});

describe('safeGradient', () => {
  it('accepts bare gradient functions', () => {
    expect(safeGradient('linear-gradient(155deg, #3B0F18 0%, #0C2219 100%)')).toBeDefined();
    expect(safeGradient(' radial-gradient(circle, red, blue) ')).toBe('radial-gradient(circle, red, blue)');
  });
  it('rejects urls, extra declarations and non-gradients', () => {
    expect(safeGradient('url(https://x/y.png)')).toBeUndefined();
    expect(safeGradient('linear-gradient(red, url(x))')).toBeUndefined();
    expect(safeGradient('linear-gradient(red, blue); position: fixed')).toBeUndefined();
    expect(safeGradient('red')).toBeUndefined();
    expect(safeGradient(42)).toBeUndefined();
  });
});

describe('resolveThemeEffect', () => {
  it('fills defaults per type and clamps', () => {
    expect(resolveThemeEffect({ type: 'snow' })).toEqual({ type: 'snow', density: 1.2, color: '#ffffff', opacity: 0.8, ground: 0, plow: false });
    expect(resolveThemeEffect({ type: 'rain', density: 99, opacity: 0 })).toMatchObject({ density: 6, opacity: 0.05 });
  });
  it('clamps the snow ground and ignores it for rain', () => {
    expect(resolveThemeEffect({ type: 'snow', ground: 500 })?.ground).toBe(80);
    expect(resolveThemeEffect({ type: 'snow', ground: 'x' })?.ground).toBe(0);
    expect(resolveThemeEffect({ type: 'rain', ground: 30 })?.ground).toBe(0);
  });
  it('plow is snow-only opt-in', () => {
    expect(resolveThemeEffect({ type: 'snow', plow: true })?.plow).toBe(true);
    expect(resolveThemeEffect({ type: 'snow' })?.plow).toBe(false);
    expect(resolveThemeEffect({ type: 'snow', plow: 'yes' as unknown as boolean })?.plow).toBe(false);
    expect(resolveThemeEffect({ type: 'rain', plow: true })?.plow).toBe(false);
  });
  it('drops unknown types and bad colours', () => {
    expect(resolveThemeEffect({ type: 'fire' })).toBeUndefined();
    expect(resolveThemeEffect('snow')).toBeUndefined();
    expect(resolveThemeEffect({ type: 'snow', color: 'red; x' })?.color).toBe('#ffffff');
  });
});

describe('seasonal themes', () => {
  it('classifies hemispheres from IANA timezones', () => {
    expect(timezoneHemisphere('Europe/Berlin')).toBe('north');
    expect(timezoneHemisphere('America/New_York')).toBe('north');
    expect(timezoneHemisphere('America/Santiago')).toBe('south');
    expect(timezoneHemisphere('America/Argentina/Buenos_Aires')).toBe('south');
    expect(timezoneHemisphere('Africa/Johannesburg')).toBe('south');
    expect(timezoneHemisphere('Australia/Sydney')).toBe('south');
    expect(timezoneHemisphere('Pacific/Auckland')).toBe('south');
    expect(timezoneHemisphere('Asia/Jakarta')).toBe('south');
  });

  it('winter follows the hemisphere', () => {
    const jan = new Date(2026, 0, 15);
    const jul = new Date(2026, 6, 15);
    expect(isSeasonNow('winter', jan, 'Europe/Berlin')).toBe(true);
    expect(isSeasonNow('winter', jan, 'Australia/Sydney')).toBe(false);
    expect(isSeasonNow('winter', jul, 'Australia/Sydney')).toBe(true);
    expect(isSeasonNow('winter', jul, 'Europe/Berlin')).toBe(false);
  });

  it('runs fixed-date seasons', () => {
    expect(isSeasonNow('star-wars', new Date(2026, 4, 4))).toBe(true);
    expect(isSeasonNow('star-wars', new Date(2026, 4, 5))).toBe(false);
    expect(isSeasonNow('pi-day', new Date(2026, 2, 14))).toBe(true);
    expect(isSeasonNow('christmas', new Date(2026, 11, 20))).toBe(true);
    expect(isSeasonNow('christmas', new Date(2026, 11, 30))).toBe(false);
    expect(isSeasonNow('new-year', new Date(2027, 0, 1))).toBe(true);
    expect(isSeasonNow('halloween', new Date(2026, 9, 31))).toBe(true);
  });

  it('computes easter and day-256', () => {
    // Easter 2026: Sunday Apr 5 — the window is Good Friday..Easter Monday.
    expect(isSeasonNow('easter', new Date(2026, 3, 3))).toBe(true);
    expect(isSeasonNow('easter', new Date(2026, 3, 5))).toBe(true);
    expect(isSeasonNow('easter', new Date(2026, 3, 6))).toBe(true);
    expect(isSeasonNow('easter', new Date(2026, 3, 7))).toBe(false);
    // Programmers' day: Sep 13 common year, Sep 12 in leap years.
    expect(isSeasonNow('programmers-day', new Date(2026, 8, 13))).toBe(true);
    expect(isSeasonNow('programmers-day', new Date(2028, 8, 12))).toBe(true);
    expect(isSeasonNow('programmers-day', new Date(2028, 8, 13))).toBe(false);
    // Sysadmin day: last Friday of July (2026: Jul 31).
    expect(isSeasonNow('sysadmin-day', new Date(2026, 6, 31))).toBe(true);
    expect(isSeasonNow('sysadmin-day', new Date(2026, 6, 24))).toBe(false);
  });

  it('ships the winter themes with the season + a piling snow effect', () => {
    for (const id of ['axn-dark-winter', 'axn-light-winter']) {
      const t = themeMap.get(id);
      expect(t, id).toBeDefined();
      expect(t!.seasons).toEqual(['winter']);
      const e = resolveThemeEffect(t!.ui!.effect);
      expect(e?.type, `${id} effect`).toBe('snow');
      expect(e!.ground).toBeGreaterThan(0);
      expect(e!.plow).toBe(true);
    }
    expect(themeMap.get('axn-dark-winter')!.mode).toBe('dark');
    expect(themeMap.get('axn-light-winter')!.mode).toBe('light');
  });
});
