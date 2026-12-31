# State and config

Application state lives under the user's home directory. Desktop file
access splits on read vs write: reads (`readFile`/`readBytes`/`listDir`/
`fsExists`) bypass `tauri-plugin-fs` entirely through the unscoped
`fs_read_text`/`fs_read_bytes`/`fs_read_dir`/`fs_exists` commands
(`std::fs`, `~` + cwd resolution) — a terminal can `cat` anything anyway,
so scoping reads only produced `forbidden path` errors for previews and
browsed paths outside `$HOME`. Writes (`writeFile`/`mkdir`) stay on `tauri-plugin-fs` as an
allowlist (#101): the capability grants no static write scope; writable are
only the app's own dirs (granted at startup in `lib.rs`: `~/.axn-term`,
the agent-event dirs and the agent hook files), dialog-picked files and the
user's `fileAccessRoots` from config.yaml (`allow_file_roots`; grants are
additive until restart). Roots are canonicalized
(`files.rs::file_access_root`): `..`, filesystem roots, `$HOME` itself and
its ancestors, hidden dirs in `$HOME` (`~/.config`, `~/.local`, …),
`~/bin`, `~/Library`, `~/AppData` and system dirs (`/etc`, `/usr`, …) are
refused — name project folders (`~/code`). On top, the write/mkdir deny
list in `capabilities/default.json` beats every grant: `~/.ssh`,
`~/.gnupg`, shell startup files, `~/.config/**` (autostart, systemd,
environment.d, fish, git), `~/.local/**` (`bin`, `.desktop` files),
`~/bin`, LaunchAgents, the Windows Startup folder, `**/*.desktop`
and git internals (`~/.gitconfig`, `**/.git/**` — a writable
`core.hooksPath` or hook is RCE; git ops go through the PTY). `watch` and
`readTextFile` keep `$HOME` + its top level. `dev-hmr.json` mirrors
`default.json` + `exec.json` (enforced by `tests/window_capabilities.rs`).
`tauri.conf.json` sets `plugins.fs.requireLiteralLeadingDot: false` —
the Unix default makes `*`/`**` never match dot components, so `.env`,
`~/.config`, `~/.axn-term` would all be `forbidden path` errors.

## `~/.axn-term/`

On Linux and macOS the folder is open to its owner only (0700; an older, open
one is closed at the next start or write) and new files are 0600. An existing
`config.yaml` or `plugins.yaml` keeps its mode, and one that is a symbolic
link is written through the link, so it can live in a dotfiles folder.

- `state.json` — persisted windows, workspaces, sessions, selections —
  everything but the sessions' retained output (see `scrollback/`).
  Structural changes (session/workspace add, close, rename, move, reorder,
  tab open/close, plugin data) call `saveNow` eagerly; runtime churn
  (status/progress/tasks, `pluginState`) stays on the ~2 s dirty flush. A
  patch that changes nothing does not save. Saves never overlap and never
  queue up: while one is written, all further requests share one more write
  with the state as it is when that one starts (`requestSave` in
  `useShellSessions.ts`); its promise resolves when that write is on disk.
  Writes go `state.json.tmp` + rename, so a failed save never clobbers good
  state. A failed save is logged (`shell` target); after three in a row a
  banner tells the user, and it goes away with the next save that works.
- `scrollback/<session id>.txt` — one file per session with its retained
  output (plain text, at most 200,000 characters), which a restart shows
  again. Ordinary saves neither send nor rewrite it: the frontend hands a
  session's output to `save_window_state` (`outputs`, session id → text)
  only when that session printed since its last write — every 15 s
  (`OUTPUT_SAVE_INTERVAL_MS`), before a window closes (so also on quit) or
  reloads, and with the first save after a session moved in from another
  window. `load_window_state` puts each file back into its session's
  `output`. Each file is replaced atomically (`.tmp` + fsync + rename) and
  written before `state.json`: if one cannot be written the save fails and
  `state.json` stays as it was. There is no backup copy — plain text cannot
  fail to parse, and the rename leaves the old or the new text. After each
  save, files whose session is in no window any more (closed session,
  removed window) are deleted, as are leftover `.tmp` files; a window only
  ever writes files of its own sessions. Ids that are not plain lower-case
  names are hex-encoded behind a `~` (`output_file_name`). An unreadable
  file is logged and loads as empty output.
  A `state.json` written before the split carries `output` inline: it loads
  as before, and the first save of any window moves every session's inline
  output into its file (a newer file wins) and writes `state.json` without
  it — `state.json.bak` is then the old file, untouched. Flow tests may
  still seed `state.json` with inline output. `GET /state` on the control
  server returns the state with output put back in. The web app keeps output
  inline in its `localStorage` record (`ShellStateStore.splitOutput` unset).
- `state.json.bak` — backup of the last valid `state.json`, rotated on each
  save.
- `state.json.failed` — an unparseable `state.json` is quarantined here
  (`.failed.1`, `.failed.2`, … when the name is taken — an earlier
  quarantined file is never overwritten); the backup is loaded instead and
  the window state carries `restoredFromBackup`/`failedStateFile` markers
  (stripped on save) for a frontend banner. Any other read error (EMFILE,
  permissions) is not corruption: load/save/delete return the error and
  write nothing, so a save never merges into empty or older state. The
  window then shows the error with "Try again" and saves nothing; only the
  user's "Start with a new window" replaces the state. A mirror
  (`attachOnly`) keeps waiting for its remote instead.
- `sessions.json` — legacy single-window state, migrated into `state.json`.
- `kv.json` — key-value store behind `services.storage` (desktop; web uses
  `localStorage` under `axn-kv:`). A missing file is an empty store; an
  unparseable one is quarantined as `kv.json.failed[.<n>]`; any other read
  error fails `kv_get`/`kv_set` without writing.
- `themes/` — user themes: every `*.yaml`/`*.yml`/`*.json` directly in it,
  same format as `libs/shell-ui/themes/*.yaml` (`id`, `name`, `mode`,
  `colors`, optional `ui`/`tagColors`). Desktop reads via
  `list_user_themes` (>256 KB skipped); `SettingsProvider.loadUserThemes`
  polls every 3 s and `setUserThemes` merges — a user file with a
  built-in's `id` replaces it, an unparseable file raises an `Invalid
  theme` flag. No rebuild; web has no folder.
- `plugins.yaml` — per-plugin config via `platform.pluginSettingsStore` →
  `PluginSettingsProvider` (desktop `read_plugins`/`write_plugins`). The
  desktop store polls `read_plugins` (~1.5 s `watch`) and live-reloads
  external edits; the provider skips its own write echo and never writes
  back so user formatting survives. Invalid YAML keeps the last valid
  settings + raises `Invalid plugin settings`; while the file is invalid,
  or could not be read at startup, UI changes stay in memory (same for
  config.yaml). External `.mjs` plugin
  *files* are still startup-only. Web has no `watch`.
- `config.yaml` — app settings via `platform.configStore` →
  `SettingsProvider` (`read_config`/`write_config`; a legacy
  webview-localStorage blob migrates on first launch). Same watch rules as
  plugins.yaml: ~1.5 s poll, own-write echo skipped, write-back suppressed
  so formatting/comments survive; invalid file → `Invalid settings` flag
  + last valid kept. Web keeps `localStorage` (`axn-term:settings`).
  Settings → Config and logs offers Import/Export
  (`platform.configFileStorage`).
- Workspace set (panel toolbar: save, open from file; `workspaceSet.ts`) —
  one JSON file with the window state, `pluginData`/`pluginTabs` included,
  and the settings. Tokens (`remoteAuthorityToken`, plugin fields marked
  `secret`) are left out; opening a set keeps this device's tokens and
  whatever plugin data the file does not name.
- `plugins/` — external plugins (`*.mjs` and sandboxed `<dir>/`); see
  [plugins.md](plugins.md).
- `control.sock` — the session-command socket; see
  [session-internals.md](session-internals.md).

The **axn-term-hmr** dev variant uses `~/.axn-term-hmr` and keeps window
state in memory (`AppState.mem_shell_state`), session output included — no
`state.json` or `scrollback/` is ever written, but a page reload still finds
its state.

Notable settings: `terminalRenderer`, `defaultShell` (sessions' shell
program; per-session `session.shell` from the session menu's "Start
session with…" overrides and persists), `shells` (extra shell paths the
menu offers beyond the backend's discovered list),
`sessionIcons`/`customIcons`,
`sessionCard`, `sessionSummaries`, `shellFontFamily`/`shellFontSize` /
`panelFontFamily`/`panelFontSize` (`resolveShellFont` in `themes.ts`;
panel scales via CSS `zoom` against the 12 px base), `uiFontFamily`,
`language`, `uiZoom`, `fileAccessRoots`, `allowExternalCommands`,
`broadcastDangerPatterns`, `remoteAuthority*`, `remoteAuth*`.

## Remote publishing

Settings → Remote: `remoteAuthorityUrl` (+ optional
`remoteAuthoritySession`/`remoteAuthorityToken`) mirrors this window's PTYs
onto a `/remote` hub via `RemoteAuthority`;
`platform.remoteAuthorityStatus` exposes
idle/connecting/connected/failed. Account sign-in is OIDC **device flow**
(`apps/desktop/src/app/remoteAuth.ts`): `remoteAuthIssuer` +
`remoteAuthClientId` settings, browser-side authorization, refresh token in
the OS keychain via `secure_get`/`secure_set` (keyring crate — Keychain,
Credential Manager, Secret Service); access tokens refresh in memory via
`getAccessToken()`. `platform.remoteAuth` exposes
state/subscribe/signIn/signOut/getAccessToken; the signed-in JWT wins over
the static token fallback and a sign-in flip restarts the authority so its
hello carries the token. The gateway binds mirrored sessions to the JWT
`sub` — viewers must authenticate as the same account
(`RemoteAuthority__AllowAnonymous=true` bypasses for dev). Hello tokens
must come from an allowed client (`azp`): `RemoteAuthority__ClientIds`,
unset = `Authentication:ClientId` + `axn-term-desktop`.

Paired remote hosts — machines this one opens remote sessions on — live in
the `remoteDevices` roster (`RemoteDeviceRef`: hostId, deviceId, url,
name; the legacy single `remoteDevice` still reads via `pairedDevices()`).
Each pairing's refresh token sits in the keychain under
`host-refresh-<hostId>`; `remoteAuth.getAccessToken(hostId)` mints that
host's JWT, `forgetDevice(hostId)` drops one pairing. Sessions route
per-session through `RoutingBackend`/`remoteBackendFor(hostId)`;
`axn-session --remote [host]` spawns on the roster's first or a named host.
The *first* pairing also adopts the publish axis (`remoteServer`/hub/
issuer via discovery) — later pairings only extend the roster.

A paired client picks its mode from what the host publishes — accepting
connections and publishing the model are independent axes. When
`/remote/sessions` answers `axn/`-scoped sessions the client attaches a
`RemoteBackend` and mirrors: same workspaces, same sessions as the host
(the shared-model spawn lands on the authority; a per-client `/ws` spawn
would fork its own PTY — `/ws` never dedups). An empty list means the
host accepts connections but doesn't publish, and the client keeps its
own local model whose `remote`-marked sessions spawn private `/ws`
shells on the host.

Publishing is part of hosting: when the sidecar starts, the desktop
self-pairs over the loopback endpoint (a roster entry flagged `self`,
kept out of the paired-host UI and the `--remote` roster) and points the
publish axis at the sidecar's `/remote` — every paired device mirrors
automatically. A configured publish axis (a connected server) wins and
is never repointed; stopping the sidecar clears only a sidecar-pointing
axis. *Deferred:* in the direct case the paired device should default
to one session in one workspace rather than a full local workspace
tree, and — further out — grow remote workspaces/sessions as a
first-class remote view instead of the current local-model marking.

### The embedded host (`AxnTerm.Host`)

"Share this device" runs `apps/host` side-by-side with the desktop app
(bundled as a sidecar, or `dotnet run` in dev). It serves pairing links
(`/pair-issue`), device tokens (`/pair`, `/token`), the session hub
(`/remote`), and a discovery document (`/.well-known/axn-host`). Pair
links carry the host's P-256 identity key (`k`) plus its TLS SPKI pin
(`p`); the advertised https endpoint is a self-signed cert wrapped around
that same identity key, so the link's TOFU pin covers transport too —
Android clients pin SPKI natively and never touch the OS trust store.
Configuration:

- `AXN_HOST_PORT` (default `7683`) — HTTP listener; used by desktop
  clients and as the loopback/legacy endpoint.
- `AXN_HOST_HTTPS_PORT` (default `AXN_HOST_PORT + 1`) — TLS listener
  serving the self-signed identity cert; advertised first in discovery
  and pair links.
- `AXN_HOST_TLS=0` — disable the TLS listener (HTTP only).
- `AXN_STATE_DIR` — state directory; defaults to
  `~/.local/state/axn-host` (or the platform equivalent).
- `AXN_HOST_INSECURE=1` — relax admin/loopback checks for local testing.
- `Discovery:Name` (`AXN_DISCOVERY__NAME` etc.) — the friendly device
  name shown in pair links and the roster.

The `/remote`, `/pair`, and `/token` surface is rate-limited per client IP
(`RemoteAuthority:RateLimit:PermitsPerMinute`, default 120/min; ≤0
disables).
