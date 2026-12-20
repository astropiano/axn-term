import type { ITheme } from '@xterm/xterm';
import type { KnownServer } from '@axn-term/session-backend';
import { load as loadYaml } from 'js-yaml';
import { shellPlatform } from './platform';

export type ThemeMode = 'light' | 'dark' | 'auto';
export type EffectiveTheme = 'light' | 'dark';

export interface ThemeColors {
  background: string;
  foreground: string;
  cursor?: string;
  cursorAccent?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
  orange?: string;
  violet?: string;
}

export interface ThemeUi {
  bg?: string;
  bgSecondary?: string;
  surface?: string;
  surfaceHover?: string;
  text?: string;
  textSecondary?: string;
  textInverted?: string;
  border?: string;
  accent?: string;
  accentHover?: string;
  cursor?: string;
  /**
   * Optional overrides for the derived design tokens in styles.css. Unset,
   * each is computed there from the values above (color-mix), so a theme
   * only needs these to pin an exact colour.
   */
  /** Rail, session panel and window base. */
  chrome?: string;
  /** Cards on the content pane. */
  raised?: string;
  /** Menus, tooltips, badges. */
  elevated?: string;
  /** "Needs you" colour (default: the theme's red). */
  attention?: string;
  /**
   * Optional CSS gradient (`linear-gradient(...)`, `radial-gradient(...)`,
   * `conic-gradient(...)`, repeating variants) painted over `chrome` — the
   * rail, session panel and window base share one window-wide gradient.
   * `chrome` stays the flat fallback and the source of the derived tokens.
   */
  chromeGradient?: string;
  /** Same, over `bg` — the content pane behind non-terminal views. */
  bgGradient?: string;
  /** Falling particles over the window — snow or rain. */
  effect?: ThemeEffectSpec;
}

export interface ThemeEffectSpec {
  type: 'snow' | 'rain';
  /** Particles per 10 000 px² (default 1.2 snow / 1.5 rain; max 6). */
  density?: number;
  /** `#rrggbb[aa]` (default white for snow, pale blue for rain). */
  color?: string;
  /** 0.05–1 (default 0.8 snow / 0.35 rain). */
  opacity?: number;
  /** Snow only: max height in px of the drift that builds up along the window's bottom edge (0–80, default 0 = none). */
  ground?: number;
  /** Snow only: a plow truck sweeps the drift to a thin layer once it fills up (default false). */
  plow?: boolean;
}

/** Resolved effect — every field set and clamped. */
export type ThemeEffect = Required<ThemeEffectSpec>;

/** Root attribute `applyTheme` publishes the resolved effect on (JSON). */
export const THEME_EFFECT_ATTR = 'data-theme-effect';

export function resolveThemeEffect(raw: unknown): ThemeEffect | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const e = raw as Partial<ThemeEffectSpec>;
  if (e.type !== 'snow' && e.type !== 'rain') return undefined;
  const rain = e.type === 'rain';
  const num = (v: unknown, lo: number, hi: number, d: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  return {
    type: e.type,
    density: num(e.density, 0.1, 6, rain ? 1.5 : 1.2),
    color:
      typeof e.color === 'string' && TAG_HEX.test(e.color) ? e.color : rain ? '#aecbfa' : '#ffffff',
    opacity: num(e.opacity, 0.05, 1, rain ? 0.35 : 0.8),
    ground: rain ? 0 : num(e.ground, 0, 80, 0),
    plow: !rain && e.plow === true,
  };
}

export function parseThemeEffect(attr: string | null): ThemeEffect | undefined {
  if (!attr) return undefined;
  try {
    return resolveThemeEffect(JSON.parse(attr));
  } catch {
    return undefined;
  }
}

/**
 * Seasons a theme can attach to (`season:` in the theme file). The theme
 * pickers only offer seasonal themes while one of them is on; `config.yaml`
 * can always select any theme directly. Dates are local; `winter` is
 * hemisphere-aware (Dec–Feb north, Jun–Aug south).
 */
export const THEME_SEASONS = [
  'winter', // Dec–Feb north of the equator, Jun–Aug south of it
  'christmas', // Dec 1–27 (advent through the holidays)
  'new-year', // Dec 31–Jan 2
  'easter', // Good Friday through Easter Monday (Gregorian computus)
  'april-fools', // Apr 1
  'pi-day', // Mar 14 (3.14)
  'tau-day', // Jun 28 (6.28)
  'mario-day', // Mar 10 (MAR10)
  'earth-day', // Apr 22
  'star-wars', // May 4 — may the fourth be with you
  'towel-day', // May 25 — don't panic
  'sysadmin-day', // last Friday of July
  'programmers-day', // day 256 of the year (Sep 13, or Sep 12 in leap years)
  'talk-like-a-pirate', // Sep 19
  'mole-day', // Oct 23 (6.02×10²³)
  'halloween', // Oct 31
  'fibonacci-day', // Nov 23 (1,1,2,3)
] as const;
export type ThemeSeason = (typeof THEME_SEASONS)[number];

/**
 * IANA zones whose territory lies south of the equator — the hemisphere
 * can't be derived from the UTC offset, so it's looked up by zone name.
 * Everything unlisted is treated as northern (equatorial misses like Quito
 * are acceptable: picker visibility only).
 */
const SOUTHERN_TIMEZONES = new Set([
  // Africa
  'Africa/Blantyre', 'Africa/Brazzaville', 'Africa/Bujumbura', 'Africa/Dar_es_Salaam',
  'Africa/Dodoma', 'Africa/Gaborone', 'Africa/Harare', 'Africa/Johannesburg',
  'Africa/Kigali', 'Africa/Kinshasa', 'Africa/Lilongwe', 'Africa/Luanda',
  'Africa/Lubumbashi', 'Africa/Lusaka', 'Africa/Maputo', 'Africa/Maseru',
  'Africa/Mbabane', 'Africa/Nairobi', 'Africa/Windhoek',
  // South America (+ the southern half of Brazil)
  'America/Araguaina', 'America/Asuncion', 'America/Bahia', 'America/Belem',
  'America/Campo_Grande', 'America/Coyhaique', 'America/Cuiaba', 'America/Eirunepe',
  'America/Fortaleza', 'America/La_Paz', 'America/Lima', 'America/Maceio',
  'America/Montevideo', 'America/Noronha', 'America/Porto_Velho', 'America/Punta_Arenas',
  'America/Recife', 'America/Rio_Branco', 'America/Santarem', 'America/Santiago',
  'America/Sao_Paulo',
  // Argentina — zone plus the well-known backward-link names
  'America/Argentina/Buenos_Aires', 'America/Argentina/Catamarca', 'America/Argentina/Cordoba',
  'America/Argentina/Jujuy', 'America/Argentina/La_Rioja', 'America/Argentina/Mendoza',
  'America/Argentina/Rio_Gallegos', 'America/Argentina/Salta', 'America/Argentina/San_Juan',
  'America/Argentina/San_Luis', 'America/Argentina/Tucuman', 'America/Argentina/Ushuaia',
  'America/Buenos_Aires', 'America/Catamarca', 'America/Cordoba', 'America/Jujuy',
  'America/Mendoza', 'America/Rosario',
  // Indonesia east + Timor-Leste
  'Asia/Dili', 'Asia/Jakarta', 'Asia/Jayapura', 'Asia/Makassar', 'Asia/Pontianak',
  // Indian Ocean
  'Indian/Antananarivo', 'Indian/Chagos', 'Indian/Christmas', 'Indian/Cocos',
  'Indian/Comoro', 'Indian/Kerguelen', 'Indian/Mahe', 'Indian/Mauritius',
  'Indian/Mayotte', 'Indian/Reunion',
  // Pacific islands south of the equator
  'Pacific/Apia', 'Pacific/Auckland', 'Pacific/Bougainville', 'Pacific/Chatham',
  'Pacific/Efate', 'Pacific/Fakaofo', 'Pacific/Fiji', 'Pacific/Funafuti',
  'Pacific/Gambier', 'Pacific/Guadalcanal', 'Pacific/Honiara', 'Pacific/Kanton',
  'Pacific/Marquesas', 'Pacific/Nauru', 'Pacific/Niue', 'Pacific/Norfolk',
  'Pacific/Noumea', 'Pacific/Pago_Pago', 'Pacific/Pitcairn', 'Pacific/Port_Moresby',
  'Pacific/Rarotonga', 'Pacific/Tahiti', 'Pacific/Tongatapu', 'Pacific/Wallis',
  // South Atlantic
  'Atlantic/South_Georgia', 'Atlantic/Stanley',
]);
const SOUTHERN_TZ_PREFIXES = ['Australia/', 'Antarctica/'];

/** Which side of the equator the runtime timezone sits on. */
export function timezoneHemisphere(
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): 'north' | 'south' {
  if (SOUTHERN_TZ_PREFIXES.some((p) => timeZone.startsWith(p))) return 'south';
  return SOUTHERN_TIMEZONES.has(timeZone) ? 'south' : 'north';
}

/** Gregorian Easter Sunday for `year` — Meeus/Jones/Butcher. */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31) - 1;
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month, day);
}

const DAY_MS = 86_400_000;

/** Is the named season on right now (or at `now`, for tests)? */
export function isSeasonNow(
  season: ThemeSeason,
  now: Date = new Date(),
  timeZone?: string,
): boolean {
  const m = now.getMonth();
  const d = now.getDate();
  const md = (month: number, day: number) => m === month && d === day;
  switch (season) {
    case 'winter':
      return timezoneHemisphere(timeZone) === 'south' ? m >= 5 && m <= 7 : m >= 11 || m <= 1;
    case 'christmas':
      return m === 11 && d <= 27;
    case 'new-year':
      return (m === 11 && d === 31) || (m === 0 && d <= 2);
    case 'easter': {
      // UTC arithmetic — local getTime() diffs break across DST changes.
      const sun = easterSunday(now.getFullYear());
      const dayUtc = Date.UTC(now.getFullYear(), m, d);
      const sunUtc = Date.UTC(sun.getFullYear(), sun.getMonth(), sun.getDate());
      return dayUtc >= sunUtc - 2 * DAY_MS && dayUtc <= sunUtc + DAY_MS; // Good Friday → Easter Monday
    }
    case 'april-fools':
      return md(3, 1);
    case 'pi-day':
      return md(2, 14);
    case 'tau-day':
      return md(5, 28);
    case 'mario-day':
      return md(2, 10);
    case 'earth-day':
      return md(3, 22);
    case 'star-wars':
      return md(4, 4);
    case 'towel-day':
      return md(4, 25);
    case 'sysadmin-day': {
      // Last Friday of July.
      const last = new Date(now.getFullYear(), 7, 0); // day 0 of Aug = Jul 31
      const lastFri = new Date(last.getFullYear(), last.getMonth(), last.getDate() - ((last.getDay() + 2) % 7));
      return md(6, lastFri.getDate());
    }
    case 'programmers-day': {
      const doy =
        Math.round((Date.UTC(now.getFullYear(), m, d) - Date.UTC(now.getFullYear(), 0, 1)) / DAY_MS) + 1;
      return doy === 256;
    }
    case 'talk-like-a-pirate':
      return md(8, 19);
    case 'mole-day':
      return md(9, 23);
    case 'halloween':
      return md(9, 31);
    case 'fibonacci-day':
      return md(10, 23);
  }
}

/** Named tag colours every theme provides (`themeTagPalette`). */
export const TAG_SLOTS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta'] as const;
export type TagSlot = (typeof TAG_SLOTS)[number];

export function isTagSlot(value: unknown): value is TagSlot {
  return typeof value === 'string' && (TAG_SLOTS as readonly string[]).includes(value);
}

export interface ThemeDefinition {
  id: string;
  name: string;
  mode: ThemeMode;
  colors: ThemeColors;
  ui?: ThemeUi;
  /** Optional hex per tag slot; unset slots come from the terminal colours. */
  tagColors?: Partial<Record<TagSlot, string>>;
  /**
   * The theme pickers only offer this theme while one of these seasons is
   * on (`season:` in the file). `config.yaml` can always select it directly.
   */
  seasons?: ThemeSeason[];
  /** Loaded from the user's themes folder (`~/.axn-term/themes/`), not built in. */
  user?: boolean;
}

/** One paired embedded host (a `axn-term://pair#` redemption). */
export interface RemoteDeviceRef {
  /** The host's stable id — routes `session.remote` and keys its keychain token. */
  hostId: string;
  /** This device as the host knows it (roster/revoke entry). */
  deviceId: string;
  /** The endpoint in use (an advertised alternate may take over on refresh). */
  url: string;
  name?: string;
  /** Host SPKI (base64url) — the TLS pin from the pair link, for pinning transports. */
  spki?: string;
  /** Advertised gateway alternates (discovery doc) — failover when `url` goes dark. */
  endpoints?: string[];
  /**
   * This device's own sidecar — the self-pairing "publish while hosting"
   * makes. Hidden from the paired-host UI: a remote session onto oneself
   * would spawn a /ws shell invisible to this window's model.
   */
  self?: boolean;
}

/**
 * The paired-host roster: `remoteDevices`, with a legacy single
 * `remoteDevice` entry folded in (configs written before the list existed).
 * Reads go through this everywhere — writes append/remove in `remoteDevices`.
 */
export function pairedDevices(
  settings: Pick<AppSettings, 'remoteDevice' | 'remoteDevices'>,
): RemoteDeviceRef[] {
  const list = [...(settings.remoteDevices ?? [])];
  if (settings.remoteDevice && !list.some((d) => d.hostId === settings.remoteDevice!.hostId))
    list.push(settings.remoteDevice);
  return list;
}

export interface AppSettings {
  /** Stable install identity sent at pairing — the host dedupes
   *  re-pairings of this device onto one roster entry. Minted once into
   *  config.yaml (web/mobile use localStorage instead). */
  installId?: string;
  theme: ThemeMode;
  lightTheme?: string;
  darkTheme?: string;
  defaultShell?: string;
  /** Extra shells offered by "Start session with…" (absolute paths) — merged
   *  over the backend's discovered list; configure in config.yaml. */
  shells?: string[];
  devinTaskParserEnabled?: boolean;
  sessionIcons?: Record<string, string>;
  pluginIcons?: Record<string, string>;
  /** Flat custom-icon bag (process names + plugin ids) — synced across remote viewers. */
  customIcons?: Record<string, string>;
  /**
   * Editor autosave, as in VS Code: `off` (default), `afterDelay` (about a
   * second after the last keystroke) or `onFocusChange` (when focus leaves
   * the editor). Closing or hiding a dirty editor also saves unless `off`.
   */
  editorAutoSave?: 'off' | 'afterDelay' | 'onFocusChange';
  /** Shell terminal font family. Empty/unset = built-in monospace stack. */
  shellFontFamily?: string;
  /** Shell terminal font size in px (default 14). */
  shellFontSize?: number;
  /**
   * Shell terminal line height multiplier (default 1.2 — xterm itself
   * defaults to 1.0). Applies to terminals only, not the panel.
   */
  shellLineHeight?: number;
  /**
   * Interface font family — rail, session panel, tabs, panels, dialogs.
   * Empty/unset = the system UI font. Terminals and editors keep their
   * monospace font.
   */
  uiFontFamily?: string;
  /** Session/workspace panel font family. Empty/unset = interface font. */
  panelFontFamily?: string;
  /** Panel font size in px — scales the panel relative to its 12px base. */
  panelFontSize?: number;
  /** Overall UI chrome scale in percent (100 = native). Excludes terminals. */
  uiZoom?: number;
  /** Render `session.summary` (set via `axn-session-summary`/`axn-session set --summary`) in the panel. */
  sessionSummaries?: boolean;
  /**
   * Let programs outside axn-term start a command in a new session
   * (`axn-term command axn-session create … --command`), as agterm's
   * `agtermctl session new --command` does. Off by default.
   */
  allowExternalCommands?: boolean;
  /**
   * How a session card in the panel is assembled from session fields —
   * see `app/sessionCardLayout.ts`. Unset = the default layout.
   */
  sessionCard?: import('./app/sessionCardLayout').SessionCardLayout;
  /**
   * Where the panel's "new session" affordance lives: a ghost row at the
   * end of each workspace's session list (`list`), a `+` button in the
   * workspace header (`header`), or `both` (default).
   */
  newSessionButton?: 'list' | 'header' | 'both';
  /**
   * Terminal cell renderer: `auto` (WebGL → canvas → DOM fallback chain,
   * including WebGL context loss), `webgl`, `canvas`, or `dom` to force.
   */
  terminalRenderer?: 'auto' | 'webgl' | 'canvas' | 'dom';
  /**
   * OSC 52 clipboard writes from programs in a terminal (Claude Code and
   * other TUIs copy this way): `focused` (default) honours them only from
   * the visible terminal the user is in, `off` ignores them all.
   */
  terminalClipboardWrites?: 'focused' | 'off';
  /**
   * Width of rendered markdown/asciidoc previews: `readable` (default) caps
   * the text column, `full` uses the whole tab. Toggled from the preview
   * header.
   */
  previewWidth?: 'readable' | 'full';
  /**
   * How many sessions start at once while a window restores (default: half
   * the cores, 2 to 6): the selected one first, the next released when a
   * started one has settled.
   * `0` starts them all at once, as before.
   */
  restoreConcurrency?: number;
  /** UI language — one of the locales bundled in libs/shell-ui (`en`, `ko`). */
  language?: 'system' | 'en' | 'ko' | 'de' | 'fr' | 'it' | 'nl' | 'zh' | 'ja';
  /**
   * Defaults for newly created sessions: `mainView` picks the pinned main
   * view ('shell' hosts the PTY, 'agent' an ACP chat), `acpAgent` the
   * agent command used when a session/workspace selects 'agent' without
   * its own command (space-split, e.g. `claude-agent-acp`).
   */
  sessionDefaults?: { mainView?: 'shell' | 'agent'; acpAgent?: string };
  /**
   * ACP agents for the "New agent session…" picker — name → command line
   * (space-split argv), e.g. `Mistral Vibe: vibe-acp`. None ship by default;
   * the workspace menu row appears only when at least one is configured (and
   * the backend can spawn processes). Row and session icons come from
   * `customIcons` keyed by the executable (`vibe-acp: <svg…>` or a Lucide
   * name).
   */
  acpAgents?: Record<string, string>;
  /**
   * Extra directories (absolute or `~/…`) the desktop file views — axn-edit,
   * axn-browse, axn-preview — may read and write, on top of `$HOME`. Applied
   * live when added; a removed root stays allowed until the app restarts.
   */
  fileAccessRoots?: string[];
  /**
   * Remote access — when true the rail shows the Remote console icon.
   * Publishing additionally needs remoteAuthorityUrl (configured inside the
   * console view). Undefined behaves as enabled-without-console (icon shows
   * only where a remote console already exists, e.g. web viewers).
   */
  remoteEnabled?: boolean;
  /**
   * Start hosting automatically when the app starts — persists the
   * "Start hosting" intent so the sidecar (and with it pairing +
   * publish-to-sidecar mirroring) comes back up after a restart.
   */
  hostAutoStart?: boolean;
  /**
   * Remote authority — publish this window's terminals to a Ramphastos
   * /remote hub so remote viewers (e.g. a phone browser) can attach and
   * drive them. Applied on app start.
   */
  remoteAuthorityUrl?: string;
  /**
   * The server this desktop publishes to, as resolved from its discovery
   * document (Settings → Remote → Server). When set, hub URL, issuer and
   * client id below are derived from it and re-checked on network changes;
   * without it they stay hand-configured as before.
   */
  remoteServer?: KnownServer;
  /** Optional user JWT for identity-bound hubs (anonymous dev hubs: unset). */
  remoteAuthorityToken?: string;
  /**
   * OIDC issuer for remote sign-in, e.g.
   * https://<host>:<port>/realms/axn-term — signs the desktop in so the hub
   * binds mirrored sessions to the account (multi-user isolation).
   */
  remoteAuthIssuer?: string;
  /** OIDC public client id used for the device-flow sign-in. */
  remoteAuthClientId?: string;
  /**
   * Paired embedded host — set when this desktop connected via a
   * `axn-term://pair#` link (no OIDC). The refresh token lives in the OS
   * keychain under `host-refresh-<hostId>`; `url` is the endpoint in use.
   * @deprecated Single-device form kept for configs written before
   * `remoteDevices`; reads go through `pairedDevices`.
   */
  remoteDevice?: RemoteDeviceRef;
  /**
   * Every paired embedded host — the roster `axn-term://pair#` links
   * append to. Each refresh token lives in the OS keychain under
   * `host-refresh-<hostId>`; `url` is the endpoint in use for that host.
   */
  remoteDevices?: RemoteDeviceRef[];
  /**
   * App log verbosity — desktop only (web has no file logger). Applies live;
   * `LOG_LEVEL` env still overrides at process start. Default: `info`.
   */
  logLevel?: 'error' | 'warn' | 'info' | 'debug' | 'trace';
  /**
   * App log folder — desktop only. Default is the OS-standard location
   * (macOS `~/Library/Logs/axn-term`); `AXN_TERM_LOG_DIR` env overrides.
   * Changing it takes effect on the next app start.
   */
  logDir?: string;
  /**
   * Extra dangerous-command regexes for the broadcast input's danger
   * gate — appended to the built-in rules (rm -rf, git push --force,
   * DROP TABLE, …). Each entry is matched case-insensitively against
   * every line of the broadcast buffer; a match opens the confirm
   * dialog before anything is sent. Invalid regexes are ignored with a
   * console warning.
   */
  broadcastDangerPatterns?: string[];
}

export const defaultSettings: AppSettings = {
  theme: 'dark',
  lightTheme: 'axn-light',
  darkTheme: 'axn-dark',
  defaultShell: '',
  shells: [],
  devinTaskParserEnabled: true,
  sessionSummaries: true,
  sessionIcons: {
    devin: 'Bot',
    claude: 'Bot',
    'claude-code': 'Bot',
    aider: 'Bot',
    codex: 'Bot',
  },
};

const themeFiles = import.meta.glob('../themes/*.{json,yaml,yml}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function normalizeTheme(raw: unknown): ThemeDefinition | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }

  const t = raw as Partial<ThemeDefinition>;
  if (!t.id || !t.name || !t.mode || !t.colors) {
    return null;
  }

  const season = (t as { season?: unknown }).season;
  const seasons = (Array.isArray(season) ? season : [season]).filter(
    (s): s is ThemeSeason => typeof s === 'string' && (THEME_SEASONS as readonly string[]).includes(s),
  );

  return {
    id: String(t.id),
    name: String(t.name),
    mode: t.mode === 'light' ? 'light' : 'dark',
    colors: t.colors,
    ui: t.ui,
    tagColors: normalizeTagColors(t.tagColors),
    seasons: seasons.length ? seasons : undefined,
  };
}

const TAG_HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function normalizeTagColors(raw: unknown): Partial<Record<TagSlot, string>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Partial<Record<TagSlot, string>> = {};
  for (const [slot, value] of Object.entries(raw)) {
    if (isTagSlot(slot) && typeof value === 'string' && TAG_HEX.test(value)) out[slot] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Used for a slot neither the theme nor its terminal colours fill with a hex. */
const FALLBACK_TAG_COLORS: Record<TagSlot, string> = {
  red: '#e5484d',
  orange: '#f76b15',
  yellow: '#ffb224',
  green: '#46a758',
  cyan: '#12a594',
  blue: '#0091ff',
  violet: '#6e56cf',
  magenta: '#d6409f',
};

/**
 * The theme's tag colours as hex: its `tagColors`, else its terminal
 * colours (orange and violet mixed from their neighbours when absent).
 */
export function themeTagPalette(theme: ThemeDefinition): Record<TagSlot, string> {
  const c = theme.colors;
  const fromTerminal: Record<TagSlot, string | undefined> = {
    red: c.red,
    orange: c.orange ?? mixHex(c.red, c.yellow, 0.5),
    yellow: c.yellow,
    green: c.green,
    cyan: c.cyan,
    blue: c.blue,
    violet: c.violet ?? mixHex(c.blue, c.magenta, 0.5),
    magenta: c.magenta,
  };
  const out = {} as Record<TagSlot, string>;
  for (const slot of TAG_SLOTS) {
    const value = theme.tagColors?.[slot] ?? fromTerminal[slot];
    out[slot] = value && TAG_HEX.test(value) ? value : FALLBACK_TAG_COLORS[slot];
  }
  return out;
}

// Used only if the bundled theme files fail to load: Axn Dark's terminal colours.
const fallbackTheme: ThemeDefinition = {
  id: 'axn-dark',
  name: 'Axn Dark',
  mode: 'dark',
  colors: {
    background: '#141110',
    foreground: '#E9E5E2',
    cursor: '#F0A3AA',
    cursorAccent: '#141110',
    selectionBackground: '#3A3330',
    selectionForeground: '#E9E5E2',
    black: '#2A2523',
    red: '#F45B69',
    green: '#3DBB72',
    yellow: '#E3B341',
    blue: '#4F9FD0',
    magenta: '#C08FD8',
    cyan: '#59C3C3',
    white: '#CFC9C5',
    brightBlack: '#877D79',
    brightRed: '#F0A3AA',
    brightGreen: '#6FD396',
    brightYellow: '#F0C869',
    brightBlue: '#82C6DC',
    brightMagenta: '#D8B4F0',
    brightCyan: '#A2D7D7',
    brightWhite: '#F7F4F2',
  },
};

/** Parse one theme file (`.json`, else YAML); null when it is not a theme. */
export function parseThemeFile(name: string, content: string): ThemeDefinition | null {
  const parsed = name.toLowerCase().endsWith('.json') ? JSON.parse(content) : loadYaml(content);
  return normalizeTheme(parsed);
}

const builtinThemes: ThemeDefinition[] = Object.entries(themeFiles)
  .map(([path, content]) => {
    try {
      return parseThemeFile(path, content);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`Failed to load theme ${path}:`, e);
      return null;
    }
  })
  .filter((t): t is ThemeDefinition => t !== null);

/**
 * Every theme, built-in and user, sorted by name. Mutated in place when user
 * themes load, so module-level imports see the current list; React callers
 * re-render through `subscribeThemes`/`themesVersion`.
 */
export const themeDefinitions: ThemeDefinition[] = [];
export const themeMap = new Map<string, ThemeDefinition>();

let themeVersion = 0;
const themeListeners = new Set<() => void>();

function rebuildThemes(user: ThemeDefinition[]) {
  // A user theme with a built-in's id replaces it — that is how a shipped
  // theme gets tweaked without a rebuild.
  const byId = new Map(builtinThemes.map((t) => [t.id, t]));
  for (const t of user) byId.set(t.id, t);
  const all = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  themeDefinitions.splice(0, themeDefinitions.length, ...all);
  themeMap.clear();
  for (const t of all) themeMap.set(t.id, t);
  themeVersion += 1;
  for (const l of themeListeners) l();
}
rebuildThemes([]);

/** Bumps whenever the theme list changes — a `useSyncExternalStore` snapshot. */
export function themesVersion(): number {
  return themeVersion;
}

export function subscribeThemes(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

/** A theme file as the platform hands it over: its file name and raw text. */
export interface ThemeFile {
  name: string;
  content: string;
}

/**
 * Replace the user themes with these files (`~/.axn-term/themes/*.{yaml,yml,
 * json}` on desktop). Files that do not parse or lack `id`/`name`/`mode`/
 * `colors` are skipped and reported. Returns what was loaded and what failed.
 */
export function setUserThemes(files: ThemeFile[]): { loaded: string[]; failed: string[] } {
  const user: ThemeDefinition[] = [];
  const failed: string[] = [];
  for (const f of files) {
    try {
      const t = parseThemeFile(f.name, f.content);
      if (t) user.push({ ...t, user: true });
      else failed.push(f.name);
    } catch {
      failed.push(f.name);
    }
  }
  rebuildThemes(user);
  return { loaded: user.map((t) => t.id), failed };
}

export const defaultAutoDarkThemeId = 'axn-dark';
export const defaultAutoLightThemeId = 'axn-light';
export const defaultThemeId = defaultAutoDarkThemeId;

export function getTheme(id: string | undefined): ThemeDefinition {
  return (id ? themeMap.get(id) : undefined) ?? fallbackTheme;
}

export function getEffectiveMode(mode: ThemeMode): EffectiveTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  if (mode !== 'auto') return 'dark';
  if (typeof window === 'undefined') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(settings: AppSettings): ThemeDefinition {
  const mode = getEffectiveMode(settings.theme);
  const fallbackId = mode === 'dark' ? defaultAutoDarkThemeId : defaultAutoLightThemeId;
  const id = mode === 'dark' ? settings.darkTheme : settings.lightTheme;
  // A stored id whose theme no longer ships (renamed or removed)
  // falls back to the default of the same mode, not to a dark theme.
  return getTheme(id && themeMap.has(id) ? id : fallbackId);
}

export const defaultShellFontFamily =
  '"Monaspace Neon Var", "Monaspace Neon", "Monaspace Argon Var", "Monaspace Argon", "Fira Code", "Cascadia Code", "Source Code Pro", ' +
  // Icon-font tail: WebKitGTK does no fontconfig per-glyph fallback for
  // private-use codepoints (unlike VTE/GNOME Terminal), so Powerline/Nerd/
  // Awesome prompt icons only render when an icon font is in the CSS family
  // list. Absent families are skipped, so listing the common ones is free.
  '"Symbols Nerd Font Mono", "Symbols Nerd Font", "NerdFontsSymbols Nerd Font Mono", "SourceCodePro+Powerline+Awesome Regular", monospace';
export const defaultShellFontSize = 14;
/**
 * xterm lineHeight multiplier. 1.0 packed rows too tightly once Monaspace
 * Neon started loading everywhere (it is bundled since Oct '24); 1.2 keeps
 * the relaxed spacing the previous fallback fonts gave.
 */
export const defaultShellLineHeight = 1.2;

/** CSS generic families — always "installed", no probe needed. */
const GENERIC_FONT_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
]);

/**
 * Font existence check. Two cases:
 *
 * - A web font registered with the document (bundled `@font-face`, or a
 *   `FontFace` added at runtime) is found in `document.fonts`.
 * - An installed font is measured in the DOM against two different generic
 *   fallbacks: a family that exists renders the probe itself and measures
 *   the same next to `serif` and `monospace`; a missing one falls through
 *   and takes each fallback's width.
 *
 * `document.fonts.check()` is NOT used: for a name without a matching
 * `@font-face` it answers "nothing to load" (true) in WebKit and Chromium,
 * so every typo would pass. A detached canvas is not used either — in
 * WebKit it cannot see user-installed fonts, and comparing against
 * `monospace` alone misreports the many coding fonts that share its 0.6em
 * advance.
 */
const fontProbeCache = new Map<string, boolean>();
// Webfonts resolve asynchronously — a name probed "missing" before the font
// loaded must not stay cached as missing forever.
if (typeof document !== 'undefined') {
  void document.fonts?.ready?.then(() => fontProbeCache.clear());
}

const FONT_PROBE_TEXT = 'mmmmmmmmmmWWWiiiiill';

function isRegisteredWebFont(name: string): boolean {
  const wanted = name.toLowerCase();
  try {
    const faces = document.fonts as unknown as Iterable<{ family: string }> | undefined;
    if (!faces || typeof (faces as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
      return false;
    }
    for (const face of faces) {
      if (face.family.replace(/^["']|["']$/g, '').toLowerCase() === wanted) return true;
    }
  } catch {
    // FontFaceSet not iterable here — fall through to the measurement.
  }
  return false;
}

/** Rendered width of the probe text in `fontFamily`, or null without layout. */
function measureProbe(fontFamily: string): number | null {
  const host = document.body ?? document.documentElement;
  if (!host) return null;
  const el = document.createElement('span');
  el.textContent = FONT_PROBE_TEXT;
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;' +
    'font-size:72px;font-style:normal;font-weight:400;letter-spacing:0;font-variant:normal;';
  el.style.fontFamily = fontFamily;
  host.appendChild(el);
  const width = el.getBoundingClientRect().width;
  el.remove();
  return Number.isFinite(width) ? width : null;
}

function singleFontExists(name: string): boolean {
  const cached = fontProbeCache.get(name);
  if (cached !== undefined) return cached;
  let exists = true;
  try {
    if (!isRegisteredWebFont(name)) {
      const quoted = `"${name.replace(/["\\]/g, '')}"`;
      const serif = measureProbe('serif');
      const mono = measureProbe('monospace');
      // No layout engine (tests, SSR) or indistinguishable fallbacks: there
      // is nothing to compare against, so stay permissive.
      if (serif !== null && mono !== null && Math.abs(serif - mono) > 0.5) {
        const nextToSerif = measureProbe(`${quoted}, serif`);
        const nextToMono = measureProbe(`${quoted}, monospace`);
        exists =
          nextToSerif !== null && nextToMono !== null && Math.abs(nextToSerif - nextToMono) < 0.5;
      }
    }
  } catch {
    exists = true;
  }
  fontProbeCache.set(name, exists);
  return exists;
}

/** Test hook: forget probe results (fonts registered after a probe). */
export function resetFontProbeCache(): void {
  fontProbeCache.clear();
}

/**
 * Does a single font family name resolve to an installed (or bundled) font?
 * Empty and generic family names count as available. Without a DOM there is
 * nothing to render with anyway, so everything counts as available.
 */
export function fontFamilyExists(family: string): boolean {
  const name = family.trim().replace(/^["']|["']$/g, '');
  if (!name) return true;
  if (GENERIC_FONT_FAMILIES.has(name.toLowerCase())) return true;
  if (typeof document === 'undefined') return true;
  return singleFontExists(name);
}

/**
 * Does a CSS font-family stack resolve to something real? A stack applies
 * when at least one listed (non-generic) family exists — a stack of only
 * missing names would fall through to the UA default (serif), which is why
 * configured fonts must be validated at apply time, not only at input time
 * (config.yaml edits bypass the settings field's own check).
 */
export function fontStackAvailable(stack: string): boolean {
  const names = stack
    .split(',')
    .map((n) => n.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  if (names.length === 0) return false;
  return names.some(
    (n) => GENERIC_FONT_FAMILIES.has(n.toLowerCase()) || fontFamilyExists(n),
  );
}

/**
 * The interface (chrome) font from settings: the configured stack when it
 * resolves to something real, else `undefined` — the stylesheet's system UI
 * stack applies. A generic fallback is appended so a partially matching
 * stack never drops to serif.
 */
export function resolveUiFont(settings: AppSettings): string | undefined {
  const family = settings.uiFontFamily?.trim();
  if (!family || !fontStackAvailable(family)) return undefined;
  return /(^|,)\s*(sans-serif|system-ui|ui-sans-serif|monospace|ui-monospace|serif)\s*$/i.test(family)
    ? family
    : `${family}, system-ui, sans-serif`;
}

/** Push the interface font to the document (unset → stylesheet default). */
export function applyUiFont(settings: AppSettings) {
  if (typeof document === 'undefined') return;
  const family = resolveUiFont(settings);
  const root = document.documentElement;
  if (family) root.style.setProperty('--font-ui-user', family);
  else root.style.removeProperty('--font-ui-user');
}

/** Convert a stored font-family list into a valid CSS `font-family` value.
 *  Names that contain whitespace or non-identifier characters must be quoted
 *  so the browser/xterm.js treat them as a single family instead of a stack
 *  of non-existent families (e.g. `DejaVuSansMono Nerd Font Mono`).
 */
export function cssFontFamily(stack: string): string {
  return stack
    .split(',')
    .map((n) => n.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
    .map((n) => {
      // CSS identifiers may contain letters, digits, hyphen, underscore.
      // Quote everything else, and always quote names with whitespace.
      if (/^[a-zA-Z0-9_-]+$/.test(n)) return n;
      return `"${n.replace(/"/g, '\\"')}"`;
    })
    .join(', ');
}

/** Resolve the shell terminal font from settings (defaults in parens). */
export function resolveShellFont(settings: AppSettings): {
  family: string;
  size: number;
  lineHeight: number;
} {
  const family = settings.shellFontFamily?.trim();
  return {
    // Lead with the configured family; append the built-in stack so a
    // config.yaml typo (or a font the DOM probe cannot see yet) falls back
    // to Monaspace rather than serif. Multi-word family names must be
    // CSS-quoted for xterm.js.
    family: family ? `${cssFontFamily(family)}, ${defaultShellFontFamily}` : defaultShellFontFamily,
    // xterm fontSize wants integer px.
    size: Math.round(
      (settings.shellFontSize && settings.shellFontSize > 0
        ? settings.shellFontSize
        : defaultShellFontSize) *
        (settings.uiZoom && settings.uiZoom > 0 ? settings.uiZoom / 100 : 1),
    ),
    lineHeight:
      settings.shellLineHeight && settings.shellLineHeight > 0
        ? settings.shellLineHeight
        : defaultShellLineHeight,
  };
}

export function getXtermColors(theme: ThemeDefinition): ITheme {
  const c = theme.colors;
  return {
    background: c.background,
    foreground: c.foreground,
    cursor: c.cursor,
    cursorAccent: c.cursorAccent ?? c.background,
    selectionBackground: c.selectionBackground,
    selectionForeground: c.selectionForeground ?? c.foreground,
    black: c.black,
    red: c.red,
    green: c.green,
    yellow: c.yellow,
    blue: c.blue,
    magenta: c.magenta,
    cyan: c.cyan,
    white: c.white,
    brightBlack: c.brightBlack,
    brightRed: c.brightRed,
    brightGreen: c.brightGreen,
    brightYellow: c.brightYellow,
    brightBlue: c.brightBlue,
    brightMagenta: c.brightMagenta,
    brightCyan: c.brightCyan,
    brightWhite: c.brightWhite,
  };
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
/** Share of `--bg` in `--chrome` — keep in sync with styles.css. */
const CHROME_BG_SHARE = 0.94;

/**
 * sRGB mix of two #rrggbb colours (`share` of `a`, the rest `b`) — the same
 * result as CSS `color-mix(in srgb, a share%, b)`. Undefined when either is
 * not a plain hex colour.
 */
export function mixHex(a: string | undefined, b: string | undefined, share: number): string | undefined {
  if (!a || !b || !HEX_COLOR.test(a) || !HEX_COLOR.test(b)) return undefined;
  const channel = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  const mixed = [0, 1, 2].map((i) => Math.round(channel(a, i) * share + channel(b, i) * (1 - share)));
  return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

const GRADIENT = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i;

/**
 * A theme gradient value, or undefined. Only a bare gradient function is
 * accepted — no `url()`, no extra declarations — since user theme files are
 * untrusted input that ends up in an inline style.
 */
export function safeGradient(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (!GRADIENT.test(v) || !v.endsWith(')') || v.length > 1000) return undefined;
  if (/url\(|[;{}<>\\]|\/\*|\bimage-set\(/i.test(v)) return undefined;
  return v;
}

export function applyTheme(theme: ThemeDefinition) {
  if (typeof document === 'undefined') return;

  const root = document.documentElement;
  const c = theme.colors;
  const ui = theme.ui ?? {};

  const vars: Record<string, string | undefined> = {
    '--bg': ui.bg ?? c.background,
    '--terminal-bg': c.background,
    '--bg-secondary': ui.bgSecondary ?? c.selectionBackground ?? c.background,
    '--surface': ui.surface ?? c.selectionBackground ?? c.background,
    '--surface-hover': ui.surfaceHover ?? c.brightBlack ?? c.background,
    '--text-primary': ui.text ?? c.foreground,
    '--text-secondary': ui.textSecondary ?? c.brightBlack ?? c.foreground,
    '--text-inverted':
      ui.textInverted ?? (theme.mode === 'dark' ? '#000000' : '#ffffff'),
    '--border': ui.border ?? c.brightBlack ?? c.background,
    '--accent': ui.accent ?? c.blue,
    '--accent-hover': ui.accentHover ?? c.cyan,
    '--cursor': ui.cursor ?? c.cursor ?? c.foreground,
    '--green': c.green,
    '--red': c.red,
    '--yellow': c.yellow,
    '--blue': c.blue,
    '--magenta': c.magenta,
    '--cyan': c.cyan,
    // Themes rarely define a dedicated orange — falling back to brightRed
    // made "warning" indistinguishable from "critical", so default to a true
    // orange instead.
    '--orange': c.orange ?? '#f97316',
    '--violet': c.violet ?? c.brightMagenta,
  };

  for (const [key, value] of Object.entries(vars)) {
    if (value) {
      root.style.setProperty(key, value);
    }
  }
  for (const [slot, value] of Object.entries(themeTagPalette(theme))) {
    root.style.setProperty(`--tag-${slot}`, value);
  }

  // Optional pins for the derived tokens — cleared when the theme leaves
  // them out, so the stylesheet's color-mix defaults apply again.
  const derived: Record<string, string | undefined> = {
    '--chrome': ui.chrome,
    '--raised': ui.raised,
    '--elevated': ui.elevated,
    '--attention': ui.attention,
  };
  for (const [key, value] of Object.entries(derived)) {
    if (value) root.style.setProperty(key, value);
    else root.style.removeProperty(key);
  }

  // Optional gradient layers (`.chrome-surface` / `.content-surface`).
  const gradients: Record<string, string | undefined> = {
    '--chrome-image': safeGradient(ui.chromeGradient),
    '--bg-image': safeGradient(ui.bgGradient),
  };
  for (const [key, value] of Object.entries(gradients)) {
    if (value) root.style.setProperty(key, value);
    else root.style.removeProperty(key);
  }

  // Desktop (macOS): paint the native window background / title bar in the
  // chrome colour, so the title bar row and the rail read as one surface.
  // The native side needs #rrggbb, so the stylesheet's color-mix default is
  // computed here as well; anything that is not a hex colour skips.
  const chrome = ui.chrome ?? mixHex(vars['--bg'], vars['--text-primary'], CHROME_BG_SHARE);
  if (chrome && HEX_COLOR.test(chrome)) {
    shellPlatform()?.setTitlebarColor?.(chrome);
  }

  const effect = resolveThemeEffect(ui.effect);
  if (effect) root.setAttribute(THEME_EFFECT_ATTR, JSON.stringify(effect));
  else root.removeAttribute(THEME_EFFECT_ATTR);

  root.dataset.theme = theme.mode;
  root.style.colorScheme = theme.mode;
}
