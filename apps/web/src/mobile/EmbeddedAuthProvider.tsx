import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { refreshEmbeddedToken, tokenClaim } from '@axn-term/session-backend';
import { pairedDevices, type AppSettings } from '@axn-term/shell-ui';
import { KeycloakContext, type KeycloakContextValue } from '../app/KeycloakContext';
import { serverConfig } from '../app/serverConfig';
import { clearSession, loadSession, saveSession, storedDeviceId, EMBEDDED_CLIENT_ID } from './session';
import { ensurePinRegistered, pinnedFetch } from './native';

/**
 * Embedded-host auth — the pairing IS the sign-in. The session is a
 * refresh token from `/pair`; access tokens rotate through the host's
 * `/token` endpoint. There is no interactive login: when the session is
 * gone (revoked, reuse-detected, or never stored) the user re-pairs via
 * "Change server".
 */
export function EmbeddedAuthProvider({
  serverId,
  children,
}: {
  serverId: string;
  children: ReactNode;
}) {
  const origin = serverConfig().origin ?? '';
  // The TLS pin seeded by pairing — the host's cert SPKI. https origins go
  // through the pinned transport, so the pin must be registered first.
  const spki = useMemo(() => {
    try {
      const s = JSON.parse(localStorage.getItem('axn-term:settings') ?? '{}') as Pick<AppSettings, 'remoteDevice' | 'remoteDevices'>;
      return pairedDevices(s).find((d) => d.hostId === serverId)?.spki;
    } catch {
      return undefined;
    }
  }, [serverId]);
  const [tokens, setTokens] = useState(() => loadSession(serverId, EMBEDDED_CLIENT_ID));
  const tokensRef = useRef(tokens);
  const [authError, setAuthError] = useState<string | null>(
    tokens ? null : 'This device is not paired — scan a pairing link from the host.',
  );
  const refreshing = useRef<Promise<string | undefined> | null>(null);

  const store = useCallback(
    (next: typeof tokens, error: string | null = null) => {
      tokensRef.current = next;
      setTokens(next);
      if (next?.refreshToken) saveSession(serverId, EMBEDDED_CLIENT_ID, next, storedDeviceId());
      else clearSession();
      setAuthError(error);
    },
    [serverId],
  );

  const updateToken = useCallback(
    async (minValidity = 30): Promise<string | undefined> => {
      const t = tokensRef.current;
      const refreshToken = t?.refreshToken;
      if (!t || !refreshToken) return undefined;
      if (t.accessExpiresAt - Date.now() > minValidity * 1000) return t.accessToken;
      refreshing.current ??= (spki ? ensurePinRegistered(origin, spki) : Promise.resolve())
        .then(() => refreshEmbeddedToken(origin, refreshToken, { fetchImpl: pinnedFetch }))
        .then((next) => {
          if (tokensRef.current !== t) return undefined; // signed out meanwhile
          store(next);
          return next.accessToken;
        })
        .catch((e: unknown) => {
          if ((e as { sessionEnded?: boolean }).sessionEnded && tokensRef.current === t) {
            store(null, 'The host revoked this device — pair again.');
          }
          // Unreachable right now: keep the session; callers retry later.
          return undefined;
        })
        .finally(() => {
          refreshing.current = null;
        });
      return refreshing.current;
    },
    [origin, spki, store],
  );

  // Validate the stored pairing once at start (refreshes if expired).
  useEffect(() => {
    if (tokensRef.current) void updateToken(60);
  }, [updateToken]);

  const logout = useCallback(() => {
    // No server-side session to end — the host revokes devices by roster,
    // not by request. Local wipe only; "Change server" is the way back.
    // The pairing seeded remoteDevice into the settings blob — drop it so
    // a stale host card doesn't survive the next pairing.
    try {
      const KEY = 'axn-term:settings';
      const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
      delete s.remoteDevice;
      delete s.remoteDevices;
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      // cosmetic only
    }
    store(null);
  }, [store]);

  const value = useMemo<KeycloakContextValue>(
    () => ({
      authenticated: tokens !== null,
      token: tokens?.accessToken ?? null,
      username: tokenClaim(tokens?.accessToken, 'name') ?? tokenClaim(tokens?.accessToken, 'sub') ?? null,
      // An embedded host has no sign-in page — login can only mean
      // "explain why there's no session"; re-pairing lives behind
      // Change server on the login screen.
      login: () =>
        setAuthError('This host pairs devices by link — open Remote → Share this device on the host and scan a fresh pairing link.'),
      logout,
      updateToken,
      authError,
      loginLabel: 'Pair again',
    }),
    [tokens, logout, updateToken, authError],
  );

  return <KeycloakContext.Provider value={value}>{children}</KeycloakContext.Provider>;
}
