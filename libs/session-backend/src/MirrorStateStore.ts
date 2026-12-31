import type { RamphastosSession } from 'ramphastos-client';

/**
 * Structurally compatible with shell-ui's ShellStateStore — declared here
 * (not imported) because session-backend must not depend on shell-ui.
 */
export interface MirrorStateStore {
  /** See ShellStateStore.attachOnly — set for remote (attach-only) mirrors. */
  attachOnly?: boolean;
  /** See ShellStateStore.mirrorHostId — set when a remoteRef stamps sessions. */
  mirrorHostId?: string;
  load(windowId: string): Promise<unknown>;
  save(windowId: string, state: unknown): Promise<void>;
  delete?(windowId: string): Promise<void>;
  watch?(windowId: string, cb: () => void): () => void;
}

interface ReplicaPty {
  id: string;
  name?: string;
  command?: string;
  cwd?: string;
  status?: string;
  exitCode?: number | null;
  workspaceId?: string;
  sessionId?: string;
  kind?: string;
  /** App-level session status published by the authority (idle/running/…). */
  appStatus?: string;
  process?: string;
}

interface ReplicaWorkspace { id: string; name?: string }

interface LocalLayout {
  selectedWorkspaceId?: string;
  selectedSessionId?: string;
  workspaces?: { id: string; name?: string; collapsed?: boolean }[];
}

const REMOTE_WS = 'remote';

/**
 * WindowState view over a client-authoritative mirror: the session list is
 * synthesized from the replica's `ptys` collection (the authority's model),
 * while selection/workspace cosmetics are kept device-local in localStorage
 * — the remote model belongs to the authority, so this store never writes
 * sessions upstream (mutations go through backend commands).
 *
 * `watch` pushes live updates: every replica patch (bump on onChange)
 * re-derives state, so the phone sees terminals appear/close/exit as the
 * desktop changes them.
 */
export function createMirrorStateStore(
  connect: () => Promise<RamphastosSession>,
  opts?: { attachOnly?: boolean; remoteRef?: { hostId: string; name?: string } },
): MirrorStateStore {
  const layoutKey = (id: string | undefined) => `axn-mirror:${id ?? 'session'}`;
  // Last meta we pushed per pty — avoids re-invoking on our own echo.
  const pushed = new Map<string, string>();
  // Plugin state as the last load handed it out — a save that brings it back
  // unchanged is no edit, and pushing it could undo a newer one.
  let received = new Map<string, string>();

  const readLayout = (key: string): LocalLayout | null => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as LocalLayout) : null;
    } catch {
      return null;
    }
  };

  return {
    attachOnly: opts?.attachOnly,
    mirrorHostId: opts?.remoteRef?.hostId,
    async load(windowId) {
      // Never block the shell on the attach: during a context switch (or
      // boot with a persisted remote) the app must render immediately —
      // rail included — while the mirror is still connecting. The empty
      // window state below lets the UI come up; watch() pushes the real
      // model the moment the replica lands.
      const session = await Promise.race([
        connect(),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 750)),
      ]).catch(() => undefined);
      if (!session) {
        return { id: windowId, workspaces: [], sessions: [], pluginData: {}, connecting: true };
      }
      const before = received;
      received = replicaPluginStates(session);
      for (const [key, data] of received) {
        if (before.get(key) !== data) pushed.delete(`ps:${key}`);
      }
      return mirrorWindowState(session, windowId, readLayout(layoutKey(session.sessionId)), opts?.remoteRef);
    },

    async save(_windowId, state) {
      // Only the device-local layout is persisted — workspaces/selection.
      // Session rows in `state` are the mirror's, not ours to keep.
      const base = received;
      try {
        const s = await connect();
        const ws = state as { workspaces?: unknown[]; selectedWorkspaceId?: string; selectedSessionId?: string };
        const layout: LocalLayout = {
          selectedWorkspaceId: ws.selectedWorkspaceId,
          // Nothing is selected while the desktop publishes no session —
          // the last choice still counts once it does.
          selectedSessionId:
            ws.selectedSessionId || readLayout(layoutKey(s.sessionId))?.selectedSessionId,
          workspaces: (ws.workspaces ?? []).map((w) => {
            const x = w as { id?: string; name?: string; collapsed?: boolean };
            return { id: x.id ?? '', name: x.name, collapsed: x.collapsed };
          }),
        };
        localStorage.setItem(layoutKey(s.sessionId), JSON.stringify(layout));

        // Publish workspace names upstream — shared across devices. A
        // workspace that only groups device-local sessions stays local —
        // pushing it would plant an empty group in every peer's panel.
        const remotePtyIds = new Set(
          (((s.vm().ptys as ReplicaPty[] | undefined) ?? []).map((p) => p.id)),
        );
        const remoteWsNow = new Map((((s.vm().workspaces as ReplicaWorkspace[] | undefined) ?? []).map((w) => [w.id, w.name])));
        const remoteWsIds = new Set(
          ((state as { sessions?: { workspaceId?: string; mainPtyId?: string; id: string }[] }).sessions ?? [])
            .filter((sess) => remotePtyIds.has(sess.mainPtyId ?? sess.id))
            .map((sess) => sess.workspaceId),
        );
        for (const w of layout.workspaces ?? []) {
          // 'remote' is the synthetic bucket — never a real workspace.
          if (!w.id || w.id === REMOTE_WS || remoteWsNow.get(w.id) === (w.name ?? null)) continue;
          if (!remoteWsNow.has(w.id) && !remoteWsIds.has(w.id)) continue;
          const key = `ws:${w.id}`;
          const meta = w.name ?? '';
          if (pushed.get(key) === meta) continue;
          pushed.set(key, meta);
          void s.invoke('/vm/upsertWorkspace', [w.id, w.name ?? null])
            .catch(() => pushed.delete(key));
        }

        // Publish session-model edits upstream — the authority (desktop or
        // session host) owns name/workspaceId so every device renders the
        // same list. Never push synthetic fallbacks: the 'remote' bucket is
        // a display grouping for ungrouped ptys, and a name equal to the
        // pty id is the fallback label — writing either back would
        // overwrite real metadata from other devices (and ping-pong).
        const sessions = (state as { sessions?: { id: string; name?: string; workspaceId?: string; mainPtyId?: string }[] }).sessions ?? [];
        for (const sess of sessions) {
          const ptyId = sess.mainPtyId ?? sess.id;
          // Device-local sessions (e.g. an Android on-device shell living
          // beside the routed mirror) have no upstream pty — pushing meta
          // for them answers noSuchPty and their sess: plugin state would
          // pollute the shared plane.
          if (!remotePtyIds.has(ptyId)) continue;
          const wsId = sess.workspaceId && sess.workspaceId !== REMOTE_WS ? sess.workspaceId : null;
          const name = sess.name && sess.name !== ptyId && sess.name !== sess.id ? sess.name : null;
          const meta = JSON.stringify([sess.id, wsId, name]);
          if (pushed.get(ptyId) === meta) continue;
          pushed.set(ptyId, meta);
          void s.invoke('/vm/setPtyMeta', [ptyId, sess.id, wsId, name, null])
            .catch(() => pushed.delete(ptyId));
        }

        // Publish plugin state upstream — the generic shared plane: anything
        // a plugin stores via updateAppState (`pluginData`) or
        // updatePluginState (`pluginState`) mirrors to every device. Keys:
        // `app:<plugin>` and `sess:<sessionId>:<plugin>`.
        const pushPluginState = (key: string, value: unknown) => {
          const data = JSON.stringify(value ?? null);
          const pk = `ps:${key}`;
          if (base.get(key) === data) return;
          if (pushed.get(pk) === data) return;
          pushed.set(pk, data);
          void s.invoke('/vm/setPluginState', [key, data])
            .catch(() => pushed.delete(pk));
        };
        const pluginData = (state as { pluginData?: Record<string, unknown> }).pluginData ?? {};
        for (const [pid, value] of Object.entries(pluginData)) pushPluginState(`app:${pid}`, value);
        for (const sess of sessions) {
          if (!remotePtyIds.has(sess.mainPtyId ?? sess.id)) continue;
          const ps = (sess as { pluginState?: Record<string, unknown> }).pluginState ?? {};
          for (const [pid, value] of Object.entries(ps)) pushPluginState(`sess:${sess.id}:${pid}`, value);
        }
      } catch {
        // offline/disconnected — layout loss is acceptable
      }
    },

    async delete() {
      try {
        const s = await connect();
        localStorage.removeItem(layoutKey(s.sessionId));
      } catch {
        // ignore
      }
    },

    watch(_windowId, cb) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let unsub: (() => void) | undefined;
      let stopped = false;
      let attempt = 0;
      // Replica patches arrive per-op; coalesce bursts into one reload.
      const bump = () => {
        clearTimeout(timer);
        timer = setTimeout(cb, 120);
      };
      // Follow the backend across reconnects: a closed session is dropped
      // and the next one connect() hands out gets the subscription.
      const later = (rebind: boolean) => {
        if (stopped || retry) return;
        retry = setTimeout(() => {
          retry = undefined;
          bind(rebind);
        }, Math.min(30_000, 1_000 * 2 ** attempt++));
      };
      const bind = (rebind: boolean) => {
        if (stopped) return;
        connect().then(
          (session) => {
            if (stopped) return;
            attempt = 0;
            const unChange = session.onChange(bump);
            const unState =
              session.onStateChange?.((state) => {
                if (state !== 'closed') return;
                unsub?.();
                unsub = undefined;
                later(true);
              }) ?? (() => {});
            unsub = () => {
              unChange();
              unState();
            };
            if (session.state === 'closed') {
              unsub();
              unsub = undefined;
              later(true);
            } else {
              // Reload once on every bind: a raced-out load() (mirror still
              // connecting) got an empty model — the replica may already be
              // caught up when we subscribe, so no patch would ever bump us.
              bump();
            }
          },
          () => later(rebind),
        );
      };
      bind(false);
      return () => {
        stopped = true;
        clearTimeout(timer);
        clearTimeout(retry);
        unsub?.();
      };
    },
  };
}

/** The replica's shared plugin state, each value as a save would write it. */
function replicaPluginStates(session: RamphastosSession): Map<string, string> {
  const states = new Map<string, string>();
  for (const ps of (session.vm().pluginStates as { key?: string; data?: string }[] | undefined) ?? []) {
    if (!ps?.key || typeof ps.data !== 'string') continue;
    try {
      states.set(ps.key, JSON.stringify(JSON.parse(ps.data)));
    } catch {
      // opaque — mirrorWindowState hands it out as null
      states.set(ps.key, 'null');
    }
  }
  return states;
}

function mirrorWindowState(
  session: RamphastosSession,
  windowId: string,
  layout: LocalLayout | null,
  remoteRef?: { hostId: string; name?: string },
): Record<string, unknown> {
  const vm = session.vm();
  const ptys = ((vm.ptys as ReplicaPty[] | undefined) ?? []).filter((p) => p?.id);
  const mains = ptys.filter((p) => p.kind !== 'subshell');
  const subs = ptys.filter((p) => p.kind === 'subshell');

  // Workspace grouping comes from the published workspaceId; entries
  // without one (remote-spawned, detached) land in a "Remote" bucket.
  const wsIds = new Map<string, string>();
  for (const p of mains) {
    const ws = p.workspaceId ?? REMOTE_WS;
    if (!wsIds.has(ws)) wsIds.set(ws, ws);
  }
  if (wsIds.size === 0) wsIds.set(REMOTE_WS, REMOTE_WS);
  const localWs = new Map((layout?.workspaces ?? []).map((w) => [w.id, w]));
  // Server-published workspace names win — a rename on any device lands here.
  const remoteWs = new Map(
    (((vm.workspaces as ReplicaWorkspace[] | undefined) ?? []).map((w) => [w.id, w.name])),
  );
  const workspaces = [...wsIds.keys()].map((id) => ({
    id,
    name: remoteWs.get(id) ?? localWs.get(id)?.name ?? (id === REMOTE_WS ? 'Remote' : id),
    collapsed: localWs.get(id)?.collapsed,
  }));

  // Shared plugin-state plane: `app:<plugin>` → window pluginData,
  // `sess:<sessionId>:<plugin>` → per-session pluginState.
  const pluginData: Record<string, unknown> = {};
  const sessionPluginStates = new Map<string, Record<string, unknown>>();
  // `app:attention` carries the authority's attention digest — folded into
  // each mirrored session's `agentAttention` so the existing indicators
  // (row dot, rail badge, attention modal) show remote flags unchanged.
  const remoteAttention = new Map<string, { message: string; level: 'critical' | 'warning' }>();
  for (const ps of ((vm.pluginStates as { key?: string; data?: string }[] | undefined) ?? [])) {
    if (!ps?.key || typeof ps.data !== 'string') continue;
    let value: unknown = null;
    try { value = JSON.parse(ps.data); } catch { /* opaque */ }
    if (ps.key === 'app:attention') {
      const items =
        (value as { items?: { sessionId?: string; source?: string; message?: string; level?: string }[] } | null)
          ?.items ?? [];
      for (const item of items) {
        if (!item?.sessionId) continue;
        const level: 'critical' | 'warning' =
          item.level === 'warning' ? 'warning' : 'critical';
        const line = item.message ? `${item.source ?? 'remote'}: ${item.message}` : (item.source ?? 'remote');
        const prev = remoteAttention.get(item.sessionId);
        remoteAttention.set(item.sessionId, {
          message: prev ? `${prev.message}\n${line}` : line,
          level: prev?.level === 'critical' || level === 'critical' ? 'critical' : 'warning',
        });
      }
      continue;
    }
    if (ps.key.startsWith('app:')) {
      pluginData[ps.key.slice(4)] = value;
    } else if (ps.key.startsWith('sess:')) {
      const rest = ps.key.slice(5);
      const sep = rest.indexOf(':');
      if (sep < 0) continue;
      const sid = rest.slice(0, sep);
      const pid = rest.slice(sep + 1);
      const bag = sessionPluginStates.get(sid) ?? {};
      bag[pid] = value;
      sessionPluginStates.set(sid, bag);
    }
  }

  const sessions = mains.map((p) => {
    const sessionId = p.sessionId ?? p.id;
    return {
      id: sessionId,
      // The desktop's session id is the PTY id unless a promoted sub-shell
      // took over — mainPtyId keeps PTY-bound ops aimed at the right id.
      mainPtyId: p.id === sessionId ? undefined : p.id,
      workspaceId: p.workspaceId ?? REMOTE_WS,
      name: p.name ?? p.id,
      topic: '',
      summary: '',
      tasks: [],
      progress: 0,
      output: '',
      cwd: p.cwd,
      // App status wins (the authority publishes the session's real
      // idle/running/blocked/completed); the PTY lifecycle is only a
      // fallback so an exited PTY still shows completed.
      status:
        p.status === 'exited' || p.appStatus === 'completed'
          ? ('completed' as const)
          : p.appStatus === 'running' || p.appStatus === 'blocked'
            ? (p.appStatus as 'running' | 'blocked')
            : ('idle' as const),
      process: p.process,
      pluginState: sessionPluginStates.get(sessionId) ?? {},
      agentAttention: remoteAttention.get(sessionId),
      // Stamped only when the mirror rides a RoutingBackend alongside a
      // local backend — the resolver sends this session's PTY traffic to
      // the mirror's RemoteBackend; unstamped (browser mirror) stays
      // primary-backend traffic.
      remote: remoteRef,
      editors: subs
        .filter((t) => (t.sessionId ?? t.workspaceId) === sessionId)
        .map((t) => ({
          id: t.id,
          path: t.id,
          kind: 'shell' as const,
          command: t.command,
          cwd: t.cwd,
          label: t.name,
        })),
    };
  });

  return {
    id: windowId,
    workspaces,
    sessions,
    selectedWorkspaceId: layout?.selectedWorkspaceId,
    selectedSessionId: layout?.selectedSessionId,
    pluginData,
    // Surface the authority's identity for the UI (window title / banner).
    remoteDevice: vm.device,
    remoteHostname: vm.hostname,
  };
}
