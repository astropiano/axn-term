/**
 * dev-workflow definitions: the types of a workflow and the parsers that read
 * them from the plugin's settings. Pure; imports nothing from the engine or
 * the views in `../devWorkflow.tsx`.
 */
import { MR_ROLES, type MrRole } from '../forge';

export interface WorkflowAgentSpec {
  cli?: string;
  model?: string;
  /** Extra CLI args appended verbatim, e.g. "--permission-mode accept-edits". */
  args?: string;
  /**
   * Persistent identity/context, delivered through the CLI's instructions
   * channel (`--append-system-prompt(-file)` claude,
   * `-c developer_instructions=` codex) or prepended to the seed prompt
   * otherwise — a persona's values are defaults for these.
   */
  instructions?: string;
  /** cwd-relative; claude reads it natively, other CLIs get resolved text. */
  instructionsFile?: string;
  /**
   * Name of an `agents.personas` entry (the agents plugin's registry —
   * `agentRegistry.ts`). `agent: <string>` in config parses to this.
   * Inline `cli`/`model`/`args` override the persona's values; a persona's
   * `prompt`/`promptFile`/`instructions`/`instructionsFile` are defaults for
   * the action's own.
   */
  profile?: string;
}

/**
 * Name given to the single action when `steps.<state>` uses the flat sugar
 * form (`steps: { qa: { command: … } }`). Named actions come from the
 * `steps.<state>.<name>` map.
 */
export const ANONYMOUS_ACTION = 'default';

/**
 * One runnable action of a workflow state. Either `agent` (launch a coding
 * agent with a prompt) or `command` (a shell command — its exit code is
 * recorded as the action's check result).
 */
export interface WorkflowAction {
  /** Name within the state — ANONYMOUS_ACTION for the flat sugar form. */
  name: string;
  /** What the step is for — prepends the Run button's tooltip. */
  description?: string;
  /** Where the action runs: main shell (default), a labelled sub-shell tab, or headless. */
  runIn?: 'shell' | 'sub-shell' | 'headless';
  agent?: WorkflowAgentSpec;
  /**
   * Fire this action when the workflow STARTS — initial bind to the start
   * state only (`axn-workflow start`, menu start, MR-review session bind);
   * later moves into the state don't re-fire it.
   */
  auto?: boolean;
  prompt?: string;
  /** Prompt file resolved against the tracking base (repo root / cwd). */
  promptFile?: string;
  /**
   * Raw command template — {{prompt}} {{promptFile}} {{model}} {{state}}
   * {{workflow}} {{cwd}} {{tracking}} (resolved tracking.file path, empty
   * when no file is configured). `prompt`/`promptFile` text is expanded with
   * the same vars.
   */
  command?: string;
  /**
   * Re-run automatically when the action lands `failed` — `retry: 2` =
   * up to 3 launches total (command checks and the agent watchdog
   * alike). The relaunch goes through the same eligibility rules as the
   * Run button, so a `shell` retry waits for a free prompt (or does not
   * fire).
   */
  retry?: number;
  /**
   * Seconds the action may stay unsettled before it is recorded `failed`
   * (the process itself is not killed): a command check's `running`
   * window, or — for agent/prompt actions — the launch-to-settle window
   * the watchdog arms. Retried and `on-fail`-routed like any other
   * failure.
   */
  timeout?: number;
  /**
   * State to move to when the action ends `failed` after retries — the
   * declarative way to route failures. The move is an auto-advance: not
   * gated by `transitions`, counted by the loop guard.
   */
  onFail?: string;
  /**
   * Eval name the command's exit code is also recorded under
   * (`evals[<state>:<name>]` pass/fail) — feeds `when: { eval }` transition
   * gates so gated edges and autopilot pick the satisfied branch.
   */
  eval?: string;
}

/** Recorded outcome of a command action's last run. */
export interface ActionCheck {
  status: 'running' | 'ok' | 'failed' | 'done';
  /** Process exit code when known (absent for 'done' — the web host reports none). */
  rc?: number;
  /** Epoch ms. */
  at: number;
  /** Short failure detail (stderr for headless runs). */
  message?: string;
  /** Launch attempt that produced this record (absent = first). */
  attempts?: number;
}

/**
 * Recorded eval outcome — a pass/fail verdict with an optional score. Comes
 * from the `axn-workflow-eval[<token>]:` output marker or a command action's
 * `eval:` field (rc → verdict, score 1/0).
 */
export interface EvalRecord {
  verdict: 'pass' | 'fail';
  /** Optional score — `when: { eval, min }` transition gates compare against it. */
  score?: number;
  /** Epoch ms. */
  at: number;
  message?: string;
}

/**
 * A workflow-declared input variable. Values are supplied at start
 * (`axn-workflow start <wf> [arg|key=value]`), via the session card's var
 * fields, the `axn-workflow set` command or the `axn-workflow-var[<token>]:` output
 * marker. They substitute into `{{key}}` templates and are exported to
 * every action's environment as `KEY` (camelCase/kebab → SNAKE).
 * `kind: 'mr'` marks the value as a merge/pull-request reference — a GitLab
 * MR url, a GitHub PR url or a bare `!123`/`#45` — and derives companion
 * vars `<key>_iid`, `<key>_url`, `<key>_project`, `<key>_host`.
 */
export interface WorkflowVarSpec {
  key: string;
  label?: string;
  hint?: string;
  required?: boolean;
  kind?: 'mr' | 'ticket';
  /**
   * Conditions an MR must meet to fill this var (`kind: mr` only). Gates the
   * MR-row start button and `axn-workflow start <wf> <mr>`; absent = any MR.
   */
  when?: MrCondition;
  /** `kind: ticket` only: the tracker plugin (`jira`, `gh-issues`, …) the ticket must come from; absent = any. */
  source?: string;
  /** `kind: ticket` only: facts a ticket must match for the start button; absent = any ticket. */
  ticketWhen?: TicketCondition;
}

/** `when` on a `kind: ticket` var — every listed fact must match (case-insensitive, any of its values). */
export interface TicketCondition {
  type?: string[];
  category?: string[];
  project?: string[];
}

/** `when` on a `kind: mr` var — every listed condition must hold. */
export interface MrCondition {
  /** Your role on the MR (`mrRole` in forge.ts); several = any of them. */
  role?: MrRole[];
}

/**
 * Gate on a transition edge — every listed clause must hold. Checks
 * reference the current state by bare name (`check: lint` → `<state>:lint`)
 * or another state explicitly (`check: qa:lint`); vars are camelized like
 * everywhere else.
 */
export interface TransitionCondition {
  /** Check name — `<name>` (current state) or `<state>:<name>`. */
  check?: string;
  /** Required check status (default 'ok'). */
  status?: ActionCheck['status'];
  /** Workflow var — must be non-empty, or exactly `equals` when given. */
  var?: string;
  equals?: string;
  /** Eval name — `<name>` (current state) or `<state>:<name>`; must be `pass`. */
  eval?: string;
  /** Optional minimum eval score for the eval clause. */
  min?: number;
}

/**
 * One allowed transition target. A `when` edge is a real gate: it refuses
 * interactive moves while unmet, refuses agent-driven moves (marker/file)
 * while unmet, and auto-advances the session the moment its condition
 * becomes true. Edges without `when` behave as before — interactive
 * allowlist only, never self-driving.
 */
export interface TransitionEdge {
  to: string;
  when?: TransitionCondition;
}

export interface WorkflowDef {
  id: string;
  title: string;
  /**
   * Optional state file — relative paths resolve against the repo toplevel
   * (cwd outside repos), absolute paths are used verbatim. When set, the file
   * mirrors the session state and is agent-writable: edits reconcile back.
   * The file extension selects the encoding (.json → JSON, else YAML).
   * Absent = session pluginState only; agents hand off via the
   * `axn-workflow-state[<token>]:` output marker.
   */
  trackingFile?: string;
  trackingFormat: 'json' | 'yaml';
  states: string[];
  start: string;
  /** Declared input variables (see WorkflowVarSpec). */
  vars?: WorkflowVarSpec[];
  /**
   * Optional allowlist: state -> states it may move to. Entries are state
   * names or `{ to, when }` edges (see TransitionEdge) — `when` gates on
   * checks, vars and evals. Absent = free movement.
   */
  transitions?: Record<string, TransitionEdge[]>;
  /**
   * Which clone an MR review hangs its worktree off. `first` (default): the
   * best clone of the MR's project from repo discovery — the axn-dev
   * `repos:` entry, else the lowest-numbered main checkout. `session`: the
   * clicking session's clone, as before. Either falls back to the other
   * when it finds nothing.
   */
  clone?: 'first' | 'session';
  /**
   * Started from a ticket button: first create/reuse the ticket's worktree
   * (the worktrees plugin's "Start worktree") and bind the workflow in a new
   * session there, instead of in the clicking session. Needs the worktrees
   * plugin; the button is hidden while it is off.
   */
  worktree?: boolean;
  /**
   * Backstop for consecutive auto-advances (default 40) — bounds even a
   * non-repeating wander through `when:`/`on-fail` moves. Repeating
   * cycles are caught earlier by the trail guard; this is for genuinely
   * long pipelines. Cleared by any manual move.
   */
  maxAutoMoves?: number;
  /** Optional workflow-card content. Unlisted sections use the default card. */
  card?: WorkflowCardField[];
  /** Runnable actions per state — several named actions may share one state. */
  steps: Record<string, WorkflowAction[]>;
  /**
   * Ticket link — maps an external tracker's coarse statuses onto this
   * (finer) workflow. The status comes from a card enricher's fields
   * (`<source>.status` / `<source>.statusCategory`, e.g. the jira plugin).
   */
  tickets?: WorkflowTickets;
  /**
   * Per-state descriptions — shown in the session banner's lighter detail
   * text. Set by the flat action's `description` or the reserved
   * `description` key inside a named-actions map.
   */
  descriptions?: Record<string, string>;
  /**
   * Workspace (by name, case-insensitive) the review button opens its session in,
   * ahead of the clicking session's workspace. An unknown name falls back to
   * the usual choice.
   */
  workspace?: string;
}

export type WorkflowCardField = 'summary' | 'ticket' | 'vars' | 'navigation' | 'actions';
export const DEFAULT_WORKFLOW_CARD: WorkflowCardField[] = [
  'summary',
  'ticket',
  'vars',
  'navigation',
  'actions',
];

export interface WorkflowTickets {
  /** Enricher id whose fields carry the status (default `jira`). */
  source: string;
  /** The workflow var holding the ticket key (default `ticket`). */
  var: string;
  /**
   * Tracker status (lowercased) → the workflow state a ticket in that status
   * enters at. Each mapped state opens a range that runs up to the next
   * mapped state, so one coarse status covers several local states.
   */
  statusMap: Record<string, string>;
  /**
   * Source query (JQL for jira) listing the tickets this workflow should
   * show — those without a session appear as backlog cards in their status's
   * entry state. Absent: no backlog, only enrichment of bound cards.
   */
  query?: string;
}

export interface WorkflowStateRecord {
  workflow: string;
  state: string;
  /** Epoch ms. */
  updated: number;
  history: { state: string; at: number }[];
}

/**
 * Per-session pluginState under 'dev-workflow' — the state of record.
 * Persisted in state.json with the session and restored on reload.
 */
export interface BindingState {
  workflow?: string;
  state?: string;
  updated?: number;
  history?: { state: string; at: number }[];
  /**
   * Last check result per command action, keyed `${state}:${name}`.
   * `transitions` `when:` gates read these — a landing check can refuse a
   * move or trigger an auto-advance.
   */
  checks?: Record<string, ActionCheck>;
  /**
   * Last eval result per eval, keyed `${state}:${name}` — feeds
   * `when: { eval }` transition gates. Cleared per state like checks.
   */
  evals?: Record<string, EvalRecord>;
  /**
   * Autopilot: advance through the workflow until `until` (absent = the
   * last state). Armed from the pipeline view's "run to end" or
   * `axn-workflow auto`. `launched` tracks the current state's actions that
   * already fired so settle events don't re-launch them.
   */
  autopilot?: { until?: string; launched?: string[] };
  /** Declared-var values for this binding (incl. kind-derived companions). */
  vars?: Record<string, string>;
  /**
   * Random per-binding secret every output marker must carry. Handed only to
   * what the workflow launches (env + prompt var); minted on bind.
   */
  token?: string;
}

/** Entry mirrored to appState.instances — the kanban board's read model. */
export interface WorkflowInstance {
  workflow: string;
  state: string;
  sessionName?: string;
  cwd?: string;
  updatedAt: number;
  /** Copy of the binding's vars so closed-session cards keep showing them. */
  vars?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Settings parsing
// ---------------------------------------------------------------------------

/** Kebab→camel for one level of config keys (run-in → runIn etc.). */
function camelKeys(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  }
  return out;
}

/** Kebab→camel for a single config key (`prompt-file` → `promptFile`). */
export function camelKey(k: string): string {
  return k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Config keys that mark a `steps.<state>` value as a single anonymous action
 * rather than a map of named actions — their presence selects the flat form,
 * so action names must not collide with them.
 */
// Secondary keys `retry`/`timeout`/`on-fail` are deliberately NOT here:
// they never pick the flat form on their own (a named-actions map may
// carry them as state-level defaults — see parseWorkflows).
const ACTION_SPEC_KEYS = new Set(['agent', 'command', 'prompt', 'promptFile', 'runIn', 'auto', 'eval']);

/**
 * Parse one action spec — a map (`{ agent, command, prompt, … }`) or a bare
 * string shorthand for `{ command: <string> }`. Returns undefined for
 * non-runnable specs (no `agent`/`command`): `state: {}` marks a human gate.
 */
function parseActionSpec(raw: unknown): Omit<WorkflowAction, 'name'> | undefined {
  const s = typeof raw === 'string' ? { command: raw } : camelKeys(raw);
  // `agent: <string>` is a persona reference; a map is an inline spec that
  // may still carry `profile` plus overrides.
  const agent = (
    typeof s.agent === 'string' ? { profile: s.agent } : camelKeys(s.agent)
  ) as WorkflowAgentSpec;
  const action: Omit<WorkflowAction, 'name'> = {
    runIn:
      s.runIn === 'sub-shell' || s.runIn === 'headless' || s.runIn === 'shell'
        ? s.runIn
        : undefined,
    agent: Object.keys(agent).length > 0 ? agent : undefined,
    auto: s.auto === true ? true : undefined,
    prompt: typeof s.prompt === 'string' ? s.prompt : undefined,
    promptFile: typeof s.promptFile === 'string' ? s.promptFile : undefined,
    command: typeof s.command === 'string' ? s.command : undefined,
    description: typeof s.description === 'string' ? s.description : undefined,
    retry:
      typeof s.retry === 'number' && s.retry > 0 ? Math.floor(s.retry) : undefined,
    timeout:
      typeof s.timeout === 'number' && s.timeout > 0 ? s.timeout : undefined,
    onFail: typeof s.onFail === 'string' && s.onFail ? s.onFail : undefined,
    eval: typeof s.eval === 'string' && s.eval ? s.eval : undefined,
  };
  return action.agent || action.command ? action : undefined;
}

const CHECK_STATUSES = new Set<ActionCheck['status']>(['running', 'ok', 'failed', 'done']);

/**
 * `when: { check: lint, status: failed }` / `{ var: verdict, equals: approve }`.
 * Both clauses may combine (AND). An empty/unknown `when` is dropped, not
 * defaulted — a mistyped condition must not silently widen to a free edge.
 */
function parseTransitionCondition(raw: unknown): TransitionCondition | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const s = camelKeys(raw);
  const cond: TransitionCondition = {};
  if (typeof s.check === 'string' && s.check.trim()) {
    cond.check = s.check.trim();
    cond.status = CHECK_STATUSES.has(s.status as ActionCheck['status'])
      ? (s.status as ActionCheck['status'])
      : undefined;
  }
  if (typeof s.var === 'string' && s.var.trim()) {
    cond.var = camelKey(s.var.trim());
    if (typeof s.equals === 'string') cond.equals = s.equals;
  }
  if (typeof s.eval === 'string' && s.eval.trim()) {
    cond.eval = s.eval.trim();
    if (typeof s.min === 'number') cond.min = s.min;
  }
  return cond.check || cond.var || cond.eval ? cond : undefined;
}

/** A `transitions` list entry: a bare state name or `{ to: <state>, when: {…} }`. */
function parseTransitionEdge(raw: unknown): TransitionEdge | undefined {
  if (typeof raw === 'string') return raw.trim() ? { to: raw.trim() } : undefined;
  const s = camelKeys(raw);
  return typeof s.to === 'string' && s.to.trim()
    ? { to: s.to.trim(), when: parseTransitionCondition(s.when) }
    : undefined;
}

function varSpecOf(key: string, raw: unknown): WorkflowVarSpec {
  const s = camelKeys(raw);
  return {
    key: camelKey(key),
    label: typeof s.label === 'string' ? s.label : undefined,
    hint: typeof s.hint === 'string' ? s.hint : undefined,
    required: s.required === true ? true : undefined,
    kind: s.kind === 'mr' ? 'mr' : s.kind === 'ticket' ? 'ticket' : undefined,
    when: s.kind === 'mr' ? parseMrCondition(s.when) : undefined,
    source: s.kind === 'ticket' && typeof s.source === 'string' && s.source.trim() ? s.source.trim() : undefined,
    ticketWhen: s.kind === 'ticket' ? parseTicketCondition(s.when) : undefined,
  };
}

/**
 * `when: { type: [Story, Bug], category: new, project: AIACC }` — each fact a
 * string or a list, lowercased. A listed fact that names nothing matches
 * nothing, so a typo hides the button instead of widening it.
 */
export function parseTicketCondition(raw: unknown): TicketCondition | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: TicketCondition = {};
  for (const k of ['type', 'category', 'project'] as const) {
    if (r[k] === undefined) continue;
    out[k] = (Array.isArray(r[k]) ? (r[k] as unknown[]) : [r[k]]).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Whether a ticket meets `when`; a fact the ticket does not carry (terminal text) fails a condition on it. */
export function ticketConditionMet(
  when: TicketCondition | undefined,
  ticket: { type?: string; category?: string; project?: string },
): boolean {
  if (!when) return true;
  return (['type', 'category', 'project'] as const).every((k) => {
    const wanted = when[k];
    if (!wanted) return true;
    const have = ticket[k]?.trim().toLowerCase();
    return have !== undefined && have !== '' && wanted.includes(have);
  });
}

/** The var a ticket fills: the workflow's first `kind: ticket` var. */
export function ticketVarOf(def: WorkflowDef): WorkflowVarSpec | undefined {
  return def.vars?.find((v) => v.kind === 'ticket');
}

/**
 * Workflows that start from a ticket: the first `kind: ticket` var is
 * *required*, its `source` (when set) names the ticket's tracker and its
 * `when` holds. Nothing is offered unless a workflow declares it.
 */
export function ticketStartWorkflows(
  settings: unknown,
  ticket: { source?: string; type?: string; category?: string; project?: string },
): WorkflowDef[] {
  return parseWorkflows(settings as Record<string, unknown> | undefined).filter((d) => {
    const v = ticketVarOf(d);
    return (
      v?.required === true &&
      (v.source === undefined || v.source === ticket.source) &&
      ticketConditionMet(v.ticketWhen, ticket)
    );
  });
}

/**
 * `when: { role: reviewer }` / `{ role: [author, other] }`. Unknown roles
 * are dropped; a `role` that lists none at all matches nothing, so a typo
 * hides the button instead of silently widening it to every MR.
 */
export function parseMrCondition(raw: unknown): MrCondition | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.role === undefined) return undefined;
  const list = (Array.isArray(r.role) ? r.role : [r.role]).map((v) => String(v).trim().toLowerCase());
  return { role: MR_ROLES.filter((role) => list.includes(role)) };
}

/** Whether an MR with `role` (undefined = not known) meets `when`. */
export function mrConditionMet(when: MrCondition | undefined, role: MrRole | undefined): boolean {
  if (!when?.role) return true;
  return role !== undefined && when.role.includes(role);
}

/** The var an MR fills: the workflow's first `kind: mr` var. */
export function mrVarOf(def: WorkflowDef): WorkflowVarSpec | undefined {
  return def.vars?.find((v) => v.kind === 'mr');
}

/**
 * Parse `workflows.<id>.vars` — a map (`vars: { mr: { kind: mr, … } }`,
 * a bare string value is shorthand for `{ label }`) or a list of
 * `{ key, … }` entries. Keys are camelized (`mr-url` → `mrUrl`) so the
 * same key works in `{{templates}}`, `key=value` args and env names.
 */
export function parseWorkflowVars(raw: unknown): WorkflowVarSpec[] {
  const out: WorkflowVarSpec[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) {
      const s = camelKeys(v);
      if (typeof s.key === 'string' && s.key) out.push(varSpecOf(s.key, s));
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      out.push(varSpecOf(k, typeof v === 'string' ? { label: v } : v));
    }
  }
  return out;
}

/**
 * Read `workflows` from the plugin's settings section. Invalid entries
 * (missing/empty `states`) are skipped. Config keys are camelized one level
 * at a time — `transitions`/`steps` map keys are state names like
 * `plan-review` and must NOT be camelized.
 */
export function parseWorkflows(settings: unknown): WorkflowDef[] {
  const raw = (settings as Record<string, unknown> | undefined)?.workflows;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const defs: WorkflowDef[] = [];
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const w = camelKeys(v);
    const states = Array.isArray(w.states)
      ? (w.states as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];
    if (states.length === 0) continue;
    const tracking = camelKeys(w.tracking);
    const trackingFile =
      typeof tracking.file === 'string' && tracking.file ? tracking.file : undefined;
    const transitions: Record<string, TransitionEdge[]> = {};
    const transitionsRaw = (w.transitions ?? {}) as Record<string, unknown>;
    for (const [from, to] of Object.entries(transitionsRaw)) {
      // A listed state with an empty list is *locked* — `transitions: {a: []}`
      // means 'a' may go nowhere — so the entry survives even when every
      // edge parsed out.
      transitions[from] = (Array.isArray(to) ? to : [])
        .map((e) => parseTransitionEdge(e))
        .filter((e): e is TransitionEdge => e !== undefined);
    }
    const cardRaw = w.card;
    const cardValues =
      cardRaw && typeof cardRaw === 'object' && !Array.isArray(cardRaw)
        ? (cardRaw as Record<string, unknown>).fields
        : cardRaw;
    const card = Array.isArray(cardValues)
      ? cardValues.filter((v): v is WorkflowCardField =>
          typeof v === 'string' && DEFAULT_WORKFLOW_CARD.includes(v as WorkflowCardField),
        )
      : undefined;
    const steps: WorkflowDef['steps'] = {};
    const descriptions: Record<string, string> = {};
    const stepsRaw = (w.steps ?? {}) as Record<string, unknown>;
    for (const [state, sv] of Object.entries(stepsRaw)) {
      // A step value carrying action-spec keys is one anonymous action;
      // anything else is a map of named actions (keys stay verbatim —
      // kebab-case action names like `dry-check` must not be camelized).
      const isSingle =
        typeof sv === 'string' ||
        (!!sv &&
          typeof sv === 'object' &&
          !Array.isArray(sv) &&
          Object.keys(sv).some((k) => ACTION_SPEC_KEYS.has(camelKey(k))));
      const actions: WorkflowAction[] = [];
      if (isSingle) {
        const a = parseActionSpec(sv);
        if (a) {
          actions.push({ name: ANONYMOUS_ACTION, ...a });
          if (a.description) descriptions[state] = a.description;
        }
      } else if (sv && typeof sv === 'object' && !Array.isArray(sv)) {
        // `on-fail`/`retry`/`timeout` at state level are defaults for every
        // action of the state — reserved keys, like `description`.
        const stepDefaults: Pick<WorkflowAction, 'onFail' | 'retry' | 'timeout'> = {};
        for (const [name, av] of Object.entries(sv as Record<string, unknown>)) {
          // `description` is reserved: it describes the state itself, so a
          // bare-string value never parses as a command action of that name.
          if (name === 'description') {
            if (typeof av === 'string' && av) descriptions[state] = av;
            continue;
          }
          const ck = camelKey(name);
          if (ck === 'onFail' && typeof av === 'string' && av) {
            stepDefaults.onFail = av;
            continue;
          }
          if ((ck === 'retry' || ck === 'timeout') && typeof av === 'number' && av > 0) {
            stepDefaults[ck] = ck === 'retry' ? Math.floor(av) : av;
            continue;
          }
          const a = parseActionSpec(av);
          if (a) actions.push({ name, ...a });
        }
        for (const a of actions) {
          a.onFail ??= stepDefaults.onFail;
          a.retry ??= stepDefaults.retry;
          a.timeout ??= stepDefaults.timeout;
        }
      }
      if (actions.length > 0) steps[state] = actions;
    }
    defs.push({
      id,
      title: typeof w.title === 'string' && w.title ? w.title : id,
      trackingFile,
      // the file extension picks the encoding — .json → json, else yaml
      trackingFormat: trackingFile?.endsWith('.json') ? 'json' : 'yaml',
      states,
      start: typeof w.start === 'string' && states.includes(w.start) ? w.start : states[0],
      vars: (() => {
        const vars = parseWorkflowVars(w.vars);
        return vars.length > 0 ? vars : undefined;
      })(),
      transitions: Object.keys(transitions).length > 0 ? transitions : undefined,
      clone: w.clone === 'session' ? 'session' : undefined,
      worktree: w.worktree === true ? true : undefined,
      maxAutoMoves:
        typeof w.maxAutoMoves === 'number' && w.maxAutoMoves > 0
          ? Math.floor(w.maxAutoMoves)
          : undefined,
      card: card && card.length > 0 ? card : undefined,
      tickets: parseWorkflowTickets(w.tickets, states),
      steps,
      descriptions: Object.keys(descriptions).length > 0 ? descriptions : undefined,
      workspace: typeof w.workspace === 'string' && w.workspace.trim() ? w.workspace.trim() : undefined,
    });
  }
  return defs;
}

/**
 * `tickets: { source?, var?, status-map: { <status>: <state> } }`. Status
 * names stay verbatim (matched case-insensitively); entries naming an
 * unknown state are dropped. An empty map still links the workflow — the
 * status category then decides (see `ticketRange`).
 */
export function parseWorkflowTickets(raw: unknown, states: string[]): WorkflowTickets | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = camelKeys(raw);
  const statusMap: Record<string, string> = {};
  const map = r.statusMap;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [status, state] of Object.entries(map as Record<string, unknown>)) {
      if (typeof state === 'string' && states.includes(state)) {
        statusMap[status.trim().toLowerCase()] = state;
      }
    }
  }
  return {
    source: typeof r.source === 'string' && r.source ? r.source : 'jira',
    var: typeof r.var === 'string' && r.var ? r.var : 'ticket',
    statusMap,
    query: typeof r.query === 'string' && r.query.trim() ? r.query.trim() : undefined,
  };
}

export interface TicketRange {
  /** The state a ticket in this status enters at. */
  entry: string;
  /** Every state the status covers, in workflow order. */
  states: string[];
}

/**
 * The workflow states a ticket status covers. An explicitly mapped status
 * covers its entry state up to (not including) the next mapped entry state;
 * statuses sharing an entry share the range. Unmapped statuses fall back to
 * the status category: `new` → the start state, `done` → the last state,
 * `indeterminate` → everything in between. Undefined when nothing applies.
 */
export function ticketRange(
  def: WorkflowDef,
  status: string | undefined,
  category: string | undefined,
): TicketRange | undefined {
  const tickets = def.tickets;
  if (!tickets) return undefined;
  const states = def.states;
  const entry = status ? tickets.statusMap[status.trim().toLowerCase()] : undefined;
  if (entry) {
    const from = states.indexOf(entry);
    const entries = new Set(Object.values(tickets.statusMap).map((s) => states.indexOf(s)));
    let to = states.length;
    for (const i of entries) if (i > from && i < to) to = i;
    return { entry, states: states.slice(from, to) };
  }
  const start = states.indexOf(def.start);
  const last = states.length - 1;
  switch (category) {
    case 'new':
      return { entry: def.start, states: [def.start] };
    case 'done':
      return { entry: states[last], states: [states[last]] };
    case 'indeterminate':
      return start + 1 < last
        ? { entry: states[start + 1], states: states.slice(start + 1, last) }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * A message when the session's state lies outside what the ticket's status
 * covers — shown as a badge, never acted on (two writers would ping-pong).
 */
export function ticketDrift(
  def: WorkflowDef,
  state: string,
  status: string | undefined,
  category: string | undefined,
): string | undefined {
  const range = ticketRange(def, status, category);
  if (!range || range.states.includes(state)) return undefined;
  const span =
    range.states.length > 1
      ? `${range.states[0]}…${range.states[range.states.length - 1]}`
      : range.states[0];
  return `Ticket is '${status ?? category}' — that covers ${span}, the session is in ${state}`;
}
