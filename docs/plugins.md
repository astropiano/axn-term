# Plugins

The session-view plugin system, its built-in plugins, file preview plugins,
and the sandboxed external tier. Plugin-facing agent docs live in
[agents.md](agents.md); the dev-workflow plugin has its own deep doc in
[dev-workflow.md](dev-workflow.md).

## Plugin contract

Session-view plugins implement `SessionViewPlugin`
(`libs/shell-ui/src/app/session-plugins/plugin.ts`): `id`, `title`,
`version`, `dependsOn`, `stateKey`/`settingsKey`, `defaultEnabled`, plus
optional `sessionFields` (see **Session card**), `onOutput`, `onCommand`,
`onSessionOpen`, `onClose`, `repoMenuItems`, `sessionMenuItems` (rows in the
session right-click menu), `workspaceMenuItems(ctx, workspace)` (rows in the
workspace-header menu; `ctx` binds to a representative session — the
selected one when it lives in that workspace, else the first; workspaces
without sessions get no plugin rows).

- `version` (`x.y.z`) is matched by `dependsOn` — each `{ id, version? }`
  must be registered, enabled, and satisfy the optional constraint
  (`1.2.3`, `>=`/`>`/`<=`/`<`, `^` same-major) or the plugin counts as
  disabled (unmet deps are listed in Settings; cycles resolve to disabled).
  Built-ins carry `version: '0.1.0'`.
- `processPattern` (regex on `session.process`, anchored e.g. `/^claude/i`)
  binds a plugin to a foreground process; on exit `onProcessEnd` fires once —
  use it to clear process-bound UI (task lists, progress bars).
- `agentInput: { title? }` (devin declares it) marks a program that edits
  its own input line: while foreground, hidden-command interception switches
  to `'agent'` mode instead of off, and `session.agentInput` carries the
  plugin id — set from the 1 s process poll, or earlier from an OSC title
  matching `title`. Resolution goes through
  `agentInputPluginFor`/`agentInputPluginForTitle` in `agentHookBridge.ts`.

Every `PluginApi` ctx comes from one builder,
`createPluginApi(session, plugin, deps)` (`session-plugins/plugin.ts`):
ShellApp's lifecycle dispatch passes live lookups (`getLiveSession`,
`getSessionCount`) and `onAttention` (OS notification); panel/card call
sites pass snapshots — identical behaviour, so the two cannot drift.

`PluginApi` provides: `writeToSession`, `pluginState`/`updatePluginState`
(merged against latest state; per-session, persisted in `state.json` under
`sessions[].pluginState.<plugin-id>`), `pluginSettings`,
`exec(command, cwd?)` (`sh -c` via `plugin_exec`; write POSIX sh — on
Windows it is run by a resolved POSIX shell: a `sh`-family `defaultShell`
or `SHELL`, `sh`/`bash` on PATH, or a Git-Bash/MSYS2/Cygwin install; `cmd
/C` only when none is found),
`readFile`/`writeFile`/`statPath` (via `backendFileService`, desktop and
web; `statPath` resolves null when absent), `listDir`, `waitForSessionOutput`,
`openBrowser(path)`, `openTab({ path, kind, base? })` (deduplicates by
kind+path), `repoMenuItems(repo)`, `setBanner`, `setAttention`,
`setRestoring`, `appState`/`updateAppState` (app-level counterpart of
pluginState, backed by window state `pluginData.<settingsKey>` — how
`axn-awesome` keeps its list outside the plugin view), `openSubShell`,
`openSession`, `getWorkspace`/`getWorkspaces`, `runCommand`, `activateTab`.

### Lifecycle hooks and command outcomes

`onCommand` can observe/intercept a submitted input line and replace or
swallow it (the devin plugin arms its `/exit` capture there and invalidates
the remembered session on a manual `devin -r <name>`). Handlers may return a
Promise. Outcomes follow `applySessionCommandResult`
(`app/hiddenCommands.ts`): `undefined` → submit unchanged; `false` → swallow
silently; a string → replace and run in the shell; `echo '<msg>'` → user
feedback, not a command (`echoReply`, POSIX single-quoted so the payload
can't expand `$(…)`/backticks when typed into a session; the legacy
`echo "<json>"` form is still parsed). With the terminal's `writeDisplay` channel the
typed line stays on screen and `<msg>` is drawn below like real output (the
`\x15` kill goes to the PTY after the display write so the shell's erase
lands on the empty line underneath); without it the `echo` is typed into the
shell. The remote `axn-term session command` path (`controlReply` in
`app/controlCommands.ts`) parses the same `echo` shape back into the CLI's
reply.

### Plugin-declared commands

`commands?: (string | PluginCommand)[]` joins the built-in `axn-*` names for
Tab completion. A plain string is completion-only (handled via `onCommand`);
a `PluginCommand` `{ name, run, takesArg?, argCompletion?, completeArg? }`
owns the command — a submitted line whose first word matches is dispatched
to `run(ctx, arg, line)` before any `onCommand`. `run` returns a replacement
command, `false` to swallow, or a Promise. `takesArg` appends a space on
completion; `argCompletion: 'workspace' | 'dir' | 'file'` gives built-in
argument completion, `completeArg(ctx, prefix)` a dynamic candidate list.
Examples: `axn-devin-resume`, `axn-worktree`, `axn-claude-resume`,
`axn-codex-resume`, `axn-agy-resume`, `axn-opencode-resume`, `axn-awesome`,
`axn-git`, `axn-workflow …`, `axn-agent`, `axn-scratch`/`axn-draft`.

`ctx.runCommand(line)` dispatches a line through the same pipeline (plugin
commands, `onCommand` hooks), resolving `false` when swallowed, a
replacement string, or `undefined` for pass-through — how plugin code
invokes hidden commands without faking PTY input (`writeToSession` never
reaches interception). Host registers the dispatch in a module-level holder
(`registerSessionCommandDispatch`); sandboxed plugins call
`axn.session(id).runCommand(line)`. `ctx.activateTab(tabId)` is sugar for
dispatching `axn-focus <tabId>` through `runCommand`.

### Panel colours, banners, attention

`sessionColors(ctx)` and `workspaceColors({ workspace, pluginSettings })`
return colours the panel combines (plugin order) into equal left-to-right
bands via `resolveTint` (`session-plugins/tint.ts`). A colour is a hex or a
theme tag slot (`red`…`magenta`, resolved via `themeTagPalette` in
`themes.ts`; `applyTheme` also sets `--tag-<slot>`). The host owns the
shades (`TINT_INTENSITY`): one colour mixed with `--chrome` — workspace
block 20 %, session card 32 %, selected card 50 %, selected card's title row
100 % with contrast-picked text (`tintTextVars`); set through a `--tint`
custom property. Non-hex values drop; a throwing hook contributes nothing.
`Workspace.pluginState[<settingsKey>]` is the workspace counterpart of a
session's `pluginState`.

`setBanner` shows a dismissible strip above the session's tab strip (stored
in pluginState under `banner`; `SessionBanner` with `level`, `dismissible`,
`actions`/`trailingActions` → `onBannerAction`; rendered by `app/Banner.tsx`,
stacked across plugins, also usable for app-level notices).
`setAttention` raises a per-plugin needs-you flag (`SessionAttention {
message?, level }`, `critical` red default / `warning` orange, pulsing disc
under the process icon); it also fires `services.notify` once per flag
content, only for sessions the user isn't looking at. `renderRail` plugins
get `setAppAttention` for app-level flags (`app/attention.ts`, aggregated
into the rail's dot). Selecting a session clears its flags
(`clearSessionAttention`, including sub-shell `tab.hookAttention` — also
cleared by user input via `onUserInput`).

`setRestoring(label)` raises the plugin's blocking `RestoringOverlay` over
the terminal (in-memory `app/restoring.ts`). A plugin that injects commands
on session open declares `pendingRestore(ctx)` — evaluated only on a fresh
spawn, right before `onSessionOpen` (never on reattach); the overlay steals
focus so keystrokes can't race the injected command. It clears on
`setRestoring(null)` — the plugin must call it on every resolve path — or
via the overlay's ×.

### Icons

`logo` — a Lucide name or inline `<svg>` — is the has-an-icon capability:
only declaring plugins get the Settings → Plugins Logo field and
`customIcons` bag overrides (`PluginIcon`/`resolvePluginIcon`); others
render a generic Puzzle. `logo` + `processPattern` doubles as the
session-icon fallback for matching foreground processes
(`resolveProcessIcon`), so for agent plugins whose id is the process name
the Logo field and Session-icons row edit the same icon. The flat bag
`customIcons` (config.yaml, keyed by process name or plugin id; legacy
`sessionIcons`/`pluginIcons` merge underneath — `collectIconBag`) resolves
`bag[process]` → matching plugin's `logo` (or `bag[plugin.id]` override) →
terminal glyph. The bag is shared state: ShellApp publishes it as
`app:icons` (`platform.publishSharedState`; desktop authority →
`RemoteAuthority.setSharedState`, remote viewer → `/vm/setPluginState`), so
viewers resolve the same icons via `IconBagContext` while theme/zoom stay
per-device.

## Session card

Plugins only *provide* fields; the panel assembles each card.
`sessionFields: SessionField[]` = `{ id, label, kind: 'inline' | 'block',
zone, value(ctx), tip?(ctx), search?(ctx) }`; addressed `<pluginId>.<id>`.
Zones (`app/sessionCardLayout.ts`): **title** (one row, inline only),
**always**, **selected**; several inline fields on a row render `·`-joined.
The `sessionCard` config.yaml setting (`{ title, always, selected,
hidden }`) lays it out: a configured zone replaces its default, a field
placed anywhere leaves default zones, unknown ids skip, blocks in title move
to selected, `core.name` is always in the title. **A plugin field shows only
where a layout names it** (`resolveCardLayout`) — `zone` is a hint; unset
zones fall back to `DEFAULT_SESSION_CARD`, so a new plugin's fields must be
added there or they never render. `findSessionField(plugin, id)` looks one
up; legacy `renderRow`/`rowTip`/`render` hooks on `.mjs` plugins adapt to
`<id>.row`/`<id>.panel` fields. `search(ctx)` returns the plain-text terms
the panel filter matches — only placed fields are searched. Built-in ids:
`core.*` (`name`, `status`, `summary`, `process`, `tasks`, `progress`),
`git-status.branch`/`.repo`, `glab-mr.mr`/`.mrs`, `gh-pr.pr`/`.prs`,
`agents.persona`, `worktrees.worktree`, `vibe.attention`/`.panel`,
`<agent>.resume`, `devin.panel`, `dev-workflow.state`, `ram.memory`,
`jira.tickets`, `tagging.tags`; sandboxed plugins push `<id>.row`/`<id>.panel`.

## Views and surfaces

- `renderView` → full-area plugin view behind a rail item; the rail ctx
  gains `viewActive`/`toggleView`. The view gets `{ pluginSettings, close,
  appState, updateAppState, openTab, sessions, selectSession, sessionApi }`;
  `sessionApi(sessionId)` returns a `PluginApi` bound to any session (the
  dev-workflow kanban moves states on cards). Selecting a session closes the
  view; the selected session's terminal stays mounted, hidden.
- `railEntries` → one rail item per entry (view key `pluginId/entryId`;
  `app/railOrder.ts`), e.g. external-views. Unranked entries sort after
  ranked plugins; runtime entries are never saved.
- `keepViewMounted` → opened views stay mounted (hidden, `inert`).
- `hostsTabs` → a tab strip inside the view: `renderView` pinned leftmost,
  hosted browser/editor/preview tabs persisted in `pluginTabs.<plugin-id>`.
  Right-click a session tab → "Move to" a tab-hosting view; right-click a
  hosted tab → move back. Sub-shells are never hosted (PTYs stay
  session-bound).
- `repoDirs(ctx)` → report local repos (`RepoDir { path, name?, remote?,
  worktrees? }`; `ctx.exec` runs `sh -c`). ShellApp publishes providers to
  `app/repoDirectory.ts`; `localCheckouts(exec, roots)` combines them with a
  cached (5 min) root search that reads git metadata files instead of
  running git (`repoProbeScript`), expands linked worktrees, dedups by path.
  `remoteMatchesProject` matches a forge project path exactly.
- `openSubShell(command?, cwd?, label?, agent?)` opens a session sub-shell
  tab and returns the tab/PTY id that `onSubShellExit(ctx, tabId, exitCode)`
  reports (desktop carries the real code, web `null`). `agent` (`AgentCli`)
  marks the tab as hosting an agent conversation so re-spawns resume it.
- `openSession(cwd?, name?, workspaceId?)` opens and selects a session;
  `getWorkspace()`/`getWorkspaces()` expose the workspace list. All three
  are also in the sandboxed API. `opts.shell` (absolute program path)
  picks the session's shell — persisted on the session, restored on
  reload; `opts.mainView`/`acpCommand` open an agent chat instead.
- `pickFromList()` (`app/pickerHost.tsx`, `PickerHost` mounted in ShellApp)
  is the shared searchable picker plugins await from a menu row.
- `searchFilter?: PluginSearchFilter<T>` — a separate UI in the panel
  search area (`renderUI`) with an `enabled` toggle gate and
  `matchesSession`/`matchesWorkspace` predicates applied alongside text
  search and waiting filters (the tagging plugin's `tagFilter` ships it).
- `sessionIdentifiers` — keys a plugin advertises for a session (the forge
  plugins publish ticket keys spotted in MR/PR titles via their
  `ticket-regex` setting — first capture group, else the whole match,
  uppercased; `extractTicketFromTitle`). Other plugins read them through
  `ctx.getOtherIdentifiers` (never their own — no cycles). An identifier
  has an optional `kind` (`ticket`, also when absent, or `branch`) and
  `data`. The core publishes a `branch` identifier per checkout a session
  works in — its own and each existing related folder
  (`app/sessionBranches.ts`: `value` = branch, `data` = `root`, `remote`,
  `folder`) — read with `ctx.getSessionIdentifiers('branch')`; without a
  kind, `getSessionIdentifiers()` returns the ticket identifiers as before.
- `ctx.confirm?({ title, message, confirmLabel?, cancelLabel? })` — ask the
  user a yes/no before going on (`PluginConfirmModal`, one at a time; Enter
  confirms, Esc cancels). Absent where the host has no UI to ask in —
  callers pick a safe default, never assume consent. The text is the
  plugin's own, untranslated.
- `textTargets: { scan?(text, settings), fromUrl?(url, settings) }` +
  `targetActions(target, ctx)` — things a plugin recognizes in text the
  app shows (`app/textTargets.ts`), with a hover card of actions. Readers
  are synchronous per terminal line and merge leftmost-first, overlaps
  dropped; `ctx.api(sessionId?)` is the plugin's `PluginApi` bound to the
  hovered session by default. ShellApp registers the host
  (`registerTargetHost(createTargetHost(…))`) over the enabled plugins.
  Surfaces: the terminal link provider underlines bare targets and a
  claimed URL opens the `TargetCard` instead of opening silently — only
  when some plugin offers an action — and any `CardChip` carrying `target`
  opens the same card as a `TargetHover` popover. Card order is fixed:
  Open link first, then plugin actions, then Copy URL/Copy key. Keys are
  matched in one place, `app/ticketKeys.ts`
  (`scanIssueKeys`/`findIssueKey(s)`, `issueKeyFromUrl`,
  `extractTicketFromTitle`).
- `pathActions({ resolvedPath, isDir }, ctx)` — actions a plugin offers on
  a file/dir path's hover card and context menu (`PathActionMenu`, served
  by the same target host). May be async — a probe like a git status is an
  exec call, rows settle in when it resolves. Keep it cheap or cached: it
  runs each time the card opens. git-inspect's "Show changes" deep-links a
  dirty file into the repo inspect view via `openTab({ kind: 'git',
  selectFile })`; the view preselects the file once status loads and
  clears the one-shot `EditorTab.selectFile` field.

**Plugin tabs.** `editors[].kind === 'plugin'` + `plugin: <id>` (+ `label`),
drawn by the plugin's `renderTab({ tab, isVisible, api })` through
`PluginTabView` (a placeholder while the plugin is disabled), session-bound
like git tabs (never moved into plugin views), deduplicated by plugin +
path; the tab strip shows the plugin's logo. Open one with `ctx.openTab({
kind: 'plugin', path, label? })` — the api fills in the plugin id.

## Settings and enablement

- Enabled per-user in `~/.axn-term/plugins.yaml` via
  `<settingsKey>.enabled: true|false`; kebab-case keys normalize to
  camelCase. Built-ins default on unless they declare `defaultEnabled:
  false` (claude, codex, devin, axn-dev, gh-pr, glab-mr, jira, … are opt-in
  via `<id>.enabled: true`); `~/.axn-term/plugins/*.mjs` files are always
  opt-in.
- `settings?: PluginSettingField[]` — pure data
  (`{ key, label, description?, type: 'boolean'|'number'|'string',
  options?, secret?, default? }`; `secret` masks) rendered generically, so
  `.mjs` plugins declare fields too. Built-ins may use `renderSettings` for
  a custom view. Changes persist via `updatePluginSection` (shallow section
  merge; camelCase → kebab on write).
- Settings → Plugins lists every plugin with its switch; a plugin's own page
  (`app/settings/PluginSettings.tsx`) holds its fields. The search in
  Settings finds a plugin by title, id or the text of its fields.
- `git-status`, `glab-mr`, `gh-pr` declare `show-in-panel` (selected-card
  block) and `show-in-title` (title badge + tooltip); legacy
  `show-in-header` still reads.

## File preview plugins

Preview tabs (`editors[].kind === 'preview'`, `app/PreviewView.tsx`) are
rendered by `FilePreviewPlugin`s (`preview-plugins/`): `id`, `title`,
`settingsKey`, `defaultEnabled`, `matches(path)`, `render(ctx)` where ctx is
`{ path, resolvedPath, cwd, readFile()/readBytes()/readSibling(rel),
pluginSettings, isVisible, openPreview? }` (`openPreview(path)` opens another
preview tab next to this one; absent where the host cannot open tabs). `render` returns a ReactNode; a string is
DOMPurify-sanitized HTML (the form external plugins use).
`resolveFilePreviewPlugin` picks the first enabled match; `text` is
registered last as fallback.

Built-ins: `svg`, `image` (raster, plus a Copy button putting the image on
the clipboard via `services.copyImage`), `video` (webm/mp4/m4v/mov/ogv in a
zoomable player with controls; which codecs play is up to the webview —
WebKit has no Ogg), `markdown`, `asciidoc`, `mermaid`,
`diagram` (one diagram of a document, see below), `text`. marked/asciidoctor/mermaid/dompurify lazy-load via `import()`.
`preview-plugins/html.tsx` post-processes markup: `code.language-mermaid`
blocks render as diagrams (mermaid fences in markdown,
`[source,mermaid]`/`[mermaid]` in asciidoc) and relative `img[src]` rewrite
to blob URLs. Mermaid follows theme light/dark; `securityLevel: 'strict'`.

Reading width: `.axn-prose` caps the text column; plugins marked `prose`
(markdown, asciidoc) and string-returning plugins get a full-width toggle in
the preview header, stored as `previewWidth: readable | full` in config.yaml
(one setting for every preview).

Pictures on their own: hovering a rendered diagram or a local image in a
document shows a small toolbar (`HtmlPreview`): diagrams get "Show code"
(swaps the picture for its mermaid source in place — the source `<pre>`
stays hidden in the `.axn-mermaid` holder) and, like local images, "open in
its own tab" (only when `ctx.openPreview` exists). Mermaid's root-`<svg>`
`<title>` is moved to `aria-label` after rendering (`untitleSvg`), since
WebKit showed it as a native tooltip over the whole diagram. Images open as their file's preview tab;
diagrams as the `diagram` plugin's tab, path `<document>#axn-diagram=<n>`
(`preview-plugins/diagramRef.ts` — n = position among the document's
mermaid blocks, which `diagram.tsx` re-derives by re-rendering the document,
so the tab follows edits; the tab strip labels it `doc.md · diagram n`). The
image, svg, mermaid and diagram views share `ZoomPane`
(`preview-plugins/ZoomPane.tsx`): fitted to the tab until the user zooms,
then ⌘/Ctrl + wheel or pinch zooms around the pointer, drag pans, `+`/`-`/
`0` while focused, and a corner control offers −, 1:1 (the percentage), +
and fit.

External `.mjs` plugins attach a `preview` capability to their default
export: `{ extensions: ['foo'] | match(path), title?, render(ctx) }` —
registers as a `FilePreviewPlugin` sharing the plugin's plugins.yaml
section, still opt-in.

## External plugins

Two tiers, both under `~/.axn-term/plugins/`:

**`.mjs` files** `export default` the plugin object (no JSX — a field
`value` or legacy `render` may return a string). Loaded at startup through
`loadExternalPlugins()` once plugins.yaml is read — the file *watch* only
reloads settings, new `.mjs` files need a restart. They can declare
`hookSpec` (see hook bridging) for the full agent-hook bridge with no
lifecycle code. Example: `plugins/axn-dev-scenarios.mjs`.

**Sandboxed plugins** (`<dir>/plugin.json` + `plugin.mjs` + optional
`index.html`) run in `sandbox="allow-scripts"` iframes — opaque origin, no
app DOM/storage/Tauri. The frames are `srcdoc` documents and inherit the
shipped webview's CSP (`tauri.conf.json` `app.security.csp`), so it must
stay a superset of their own policy (`sandbox.tsx::frameDoc` — inline and
`blob:` scripts); `dangerousDisableAssetCspModification` keeps Tauri from
appending per-script hashes, which would disable `'unsafe-inline'` for
those frames. Remote (`https:`) scripts are not allowed — bundle
everything into `plugin.mjs` / `index.html` (styles, images, fonts and
`fetch` may still use `https:`). The only channel is the postMessage contract in
`libs/plugin-sdk`: `contract.ts` wire format (`{ axn: 'plugin-v1' }`,
`AXN_PLUGIN_API_VERSION`), `api.ts` public types, `hooks.ts` the agent-hook
contract, `shim.js` the client inlined as `window.axn` (injected — plugin
files stay self-contained; sibling `./app.js` references don't resolve).
`sandbox.tsx` builds a `SessionViewPlugin` stub per dir: hooks forward
subscribed events (`sessionOpen`, `output`, `close`, `line`, `command`,
`completeArg`, `processEnd`, `subShellExit`, `bannerAction`,
`surfaceAction`); `axn.*` calls resolve to per-session `PluginApi` ctxs via
`sandboxRuntime.buildApi`; `axn.setSurface('render'|'row', …)` pushes
sanitized-HTML surfaces as `<id>.panel`/`<id>.row` fields
(`[data-axn-action]` clicks → `surfaceAction`). `renderView` mounts the view
iframe (theme CSS vars + live `theme`/`sessions`/`appState` pushes; `peer`
relays between logic and view frames). Sandboxes boot/dispose with the
enabled set (`syncSandboxes`). Capabilities are opt-in via `permissions`
(`exec`, `terminal-input`, `terminal-output`, `fs-read`, `fs-write`,
`sessions` — undeclared calls error and undeclared hooks never deliver;
`pendingRestore`/`repoMenuItems`/`sessionMenuItems`/`renderSettings` stay
in-process-only). Desktop reads dirs via `list_external_plugin_dirs`/
`read_external_plugin_file`; web has none. Example: `plugins/axn-demo-note/`.

## `session.process` — foreground identity

The foreground process-group leader's argv, resolved by `process_identity`
(`src-tauri/src/lib.rs`): `/proc/<pid>/cmdline` on Linux,
`sysctl(KERN_PROCARGS2)` on macOS (`proc_name` fallback), so paths with
spaces stay one token; the cwd poll reads `/proc/<pid>/cwd` /
`proc_pidinfo`. The 1 s per-terminal polls never spawn `ps`/`lsof`. argv0
basename, except interpreter launches unwrap to the script
(`python3.13 /x/bin/vibe` → `vibe`, `node cli.js` → `cli`, `python -m pkg` →
the module). `sessionIcons` keys match this name lowercased, so script-based
tools (uv/pipx CLIs, npm shims) get icons and `processPattern` matches.

## Agent hook bridging

Shared and public: the pure half lives in `libs/plugin-sdk` `hooks.ts`
(`AgentHookSpec`/`AgentHookEffect`, `agentHookScript`,
`agentEventDir`/`agentEventFile`, `readHookLog`, `mergeHookSettings`,
`parseHookEvent`), the host half in `session-plugins/agentHookBridge.ts`. A
plugin declares `hookSpec` — built-in or `.mjs` — and the host drives the
bridge: `maybeWireHookSpec` syncs the agent's config per `installHooks` and
polls while `processPattern` matches; `releaseHookSpec`/`dropHookSpec` clean
up. The spec carries the agent id, event list, config file
(`~/.claude/settings.json`, `~/.codex/hooks.json`,
`~/.gemini/config/hooks.json` — grouped `hooks.<Event>` schema + a
`hook_event_name` stdin payload; agy uses named hook groups with a required
JSON response, so its spec installs `agy-hook.sh` via custom `install`), and
the event→status/attention map; non-JSON configs provide a custom `install`.

The bridge installs `~/.axn-term/agent-hook.sh <agent>`, which appends each
hook's stdin JSON as one line to
`$AXN_TERM_STATE_DIR/<agent>-events/pty-<AXN_TERM_PTY_ID>.jsonl` — payloads
over ~3.5 KB shrink to the discriminator fields so each append is atomic;
past 64 KB the log rotates to `.jsonl.1` under a `mkdir` lock. While the
agent is foreground the host polls (1.5 s, offset + first-line cursor,
follows rotation); the first read applies only the newest event, and a
warning never downgrades a live critical flag. Once any event lands, hooks
own `session.status` and screen scans only contribute task content. Agents
in sub-shell tabs write to their tab PTY's log: `SubShellView`'s poll drives
`createTabHookWatcher` (`app/subShellHooks.ts`) setting `tab.hookStatus` /
`tab.hookAttention` (rolled up as `tab:<label>`). `screenTasks(lines)`
plugins (claude, devin) also get tab task lists via `tabTaskPatch`. Install
merges axn-term-owned entries into the agent's config (foreign entries
preserved, removed on disable). The manifest tier has no `hookSpec` —
`mapEvent` can't cross postMessage; a declarative map is planned.

## Built-in plugins

- **devin** (opt-in, `devin.enabled: true`) — task/progress detection scans the live screen
  (`ctx.getScreenLines()`, ~1/s) for the `│ glyph N.` todo rows — Devin
  ≥3000.11 renders them in the TUI live region, never scrollback; the
  resolved buffer holds them (fallback `parseDevinTasks` scrollback parser
  for older CLIs). Idle detection: a quiet screen for
  `devin.idle-timeout-seconds` (45) raises a warning guessing "waiting for
  input" vs "possibly finished" — only once the user has selected the
  session and the screen changed after (`noteSessionSelected`,
  `watchedOutput`); `screenSeen` fingerprints skip repaint-identical chunks
  and "finished" requires `workSeen` (the `(esc twice to interrupt)` hint)
  since the user's last look. Restore requires the agent to have been
  running when the session went away (`devinActive`): kept when `onClose` or
  a crash stops it; the captured name powers `pendingRestore` →
  `devin session '<name>'` and `axn-devin-resume`. Name capture: an
  authoritative capture arms just before the separate Enter submits `/exit`
  (or `onClose`'s Ctrl-C×2) and consumes only subsequent chunks; exits the
  plugin did not drive are parsed from a bounded 16 KB output *tail* —
  a passive capture adopts a seen name but never erases a stored one. Never
  use a scrollback offset as a capture cursor: scrollback is capped at
  200,000 chars. Devin ≥3000.11 prints the exit hint on two lines
  (`devin -r <name>` then `resumes this session …`); older versions print
  `Resume this session with \`devin -r <name>\`` — `findDevinSessionName`
  matches both.
- **Agent resume records** — every agent exit publishes an `at`-stamped
  "last session" into `pluginData.<key>.last` via `agentResume.ts`: the
  exact resume line (`devin -r <name>`, `claude --resume <id>
  --worktree`), else continue-latest (`devin -c`, `claude -c`,
  `codex resume --last`, `agy -c`; vibe records named exits only). Exactly
  ONE last exists across agents (newest by `at`). `agentResumeMenuItem` →
  `Resume <agent> session '<name>'` in the session menu, only while no
  process runs and only from the agent owning the last;
  `agentResumePanel` is the same offer as a `<agent>.resume` field (per-plugin
  `resume-button` setting). Records carry a `title` captured from
  `autoName`/custom name (`stripAgentTitlePrefix`). A restore's 'gone'
  outcome clears a matching record.
- **claude** (opt-in) — parses Claude Code's `Update Todos` block from the
  live screen into `session.tasks`/`session.progress` (`handlesProgress`);
  resume via `restore-session` (captures the `--resume <id>` exit hint —
  `onClose` sends Ctrl-C pairs so claude prints it, `onProcessEnd` reads
  undriven exits) behind `pendingRestore`, fallback `claude -c`. Hooks
  (`install-hooks`, `claudeHooks.ts`): `UserPromptSubmit`/`PreToolUse`/
  `PostToolUse` → running + flag cleared, `PermissionRequest` → blocked +
  critical flag, `Notification` → warning flag only (dropped once the
  session is selected after it — `warningRaisedAt`), `Stop` → completed,
  `StopFailure` → blocked, `SessionStart` → idle, `SessionEnd` clears,
  `SubagentStop` ignored.
- **codex** (opt-in, `codexHooks.ts`) — `PreToolUse`/`PostToolUse`/
  `SubagentStart`/`SubagentStop`/`UserPromptSubmit` → running,
  `PermissionRequest` → blocked + critical, `Stop` → completed,
  `Interrupt`/`SessionStart` → idle; resume `codex resume --last`,
  `axn-codex-resume`. Codex requires new hooks trusted once via `/hooks`.
- **antigravity** (opt-in, `agy`; `antigravityHooks.ts`) — `SessionStart` →
  idle, `PreInvocation`/`PostToolUse` → running, `Stop` → completed
  (`USER_CANCELED`/`ERROR` → idle); no permission event → no blocked
  signal; `PreToolUse` deliberately not wired (its required `decision`
  response would approve tools). Captures the `agy --conversation <id>`
  exit hint → `axn-agy-resume`, fallback `agy -c`.
- **opencode** (opt-in) — devin/claude-style resume without a hookSpec:
  resolves the ended conversation via `opencode session list --format json
  -n 1` (top `ses_` id adopted only inside the observed run window, else
  `opencode -c`) plus an output-tail scan; records `opencode -s <id>`/`-c`.
- **vibe** (opt-in) — Mistral Vibe has no hooks, so screen/output parsing:
  symbol task lines (`[ ]`/`[~]`/`[x]`/`[!]`, `○`/`●`/`✓`/`✗`) and `Task
  X/Y` markers drive tasks/progress/status; attention patterns in session
  names raise a warning + `vibe.attention`; idle timer like devin's.
  `/exit` arms an 8 s capture reading the `vibe -r <name>` hint →
  `restore-session`, `axn-vibe-resume` (with `cd` prefix when cwd differs).
- **dev-workflow** (opt-in) — meta layer above agents; full spec in
  [dev-workflow.md](dev-workflow.md). Workflows declared in
  `dev-workflow.workflows.<id>` (states/steps/vars/`run-in`/`auto`);
  state of record in `pluginState`, optional `tracking.file` mirror;
  agents move it via `axn-workflow move`, `axn-workflow-state[<token>]:`
  /`-run`/`-check`/`-var` whole-line markers (`<token>` = `$AXN_WORKFLOW_TOKEN`,
  tokenless lines ignored). Kanban rail view, MR-row workflow buttons via
  `mrActions.ts`, ticket-source linkage via `ticketSources.ts`. Starting
  from a ticket routes through the worktrees plugin's
  `prepareTicketWorktree` (`<repo>-<KEY>-<slug>` on `wt/<KEY>-<slug>` —
  the same checkout the hover card's "Start worktree" lands on), stages
  `<var>`/`<var>_summary`/`<var>_url` and enters at the ticket's entry
  state (`pendingReviews` carries an optional start state).
- **agents** (on by default) — **personas**: `agents.personas.<name>`
  bundles (`cli`, `model`, `args`, `prompt`/`prompt-file`,
  `instructions`/`instructions-file`, `description`) mirrored into the
  shared `agentRegistry.ts` (always in the bundle). Launch lines are built
  by per-CLI `registerAgentLauncher`s: claude `--append-system-prompt`,
  codex `-c developer_instructions=`, devin/unregistered fold into the seed
  prompt, agy sends seed via `-i`. Surfaces: `axn-agent <persona>`, "New
  session with agent…" menus, the rail bot view. `pluginState.agents.persona`
  stamps the session's badge.
- **glab-mr** / **gh-pr** (opt-in) — GitLab/GitLab MR + GitHub PR
  tracking via `glab`/`gh`. gh-pr, per session: branch-scoped list + one
  batched GraphQL `reviewThreads.isResolved` when the signature changes or
  cache is >5 min stale, through `runForgeRefresh` (3 at a time, one per
  session). glab-mr fetches in one place, the rail: `syncSessionMrs` reads
  every session's `branch` identifiers (own + related folders), asks GitLab
  for the open and merged MRs of those branches in one GraphQL query per
  batch of 8 projects (`branchMrsCommand`; discussions through the same
  cache as the overview), and writes each session's result — only when it
  changed — into `pluginState` `mrs`/`merged`/`related[<path>]`. It runs
  after every overview poll, when a branch or the session/folder set
  changes, and (throttled to 30 s) when a terminal prints. A merged branch
  is confirmed locally (`git merge-base --is-ancestor`, cached while the
  repo and candidates stand). Results in `pluginState` `*.mrs`/`*.prs`.
  App-wide poll on `*.refresh-interval-seconds` (120): glab GraphQL
  assigned+authored+review lists (discussions in batches of 8 for changed
  counters); gh `is:pr is:open` searches sized under the 500k-node limit.
  `*.hostname` overrides `api --hostname`. Shared `forge.ts` helpers:
  `forgeOfRemote` keeps each plugin to its forge, `forgeCliCommand` gates on
  `command -v` and stops the CLI after `FORGE_CLI_TIMEOUT_SECONDS` (60 s; gh/glab
  have no deadline of their own and wait forever on a dead connection, which
  kept the single-flight overview refresh hung) — TERM, then KILL 2 s later,
  sweeping any children the CLI spawned with it —, `classifyCliError` → `forgeRailMode` (hidden while CLI
  missing, muted when signed out, red triangle only for real errors),
  `shellQuote` for all args. `*.repo-roots` adds clone folders to `repoDirs`
  providers; MR rows carry `mrActions` providers (dev-workflow's review
  button fetches `merge-requests/N/head`/`pull/N/head` into a `wt/mr-<iid>`
  worktree off the main checkout — `mainCheckoutOf`). **Merged branches**
  (shared `mrMerged.ts`): when the branch has no open MR/PR, both ask the
  forge for merged ones (`glab mr list --merged`, `gh pr list --state
  merged`) and keep the newest whose source head is an ancestor of HEAD —
  squash merges make the merge commit useless, and a reused branch name's
  older MR is skipped because its head isn't in the history. The result
  lives in `pluginState.merged` (not `mrs`/`prs`, so watchers and the panel
  never see it) and the title chip shows `<ref> merged` in violet, or
  `<ref> merged+` in orange with the reasons (new commits, dirty/untracked
  files) in the tooltip; the probe signature is stored so a change re-runs
  the probe. REST thread state ignores system notes — a resolved thread
  holding one used to read as "waiting on you". Both also publish ticket
  keys as `sessionIdentifiers` from MR/PR titles (`ticket-regex` setting);
  jira reads them via `ctx.getOtherIdentifiers` before MR titles, branch
  and name.
- **Card enrichers** (`cardEnrichers.tsx`) — cross-plugin context for MR/PR
  rows and workflow cards: `registerCardEnricher` at module scope
  (`enabled`, cheap `match(subject)` → key, batched `enrich(keys)`; 30 ms
  batch, per-enricher `ttlMs` 5 min, failed batches keep stale). Results are
  data — `chips` rendered by `ChipView` (`color`: named theme color or hex),
  `fields` namespaced (`jira.status`); `settingsKey` fingerprints
  invalidate. `useEnrichedKeys`: `null` = answered without the key (hide),
  `undefined` = failed (never hide).
- **jira** (opt-in) — the first enricher. Settings: `base-url`, `email`,
  `project-keys` (only these keys match), token via `token` (plaintext;
  visible to same-user `ps` for the request's duration) or `token-from:
  keychain` (macOS `security find-generic-password`, Linux `secret-tool`) —
  the token never reaches curl's argv (`buildRequestScript` pipes `curl -K -`).
  Lookups `POST /rest/api/3/issue/bulkfetch` via `appRuntime().exec` (works
  on remote backends, dodges CORS). Chips `KEY · Status` colored by
  category (`status-colors` overrides). Session field `jira.tickets` reads
  keys from MR/PR titles → branch → name → cwd basename
  (`sessionTicketKeys`); also a `ticketSources.ts` source for dev-workflow
  backlog queries. The rail view (Inbox / Board, `tracker/`) lists boards
  from `board` (an id or the board page URL — only that board) or, when
  unset, every board of the `project-keys` through
  `GET /rest/agile/1.0/board?projectKeyOrId=…`, one request per key; a key
  Jira rejects is skipped with a log line (all rejected → an error naming
  each key), so one stale key does not empty the Board tab.
  Rows (Inbox, List, board cards) show the issue key and the issue type's
  icon; Inbox and List show the status as the same `StatusChip` the session
  panel uses for a ticket (the category's tone — to do gray, in progress
  yellow, done green — or the `status-colors` entry). The type icons are built in for
  the usual Jira types (Bug, Story, Task, Epic, Sub-task, Improvement, New
  Feature, Incident, Spike) and overridden per type in the icon bag
  (`customIcons` in config.yaml): `ticket.<type>` (lower case, non-letters
  as `-`: `ticket.bug`, `ticket.new-feature`) → a Lucide name or an inline
  `<svg>`; a type with neither falls back to the generic issue glyph. The
  Inbox has an **In flight** tab — issues in progress in Jira (every status
  of the "in progress" category, or just the ones in `in-flight-statuses`,
  e.g. `In Progress, In Review`, when a workflow has states such as
  Integrated in that category) plus those a session works on (branch or name
  names the key); a row whose item has a session shows one terminal icon
  (Inbox, List, board card): one session — it goes straight there; several
  (count beside the icon) — a menu to pick from, labelled by the name the
  user gave the session, else its branch, with the folder or `#n` added when
  two read alike (`sessionChipLabels`). The Inbox leaves out the "Assigned"
  reason line when every to-do has the same reason (all of Jira's do). The
  List is a flat, full-width list in board order (no collapsible status
  groups); dates keep their full ISO form in a column wide enough for it.
  The **Backlog** belongs to the board: a toggle inside the board view, left
  of Board and List, shown as a flat list (`TrackerProvider.hasBacklog`;
  `Board.backlog` — the board's `items` never include it). A Scrum board's
  board is the active sprint and its backlog the unfinished issues outside
  it (`fields.sprint`); a Kanban board's backlog is its first column when it
  is called "Backlog", which is then no lane. The Board's **swimlanes** are
  the ones configured on the Jira board (Board settings → Layout →
  Swimlanes): Jira's agile API does not expose them, so the provider reads
  the `greenhopper` model its own board page uses (`rapidviewconfig/editmodel`
  for the method; for JQL lanes `xboard/work/allData` for Jira's own
  assignment of each issue to a lane, the default lane last). Any failure
  means "none configured". The toolbar dropdown defaults to "as on the board"
  and can group by assignee, type, epic or project instead (`boardBands`,
  persisted as `swimlanes`); cards drag between columns inside and across
  bands (drop ids `<swimlane>::<column>`).
- **gh-issues** / **glab-issues** (opt-in) — GitHub / GitLab issues
  through `gh` / `glab` (`forgeIssues.tsx` factory, one adapter per CLI):
  repo-scoped issue numbers a session works on (branch `123-slug`,
  `issue-123`, `#123` in MR/PR titles, name), a card enricher and a
  `ticketSources.ts` source (`<id>.status` / `<id>.statusCategory`, see
  below), hoverable issue URLs and `proj#123` refs, session card fields,
  and the forge's tracker view. Settings: `hostname` (GHES / self-hosted);
  gh-issues `status-field` (default `Status`) and `projects`; glab-issues
  `boards`, `status-labels` and `status-scope` (default `workflow`).
  **Status** is Jira-level: GitHub takes the issue's Projects v2
  `status-field` value (first project with a value, or one of `projects`
  — `owner/number`, number or title), category from the option's name and
  position (`optionCategory`: done-ish names done, todo-ish new, else the
  first option new, the last done, between in progress); without the
  `read:project` scope the query falls back to the project-less one.
  GitLab takes a `status-labels` label (category by name, else position
  in the list) or a `status-scope` scoped label (`workflow::In review` →
  `In review`, category by name, else in progress). Closed issues and
  issues without one are `closed` (done) / `opened` (new). Ticket searches
  page to the end: GitHub GraphQL search with a cursor (100 per page, the
  API's 1,000-result cap), GitLab REST `page`/`per_page=100` until a short
  page. The GitLab filter is one shell-quoted argument.
- **Tracker views** (gh-issues, glab-issues, jira) —
  each issue plugin owns a rail item (badge = its unread to-dos: GitHub
  notifications, GitLab to-dos, Jira work assigned to you — polled every
  2 min while the view is closed) and a view over one tracker, built from
  the shared `tracker/` library (not a plugin): the generic
  `TrackerProvider` (`tracker/model.ts`: boards, to-dos, item detail,
  move/transition/comment/assign — absent methods hide their UI), the
  store and IndexedDB snapshots, board/list/inbox/drawer components and
  `tracker/plugin.tsx` (`TrackerRail`, `TrackerPluginView` — rail and
  poller eager, the view body a lazy chunk). Providers: **GitHub**
  (`tracker/github.ts`, `gh`: Projects v2 as boards, the `status-field`
  single-select options as columns, notifications as the inbox,
  issues/PRs with close/reopen), **GitLab** (`tracker/gitlab.ts`, `glab
  api`: issue boards of the `boards` projects/groups — Open, one column
  per list label, Closed; a move swaps list labels or changes state;
  to-dos as the inbox) and **Jira** (`tracker/jira.ts`, the jira
  section's login: agile boards with their column→status mapping, a drop
  runs the workflow transition into the target column; "assigned to me,
  not done" as the inbox). Each view's empty state explains its own
  setup. Views: Inbox (reason
  filters, mark done), Board (drag between columns, optimistic with revert),
  and an issue drawer (markdown body, comments, comment composer, state
  changes, assign me, the buttons plugins offer on the ticket (Start worktree from
  the worktrees plugin, one per matching dev-workflow `kind: ticket`
  workflow — absent when that plugin is off), sessions
  working on the item from branch/name refs, a Status picker that moves the
  card). Rail badge = unread to-dos. Boards load every item: providers page
  to the end and report each page (`loadBoard(…, onProgress)`), so a large
  board paints after its first page and fills in; refreshes swap in only
  the complete answer. Done/closed work older than 30 days is left out
  (Jira, GitLab) — it is history, not board state. Lanes and the grouped
  List layout render cards in slices as they scroll (`incremental.ts`).
  Filter field syntax: `assignee:@me|none|name`, `label:"good first issue"`,
  `repo:`, `type:`, `status:`, `is:open|closed|pr|issue|draft`, `-` negates;
  the Mine / Assignee / Label / Repository / Type chips write the same
  terms. Sort (board order, updated, number, title), Hide empty and
  collapsed lanes persist per view. Keys: `/` filter, `r` refresh, `j`/`k`
  next/previous card, Esc closes the drawer. Dragging uses `@dnd-kit/core`
  (pointer events and an overlay card — WebKitGTK's native drag image is
  unusable). Caching: boards, board items and the inbox are snapshotted to
  IndexedDB (`tracker/persist.ts`) and painted at once on the next open
  while the fetch runs; polling pauses while the app is hidden and slows
  to 3 / 10 min for boards over 500 / 2,000 items; resting the pointer on
  a card prefetches its detail. The drawer shows provider facts (branch,
  review decision, checks/pipeline, conflicts, diff size, milestone/fix
  version, linked PRs or parent, priority, due date, weight, estimate) and
  how many older comments live only in the browser.
  Board selection, layout, sort, Hide empty and collapsed lanes persist
  per plugin (its app state). **Deprecated `tracker:` section**: the
  retired `tracker` plugin's keys still load — `github-host` →
  `gh-issues.hostname`, `github-status-field` → `gh-issues.status-field`,
  `gitlab-host` → `glab-issues.hostname`, `gitlab-boards` →
  `glab-issues.boards`, and `tracker.enabled` with `github` / `gitlab` /
  `jira` not false turns on gh-issues / glab-issues / jira (jira only
  with a `base-url`) — each only while the new key is unset
  (`migrateLegacyTracker` in `pluginSettings.ts`). Stories: `plugins/Issue
  trackers` (each plugin's view against canned CLI output,
  `tracker/storyFixtures.ts`); live read-only check: `TRACKER_LIVE=1 pnpm
  exec vitest run tracker.live`.
- **git-status** / **git-inspect** — git-status (titled `git`) reports
  repo/branch fields; git-inspect (`dependsOn git-status`) owns entry points
  only: `repoMenuItems` rows + `axn-git [ref]` → `ctx.openTab({ path, kind:
  'git', base? })`. The `git` tab view itself lives in the app
  (`GitInspectView`), so persisted tabs survive a disabled plugin. Its
  `review-agent` setting (off/Devin/Claude/Gemini/Codex) enables "Explain
  this change" / "Talk about this change" rows (`app/gitReview.ts`): explain
  runs `<agent> -p` via `exec` with a quoted heredoc prompt, stores the
  answer in `services.storage` keyed `commit:<sha>[:<path>]`/`wt:<path>`
  (bounded 200); talk opens an `agent`-marked sub-shell that re-spawns into
  the resume command.
- **tagging** — typed string tags on sessions (`pluginState.tagging.tags`)
  or workspaces; colour = theme tag slot hashed from the string (`tagColor`)
  or the plugin's `colors` map (slot name or hex). Edited in Settings →
  Plugins → Tags (`TagColorSettings` lists every tag in use) or via the
  tag's dot in `TagModal` (`openTagModal`, `TagHost`). `tagging.tags` shows
  only where `sessionCard` places it; a workspace tag paints the whole
  block. Its `searchFilter` ships a `tagFilter` setting: enabled, a tag
  chip row (`TagFilter.tsx`) renders under the search bar — selecting a
  tag shows workspaces whose sessions all carry it, and sessions that
  have the tag or live in a tagged workspace. Design:
  `docs/superpowers/specs/2026-11-17-tagging-plugin-design.md`.
- **awesome-list** (FolderHeart rail icon) — favorites: paths, URLs, shell
  commands in `pluginData['awesome-list'].items`. Click opens dirs as
  browser tabs / files as editor tabs in the view; commands run in the
  view's `selectedSessionId` via `runCommand` + PTY write (`axn-*`
  favorites dispatch). `axn-awesome` hidden command mirrors the list
  (`ls`/`add`/`cmd`/`run`/`rm`, `completeArg` targets). Leading `>` in the
  add input stores a command (`> [label =] command`).
- **worktrees** (opt-in) — plain `git` argv via `ctx.exec`. `git worktree
  add <repo-parent>/worktrees/<repo>-<name> -b wt/<name>` — the one naming
  scheme every app-created worktree follows (MR reviews `mr-<N>`, tickets
  `<KEY>-<slug>`; the axn-dev sibling-worktrees convention, so the CLI
  discovers them via `git worktree list`; `worktrees.worktree-root`
  overrides the parent) then `openSession`. Entry points: session menu
  ("New worktree session"/"with <agent>"), workspace menu, `axn-worktree
  [name]`.
  `pluginState.worktree` drives the `⎇` badge, "Review worktree changes",
  "Remove worktree" (dirty → "Force remove" banner, success → "Delete
  branch"). Isolation nudge: `session.process` matching `worktrees.agents`
  in a main checkout raises a banner seeding the agent's resume command
  (`worktrees.suggest-isolation` gates; `default-agent` picks). On a
  ticket target it offers "Start worktree" (`targetActions`): a
  `pickFromList` over the main checkouts (`ticketRepoCandidates`, the
  hovered session's own on top — skipped when there's only one), then
  `prepareTicketWorktree` — an existing worktree of the key in any layout
  (`findTicketWorktree`, so older `<repo>-<KEY>`/`<repo>-wt-<key>-…`
  checkouts are reused) or a new `<repo>-<KEY>-<slug>` on
  `wt/<KEY>-<slug>` off `origin/HEAD` (`ticketWorktreeScript`); the slug is
  the ticket summary's (`ticketSlug`) unless `worktrees.name-agent` answers
  it in one `<agent> -p` call (`ticketNameAgentCmd`, summary fallback). A
  session already open there is selected instead.
- **scratchpad** (opt-in, needs `scratchpad.patterns` — `;`-separated
  `<repo-regex>: <dir>, <dir>`) — per-repo draft dirs agents use as
  filesystem context. A folder is repo-relative, absolute (`/…`) or
  home-based (`~/…`), and `{repo}` stands for the repo's remote name, so
  `*: .local-drafts, ~/Magnolia/Drafts/{repo}` adds a central per-project
  folder next to the in-repo one. Session menu rows (`Open <dir>/` per dir
  from `pluginState.dirs`, "New or open draft…", "Copy agent hint", "Tell
  agent…"), `axn-scratch ls|dir|new|open|browse|hint|tell`, NotebookPen rail
  view (`hostsTabs`) laid out like the Docker view: drafts of every open
  session's repo grouped by repo name (sorted, collapsible, newest first,
  each with its age), a text filter plus a repo `Dropdown`, a right-click
  menu (preview / editor / reveal / copy path) and a cleanup button
  (`ScratchpadCleanupModal` → `trashScript`: `trash` CLI, else Finder via
  `osascript` so Put Back works, else `gio trash`/a plain move). The scan
  is cached at module level (`draftsStore`), refreshed only while the view
  is open, and the last result rides the view's `appState.snapshot` so a
  cold open shows the previous list with its age. `sessionIdentifiers`
  (jira ticket keys) feed the `scratchpad.currentDrafts` card field:
  drafts whose name contains the session's ticket key and that changed
  within `scratchpad.recentDraftHours` (default 24), at most 5. New drafts
  mkdir the primary dir and seed a `*`
  `.gitignore` (`scratchpad.gitignore-drafts`).
- **docker** — rail-only: whale icon, container counts, one `BarStrip`
  triple bar (CPU/MEM/disk; `pressureColor` fills, label drawn twice so
  glyphs flip under the fill). CPU/MEM prefer real **VM** pressure —
  `docker exec` a read-only /proc snapshot in the first running container
  (proc isn't cgroup-namespaced: VM kernel numbers on colima/Desktop/
  podman-machine, host on native Linux); `docker stats` sums are the
  tooltip fallback; disk prefers `docker exec <cid> df -k /`. Two probes:
  fast `DOCKER_STATS_CMD` every `docker.refresh-interval-seconds` (15, min
  5), slow `DOCKER_DISK_CMD` every `DISK_POLL_EVERY` (4) polls. Hides when
  docker/exec unavailable. ≥80/≥90 % disk or memory → warning/critical app
  attention. The view's compose-project headers carry start / restart /
  stop for the whole stack (`runStackOp`: `docker compose -p <project>
  <op>`, by project label — no compose file needed, acts on the stack's
  existing containers; a failure shows under the header).
- **axn-dev** — read-only `axn-dev list` mirror, opt-in via
  `axn-dev.enabled: true` (`defaultEnabled: false`; `parseAxnDevList`; polls
  via `appRuntime().exec` on `axn-dev.refresh-interval-seconds`, 30/min 10).
  Rail `running/found`; view lists sections with endpoint links and a
  persisted running-only filter. Also a `repoDirs` provider via
  `axn-dev git repos --json`.
- **architecture** (opt-in, `architecture.enabled: true`; House logo;
  `architecture.tsx` + pure `architectureModel.ts`) — a read-only dashboard
  of a session's repository, opened as a **session tab** from the session
  context menu ("Architecture" → `ctx.openTab({ kind: 'plugin', path: <repo
  root> })`, one tab per repo; no rail item). The dashboard keeps two halves
  apart in model and UI: **curated** —
  `.axn-dev/architecture/architecture.yaml` (`system`, `components[]` with
  `id`/`name`/`kind`/`description`/`paths`/`depends-on`; `parseCurated`
  drops invalid entries and reports duplicate ids and unknown dependencies,
  missing paths are struck through) and the `axn-dev c4model` working
  directories under `.axn-dev/c4model/<slug>/` (levels count as written once
  they hold more than init's stub comment) — re-read whenever the tab comes
  to the front; and **inferred** — `axn-dev c4model scan` JSON, run only on
  "Scan repository"/"Rescan" and cached per repo root + commit in a
  module-level map shared by every session on that checkout. Actions:
  "Prepare with agent" (components) and "Decompose with agent" (C4) open a
  sub-shell tab running the `architecture.agent` CLI (default claude; empty
  hides them) seeded with a prompt; "Scaffold" runs `axn-dev c4model init`,
  "Render" `axn-dev c4model render` on a workdir. Component paths open as
  editor/browser tabs, C4 levels and the rendered `c4-decomposition.md` as
  preview tabs (Mermaid renders there). The bundled `axn-term-architecture`
  skill (`axn-term install --skill axn-term-architecture`) documents the
  schema and authoring workflow. Plan:
  `docs/superpowers/plans/2026-11-26-architecture-dashboard-plugin.md`.
- **progress** — scans the live screen for indicators (`45%`, `[###---]`,
  `3/10`): bottom-most wins, must persist ~500 ms, withdrawn when gone.
  Allowlist via `progress.include-processes` (default
  `DEFAULT_INCLUDED_PROCESSES` — curl/rsync/pv/dd, package managers, git,
  ffmpeg); `progress.exclude-processes` substring-excludes;
  `BUILTIN_EXCLUDED_PROCESSES` covers monitors/editors/pagers.
- **ram** — machine memory/swap meters; can raise an app-level flag on
  pressure (`setAppAttention`). The rail item opens the **RAM view**
  (`ramView.tsx`, data in `ramData.tsx` / `ramModel.ts`): every session with
  its process tree down to the sub-processes and what each one uses
  (`backend.getSessionProcesses` → Rust `get_session_processes`: one `ps`
  with pid/ppid/rss/command; absent on other backends — then a session shows
  its total only), and the running docker-compose stacks with their
  containers (the docker plugin's overview store, refreshed from the view;
  memory from `docker stats`). A stack belongs to exactly ONE session — the
  one whose folder tree contains the folder it was started from
  (`com.docker.compose.project.working_dir`); a session's own folder beats a
  related folder, then the deepest match, then the first session
  (`attributeStacks`). Stacks no session contains are listed on their own.
  List / Map switch in the header: the map is a sunburst (sessions →
  processes and stacks → sub-processes and containers) with curved labels,
  every arc drawn (slivers get a hoverable minimum), click or tap pins an
  info popover (Zoom in / Go to session for sessions), responsive with a
  folding legend. Stories (`RamView.stories.tsx`) use invented projects only.

The rail slot under the hamburger is a permanent `active/total` session
counter; raised flags render pulsing-dot + level icon inside the same
fixed-height slot (click opens the attention modal) so rail views never
shift. Rail icons drag-reorder via `startRailDrag`/`railDropIndexAt`
(pointer-driven — WebKit won't HTML5-drag a `<button>`; press, move 4 px,
release; Esc cancels, post-drag click swallowed), persisted in
`pluginData['axn-rail'].order`.
