import type { LogLevel, ShellPlatform } from '@axn-term/shell-ui';
import { loadInstallId, PAIR_LINK_RE, parseConnectInput } from '@axn-term/session-backend';
import { Capacitor } from '@capacitor/core';
import { pairEmbedded, pairWith } from '../mobile/connect';
import { seedRosterEntry } from '../mobile/roster';
import { discoverDesktops, forgetServer, isNative, loadServer, saveServer, scanPairingCode } from '../mobile/native';
import { clearSession } from '../mobile/session';

const STATE_PREFIX = 'axn-term:state:';
const PLUGINS_KEY = 'axn-term:plugins.yaml';

function downloadText(content: string, defaultName: string): Promise<void> {
  const blob = new Blob([content]);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = defaultName;
  a.click();
  URL.revokeObjectURL(a.href);
  return Promise.resolve();
}

function pickTextFile(accept: string): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      void file.text().then(resolve, () => resolve(null));
    };
    // Browsers may not fire a cancel event; treat close-without-file as cancel.
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/**
 * Browser ShellPlatform: localStorage persistence, download/file-picker for
 * workspace sets, no window lifecycle (the browser tab owns that), no
 * external `.mjs` plugin loading.
 */
export function browserPlatform(
  username: string | null,
  signOut?: () => void,
  authState?: 'signedIn' | 'signedOut',
  signIn?: () => void,
): ShellPlatform {
  const queryLocalFonts = (window as unknown as {
    queryLocalFonts?: () => Promise<{ family: string }[]>;
  }).queryLocalFonts;
  const listFonts = queryLocalFonts
    ? async () => {
        try {
          const fonts = await queryLocalFonts();
          return [...new Set(fonts.map((f) => f.family))].sort();
        } catch {
          return [] as string[]; // permission denied / unsupported
        }
      }
    : undefined;

  return {
    ...(listFonts ? { listFonts } : {}),
    ...(signOut ? { signOut } : {}),
    // The web shell's sign-in lives in KeycloakContext (OIDC or embedded
    // pairing) — the remote view reads its state through this seam.
    ...(authState
      ? {
          remoteAuth: (() => {
            // getSnapshot must be cached — a fresh object per call loops
            // useSyncExternalStore forever (React #185). The platform is
            // rebuilt when authState flips, so a frozen snap stays correct.
            const snap = { state: authState, user: username ?? undefined } as const;
            return {
              get: () => snap,
              subscribe: () => () => {},
              // OIDC sign-in is the KeycloakContext login — embedded hosts
              // have no flow here (re-pairing lives behind Change server).
              signIn: () => Promise.resolve(signIn?.()),
              signOut: () => Promise.resolve(signOut?.()),
              // Embedded pairing lives in axn-mobile:* localStorage —
              // forgetting drops that host's session + server entry; the
              // roster entry leaves via updateSettings in the caller. A
              // forgotten boot server reloads onto the next pairing; the
              // host keeps its roster entry until it expires (30d →
              // history) — device self-revoke is admin-only on the host.
              ...(loadServer()?.id
                ? {
                    forgetDevice: async (hostId: string) => {
                      // The boot server is module-bound (serverConfig +
                      // auth provider) — forgetting it needs a reload onto
                      // the next pairing; other hosts detach in place.
                      const wasBoot = loadServer()?.id === hostId;
                      clearSession(hostId);
                      forgetServer(hostId);
                      try {
                        if (localStorage.getItem('axn-term:selected-remote') === hostId)
                          localStorage.removeItem('axn-term:selected-remote');
                      } catch {
                        // selection stays — next boot falls back
                      }
                      if (wasBoot || !loadServer()) window.location.reload();
                    },
                  }
                : {}),
            };
          })(),
        }
      : {}),
    // The phone pairs from the Remote panel — no boot screen. Success
    // persists the server and reloads onto it: serverConfig/auth are
    // module-bound, so a reload is how the new pairing takes over.
    ...(isNative
      ? {
          mobilePairing: {
            discover: discoverDesktops,
            scanCode: scanPairingCode,
            pair: async (input: string) => {
              const trimmed = input.trim();
              const platform = Capacitor.getPlatform();
              const server = PAIR_LINK_RE.test(trimmed)
                ? await pairEmbedded(trimmed, `axn-term ${platform}`)
                : await (async () => {
                    const target = parseConnectInput(trimmed);
                    if (!target) throw new Error('Enter a server address or an axn-term://pair#… link');
                    const srv = await pairWith(target);
                    // Address pairing (OIDC) — no device redemption, so
                    // the roster seed happens here with the install id.
                    seedRosterEntry({
                      hostId: srv.id,
                      deviceId: loadInstallId(),
                      url: srv.lastGateway ?? srv.endpoints[0]?.gateway ?? srv.url,
                      name: srv.name,
                      endpoints: srv.endpoints.map((e) => e.gateway),
                    });
                    return srv;
                  })();
              saveServer(server);
              try {
                // The fresh pairing is the remote you want — the rail
                // lands on it after the reload.
                localStorage.setItem('axn-term:selected-remote', server.id);
              } catch {
                // storage unavailable — boot still picks lastId
              }
              window.location.reload();
            },
          },
        }
      : {}),
    homeDir: () => Promise.resolve(username ? `/home/${username}` : '/'),
    emitLog: (level: LogLevel, target: string, message: string) => {
      const fn = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'debug';
      console[fn](`[${target}] ${message}`);
    },
    stateStore: {
      load: (windowId) => {
        const raw = localStorage.getItem(STATE_PREFIX + windowId);
        return Promise.resolve(raw ? (JSON.parse(raw) as unknown) : null);
      },
      save: (windowId, state) => {
        // A failed write (QuotaExceededError) must reject: the caller keeps
        // the state dirty and retries instead of treating it as saved.
        try {
          localStorage.setItem(STATE_PREFIX + windowId, JSON.stringify(state));
        } catch (e) {
          return Promise.reject(e);
        }
        return Promise.resolve();
      },
      delete: (windowId) => {
        localStorage.removeItem(STATE_PREFIX + windowId);
        return Promise.resolve();
      },
    },
    pluginSettingsStore: {
      read: async () => {
        const stored = localStorage.getItem(PLUGINS_KEY);
        if (stored !== null) return stored;
        // Optional first-run seed (scenario deployments): fetch a YAML file
        // served from the web root until the user writes their own settings.
        const seedUrl = import.meta.env.VITE_PLUGINS_YAML_SEED as string | undefined;
        if (!seedUrl) return null;
        try {
          const res = await fetch(seedUrl);
          // Dev servers answer unknown paths with the SPA index — never
          // accept an HTML fallback as plugin settings.
          if (!res.ok || res.headers.get('content-type')?.includes('html')) return null;
          const text = await res.text();
          return text.trimStart().startsWith('<') ? null : text;
        } catch {
          return null;
        }
      },
      write: (content) => {
        localStorage.setItem(PLUGINS_KEY, content);
        return Promise.resolve();
      },
    },
    workspaceSetStorage: {
      save: (content, defaultName) => downloadText(content, defaultName),
      load: () => pickTextFile('.json,application/json'),
    },
    configFileStorage: {
      save: (content, defaultName) => downloadText(content, defaultName),
      load: () => pickTextFile('.yaml,.yml,text/yaml'),
    },
    // A browser tab never self-closes when the last session exits.
    autoCloseWhenEmpty: false,
  };
}
