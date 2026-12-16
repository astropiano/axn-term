/**
 * Bearer token transport for gateway WebSockets. Browsers cannot set
 * headers on a WebSocket, so the token rides the upgrade as a subprotocol:
 * `Sec-WebSocket-Protocol: axn.v1, bearer.<jwt>`. The gateway validates it
 * and accepts with `axn.v1` only — the token never lands in a URL (and so
 * never in an access log).
 */

/** The subprotocol the gateway negotiates. */
export const WS_SUBPROTOCOL = 'axn.v1';
/** Prefix of the subprotocol entry carrying the bearer token. */
export const WS_BEARER_PREFIX = 'bearer.';

/**
 * RFC 6455 §4.1: each subprotocol is an RFC 7230 `token` — tchar only:
 * `!#$%&'*+-.^_\`|~`, digits and letters. JWTs (base64url + dots) fit; an
 * opaque token with e.g. `=`, `/` or spaces does not.
 */
const TCHARS = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function isSubprotocolSafe(value: string): boolean {
  return TCHARS.test(value);
}

export interface WsTarget {
  url: string;
  /** Pass as `new WebSocket(url, protocols)`; undefined = no subprotocols. */
  protocols?: string[];
}

/**
 * Where and how to open an authenticated gateway socket. The token goes into
 * the subprotocol list; a token that is not a valid subprotocol token falls
 * back to the deprecated `?access_token=` query so it still authenticates.
 */
export function wsTarget(url: string, token: string | undefined | null): WsTarget {
  if (!token) return { url };
  if (isSubprotocolSafe(token)) {
    return { url, protocols: [WS_SUBPROTOCOL, WS_BEARER_PREFIX + token] };
  }
  const sep = url.includes('?') ? '&' : '?';
  return { url: `${url}${sep}access_token=${encodeURIComponent(token)}` };
}

/** Cap on a socket sitting in CONNECTING — a half-open TCP route neither
 *  opens nor errors for minutes (OS TCP timeouts), leaving 'connecting'
 *  conn states hung. The watchdog closes the socket so it lands in the
 *  normal lost→retry flow instead. */
export const CONNECT_WATCHDOG_MS = 20_000;

/** Wrap a socket factory so every socket it produces gets closed while
 *  still CONNECTING after the watchdog. The close fires error+close
 *  events, which both WsBackend's openPromise and SignalR's transport
 *  surface as a failed connect. */
export function watchdogSocketFactory(
  impl: (url: string, protocols?: string[]) => WebSocket,
  timeoutMs = CONNECT_WATCHDOG_MS,
): (url: string, protocols?: string[]) => WebSocket {
  return (url, protocols) => {
    const ws = impl(url, protocols);
    setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
    }, timeoutMs);
    return ws;
  };
}

/**
 * Run `connect` with `globalThis.WebSocket` replaced by a subclass that
 * always offers `protocols`. For libraries that build their socket from the
 * global without a protocols option (the SignalR client behind
 * ramphastos-client captures the constructor synchronously while building
 * its connection, and reuses it for reconnects). The global is restored
 * before this returns — only sockets of `connect`'s connection see it.
 */
export function withWebSocketProtocols<T>(
  protocols: string[] | undefined,
  connect: () => T,
  impl?: (url: string, protocols?: string[]) => WebSocket,
): T {
  const Base = globalThis.WebSocket;
  if (impl) {
    // A class whose constructor returns the impl's socket — `new
    // WebSocket(url)` inside the library yields the native impl. The DOM
    // constants must live on the class: SignalR's transport validates
    // `socket.readyState === socketConstructor.OPEN` — a class without
    // them fails every send as "WebSocket is not in the OPEN state".
    const implFn = impl;
    globalThis.WebSocket = class {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      constructor(url: string | URL) {
        return implFn(String(url), protocols);
      }
    } as unknown as typeof WebSocket;
    try {
      return connect();
    } finally {
      globalThis.WebSocket = Base;
    }
  }
  if (!protocols?.length || typeof Base !== 'function') return connect();
  class ProtocolWebSocket extends Base {
    constructor(url: string | URL, _protocols?: string | string[]) {
      super(url, protocols);
    }
  }
  globalThis.WebSocket = ProtocolWebSocket as typeof WebSocket;
  try {
    return connect();
  } finally {
    globalThis.WebSocket = Base;
  }
}
