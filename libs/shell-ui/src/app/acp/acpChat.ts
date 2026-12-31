import type { SessionAttention, SessionStatus } from '../../types';
import { AcpClient, type AcpHandlers, type AcpPipe } from './acpClient';
import type { AvailableCommand, PermissionRequest, PlanEntry, SessionUpdate, ToolCall, ToolCallContent } from './types';

export type AcpEntry =
  | { kind: 'user'; id: number; text: string }
  | { kind: 'agent'; id: number; text: string }
  | { kind: 'thought'; id: number; text: string }
  | { kind: 'plan'; id: number; entries: PlanEntry[] }
  | { kind: 'tool'; id: number; call: ToolCall }
  /** `closed`: answered, or the agent stopped waiting for the answer. */
  | { kind: 'permission'; id: number; request: PermissionRequest; closed?: boolean; answered?: string }
  | { kind: 'system'; id: number; text: string }
  | { kind: 'error'; id: number; text: string };

/** `Omit` that distributes over the `AcpEntry` union (plain Omit collapses it). */
type EntryDraft = AcpEntry extends infer T ? (T extends AcpEntry ? Omit<T, 'id'> : never) : never;

export interface AcpChatState {
  /** `ended`: the agent process is gone; `restart` starts another one. */
  phase: 'starting' | 'ready' | 'ended';
  /** Why the agent process could not be started. */
  spawnError?: string;
  entries: AcpEntry[];
  /** Older entries were dropped to keep the chat's memory bounded. */
  trimmed: boolean;
  /** A prompt is being worked on. */
  prompting: boolean;
  /** The agent waits for the answer to a permission request. */
  blocked: boolean;
  agentCommands: AvailableCommand[];
}

/** What the chat reports to the tab that shows it, or showed it last. */
export interface AcpChatHost {
  /** The ACP session id once `session/new`/`session/load` assigned it — for persistence. */
  onSessionId?(sessionId: string): void;
  /** ACP turn lifecycle → the tab's `hookStatus` badge. */
  onTurn?(status: SessionStatus | undefined): void;
  /** ACP plan entries → the tab's `tasks`/`progress`. */
  onPlan?(entries: PlanEntry[]): void;
  /** Pending permission request → the tab's `hookAttention` flag (null clears). */
  onAttention?(attention: SessionAttention | null): void;
}

export interface AcpChatOptions {
  cwd?: string;
  /** Agent→client services (fs/terminal) the agent may call — absent tiers answer -32601. */
  handlers?: AcpHandlers;
  /** Persisted ACP session id — `session/load` is attempted first (falls back to `session/new`). */
  resumeSessionId?: string;
}

/** Limits of what a chat keeps: it goes on collecting while nobody looks. */
const MAX_ENTRIES = 1000;
const MAX_ENTRY_CHARS = 100_000;
const MAX_CHAT_CHARS = 2_000_000;

const clip = (text: string) =>
  text.length > MAX_ENTRY_CHARS ? `${text.slice(0, MAX_ENTRY_CHARS)}\n…` : text;

/** A tool call without what the chat does not show, long texts cut. */
function clipCall(call: ToolCall): ToolCall {
  const clipContent = (c: ToolCallContent): ToolCallContent => {
    if (c.type === 'diff') return { type: 'diff', path: c.path, newText: clip(c.newText) };
    if (c.type !== 'content') return c;
    const { type, text } = c.content;
    return { type: 'content', content: { type, text: text && clip(text) } };
  };
  return {
    ...call,
    content: call.content?.map(clipContent),
    rawInput: undefined,
    rawOutput: typeof call.rawOutput === 'string' ? clip(call.rawOutput) : undefined,
  };
}

function entryChars(entry: AcpEntry): number {
  if ('text' in entry) return entry.text.length;
  if (entry.kind !== 'tool') return 0;
  const { content = [], rawOutput } = entry.call;
  return content.reduce(
    (sum, c) => sum + (c.type === 'diff' ? c.newText.length : c.type === 'content' ? (c.content.text?.length ?? 0) : 0),
    typeof rawOutput === 'string' ? rawOutput.length : 0,
  );
}

/** Drops the oldest entries over the limits, but none that waits for an answer. */
function trim(entries: AcpEntry[]): AcpEntry[] {
  let chars = entries.reduce((sum, e) => sum + entryChars(e), 0);
  let count = entries.length;
  if (count <= MAX_ENTRIES && chars <= MAX_CHAT_CHARS) return entries;
  return entries.filter((e) => {
    if (count <= MAX_ENTRIES && chars <= MAX_CHAT_CHARS) return true;
    if (e.kind === 'permission' && !e.closed) return true;
    count -= 1;
    chars -= entryChars(e);
    return false;
  });
}

/**
 * One conversation with an ACP agent: the agent process, what was said and
 * what the agent is doing. It belongs to its tab, not to the view that shows
 * it (`acpChats`), so the agent works on while another session is on screen.
 */
export class AcpChat {
  host: AcpChatHost = {};
  /** Text typed but not sent. */
  draft = '';

  private state: AcpChatState = {
    phase: 'starting',
    entries: [],
    trimmed: false,
    prompting: false,
    blocked: false,
    agentCommands: [],
  };
  private listeners = new Set<() => void>();
  private client: AcpClient | null = null;
  private sessionId?: string;
  private nextId = 1;
  /** Permission requests without an answer — an agent may ask several at once. */
  private open = new Map<PermissionRequest, (optionId: string | null) => void>();
  /** Reported to the host last. */
  private status: SessionStatus | undefined;
  private attention: string | undefined;
  private closed = false;

  constructor(
    private spawn: () => Promise<AcpPipe>,
    private options: AcpChatOptions = {},
  ) {
    this.sessionId = options.resumeSessionId;
    void this.start();
  }

  getState = (): AcpChatState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** End the agent and the terminals it opened; the chat is over. */
  close(): void {
    this.closed = true;
    this.stopAgent();
  }

  /** Start the agent again after it ended, or could not be started. */
  restart(): void {
    if (this.closed || this.state.phase !== 'ended') return;
    // The agent sends the conversation again when it can resume it.
    this.patch({ phase: 'starting', spawnError: undefined, entries: [], trimmed: false, agentCommands: [] });
    void this.start();
  }

  async prompt(text: string): Promise<void> {
    const client = this.client;
    if (!client || this.state.phase !== 'ready' || this.state.prompting) return;
    this.push({ kind: 'user', text });
    this.patch({ prompting: true });
    this.report();
    let error: string | undefined;
    try {
      await client.prompt(text);
    } catch (e) {
      error = String(e);
    }
    // The end of the agent has been told already.
    if (this.client !== client) return;
    if (error) this.push({ kind: 'error', text: error });
    this.patch({ prompting: false });
    this.dropRequests();
    this.report('completed');
  }

  /** Stop the running turn. */
  cancel(): void {
    this.client?.cancel();
    this.dropRequests();
    this.report();
  }

  answer(request: PermissionRequest, optionId: string): void {
    const respond = this.open.get(request);
    if (!respond) return;
    this.closeRequest(request, optionId);
    this.report('completed');
    respond(optionId);
  }

  /** A line of the app's own, not part of the conversation. */
  note(text: string): void {
    this.push({ kind: 'system', text });
  }

  private async start(): Promise<void> {
    let pipe: AcpPipe;
    try {
      pipe = await this.spawn();
    } catch (e) {
      this.patch({ phase: 'ended', spawnError: String(e) });
      return;
    }
    if (this.closed) {
      pipe.close();
      return;
    }
    const client = new AcpClient(
      pipe,
      {
        onUpdate: (update) => {
          if (this.client === client) this.onUpdate(update);
        },
        onPermission: (request, respond) => {
          if (this.client !== client) return;
          this.open.set(request, respond);
          this.push({ kind: 'permission', request });
          this.report();
        },
        onExit: (code) => {
          if (this.client !== client) return;
          this.stopAgent();
          this.push({ kind: 'error', text: `agent exited (code ${code ?? '?'})` });
        },
        onError: (m) => this.push({ kind: 'error', text: m }),
      },
      this.options.handlers,
    );
    this.client = client;
    try {
      const cwd = this.options.cwd ?? '/';
      await client.initialize();
      if (this.sessionId) await client.sessionLoad(cwd, this.sessionId);
      else await client.sessionNew(cwd);
      if (this.client !== client) return;
      this.sessionId = client.sessionId;
      this.host.onSessionId?.(client.sessionId!);
      this.patch({ phase: 'ready' });
    } catch (e) {
      if (this.client !== client) return;
      this.push({ kind: 'error', text: `ACP init failed: ${String(e)}` });
      this.stopAgent();
    }
  }

  private stopAgent(): void {
    this.client?.dispose();
    this.client = null;
    this.options.handlers?.dispose?.();
    this.dropRequests();
    this.patch({ phase: 'ended', prompting: false });
    this.report();
  }

  private onUpdate(u: SessionUpdate): void {
    switch (u.sessionUpdate) {
      case 'user_message_chunk':
        // A resumed conversation; a message sent from here is shown already.
        if (!this.state.prompting) this.stream('user', u.content.text ?? '');
        break;
      case 'agent_message_chunk':
        this.stream('agent', u.content.text ?? '');
        break;
      case 'agent_thought_chunk':
        this.stream('thought', u.content.text ?? '');
        break;
      case 'plan':
        this.push({ kind: 'plan', entries: u.entries });
        this.host.onPlan?.(u.entries);
        break;
      case 'tool_call':
        this.push({ kind: 'tool', call: clipCall(u) });
        break;
      case 'tool_call_update':
        this.setEntries((entries) =>
          entries.map((e) =>
            e.kind === 'tool' && e.call.toolCallId === u.toolCallId
              ? { ...e, call: clipCall({ ...e.call, ...u }) }
              : e,
          ),
        );
        break;
      case 'available_commands_update':
        this.patch({ agentCommands: u.availableCommands });
        break;
      default:
        break;
    }
  }

  /** Append to the last entry if it is of that kind, else begin one. */
  private stream(kind: 'user' | 'agent' | 'thought', text: string): void {
    const last = this.state.entries[this.state.entries.length - 1];
    if (last?.kind === kind && last.text.length < MAX_ENTRY_CHARS) {
      this.setEntries((entries) => [...entries.slice(0, -1), { ...last, text: last.text + text }]);
    } else {
      this.push({ kind, text });
    }
  }

  private push(entry: EntryDraft): void {
    this.setEntries((entries) => [...entries, { ...entry, id: this.nextId++ } as AcpEntry]);
  }

  private setEntries(change: (entries: AcpEntry[]) => AcpEntry[]): void {
    const all = change(this.state.entries);
    const entries = trim(all);
    this.patch({ entries, trimmed: this.state.trimmed || entries !== all });
  }

  /** The agent no longer waits for these (turn over, cancelled, ended). */
  private dropRequests(): void {
    for (const [request, respond] of [...this.open]) {
      this.closeRequest(request);
      if (this.client) respond(null);
    }
  }

  private closeRequest(request: PermissionRequest, answered?: string): void {
    this.open.delete(request);
    this.setEntries((entries) =>
      entries.map((e) => (e.kind === 'permission' && e.request === request ? { ...e, closed: true, answered } : e)),
    );
  }

  /**
   * Tell the tab what the agent is doing: waiting for the user, working, or
   * `idle` — undefined for an agent that ended or was not asked anything.
   */
  private report(idle?: SessionStatus): void {
    const [waiting] = this.open.keys();
    const blocked = !!waiting;
    if (blocked !== this.state.blocked) this.patch({ blocked });
    const attention = waiting && `permission requested: ${waiting.toolCall.title}`;
    if (attention !== this.attention) {
      this.attention = attention;
      this.host.onAttention?.(attention ? { level: 'critical', message: attention } : null);
    }
    const status = blocked ? 'blocked' : this.state.prompting ? 'running' : idle;
    if (status !== this.status) {
      this.status = status;
      this.host.onTurn?.(status);
    }
  }

  private patch(patch: Partial<AcpChatState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}

/** The chats of this window by tab id. */
const chats = new Map<string, { chat: AcpChat; command: string }>();

/** The running chat of a tab; `create` starts it, also after its agent command changed. */
export function acpChatFor(tabId: string, command: readonly string[], create: () => AcpChat): AcpChat {
  const key = JSON.stringify(command);
  const existing = chats.get(tabId);
  if (existing?.command === key) return existing.chat;
  existing?.chat.close();
  const chat = create();
  chats.set(tabId, { chat, command: key });
  return chat;
}

/** Tab id of the chat an agent-first session has as its main view. */
export const mainAcpTabId = (sessionId: string) => `acp-main-${sessionId}`;

/** End the agents of all tabs `keep` does not name. */
export function closeAcpChats(keep: ReadonlySet<string> = new Set()): void {
  for (const [tabId, { chat }] of chats) {
    if (keep.has(tabId)) continue;
    chats.delete(tabId);
    chat.close();
  }
}

// A page that goes away without the app's own close or reload path would
// leave the agents running, unreachable, until the app quits.
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => closeAcpChats());
