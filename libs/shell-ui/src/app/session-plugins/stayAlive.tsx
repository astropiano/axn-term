import { t } from '@lingui/core/macro';
import { Coffee } from 'lucide-react';
import type { ReactNode } from 'react';
import { StatusChip } from '../StatusChip';
import { echoReply } from '../../shellQuote';
import type { PluginApi, SessionViewContext, SessionViewPlugin } from './plugin';

type Ctx = SessionViewContext & PluginApi;

interface StayAliveState {
  enabled?: boolean;
}

const stateOf = (ctx: Ctx): StayAliveState => (ctx.pluginState ?? {}) as StayAliveState;
const isEnabled = (ctx: Ctx): boolean => stateOf(ctx).enabled === true;

/**
 * Persist the flag, then ask the backend. The call resolves false when the
 * platform cannot inhibit sleep — undo the flag and say so in a banner
 * rather than leave a dead indicator on the card.
 */
function setStayAlive(ctx: Ctx, on: boolean): void {
  ctx.updatePluginState({ enabled: on });
  void ctx.setStayAwake?.(on).then((held) => {
    if (on && !held) {
      ctx.updatePluginState({ enabled: false });
      ctx.setBanner({
        level: 'warning',
        message: t`Stay alive: this machine cannot inhibit sleep`,
      });
    }
  });
}

function StayAliveIndicator({ ctx }: { ctx: Ctx }): ReactNode {
  if (!isEnabled(ctx)) return null;
  return (
    <StatusChip
      color="yellow"
      icon={<Coffee className="h-3 w-3" />}
      tip={t`Stay alive: keeping the machine awake while this session runs`}
    />
  );
}

export const stayAlivePlugin: SessionViewPlugin = {
  id: 'stay-alive',
  title: 'Stay alive',
  version: '0.1.0',
  stateKey: 'stay-alive',
  settingsKey: 'stay-alive',
  commands: [
    {
      name: 'axn-stay-alive',
      takesArg: true,
      completeArg: (_ctx, prefix) => ['on', 'off'].filter((o) => o.startsWith(prefix)),
      run: (ctx, arg) => {
        if (!ctx.setStayAwake) {
          return echoReply('axn-stay-alive: sleep inhibition is unavailable on this machine');
        }
        const next = arg === 'on' ? true : arg === 'off' ? false : !isEnabled(ctx);
        setStayAlive(ctx, next);
        return echoReply(`axn-stay-alive: ${next ? 'on' : 'off'}`);
      },
    },
  ],
  sessionMenuItems: (ctx, scope) => {
    if (!ctx.setStayAwake) return [];
    const on = isEnabled(ctx);
    return [
      {
        label: on ? t`Revert stay alive` : t`Stay alive`,
        onClick: () => {
          // Multi-select: every target goes to the same state.
          for (const target of scope.targets) {
            setStayAlive(target, !on);
          }
        },
      },
    ];
  },
  sessionFields: [
    {
      id: 'indicator',
      label: 'Stay-alive marker',
      kind: 'inline',
      zone: 'title',
      value: (ctx) => <StayAliveIndicator ctx={ctx} />,
    },
  ],
  // A persisted flag re-asserts on every spawn — a restarted app's
  // restored sessions stay protected. The backend also releases the
  // inhibitor itself when the PTY dies, so a stopped session can never
  // hold the machine awake.
  onSessionOpen: (ctx) => {
    if (isEnabled(ctx)) void ctx.setStayAwake?.(true);
  },
  onClose: (ctx) => {
    if (isEnabled(ctx)) void ctx.setStayAwake?.(false);
  },
};
