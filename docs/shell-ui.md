# shell-ui internals

Conventions inside `libs/shell-ui` — the protocol-agnostic UI shared by the
desktop and web shells. Components never import platform APIs directly;
everything platform-specific goes through the `SessionBackend` /
`ShellServices` seam (desktop-only actions simply disappear when a service
is absent — never stub a no-op).

## Shared building blocks

- `Dialog` (`app/Dialog.tsx`) — every modal. It is the scrim and the box:
  `role="dialog"` (`alertdialog` for a confirmation), `aria-modal`, named by
  its `<DialogTitle>` (or `label`) and described by its
  `<DialogDescription>`. The focus moves in on open (`data-autofocus`, else
  the first control), stays inside on Tab, and returns to where it was on
  close; everything behind is `inert`, so no key or click reaches a terminal
  under the scrim. Escape closes (`closeOnEscape`), a scrim click only with
  `closeOnScrim`. Enter activates the focused control — `onDefaultAction`
  runs only from the box, its text or a text field (⌘/Ctrl+Enter in a
  textarea), never while another button has the focus. Never add a
  document-level `keydown` listener for Enter or Escape to a modal. Box and
  buttons come from `chromeStyles.ts`: `dialogPanelClass`, `dialogTitleClass`,
  `dialogButtonClass`, `dialogPrimaryButtonClass`, `dialogDangerButtonClass`,
  `dialogQuietButtonClass`, `dialogFieldClass`.
- `SearchPickerModal` — the shared searchable list picker (grouped,
  disabled/badged rows, a shortcut per row, optional create row); also
  behind `pickFromList()` from `app/pickerHost.tsx`, which in-process
  plugins await from a menu row, and behind the command palette. The field
  is a `combobox` that keeps the focus; the rows are a `listbox` of
  `option`s reached with `aria-activedescendant` (↑ ↓ PageUp PageDown Home
  End, Enter picks). `filter` replaces the built-in substring filter and
  returns the rows in the order to show; `instant` (also on `Dialog`) drops
  the entrance motion for a surface that must be there on the key press.
  `KeyCap` is the key label used in rows, the shortcuts page and hints.
- `ContextMenu` — fixed-position popup portalled into `document.body` (the
  panel's CSS `zoom` and ancestor overflow can't offset or clip it), placed
  by `placeMenu`: opens at the click, flips up/left near window edges,
  clamps, re-places via ResizeObserver as content grows, capped to window
  height with scrolling; outside-mousedown/Escape dismiss. Every right-click
  menu wraps its items in it; an unhandled right-click opens `AppContextMenu`
  (Copy/Paste/Select all for the terminal under the pointer via
  `terminalAt`/`registerTerminalElement` in `terminalRegistry.ts`;
  Cut/Copy/Paste/Select all for text fields; "Reload window").
  It is a `role="menu"` without per-caller work: the buttons and links
  inside become `menuitem`s (a row names `menuitemcheckbox`/`menuitemradio`
  itself), hairlines `separator`s, disabled buttons `aria-disabled` — a row
  disabled by class only sets `aria-disabled` itself. Focus moves in on open
  (first row when a key opened it, the menu itself after a click, so nothing
  lights up under the mouse) and back to where it was on close. Keys:
  Up/Down around the ends, Home/End, a typed first letter, Enter/Space,
  Right/Left on a row with `aria-expanded`, Escape and Tab close.
  `kind="popup"` is for content with its own roles and keys (`Dropdown`'s
  listbox). `useContextMenuTrigger` also returns `onKeyDown`: Shift+F10 / the
  Menu key open the same menu at the element (`isContextMenuKey`,
  `menuPositionAt`).
- Tooltips — the shared `TooltipHost` (`app/Tooltip.tsx`, mounted once in
  `ShellApp`): put `data-tip="..."` on an element — never the native `title`
  attribute. Disabled controls swallow pointer events, so put `data-tip` on
  a wrapper (`IconButton` does this internally). Rail tooltips sit right of
  the item (`data-tip-side="right"`, `placeTooltip` in
  `app/tooltipPlacement.ts`): the tool's name with shortcut — "Docker (⌘3)"
  — and at most one status line.
- `ErrorBoundary` (`app/ErrorBoundary.tsx`) — one per session sub-view tab
  (Reload view / Close tab) and a root one in `ShellApp` (Reload window — a
  page reload runs no React cleanup, so PTYs survive and reattach).
- `PathActionMenu` / `FileHoverPreview` — the shared file row menu (Open,
  Edit, Preview, Reveal, Copy Path, content preview — a thumbnail for
  images, a muted looping one for videos — Copy for decoded images) and hover card (`placeHoverCard` in `hoverCardPlacement.ts`,
  re-placed via ResizeObserver).
- Reuse instead of ad-hoc classes: `app/StatusChip.tsx` (the coloured 16 px
  title-row chip — `color` a theme colour name or hex, optional
  `href`/`icon`/`tip`; the branch chip and the MR/PR chip use it, the MR/PR
  colour is `mrStatusTone` in `glabMr.tsx`, shared by glab-mr and gh-pr),
  `app/chromeStyles.ts` (strip, ghost / primary / secondary buttons,
  field), `app/RailItem.tsx` (rail slots — plugins render it from
  `renderRail`), `app/PanelHeader.tsx`, `app/EmptyState.tsx`,
  `tabStripTabClasses` in `app/tabStyles.ts`. `Dropdown`
  (`app/Dropdown.tsx`) is the app's select — a button plus the shared
  `ContextMenu`, never the browser's `<select>`.

## Terminal input and OSC handling

Every write to a PTY — keys, hidden-command writes, Shift+Enter — goes
through the per-PTY ordered writer `createTerminalInput`
(`terminalRenderer.ts`, shared by `ShellTerminal` and `SubShellView`).

- Terminals honour OSC 52 clipboard writes via `handleClipboardWrites`
  (TUIs with their own mouse selection, e.g. Claude Code, copy that way and
  leave xterm with no selection); reads (`?`) are refused, payloads over
  1 MiB are dropped, and a write only lands while that terminal is visible
  and focused (`terminalHasFocus`) — `terminalClipboardWrites: off` in
  config.yaml turns them off entirely.
- OSC 10/11/12 color reports that xterm.js emits on the input channel are
  routed by the writer: a fresh `getForegroundProcess` probe decides — a
  shell comm or dead foreground = dead letter → dropped (real terminals
  echo the reply at the prompt) — then the write itself goes through the
  backend's `writeWhenRaw`/`write_when_raw` termios gate *inside* the
  queue: it resolves only after the bytes land (or drop still-cooked at
  `OSC_REPORT_RAW_WAIT_MS` = 2 s), so the reply is written at the
  cooked→raw flip — inside the asker's probe window. Writing into a
  still-cooked tty echoes the reply and canonical-buffers it into the
  asker's input (the devin-restore leak). A hung probe (>1 s) falls through
  to the raw gate; with no gate or no probe the fallbacks are the raw gate
  alone or a ~75 ms delay. Input after a pending report queues behind it —
  devin sends `ESC]10;? ESC]11;? ESC[c` and treats the DA1 answer as its
  sentinel, so a DA1 reply overtaking a pending report made devin type the
  colors into its input (`devin --osc` flow fixture models that sentinel).
- Copy reads `terminalSelection` — xterm's live selection, else the user's
  last one, forgotten on a left click or typing.
- Unmount cleanups (`ShellTerminal`, `SubShellView`) wrap every teardown
  step in `safely()` and dispose the renderer addon before the xterm — an
  exception escaping an effect cleanup would blank the whole window.
- `terminalRenderer` setting: `auto` (WebGL → canvas → DOM fallback, incl.
  context loss) / `webgl` / `canvas` / `dom`, hot-swapped on the live
  terminal since recreating the PTY would kill the session.

## Reload and replay

"Reload window" (`⌘⇧R`/`Ctrl+Shift+R`, `isReloadShortcut`) saves state and
reloads the page: no React cleanup runs, so PTYs survive and reattach; every
live terminal's serialized screen is stashed in sessionStorage first
(`stashTerminalReplays`/`takeReloadReplay` in `terminalRegistry.ts`), so the
reloaded window repaints scrollback and a running TUI's alt screen instead
of coming back blank. sessionStorage dies with the app session, same as the
PTYs — a fresh start never replays a dead terminal.

## Drag & drop

`app/dropGuard.ts` (installed once in `ShellApp`) cancels drags from outside
the window in capture — neither the webview nor view drop targets see them;
only `application/x-axn-*` drags and drags that started in the window pass.
Foreign ones go to `app/fileDrop.ts`: files/links dropped on a terminal are
pasted shell-quoted at the prompt (how Claude Code picks up images);
anywhere else = no-drop. WebKitGTK hides a dropped file's path, so on Linux
the desktop keeps Tauri's native drop handler and `services.onFileDrop`
delivers paths (terminal = last `dragover` target); macOS/Windows disable it
and the page's `drop` carries the files — saved via
`backend.saveDroppedFile` (desktop `save_dropped_file` command →
`<runtime dir>/axn-term-drops/`). Web/remote viewers have no
`saveDroppedFile`, so drops there paste nothing. As a backstop the Tauri
windows refuse any navigation away from the app (`is_app_navigation` in
`window.rs`) — a page replaced by an opened file would also lose the close
handler.

## Terminal links

The link provider (`terminalLinks.ts`, used by `ShellTerminal`) reconstructs
URLs split across a line break — soft wrap on a narrow terminal or a hard
wrap inside a table cell. A `scheme://` token reaching the line edge or
flush against a cell border extends into continuation rows (column 0 for
soft wraps; same column under a matching border/blank prefix for cells), and
the link range spans all fragment rows. A token space-padded to a cell's
right border also counts as cut: the continuation is the first token of the
same cell on the next row, trusted only when the row shares the table's
border layout and every other cell is blank (single-cell tables additionally
need an unmatched `(` before the URL). Hover shows the card with the joined
link; plain single-line URLs stay click-only. The provider also underlines
bare **text targets** a plugin reader claims (see plugins.md — the hover or
click opens `TargetCard` instead of silently opening the URL, and only when
some plugin offers an action on it). A multi-row selection is
rejoined without wrap indentation (`wrappedSelectionCandidates` — agent
TUIs hard-wrap long paths) and its longest resolvable path/URL-like word
gets the card; otherwise a copy-only card.

**File paths** are linked from the printed token, whatever surrounds it:
backticks, `**bold**`, `(…)?`, a leading `./` / `../` / `.dotdir/`, an editor
position (`a.ts:42:7`, `#L10-L20`, `(42)`) or a git diff side (`a/…`, `b/…`) —
`pathVariants` lists the names a token may stand for, the first that exists
wins. A path a TUI hard-wrapped at the row width (no soft-wrap flag, the rest
on the next row, indented or cut mid-word) is joined with the neighbouring
rows (`wrappedPathCandidates`); the provider keeps the longest join that
exists, so a wrong join costs a stat, never a bad link. A *relative* path the
session does not have is looked up in the session's related folders
(`lookupLinkPath`): one holder → the card opens with "In related folder …"
(and "on remote host …" for a remote session); several → the card is an error
naming them all and offers no actions. "Open" on a folder opens the app's own
browser tab; the OS file manager is the separate "Reveal" row. All of these
cases are tested in one file, `terminalLinks.test.tsx` (helpers, then the
provider against a real xterm).

## UI design tokens (chrome)

App chrome (rail, session panel, tab strips, plugin view headers, dialogs)
is styled from a small token set in `libs/shell-ui/src/styles.css`, derived
in CSS (`color-mix`) from the theme values `applyTheme()` sets — theme
files need no changes; a theme may pin one through the optional `ui` keys
`chrome`, `raised`, `elevated`, `attention`. Two more `ui` keys, `chromeGradient` and `bgGradient`, take a bare CSS gradient (`safeGradient` in `themes.ts` rejects `url()` and extra declarations) painted by `.chrome-surface` (rail, session panel, window base — one window-fixed wash) and `.content-surface` (content pane); terminals stay flat. `ui.effect` (`{type: snow|rain, density?, color?, opacity?, ground?}`; `ground` is snow only — the max px height of a drift that builds along the window's bottom edge, `resolveThemeEffect`) adds a decorative falling-particle canvas (`ThemeEffect.tsx`) over the window; it stops under `prefers-reduced-motion` and while the window is hidden.

- Fonts: `--font-ui` (system UI stack, `uiFontFamily` setting) for all
  chrome; `--font-mono` only for terminal/editor/inline code. Sentence case,
  no `uppercase`; 11 px smallest text (10 px numeric badges).
- Surfaces: `--chrome` (rail, panel, window base), `--bg` (content),
  `--raised` (cards), `--elevated` (menus, tooltips, dialogs).
- Lines/states: `--hairline`/`--hairline-strong` (no boxed controls), hover
  `--fill-1`, pressed/active tab `--fill-2`, selection `--fill-accent`,
  needs-you `--attention`/`--fill-attention`, focus `--ring`
  (`:focus-visible`).
- Metrics/motion: `--rail-w`, `--toolbar-h`, `--radius-sm|md|lg|xl`,
  `--dur-1|2`.
- macOS overlay title bar: `data-titlebar="overlay"` on `<html>` (set in
  `apps/desktop/src/app/titlebar.ts`) enables `--titlebar-h`/
  `--titlebar-overhang`.

## Settings

`app/SettingsModal.tsx` is the shell: pages in a side bar, one search over
all of them, one column at a time where the panel is narrow (container
query, so the dialog, the preferences window and a phone share it). It loads
lazily (`lazyViews.tsx`).

- App settings are data: `app/settings/useSettingsPages.tsx` returns pages →
  groups → `Setting`s (title, detail, keywords, control). Add a setting
  there and it renders as a row and is found by search — by its translated
  title and detail, plus `keywords` for other words. Leave out what the
  platform cannot do.
- Controls (`SwitchControl`, `SelectControl`, `NumberControl`, …) live in
  `app/settings/SettingRow.tsx` and take their id, name and description from
  the row.
- Sections, cards and switches come from `app/pageParts.tsx`, shared with
  the Remote view.
- The pages are listed in `app/settings/pages.ts` (`SETTINGS_PAGES`); the
  palette offers one command per page from the same list, and
  `<SettingsModal page>` opens on one.
- "Keyboard shortcuts" (`app/settings/shortcutSettings.tsx`) is read-only
  and generated from `APP_SHORTCUTS`: one row per shortcut bound on this
  platform, its keys as key caps, found by search by title and by key
  ("ctrl+shift+p"). Nothing is listed there by hand.

## Motion

`src/motion` is the only place that uses GSAP. Two durations and one curve,
the CSS tokens' values: `--dur-1` (120 ms) for menus, tooltips and everything
that leaves, `--dur-2` (200 ms) for dialogs, lists, sections, panels and
pages, both on `--ease-out`.

| Use | For |
| --- | --- |
| `ref={surfaceRef('dialog')}` | an element that mounts and unmounts: `dialog` (the backdrop — `Dialog` does this), `notice`, `sidePanel`, `rightPane`, `fade`, `popover`, `page`, `content`, `badge` |
| `useSurface(ref, 'menu', placed, origin)` | the same for something measured before it is shown |
| `<MotionList arrangement=…>` | rows that come, go or change places; mark them `data-motion-key`, folding parts also `data-motion-fold` |
| `<Fold open=…>` | a section that owns its open state |
| `<MotionPage view=…>` | the area whose page changes |
| `usePop(value)`, `markerRef(group)` | a status that turns; one mark shared by several items |

- **Exits are copies.** React removes the closed element at once, so focus,
  listeners, tests and screen readers see it gone. What fades is an inert,
  `aria-hidden` clone (`data-motion-ghost`) that removes itself, also when it
  is interrupted, the window is hidden or frames stop. Reopening takes over
  from the opacity the copy had.
- **Layout changes once**, before the motion. Only transform, opacity and
  clip-path move, and no inline style stays behind.
- **Lists play only for a changed `arrangement`.** Leave selection and status
  out of it. Pass typed filters as `instantKey`: a change that comes with a
  new key is instant.
- **Never a terminal.** An element that contains an `.xterm` is not moved or
  copied.
- **Reduced motion**: opacity only, 120 ms; moves are instant.
- **Loading.** `startMotion()` in the app entry points loads GSAP as its own
  chunk after the first paint. Until then, and in tests that do not call
  `loadMotion()`, everything is instant. The ticker sleeps when nothing moves.

Look at it in Storybook under App/Window.

## Rail, views, and shortcuts

The rail holds tools only: one item per plugin view — or per entry for a
plugin declaring `railEntries` (`app/railOrder.ts`) — Settings at the bottom
behind a hairline. Rail order, ⌘N numbering, active view and
`app/viewHost.ts` (`openView`/`selectView`/`activeView`, per window) all
work on view keys. Window-chrome shortcuts live in `app/shortcuts.ts`,
handled on `window` (capture) by ShellApp; terminals let them through
(`isAppChromeShortcut` next to `isAppNavigationShortcut`/`isReloadShortcut`
in `ShellTerminal.tsx`/`SubShellView.tsx`):

- `⌘1`…`⌘9` (`Ctrl+1…9`) open the 1st…9th rail view in rendered order
  (`railViewIds` — slots without a view take no number); pressing the
  active view's shortcut returns to the session. `⌘0` is never a rail
  shortcut (View → Actual Size), so there are nine.
- `⌃⌘S` (`Ctrl+Shift+S`) shows/hides the session panel. The toggle button
  sits in the title-bar row right of the traffic lights; without that row
  and with the panel closed it falls back to the top of the rail, carrying
  the count of raised attention flags.
- `⌘,`/`Ctrl+,` is the app menu's Preferences… accelerator (native side
  picks the shell window via `window::settings_target` and emits
  `menu-settings`; `App.tsx` forwards `axn:menu-settings`, ShellApp toggles
  the dialog). The standalone settings window opens only when no shell
  window is open.
- `Ctrl/⌘+Alt+←/→` cycles the selected session's sub-view tabs (or a
  `hostsTabs` view's hosted tabs), `↓/↑` sessions, `Shift+↓/↑` workspaces.
- A tab strip (`TabStrip`) is a `tablist` with one tab stop, the showing
  tab (`tabProps`): Left/Right around the ends and Home/End move focus,
  Enter/Space switch, Delete presses the tab's `data-tab-close` button,
  Shift+F10 / the Menu key open the tab's right-click menu. Status dots
  carry their meaning as `role="img"` labels.
- The command shortcuts below, dispatched by `useAppCommands`.
- The Remote plugin's rail box (globe + `Local`/host entries) is a
  remote-context switcher: an entry selects which remote you're working
  on — it never spawns a session. Contract and architecture:
  [remote.md](remote.md).

### The shortcut table

`APP_SHORTCUTS` in `app/shortcuts.ts` is the one list of the app's
shortcuts: id, translated title, group, and `chords(env)` — the key
combinations for `env = { mac, windowKeys }`. The Settings page, the key
shown beside a palette row, the rail tooltip, `aria-keyshortcuts` and the
handler all read it (`shortcutLabels`, `shortcutAria`, `shortcutMatches`),
so a binding is changed in one place. `windowKeys` is
`platform.windowShortcuts`: true only where the app owns its window (the
desktop app). In a browser tab the tab and window chords belong to the
browser, never reach the page, and are left unbound — not listed, not
shown, not handled.

A chord has a `scope`: `everywhere`, `outsideEditor` (not while a Monaco
editor has the focus, which uses the chord itself), `outsideTerminal` (not
in a terminal), `outsideText` (not in a terminal or a text field). Matching
is by the produced key for printable ASCII and by the physical key
otherwise, so a non-Latin layout still works.

| Action | macOS app | Linux/Windows app | Browser |
| --- | --- | --- | --- |
| Command palette | `⌘K`, `⇧⌘P` | `Ctrl+Shift+P`; `Ctrl+K` outside terminals and text fields | as the OS column |
| Search sessions | `⇧⌘O` | `Ctrl+Shift+O` | as the OS column |
| New session | `⇧⌘N` | `Ctrl+Shift+N` | — |
| Close session | `⇧⌘W` | `Ctrl+Shift+Q` | — |
| New sub-shell tab | `⌘T` | `Ctrl+Shift+T` | — |
| Close tab | `⌥⌘W` | `Ctrl+Shift+W` | — |
| New window | `⌘N` | `Ctrl+N` outside terminals | — |

Why these:

- On Linux and Windows a terminal owns every `Ctrl+letter` (`Ctrl+K` kills
  to the end of the line, `Ctrl+T`/`Ctrl+W`/`Ctrl+N`/`Ctrl+P` are readline
  and editor keys), and a terminal cannot tell `Ctrl+Shift+letter` from
  `Ctrl+letter`, so the app takes `Ctrl+Shift+letter` — the convention of
  every Linux terminal — and the plain `Ctrl+K` only where no terminal or
  text field has the focus. On macOS `⌘` never reaches the shell.
- `⌘W` is Close Window and `⌘Q`/`⌘H`/`⌘M` are the app menu's on macOS (the
  default Tauri menu): the page never sees them. Close tab is `⌥⌘W`, close
  session `⇧⌘W`.
- `⌘N`/`Ctrl+N` was already New window, so New session is the shifted one.
- `Ctrl+Shift+C`/`V` (copy/paste), `Ctrl+Shift+R` (reload), `Ctrl+Shift+S`
  (panel) and `Ctrl+Shift+I` (dev tools) were taken; `Ctrl+Alt+letter` is
  AltGr on Windows keyboards and is not used for letters.
- A browser keeps `Ctrl/⌘+T`, `N`, `W` and their shifted forms: those
  actions have no key there. Firefox also keeps `Ctrl/⌘+Shift+P` (private
  window); `Ctrl/⌘+K` outside a terminal and the rail's button still open
  the palette.

Tests (`shortcuts.table.test.ts`) hold the table to it: no two actions on
one chord in any environment, none on a chord the shell, the OS or the
webview owns, and none of the window chords bound when `windowKeys` is off.

### Commands and the palette

`APP_COMMANDS` in `app/commands.ts` is the registry: `{ id, title, group,
shortcut?, builtin?, keywords?, when?, enabled?, input?, run(app, text?) }`.
A command acts through `CommandContext` — the handful of app actions
`useAppCommands` hands it — never through ShellApp's state. `shortcut`
names a row of the shortcut table (the title is then the table's);
`builtin` names the hidden `axn-*` command the palette row runs through the
same dispatcher as a typed one (its echo reply is dropped: nothing is
typed into the terminal). `when` hides a command that makes no sense here,
`enabled` greys one that cannot run now, `input` asks for a line of text
first (rename). Built on top: one command per rail view, per Settings page
and per theme, and what the enabled plugins contribute for the selected
session — their `sessionMenuItems`, `workspaceMenuItems`, `workspaceActions`
and their `commands` that take no argument — under the plugin's name.

`useAppCommands` (one call in ShellApp) builds the context, handles the
command shortcuts on `window` (capture; not while another modal is open,
not on key repeat), hosts the palette and keeps the recently used commands
(`localStorage`, `axn-term:palette-recent`). A destructive command goes
the mouse's way: closing a session with a running process asks first.

The palette (`app/CommandPalette.tsx`, `SearchPickerModal` underneath)
lists the commands by group, recently used first, fuzzy-filtered
(`app/commandSearch.ts`: letters in order, word starts and runs score
higher, a group stays together). `@` switches to the sessions, by
workspace — "Search sessions" opens it that way. It opens without motion,
and closing it puts the focus back in the session. It is also on the rail
(above Settings) — the way in on a phone, where there are no keys.

To add a command: add it to `APP_COMMANDS` (and a row to `APP_SHORTCUTS`
if it gets a key, then `COMMAND_SHORTCUTS` for `useAppCommands` to handle
it). The palette, the shortcuts page and the tests pick it up.

## Session panel

- Keyboard: the list is a `tree` (workspace headers level 1 with
  `aria-expanded`, sessions and the "New session" row level 2 in a `group`;
  the showing session is `aria-current`, marked ones `aria-selected`) with
  one tab stop — `useRovingList` (`app/useRovingList.ts`) keeps it in the
  DOM, on the row with focus, else the showing session, so moving renders no
  row. Up/Down, Home/End, Left to the workspace, Right into an open one move
  focus only; Enter/Space select the session (focus follows to its view) or
  toggle the workspace, with Shift/Ctrl/⌘ as on a click; F2 renames the
  focused row; Shift+F10 / the Menu key open its menu. Controls inside a row
  marked `rovingSub` are in the tab order only for the row that is the tab
  stop. New rows spread `rovingItem(key)`.
- Header filter input (`PanelSearch`, `app/sessionSearch.ts`):
  case-insensitive substring match on workspace names and on placed session
  fields' `search(ctx)` terms; matched substrings accent-highlight,
  collapsed workspaces force-expand while filtering, Esc/✕ clears.
- Attention: "N waiting" in the panel toolbar filters to flagged sessions;
  sessionless flags get a warning button opening `AttentionModal`.
- Status stack (`app/panelStatus.ts`): numbers that are read, not clicked,
  don't go in the rail — machine meters and tool statistics publish one
  group each via `publishPanelStatus(pluginId, group)` from a mounted
  component (`PublishPanelStatus` in `app/PanelStatusSection.tsx`) or the
  headless `panelStatus` hook. `PanelStatusSection` draws groups as a flat
  stack of top-level accordions in rail order, "System" last (`system:
  true` groups — host metrics only); each header shows collapsed "label
  value" pairs, warnings first. Capped at 40 % of panel height. Window
  state `pluginData['axn-panel']` holds `systemExpanded` + `expandedGroups`.
- Per-plugin `statusDisplay` (plugins.yaml; `resolveStatusDisplay`) picks
  where status shows: `panel` (its accordion) or `rail` (the
  `renderRailDetail` item, else plain icon; accordion dropped via
  `hiddenStatusSources`). `auto`/unset = rail on touch devices, panel
  otherwise.
