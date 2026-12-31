export interface Task {
  id: string;
  title: string;
  done: boolean;
}

export type SessionStatus = 'idle' | 'running' | 'blocked' | 'completed';

export type AttentionLevel = 'warning' | 'critical';

/**
 * A "needs attention" flag raised by a session-view plugin. Stored in the
 * plugin's pluginState under the reserved key `attention`, so several plugins
 * can flag the same session independently.
 */
export interface SessionAttention {
  /** Short reason shown in the indicator tooltip. */
  message?: string;
  /** critical (default): red pulsing dot; warning: orange. */
  level?: AttentionLevel;
  /**
   * Declared action buttons shown in the attention modal. `id` is routed
   * back: `goto-session:<sessionId>` is handled by the app itself,
   * `<plugin>:<action>` to that plugin's `onAttentionAction`. `data` carries
   * the raiser's serializable payload (e.g. MR url/iid/title).
   */
  actions?: AttentionAction[];
  data?: unknown;
}

/** A button declared on an attention flag (see SessionAttention.actions). */
export interface AttentionAction {
  id: string;
  label: string;
  /** Run without closing the modal — the flag's own removal dismisses its row. */
  keepOpen?: boolean;
}

export type BannerLevel = 'info' | 'warning' | 'error';

/**
 * A button declared on a session banner. Clicks are routed back to the
 * owning plugin's `onBannerAction` with the action's `id` — the data stays
 * JSON-serializable so it can live in pluginState.
 */
export interface SessionBannerAction {
  id: string;
  /** Built-in icon name; when absent `label` is rendered as text. */
  icon?: 'chevron-left' | 'chevron-right' | 'play' | 'trash';
  /** Optional text rendered after the icon. */
  label?: string;
  title?: string;
  /** Rendered but not clickable (e.g. a move action at a workflow's edge). */
  disabled?: boolean;
}

/**
 * A banner message raised by a session-view plugin. Stored in the plugin's
 * pluginState under the reserved key `banner`, so several plugins can show
 * one on the same session. Rendered as a strip on top of the session view.
 */
export interface SessionBanner {
  message: string;
  /**
   * Secondary text rendered after the message in a lighter tone —
   * truncates with an ellipsis, the tooltip shows it in full.
   */
  detail?: string;
  /** info (default): accent; warning: orange; error: red. */
  level?: BannerLevel;
  /** Default true. When false no ✕ is shown — the plugin clears the banner. */
  dismissible?: boolean;
  /** Optional buttons rendered before the message (leading slot). */
  actions?: SessionBannerAction[];
  /** Optional buttons rendered at the right end of the banner. */
  trailingActions?: SessionBannerAction[];
}

export interface RepoInfo {
  name: string;
  group?: string;
  branch: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  /** Files with uncommitted changes (staged or not, untracked excluded). */
  changed?: number;
  untracked: number;
  remoteBranchMissing: boolean;
  root: string;
  remote?: string;
}

/** Per-workspace sandbox overrides — currently just the `docker exec`
 * target when the host runs in container mode. */
export interface WorkspaceSandbox {
  /** Container the workspace's sessions spawn into — overrides the host's
   * configured `sandbox.container` / `AXN_SANDBOX_CONTAINER`. The container
   * is user-managed: axn-term execs into it, it never creates one. */
  container?: string;
}

export interface Workspace {
  id: string;
  name: string;
  collapsed?: boolean;
  /**
   * The workspace's anchor directory — new sessions created via "+" start
   * here instead of the default cwd, and plugins (e.g. worktrees) resolve
   * the workspace's repository from it. Set/cleared from the workspace
   * context menu.
   */
  defaultFolder?: string;
  /**
   * Which view fills new sessions' main slot in this workspace: 'shell'
   * (default) hosts the session PTY, 'agent' hosts an ACP agent chat —
   * overridden per session at creation and by `sessionDefaults.mainView`.
   */
  mainView?: SessionMainView;
  /** For `mainView: 'agent'`: default agent command (space-split at use), e.g. `claude-agent-acp`. */
  acpAgent?: string;
  /** Per-plugin state, keyed by plugin `settingsKey`; follows the workspace. */
  pluginState?: Record<string, unknown>;
  /** Sandbox overrides — set/cleared from the workspace context menu. */
  sandbox?: WorkspaceSandbox;
}

/** Which view fills a session's main slot — a shell PTY or an agent (ACP) chat. */
export type SessionMainView = 'shell' | 'agent';

/** Agent CLIs whose conversations a sub-shell tab can host and resume. */
export type AgentCli = 'devin' | 'claude' | 'agy' | 'codex' | 'opencode';

/**
 * The tab a session shows. An active tab that is not in the list counts as the
 * main shell: on a mirrored session it may have been closed on the other side,
 * or not have arrived yet.
 */
export function shownTab(session: { activeTab?: string; editors?: { id: string }[] }): string {
  const active = session.activeTab;
  return active && session.editors?.some((e) => e.id === active) ? active : 'shell';
}
/**
 * Tab kinds that take terminal input — broadcast fan-out only targets
 * sessions whose *active* view is one of these. Any view that renders a
 * PTY (main shell 'shell' tab id, 'shell'-kind editor tabs) declares
 * itself here; views without a terminal (editor, browser, preview, git,
 * ide, broadcast) are not broadcast targets.
 */
export const TAB_ACCEPTS_INPUT = new Set(['shell']);
/** Whether the session's currently-active tab accepts broadcast input. */
export function activeTabAcceptsInput(session: {
  activeTab?: string;
  editors?: { id: string; kind?: string }[];
}): boolean {
  const active = shownTab(session);
  const kind =
    active === 'shell'
      ? 'shell'
      : session.editors?.find((e) => e.id === active)?.kind;
  return !!kind && TAB_ACCEPTS_INPUT.has(kind);
}

export interface EditorTab {
  id: string;
  path: string;
  dirty?: boolean;
  /**
   * 'browser' is a directory tree, 'shell' a sub-shell PTY, 'preview' a
   * read-only file preview rendered by a preview plugin, 'git' the repo
   * inspect view (`path` is the repo root), 'ide' a tree+editor composite
   * (`path` is the tree's root dir), 'acp' an agent-chat view over
   * the Agent Client Protocol, 'plugin' a view rendered by a session-view
   * plugin (`plugin`/`view` identify it); default is a file editor.
   */
  kind?: 'editor' | 'browser' | 'shell' | 'preview' | 'git' | 'ide' | 'acp' | 'plugin';
  /**
   * For kind 'plugin': id of the session-view plugin that renders this tab
   * via its `renderSessionTab` hook.
   */
  plugin?: string;
  /** For kind 'plugin': the plugin-internal view name (e.g. 'pipeline'). */
  view?: string;
  /** For kind 'shell': the `sh -c` command; absent means an interactive sub-shell. */
  command?: string;
  /**
   * For kind 'shell': agent whose conversation this tab hosts (git-inspect
   * "talk" tabs, workflow `agent:` sub-shells). Once the tab has run,
   * re-spawns resume the conversation instead of re-running the seed
   * `command`.
   */
  agent?: AgentCli;
  /**
   * For kind 'shell': command run in place of `command` on every spawn after
   * the first — the agent resume line (`devin -r <name>` once the session
   * name was captured, `devin -c`/`claude -c`/`agy -c`/
   * `codex resume --last` before that).
   */
  resumeCommand?: string;
  /**
   * For kind 'shell': agent running in this tab right now (from the
   * sub-shell's foreground process) — kept when the app's close stops it,
   * cleared when it exits on its own. A tab whose agent was running when the
   * app went away resumes it on the next spawn (`subShellAgents.ts`).
   */
  agentActive?: 'claude' | 'devin';
  /**
   * For kind 'shell': the exact resume line captured from that agent's exit
   * hint (`claude --resume <id>`, `devin -r <name>`); absent → the agent's
   * "continue latest" fallback.
   */
  agentResume?: string;
  /**
   * For kinds 'shell'/'acp': agent status for this tab — for 'shell' from
   * the agent's hooks (`app/subShellHooks.ts`), for 'acp' from the ACP
   * turn lifecycle. The tab-level counterpart of `session.status`;
   * 'completed' outlives the agent, anything else clears when it exits.
   */
  hookStatus?: SessionStatus;
  /** For kinds 'shell'/'acp': the tab agent's raised flag — rolls up into the session's attention. */
  hookAttention?: SessionAttention | null;
  /**
   * For kinds 'shell'/'acp': the task list of the agent running in this
   * tab — for 'shell' read from the tab's screen (`app/subShellTasks.ts`),
   * for 'acp' the agent's ACP plan — and its done share 0–100.
   */
  tasks?: Task[];
  progress?: number;
  /** For kind 'shell' on a mirror: asked for here, the computer has not
   *  published it yet. */
  pending?: boolean;
  /** For kinds 'shell'/'acp': working directory override; defaults to the session's live cwd. */
  cwd?: string;
  /** For kinds 'shell'/'acp'/'plugin': custom tab label; absent falls back to the command/dir default. */
  label?: string;
  /**
   * For kind 'acp': the agent executable + argv to spawn (e.g.
   * `['npx', '-y', '@agentclientprotocol/claude-agent-acp']`).
   */
  acpCommand?: string[];
  /**
   * For kind 'acp': the agent's ACP session id assigned by `session/new`
   * (or restored by `session/load`) — persisted so a remount can resume
   * the conversation instead of starting fresh.
   */
  acpSessionId?: string;
  /**
   * For kind 'git': compare ref — the inspect view adds a "Changes vs
   * `<base>`" section diffing merge-base(base, HEAD) against HEAD (three-dot
   * semantics), e.g. `origin/develop` for a merge-request review worktree.
   */
  base?: string;
  /**
   * For kind 'git': repo-relative path preselected in the worktree status
   * (a "Show changes" deep link from a file's hover menu) — the view
   * selects it once status loads and clears the field.
   */
  selectFile?: string;
  /**
   * For kind 'git': anchored review comments on the diff — re-anchored by
   * content on each refresh (`app/diffComments.ts`), sent to an agent tab
   * as a review prompt.
   */
  comments?: DiffComment[];
}

/** An anchored review comment on a git-inspect diff. */
export interface DiffComment {
  id: string;
  /** Repo-relative path (new name for renames). */
  path: string;
  /** Repo-relative source path for renames/copies. */
  oldPath?: string;
  /** Which diff side the comment anchors: 'new' = post-image/worktree. */
  side: 'old' | 'new';
  /** Worktree area when captured from a worktree diff (for drawer navigation). */
  area?: 'staged' | 'unstaged' | 'untracked' | 'conflicted';
  /** Commit SHA when captured on a specific historical commit (not compare/worktree). */
  commitHash?: string;
  /** File-space line range at capture time (1-based, end inclusive). */
  range: [number, number];
  anchor: {
    /** Exact text of `range`'s lines at capture time. */
    text: string;
    /** Context lines above/below `range`, for fuzzy re-anchoring. */
    before: string[];
    after: string[];
    /** fnv1a of the side's file content when last verified — refresh skip. */
    diffId?: string;
  };
  body: string;
  /** Anchor health after the latest re-anchor pass. */
  status: 'active' | 'moved' | 'stale';
  /** Triage: 'deferred' = should be done, just not now — stays loud. */
  resolution: 'open' | 'done' | 'deferred';
  /** Epoch ms. */
  createdAt: number;
}

/**
 * Tabs hosted by a plugin's full-area view (plugins declaring `hostsTabs`).
 * `activeTab` is a hosted EditorTab id, or unset/'view' for the plugin's own
 * renderView (the pinned first tab).
 */
export interface PluginTabSet {
  editors: EditorTab[];
  activeTab?: string;
}

/** A related folder as checked on disk; `repo` when it is a git checkout. */
export interface RelatedFolderInfo {
  exists: boolean;
  repo?: RepoInfo;
}

export interface ShellSession {
  id: string;
  workspaceId: string;
  /**
   * Backend PTY backing the pinned "shell" view when it differs from `id` —
   * set when a sub-shell was promoted to the session's main shell (the
   * demoted main shell keeps its own PTY as a `kind: 'shell'` editor tab).
   * All PTY-bound operations (writes, cwd/foreground polling, plugin
   * `writeToSession`/`getCwd`) target this id; session identity — names,
   * pluginState, accumulated output — stays on `id`.
   */
  mainPtyId?: string;
  /**
   * The pinned main view: 'shell' (default/absent) hosts the session PTY,
   * 'agent' hosts an ACP agent chat — the session then has no main PTY
   * and shells exist only as sub-shell tabs. `activeTab: 'shell'` selects
   * the main slot either way.
   */
  mainView?: SessionMainView;
  /** For mainView 'agent': the agent executable + argv (e.g. `['claude-agent-acp']`). */
  acpCommand?: string[];
  /** For mainView 'agent': the ACP session id, for `session/load` on remount. */
  acpSessionId?: string;
  /** For mainView 'agent': the agent's raised flag — rolls into the session's attention. */
  agentAttention?: SessionAttention | null;
  name: string;
  customName?: string;
  autoName?: string;
  topic: string;
  /**
   * Short user/agent-settable annotation for the session — set via
   * `axn-session-summary`, `axn-session set --summary`, or the session
   * context menu's "Edit summary…" (cap: SESSION_SUMMARY_MAX chars),
   * rendered clamped to 3 lines in the panel behind the
   * `sessionSummaries` setting.
   */
  summary: string;
  status?: SessionStatus;
  tasks: Task[];
  progress: number;
  output: string;
  cwd?: string;
  /**
   * The shell program this session's main PTY spawns (absolute path, e.g.
   * `C:\Program Files\PowerShell\7\pwsh.exe`) — set by "Start session
   * with…" or stamped with the resolved shell at first spawn, so a
   * restored session reopens with the same shell it actually ran rather
   * than re-resolving `defaultShell`.
   */
  shell?: string;
  /**
   * Remote session — its PTYs live on the paired embedded host `hostId`
   * (settings.remoteDevices). The session layer resolves this through the
   * routing backend, so every backend call for its PTY ids hits that
   * host's `/ws`; `name` is the paired host's display name for cards and
   * fallbacks when the pairing is gone.
   */
  remote?: { hostId: string; name?: string };
  /**
   * The `docker exec` target the session's PTYs spawned into — stamped from
   * `workspace.sandbox.container` at spawn so sub-shells inherit the parent's
   * sandbox even when the workspace override changes later.
   */
  sandboxContainer?: string;
  /**
   * Id of the plugin whose `agentInput` agent is running in the session —
   * set from the foreground process or the terminal title. Runtime only.
   */
  agentInput?: string;
  process?: string;
  repo?: RepoInfo;
  /**
   * Folders related to this session (another checkout, a sibling MR's
   * worktree) — absolute paths, saved with the session. Read them through
   * `readRelatedFolders`, never directly: it drops the ones that are gone.
   */
  relatedFolders?: string[];
  /** What the last check found for each related folder (re-checked, like `repo`; no eager save). */
  relatedFolderInfo?: Record<string, RelatedFolderInfo>;
  editors?: EditorTab[];
  activeTab?: string;
  pluginState?: Record<string, unknown>;
}

/** The backend PTY id that currently serves as the session's main shell. */
export function ptyIdOf(session: ShellSession): string {
  return session.mainPtyId ?? session.id;
}

/**
 * The container a session's shells run in: the one it was spawned into — it
 * keeps that one when the workspace's changes later — else its workspace's.
 */
export function sandboxContainerOf(
  session: ShellSession,
  workspaces: readonly Workspace[],
): string | undefined {
  return (
    session.sandboxContainer ??
    workspaces.find((w) => w.id === session.workspaceId)?.sandbox?.container
  );
}

/**
 * Display name — `session.name` can be empty (no custom name, no detected
 * process title yet); fall back to the running process, then a label, so
 * panels/tiles/broadcast headers never render a blank row.
 */
export function sessionDisplayName(session: {
  name?: string;
  process?: string;
}): string {
  return session.name?.trim() || '…';
}

export interface WindowState {
  id: string;
  name?: string;
  workspaces: Workspace[];
  sessions: ShellSession[];
  selectedWorkspaceId?: string;
  selectedSessionId?: string;
  /**
   * Set by the backend when state.json was unreadable and the last-good
   * backup (state.json.bak) was loaded instead.
   */
  restoredFromBackup?: boolean;
  /** Name of the preserved failed state file, when one exists. */
  failedStateFile?: string;
  /**
   * A mirror that is still connecting: an empty stand-in to render, nothing
   * in it comes from the remote. The real model follows through `watch`.
   */
  connecting?: boolean;
  /**
   * Detached sub-view tabs hosted by plugin views, keyed by plugin id. Only
   * plugins declaring `hostsTabs` collect entries; sub-shell tabs are never
   * hosted (their PTY stays bound to the owning session).
   */
  pluginTabs?: Record<string, PluginTabSet>;
  /**
   * App-level persisted plugin data keyed by settingsKey — the plugin-view
   * counterpart of per-session `pluginState` (e.g. awesome-list bookmarks).
   */
  pluginData?: Record<string, unknown>;
}
