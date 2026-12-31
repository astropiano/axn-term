# Session internals

Sessions, PTYs, sub-shell tabs, the hidden `axn-*` command pipeline, the
control socket, and how sessions move between windows. Agent-facing usage
of these commands is in [agents.md](agents.md).

## Hidden `axn-*` commands

Intercepted when typed at a bare shell prompt — printing one in output does
nothing. Built-ins are the `BUILTIN_COMMANDS` registry in
`app/builtinCommands.ts` (one entry = name + `run` + optional
`takesArg`/`completeArg` — the same table drives dispatch and Tab
completion); shared parsing/session/workspace resolution and path-completion
helpers live in `app/shellCommandSupport.ts`.

- `axn-session <subcommand>` — `create [path] [-w|--workspace <name>]
  [-n|--name <name>] [--background] [--summary <text>] [--remote [host]]`
  (bare
  `axn-session [flags] [path]` is an implicit create; no arg/`.` uses the
  session's live cwd; other paths validated via `stat_path`; `-w` creates
  the workspace when absent; `--background` doesn't steal focus or dismiss
  a covering plugin view; `--remote` spawns on a paired host — the roster's
  first, or the one matched by hostId/name when given — via
  `settings.remoteDevices`). `set [--summary <text>] [--name|--title <name>]`
  mutates the current session (empty quoted value clears). `select
  <name|id>` focuses a session; `list` echoes every session in panel order,
  `*` on the current one, workspace in parens — how agents discover peers.
- `axn-session-mv <workspace>` — move to another workspace (created when
  absent). The session menu's "Move to workspace…" opens
  `MoveToWorkspaceModal`: every workspace of every open window grouped by
  window (`windowPeers.ts` numbering), searchable, with a create row.
  Windows exchange workspace lists over `platform.peers`
  (`useWorkspaceDirectory`; absent on web). Cross-window picks hand the
  session over via the adopt flow below.
- `axn-session-window` — move into a new window (session menu: "Move to new
  window", hidden for a window's only session). Session rows also tear off
  Chrome-tab style (`app/sessionTearOff.ts`): dragged out and dropped
  nowhere → new window; dropped on another window's panel → moves there
  (before the row it lands on, else appended to the selected workspace).
- `axn-session-up`/`down`, `axn-workspace-up`/`down` — reorder.
- `axn-sh [command|dir]` — sub-shell tab: no arg or a directory arg opens an
  interactive shell (defaulting to live cwd); anything else runs `sh -c`.
  Also "New sub-shell" on the session menu.
- `axn-edit <path>` / `axn-browse <path>` / `axn-preview <path>` — editor,
  directory-browser, preview tab (first enabled preview plugin claiming the
  path renders it; named after the file).
- `axn-rename [name]` — in a session shell renames the session (empty
  restores the process-reported name); in a sub-shell renames only that tab.
- `axn-session-summary [text]` — session `summary` field, clamped to 3
  lines under the panel title (`sessionSummaries` setting) and on workflow
  cards; quotes stripped, capped at 400 chars (`SESSION_SUMMARY_MAX`),
  empty clears. Same field as `axn-session set --summary` and the menu's
  "Edit summary…" (`app/EditSessionSummaryModal.tsx`).
- `axn-install [args]` — runs `axn-term install <args>` (resolves the
  running binary via `current_exe_path`, so dev builds work without PATH).
- `axn-focus [tab]` — bring a session view forward: bare/`shell` = main
  terminal, else first tab matching 1-based index, kind (`git`, `editor`,
  `shell`, `preview`, `browser`), id prefix, or label/path basename. Also
  selects the session and dismisses a covering plugin view.
- `axn-relate add|remove [path]` — the session's `relatedFolders`
  (`app/relatedFolders.ts`): `add` stat's the path against the PTY's live
  cwd and takes only a directory; `remove` also matches a gone folder as
  typed; bare `axn-relate` lists them. Completion offers the subcommands,
  then directories (`add`) or the stored folders (`remove`). It is also a
  real executable: every PTY's `PATH` ends with `$AXN_TERM_STATE_DIR/bin`,
  where the host writes one `sh` shim per `COMMAND_SHIMS` entry
  (`pty.rs`) that forwards to `axn-term session command`. A line the
  interceptor lost track of (an arrow key, an accepted zsh autosuggestion,
  history recall) still runs instead of failing with `command not found`.
  Only commands answering with a message qualify — the control socket does
  not run a replacement command line.
  The same list is edited from the UI: the session menu's "Add related
  folder…" (folder dialog, or `FilePickerModal` on the web), the file
  browser's "Add as related folder" on a folder or its background, and the
  related-folders section's add row and per-folder remove — all through
  `relateFolderPatch`/`removeRelatedFolder`. `useRelatedFolderChecks`
  re-stats the folders and reads their repos on change and every 30 s
  (`relatedFolderInfo`, runtime state).
- `axn-broadcast [-t|--to <session>] <line>` — write a line + Enter to every
  session in the per-window broadcast set (`app/broadcastSet.ts`;
  `axn-broadcast-add`/`-rm`/`clear`, `axn-broadcasts` lists it; menu toggle +
  radio badge). Fan-out is a plain `backend.write` per target. The deck's
  interactive composer gates dangerous buffers through a confirm
  (`app/broadcastDanger.ts` — built-in rules + `broadcastDangerPatterns`
  user regexes, case-insensitive per line); the command path writes
  directly.
- `axn-tell <session> <message>` — agent↔agent messaging: delivers
  `[axn-tell from "<sender>"] <message>` typed into the target (sender name
  comes from the session, can't be spoofed). C0/C1 controls and DEL are
  stripped; only a non-shell foreground gets it. A shell or unknown
  foreground is refused — its line editor would act on control keys and
  zsh runs `;`/`$(…)` even in a `#` comment (issue #100).

Tab on an `axn-*` line completes command names, workspace names for
`axn-session-mv`, and paths for `axn-edit`/`axn-browse`/`axn-session`/
`axn-preview` (dirs only except edit/preview).

## The dispatch pipeline

Session-level dispatch — built-ins, plugin-owned commands, `onCommand`
hooks, Tab completion, and out-of-band entry points
(`PluginApi.runCommand`, remote-control lines, `axn-term session …`) — is
`useSessionCommands` (`app/useSessionCommands.ts`), fed by ShellApp.

Input interception lives in `createHiddenCommandInput`
(`app/hiddenCommands.ts`) — a per-view line-buffer tracker shared by
`ShellTerminal` and `SubShellView`. It gates on `mode()`: `'full'` at a
bare shell prompt; `'agent'` while an `agentInput`-declaring plugin matches
the foreground (only `/exit` is observed, for the plugin's `onCommand`);
`'off'` under any other foreground. It dispatches `axn-edit`/`axn-browse`/
`axn-preview` and Tab-completion locally and forwards the rest to
`onSessionCommand`. Views may register `onLocalCommand` — `SubShellView`
uses it so `axn-rename` renames the tab not the session. ShellApp handlers
take an optional `ptyId` so paths/cwd resolve against the PTY the command
was typed into.

A line runs only when the tracker knows it: text inside bracketed-paste
markers is never run by its own line breaks (a pasted command waits for the
Enter after it, several pasted lines go to the shell), and keys whose effect
differs by shell (arrows, history, Tab, Ctrl-W, Ctrl-R, …) make the line
unknown until the next Enter, so it reaches the shell unchanged.

## Sub-shell tabs

`editors[].kind === 'shell'` in state.json — sibling PTYs spawned via
`create_subshell`, keyed by tab id with `parent_id` linking to the owning
session (closing a session kills its sub-shells). They emit `shell-output`
but exit via `subshell-exited` (carries the code); `SubShellView` holds
output on exit — Enter re-runs, Esc closes. Tabs persist across restarts
and re-spawn lazily on first activation (command tabs re-run). Optional
`label` override (menu Rename…/`axn-rename`; empty clears). They intercept
the same `axn-*` commands gated on a 1 s `getForegroundProcess` poll of
their own PTY.

Agent conversations: tabs marked `agent` carry `resumeCommand` — after the
first run every spawn runs it instead of the seed (`devin -r <name>` once
the exit hint was captured from the tab's own output — plugin `onOutput`
only sees the main PTY — else `devin -c`/`claude -c`). `/exit` in a
sub-shell never reaches session dispatch; `app/subShellAgents.ts` captures
the tab's own exit hint. Plain tabs running an agent follow the
running-at-close rule: the 1 s poll records `agentActive`, the hint lands
in `agentResume`, and `subShellSpawnCommand` resumes only when the agent
was still running when the app went away. On app close `runSubShellClosers`
sends running agents the same Ctrl-C pairs as plugin `onClose` so the hint
lands before the save.

Promotion: "Make main shell" (`app/subshellPromote.ts`) swaps a sub-shell
into the session's `mainPtyId` — every `ptyIdOf` operation (bind/write/
poll, `writeToSession`, `getCwd`, `axn-*` cwd resolution) follows it while
names/pluginState stay on `id`; the demoted main PTY becomes a `shell` tab,
re-parented via `set_subshell_parent`. "Turn into workspace" detaches every
sub-shell and adopts each as a standalone session in a new workspace.
"Close session" runs every enabled plugin's `onClose` first (devin's
interrupt + resume-hint capture), with an inline confirm when
`session.process` reports a live foreground.

## PTY lifetime

PTY lifetime is session-owned, not view-owned. Only the selected session
renders a `ShellTerminal`; `acquirePty` (`ptyLifetime.ts`) holds a permanent
session-level owner per main PTY (sub-shell PTYs via `syncRetainedPtys`), so
a view unmount can never reach the last owner — closes are explicit
(`closeSessionGracefully`, `closeTab`, `killWindowSessions`). The session
layer also owns: a per-session `backend.onOutput` subscription in ShellApp
(drives output retention + plugin `onOutput` regardless of mounts); eager
main-PTY spawn (background agents keep running viewless); a headless xterm
buffer per session (`trackSessionBuffer` in `terminalRegistry.ts`) keeping
`getScreenLines`/`serializeTerminal` live for unmounted sessions — also the
freshest repaint on remount.

What the main PTY runs — shell, folder, sandbox container
(`sandboxContainerOf`: the one the session was spawned into, else its
workspace's) — is decided in one place, ShellApp's `spawnSession`; the
mounted view calls it too and adds only its size.

`create_session`/`create_subshell` reattach to a live PTY under the
requested id instead of respawning (`spawned=false`, so `onSessionOpen`
does not fire); `terminalRegistry.keepPtyAlive` flags PTYs whose views
unmount during swaps.

A window's sessions are **restored a few at a time** (`app/restoreQueue.ts`,
wired in ShellApp's spawn effect): all together their login shells (and
agent restore commands) saturate every core and the session on screen gets
its prompt last. `restoreConcurrency` in config.yaml (default half the
cores, 2 to 6; `0` = all at once) is how many sessions start at once, the
selected one first; the next is released when a started session has
*settled* — output quiet for 500 ms and no plugin restore overlay raised
on it, 10 s at most — because an agent's heavy start-up begins only after
the prompt. A view that mounts (the user selects a session still waiting)
spawns its own PTY on the spot, outside the queue. Separately the headless
session buffers are written through `app/outputScheduler.ts` (at most two
parse at once, the selected session first, a queue past 4 MB pauses its
PTY — vote-counted with the view's own flow control, `ptyPause.ts`).
Measure with `flows/axn-term-perf.xml` ("perf - restore storm" / "select a
waiting session"; `flows/PERF.md`) — on macOS the perf lib samples with
`ps`.

## Moving sessions between windows

Picking another window's workspace, or dropping a session row there, hands
the session over (`requestAdopt` → `axn:adopt-session`): the source keeps
its PTYs alive (`keepPtyAlive` for the main shell and every sub-shell), the
target `adoptSession`s the full record (tabs, pluginState, scrollback) and
acks; only then the source drops it. Output broadcasts to every window, so
the target's terminals just reattach. No ack in 3 s → undone + error banner.

Every hand-over carries terminal history: PTYs only stream new output, so
the source serializes each xterm (`serializeTerminal`,
`@xterm/addon-serialize` — colors, modes, alt screen) into the adopt
request's `replay`, and the target's views write it (`takePendingReplay`)
before live output. Unsaved editor text goes along too (`drafts`, from
`editorDrafts`); a window that holds other unsaved text of the same file
refuses the session. The receiving window takes focus
(`platform.window.focus`). A secondary window emptied this way while others
remain deletes its saved state instead of restoring empty next launch —
unless it holds `pluginData`/`pluginTabs`; `main` and the last window always
keep theirs.

New windows go through `create_window` with `options` (`boot` = the
`#axn-boot=…` fragment from `encodeBootIntent`, validated by
`boot_fragment`; `x`/`y`/`width`/`height`). `platform.window.bootIntent`
hands it to the new window, which boots *empty* (`startEmpty`: one
workspace named after the source's, no default shell), suspends
empty-window auto-close and repeats `axn:window-ready` until it adopted the
session (20 s, then closes). The source waits for that announcement
(`openTearOffWindow`) before sending the adopt request. Cross-window drops:
the dragging window announces `axn:session-drag`/`-end`; other windows
accept HTML5 drops while one is active and claim via `axn:session-drop`
(→ adopt with `beforeSessionId`). Drag-left-window detection uses
`createDragExitTracker` (Wayland reports no coordinates outside); a
`dropEffect: 'none'` dragend waits `TEAR_OFF_CLAIM_GRACE_MS` for a claim
before opening a window. Esc-cancelling a drag outside is indistinguishable
from dropping there, so it tears off too.

## Workspaces

Workspaces carry an optional `defaultFolder` (persisted): the workspace
menu's "Set default folder…" opens `SetDefaultFolderModal` (free path
input, empty = home, never validated on save) and "Set default folder to
session dir" snapshots a session's live cwd. The workspace "+" button then
spawns sessions there, checking the path via `statPath` when a live session
can answer — an unresolvable path raises `InvalidDefaultFolderModal`
instead of a dead terminal. Workspace-scoped plugin actions (worktrees,
persona launches) resolve their repository from it.

## Session views, tabs, and auxiliary views

The session tab strip keeps `shell` pinned leftmost; sub-view tabs
**Unsaved editor text** survives the view being unmounted (session or view
switch): `EditorView` parks it in the in-memory `editorDrafts` store, keyed by
paired host and resolved path, and restores it — still marked unsaved — on the
next mount; an IDE tab opens its unsaved files again.
Save drops the draft; the close dialog's Discard calls `EditorHandle.discard()`.
The `editorAutoSave` setting (`off` | `afterDelay` | `onFocusChange`) saves
automatically, and also when a dirty editor is hidden or closed.

**Files that change under an editor**: buffers and drafts remember the disk
text they started from (`base`). `saveFile` reads the file once before it
writes; if it holds something else by now, the user chooses (`SaveConflictHost`:
overwrite, load from disk, cancel), and an automatic save writes nothing and
leaves the text unsaved. A clean buffer re-reads the file when its tab, the
editor or the window gets the focus — there is no polling. The git view's diff
editor works the same way: it re-reads with each status refresh, writes its
edits when another file is picked or the view is left, and keeps what it could
not write as a draft of its own (`diff: true`), shown again when the view opens.

(editor/browser/shell/preview/git) are drag-reorderable. The session and
sub-shell context menus offer "Copy path" — the shell's live cwd via
`backend.getCwd` (works while a program runs; recorded cwd is the fallback;
absent where the backend can't read one).
Tabs that show a path — editor, browser (folder), preview, git (repo root),
IDE (tree root) — also offer "Copy path" (the tab's absolute path,
`tabFsPath` in `app/tabPaths.ts`) and the OS file manager row ("Reveal in
Finder" / Explorer / file manager), which is hidden when the host has no
`revealPath` or the session is remote (a local file manager cannot show a
remote path).

**Git inspect tabs** (`kind: 'git'`, `app/GitInspectView.tsx`) — a
GitKraken-style workbench for the repo root in `path`: file lists with
stage/unstage, commit box + amend, read-only Monaco diffs, lane-graph
history (`GitGraph.tsx` + `assignLanes`; `historyRefs` limits to HEAD +
compare base — a review worktree shares its clone's refs). Interactive
commit hover cards (portals — clickable, not `data-tip`), right-click
everywhere (file/commit/diff-editor menus via the shared `ContextMenu`;
Monaco's own menu is disabled — `contextmenu: false`). All git I/O goes
through the backend `git_exec` command — `git` with explicit argv, no shell
— wrapped by `git(cwd, args)` in `app/gitClient.ts` with the porcelain/log
parsers. Refreshes on visibility change, on a 600 ms-quiet `shell-output`
debounce, and a manual button. Session-bound: excluded from "Move to"
plugin-view hosting.

**The `axn-browse` view** — editable path bar (click + directory
autocomplete), back/forward/up (in-memory per-tab history, 20 entries),
"show hidden files", expandable tree (`app/browserTree.ts`; chevron or
→/← expands in place, listings load on demand), arrow-key/Backspace
navigation, per-entry `PathActionMenu` (on a folder it also has New file /
New folder — the name input appears under that folder, which opens to show
it — and Add as related folder), empty-space menu (New file/folder in the
current directory, Copy path, Reveal, Refresh).

## CLI subcommands and the control socket

`main.rs` routes argv before Tauri starts (`src-tauri/src/cli.rs`): bare
`axn-term` launches the app — one instance per `$AXN_TERM_STATE_DIR` (a
launch finding a live control socket asks the running app to focus and
exits; a stale socket is replaced — so `pnpm tauri dev` from an axn-term
terminal needs its own `AXN_TERM_STATE_DIR`); unknown subcommand → usage,
exit 2.

- `axn-term session summary|rename|focus|command …` — run an `axn-*`
  command for the terminal it's invoked from. Desktop: over
  `$AXN_TERM_STATE_DIR/control.sock` (0600) — every PTY gets
  `AXN_TERM_PTY_ID` + `AXN_TERM_PTY_SECRET` + `AXN_TERM_CLI`; the socket
  verifies the secret and emits `control-command`; the owning window
  (`sessionForPty`) runs it through `handleSessionCommand` and answers via
  `controlReply` (5 s timeout; `echo` shape → reply text). Web: the session
  host plays the app's part — `ControlListener` (own Kestrel app on
  `$AXN_STATE_DIR/control.sock`, 0600, never the gateway listener) checks
  `X-Axn-Pty`/`X-Axn-Pty-Secret` (PTYs get `AXN_TERM_PTY_SECRET`,
  `AXN_TERM_CONTROL_SOCKET`, `AXN_TERM_CLI` = a host-written `sh`+`curl`
  script; the id is `AXN_SESSION_ID`), and `ControlBroker` delivers to
  exactly one browser channel (the PTY's /ws or the latest Ramphastos
  session's `control` stream) → `SessionBackend.onControlCommand` → same
  dispatch (`tests/control-e2e.mjs` covers both).
- `axn-term command [--window <label>] <axn-…>` — an *app-level* line from
  any local process: the secret-free `app` socket message, delivered as
  `control-app-command` (`window::app_command_window`); only commands
  declaring `appRun` run (e.g. `axn-views open|select|close|current`), plus
  built-in `axn-session create` (`dispatchAppCommand`,
  `appSessionCreate`). `axn-session create --command <line>` /
  `--command-b64 <base64>` types a line once the shell has printed; on the
  app-level path it needs `allowExternalCommands` (default off).
- `axn-term install`/`uninstall` — copy bundled agent skills
  (`include_str!` from `src-tauri/skills/<name>/`) into agent skill dirs
  (`--skills`, `--skill`, `--project`, `--repo`, `--devin`, `--agent`,
  `--all-agents`).

## Lifecycle: close, shutdown, teardown

OS teardown (logout/restart/shutdown → SIGTERM/SIGHUP) is flagged via
`signal-hook` and emitted as `os-shutdown`; the frontend runs the normal
collect-and-close path without the confirm modal, under a 15 s watchdog
that exits anyway. App-level quit (Cmd+Q/menu/`app.exit`) arrives as
`RunEvent::ExitRequested` — *not* per-window `CloseRequested` — so the run
handler `prevent_exit`s, emits the same `os-shutdown`, arms the watchdog;
each window flushes state and `destroy()`s, and the resulting
last-window-closed `ExitRequested` proceeds.

Window-close semantics (`CloseConfirmModal`): one window → save as before.
With other windows open (`otherWindowWorkspaces` from peers announcements) a
choice: "Close this window" kills every session PTY (`backend.close` per
session), deletes the window's state entry, destroys it — sessions end for
good; "Close all & save" broadcasts `close-now` over `peers` so every
window runs collect+save+destroy (remote-control `POST /close` uses the
same event; 10 s countdown + Enter default to it). `closeNow` kills PTYs
after the save; exit handlers ignore exits while `closingRef` is set.

**Agent chats** (`kind: 'acp'` tabs and agent-first sessions) are owned by
their tab, not by the view: `AcpChat` (`app/acp/acpChat.ts`) holds the agent
process and the conversation, starts on first show and works on while another
session is on screen, keeping a bounded part of the conversation.
`closeAcpChats` ends the agent and the terminals it opened: ShellApp calls it
with the tabs that still exist whenever the sessions change (tab or session
closed, session moved — the other window resumes with `session/load`), and for
all of them when the window closes or reloads.

No child outlives the process: `RunEvent::Exit`, the watchdogs and remote
`/close` all call `shutdown_children` (`lib.rs`) — `std::process::exit`
skips destructors and `destroy()` never releases PTY leases. It stops the
"Share this device" host sidecar, kills every ACP agent process
(`acp::kill_all`), `stop_vite`s the axn-term-hmr dev server and runs
`pty::kill_all_sessions` (SIGHUP, SIGKILL after `CLOSE_GRACE`). A new exit
path must call it too. On a hard crash or SIGKILL the kernel closing PTY
master fds SIGHUPs each session's foreground group, and on Linux the host
sidecar is spawned with `PR_SET_PDEATHSIG` so it is killed with the app
(macOS/Windows have no equivalent here — a crashed app can leave the
sidecar running there).
