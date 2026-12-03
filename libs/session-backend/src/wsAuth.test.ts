import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSubprotocolSafe, withWebSocketProtocols, wsTarget } from './wsAuth';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln-_x';

describe('wsTarget', () => {
  it('puts a JWT into the subprotocol list, not the URL', () => {
    expect(wsTarget('wss://gw/ws?cmd=ls', JWT)).toEqual({
      url: 'wss://gw/ws?cmd=ls',
      protocols: ['axn.v1', `bearer.${JWT}`],
    });
  });

  it('leaves the socket unauthenticated without a token', () => {
    expect(wsTarget('wss://gw/ws', undefined)).toEqual({ url: 'wss://gw/ws' });
  });

  it('falls back to the deprecated query for tokens that are not RFC 7230 tokens', () => {
    expect(wsTarget('wss://gw/ws', 'a b=')).toEqual({ url: 'wss://gw/ws?access_token=a%20b%3D' });
    expect(wsTarget('wss://gw/ws?x=1', 'a/b')).toEqual({ url: 'wss://gw/ws?x=1&access_token=a%2Fb' });
  });

  it('accepts exactly the tchar set', () => {
    expect(isSubprotocolSafe("AZaz09!#$%&'*+-.^_`|~")).toBe(true);
    for (const bad of ['', 'a b', 'a=', 'a/b', 'a,b', 'a"b', 'a;b', 'a:b', 'ä']) {
      expect(isSubprotocolSafe(bad)).toBe(false);
    }
  });
});

describe('withWebSocketProtocols', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('makes sockets built during connect offer the protocols, then restores the global', () => {
    const seen: unknown[][] = [];
    class Base {
      constructor(...args: unknown[]) {
        seen.push(args);
      }
    }
    vi.stubGlobal('WebSocket', Base);
    const Captured = withWebSocketProtocols(['axn.v1', 'bearer.t'], () => globalThis.WebSocket);
    expect(globalThis.WebSocket).toBe(Base);
    // Later sockets (e.g. a SignalR reconnect) reuse the captured constructor.
    new Captured('ws://gw/cloud');
    expect(seen).toEqual([['ws://gw/cloud', ['axn.v1', 'bearer.t']]]);
  });

  it('restores the global when connect throws', () => {
    class Base {}
    vi.stubGlobal('WebSocket', Base);
    expect(() =>
      withWebSocketProtocols(['axn.v1'], () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(globalThis.WebSocket).toBe(Base);
  });

  it('is a no-op without protocols', () => {
    class Base {}
    vi.stubGlobal('WebSocket', Base);
    expect(withWebSocketProtocols(undefined, () => globalThis.WebSocket)).toBe(Base);
  });
});
