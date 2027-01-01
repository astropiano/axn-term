import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Trans } from '@lingui/react/macro';
import { Circle, CircleCheck, CirclePlay, SendHorizontal, SlashSquare, Square } from 'lucide-react';
import { IconButton } from '../IconButton';
import { useSettings } from '../../SettingsProvider';
import { resolveShellFont } from '../../themes';
import { dialogButtonClass } from '../chromeStyles';
import { registerViewFocus } from '../viewFocus';
import type { ToolCall } from './types';
import type { AcpChat } from './acpChat';

/**
 * ACP agent-chat view — the shell-less session's main view (and a session
 * sub-view tab). Pattern borrowed from tassistant's ChatInterface, styled
 * on axn-term theme tokens: `var(--accent)`, `var(--text-secondary)`, the
 * panel's inherited text color — so it follows the user's theme/fonts.
 */

const PLAN_ICON = {
  pending: <Circle className="h-3.5 w-3.5" />,
  in_progress: <CirclePlay className="h-3.5 w-3.5" />,
  completed: <CircleCheck className="h-3.5 w-3.5" />,
} as const;
const PLACEHOLDER = {
  starting: 'connecting…',
  ready: 'Message the agent… (/ commands)',
  ended: '',
} as const;
const STATUS_LABEL = { pending: 'queued', in_progress: 'running', completed: 'done', failed: 'failed' } as const;

function toolText(call: ToolCall): string {
  const diff = call.content?.find((c): c is Extract<typeof c, { type: 'diff' }> => c.type === 'diff');
  if (diff) return `--- ${diff.path}\n+++ ${diff.path}\n${diff.newText}`;
  const block = call.content?.find(
    (c): c is Extract<typeof c, { type: 'content' }> => c.type === 'content',
  );
  return block?.content.text ?? (typeof call.rawOutput === 'string' ? call.rawOutput : '');
}

export function AcpChatView({
  chat,
  focusId,
  onAxnCommand,
}: {
  chat: AcpChat;
  /** Id under which app navigation gives the message field the focus. */
  focusId?: string;
  /**
   * Route an `/axn-*` composer line to axn-term's command dispatch (the
   * leading slash is stripped before the call). Mirrors the shell prompt's
   * dispatch result: `false` = handled silently, a string = a replacement
   * `echo …` line shown as a system note, `undefined` = unknown command.
   */
  onAxnCommand?: (line: string) => Promise<string | false | undefined>;
}) {
  const { settings } = useSettings();
  const shellFont = resolveShellFont(settings);
  const { phase, entries, trimmed, prompting, blocked, agentCommands } = useSyncExternalStore(
    chat.subscribe,
    chat.getState,
  );
  const [input, setInputState] = useState(chat.draft);
  const setInput = (text: string) => {
    chat.draft = text;
    setInputState(text);
  };
  const ready = phase === 'ready' && !prompting;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusId) return registerViewFocus(focusId, () => inputRef.current?.focus());
  }, [focusId]);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [entries]);

  const submit = async () => {
    const text = input.trim();
    if (!text || !ready) return;
    setInput('');
    if (text.startsWith('/axn-') && onAxnCommand) {
      const res = await onAxnCommand(text.slice(1));
      if (res === false) return;
      const echo = typeof res === 'string' ? /^echo\s+"([\s\S]*)"\s*$/.exec(res) : null;
      chat.note(echo?.[1] ?? (typeof res === 'string' ? res : `unknown command: ${text}`));
      return;
    }
    await chat.prompt(text);
  };

  return (
    <div className="flex h-full flex-col" style={{ fontFamily: 'inherit', fontSize: shellFont.size }}>
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {trimmed && (
          <div className="text-[0.85em] text-[var(--text-secondary)]">
            <Trans>Earlier messages are no longer kept.</Trans>
          </div>
        )}
        {entries.map((e) => {
          switch (e.kind) {
            case 'user':
              return (
                <div key={e.id} className="ml-8 rounded-md px-3 py-2" style={{ background: 'var(--accent)', color: 'var(--text-inverted)' }}>
                  {e.text}
                </div>
              );
            case 'agent':
              return <div key={e.id} className="mr-8 whitespace-pre-wrap">{e.text}</div>;
            case 'thought':
              return (
                <div key={e.id} className="mr-8 whitespace-pre-wrap italic text-[var(--text-secondary)]">
                  {e.text}
                </div>
              );
            case 'plan':
              return (
                <div key={e.id} className="rounded border border-[var(--border)] p-2">
                  <div className="mb-1 font-medium text-[var(--text-secondary)]">Plan</div>
                  {e.entries.map((p, i) => (
                    <div key={i} className="flex gap-2">
                      <span className={p.status === 'in_progress' ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'}>
                        {PLAN_ICON[p.status]}
                      </span>
                      <span className={p.status === 'completed' ? 'text-[var(--text-secondary)] line-through' : ''}>
                        {p.content}
                      </span>
                    </div>
                  ))}
                </div>
              );
            case 'tool': {
              const body = toolText(e.call);
              return (
                <div key={e.id} className="rounded border border-[var(--border)] p-2">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{e.call.title}</span>
                    <span className={`text-[0.85em] ${e.call.status === 'failed' ? 'text-red-500' : 'text-[var(--text-secondary)]'}`}>
                      {STATUS_LABEL[e.call.status ?? 'pending']}
                    </span>
                  </div>
                  {e.call.locations?.map((l, i) => (
                    <div key={i} className="text-[0.85em] text-[var(--text-secondary)]">
                      {l.path}{l.line !== undefined ? `:${l.line}` : ''}
                    </div>
                  ))}
                  {body && (
                    <pre className="mt-1 max-h-60 overflow-auto rounded bg-[var(--surface)] p-2 text-[0.85em]" style={{ fontFamily: shellFont.family }}>
                      {body}
                    </pre>
                  )}
                </div>
              );
            }
            case 'permission':
              return (
                <div key={e.id} className="rounded border border-[var(--accent)] p-2">
                  <div className="mb-2 font-medium">Allow: {e.request.toolCall.title}</div>
                  <div className="flex gap-2">
                    {e.request.options.map((o) => (
                      <button
                        key={o.optionId}
                        disabled={e.closed}
                        onClick={() => chat.answer(e.request, o.optionId)}
                        className="rounded border border-[var(--border)] px-2 py-1 text-[0.85em] disabled:opacity-50"
                        style={e.answered === o.optionId ? { background: 'var(--accent)', color: 'var(--text-inverted)' } : undefined}
                      >
                        {o.name}
                      </button>
                    ))}
                  </div>
                </div>
              );
            case 'system':
              return (
                <div key={e.id} className="text-[0.85em] text-[var(--text-secondary)]">
                  {e.text}
                </div>
              );
            case 'error':
              return <div key={e.id} className="text-red-500">{e.text}</div>;
          }
        })}
        {prompting && !blocked && <div className="text-[var(--text-secondary)]">…</div>}
        {phase === 'ended' && (
          <button type="button" onClick={() => chat.restart()} className={dialogButtonClass}>
            <Trans>Restart agent</Trans>
          </button>
        )}
        <div ref={endRef} />
      </div>
      {agentCommands.length > 0 && input.startsWith('/') && (
        <div className="flex flex-wrap gap-1 border-t border-[var(--border)] px-2 pt-2">
          {agentCommands
            .filter((c) => `/${c.name}`.startsWith(input.trim().split(/\s/)[0] || '/'))
            .map((c) => (
              <button
                key={c.name}
                type="button"
                data-tip={c.description}
                onClick={() => setInput(`/${c.name} `)}
                className="rounded border border-[var(--border)] px-1.5 py-0.5 text-[0.85em] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
              >
                /{c.name}
              </button>
            ))}
        </div>
      )}
      <div className="border-t border-[var(--border)] p-2">
        <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-1.5 py-1 transition-colors focus-within:border-[var(--accent)]">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(ev) => setInput(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                void submit();
              }
            }}
            placeholder={PLACEHOLDER[phase]}
            rows={2}
            className="w-full resize-none bg-transparent px-1 py-0.5 outline-none placeholder:text-[var(--text-secondary)]"
          />
          <div className="flex items-center gap-1">
            <IconButton
              title="Agent commands"
              size="sm"
              onClick={() => {
                setInput('/');
                inputRef.current?.focus();
              }}
            >
              <SlashSquare className="h-4 w-4" />
            </IconButton>
            <div className="flex-1" />
            {prompting ? (
              <IconButton title="Stop" size="sm" onClick={() => chat.cancel()}>
                <Square className="h-4 w-4" />
              </IconButton>
            ) : (
              <IconButton
                title="Send"
                size="sm"
                disabled={!input.trim() || !ready}
                onClick={() => void submit()}
              >
                <SendHorizontal className="h-4 w-4" />
              </IconButton>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
