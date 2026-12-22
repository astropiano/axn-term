import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { homeDir } from '@tauri-apps/api/path';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import {
  encodeBootIntent,
  loadExternalPlugins,
  parseBootIntent,
  pairedDevices,
  settingsFromYaml,
  settingsToYaml,
  type ShellPlatform,
  type LogLevel,
  type ThemeFile,
} from '@axn-term/shell-ui';
import type { Unsubscribe } from '@axn-term/session-backend';
import { createRemoteAuth } from './remoteAuth';
import { clearSidecarPublish, ensureSidecarPublish } from './remoteServer';
import { desktopWorkspaceSetStorage } from './workspaceSetStorage';
import { connectServer, pairingLink, serverStatus } from './remoteServer';
import { hostServer, sidecarRun } from './hostServer';

const appWindow = getCurrentWindow();

/** User theme files from `~/.axn-term/themes/` (the `list_user_themes` command). */
export const loadUserThemes = (): Promise<ThemeFile[]> => invoke<ThemeFile[]>('list_user_themes');

/** Turn Tauri's Promise<UnlistenFn> into a sync Unsubscribe. */
function syncSub(sub: Promise<() => void>): Unsubscribe {
  let unlisten: (() => void) | undefined;
  let active = true;
  void sub.then((fn) => {
    if (active) unlisten = fn;
    else fn();
  });
  return () => {
    active = false;
    unlisten?.();
  };
}

/**
 * Desktop ShellPlatform: Tauri window ops, state under ~/.axn-term, native
 * dialogs, external `.mjs` plugin loading from the app data dir.
 */
export const desktopPlatform: ShellPlatform = {
  homeDir: () => homeDir(),
  exePath: () => invoke<string>('current_exe_path'),
  emitLog: (level: LogLevel, target: string, message: string) => {
    emit('log', { level, target, message }).catch(() => {});
  },
  openLogDir: () => {
    void invoke<string>('log_dir')
      .then((dir) => invoke('open_directory', { path: dir }))
      .catch(() => {});
  },
  setTitlebarColor: (color) => {
    void invoke('set_titlebar_color', { color }).catch(() => {});
  },
  stateStore: {
    load: (windowId) => invoke<unknown>('load_window_state', { windowId }),
    // Output lives in ~/.axn-term/scrollback/, one file per session: an
    // ordinary save sends none of it (see docs/state-and-config.md).
    splitOutput: true,
    save: (windowId, state, outputs) =>
      invoke('save_window_state', { windowId, windowState: state, outputs }),
    delete: (windowId) => invoke('delete_window_state', { windowId }),
  },
  pluginSettingsStore: {
    read: () => invoke<string | null>('read_plugins'),
    write: (content) => invoke('write_plugins', { content }),
    watch: (cb) => {
      let alive = true;
      let last: string | null | undefined;
      const tick = async () => {
        try {
          const raw = await invoke<string | null>('read_plugins');
          if (!alive || raw === last) return;
          last = raw;
          cb(raw);
        } catch {
          // transient read failure — retry on the next tick
        }
      };
      const timer = setInterval(() => void tick(), 1500);
      void tick();
      return () => {
        alive = false;
        clearInterval(timer);
      };
    },
  },
  workspaceSetStorage: desktopWorkspaceSetStorage,
  // "New session in folder…" — the native directory picker. Web has no OS
  // dialog and drives the embedded FilePickerModal over backend fs ops.
  pickDirectory: async () => {
    const selected = await open({ directory: true, multiple: false });
    if (!selected) return null;
    return Array.isArray(selected) ? selected[0] : selected;
  },
  configStore: {
    load: () => invoke<string | null>('read_config'),
    save: async (yaml) => {
      try {
        await invoke('write_config', { content: yaml });
      } catch (e) {
        emit('log', { level: 'error', target: 'config', message: `config.yaml write failed: ${e}` }).catch(() => {});
      }
    },
    watch: (cb) => {
      let alive = true;
      let last: string | null | undefined;
      const tick = async () => {
        try {
          const raw = await invoke<string | null>('read_config');
          if (!alive || raw === last) return;
          last = raw;
          cb(raw);
        } catch {
          // transient read failure — retry on the next tick
        }
      };
      const timer = setInterval(() => void tick(), 1500);
      void tick();
      return () => {
        alive = false;
        clearInterval(timer);
      };
    },
  },
  configFileStorage: {
    save: async (content, defaultName) => {
      const path = await save({
        defaultPath: defaultName,
        filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }],
      });
      if (path) await writeTextFile(path, content);
    },
    load: async () => {
      const selected = await open({
        multiple: false,
        filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }],
      });
      if (!selected) return null;
      return readTextFile(Array.isArray(selected) ? selected[0] : selected);
    },
  },
  autoCloseWhenEmpty: true,
  // No browser around the page: ⌘T, Ctrl+Shift+W and the like are the app's.
  windowShortcuts: true,
  listFonts: () => invoke<string[]>('list_fonts'),
  window: {
    id: appWindow.label,
    // Tauri fires close requests on the OS close button; preventDefault first
    // so the app can show its confirmation or flush state.
    onCloseRequested: (cb) =>
      syncSub(
        appWindow.onCloseRequested(async (event) => {
          event.preventDefault();
          await cb();
        }),
      ),
    destroy: () => appWindow.destroy(),
    close: () => void appWindow.close().catch(() => {}),
    focus: () => void appWindow.setFocus().catch(() => {}),
    createWindow: (options) =>
      invoke<string>('create_window', {
        options: options
          ? {
              boot: options.boot ? encodeBootIntent(options.boot) : undefined,
              x: options.x,
              y: options.y,
              width: options.width,
              height: options.height,
            }
          : undefined,
      }),
    bootIntent: parseBootIntent(window.location.hash),
    deleteState: () => invoke('delete_window_state', { windowId: appWindow.label }),
    onOsShutdown: (cb) => syncSub(listen<void>('os-shutdown', () => cb())),
    onCloseWindow: (cb) =>
      syncSub(listen<string>('close-window', (event) => cb(event.payload))),
    onCloseNow: (cb) => syncSub(listen<void>('close-now', () => cb())),
  },
  onRemoteCommand: (cb) =>
    syncSub(
      listen<{ id: string; line: string }>('remote-command', (event) =>
        cb({ sessionId: event.payload.id, line: event.payload.line }),
      ),
    ),
  onControlCommand: (cb) =>
    syncSub(
      listen<{ requestId: number; ptyId: string; line: string }>('control-command', (event) => {
        const { requestId, ptyId, line } = event.payload;
        void cb({ ptyId, line }).then((reply) => {
          if (reply) void invoke('control_reply', { requestId, reply }).catch(() => {});
        });
      }),
    ),
  allowFrameOrigin: (url) => invoke('allow_frame_origin', { url }),
  onAppCommand: (cb) =>
    syncSub(
      listen<{ requestId: number; window: string; line: string }>('control-app-command', (event) => {
        const { requestId, window, line } = event.payload;
        if (window !== appWindow.label) return;
        void cb({ line }).then((reply) => invoke('control_reply', { requestId, reply }).catch(() => {}));
      }),
    ),
  peers: {
    publish: (topic, payload) => void emit(topic, payload).catch(() => {}),
    subscribe: (topic, cb) => syncSub(listen<unknown>(topic, (event) => cb(event.payload))),
  },
  loadExternalPlugins: () =>
    loadExternalPlugins({
      list: () => invoke<string[]>('list_external_plugins'),
      read: (name) => invoke<string>('read_external_plugin', { name }),
      listDirs: () => invoke<string[]>('list_external_plugin_dirs'),
      readFile: (dir, name) =>
        invoke<string>('read_external_plugin_file', { dir, name }),
    }),
};

// Connect-by-address: discovery fills hub/issuer/client from one URL.
desktopPlatform.remoteServer = {
  connect: connectServer,
  pairingLink,
  status: (hubUrl) =>
    serverStatus(hubUrl, async () =>
      (await desktopPlatform.remoteAuth?.getAccessToken?.().catch(() => undefined)) ?? undefined,
    ),
};

// OIDC device-flow sign-in for remote publishing — issuer/client come from
// config.yaml (Settings → Remote). Reads lazily via the configStore seam.
desktopPlatform.remoteAuth = createRemoteAuth(async () => {
  const yaml = await desktopPlatform.configStore?.load().catch(() => null);
  const s = yaml ? (settingsFromYaml(yaml) ?? {}) : {};
  return {
    issuer: s.remoteAuthIssuer,
    clientId: s.remoteAuthClientId,
    device: s.remoteDevice,
    devices: pairedDevices(s),
    authorityUrl: s.remoteAuthorityUrl,
  };
});
// Publishing is part of hosting: a sidecar that starts gets this
// desktop's model published on its own /remote hub (paired devices
// mirror); stopping unpublishes only an axis that points at it.
desktopPlatform.host = {
  ...hostServer,
  start: async (port) => {
    const s = await hostServer.start(port);
    sidecarRun.set(s.state === 'running');
    if (s.state === 'running' && desktopPlatform.configStore) {
      void ensureSidecarPublish(hostServer, desktopPlatform.configStore, (id) =>
        desktopPlatform.remoteAuth?.getAccessToken?.(id) ?? Promise.resolve(true),
      ).catch(() => {});
    }
    return s;
  },
  stop: async () => {
    if (desktopPlatform.configStore) {
      await clearSidecarPublish(hostServer, desktopPlatform.configStore).catch(() => {});
    }
    const s = await hostServer.stop();
    sidecarRun.set(false);
    return s;
  },
};
// Remote-control seam: flow tests trigger signIn() and read the state via
// the app's remote-control server (POST /remote-auth, GET /remote-auth).
(window as unknown as { __axnRemoteAuth?: typeof desktopPlatform.remoteAuth }).__axnRemoteAuth =
  desktopPlatform.remoteAuth;
// Same seam for the flow-test control server: POST /remote-connect evals
// __axnRemoteConnect(link) — the real connectServer path, persisted
// through config.yaml so the SettingsProvider watch applies it exactly as
// a Settings → Remote edit would (authority picks it up live).
(window as unknown as { __axnRemoteConnect?: (link: string) => Promise<void> }).__axnRemoteConnect =
  async (link: string) => {
    try {
      const yaml = await desktopPlatform.configStore?.load().catch(() => null);
      const cur = yaml ? (settingsFromYaml(yaml) ?? {}) : {};
      const patch = await connectServer(link, cur);
      await desktopPlatform.configStore?.save(
        settingsToYaml({ ...cur, ...patch } as Parameters<typeof settingsToYaml>[0]),
      );
    } catch (e) {
      // Eval rejections are invisible otherwise — surface on the log feed.
      emit('log', { level: 'error', target: 'remote', message: `connect failed: ${e}` }).catch(() => {});
      throw e;
    }
  };
// POST /host-start|/host-stop drive the sidecar the same way the
// "Share this device" buttons do — the platform wrapper, so the rc path
// also runs ensureSidecarPublish/sidecarRun like the button would.
(window as unknown as { __axnHost?: typeof desktopPlatform.host }).__axnHost = desktopPlatform.host;
// POST /ui's webview half: a constrained DOM ops surface (no eval — the
// CSP forbids it) for UI-driven flow steps: click real buttons, read real
// rendered state. Result posts back through remote_eval_result.
type AxnUiOp = { op: string; selector?: string; name?: string };
(window as unknown as { __axnUi?: (seq: number, op: AxnUiOp) => void }).__axnUi = (seq, op) => {
  const run = (): unknown => {
    const el = op.selector ? document.querySelector(op.selector) : null;
    switch (op.op) {
      case 'click':
        return el ? ((el as HTMLElement).click(), true) : false;
      case 'exists':
        return el !== null;
      case 'count':
        return op.selector ? document.querySelectorAll(op.selector).length : 0;
      case 'attr':
        return el && op.name ? el.getAttribute(op.name) : null;
      case 'text':
        return el ? el.textContent : document.body.innerText;
      default:
        throw new Error(`unknown ui op ${op.op}`);
    }
  };
  Promise.resolve()
    .then(run)
    .then(
      (v) => invoke('remote_eval_result', { seq, value: JSON.stringify(v === undefined ? null : v) }),
      (e) => invoke('remote_eval_result', { seq, value: JSON.stringify({ __error: String(e) }) }),
    )
    .catch(() => {});
};
desktopPlatform.remoteAuth.subscribe(() => {
  void invoke('remote_auth_report', {
    snapshot: JSON.stringify(desktopPlatform.remoteAuth!.get()),
  }).catch(() => {});
});
