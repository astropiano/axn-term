import { describe, it, expect } from 'vitest';
import '../../i18n';
import type { SessionBanner, ShellSession } from '../../types';
import type { MenuScope, PluginApi, SessionViewContext } from './plugin';
import { stayAlivePlugin } from './stayAlive';
import { parseEchoReply } from '../../shellQuote';
import { pluginCommands } from './plugin';

type Ctx = SessionViewContext & PluginApi;

interface Harness {
  ctx: Ctx;
  state: Record<string, unknown>;
  awakeCalls: boolean[];
  banners: SessionBanner[];
  scope: MenuScope;
}

/**
 * Minimal ctx — the plugin only touches pluginState, updatePluginState,
 * setStayAwake and setBanner. `awake` absent models backends without the
 * sleep-inhibition capability.
 */
function makeCtx(opts: {
  enabled?: boolean;
  awake?: (on: boolean) => Promise<boolean>;
}): Harness {
  const session: ShellSession = {
    id: 's1',
    workspaceId: 'w1',
    name: 'session',
    topic: '',
    summary: '',
    tasks: [],
    progress: 0,
    output: '',
  } as ShellSession;
  const state: Record<string, unknown> = { enabled: opts.enabled };
  const awakeCalls: boolean[] = [];
  const banners: SessionBanner[] = [];
  const ctx = {
    session,
    updateSession: () => {},
    getSession: () => session,
    get pluginState() {
      return state;
    },
    updatePluginState: (patch: unknown) =>
      Object.assign(state, patch as Record<string, unknown>),
    setBanner: (b: SessionBanner | null) => {
      if (b) banners.push(b);
    },
    ...(opts.awake
      ? {
          setStayAwake: (on: boolean) => {
            awakeCalls.push(on);
            return opts.awake!(on);
          },
        }
      : {}),
  } as unknown as Ctx;
  return {
    ctx,
    state,
    awakeCalls,
    banners,
    scope: { targets: [ctx], sessions: [session], workspaces: [] },
  };
}

const menuItem = (h: Harness) =>
  stayAlivePlugin.sessionMenuItems!(h.ctx, h.scope)[0];

describe('stayAlivePlugin', () => {
  it('offers no menu rows where the backend cannot inhibit sleep', () => {
    const h = makeCtx({});
    expect(stayAlivePlugin.sessionMenuItems!(h.ctx, h.scope)).toEqual([]);
  });

  it('toggles stay alive on from the session menu', () => {
    const h = makeCtx({ awake: async () => true });
    const item = menuItem(h);
    expect(item.label).toBe('Stay alive');
    item.onClick();
    expect(h.state.enabled).toBe(true);
    expect(h.awakeCalls).toEqual([true]);
  });

  it('offers "Revert stay alive" once enabled and turns it off', () => {
    const h = makeCtx({ enabled: true, awake: async () => true });
    const item = menuItem(h);
    expect(item.label).toBe('Revert stay alive');
    item.onClick();
    expect(h.state.enabled).toBe(false);
    expect(h.awakeCalls).toEqual([false]);
  });

  it('applies the toggle to every session in a multi-select', () => {
    const a = makeCtx({ awake: async () => true });
    const b = makeCtx({ enabled: true, awake: async () => true });
    const scope: MenuScope = {
      targets: [a.ctx, b.ctx],
      sessions: [a.ctx.session, b.ctx.session],
      workspaces: [],
    };
    // Clicked on an enabled session → every target is switched off.
    const item = stayAlivePlugin.sessionMenuItems!(b.ctx, scope)[0];
    item.onClick();
    expect(a.state.enabled).toBe(false);
    expect(b.state.enabled).toBe(false);
    expect(a.awakeCalls).toEqual([false]);
    expect(b.awakeCalls).toEqual([false]);
  });

  it('undoes the flag and warns when the platform refuses the inhibitor', async () => {
    const h = makeCtx({ awake: async () => false });
    menuItem(h).onClick();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.state.enabled).toBe(false);
    expect(h.banners).toHaveLength(1);
    expect(h.banners[0].level).toBe('warning');
  });

  it('re-asserts a persisted flag when the session opens', () => {
    const on = makeCtx({ enabled: true, awake: async () => true });
    stayAlivePlugin.onSessionOpen?.(on.ctx);
    expect(on.awakeCalls).toEqual([true]);

    const off = makeCtx({ awake: async () => true });
    stayAlivePlugin.onSessionOpen?.(off.ctx);
    expect(off.awakeCalls).toEqual([]);
  });

  it('releases the inhibitor when the session closes', () => {
    const h = makeCtx({ enabled: true, awake: async () => true });
    stayAlivePlugin.onClose?.(h.ctx);
    expect(h.awakeCalls).toEqual([false]);
  });
});

describe('axn-stay-alive command', () => {
  const run = async (h: Harness, arg?: string) => {
    const cmd = pluginCommands(stayAlivePlugin).find((c) => c.name === 'axn-stay-alive')!;
    const out = (await cmd.run!(h.ctx, arg, `axn-stay-alive ${arg ?? ''}`.trim())) as
      | string
      | false
      | undefined;
    return parseEchoReply(out);
  };

  it('toggles and echoes the new state', async () => {
    const h = makeCtx({ awake: async () => true });
    expect(await run(h)).toBe('axn-stay-alive: on');
    expect(h.state.enabled).toBe(true);
    expect(await run(h)).toBe('axn-stay-alive: off');
    expect(h.state.enabled).toBe(false);
  });

  it('sets an explicit state with on/off arguments', async () => {
    const h = makeCtx({ enabled: true, awake: async () => true });
    expect(await run(h, 'on')).toBe('axn-stay-alive: on');
    expect(h.state.enabled).toBe(true);
    expect(h.awakeCalls).toEqual([true]);
  });

  it('refuses cleanly where the capability is absent', async () => {
    const h = makeCtx({});
    expect(await run(h)).toBe(
      'axn-stay-alive: sleep inhibition is unavailable on this machine',
    );
    expect(h.state.enabled).toBeUndefined();
  });
});
