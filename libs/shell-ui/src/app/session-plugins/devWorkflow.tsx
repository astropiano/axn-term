import { t } from '@lingui/core/macro';
import { PublishPanelStatus } from '../PanelStatusSection';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { load as loadYaml, dump as dumpYaml } from 'js-yaml';
import { AlertTriangle, ChevronLeft, ChevronRight, Columns3, GripVertical, Loader2, Play, Workflow } from 'lucide-react';
import type { ShellSession, Workspace } from '../../types';
import { SessionIcon } from '../SessionPanel';
import { RailItem } from '../RailItem';
import { usePluginSettings } from '../PluginSettingsProvider';
import { WorkspacePicker } from '../../WorkspacePicker';
import { axnLog } from '../log';
import { dismissBackgroundTask, runBackgroundTask, useBackgroundTasks } from '../backgroundTasks';
import { bracketedPaste, echoReply, promptArg, shellQuote, shellWord } from '../../shellQuote';
import { shellTokens } from '../shellCommandSupport';
import { pickFromList } from '../pickerHost';
import { resolvePersona } from './agentRegistry';
import { CardChips, ChipView, useCardEnrichment, type CardSubject } from './cardEnrichers';
import {
  peekMrDetails,
  registerMrActions,
  resolveMrDetails,
  useMrDetails,
  type MrActionProps,
  type MrRef,
  type MrRowEnv,
} from './mrActions';
import type { MrRole } from './forge';
import { normalizeReviewAgent } from '../gitReview';
import {
  checkoutsOf,
  remoteMatchesProject,
  type RepoCheckout,
} from '../repoDirectory';
import { ticketListKey, useTicketLists, type Ticket } from './ticketSources';
import type { PluginSettings } from '../pluginSettings';
import { shellServices } from '../../services';
import {
  mainCheckoutOf,
  normPath,
  prepareTicketWorktree,
  resolveMainCheckout,
  ticketWorktreeFor,
  worktreesPlugin,
  ticketRepoCandidates,
  ticketWorktreeScript,
  worktreeBranchFor,
  worktreeDirFor,
} from './worktrees';
import { MotionList, surfaceRef } from '../../motion';
import {
  type WorkflowAgentSpec,
  ANONYMOUS_ACTION,
  type WorkflowAction,
  type ActionCheck,
  type EvalRecord,
  type WorkflowVarSpec,
  type WorkflowDef,
  type WorkflowCardField,
  DEFAULT_WORKFLOW_CARD,
  type WorkflowStateRecord,
  type BindingState,
  type WorkflowInstance,
  camelKey,
  ticketVarOf,
  ticketStartWorkflows,
  mrConditionMet,
  mrVarOf,
  parseWorkflows,
  ticketRange,
  ticketDrift,
} from './devWorkflow/definition';
import {
  agentLaunchLine,
  renderCommandTemplate,
  renderTemplate,
  parseMrRef,
  reviewFetchRef,
  expandVars,
  envPrefix,
} from './devWorkflow/template';
import {
  checkKey,
  conditionMet,
  conditionText,
  transitionBlock,
  transitionAllowed,
  gateBlock,
  transitionTargets,
  gateSatisfied,
} from './devWorkflow/transitions';

// Moved to the worktrees plugin (one worktree convention); re-exported for importers.
export { mainCheckoutOf, ticketWorktreeScript };
// The pure layers live in ./devWorkflow/; re-exported for importers.
export {
  type WorkflowAgentSpec,
  ANONYMOUS_ACTION,
  type WorkflowAction,
  type ActionCheck,
  type EvalRecord,
  type WorkflowVarSpec,
  type TicketCondition,
  type MrCondition,
  type TransitionCondition,
  type TransitionEdge,
  type WorkflowDef,
  type WorkflowCardField,
  type WorkflowTickets,
  type WorkflowStateRecord,
  type BindingState,
  type WorkflowInstance,
  parseTicketCondition,
  ticketConditionMet,
  ticketVarOf,
  ticketStartWorkflows,
  parseMrCondition,
  mrConditionMet,
  mrVarOf,
  parseWorkflowVars,
  parseWorkflows,
  parseWorkflowTickets,
  type TicketRange,
  ticketRange,
  ticketDrift,
} from './devWorkflow/definition';
export {
  agentCommand,
  agentLaunchLine,
  renderCommandTemplate,
  renderTemplate,
  type MrParsedRef,
  parseMrRef,
  reviewFetchRef,
  expandVars,
  envName,
  envPrefix,
} from './devWorkflow/template';
export {
  type TransitionEval,
  conditionMet,
  conditionText,
  transitionBlock,
  transitionAllowed,
  transitionTargets,
  gateSatisfied,
} from './devWorkflow/transitions';
import { isPluginEnabled } from './plugin';
import type {
  PluginApi,
  PluginCommand,
  RepoMenuItem,
  SessionViewContext,
  SessionViewPlugin,
} from './plugin';

/**
 * dev-workflow: a meta layer above coding agents. Workflows are declared in
 * the plugin's plugins.yaml section (`dev-workflow.workflows.<id>`); each has
 * an ordered list of states and per-state `steps` — a map of named actions
 * (or a single anonymous action via the flat sugar form). An action either
 * launches an agent (devin/claude/vibe/any command template) or runs a plain
 * command whose exit code is recorded as a check result.
 *
 * Check results are no longer purely informational: a `transitions` entry
 * may carry `when:` — a gate on a check result or a var. The gate applies
 * to every move channel (interactive, marker, tracking file) AND makes the
 * edge self-driving: when the condition comes true the session moves on
 * its own. That is what turns a workflow into an agent pipeline:
 * `auto: true` steps run on entry, checks/vars route the flow, human-gate
 * states pause it. Actions may also declare `retry`, `timeout` and
 * `on-fail` for failure handling.
 *
 * The state of record lives in the session's pluginState (persisted in
 * state.json, restored on reload). `tracking.file` is an OPTIONAL
 * agent-writable mirror — transitions are mirrored to it and file edits are
 * reconciled back (e.g. a speckit agent flips `state: plan` to
 * `state: plan-review`). Without a file, agents hand off by printing a
 * whole-line `axn-workflow-state[<token>]: <state>` marker — scanned from PTY
 * output. Three more whole-line output markers exist: `axn-workflow-check`
 * reports a check result, `axn-workflow-run` asks the plugin to fire a named
 * action, `axn-workflow-var` sets a var. Every marker carries the binding's
 * random token (`$AXN_WORKFLOW_TOKEN`, `{{workflow_token}}`), so text that
 * merely passes through the terminal — `cat` of a hostile README — cannot
 * drive the workflow.
 *
 * Task/progress/attention tracking once an action launches stays with the
 * agent's own plugin (devin/claude) via its processPattern.
 */

type Ctx = SessionViewContext & PluginApi;

function workflowsOf(ctx: Ctx): WorkflowDef[] {
  return parseWorkflows(ctx.pluginSettings);
}

/**
 * The plugin's slice of session pluginState. Prefer the live session object
 * (`getSession()` returns the latest state) over `ctx.pluginState`, which is
 * a snapshot from when the ctx was built — async continuations (headless
 * exec callbacks, sub-shell exit events) would otherwise read and clobber
 * fresh `checks` entries.
 */
function bindingSource(ctx: Ctx): BindingState | undefined {
  const live = (
    ctx.getSession().pluginState as Record<string, unknown> | undefined
  )?.['dev-workflow'];
  return (live ?? ctx.pluginState) as BindingState | undefined;
}

/**
 * Our own binding writes the host has not committed yet. The host applies
 * `updatePluginState` asynchronously (a React state update), so until the
 * session object changes, a read — the next output chunk, the affordance
 * refresh in the same chunk — would see the pre-write binding and could
 * write it back (undoing e.g. a marker move). Keyed by session; `base` is
 * the binding object the write was made against.
 */
const uncommitted = new Map<string, { base: BindingState | undefined; binding: BindingState }>();

function bindingOf(ctx: Ctx): BindingState {
  const source = bindingSource(ctx);
  const pending = uncommitted.get(ctx.session.id);
  if (pending && pending.base === source) return pending.binding;
  if (pending) uncommitted.delete(ctx.session.id);
  return source ?? {};
}

/** Write (part of) the binding and read it back until the host commits it. */
function writeBinding(ctx: Ctx, patch: BindingState): void {
  const base = bindingSource(ctx);
  const binding = { ...bindingOf(ctx), ...patch };
  ctx.updatePluginState(patch);
  uncommitted.set(ctx.session.id, { base, binding });
}

// ---------------------------------------------------------------------------
// State records — encode/decode + read/write against file or plugin store
// ---------------------------------------------------------------------------

export function encodeState(rec: WorkflowStateRecord, format: 'json' | 'yaml'): string {
  return format === 'json' ? `${JSON.stringify(rec, null, 2)}\n` : dumpYaml(rec);
}

/** Parse a state file's content — accepts json or yaml regardless of declared format. */
export function decodeState(text: string): WorkflowStateRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    try {
      parsed = loadYaml(text);
    } catch {
      return undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const r = parsed as Record<string, unknown>;
  if (typeof r.workflow !== 'string' || typeof r.state !== 'string') return undefined;
  const history = Array.isArray(r.history)
    ? (r.history as unknown[])
        .filter(
          (h): h is { state: string; at: number } =>
            !!h && typeof h === 'object' && typeof (h as { state?: unknown }).state === 'string',
        )
        .map((h) => ({ state: h.state, at: typeof h.at === 'number' ? h.at : 0 }))
    : [];
  return {
    workflow: r.workflow,
    state: r.state,
    updated: typeof r.updated === 'number' ? r.updated : 0,
    history,
  };
}

/**
 * The base directory for repo-relative workflow files: the git toplevel when
 * the session sits in a repo, its live cwd otherwise.
 */
async function trackingBase(ctx: Ctx): Promise<string | undefined> {
  const cwd = (await ctx.getCwd().catch(() => null)) ?? ctx.getSession().cwd;
  if (!cwd) return undefined;
  try {
    const top = (await ctx.exec('git rev-parse --show-toplevel', cwd)).trim();
    return top || cwd;
  } catch {
    return cwd;
  }
}

async function stateFilePath(ctx: Ctx, def: WorkflowDef): Promise<string | undefined> {
  if (!def.trackingFile) return undefined;
  if (def.trackingFile.startsWith('/')) return def.trackingFile;
  const base = await trackingBase(ctx);
  return base ? `${base.replace(/\/+$/, '')}/${def.trackingFile}` : undefined;
}

interface ReadResult {
  record?: WorkflowStateRecord;
  /** File exists but could not be decoded / holds the wrong workflow. */
  invalid?: boolean;
}

/**
 * Read the tracked record. With `tracking.file` the file is authoritative
 * (agents may have moved it); without one the session's own pluginState is
 * the record. The session record itself only ever holds a valid state, so
 * `invalid` can only come from a file.
 */
async function readRecord(ctx: Ctx, def: WorkflowDef): Promise<ReadResult> {
  const path = await stateFilePath(ctx, def);
  if (!path) {
    const b = bindingOf(ctx);
    if (b.workflow !== def.id || !b.state) return {};
    return {
      record: {
        workflow: b.workflow,
        state: b.state,
        updated: b.updated ?? 0,
        history: b.history ?? [],
      },
    };
  }
  let text: string;
  try {
    text = await ctx.readFile(path);
  } catch {
    return {};
  }
  const record = decodeState(text);
  if (!record || record.workflow !== def.id) return { invalid: !record };
  return { record };
}

/**
 * Mirror a record to the tracking file (when configured). The session's
 * pluginState is written by showState — every record flows through it.
 */
async function writeRecord(
  ctx: Ctx,
  def: WorkflowDef,
  rec: WorkflowStateRecord,
): Promise<void> {
  const path = await stateFilePath(ctx, def);
  if (!path) return;
  // fs-write doesn't create missing directories.
  const dir = path.slice(0, path.lastIndexOf('/'));
  if (dir) await ctx.mkdir(dir);
  await ctx.writeFile(path, encodeState(rec, def.trackingFormat));
}

// ---------------------------------------------------------------------------
// Binding + mirrors
// ---------------------------------------------------------------------------

function mirrorInstance(ctx: Ctx, def: WorkflowDef, rec: WorkflowStateRecord): void {
  const instances = {
    ...(((ctx.appState as { instances?: Record<string, WorkflowInstance> } | undefined)
      ?.instances) ?? {}),
  };
  const session = ctx.getSession();
  instances[session.id] = {
    workflow: def.id,
    state: rec.state,
    sessionName: session.name,
    cwd: session.cwd,
    updatedAt: rec.updated,
    vars: bindingOf(ctx).vars,
  };
  ctx.updateAppState({ instances });
}

function unmirrorInstance(ctx: Ctx): void {
  const instances = {
    ...(((ctx.appState as { instances?: Record<string, WorkflowInstance> } | undefined)
      ?.instances) ?? {}),
  };
  delete instances[ctx.session.id];
  ctx.updateAppState({ instances });
}

/** Compact status glyph appended to a check action's label. */
function checkBadge(check: ActionCheck | undefined): string {
  switch (check?.status) {
    case 'running':
      return ' …';
    case 'ok':
      return ' ✓';
    case 'failed':
      return ' ✗';
    case 'done':
      return ' •';
    default:
      return '';
  }
}

function checkTip(check: ActionCheck): string {
  const rc = check.rc != null ? `exit ${check.rc}` : 'exit code unavailable';
  const detail = check.message ? ` — ${check.message.split('\n')[0]}` : '';
  return check.status === 'running' ? 'running…' : `${rc}${detail}`;
}

/**
 * Render the bound state into pluginState + banner. `freshEntry` marks an
 * actual transition into `rec.state` — the state's previous check results
 * are stale (the work changed since) and get discarded.
 */
function showState(
  ctx: Ctx,
  def: WorkflowDef,
  rec: WorkflowStateRecord,
  opts?: { freshEntry?: boolean },
): void {
  // A committed move releases the auto-advance guard — the in-flight flag
  // only covers the async gap between evaluateGates and this render.
  autoMoving.delete(ctx.session.id);
  const bound = bindingOf(ctx);
  const patch: BindingState = {
    workflow: def.id,
    state: rec.state,
    updated: rec.updated,
    history: rec.history,
    // a (re)bind to another workflow gets a fresh token — markers aimed at
    // the old binding stop counting
    token: bound.workflow === def.id && bound.token ? bound.token : newWorkflowToken(),
  };
  if (opts?.freshEntry) {
    const prefix = `${rec.state}:`;
    patch.checks = Object.fromEntries(
      Object.entries(bindingOf(ctx).checks ?? {}).filter(([k]) => !k.startsWith(prefix)),
    );
    // The discarded checks' pending timeouts die with them.
    clearCheckTimers(ctx.session.id, `${rec.state}:`);
    patch.evals = Object.fromEntries(
      Object.entries(bindingOf(ctx).evals ?? {}).filter(([k]) => !k.startsWith(prefix)),
    );
    // The entered state's `auto` actions fire via runAutoActions right after
    // — seed `launched` with them so autopilot doesn't fire them twice.
    if (bound.autopilot) {
      patch.autopilot = {
        ...bound.autopilot,
        launched: (def.steps[rec.state] ?? []).filter((a) => a.auto).map((a) => a.name),
      };
    }
    // The pipeline tab rides along in the background — first (re)entry adds
    // it, later entries just keep it (dedup is per plugin+view).
    ctx.openTab({ kind: 'plugin', view: 'pipeline', label: 'pipeline', activate: false });
  }
  writeBinding(ctx, patch);
  const idx = def.states.indexOf(rec.state);
  const prev = idx > 0 ? def.states[idx - 1] : undefined;
  const next = idx >= 0 && idx < def.states.length - 1 ? def.states[idx + 1] : undefined;
  // on freshEntry the just-filtered patch is the truth — the ctx snapshot may
  // still carry the discarded results
  const checks = patch.checks ?? bindingOf(ctx).checks ?? {};
  const evalCtx = { checks, vars: bindingOf(ctx).vars, evals: patch.evals ?? bindingOf(ctx).evals };
  const prevOk = prev !== undefined && transitionAllowed(def, rec.state, prev, evalCtx);
  const nextOk = next !== undefined && transitionAllowed(def, rec.state, next, evalCtx);
  const actions = def.steps[rec.state] ?? [];
  const proc = ctx.getSession().process;
  lastRunKey.set(ctx.session.id, affordanceKey(ctx, def, rec.state, checks));
  ctx.setBanner({
    level: 'info',
    message: `${def.title} · ${rec.state}`,
    // what this state is for — lighter text, ellipsized, full text on hover
    detail: def.descriptions?.[rec.state],
    // stays while the session is bound — only axn-workflow stop clears it
    dismissible: false,
    // chevrons lead the state name so its length doesn't shift them;
    // edge/disallowed moves render disabled instead of disappearing
    actions: [
      {
        id: 'prev',
        icon: 'chevron-left' as const,
        title: prevOk ? `move to ${prev}` : 'no previous state',
        disabled: !prevOk,
      },
      {
        id: 'next',
        icon: 'chevron-right' as const,
        title: nextOk ? `move to ${next}` : 'no next state',
        disabled: !nextOk,
      },
    ],
    trailingActions: [
      ...actions.map((action) => {
        const info = actionRunInfo(action, proc, rec.state);
        const check = checks[checkKey(rec.state, action.name)];
        return {
          id: `run:${action.name}`,
          icon: 'play' as const,
          label: `${info.label}${checkBadge(check)}`,
          title: check ? `${info.tip} — last run: ${checkTip(check)}` : info.tip,
          disabled: info.kind === 'blocked',
        };
      }),
      { id: 'pipeline', label: 'pipeline', title: 'open the pipeline view' },
    ],
  });
  mirrorInstance(ctx, def, rec);
  // A fresh entry re-evaluates `when:` edges — vars set while in the
  // previous state (or a cross-state check reference) can chain moves.
  if (opts?.freshEntry) evaluateGates(ctx, def);
}

/** Re-render the banner without touching the state — e.g. a check result landed. */
function refreshBanner(ctx: Ctx, def: WorkflowDef): void {
  const bound = bindingOf(ctx);
  if (!bound.state) return;
  showState(ctx, def, {
    workflow: def.id,
    state: bound.state,
    updated: bound.updated ?? Date.now(),
    history: bound.history ?? [],
  });
}

/**
 * Persist an eval result. Reads the live binding like `recordCheck` so two
 * results resolving back-to-back can't clobber each other.
 */
function recordEval(ctx: Ctx, def: WorkflowDef, state: string, name: string, rec: EvalRecord): void {
  const evals = { ...(bindingOf(ctx).evals ?? {}) };
  evals[checkKey(state, name)] = rec;
  writeBinding(ctx, { evals });
  // An eval landing can satisfy a `when: { eval }` edge — same self-driving
  // channel as a check or var landing.
  evaluateGates(ctx, def);
}

/**
 * Persist a command action's result and refresh the banner badge. Reads the
 * live binding so two checks resolving back-to-back can't clobber each other.
 * `running` arms the action's `timeout`; every resolved check then drives
 * the pipeline — retry/on-fail first, `when:` edges after. An action
 * declaring `eval:` mirrors its settled result into `evals` for the
 * `when: { eval }` transition gates; every settle event feeds autopilot.
 */
function recordCheck(
  ctx: Ctx,
  def: WorkflowDef,
  state: string,
  name: string,
  check: ActionCheck,
): void {
  dropCheckTimer(checkTimerKey(ctx.session.id, state, name));
  const checks = { ...(bindingOf(ctx).checks ?? {}) };
  const key = checkKey(state, name);
  // Resolution records from exec/marker/sub-shell channels don't carry
  // `attempts` — keep the count a `running` retry record set, or the retry
  // budget would reset to 1 and loop forever.
  checks[key] = { ...check, attempts: check.attempts ?? checks[key]?.attempts };
  writeBinding(ctx, { checks });
  const action = findAction(def, state, name);
  if (action?.eval && check.status !== 'running') {
    recordEval(ctx, def, state, action.eval, {
      verdict: check.status === 'failed' ? 'fail' : 'pass',
      score: check.status === 'failed' ? 0 : 1,
      at: check.at,
      message: check.message,
    });
  }
  refreshBanner(ctx, def);
  if (check.status === 'running') armCheckTimeout(ctx, def, state, name);
  void afterCheck(ctx, def, state, name, checks[key]).catch((e) =>
    axnLog('warn', 'dev-workflow', `afterCheck '${state}:${name}' failed: ${String(e)}`),
  );
  maybeAutopilot(ctx, def);
}

/**
 * Persist one workflow var (a `kind: mr` value expands into its `<key>_*`
 * companions via expandVars) and keep the kanban card's mirrored copy in
 * sync without a state transition.
 */
function setVar(ctx: Ctx, def: WorkflowDef, key: string, value: string): void {
  const vars = { ...(bindingOf(ctx).vars ?? {}), ...expandVars(def, { [key]: value }) };
  writeBinding(ctx, { vars });
  const instances = {
    ...(((ctx.appState as { instances?: Record<string, WorkflowInstance> } | undefined)
      ?.instances) ?? {}),
  };
  const inst = instances[ctx.session.id];
  if (inst) {
    instances[ctx.session.id] = { ...inst, vars };
    ctx.updateAppState({ instances });
  }
  // A var landing can satisfy a `when:` edge — e.g. an agent reporting
  // `axn-workflow-var: verdict approve` with `when: {var: verdict, equals: approve}`.
  evaluateGates(ctx, def);
}

function clearBinding(ctx: Ctx): void {
  writeBinding(ctx, {
    workflow: undefined,
    state: undefined,
    updated: undefined,
    history: undefined,
    checks: undefined,
    evals: undefined,
    autopilot: undefined,
    vars: undefined,
    token: undefined,
  });
  ctx.setBanner(null);
  ctx.setAttention(null);
  unmirrorInstance(ctx);
  lastRunKey.delete(ctx.session.id);
  autoMoving.delete(ctx.session.id);
  autoMoveTrail.delete(ctx.session.id);
  clearCheckTimers(ctx.session.id);
}

// ---------------------------------------------------------------------------
// Step launch
// ---------------------------------------------------------------------------

function actionEnv(ctx: Ctx, def: WorkflowDef, action: WorkflowAction, state: string): string {
  return envPrefix({
    ...(bindingOf(ctx).vars ?? {}),
    // namespaced built-ins always win — a user var can't spoof them
    axn_workflow: def.id,
    axn_state: state,
    axn_action: action.name,
    axn_workflow_token: bindingOf(ctx).token ?? '',
  });
}

async function actionVars(
  ctx: Ctx,
  def: WorkflowDef,
  action: WorkflowAction,
  state: string,
): Promise<Record<string, string>> {
  const cwd = (await ctx.getCwd().catch(() => null)) ?? ctx.getSession().cwd ?? '';
  return {
    // user vars first — built-ins win name collisions
    ...(bindingOf(ctx).vars ?? {}),
    state,
    workflow: def.id,
    action: action.name,
    workflow_token: bindingOf(ctx).token ?? '',
    cwd,
    tracking: (await stateFilePath(ctx, def)) ?? '',
    model: resolveAgentSpec(action.agent).model ?? '',
    promptFile: actionPromptSource(action).promptFile
      ? `${(await trackingBase(ctx))?.replace(/\/+$/, '') ?? ''}/${actionPromptSource(action).promptFile}`
      : '',
  };
}

/** Compact display for a var value — MR/PR urls collapse to `!N`/`#N` chips. */
export function varChipFor(
  value: string,
): { label: string; href?: string; tip: string } | undefined {
  const v = value.trim();
  const ref = parseMrRef(v);
  if (ref?.iid) {
    const host = ref.host ? `${ref.host} ` : '';
    return {
      label: `${v.includes('/pull/') ? '#' : '!'}${ref.iid}`,
      href: ref.url,
      tip: ref.url ?? `${host}${v}`,
    };
  }
  if (/^https?:\/\/\S+$/.test(v)) {
    const bare = v.replace(/^https?:\/\//, '');
    const label = bare.length > 32 ? `${bare.slice(0, 16)}…${bare.slice(-12)}` : bare;
    return { label, href: v, tip: v };
  }
  return undefined;
}

export async function actionPrompt(
  ctx: Ctx,
  action: WorkflowAction,
  vars: Record<string, string>,
): Promise<string | undefined> {
  const src = actionPromptSource(action);
  const raw =
    src.prompt ??
    (src.promptFile
      ? await ctx.readFile(src.promptFile, await trackingBase(ctx)).catch(() => undefined)
      : undefined);
  return raw ? renderTemplate(raw, vars) : raw;
}

async function actionCommand(
  ctx: Ctx,
  def: WorkflowDef,
  action: WorkflowAction,
  state: string,
): Promise<string | undefined> {
  const vars = await actionVars(ctx, def, action, state);
  const prompt = await actionPrompt(ctx, action, vars);
  if (action.command) {
    return renderCommandTemplate(
      action.command,
      { ...vars, prompt: prompt ? promptArg(prompt) : '' },
      ['prompt'],
    );
  }
  if (action.agent) {
    const spec = resolveAgentSpec(action.agent);
    return agentLaunchLine(spec.cli ?? 'devin', spec, prompt, ctx, vars.cwd);
  }
  return undefined;
}

/**
 * The typed line for a `run-in: shell` action. Command actions get a
 * reporter trailer that captures the exit code and prints a whole-line
 * `axn-workflow-check[<token>]:` marker — the plugin's onOutput scans it back into
 * the checks record. The leading `\n` guarantees the marker starts a fresh
 * line even when the command's output lacked a trailing newline.
 */
export function shellLine(action: WorkflowAction, state: string, cmd: string, token: string): string {
  if (!action.command) return cmd;
  return `${cmd}; rc=$?; printf '\\naxn-workflow-check[%s]: %s:%s %d\\n' ${shellWord(token)} ${shellWord(state)} ${shellWord(action.name)} "$rc"`;
}

export interface ActionRunInfo {
  /** 'launch' types the command, 'prompt' injects into the running agent, 'blocked' refuses. */
  kind: 'launch' | 'prompt' | 'blocked';
  /** Tooltip text — the reason when blocked, the action description otherwise. */
  tip: string;
  label: string;
}

/**
 * Resolve an action's agent spec against the persona registry: `profile`
 * names an `agents.personas` entry, inline `cli`/`model`/`args` override
 * its values, and an unresolved profile falls back to `cli: <name>` so a
 * bare `agent: claude` keeps working with no personas configured.
 */
export function resolveAgentSpec(spec: WorkflowAgentSpec | undefined): WorkflowAgentSpec {
  if (!spec) return {};
  const persona = spec.profile ? resolvePersona(spec.profile) : undefined;
  return {
    cli: spec.cli ?? persona?.cli ?? spec.profile,
    model: spec.model ?? persona?.model,
    args: spec.args ?? persona?.args,
    instructions: spec.instructions ?? persona?.instructions,
    instructionsFile: spec.instructionsFile ?? persona?.instructionsFile,
    profile: spec.profile,
  };
}

/** The action's prompt fields with persona defaults applied underneath. */
function actionPromptSource(action: WorkflowAction): {
  prompt?: string;
  promptFile?: string;
} {
  const persona = action.agent?.profile ? resolvePersona(action.agent.profile) : undefined;
  return {
    prompt: action.prompt ?? persona?.prompt,
    promptFile: action.promptFile ?? persona?.promptFile,
  };
}

/**
 * Display label for an action — the name, or for the anonymous sugar form
 * `Run <agent>` (persona name, else cli) so several agent steps stay
 * distinguishable.
 */
export function actionLabel(action: WorkflowAction): string {
  if (action.name !== ANONYMOUS_ACTION) return action.name;
  if (!action.agent) return 'Run step';
  return `Run ${action.agent.profile ?? action.agent.cli ?? 'agent'}`;
}

/**
 * What the Run action would do for an action given the session's foreground
 * process. `sub-shell`/`headless` actions never touch the main PTY so they
 * are always launchable; `shell` actions need a free prompt — except when
 * the running process IS the action's agent, where the prompt can be handed
 * to it directly (queued as its next input). Anything else blocks the
 * button.
 */
export function actionRunInfo(
  action: WorkflowAction,
  process: string | undefined,
  state: string,
): ActionRunInfo {
  const label = actionLabel(action);
  // A declared step description leads the tooltip; the mechanics follow.
  const tip = (mechanics: string) =>
    action.description ? `${action.description}\n${mechanics}` : mechanics;
  if ((action.runIn ?? 'shell') !== 'shell' || !process) {
    return { kind: 'launch', label, tip: tip(`run '${action.name}' in state '${state}'`) };
  }
  const cli = action.agent
    ? (resolveAgentSpec(action.agent).cli ?? 'devin').toLowerCase()
    : undefined;
  if (cli && process.toLowerCase() === cli) {
    const src = actionPromptSource(action);
    if (!src.prompt && !src.promptFile) {
      return {
        kind: 'blocked',
        label,
        tip: tip(`'${process}' is running — '${action.name}' has no prompt to send`),
      };
    }
    return {
      kind: 'prompt',
      label,
      tip: tip(`send '${action.name}'s prompt to the running '${process}'`),
    };
  }
  return {
    kind: 'blocked',
    label,
    tip: tip(`'${process}' is running — stop it to run '${action.name}'`),
  };
}

/**
 * Key identifying the current banner Run affordances — per-action
 * eligibility plus check status. Compared in onOutput so a
 * foreground-process change or a landing check result re-renders the banner
 * without waiting for the next transition.
 */
function affordanceKey(ctx: Ctx, def: WorkflowDef, state: string, checks?: Record<string, ActionCheck>): string {
  const actions = def.steps[state] ?? [];
  if (actions.length === 0) return 'none';
  const checksMap = checks ?? bindingOf(ctx).checks ?? {};
  const proc = ctx.getSession().process;
  return actions
    .map(
      (a) =>
        `${a.name}:${actionRunInfo(a, proc, state).kind}:${checksMap[checkKey(state, a.name)]?.status ?? '-'}`,
    )
    .join('|');
}

/**
 * Sub-shell tabs running a command check — tab id → the check to record on
 * exit. Kept after the first exit so Enter re-runs keep updating the badge;
 * pruned with the session.
 */
const pendingChecks = new Map<string, { sessionId: string; state: string; name: string }>();

export { bracketedPaste };

/**
 * Execute the Run action for one named action. `shell` actions type the
 * launch command at a free prompt; when the action's agent already owns the
 * terminal the prompt is injected via bracketed paste + CR (a busy agent
 * queues it, an idle one runs it immediately). A foreign foreground process
 * refuses — the button is disabled in the UI, this is the click-path guard.
 * `sub-shell`/`headless` dispatch regardless. Never interrupts a running
 * process. Command actions record a `running` check first and resolve it to
 * ok/failed via the exit-code channel for their run-in (output marker for
 * shell, exec result for headless, subshell-exited for sub-shell).
 * Returns whether the launch actually happened — the `retry` path turns a
 * refused relaunch back into a failed check.
 */
async function runAction(
  ctx: Ctx,
  def: WorkflowDef,
  state: string,
  action: WorkflowAction,
): Promise<boolean> {
  const mode = action.runIn ?? 'shell';
  // A launcher's refusal (an unreadable instructions file) throws —
  // surface it on the session instead of
  // failing silently behind a spinner.
  const cmd = await actionCommand(ctx, def, action, state).catch((e) => {
    const msg = String(e instanceof Error ? e.message : e).split('\n')[0].slice(0, 300);
    ctx.setAttention({ level: 'warning', message: msg });
    axnLog('warn', 'dev-workflow', `action '${action.name}' could not build its command: ${msg}`);
    return undefined;
  });
  if (!cmd) return false;
  const cwd = (await ctx.getCwd().catch(() => null)) ?? ctx.getSession().cwd;
  // workflow vars ride the process env: `MR=… axn_state=… <cmd>` — applies to
  // the launched command only (`A=1 cmd; trailer` binds to `cmd`)
  const env = actionEnv(ctx, def, action, state);
  if (mode === 'sub-shell') {
    // Command checks run one-shot so the tab's exit code IS the check result
    // (no `exec $SHELL -l` continuation); agent runs keep the shell after the
    // seed exits, and `agent` marks the tab so re-spawns resume the agent.
    const seed = action.command ? `${env}${cmd}` : `${env}${cmd}; exec "\${SHELL:-sh}" -l`;
    // Resolve the persona so `agent: <profile>` marks the tab too —
    // resumable agent CLIs only (`normalizeReviewAgent`).
    const agent = action.agent
      ? (normalizeReviewAgent(resolveAgentSpec(action.agent).cli) ?? undefined)
      : undefined;
    const label =
      action.name === ANONYMOUS_ACTION ? `${def.id}:${state}` : `${def.id}:${action.name}`;
    const tabId = ctx.openSubShell(seed, cwd, label, agent);
    if (action.command) {
      if (tabId) {
        pendingChecks.set(tabId, { sessionId: ctx.session.id, state, name: action.name });
        recordCheck(ctx, def, state, action.name, { status: 'running', at: Date.now() });
      } else {
        recordCheck(ctx, def, state, action.name, {
          status: 'failed',
          at: Date.now(),
          message: 'could not open sub-shell',
        });
      }
    }
    return tabId != null;
  }
  if (mode === 'headless') {
    if (action.command) {
      recordCheck(ctx, def, state, action.name, { status: 'running', at: Date.now() });
    }
    void ctx
      .exec(`${env}${cmd}`, cwd)
      .then(() => {
        if (action.command) {
          recordCheck(ctx, def, state, action.name, { status: 'ok', rc: 0, at: Date.now() });
        }
      })
      .catch((e) => {
        if (action.command) {
          recordCheck(ctx, def, state, action.name, {
            status: 'failed',
            at: Date.now(),
            message: String(e).split('\n')[0].slice(0, 300),
          });
        }
        axnLog('warn', 'dev-workflow', `headless action '${action.name}' failed: ${String(e)}`);
      });
    return true;
  }
  // `axn-*` commands are pure command-line dispatch — they never type into
  // the PTY, so the foreign-process/free-prompt gate doesn't apply to them
  // (and `session.process` can transiently report the shell itself during
  // startup — `run 'x' refused: 'zsh' is running`).
  const isAxn = /^\s*axn-\S*(?:\s|$)/.test(cmd);
  const process = ctx.getSession().process;
  const info = actionRunInfo(action, process, state);
  if (!isAxn && info.kind === 'blocked') {
    axnLog('warn', 'dev-workflow', `run '${action.name}' refused: ${info.tip}`);
    return false;
  }
  if (!isAxn && info.kind === 'prompt') {
    const prompt = await actionPrompt(ctx, action, await actionVars(ctx, def, action, state));
    if (!prompt) {
      axnLog('warn', 'dev-workflow', `run '${action.name}': no prompt to send to '${process}'`);
      return false;
    }
    return ctx.writeToSession(`${bracketedPaste(prompt)}\r`).then(() => true).catch(() => false);
  }
  try {
    // `axn-*` hidden/plugin commands are intercepted at the input line, so a
    // raw `writeToSession` would deliver them to the shell verbatim
    // (`axn-git` → `command not found`). Dispatch them the way a typed line
    // is handled instead: a string result is a replacement shell command
    // (runs with the check trailer for a real rc), `false` was fully
    // handled, `undefined` falls through to the shell as-is.
    let line = cmd;
    if (isAxn && ctx.runCommand) {
      const resolved = await ctx.runCommand(cmd.trim());
      if (resolved === false) {
        if (action.command) {
          recordCheck(ctx, def, state, action.name, { status: 'done', at: Date.now() });
        }
        return true;
      }
      if (typeof resolved === 'string') line = resolved;
    }
    await ctx.writeToSession(`${env}${shellLine(action, state, line, bindingOf(ctx).token ?? '')}\r`);
    if (action.command) {
      recordCheck(ctx, def, state, action.name, { status: 'running', at: Date.now() });
    }
    return true;
  } catch {
    // backend write failed — no marker will arrive either
    return false;
  }
}

/**
 * Launch an action and give it a check channel: a non-command action
 * (agent/prompt — nothing reports its exit) gets a `running` record on a
 * successful launch, so `timeout` watches it like a command check —
 * settling is the session moving on, expiry routes through
 * retry/`on-fail`/`when: {status: failed}` like any other failure.
 */
async function launchAction(
  ctx: Ctx,
  def: WorkflowDef,
  state: string,
  action: WorkflowAction,
): Promise<boolean> {
  const ok = await runAction(ctx, def, state, action);
  if (ok && !action.command) {
    recordCheck(ctx, def, state, action.name, { status: 'running', at: Date.now() });
  }
  return ok;
}

/** Resolve an action of `state` by name; `undefined` arg picks the sole action. */
function findAction(
  def: WorkflowDef,
  state: string,
  name: string | undefined,
): WorkflowAction | undefined {
  const actions = def.steps[state] ?? [];
  if (name === undefined || name === '') return actions.length === 1 ? actions[0] : undefined;
  return actions.find((a) => a.name === name);
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Sessions with an auto-advance move in flight — re-entrancy guard. */
const autoMoving = new Set<string>();
/**
 * Auto-advance trail per session — the loop guard. Every auto move
 * appends its target; any non-auto move clears it. Two guards:
 *  - cycle: the trail's tail repeating one segment 3+ times back-to-back
 *    (`a → b → a → b → a → b` is a ping-pong, not progress) — catches
 *    loops of any length without bounding linear pipelines;
 *  - backstop: the trail exceeding the workflow's `maxAutoMoves`
 *    (default 40) — bounds even a non-repeating wander.
 */
const autoMoveTrail = new Map<string, string[]>();
const AUTO_MOVE_CAP_DEFAULT = 40;
const CYCLE_REPEAT_MIN = 3;

/** Whether the trail's tail is `CYCLE_REPEAT_MIN` consecutive repeats of one segment. */
function trailCycles(trail: string[]): boolean {
  for (let len = 1; len * CYCLE_REPEAT_MIN <= trail.length; len++) {
    const seg = trail.slice(trail.length - len).join(' ');
    let repeats = 1;
    for (let i = trail.length - 2 * len; i >= 0 && repeats < CYCLE_REPEAT_MIN; i -= len) {
      if (trail.slice(i, i + len).join(' ') !== seg) break;
      repeats++;
    }
    if (repeats >= CYCLE_REPEAT_MIN) return true;
  }
  return false;
}

/**
 * A self-driving move (`when:` edge or `on-fail` route) to `to` — not
 * gated by `transitions`, watched by the trail guards. `reason` goes to
 * the log so auto-advances stay explainable.
 */
function autoMoveTo(ctx: Ctx, def: WorkflowDef, to: string, reason: string): void {
  const trail = [...(autoMoveTrail.get(ctx.session.id) ?? []), to];
  const cap = def.maxAutoMoves ?? AUTO_MOVE_CAP_DEFAULT;
  const cyclic = trailCycles(trail);
  if (cyclic || trail.length > cap) {
    autoMoveTrail.delete(ctx.session.id);
    const why = cyclic ? 'a repeating cycle' : `over ${cap} consecutive auto-moves`;
    ctx.setAttention({
      level: 'warning',
      message: `'${def.id}' stopped auto-advancing — ${why} suggests a transitions loop`,
    });
    axnLog('warn', 'dev-workflow', `${ctx.session.id}: auto-advance loop suspected in '${def.id}'`);
    return;
  }
  autoMoveTrail.set(ctx.session.id, trail);
  autoMoving.add(ctx.session.id);
  axnLog('info', 'dev-workflow', `${ctx.session.id}: ${def.id} → ${to} (auto: ${reason})`);
  void transitionTo(ctx, def, to, { auto: true }).then((res) => {
    // showState clears the in-flight flag on success; on error nothing
    // rendered, so release it here.
    if (res.error) {
      autoMoving.delete(ctx.session.id);
      ctx.setAttention({ level: 'warning', message: res.error });
    }
  });
}

/**
 * Evaluate the current state's `when:` edges; move to the satisfied one.
 * Called after a check lands, after a var or eval changes, and on every
 * state entry — the self-driving part of the pipeline: edges without
 * `when` never fire on their own. More than one satisfied edge is
 * ambiguous — the pipeline holds and flags the session rather than
 * picking by declaration order (same rule as autopilot).
 */
function evaluateGates(ctx: Ctx, def: WorkflowDef): void {
  const bound = bindingOf(ctx);
  if (bound.workflow !== def.id || !bound.state) return;
  if (autoMoving.has(ctx.session.id)) return;
  const evalCtx = { checks: bound.checks, vars: bound.vars, evals: bound.evals };
  const open = (def.transitions?.[bound.state] ?? []).filter(
    (e) =>
      e.when &&
      e.to !== bound.state &&
      def.states.includes(e.to) &&
      conditionMet(e.when, bound.state!, evalCtx),
  );
  if (open.length > 1) {
    ctx.setAttention({
      level: 'warning',
      message: `'${def.id}': ${open.length} transitions out of '${bound.state}' are satisfied — pick one`,
    });
    axnLog(
      'warn',
      'dev-workflow',
      `${ctx.session.id}: ambiguous auto-advance in '${def.id}' at '${bound.state}' → ${open.map((e) => e.to).join(', ')}`,
    );
    return;
  }
  const edge = open[0];
  if (edge) autoMoveTo(ctx, def, edge.to, conditionText(edge.when!));
}

/**
 * Command-check timeout bookkeeping: `sessionId:state:name` → timer armed
 * when a check goes `running` for an action declaring `timeout`. Cleared
 * by the next recordCheck for the same key, by the state's freshEntry
 * sweep, and on close.
 */
const checkTimers = new Map<string, ReturnType<typeof setTimeout>>();

const checkTimerKey = (sessionId: string, state: string, name: string) =>
  `${sessionId}::${checkKey(state, name)}`;

function dropCheckTimer(key: string): void {
  const t = checkTimers.get(key);
  if (t !== undefined) {
    clearTimeout(t);
    checkTimers.delete(key);
  }
}

/** `statePrefix` like `qa:` clears every timer of that state; omitted = all of the session. */
function clearCheckTimers(sessionId: string, statePrefix = ''): void {
  const p = `${sessionId}::${statePrefix}`;
  for (const key of [...checkTimers.keys()]) if (key.startsWith(p)) dropCheckTimer(key);
}

/**
 * Arm the action's `timeout` on a `running` check. On expiry the check is
 * recorded `failed` — the process is not killed, only the bookkeeping
 * stops waiting (retry/on-fail/`when: {status: failed}` then apply).
 * `remaining` shortens the window — a check re-armed after an app restart
 * counts the time it already spent `running` (from `check.at`).
 */
function armCheckTimeout(
  ctx: Ctx,
  def: WorkflowDef,
  state: string,
  name: string,
  remaining?: number,
): void {
  const action = findAction(def, state, name);
  const secs = remaining ?? action?.timeout;
  if (!secs || secs <= 0) return;
  const key = checkTimerKey(ctx.session.id, state, name);
  dropCheckTimer(key);
  checkTimers.set(
    key,
    setTimeout(() => {
      checkTimers.delete(key);
      const cur = bindingOf(ctx).checks?.[checkKey(state, name)];
      if (cur?.status !== 'running') return;
      recordCheck(ctx, def, state, name, {
        status: 'failed',
        at: Date.now(),
        attempts: cur.attempts,
        message: `timed out after ${action?.timeout ?? secs}s`,
      });
    }, secs * 1000),
  );
}

/**
 * Post-check pipeline behaviour: on `failed`, `retry` relaunches the
 * action (up to `retry` extra attempts) and `on-fail` routes to its
 * declared state; then `when:` edges get their say. A retry's re-run
 * records `running` first so a `when: {status: failed}` edge can't fire
 * while the retry is still in flight.
 */
async function afterCheck(
  ctx: Ctx,
  def: WorkflowDef,
  state: string,
  name: string,
  check: ActionCheck,
): Promise<void> {
  // A check reported for a state the session already left gets recorded but
  // its retry/on-fail belong to that state — relaunching them now would run
  // stale work. `when:` edges still see it (cross-state check references).
  if (check.status === 'failed' && bindingOf(ctx).state === state) {
    const action = findAction(def, state, name);
    const attempts = check.attempts ?? 1;
    if (action && (action.command || action.agent) && attempts <= (action.retry ?? 0)) {
      recordCheck(ctx, def, state, name, {
        status: 'running',
        at: Date.now(),
        attempts: attempts + 1,
      });
      if (!(await launchAction(ctx, def, state, action))) {
        recordCheck(ctx, def, state, name, {
          status: 'failed',
          at: Date.now(),
          attempts: attempts + 1,
          message: `retry ${attempts + 1} could not launch`,
        });
      }
      return;
    }
    if (
      action?.onFail &&
      def.states.includes(action.onFail) &&
      action.onFail !== bindingOf(ctx).state
    ) {
      if (!autoMoving.has(ctx.session.id)) {
        autoMoveTo(ctx, def, action.onFail, `on-fail of '${state}:${name}'`);
      }
      return;
    }
  }
  evaluateGates(ctx, def);
}

interface TransitionResult {
  record?: WorkflowStateRecord;
  error?: string;
}

/**
 * Validate + persist a move to `target`, then update binding/banner/board
 * mirror and fire the entered state's `auto` actions ("on-enter" — command
 * steps re-run on every entry; agent steps too, so keep `auto` off them
 * unless a respawn-per-entry is really wanted). `waitForPrompt` delays the
 * actions until the session's first output — used by start paths where the
 * PTY may not have printed a prompt yet.
 */
async function transitionTo(
  ctx: Ctx,
  def: WorkflowDef,
  target: string,
  opts?: { waitForPrompt?: boolean; auto?: boolean },
): Promise<TransitionResult> {
  if (!def.states.includes(target)) {
    return { error: `unknown state '${target}' for workflow '${def.id}'` };
  }
  const bound = bindingOf(ctx);
  const from = bound.state;
  if (target === from) {
    return { error: `already in state '${target}'` };
  }
  // Auto-advances (`when:` edge fired / `on-fail` route) are the gate's own
  // machinery — they are not re-gated by `transitions`. A manual move
  // breaks the auto-advance chain: reset the loop counter.
  if (!opts?.auto) {
    const blocked = transitionBlock(def, from, target, {
      checks: bound.checks,
      vars: bound.vars,
      evals: bound.evals,
    });
    if (blocked) {
      return { error: `transition '${from}' → '${target}' ${blocked}` };
    }
    autoMoveTrail.delete(ctx.session.id);
  }
  const now = Date.now();
  const existing = (await readRecord(ctx, def)).record;
  const rec: WorkflowStateRecord = {
    workflow: def.id,
    state: target,
    updated: now,
    history: [...(existing?.history ?? []), { state: target, at: now }],
  };
  try {
    await writeRecord(ctx, def, rec);
  } catch (e) {
    return { error: `could not write state: ${String(e)}` };
  }
  showState(ctx, def, rec, { freshEntry: true });
  axnLog('info', 'dev-workflow', `${ctx.session.id}: ${def.id} → ${target}`);
  // A `when:` edge satisfied on entry already moved the session on —
  // firing this state's actions under the new state would run stale work.
  if (bindingOf(ctx).state === target) {
    runAutoActions(ctx, def, target, opts?.waitForPrompt === true);
    maybeAutopilot(ctx, def);
  }
  return { record: rec };
}

/**
 * Re-read the tracked state (file or store) and adopt it when it moved
 * externally — e.g. an agent wrote a new state into the repo file.
 * Invalid content flags the session instead of being applied.
 */
async function reconcile(ctx: Ctx): Promise<void> {
  const defs = workflowsOf(ctx);
  const bound = bindingOf(ctx);
  if (bound.workflow) {
    const def = defs.find((d) => d.id === bound.workflow);
    if (!def) {
      ctx.setAttention({ level: 'warning', message: `workflow '${bound.workflow}' not defined` });
      return;
    }
    const { record, invalid } = await readRecord(ctx, def);
    if (invalid) {
      ctx.setAttention({ level: 'warning', message: `invalid state file for '${def.id}'` });
      return;
    }
    ctx.setAttention(null);
    if (record && record.state !== bound.state) {
      const gated = gateBlock(def, bound.state, record.state, {
        checks: bound.checks,
        vars: bound.vars,
        evals: bound.evals,
      });
      if (gated) {
        ctx.setAttention({
          level: 'warning',
          message: `'${def.id}' file move to '${record.state}' refused — ${gated}`,
        });
      } else if (def.states.includes(record.state)) {
        showState(ctx, def, record, { freshEntry: true });
        // Same as the state marker: an agent-driven entry fires the entered
        // state's `auto` actions (skipped when a `when:` edge moved us on).
        if (bindingOf(ctx).state === record.state) {
          runAutoActions(ctx, def, record.state, false);
        }
      } else {
        ctx.setAttention({ level: 'warning', message: `'${def.id}' file holds unknown state '${record.state}'` });
      }
    }
    rearmRuntime(ctx, def);
    return;
  }
  // Unbound: adopt a state file that names a defined workflow.
  for (const def of defs) {
    if (!def.trackingFile) continue;
    const { record } = await readRecord(ctx, def);
    if (record?.workflow === def.id && def.states.includes(record.state)) {
      showState(ctx, def, record, { freshEntry: true });
      return;
    }
  }
}

/**
 * Re-arm in-memory runtime state a (re)bound session had before an app
 * restart — timers and in-flight flags don't survive it, the binding
 * does. A `running` check's `timeout` re-arms for its remaining window
 * (elapsed counted from `check.at`; expired checks fail now); an agent
 * action the autopilot marked `launched` without a check record gets a
 * `running` record so its watchdog supervises it again (expiry →
 * retry relaunches it). Then gates and a resumed autopilot get their say.
 */
function rearmRuntime(ctx: Ctx, def: WorkflowDef): void {
  const bound = bindingOf(ctx);
  if (bound.workflow !== def.id || !bound.state) return;
  const now = Date.now();
  for (const [key, check] of Object.entries(bound.checks ?? {})) {
    if (check.status !== 'running') continue;
    const colon = key.indexOf(':');
    const action = findAction(def, key.slice(0, colon), key.slice(colon + 1));
    const timeout = action?.timeout;
    if (!timeout) continue;
    const elapsed = (now - check.at) / 1000;
    if (elapsed >= timeout) {
      recordCheck(ctx, def, key.slice(0, colon), key.slice(colon + 1), {
        status: 'failed',
        at: now,
        attempts: check.attempts,
        message: `timed out after ${timeout}s`,
      });
    } else {
      armCheckTimeout(ctx, def, key.slice(0, colon), key.slice(colon + 1), timeout - elapsed);
    }
  }
  if (bound.autopilot) {
    for (const name of bound.autopilot.launched ?? []) {
      const action = findAction(def, bound.state, name);
      if (
        action &&
        !action.command &&
        bound.checks?.[checkKey(bound.state, name)] === undefined
      ) {
        recordCheck(ctx, def, bound.state, name, {
          status: 'running',
          at: now,
          message: 'resumed after restart',
        });
      }
    }
    maybeAutopilot(ctx, def);
  }
  evaluateGates(ctx, def);
}

const reconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
const RECONCILE_DELAY_MS = 800;

/**
 * Agent handoff without a tracking file: an agent prints a whole output line
 * `axn-workflow-state[<token>]: <state>` and the session adopts it — the file-free
 * equivalent of editing the state file. The whole-line anchor keeps prose
 * ("I will now emit axn-workflow-state[…]: impl") from triggering it; the
 * token keeps text that merely scrolls past (a hostile file being `cat`ed)
 * from triggering it. Like the
 * file channel, `transitions` does not gate this — interactive moves only.
 */
const STATE_MARKER = /^axn-workflow-state\[([A-Za-z0-9]+)\]:\s*([A-Za-z0-9_-]+)\s*$/;
/**
 * Check-result report: `axn-workflow-check[<token>]: <name> <rc>` or with an
 * explicit state `axn-workflow-check[<token>]: <state>:<name> <rc>` (shell-run actions emit
 * this form via their printf trailer so a check outliving a move still lands
 * under the right state). Agents may print the bare-name form to report a
 * check themselves — it resolves against the current state.
 */
const CHECK_MARKER =
  /^axn-workflow-check\[([A-Za-z0-9]+)\]:\s*([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)\s+(-?\d+)\s*$/;
/**
 * Agent-triggered action launch: `axn-workflow-run[<token>]: <name>` runs the named
 * action of the current state — the agent-side counterpart of the Run
 * button. `sub-shell`/`headless` actions dispatch regardless of the
 * foreground process; `shell` actions follow the same rules as the button
 * (send-prompt to the running agent cli, refused under a foreign process).
 */
const RUN_MARKER = /^axn-workflow-run\[([A-Za-z0-9]+)\]:\s*([A-Za-z0-9_-]+)\s*$/;
/**
 * Var write-back: `axn-workflow-var[<token>]: <key> <value>` lets a step or agent set
 * a workflow var from its output (e.g. a computed branch or verdict path).
 * `kind` derivation applies for declared vars; undeclared keys store
 * verbatim.
 */
const VAR_MARKER = /^axn-workflow-var\[([A-Za-z0-9]+)\]:\s*([A-Za-z0-9_-]+)\s+(.*)$/;
/**
 * Eval report: `axn-workflow-eval[<token>]: <name> <verdict> [<score>]` —
 * `<verdict>` is `pass`/`fail` or a bare score (recorded as a pass with
 * that score; `when: { min }` gates judge it), `<score>` an optional
 * trailing number. Evals feed `when: { eval }` transition gates.
 */
const EVAL_MARKER =
  /^axn-workflow-eval\[([A-Za-z0-9]+)\]:\s*([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?)\s+(\S+)(?:\s+(\d*\.?\d+))?\s*$/;
/** Any marker-shaped line, token or not — to log the ones that don't count. */
const ANY_MARKER = /^axn-workflow-(state|check|run|var|eval)\b/;

/** 16 hex chars from the platform CSPRNG. */
export function newWorkflowToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Per-session leftover of an output chunk that split a marker mid-line. */
const markerTails = new Map<string, string>();

/**
 * Last Run-action affordance rendered into the banner per session —
 * per-action `kind` + check status. Compared in onOutput so a
 * foreground-process change (agent started/finished) re-renders the banner's
 * buttons enabled/disabled without waiting for the next transition.
 */
const lastRunKey = new Map<string, string>();

/** Re-render the banner when the foreground process flips Run eligibility. */
function refreshRunAffordance(ctx: Ctx, def: WorkflowDef): void {
  const bound = bindingOf(ctx);
  if (!bound.state) return;
  const key = affordanceKey(ctx, def, bound.state);
  if (lastRunKey.get(ctx.session.id) === key) return;
  showState(ctx, def, {
    workflow: def.id,
    state: bound.state,
    updated: bound.updated ?? Date.now(),
    history: bound.history ?? [],
  });
}

/** Run a marker-requested action, flagging the session when the run-in can't fire. */
async function markerRun(ctx: Ctx, def: WorkflowDef, name: string): Promise<void> {
  const bound = bindingOf(ctx);
  if (!bound.state) return;
  const action = findAction(def, bound.state, name);
  if (!action) {
    axnLog(
      'warn',
      'dev-workflow',
      `run marker: no action '${name}' in state '${bound.state}'`,
    );
    return;
  }
  const info = actionRunInfo(action, ctx.getSession().process, bound.state);
  if (info.kind === 'blocked') {
    ctx.setAttention({
      level: 'warning',
      message: `agent requested '${name}' — ${info.tip}`,
    });
    axnLog('warn', 'dev-workflow', `run marker '${name}' refused: ${info.tip}`);
    return;
  }
  await launchAction(ctx, def, bound.state, action);
}

/**
 * A `axn-workflow-check[<token>]:` marker line. `key` is `<name>` (current state) or
 * `<state>:<name>` (explicit — the shell trailer's form).
 */
function recordCheckMarker(ctx: Ctx, def: WorkflowDef, key: string, rc: number): void {
  const colon = key.indexOf(':');
  const state = colon >= 0 ? key.slice(0, colon) : bindingOf(ctx).state;
  const name = colon >= 0 ? key.slice(colon + 1) : key;
  if (!state || !name) return;
  recordCheck(ctx, def, state, name, {
    status: rc === 0 ? 'ok' : 'failed',
    rc,
    at: Date.now(),
  });
}

/**
 * Scan output for the plugin's whole-line markers:
 * `axn-workflow-state[<token>]: <state>` (agent handoff — adopt the state),
 * `axn-workflow-check[<token>]: <name> <rc>` (check result report),
 * `axn-workflow-run[<token>]: <name>` (agent-requested action run) and
 * `axn-workflow-var[<token>]: <key> <value>`. Lines carrying no or another
 * binding's token are ignored.
 */
function scanMarkers(ctx: Ctx, def: WorkflowDef, text: string): boolean {
  const id = ctx.session.id;
  const lines = ((markerTails.get(id) ?? '') + text).split('\n');
  markerTails.set(id, lines.pop() ?? '');
  const token = bindingOf(ctx).token;
  for (const raw of lines) {
    const line = raw.trim();
    if (!ANY_MARKER.test(line)) continue;
    const marked = (m: RegExpExecArray | null) => (m && token && m[1] === token ? m : null);
    const sm = marked(STATE_MARKER.exec(line));
    if (sm) {
      const target = sm[2];
      const boundNow = bindingOf(ctx);
      if (!def.states.includes(target) || target === boundNow.state) continue;
      // A declared `when:` on the edge gates agent moves too — the agent
      // can't jump a gate by printing the marker early.
      const gated = gateBlock(def, boundNow.state, target, {
        checks: boundNow.checks,
        vars: boundNow.vars,
        evals: boundNow.evals,
      });
      if (gated) {
        axnLog('info', 'dev-workflow', `${id}: marker move to '${target}' refused — ${gated}`);
        ctx.setAttention({
          level: 'warning',
          message: `workflow move to '${target}' refused — ${gated}`,
        });
        continue;
      }
      const now = Date.now();
      const rec: WorkflowStateRecord = {
        workflow: def.id,
        state: target,
        updated: now,
        history: [...(bindingOf(ctx).history ?? []), { state: target, at: now }],
      };
      // mirror to tracking.file when configured — fire-and-forget
      void writeRecord(ctx, def, rec).catch((e) =>
        axnLog('warn', 'dev-workflow', `state mirror failed: ${String(e)}`),
      );
      showState(ctx, def, rec, { freshEntry: true });
      axnLog('info', 'dev-workflow', `${id}: ${def.id} → ${target} (output marker)`);
      // Agent-driven transition — an entry like any other, so the entered
      // state's `auto` actions fire (e.g. axn-focus back to the shell) —
      // unless an entry-time `when:` edge already moved the session on.
      if (bindingOf(ctx).state === target) {
        runAutoActions(ctx, def, target, false);
        maybeAutopilot(ctx, def);
      }
      return true;
    }
    const cm = marked(CHECK_MARKER.exec(line));
    if (cm) {
      recordCheckMarker(ctx, def, cm[2], parseInt(cm[3], 10));
      continue;
    }
    const em = marked(EVAL_MARKER.exec(line));
    if (em) {
      const key = em[2];
      const colon = key.indexOf(':');
      const state = colon >= 0 ? key.slice(0, colon) : bindingOf(ctx).state;
      const name = colon >= 0 ? key.slice(colon + 1) : key;
      if (!state || !name) continue;
      const verdict = em[3];
      const numeric = /^\d*\.?\d+$/.test(verdict);
      recordEval(ctx, def, state, name, {
        verdict: !numeric && verdict === 'fail' ? 'fail' : 'pass',
        score: numeric ? parseFloat(verdict) : em[4] !== undefined ? parseFloat(em[4]) : undefined,
        at: Date.now(),
      });
      maybeAutopilot(ctx, def);
      continue;
    }
    const rm = marked(RUN_MARKER.exec(line));
    if (rm) {
      void markerRun(ctx, def, rm[2]).catch((e) =>
        axnLog('warn', 'dev-workflow', `run marker '${rm[2]}' failed: ${String(e)}`),
      );
      continue;
    }
    const vm = marked(VAR_MARKER.exec(line));
    if (vm && vm[3] !== undefined) {
      setVar(ctx, def, vm[2], vm[3].trim());
      continue;
    }
    axnLog('info', 'dev-workflow', `${id}: ignored marker without this binding's token`);
  }
  return false;
}

function scheduleReconcile(ctx: Ctx): void {
  const id = ctx.session.id;
  if (reconcileTimers.has(id)) return;
  reconcileTimers.set(
    id,
    setTimeout(() => {
      reconcileTimers.delete(id);
      void reconcile(ctx).catch((e) =>
        axnLog('warn', 'dev-workflow', `reconcile failed for ${id}: ${String(e)}`),
      );
    }, RECONCILE_DELAY_MS),
  );
}

// ---------------------------------------------------------------------------
// Commands + menu items
// ---------------------------------------------------------------------------

const echo = (msg: string) => echoReply(msg);

/** Shell-ish tokenizer for command args — honours single/double quotes. */
export { shellTokens };

/**
 * Parse `axn-workflow start <wf>` trailing args into var values: `key=value`
 * pairs set by name (keys camelized), bare tokens fill declared vars in
 * declaration order — `axn-workflow start mr-review <mr-url>` lands in the
 * first declared var.
 */
export function parseStartVars(
  def: WorkflowDef,
  rest: string,
): { vars: Record<string, string>; error?: string } {
  const vars: Record<string, string> = {};
  const positional: string[] = [];
  for (const t of shellTokens(rest)) {
    const eq = t.indexOf('=');
    if (eq > 0) vars[camelKey(t.slice(0, eq))] = t.slice(eq + 1);
    else positional.push(t);
  }
  const unfilled = (def.vars ?? []).filter((s) => vars[s.key] === undefined);
  positional.forEach((v, i) => {
    const spec = unfilled[i];
    if (spec) vars[spec.key] = v;
  });
  if (positional.length > unfilled.length) {
    const extra = positional.slice(unfilled.length).join(' ');
    return { vars, error: `unexpected argument${unfilled.length === 0 ? 's' : ''} '${extra}' — no declared var for it` };
  }
  return { vars };
}

/** Missing `required` vars after start args — usage text names them. */
function missingRequiredVars(def: WorkflowDef, vars: Record<string, string>): string[] {
  return (def.vars ?? [])
    .filter((s) => s.required && !(vars[s.key] ?? '').trim())
    .map((s) => s.key);
}

function findWorkflow(ctx: Ctx, arg: string | undefined): WorkflowDef | undefined {
  const defs = workflowsOf(ctx);
  if (!arg) return defs.length === 1 ? defs[0] : undefined;
  const clean = arg.replace(/^["']+|["']+$/g, '');
  return defs.find((d) => d.id === clean || d.title === clean);
}

function findBound(ctx: Ctx): WorkflowDef | undefined {
  const bound = bindingOf(ctx);
  return bound.workflow
    ? workflowsOf(ctx).find((d) => d.id === bound.workflow)
    : undefined;
}

/**
 * Sessions with a transition in flight — interactive moves serialize per
 * session so a double-click (or a re-dispatched synthetic click landing on
 * the re-rendered card) can't ping-pong the state file.
 */
const moveInFlight = new Set<string>();

/**
 * Menu/board/banner path: transition + the entered state's `auto` actions
 * (the on-enter hook — e.g. `axn-focus`); non-auto steps still start via the
 * explicit Run action (card/banner button).
 */
function menuMove(ctx: Ctx, def: WorkflowDef, state: string): void {
  if (moveInFlight.has(ctx.session.id)) return;
  moveInFlight.add(ctx.session.id);
  void (async () => {
    const res = await transitionTo(ctx, def, state);
    if (res.error) {
      // not a banner — that slot shows the workflow state (non-dismissible)
      ctx.setAttention({ level: 'warning', message: res.error });
    }
  })()
    .catch((e) => axnLog('warn', 'dev-workflow', `move to '${state}' failed: ${String(e)}`))
    .finally(() => {
      moveInFlight.delete(ctx.session.id);
      // Landing is a settle event too — an autopilot that was held back by
      // the in-flight move continues from the entered state.
      maybeAutopilot(ctx, def);
    });
}

/**
 * Autopilot settle check — runs after every event that can move the
 * pipeline forward (a check or eval result landing, a transition landing).
 * While `binding.autopilot` is armed: launch the current state's un-started
 * actions, wait on running checks, stop on a failure, and advance through
 * the single satisfied transition target. Agent (non-command) actions
 * settle by printing a state marker — the workflow stays put until then.
 * Multi-target states pick the branch whose eval gate passed; ambiguity
 * stops the run rather than guessing.
 */
function maybeAutopilot(ctx: Ctx, def: WorkflowDef): void {
  const bound = bindingOf(ctx);
  const ap = bound.autopilot;
  if (!ap || !bound.state || moveInFlight.has(ctx.session.id)) return;
  const state = bound.state;
  const stop = (message?: string) => {
    writeBinding(ctx, { autopilot: undefined });
    if (message) ctx.setAttention({ level: 'warning', message });
  };
  if (state === (ap.until ?? def.states[def.states.length - 1])) {
    stop();
    return;
  }
  const actions = def.steps[state] ?? [];
  const checks = bound.checks ?? {};
  const launched = new Set(ap.launched ?? []);
  const failed = actions.find((a) => checks[checkKey(state, a.name)]?.status === 'failed');
  if (failed) {
    stop(`autopilot stopped — '${actionLabel(failed)}' failed in '${state}'`);
    return;
  }
  // Launch what hasn't started, then wait for the settle events. `launched`
  // covers non-command actions (no check channel); command actions also
  // carry a check record once run.
  const unlaunched = actions.filter(
    (a) => !launched.has(a.name) && checks[checkKey(state, a.name)] === undefined,
  );
  if (unlaunched.length > 0) {
    writeBinding(ctx, {
      autopilot: { ...ap, launched: [...launched, ...unlaunched.map((a) => a.name)] },
    });
    for (const a of unlaunched) {
      // A refused/failed launch is a failure, not a pending wait — record
      // it so the failed-check branch (retry/on-fail/stop) sees it.
      void launchAction(ctx, def, state, a)
        .then((ok) => {
          if (!ok) {
            recordCheck(ctx, def, state, a.name, {
              status: 'failed',
              at: Date.now(),
              message: 'could not launch',
            });
          }
        })
        .catch((e) =>
          axnLog('warn', 'dev-workflow', `autopilot run '${a.name}' failed: ${String(e)}`),
        );
    }
    return;
  }
  const pending = actions.some(
    (a) =>
      checks[checkKey(state, a.name)]?.status === 'running' ||
      (!a.command && launched.has(a.name)),
  );
  if (pending) return;
  // XOR semantics: a satisfied eval gate wins; unconditioned targets are
  // the default branch taken only when no gate passed.
  const targets = transitionTargets(def, state);
  const gateCtx = { checks: bound.checks, vars: bound.vars, evals: bound.evals };
  const gated = targets.filter((t) => t.when && gateSatisfied(t.when, gateCtx, state));
  const open = gated.length > 0 ? gated : targets.filter((t) => !t.when);
  if (open.length === 0) {
    stop(
      targets.some((t) => t.when)
        ? `autopilot stopped — no transition out of '${state}' is open (eval gates unmet)`
        : undefined,
    );
    return;
  }
  if (open.length > 1) {
    stop(`autopilot stopped — '${state}' has ${open.length} open targets, pick one`);
    return;
  }
  menuMove(ctx, def, open[0].to);
}

/**
 * Attach to an already-tracked state instead of restarting — a session
 * (re)entering a workflow should continue where the tracking backend is.
 */
async function attachExisting(ctx: Ctx, def: WorkflowDef): Promise<string | undefined> {
  const { record, invalid } = await readRecord(ctx, def);
  if (invalid || !record || record.workflow !== def.id) return undefined;
  if (!def.states.includes(record.state)) return undefined;
  showState(ctx, def, record, { freshEntry: true });
  return record.state;
}

/**
 * Fire the `auto` actions of `state` — an "on-enter" hook: runs when the
 * workflow starts (start state) and on every later transition into a state,
 * whether the move came from a command, the board, or an agent's
 * `axn-workflow-state[<token>]:` marker. `waitForPrompt` (start paths) delays until
 * the session's first output so a `shell` action isn't typed before the
 * prompt exists; later entries fire immediately — the session is live.
 */
function runAutoActions(ctx: Ctx, def: WorkflowDef, state: string, waitForPrompt: boolean): void {
  const auto = (def.steps[state] ?? []).filter((a) => a.auto);
  if (auto.length === 0) return;
  const run = () => {
    for (const a of auto) {
      void launchAction(ctx, def, state, a).catch((e) =>
        axnLog('warn', 'dev-workflow', `auto action '${a.name}' failed: ${String(e)}`),
      );
    }
  };
  if (!waitForPrompt) {
    run();
    return;
  }
  void ctx
    .waitForSessionOutput(5000)
    .catch(() => {})
    .then(run);
}

function menuStart(ctx: Ctx, def: WorkflowDef): void {
  void (async () => {
    if ((await attachExisting(ctx, def)) !== undefined) return;
    const res = await transitionTo(ctx, def, def.start, { waitForPrompt: true });
    if (res.error) {
      ctx.setAttention({ level: 'warning', message: res.error });
    }
  })().catch((e) =>
    axnLog('warn', 'dev-workflow', `start '${def.id}' failed: ${String(e)}`),
  );
}

// ---------------------------------------------------------------------------
// MR review action — contributed onto glab-mr's MR rows via mrActions
// ---------------------------------------------------------------------------

/**
 * Worktree path → binding a freshly opened session should adopt. Staged by
 * `startMrReview` before `openSession` so `onSessionOpen` binds the review
 * session with the MR vars already in place.
 */
const pendingReviews = new Map<
  string,
  { workflow: string; vars: Record<string, string>; /** Start state; default `def.start`. */ state?: string }
>();

/**
 * The 'review' contribution rendered on MR rows in glab-mr: resolve the
 * session whose repo hosts the MR, fetch the merge/pull-request head ref
 * (GitLab `merge-requests/N/head`, GitHub `pull/N/head`), create a worktree
 * on the worktrees-plugin conventions (`axn-dev`-discoverable), open a
 * session there and bind this workflow with the MR vars pre-filled. The
 * originating session is never touched.
 */
/**
 * The open session whose repo hosts a review of `project` (any repo session
 * for a project-less ref). Several clones of one repo are common
 * (`ai-accelerator-1` … `-14`), so the order matters — the first match used to
 * win, which put every review off the same arbitrary clone:
 *   1. the session the click came from (`env.selectedSessionId`),
 *   2. a session whose `origin` is exactly the project,
 *   3. a session whose repo folder is named after the project,
 *   4. a session whose remote merely contains the project path.
 */
export function mrReviewSession(env: MrRowEnv, project: string | undefined): ShellSession | undefined {
  const projShort = project?.split('/').pop();
  const inProject = (s: ShellSession) =>
    project === undefined
      ? Boolean(s.repo?.root)
      : remoteMatchesProject(s.repo?.remote, project) ||
        (projShort !== undefined && Boolean(s.repo?.root.endsWith(`/${projShort}`))) ||
        Boolean(s.repo?.remote?.includes(project));
  const selected = env.sessions.find((s) => s.id === env.selectedSessionId);
  if (selected && inProject(selected)) return selected;
  if (project === undefined) return env.sessions.find(inProject);
  return (
    env.sessions.find((s) => remoteMatchesProject(s.repo?.remote, project)) ??
    env.sessions.find((s) => projShort !== undefined && s.repo?.root.endsWith(`/${projShort}`)) ??
    env.sessions.find((s) => s.repo?.remote?.includes(project))
  );
}

export async function startMrReview(
  mr: MrActionProps['mr'],
  def: WorkflowDef,
  env: MrRowEnv,
  workspaceId?: string,
  /** `focus() === false` opens the review session in the background (the user left the view). */
  focus?: () => boolean,
): Promise<string | undefined> {
  const ref = parseMrRef(mr.url);
  const project = mr.project ?? ref?.project;
  // A known project only accepts a session inside that project's repo —
  // falling back to any repo session would run the fetch (and possibly the
  // whole review) in the wrong repository: refs like merge-requests/N/head
  // can exist there too, and a missing target branch then fails with a
  // misleading 'couldn't find remote ref' error. The any-repo fallback is
  // for project-less refs (session MR rows, bare `!N`), where the repo is
  // implied by the session the row lives on.
  // Default: the project's best known clone, not whichever session was last
  // selected (that picked ai-accelerator-10 over the first clone). The git
  // work runs through any session — every command names the repo explicitly
  // with `git -C`. `clone: session` restores the clicking session's clone.
  let clone: RepoCheckout | undefined;
  if (def.clone !== 'session' && project && env.checkouts) {
    clone = checkoutsOf(await env.checkouts().catch(() => []), project)[0];
  }
  const sess = clone ? undefined : mrReviewSession(env, project);
  const api = sess ? env.apiFor(sess.id) : undefined;
  let root = sess?.repo?.root;
  let remote = sess?.repo?.remote;
  let host = root ? api : undefined;
  if (!root && project && env.checkouts) {
    // No session inside the repo (or `clone: session` found none): a local
    // clone known to repo discovery (repo-dir providers such as axn-dev +
    // the forge plugin's repo-roots).
    clone ??= checkoutsOf(await env.checkouts().catch(() => []), project)[0];
    host = env.sessions.map((s) => env.apiFor(s.id)).find(Boolean);
    if (clone && host) {
      root = clone.path;
      remote = clone.remote ?? undefined;
    }
  }
  if (!root || !host) {
    const msg = env.checkouts && project
      ? `review ${mr.reference} — no local clone of ${project}: no open session in it, and none under the plugin's repo roots or from repo providers such as axn-dev`
      : `review ${mr.reference} — no session inside ${project ?? 'the MR project'}'s repo`;
    env.sessions
      .map((s) => env.apiFor(s.id))
      .find(Boolean)
      ?.setAttention({ level: 'warning', message: msg });
    axnLog('warn', 'dev-workflow', `MR review: no repo checkout for ${project ?? mr.url}`);
    return msg;
  }
  // A session in a linked worktree reports that worktree as its root —
  // review worktrees always hang off the main checkout.
  root = await resolveMainCheckout(host, root);
  // Already reviewing this MR: its worktree has a session — go there
  // instead of opening a second one.
  const dir = normPath(worktreeDirFor(root, `mr-${mr.iid}`));
  const open = env.sessions.find((s) => normPath(s.repo?.root ?? s.cwd) === dir);
  if (open) {
    env.selectSession(open.id);
    return undefined;
  }
  return reviewMr(host, root, mr, def, workspaceId, remote, {}, focus);
}

/** The worktree that has `branch` checked out, from `git worktree list --porcelain`. */
export function worktreeHoldingBranch(porcelain: string, branch: string): string | undefined {
  let path: string | undefined;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
    else if (line.trim() === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/** How a review worktree gets its code — see `planReviewCheckout`. */
export type ReviewCheckoutPlan =
  | { kind: 'branch-new'; branch: string; conflict?: undefined }
  | { kind: 'branch-existing'; branch: string; conflict?: undefined }
  | { kind: 'head'; conflict?: { heldAt?: string; localTip: string } };

/**
 * Where a review worktree should check out the MR: its source branch when
 * that is safe — the branch's remote tip is the MR head (a fork's same-named
 * branch is not) and it is neither checked out elsewhere nor a differing
 * local branch (which must never be reset) — else the head commit on
 * `wt/mr-N`. `conflict` marks the fallback the user should be asked about:
 * the source branch exists but cannot be used; without a usable remote
 * branch (a fork MR, an unknown source) the head commit is simply the way.
 */
export function planReviewCheckout(i: {
  sourceBranch: string | undefined;
  headSha: string;
  originTip: string;
  localTip: string;
  heldAt: string | undefined;
}): ReviewCheckoutPlan {
  if (!i.sourceBranch || !i.headSha || i.originTip !== i.headSha) return { kind: 'head' };
  if (!i.localTip) return { kind: 'branch-new', branch: i.sourceBranch };
  if (!i.heldAt && i.localTip === i.headSha) return { kind: 'branch-existing', branch: i.sourceBranch };
  return { kind: 'head', conflict: { heldAt: i.heldAt, localTip: i.localTip } };
}

/**
 * Fetch the merge/pull-request head ref into a fresh worktree, open a
 * session there and stage the workflow binding (vars pre-filled) so
 * `onSessionOpen` adopts it. GitLab heads live under
 * `merge-requests/<iid>/head`, GitHub's under `pull/<iid>/head`; for a bare
 * ref see `reviewFetchRef` (`#45` → GitHub, `!123` → GitLab unless the
 * checkout is on GitHub).
 */
async function reviewMr(
  api: Ctx,
  root: string,
  mr: MrRef,
  def: WorkflowDef,
  workspaceId?: string,
  remote: string | undefined = api.session?.repo?.remote,
  /** Further start vars (`axn-workflow start <wf> <mr> key=value …`). */
  extraVars: Record<string, string> = {},
  /** Asked once the session is ready: false → open it without taking focus. */
  focus?: () => boolean,
): Promise<string | undefined> {
  const ref = parseMrRef(mr.url);
  const slug = `mr-${mr.iid}`;
  const dir = worktreeDirFor(root, slug);
  const fallbackBranch = worktreeBranchFor(slug);
  const sourceBranch = mr.sourceBranch?.trim() || undefined;
  const fetchRef = reviewFetchRef(ref, mr.iid, remote);
  const git = (args: string, cwd = root) => api.exec(`git -C ${shellQuote(cwd)} ${args}`, root);
  const sourceRefspec = sourceBranch
    ? `+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`
    : undefined;
  // The branch the session ends up on — the MR's source branch when it can
  // be checked out safely, else `wt/mr-N` on the head commit.
  let branch = fallbackBranch;
  try {
    // Fetch the target branch first and best-effort: `origin/<target>` is
    // only the compare base for the worktree's git tab (`axn-git
    // origin/<target>`), so a remote without it (renamed or deleted target,
    // a fork as origin) must not fail the review. It goes first so the
    // required MR-head fetch leaves FETCH_HEAD on the review head.
    if (mr.targetBranch) {
      await git(`fetch origin ${shellQuote(mr.targetBranch)}`).catch(() => {});
    }
    await git(`fetch origin ${shellQuote(fetchRef)}`);
    // The MR's head commit, read before any further fetch moves FETCH_HEAD.
    const headSha = (await git('rev-parse FETCH_HEAD').catch(() => '')).trim();
    // A verified hex sha (safe unquoted); FETCH_HEAD when it could not be read.
    const headRev = /^[0-9a-f]{7,64}$/.test(headSha) ? headSha : 'FETCH_HEAD';
    if ((await api.statPath(dir, root).catch(() => null))?.isDir) {
      // Re-review: the worktree/branch already exists — reuse it and
      // fast-forward it when the tree is clean (a dirty or diverged review
      // worktree stays as-is, with a warning).
      const inside = await git('rev-parse --is-inside-work-tree', dir)
        .then(() => true)
        .catch(() => false);
      if (!inside) return `${mr.reference}: ${dir} exists but is not a git worktree`;
      const upstream = (
        await git('rev-parse --abbrev-ref --symbolic-full-name @{upstream}', dir).catch(() => '')
      ).trim();
      let target = 'FETCH_HEAD';
      if (upstream.startsWith('origin/')) {
        // Tracks the source branch: refresh it and follow it, so a pull-like
        // update works even after the head moved on.
        const tracked = upstream.slice('origin/'.length);
        await git(`fetch origin ${shellQuote(`+refs/heads/${tracked}:refs/remotes/origin/${tracked}`)}`).catch(
          () => {},
        );
        target = upstream;
      }
      const moved = await git(`merge --ff-only ${target === 'FETCH_HEAD' ? target : shellQuote(target)}`, dir)
        .then(() => true)
        .catch(() => false);
      if (!moved) {
        api.setAttention({
          level: 'warning',
          message: `${mr.reference}: the review worktree could not be fast-forwarded to the MR's head (local changes or rewritten history) — it may be out of date`,
        });
      }
      branch = (await git('symbolic-ref --short -q HEAD', dir).catch(() => '')).trim() || fallbackBranch;
    } else {
      // The source branch, when it can be had: fetched, and its tip is the
      // MR head (a fork's same-named branch is not).
      // Only with a known head sha: the extra fetch moves FETCH_HEAD, which
      // the head-commit fallback would otherwise still rely on.
      let originTip = '';
      if (sourceRefspec && headRev !== 'FETCH_HEAD') {
        const fetched = await git(`fetch origin ${shellQuote(sourceRefspec)}`)
          .then(() => true)
          .catch(() => false);
        if (fetched) {
          originTip = (await git(`rev-parse --verify -q ${shellQuote(`refs/remotes/origin/${sourceBranch}`)}`).catch(() => '')).trim();
        }
      }
      const localTip = sourceBranch && originTip
        ? (await git(`rev-parse --verify -q ${shellQuote(`refs/heads/${sourceBranch}`)}`).catch(() => '')).trim()
        : '';
      const heldAt = sourceBranch && localTip
        ? worktreeHoldingBranch(await git('worktree list --porcelain').catch(() => ''), sourceBranch)
        : undefined;
      const plan = planReviewCheckout({ sourceBranch, headSha, originTip, localTip, heldAt });
      if (plan.conflict) {
        const why = plan.conflict.heldAt
          ? `The branch ${sourceBranch} is already checked out in ${plan.conflict.heldAt}.`
          : `Your local branch ${sourceBranch} is at ${plan.conflict.localTip.slice(0, 8)}, not at the MR's head ${headSha.slice(0, 8)}.`;
        const how = `The MR's head commit can be reviewed on a separate branch (${fallbackBranch}) that tracks origin/${sourceBranch}; the branch itself stays untouched.`;
        if (api.confirm) {
          const ok = await api.confirm({
            title: `Review ${mr.reference} on its head commit?`,
            message: `${why}\n\n${how}`,
            confirmLabel: 'Review head commit',
          });
          if (!ok) return `${mr.reference}: review cancelled`;
        } else {
          // No UI to ask in: the safe choice (never touches the user's branch).
          api.setAttention({ level: 'warning', message: `${why} Reviewing the head commit on ${fallbackBranch} instead.` });
        }
      }
      if (plan.kind === 'branch-new') {
        await git(
          `worktree add --track -b ${shellQuote(plan.branch)} ${shellQuote(dir)} ${shellQuote(`origin/${plan.branch}`)}`,
        );
        branch = plan.branch;
      } else if (plan.kind === 'branch-existing') {
        await git(`worktree add ${shellQuote(dir)} ${shellQuote(plan.branch)}`);
        // A pull should work: track the remote branch when the local one does not.
        await git(`branch --set-upstream-to=${shellQuote(`origin/${plan.branch}`)} ${shellQuote(plan.branch)}`).catch(
          () => {},
        );
        branch = plan.branch;
      } else {
        // `-B` re-creates `wt/mr-N` when a stale branch outlived its worktree.
        await git(`worktree add ${shellQuote(dir)} -B ${shellQuote(fallbackBranch)} ${headRev}`);
        // Known source branch at the same commit: let `git pull` work here too.
        if (sourceBranch && originTip && originTip === headSha) {
          await git(`branch --set-upstream-to=${shellQuote(`origin/${sourceBranch}`)} ${shellQuote(fallbackBranch)}`).catch(
            () => {},
          );
        }
      }
    }
  } catch (e) {
    const msg = `${mr.reference} worktree failed: ${String(e).split('\n')[0].slice(0, 200)}`;
    api.setAttention({ level: 'warning', message: msg });
    return msg;
  }
  const key = mrVarOf(def)?.key ?? def.vars?.[0]?.key ?? 'mr';
  const role = peekMrDetails(mr.url)?.role;
  const vars = expandVars(def, { ...extraVars, [key]: mr.url }, {
    [`${key}_title`]: mr.title,
    // your role on the MR (author | reviewer | other) — `{{mr_role}}`, MR_ROLE
    ...(role ? { [`${key}_role`]: role } : {}),
    ...(mr.sourceBranch ? { [`${key}_branch`]: mr.sourceBranch } : {}),
    ...(mr.targetBranch ? { [`${key}_target`]: mr.targetBranch } : {}),
    worktree: dir,
    branch,
  });
  pendingReviews.set(normPath(dir), { workflow: def.id, vars });
  axnLog(
    'info',
    'dev-workflow',
    `review staged: ${mr.reference} → ${dir} (workflow ${def.id}, workspace ${workspaceId ?? 'inherit'})`,
  );
  // Preparing takes a while; the user may have moved on meanwhile — then the
  // session joins the panel without pulling them out of what they are doing.
  api.openSession(dir, `${mr.reference} ${mr.title}`.trim().slice(0, 80), workspaceId, focus ? !focus() : false);
  return undefined;
}

/**
 * First workspace (panel order) belonging to the MR's project — scoped to
 * the repo via `defaultFolder`, or hosting a session whose repo matches.
 * Undefined when no workspace hosts the repo (caller falls back to a
 * workspace picker).
 */
export function mrWorkspace(env: MrRowEnv, mr: MrRef): Workspace | undefined {
  const project = mr.project ?? parseMrRef(mr.url)?.project;
  const short = project?.split('/').pop();
  if (!project) return undefined;
  return (env.workspaces ?? []).find(
    (ws) =>
      // A workspace scoped to the repo via defaultFolder is its home even
      // before any session there has been repo-probed.
      (short !== undefined &&
        normPath(ws.defaultFolder).split('/').pop() === short) ||
      env.sessions.some(
        (s) =>
          s.workspaceId === ws.id &&
          (s.repo?.remote?.includes(project) ||
            (short !== undefined && s.repo?.root.endsWith(`/${short}`))),
      ),
  );
}

/** Session-less environment `startTicket` needs from the board. */
export interface TicketStartEnv {
  sessions: ShellSession[];
  apiFor: (sessionId: string) => Ctx | undefined;
  selectSession: (sessionId: string) => void;
  settings: PluginSettings;
}

/**
 * Start a backlog ticket: pick a repo, reuse or create the ticket's
 * worktree (`prepareTicketWorktree` — `<parent>/worktrees/<repo>-<KEY>-<slug>`
 * on `wt/<KEY>-<slug>` off origin's default branch, or the one it already has), open a session there and stage the binding — the ticket var
 * filled, started in the state its tracker status enters at. A session
 * already open in that worktree is selected instead. Resolves an error
 * message, or undefined (also when the picker is dismissed).
 */
export async function startTicket(
  def: WorkflowDef,
  ticket: Ticket,
  env: TicketStartEnv,
): Promise<string | undefined> {
  const host = env.sessions.map((s) => env.apiFor(s.id)).find(Boolean);
  if (!host) return 'open any session first — it runs the git commands';
  const candidates = await ticketRepoCandidates(host, env.sessions, env.settings);
  if (candidates.length === 0) {
    return 'no local repo found — open a session in the repo, or set repo-roots on glab-mr/gh-pr';
  }
  const root = await pickFromList({
    title: `Start ${ticket.key} in…`,
    placeholder: 'Repository',
    items: candidates.map((p) => ({
      key: p,
      label: p.split('/').pop() ?? p,
      detail: p,
    })),
  });
  if (!root) return undefined;
  const wt = (env.settings.worktrees ?? {}) as { worktreeRoot?: string; nameAgent?: string };
  let dir: string;
  let branch: string;
  try {
    ({ dir, branch } = await prepareTicketWorktree(
      host,
      root,
      { key: ticket.key, summary: ticket.summary },
      { worktreeRoot: wt.worktreeRoot, nameAgent: wt.nameAgent },
    ));
  } catch (e) {
    return `${ticket.key} worktree failed: ${String(e).split('\n')[0].slice(0, 200)}`;
  }
  const open = env.sessions.find((s) => normPath(s.repo?.root ?? s.cwd) === normPath(dir));
  if (open) {
    env.selectSession(open.id);
    return undefined;
  }
  const varKey = def.tickets?.var ?? 'ticket';
  const vars = expandVars(def, { [varKey]: ticket.key }, {
    [`${varKey}_summary`]: ticket.summary,
    [`${varKey}_url`]: ticket.url,
    worktree: dir,
    branch,
  });
  const entry = ticketRange(def, ticket.status, ticket.statusCategory)?.entry;
  pendingReviews.set(normPath(dir), { workflow: def.id, vars, state: entry });
  axnLog('info', 'dev-workflow', `ticket staged: ${ticket.key} → ${dir} (workflow ${def.id}, state ${entry ?? def.start})`);
  host.openSession(dir, `${ticket.key} ${ticket.summary}`.trim().slice(0, 80));
  return undefined;
}

/** Tickets of `list` no instance of `def` is bound to yet. */
export function backlogTickets(
  def: WorkflowDef,
  tickets: Ticket[],
  instances: Record<string, WorkflowInstance>,
): Ticket[] {
  const varKey = def.tickets?.var ?? 'ticket';
  const bound = new Set(
    Object.values(instances)
      .filter((i) => i.workflow === def.id)
      .map((i) => i.vars?.[varKey]?.trim().toUpperCase())
      .filter(Boolean),
  );
  return tickets.filter((t) => !bound.has(t.key.toUpperCase()));
}

/**
 * What clicking 'review' should do: launch straight into the workspace the
 * click came from (the selected session's), else the workspace hosting the MR
 * repo (or, when the host has no workspaces to choose from, wherever the
 * session lands), or ask the user to pick one. Extracted so the branch is
 * unit-testable — a click that does none of these is a bug.
 */
export function mrReviewLaunch(
  env: MrRowEnv,
  mr: MrRef,
  def?: Pick<WorkflowDef, 'workspace'>,
): { kind: 'launch'; workspaceId?: string } | { kind: 'pick' } {
  const pinned = def?.workspace?.toLowerCase();
  const home = pinned && (env.workspaces ?? []).find((w) => w.name.trim().toLowerCase() === pinned);
  if (home) return { kind: 'launch', workspaceId: home.id };
  // The first workspace hosting the repo used to win, so reviews landed in
  // whichever workspace happened to hold some clone of it (VectorDB rather
  // than the one being worked in) — where nobody looked for them.
  const from = env.sessions.find((s) => s.id === env.selectedSessionId)?.workspaceId;
  if (from && (env.workspaces ?? []).some((w) => w.id === from)) {
    return { kind: 'launch', workspaceId: from };
  }
  const ws = mrWorkspace(env, mr);
  if (ws) return { kind: 'launch', workspaceId: ws.id };
  if ((env.workspaces ?? []).length === 0) return { kind: 'launch' };
  return { kind: 'pick' };
}

/**
 * Workflows that start from an MR row: those whose first `kind: mr` var is
 * *required* and whose `when` holds for `role` (your role on that MR;
 * undefined while unknown — then only workflows without a role condition).
 * A workflow that only records its MR later (an optional var, e.g. a
 * development flow that opens its own MR) gets no row button. Nothing is
 * offered unless a workflow in plugins.yaml declares it.
 */
export function mrStartWorkflows(
  settings: Record<string, unknown> | undefined,
  role?: MrRole,
): WorkflowDef[] {
  if (settings?.enabled !== true) return [];
  return parseWorkflows(settings).filter((d) => {
    const v = mrVarOf(d);
    return v?.required === true && mrConditionMet(v.when, role);
  });
}

/**
 * Provider registered with glab-mr — renders one button per workflow from
 * `mrStartWorkflows`, labelled with the workflow's title so several stay
 * distinguishable. Reads dev-workflow's settings through the
 * provider tree, so it honours live plugins.yaml edits and the plugin's
 * `enabled` flag without a session-bound ctx.
 */
/** Background-task key of `def`'s review of `mr` (one running launch per workflow and MR). */
const reviewTaskPrefix = (mr: MrRef) => `review:${mr.url}:`;
const reviewTaskKey = (def: WorkflowDef, mr: MrRef) => `${reviewTaskPrefix(mr)}${def.id}`;

function MrReviewButton({ mr, env }: MrActionProps) {
  const { pluginSettings } = usePluginSettings();
  const [pick, setPick] = useState<{ x: number; y: number; def: WorkflowDef } | null>(null);
  // Fetch + worktree + session spawn take seconds to minutes — without
  // feedback the button looks dead. The launch is a background task
  // (`backgroundTasks.ts`): it keeps running when the user leaves this view,
  // its busy / failed state lives in the store, not here (a view that mounts
  // again shows it), and it only takes focus on completion if the user is
  // still on the view it started from.
  const tasks = useBackgroundTasks();
  const taskOf = (def: WorkflowDef) => tasks.find((t) => t.key === reviewTaskKey(def, mr));
  const busyTask = tasks.find((t) => t.status === 'running' && t.key.startsWith(reviewTaskPrefix(mr)));
  const failedTask = tasks.find((t) => t.status === 'failed' && t.key.startsWith(reviewTaskPrefix(mr)));
  const busy = busyTask ? busyTask.key : null;
  const err = failedTask?.error ?? null;
  // A failure is shown in a modal — also one that happened while away.
  const [errOpen, setErrOpen] = useState(false);
  const [errSeen, setErrSeen] = useState<string | null>(null);
  useEffect(() => {
    if (failedTask?.error && failedTask.error !== errSeen) {
      setErrSeen(failedTask.error);
      setErrOpen(true);
    }
  }, [failedTask?.error, errSeen]);
  const backdropDown = useRef(false);
  // Closing the message marks the failure as seen — it must not pop up again when the view returns.
  const closeErr = () => {
    setErrOpen(false);
    if (failedTask) dismissBackgroundTask(failedTask.key);
  };
  useEffect(() => {
    if (!errOpen) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeErr();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [errOpen, failedTask?.key]);
  const settings = pluginSettings['dev-workflow'] as Record<string, unknown> | undefined;
  // Your role on this MR, from the forge plugin's cache (fetched once on a
  // miss) — workflows whose `when` needs a role wait until it is known.
  const details = useMrDetails(mr.url);
  const defs = mrStartWorkflows(settings, details?.role);
  if (defs.length === 0) return null;
  const workspaces = env.workspaces ?? [];
  const launch = (def: WorkflowDef, workspaceId?: string) => {
    setErrOpen(false);
    setErrSeen(null);
    dismissBackgroundTask(reviewTaskKey(def, mr));
    void runBackgroundTask({
      key: reviewTaskKey(def, mr),
      label: `${def.title} ${mr.reference}`,
      // A rejection (apiFor/openSession throwing, …) surfaces like a returned error.
      run: async ({ stillHere }) => {
        const e = await startMrReview(mr, def, env, workspaceId, stillHere);
        if (e) axnLog('warn', 'dev-workflow', `review ${mr.reference} failed: ${e}`);
        return e;
      },
    });
  };
  return (
    <>
      {defs.map((def) => (
        <button
          key={def.id}
          type="button"
          disabled={busy !== null}
          data-tip={
            taskOf(def)?.error ??
            `${def.title}: open a worktree session on ${mr.reference}`
          }
          aria-label={`${def.title} for ${mr.reference}`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const target = mrReviewLaunch(env, mr, def);
            if (target.kind === 'launch') {
              launch(def, target.workspaceId);
            } else {
              setPick({ x: e.clientX, y: e.clientY, def });
            }
          }}
          className="flex shrink-0 items-center gap-1 rounded border border-[var(--border)] px-1 py-px text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-wait disabled:opacity-70"
        >
          {taskOf(def)?.status === 'running' ? (
            <>
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              preparing…
            </>
          ) : taskOf(def)?.status === 'failed' ? (
            <span className="text-[var(--red)]">failed</span>
          ) : (
            <>
              <Workflow className="h-2.5 w-2.5" />
              {def.title}
            </>
          )}
        </button>
      ))}
      {pick && (
        <WorkspacePicker
          x={pick.x}
          y={pick.y}
          workspaces={workspaces}
          title={`Review ${mr.reference} in`}
          onPick={(ws) => launch(pick.def, ws.id)}
          onClose={() => setPick(null)}
        />
      )}
      {err && errOpen && (
        <div
          ref={surfaceRef('dialog')}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50"
          // Close only on a click that starts AND ends on the backdrop: a
          // text selection dragged out of the dialog ends on the backdrop too,
          // and its click used to close the dialog mid-copy.
          onMouseDown={(e) => {
            backdropDown.current = e.target === e.currentTarget;
          }}
          onClick={(e) => {
            if (backdropDown.current && e.target === e.currentTarget) closeErr();
            backdropDown.current = false;
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="mr-review-error-title"
            className="w-full max-w-md rounded-lg border border-[var(--border)] bg-[var(--bg-secondary)] p-5 text-[var(--text-primary)] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="mr-review-error-title" className="font-semibold">
              Could not start the review
            </h2>
            <p className="my-3 text-sm">
              Preparing {mr.reference} failed — no review session was opened.
            </p>
            <p
              role="alert"
              className="my-3 select-text break-all rounded border border-[var(--border)] bg-[var(--surface)] p-2 font-mono text-[13px] text-[var(--red)]"
            >
              {err}
            </p>
            <div className="flex justify-end gap-3 text-sm">
              {shellServices() && (
                <button type="button" onClick={() => void shellServices()?.copyText(err)}>
                  Copy
                </button>
              )}
              <button
                autoFocus
                type="button"
                onClick={closeErr}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

registerMrActions('dev-workflow', MrReviewButton);

// ---------------------------------------------------------------------------
// Pipeline view — the per-session tab (lanes, checks, evals, autopilot)
// ---------------------------------------------------------------------------

/**
 * Arm autopilot from the binding's current state. Actions already under
 * way count as launched — command actions via their check record,
 * non-command (agent) ones when a foreground process is up — so arming
 * mid-run doesn't re-fire them. `until` names the state to stop at;
 * absent = run to the last state.
 */
function armAutopilot(ctx: Ctx, def: WorkflowDef, until?: string): void {
  const bound = bindingOf(ctx);
  const state = bound.state;
  if (!state) return;
  const launched = (def.steps[state] ?? [])
    .filter((a) => !a.command && !!ctx.getSession().process)
    .map((a) => a.name);
  writeBinding(ctx, { autopilot: { until, launched } });
  maybeAutopilot(ctx, def);
}

/** Last-settled check per lane, derived from its actions' check records. */
function laneStatus(
  def: WorkflowDef,
  bound: BindingState,
  state: string,
): 'current' | 'running' | 'failed' | 'passed' | 'pending' {
  const checks = bound.checks ?? {};
  const checksOf = (def.steps[state] ?? []).map((a) => checks[checkKey(state, a.name)]);
  if (state === bound.state) {
    if (checksOf.some((c) => c?.status === 'failed')) return 'failed';
    if (checksOf.some((c) => c?.status === 'running')) return 'running';
    return 'current';
  }
  if (checksOf.some((c) => c?.status === 'failed')) return 'failed';
  return (bound.history ?? []).some((h) => h.state === state) ? 'passed' : 'pending';
}

/**
 * The session's pipeline tab (renderSessionTab, `axn-workflow view`, the
 * banner's `pipeline` button): one lane per workflow state in `states`
 * order — the n8n-style status glyph leads each lane (running pulses blue,
 * failed red, passed green), the current lane gets the accent border.
 * Lanes list their actions (Run button + last check on the current lane),
 * their eval records as chips, and their declared transition targets —
 * multi-target states are the XOR branch (jBPM), each chip jumping to a
 * state and eval-gated edges showing their `when` condition. The header
 * drives autopilot: run to end (or `until`), stopping on failure or an
 * ambiguous branch.
 */
function WorkflowPipelineView({ ctx }: { ctx: Ctx }) {
  const bound = bindingOf(ctx);
  const def = bound.workflow ? workflowsOf(ctx).find((d) => d.id === bound.workflow) : undefined;
  if (!bound.workflow || !def || !bound.state) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 p-4 text-center text-[13px] text-[var(--text-secondary)]">
        <Workflow className="h-5 w-5 text-[var(--text-tertiary)]" />
        <p>
          {bound.workflow
            ? `workflow '${bound.workflow}' is not defined in dev-workflow.workflows`
            : 'no workflow bound — start one with axn-workflow start <workflow>'}
        </p>
      </div>
    );
  }
  const state = bound.state;
  const proc = ctx.getSession().process;
  const checks = bound.checks ?? {};
  const evals = bound.evals ?? {};
  const ap = bound.autopilot;
  const arm = () => armAutopilot(ctx, def);
  const disarm = () => writeBinding(ctx, { autopilot: undefined });
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <Workflow className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
          {def.title}
        </span>
        <span className="text-[11px] text-[var(--accent)]">· {state}</span>
        {(def.vars ?? []).map((spec) => {
          const v = bound.vars?.[spec.key];
          if (!v) return null;
          return (
            <span key={spec.key} className="truncate text-[11px] text-[var(--text-secondary)]">
              {spec.label ?? spec.key}: <VarValue value={v} />
            </span>
          );
        })}
        <span className="ml-auto flex items-center gap-1.5">
          {ap ? (
            <>
              <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
              <span className="text-[11px] text-[var(--accent)]">
                running to {ap.until ?? 'end'}
              </span>
              <button
                type="button"
                data-tip="stop autopilot — manual moves stay possible"
                onClick={disarm}
                className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)]"
              >
                stop
              </button>
            </>
          ) : (
            <button
              type="button"
              data-tip="run the workflow's actions and advance until the last state — stops on a failed check or an ambiguous branch"
              onClick={arm}
              className="rounded px-1.5 py-0.5 text-[11px] text-[var(--accent)] transition hover:bg-[var(--fill-2)]"
            >
              run to end
            </button>
          )}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 items-stretch gap-0 overflow-x-auto p-3">
        {def.states.map((lane, i) => {
          const status = laneStatus(def, bound, lane);
          const isCurrent = lane === state;
          const dot =
            status === 'running'
              ? 'bg-[var(--blue)] animate-pulse'
              : status === 'failed'
                ? 'bg-[var(--red)]'
                : status === 'passed'
                  ? 'bg-[var(--green)]'
                  : status === 'current'
                    ? 'bg-[var(--accent)]'
                    : 'bg-[var(--text-tertiary)]';
          const actions = def.steps[lane] ?? [];
          const laneEvals = Object.entries(evals).filter(([k]) => k.startsWith(`${lane}:`));
          const targets = def.transitions?.[lane] ?? [];
          return (
            <div key={lane} className="flex items-stretch">
              {i > 0 && (
                <span className="flex items-center px-1 text-[var(--text-tertiary)]">→</span>
              )}
              <div
                className={`flex w-44 shrink-0 flex-col gap-1.5 rounded-lg border bg-[var(--surface)] p-2 ${
                  isCurrent ? 'border-[var(--accent)]' : 'border-[var(--border)]'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} />
                  <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                    {lane}
                  </span>
                  {isCurrent && (
                    <span className="ml-auto shrink-0 text-[11px] text-[var(--accent)]">
                      current
                    </span>
                  )}
                </div>
                {def.descriptions?.[lane] && (
                  <div className="line-clamp-2 text-[11px] text-[var(--text-tertiary)]" data-tip={def.descriptions[lane]}>
                    {def.descriptions[lane]}
                  </div>
                )}
                {actions.map((action) => {
                  const check = checks[checkKey(lane, action.name)];
                  const info = actionRunInfo(action, proc, lane);
                  return (
                    <div key={action.name} className="flex items-center gap-1.5 text-[11px]">
                      <span
                        data-tip={check ? `${info.tip} — last run: ${checkTip(check)}` : info.tip}
                        className="min-w-0 flex-1 truncate text-[var(--text-secondary)]"
                      >
                        {actionLabel(action)}
                        <span
                          className={
                            check?.status === 'failed'
                              ? 'text-[var(--red)]'
                              : check?.status === 'ok' || check?.status === 'done'
                                ? 'text-[var(--green)]'
                                : 'text-[var(--text-tertiary)]'
                          }
                        >
                          {checkBadge(check)}
                        </span>
                      </span>
                      {isCurrent && (
                        <span data-tip={check ? checkTip(check) : `run '${action.name}'`}>
                          <button
                            type="button"
                            aria-label={`run ${action.name}`}
                            disabled={info.kind === 'blocked'}
                            onClick={() =>
                              void launchAction(ctx, def, lane, action).catch((e) =>
                                axnLog(
                                  'warn',
                                  'dev-workflow',
                                  `run '${action.name}' failed: ${String(e)}`,
                                ),
                              )
                            }
                            className="text-[var(--text-secondary)] transition hover:text-[var(--accent)] disabled:opacity-40"
                          >
                            <Play className="h-3 w-3" />
                          </button>
                        </span>
                      )}
                    </div>
                  );
                })}
                {actions.length === 0 && (
                  <div className="text-[11px] text-[var(--text-tertiary)]">no actions — gate</div>
                )}
                {laneEvals.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {laneEvals.map(([key, ev]) => (
                      <span
                        key={key}
                        data-tip={`eval ${key.slice(lane.length + 1)}: ${ev.verdict}${
                          ev.message ? ` — ${ev.message.split('\n')[0]}` : ''
                        }`}
                        className={`rounded bg-[var(--bg)] px-1.5 py-0.5 text-[11px] ${
                          ev.verdict === 'pass' ? 'text-[var(--green)]' : 'text-[var(--red)]'
                        }`}
                      >
                        {key.slice(lane.length + 1)}
                        {ev.score !== undefined ? ` ${ev.score}` : ''}
                      </span>
                    ))}
                  </div>
                )}
                {targets.length > 0 && (
                  <div className="mt-auto flex flex-wrap gap-1 pt-1">
                    {targets.map((tgt) => {
                      const gateCtx = { checks, vars: bound.vars, evals };
                      const open = gateSatisfied(tgt.when, gateCtx, lane);
                      const allowed = transitionAllowed(def, state, tgt.to, gateCtx);
                      return (
                        <span
                          key={tgt.to}
                          data-tip={
                            tgt.when
                              ? `requires ${conditionText(tgt.when)}${open ? '' : ' — unmet'}`
                              : `move to ${tgt.to}`
                          }
                        >
                          <button
                            type="button"
                            disabled={!isCurrent || !allowed}
                            onClick={() => menuMove(ctx, def, tgt.to)}
                            className={`rounded border px-1.5 py-0.5 text-[11px] transition ${
                              tgt.when
                                ? open
                                  ? 'border-[var(--accent)] text-[var(--accent)]'
                                  : 'border-dashed border-[var(--border)] text-[var(--text-tertiary)]'
                                : 'border-[var(--border)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            } disabled:opacity-50`}
                          >
                            ◇ {tgt.to}
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {(bound.history?.length ?? 0) > 1 && (
        <div
          className="truncate border-t border-[var(--hairline)] px-3 py-1.5 text-[11px] text-[var(--text-tertiary)]"
          data-tip={(bound.history ?? []).map((h) => h.state).join(' → ')}
        >
          {(bound.history ?? []).map((h) => h.state).join(' → ')}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kanban view
// ---------------------------------------------------------------------------

/** A var value rendered compactly — MR/PR urls collapse to a `!N`/`#N` chip. */
/** A ticket without a session: dimmed, with a Start button. */
function BacklogCard({ def, ticket, env }: { def: WorkflowDef; ticket: Ticket; env: TicketStartEnv }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div
      className="rounded border border-dashed border-[var(--border)] bg-[var(--bg)] px-2 py-1.5 text-[11px] opacity-75 transition hover:opacity-100"
      data-tip={[ticket.summary, [ticket.type, ticket.assignee ?? 'Unassigned'].filter(Boolean).join(' · ')].join('\n')}
    >
      <div className="flex items-center gap-1.5">
        <ChipView
          chip={{
            label: `${ticket.key} · ${ticket.status}`,
            href: ticket.url,
            color: ticket.color,
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setErr(null);
            void startTicket(def, ticket, env)
              .then((e) => setErr(e ?? null))
              .catch((e) => setErr(String(e instanceof Error ? e.message : e).slice(0, 200)))
              .finally(() => setBusy(false));
          }}
          data-tip={err ?? `Start ${ticket.key}: worktree + session, workflow bound`}
          className="ml-auto flex shrink-0 items-center gap-0.5 rounded border border-[var(--border)] px-1 py-px text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-wait"
        >
          {busy ? <Loader2 className="h-2.5 w-2.5 animate-spin" /> : <Play className="h-2.5 w-2.5" />}
          {err ? <span className="text-[var(--red)]">failed</span> : 'Start'}
        </button>
      </div>
      <div className="mt-0.5 line-clamp-2 break-words text-[11px] text-[var(--text-secondary)]">
        {ticket.summary}
      </div>
    </div>
  );
}

/**
 * Enricher chips for a kanban card plus, for a workflow with a `tickets`
 * link, a drift badge when the session's state lies outside the range the
 * ticket's tracker status covers.
 */
function TicketCardInfo({
  def,
  state,
  subject,
}: {
  def: WorkflowDef;
  state: string;
  subject: CardSubject;
}) {
  const enrichments = useCardEnrichment(subject);
  const source = def.tickets?.source;
  const fields = Object.assign({}, ...enrichments.map((e) => e.fields ?? {})) as Record<string, string>;
  const drift = source
    ? ticketDrift(def, state, fields[`${source}.status`] || undefined, fields[`${source}.statusCategory`] || undefined)
    : undefined;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-1">
      <CardChips subject={subject} />
      {drift && (
        <span
          data-tip={drift}
          className="inline-flex items-center gap-0.5 rounded border border-[var(--orange)] px-1 py-px text-[11px] text-[var(--orange)]"
        >
          <AlertTriangle className="h-2.5 w-2.5" />
          drift
        </span>
      )}
    </div>
  );
}

function VarValue({ value }: { value: string }) {
  const chip = varChipFor(value);
  const cls = 'truncate font-semibold text-[var(--accent)]';
  if (!chip) return <span className="truncate">{value}</span>;
  return chip.href ? (
    <a
      href={chip.href}
      target="_blank"
      rel="noreferrer"
      data-tip={chip.tip}
      onClick={(e) => e.stopPropagation()}
      className={`${cls} hover:underline`}
    >
      {chip.label}
    </a>
  ) : (
    <span className={cls} data-tip={chip.tip}>
      {chip.label}
    </span>
  );
}

/**
 * One declared var on a kanban card: label, the value (smart-rendered), and
 * click-to-edit inline. Enter/blur saves, Escape cancels.
 */
function CardVarRow({
  spec,
  value,
  onSave,
}: {
  spec: WorkflowVarSpec;
  value: string | undefined;
  onSave: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const empty = !(value ?? '').trim();
  return (
    <div className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
      <span className="shrink-0" data-tip={spec.hint ?? spec.key}>
        {spec.label ?? spec.key}
        {spec.required && empty ? <span className="text-[var(--orange)]"> *</span> : ''}:
      </span>
      {editing ? (
        <input
          autoFocus
          value={draft}
          placeholder={spec.hint ?? spec.key}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              onSave(draft);
              setEditing(false);
            } else if (e.key === 'Escape') {
              setEditing(false);
            }
          }}
          onBlur={() => {
            onSave(draft);
            setEditing(false);
          }}
          className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-1 py-px font-mono text-[11px] text-[var(--text-primary)]"
        />
      ) : (
        <button
          type="button"
          data-tip={value ? `${value}\nclick to edit` : `set ${spec.key}`}
          onClick={(e) => {
            e.stopPropagation();
            setDraft(value ?? '');
            setEditing(true);
          }}
          className={`min-w-0 flex-1 truncate text-left ${empty ? 'italic opacity-60' : ''}`}
        >
          {empty ? (spec.hint ?? 'unset') : <VarValue value={value!} />}
        </button>
      )}
    </div>
  );
}

function DevWorkflowRail({
  appState,
  updateAppState,
  sessions,
  viewActive,
  toggleView,
}: {
  appState: unknown;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessions: ShellSession[];
  viewActive: boolean;
  toggleView: () => void;
}) {
  const instances =
    (appState as { instances?: Record<string, WorkflowInstance> } | undefined)?.instances ?? {};

  // Instances keyed by a session that no longer exists are stale: explicit
  // closes un-mirror via onClose, but sessions can also disappear without it
  // (state import on reload, replaced PTY session). The repo tracking file
  // stays authoritative, so pruning here loses nothing. The rail is always
  // mounted, so this runs even while the board is closed.
  useEffect(() => {
    const liveIds = new Set(sessions.map((s) => s.id));
    const stale = Object.keys(instances).filter((id) => !liveIds.has(id));
    if (stale.length === 0) return;
    const next = { ...instances };
    for (const id of stale) delete next[id];
    updateAppState({ instances: next });
  }, [sessions]);

  const liveIds = new Set(sessions.map((s) => s.id));
  const count = Object.keys(instances).filter((id) => liveIds.has(id)).length;
  return (
    <>
      <RailItem
        title={t`Dev workflows`}
        onClick={toggleView}
        active={viewActive}
        badge={count > 0 ? count : undefined}
      >
        <Columns3 />
      </RailItem>
      <PublishPanelStatus
        source={devWorkflowPlugin.id}
        group={
          count > 0
            ? {
                title: 'Dev workflows',
                icon: 'Columns3',
                meters: [
                  {
                    label: 'Active',
                    value: String(count),
                    detail: sessions
                      .filter((s) => instances[s.id] !== undefined)
                      .map((s) => s.name)
                      .join(', '),
                  },
                ],
              }
            : null
        }
      />
    </>
  );
}

function DevWorkflowView({
  pluginSettings,
  appState,
  updateAppState,
  sessions,
  selectSession,
  sessionApi,
  close,
}: {
  pluginSettings: unknown;
  appState: unknown;
  updateAppState: (patch: Record<string, unknown>) => void;
  sessions: ShellSession[];
  selectSession: (sessionId: string) => void;
  sessionApi: (sessionId: string) => Ctx | undefined;
  close: () => void;
}) {
  const defs = parseWorkflows(pluginSettings);
  const instances =
    (appState as { instances?: Record<string, WorkflowInstance> } | undefined)?.instances ?? {};
  const liveIds = new Set(sessions.map((s) => s.id));
  // Backlog: tickets of linked workflows that no session works on yet.
  const { pluginSettings: allSettings } = usePluginSettings();
  const ticketRequests = defs
    .filter((d) => d.tickets?.query)
    .map((d) => ({ sourceId: d.tickets!.source, query: d.tickets!.query! }));
  const ticketLists = useTicketLists(ticketRequests, allSettings);
  const ticketEnv: TicketStartEnv = {
    sessions,
    apiFor: sessionApi,
    selectSession,
    settings: allSettings,
  };
  // Drag & drop: card being dragged + the column currently hovered.
  const [drag, setDrag] = useState<{ sessionId: string; workflow: string; from: string } | null>(
    null,
  );
  const [over, setOver] = useState<string | null>(null);
  const dragTimer = useRef<number | undefined>(undefined);

  const dropInstance = (sessionId: string) => {
    const next = { ...instances };
    delete next[sessionId];
    updateAppState({ instances: next });
  };

  if (defs.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-[var(--text-secondary)]">
        <p>No workflows defined.</p>
        <p>
          Add <code className="text-[var(--accent)]">dev-workflow.workflows</code> to plugins.yaml —
          see docs/dev-workflow.md.
        </p>
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">Workflows</h2>
        <button
          type="button"
          onClick={close}
          className="ml-auto rounded px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface)] hover:text-[var(--text-primary)]"
        >
          Close
        </button>
      </div>
      {defs.map((def) => {
        const cards = Object.entries(instances).filter(([, i]) => i.workflow === def.id);
        const cardFields = new Set<WorkflowCardField>(def.card ?? DEFAULT_WORKFLOW_CARD);
        const ticketList = def.tickets?.query
          ? ticketLists.get(ticketListKey(def.tickets.source, def.tickets.query))
          : undefined;
        const backlog = ticketList ? backlogTickets(def, ticketList.tickets, instances) : [];
        const backlogEntry = (t: Ticket) =>
          ticketRange(def, t.status, t.statusCategory)?.entry ?? def.start;
        return (
          <div key={def.id} className="mb-6">
            <div className="mb-2 text-xs font-semibold text-[var(--text-secondary)]">
              {def.title}
            </div>
            <MotionList
              className="relative flex items-stretch gap-2 overflow-x-auto pb-1"
              arrangement={cards.map(([id, i]) => `${id}:${i.state}`).join(' ')}
            >
              {def.states.map((state) => {
                const overKey = `${def.id}:${state}`;
                const dragChecks = drag
                  ? (
                      (sessionApi(drag.sessionId)?.pluginState as BindingState | undefined)
                        ?.checks ?? {}
                    )
                  : {};
                const dragVars = drag ? (instances[drag.sessionId]?.vars ?? {}) : {};
                const canDrop =
                  drag !== null &&
                  drag.workflow === def.id &&
                  drag.from !== state &&
                  transitionAllowed(def, drag.from, state, {
                    checks: dragChecks,
                    vars: dragVars,
                  });
                // The column the card is dragged from stays untouched: WebKit
                // cancels a drag whose source gets restyled (opacity makes a
                // new compositing layer) while `dragstart` is still running.
                const isSource = drag !== null && drag.workflow === def.id && drag.from === state;
                const dropCls = drag
                  ? isSource
                    ? ''
                    : canDrop
                      ? over === overKey
                        ? ' border-[var(--accent)] bg-[var(--surface-hover)]'
                        : ' border-dashed border-[var(--accent)]'
                      : ' cursor-not-allowed opacity-50'
                  : '';
                return (
                <div
                  key={state}
                  aria-disabled={drag !== null && !canDrop && !isSource}
                  data-tip={
                    drag && !isSource
                      ? canDrop
                        ? t`Drop here to move from ${drag.from} to ${state}`
                        : t`Cannot move from ${drag.from} to ${state}`
                      : undefined
                  }
                  onDragOver={(e) => {
                    if (!canDrop) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (over !== overKey) setOver(overKey);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                      setOver((o) => (o === overKey ? null : o));
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const d = drag;
                    setDrag(null);
                    setOver(null);
                    if (!d || !canDrop) return;
                    const api = sessionApi(d.sessionId);
                    if (api) menuMove(api, def, state);
                  }}
                  className={`flex min-w-[9rem] flex-1 flex-col gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2${dropCls}`}
                >
                  <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                    {state}
                  </div>
                  {cards
                    .filter(([, i]) => i.state === state)
                    .map(([sessionId, inst]) => {
                      const live = liveIds.has(sessionId);
                      const session = sessions.find((s) => s.id === sessionId);
                      const proc = session?.process;
                      const idx = def.states.indexOf(inst.state);
                      const move = (target: string) => {
                        const api = sessionApi(sessionId);
                        if (api) menuMove(api, def, target);
                      };
                      const runActionOnCard = (action: WorkflowAction) => {
                        const api = sessionApi(sessionId);
                        if (!api) return;
                        void launchAction(api, def, inst.state, action);
                        // surface the launch — the board hides the terminal
                        selectSession(sessionId);
                      };
                      const remove = () => {
                        if (!live) return dropInstance(sessionId);
                        const api = sessionApi(sessionId);
                        if (api) clearBinding(api);
                      };
                      const liveState = live
                        ? (sessionApi(sessionId)?.pluginState as BindingState | undefined)
                        : undefined;
                      const checks = liveState?.checks ?? {};
                      const prev = idx > 0 ? def.states[idx - 1] : undefined;
                      const next = idx < def.states.length - 1 ? def.states[idx + 1] : undefined;
                      const evalCtx = { checks, vars: inst.vars, evals: liveState?.evals };
                      const canPrev =
                        prev !== undefined && transitionAllowed(def, inst.state, prev, evalCtx);
                      const canNext =
                        next !== undefined && transitionAllowed(def, inst.state, next, evalCtx);
                      const actions = live ? (def.steps[inst.state] ?? []) : [];
                      return (
                        <div
                          key={sessionId}
                          data-motion-key={sessionId}
                          draggable={live}
                          // WebKit otherwise treats dragging selectable card
                          // text as a selection instead of starting HTML5 DnD.
                          style={
                            live
                              ? ({ WebkitUserDrag: 'element', userSelect: 'none' } as CSSProperties)
                              : undefined
                          }
                          onDragStart={(e) => {
                            e.stopPropagation();
                            e.dataTransfer.setData('application/x-axn-workflow-session', sessionId);
                            e.dataTransfer.effectAllowed = 'move';
                            // After dragstart returns: restyling during it cancels the drag in WebKit.
                            const started = { sessionId, workflow: def.id, from: inst.state };
                            dragTimer.current = window.setTimeout(() => setDrag(started), 0);
                          }}
                          onDragEnd={() => {
                            window.clearTimeout(dragTimer.current);
                            setDrag(null);
                            setOver(null);
                          }}
                          className={`select-none rounded border border-[var(--border)] px-2 py-1.5 text-xs ${
                            live
                              ? 'cursor-grab bg-[var(--bg)] active:cursor-grabbing'
                              : 'bg-[var(--bg)] opacity-50'
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <GripVertical
                              aria-hidden="true"
                              className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]"
                            />
                            {/* flex wrapper blockifies SessionIcon's inline
                                span so its h-/w- classes apply — without it a
                                raw-svg icon (width=100%) resolves against the
                                card and renders huge */}
                            <span className="flex shrink-0" data-tip={proc ?? 'no process'}>
                              <SessionIcon process={proc} className="h-3 w-3 shrink-0" />
                            </span>
                            {/* span, not button — a button child can swallow the
                                mousedown that starts the card's HTML5 drag */}
                            <span
                              role="button"
                              tabIndex={live ? 0 : -1}
                              onClick={() => live && selectSession(sessionId)}
                              className="block min-w-0 flex-1 cursor-pointer truncate text-left font-semibold text-[var(--text-primary)]"
                              data-tip={inst.cwd ?? sessionId}
                            >
                              {inst.sessionName ?? sessionId}
                            </span>
                            {live && (
                              <button
                                type="button"
                                data-tip="open the session's pipeline view"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  sessionApi(sessionId)?.openTab({
                                    kind: 'plugin',
                                    view: 'pipeline',
                                    label: 'pipeline',
                                  });
                                  selectSession(sessionId);
                                }}
                                className="shrink-0 rounded px-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--fill-2)] hover:text-[var(--accent)]"
                              >
                                pipeline
                              </button>
                            )}
                          </div>
                          {cardFields.has('summary') && session?.summary && (
                            <div
                              className="line-clamp-3 whitespace-pre-line break-words text-[11px] text-[var(--text-secondary)]"
                              data-tip={session.summary}
                            >
                              {session.summary}
                            </div>
                          )}
                          {cardFields.has('ticket') && (
                            <TicketCardInfo
                              def={def}
                              state={inst.state}
                              subject={{
                                vars: live
                                  ? ((sessionApi(sessionId)?.pluginState as BindingState | undefined)
                                      ?.vars ?? inst.vars)
                                  : inst.vars,
                                session: {
                                  name: inst.sessionName ?? session?.name,
                                  cwd: inst.cwd,
                                },
                              }}
                            />
                          )}
                          {cardFields.has('vars') && (def.vars?.length ?? 0) > 0 && (
                            <div className="mt-0.5 flex flex-col gap-0.5">
                              {def.vars!.map((spec) => {
                                const vars = live
                                  ? (((sessionApi(sessionId)?.pluginState as BindingState | undefined)
                                      ?.vars) ??
                                    inst.vars ??
                                    {})
                                  : (inst.vars ?? {});
                                return (
                                  <CardVarRow
                                    key={spec.key}
                                    spec={spec}
                                    value={vars[spec.key]}
                                    onSave={(v) => {
                                      const api = sessionApi(sessionId);
                                      if (api) setVar(api, def, spec.key, v.trim());
                                    }}
                                  />
                                );
                              })}
                            </div>
                          )}
                          {cardFields.has('navigation') && (
                          <div className="mt-1 flex items-center justify-between">
                            <span className="flex w-4 justify-start">
                              {live && canPrev && (
                                <button
                                  type="button"
                                  data-tip={`move to ${prev}`}
                                  aria-label={`move to ${prev}`}
                                  onClick={() => move(prev!)}
                                  className="text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                                >
                                  <ChevronLeft className="h-3 w-3" />
                                </button>
                              )}
                            </span>
                            <button
                              type="button"
                              data-tip={
                                live
                                  ? 'remove session from workflow'
                                  : 'session closed — remove card'
                              }
                              onClick={remove}
                              className="text-[11px] text-[var(--text-secondary)] transition hover:text-[var(--red)]"
                            >
                              remove
                            </button>
                            <span className="flex w-4 justify-end">
                              {live && canNext && (
                                <button
                                  type="button"
                                  data-tip={`move to ${next}`}
                                  aria-label={`move to ${next}`}
                                  onClick={() => move(next!)}
                                  className="text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                                >
                                  <ChevronRight className="h-3 w-3" />
                                </button>
                              )}
                            </span>
                          </div>
                          )}
                          {cardFields.has('actions') && actions.length > 0 && (
                            <div className="mt-1 flex flex-col gap-1">
                              {actions.map((action) => {
                                const info = actionRunInfo(action, proc, inst.state);
                                const check = checks[checkKey(inst.state, action.name)];
                                return (
                                  /* wrapper carries the tip — a disabled
                                     button swallows pointer events */
                                  <span
                                    key={action.name}
                                    data-tip={
                                      check
                                        ? `${info.tip} — last run: ${checkTip(check)}`
                                        : info.tip
                                    }
                                    className="block"
                                  >
                                    <button
                                      type="button"
                                      disabled={info.kind === 'blocked'}
                                      onClick={() => runActionOnCard(action)}
                                      className="flex w-full items-center justify-center gap-1.5 rounded border border-[var(--border)] px-2 py-1 text-[11px] font-semibold text-[var(--text-primary)] transition hover:bg-[var(--surface-hover)] disabled:opacity-40"
                                    >
                                      <Play className="h-3 w-3 shrink-0" />
                                      <span className="truncate">{info.label}</span>
                                      {check && (
                                        <span
                                          className={`ml-auto shrink-0 font-bold ${
                                            check.status === 'ok'
                                              ? 'text-[var(--green)]'
                                              : check.status === 'failed'
                                                ? 'text-[var(--red)]'
                                                : 'text-[var(--text-secondary)]'
                                          }`}
                                        >
                                          {checkBadge(check).trim()}
                                        </span>
                                      )}
                                    </button>
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  {backlog
                    .filter((tk) => backlogEntry(tk) === state)
                    .map((tk) => (
                      <BacklogCard key={tk.key} def={def} ticket={tk} env={ticketEnv} />
                    ))}
                </div>
                );
              })}
            </MotionList>
            {ticketList?.error && (
              <div className="text-[11px] text-[var(--red)]" data-tip={ticketList.error}>
                tickets could not be loaded — see the app log ({def.tickets?.source})
              </div>
            )}
            {cards.length === 0 && backlog.length === 0 && (
              <div className="text-[11px] text-[var(--text-secondary)]">
                no sessions on this workflow — start one with axn-workflow start {def.id}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// `axn-workflow <sub>` — the one command for every workflow operation
// ---------------------------------------------------------------------------

type CommandResult = string | false | void | Promise<string | false | void>;

interface WorkflowSubcommand {
  /** One-line usage shown by `axn-workflow help` and unknown subcommands. */
  usage: string;
  run: (ctx: Ctx, arg: string | undefined) => CommandResult;
  complete?: (ctx: Ctx, prefix: string) => string[] | Promise<string[]>;
}

const unquote = (v: string | undefined) => v?.replace(/^["']+|["']+$/g, '');
const unbound = (sub: string) =>
  echo(`axn-workflow ${sub}: no workflow bound — start one with axn-workflow start <workflow>`);

/**
 * `axn-workflow start <wf> <mr>` — the value for the workflow's `kind: mr`
 * var names an MR: check the var's `when` against your role on it, then
 * fetch it into its review worktree and open a session there (what the MR
 * row button does). Returns undefined when the current session already is
 * that worktree — the caller then binds in place.
 */
async function startOnMr(
  ctx: Ctx,
  def: WorkflowDef,
  spec: WorkflowVarSpec,
  raw: string,
  extraVars: Record<string, string>,
): Promise<string | false | undefined> {
  const ref = parseMrRef(raw);
  if (!ref) return undefined;
  const cwd = (await ctx.getCwd()) ?? ctx.session.cwd;
  const here =
    ctx.session.repo?.root ??
    (cwd ? (await ctx.exec('git rev-parse --show-toplevel', cwd).catch(() => '')).trim() : '');
  if (!here) return echo('axn-workflow start: session is not inside a git repository');
  const main = await resolveMainCheckout(ctx, here);
  if (normPath(worktreeDirFor(main, `mr-${ref.iid}`)) === normPath(here)) return undefined;
  let warning: string | undefined;
  if (spec.when?.role) {
    const role = ref.url ? (await resolveMrDetails(ref.url))?.role : undefined;
    if (role === undefined) {
      warning = `could not determine your role on ${raw} — started without checking 'when'`;
    } else if (!mrConditionMet(spec.when, role)) {
      return echo(
        `axn-workflow start: '${def.id}' accepts MRs where you are ${spec.when.role.join(' or ') || 'nobody'} — you are ${role} on ${raw}`,
      );
    }
  }
  // URL form: GitHub (incl. GHES hosts) is the `/pull/N` shape.
  const github = reviewFetchRef(ref, Number(ref.iid), ctx.session.repo?.remote).startsWith('pull/');
  const mr: MrRef = {
    iid: Number(ref.iid),
    reference: github ? `#${ref.iid}` : `!${ref.iid}`,
    title: ref.project ?? '',
    url: ref.url ?? raw,
    ...(ref.project ? { project: ref.project } : {}),
  };
  const err = await reviewMr(ctx, main, mr, def, undefined, ctx.session.repo?.remote, extraVars);
  if (err) return echo(err);
  return warning ? echo(`axn-workflow start: ${warning}`) : false;
}

const startSubcommand: WorkflowSubcommand = {
  usage: 'start <workflow> [arg|key=value …]',
  complete: (ctx, prefix) => {
    const clean = (prefix ?? '').replace(/^["']/, '');
    return workflowsOf(ctx)
      .map((d) => d.id)
      .filter((n) => n.startsWith(clean) && n !== clean);
  },
  run: async (ctx, arg) => {
    const defs = workflowsOf(ctx);
    if (defs.length === 0) {
      return echo('axn-workflow start: no workflows defined — see dev-workflow in plugins.yaml');
    }
    const raw = (arg ?? '').trim();
    // The whole arg may be the workflow name (titles contain spaces) —
    // else split at the first whitespace: `<wf> [arg|key=value …]`.
    let def = findWorkflow(ctx, raw);
    let rest = '';
    if (!def && raw) {
      const split = raw.search(/\s/);
      if (split > 0) {
        def = findWorkflow(ctx, raw.slice(0, split));
        rest = raw.slice(split + 1);
      }
    }
    if (!def) {
      return echo(
        `axn-workflow start: usage — axn-workflow start <${defs.map((d) => d.id).join('|')}> [arg|key=value …]`,
      );
    }
    const parsed = parseStartVars(def, rest);
    if (parsed.error) return echo(`axn-workflow start: ${parsed.error}`);
    // An MR for the `kind: mr` var: start in the MR's own worktree session.
    const spec = mrVarOf(def);
    const mrValue = spec ? parsed.vars[spec.key] : undefined;
    if (spec && mrValue) {
      const { [spec.key]: _mr, ...others } = parsed.vars;
      const routed = await startOnMr(ctx, def, spec, mrValue, others);
      if (routed !== undefined) return routed;
    }
    const started = await startBound(ctx, def, parsed.vars);
    if (started.error !== undefined) return echo(`axn-workflow start: ${started.error}`);
    return echo(started.message);
  },
};

/** Bind `def` with `raw` vars in this session and enter its start state (the tail of `axn-workflow start`). */
async function startBound(
  ctx: Ctx,
  def: WorkflowDef,
  raw: Record<string, string>,
): Promise<{ error: string } | { error?: undefined; message: string }> {
  const vars = expandVars(def, raw);
  const missing = missingRequiredVars(def, vars);
  if (missing.length > 0) {
    return { error: `'${def.id}' requires ${missing.map((k) => `<${k}>`).join(' ')}` };
  }
  if (Object.keys(vars).length > 0) writeBinding(ctx, { vars });
  const attached = await attachExisting(ctx, def);
  if (attached !== undefined) return { message: `workflow '${def.id}' attached — state '${attached}'` };
  const res = await transitionTo(ctx, def, def.start, { waitForPrompt: true });
  if (res.error) return { error: res.error };
  return { message: `workflow '${def.id}' started — state '${def.start}'` };
}

const WORKFLOW_SUBCOMMANDS: Record<string, WorkflowSubcommand> = {
  status: {
    usage: 'status',
    run: (ctx) => {
      const bound = bindingOf(ctx);
      if (!bound.workflow) return echo('no workflow bound — start one with axn-workflow start <workflow>');
      const prefix = `${bound.state ?? ''}:`;
      const report = Object.entries(bound.checks ?? {})
        .filter(([k]) => prefix !== ':' && k.startsWith(prefix))
        .map(
          ([k, c]) =>
            `${k.slice(prefix.length)} ${
              c.status === 'ok' ? 'ok' : c.status === 'failed' ? `FAILED (${c.rc ?? '?'})` : c.status
            }`,
        );
      return echo(
        `${bound.workflow}: ${bound.state ?? 'unknown'}${
          bound.autopilot ? ` (running to ${bound.autopilot.until ?? 'end'})` : ''
        }${report.length ? ` — ${report.join(', ')}` : ''}`,
      );
    },
  },
  start: startSubcommand,
  set: {
    usage: 'set <var> <value>',
    complete: (ctx, prefix) => {
      const def = findBound(ctx);
      const clean = (prefix ?? '').replace(/^["']/, '');
      if (clean.includes(' ')) return [];
      return (def?.vars ?? []).map((s) => s.key).filter((k) => k.startsWith(clean) && k !== clean);
    },
    run: (ctx, arg) => {
      const def = findBound(ctx);
      if (!def) return unbound('set');
      const [key, ...rest] = shellTokens(arg ?? '');
      const value = rest.join(' ');
      if (!key || !value) return echo('axn-workflow set: usage — axn-workflow set <var> <value>');
      setVar(ctx, def, key, value);
      return echo(`${def.id}: ${camelKey(key)} set`);
    },
  },
  move: {
    usage: 'move <state>',
    complete: (ctx, prefix) => {
      const def = findBound(ctx);
      if (!def) return [];
      const clean = (prefix ?? '').replace(/^["']/, '');
      return def.states.filter((st) => st.startsWith(clean) && st !== clean);
    },
    run: async (ctx, arg) => {
      const def = findBound(ctx);
      if (!def) return unbound('move');
      const target = unquote(arg);
      if (!target) return echo(`axn-workflow move: usage — axn-workflow move <${def.states.join('|')}>`);
      const res = await transitionTo(ctx, def, target);
      if (res.error) return echo(`axn-workflow move: ${res.error}`);
      // only the entered state's `auto` actions ran — other steps still
      // wait for the explicit Run action
      return echo(`workflow '${def.id}' → ${target}`);
    },
  },
  run: {
    usage: 'run <action>',
    complete: (ctx, prefix) => {
      const def = findBound(ctx);
      const bound = bindingOf(ctx);
      if (!def || !bound.state) return [];
      const clean = (prefix ?? '').replace(/^["']/, '');
      return (def.steps[bound.state] ?? []).map((a) => a.name).filter((n) => n.startsWith(clean) && n !== clean);
    },
    run: async (ctx, arg) => {
      const def = findBound(ctx);
      const bound = bindingOf(ctx);
      if (!def || !bound.state) return unbound('run');
      const action = findAction(def, bound.state, unquote(arg));
      if (!action) {
        const actions = def.steps[bound.state] ?? [];
        return echo(
          actions.length === 0
            ? `axn-workflow run: state '${bound.state}' has no actions`
            : `axn-workflow run: usage — axn-workflow run <${actions.map((a) => a.name).join('|')}>`,
        );
      }
      // Only reachable at a free prompt (a foreground agent gates the line
      // to /exit), so a shell action can be returned as the replacement
      // line — the user sees the real command, including its check trailer.
      if ((action.runIn ?? 'shell') === 'shell') {
        let cmd: string | undefined;
        try {
          cmd = await actionCommand(ctx, def, action, bound.state);
        } catch (e) {
          const msg = String(e instanceof Error ? e.message : e).split('\n')[0].slice(0, 300);
          return `echo ${shellQuote(`axn-workflow run: ${msg}`)}`;
        }
        if (!cmd) return echo(`axn-workflow run: nothing to run for '${action.name}'`);
        if (action.command) {
          recordCheck(ctx, def, bound.state, action.name, { status: 'running', at: Date.now() });
        }
        return `${actionEnv(ctx, def, action, bound.state)}${shellLine(action, bound.state, cmd, bound.token ?? '')}`;
      }
      await launchAction(ctx, def, bound.state, action);
      return echo(`workflow '${def.id}' running '${action.name}'`);
    },
  },
  stop: {
    usage: 'stop',
    run: (ctx) => {
      const bound = bindingOf(ctx);
      clearBinding(ctx);
      return echo(bound.workflow ? `workflow '${bound.workflow}' stopped` : 'no workflow bound');
    },
  },
  view: {
    usage: 'view',
    run: (ctx) => {
      ctx.openTab({ kind: 'plugin', view: 'pipeline', label: 'pipeline' });
      return echo('pipeline view opened');
    },
  },
  auto: {
    usage: 'auto [until <state>|stop]',
    complete: (ctx, prefix) => {
      const def = findBound(ctx);
      const clean = (prefix ?? '').replace(/^["']/, '');
      if (clean.startsWith('until ')) {
        const s = clean.slice(6);
        return (def?.states ?? [])
          .filter((st) => st.startsWith(s) && st !== s)
          .map((st) => `until ${st}`);
      }
      return ['until', 'stop'].filter((o) => o.startsWith(clean) && o !== clean);
    },
    run: (ctx, arg) => {
      const def = findBound(ctx);
      const bound = bindingOf(ctx);
      if (!def || !bound.state) return unbound('auto');
      const t = (arg ?? '').trim();
      if (t === 'stop') {
        writeBinding(ctx, { autopilot: undefined });
        return echo(`workflow '${def.id}': autopilot stopped`);
      }
      const until = t.startsWith('until ') ? t.slice(6).trim() : t || undefined;
      if (until && !def.states.includes(until)) {
        return echo(
          `axn-workflow auto: unknown state '${until}' — usage: axn-workflow auto [until <${def.states.join('|')}>|stop]`,
        );
      }
      armAutopilot(ctx, def, until);
      return echo(`workflow '${def.id}': running to ${until ?? 'end'}`);
    },
  },
};

const workflowUsage = () =>
  `usage — axn-workflow ${Object.values(WORKFLOW_SUBCOMMANDS)
    .map((c) => c.usage)
    .join(' | ')}`;

/** Split `<sub> [rest]` — `rest` undefined when only the subcommand was given. */
export function splitSubcommand(arg: string | undefined): { sub: string; rest?: string } {
  const t = (arg ?? '').trim();
  const at = t.search(/\s/);
  if (at < 0) return { sub: t };
  return { sub: t.slice(0, at), rest: t.slice(at + 1).trim() || undefined };
}

/** The plugin's one command: `axn-workflow <status|start|set|move|run|stop>`. */
const WORKFLOW_COMMANDS: PluginCommand[] = [
  {
    name: 'axn-workflow',
    takesArg: true,
    completeArg: (ctx, prefix) => {
      const { sub, rest } = splitSubcommand(prefix);
      if (rest === undefined && !/\s$/.test(prefix ?? '')) {
        return Object.keys(WORKFLOW_SUBCOMMANDS).filter((n) => n.startsWith(sub) && n !== sub);
      }
      const found = WORKFLOW_SUBCOMMANDS[sub]?.complete?.(ctx, rest ?? '') ?? [];
      const withSub = (list: string[]) => list.map((c) => `${sub} ${c}`);
      return Array.isArray(found) ? withSub(found) : found.then(withSub);
    },
    run: (ctx, arg) => {
      const { sub, rest } = splitSubcommand(arg);
      if (!sub) return WORKFLOW_SUBCOMMANDS.status.run(ctx, undefined);
      const cmd = WORKFLOW_SUBCOMMANDS[sub];
      return cmd ? cmd.run(ctx, rest) : echo(`axn-workflow: ${workflowUsage()}`);
    },
  },
];

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const devWorkflowPlugin: SessionViewPlugin = {
  id: 'dev-workflow',
  title: 'dev workflow',
  logo: 'Columns3',
  version: '0.1.0',
  stateKey: 'dev-workflow',
  settingsKey: 'dev-workflow',
  defaultEnabled: false,

  commands: WORKFLOW_COMMANDS,

  // A button per workflow whose required `kind: ticket` var accepts the ticket
  // (see `ticketStartWorkflows`): binds it in the session the click came from.
  targetActions: (target, tctx) =>
    target.kind !== 'ticket'
      ? []
      : ticketStartWorkflows(tctx.pluginSettings, target)
          // `worktree: true` needs the worktrees plugin — without it the button is absent, not broken
          .filter((def) => !def.worktree || isPluginEnabled(worktreesPlugin, tctx.settings))
          .map((def) => ({
          id: `start-workflow:${def.id}`,
          label: def.title,
          tip: def.worktree
            ? `${def.title}: open ${target.key}'s worktree in a new session and start this workflow there`
            : `${def.title}: start this workflow on ${target.key} in the current session`,
          icon: <Workflow className="h-3 w-3" />,
          run: async () => {
            const ctx = tctx.api();
            const spec = ticketVarOf(def);
            if (!ctx || !spec) return;
            const fail = (message: string) => ctx.setBanner({ level: 'error', message: `${target.key}: ${message}` });
            if (def.worktree) {
              // A background task: the repo pick and worktree setup carry on when the
              // user leaves the view, and the session only takes focus if they are still there.
              await runBackgroundTask({
                key: `ticket:${def.id}:${target.key}`,
                label: `${def.title} ${target.key}`,
                run: async ({ stillHere }) => {
                  const got = await ticketWorktreeFor(target, tctx, ctx, (tctx.settings['worktrees'] ?? {}) as never);
                  if (!got) return undefined; // reported (banner) or dismissed
                  const dir = normPath(got.prepared.dir);
                  const open = tctx.sessions.find((s) => normPath(s.repo?.root ?? s.cwd) === dir);
                  if (open) {
                    if (stillHere()) tctx.selectSession(open.id);
                    return undefined;
                  }
                  // adopted by `onSessionOpen`, which binds and enters the start state
                  pendingReviews.set(dir, {
                    workflow: def.id,
                    vars: expandVars(def, { [spec.key]: target.key }, { worktree: dir, branch: got.prepared.branch }),
                  });
                  ctx.openSession(dir, `${target.key} ${got.summary ?? ''}`.trim().slice(0, 80), undefined, !stillHere());
                  return undefined;
                },
              });
              return;
            }
            const running = bindingOf(ctx).workflow;
            if (running && running !== def.id) {
              fail(`this session already runs workflow '${running}'`);
              return;
            }
            const res = await startBound(ctx, def, { [spec.key]: target.key });
            if (res.error !== undefined) fail(res.error);
          },
        })),

  sessionMenuItems: (ctx): RepoMenuItem[] => {
    const bound = bindingOf(ctx);
    if (!bound.workflow) {
      const defs = workflowsOf(ctx);
      if (defs.length === 0) return [];
      if (defs.length === 1) {
        return [{ label: 'Start workflow', onClick: () => menuStart(ctx, defs[0]) }];
      }
      // One row opening a searchable workflow picker, not a row per workflow.
      return [
        {
          label: t`Start workflow…`,
          onClick: () =>
            void pickFromList({
              title: 'Start workflow',
              placeholder: 'Search workflows…',
              items: defs.map((d) => ({
                key: d.id,
                label: d.title,
                detail: d.states.join(' → '),
              })),
            }).then((key) => {
              const def = defs.find((d) => d.id === key);
              if (def) menuStart(ctx, def);
            }),
        },
      ];
    }
    const def = findBound(ctx);
    if (!def) return [{ label: 'Stop workflow', onClick: () => clearBinding(ctx) }];
    const actions = bound.state ? (def.steps[bound.state] ?? []) : [];
    return [
      ...actions.map((a) => ({
        label: `Run ${actionLabel(a)}`,
        onClick: () => {
          if (!bound.state) return;
          void launchAction(ctx, def, bound.state, a).catch((e) =>
            axnLog('warn', 'dev-workflow', `run '${a.name}' failed: ${String(e)}`),
          );
        },
      })),
      ...def.states
        .filter(
          (s) =>
            s !== bound.state &&
            transitionAllowed(def, bound.state, s, {
              checks: bound.checks,
              vars: bound.vars,
              evals: bound.evals,
            }),
        )
        .map((s) => ({
          label: `Workflow ${def.id} → ${s}`,
          onClick: () => menuMove(ctx, def, s),
        })),
      { label: 'Stop workflow', onClick: () => clearBinding(ctx) },
    ];
  },

  // Under the selected session: "workflow · state" chip + set var chips.
  sessionFields: [
    {
      id: 'state',
      label: 'Workflow state',
      kind: 'block',
      zone: 'selected',
      // Searchable: workflow, state and the declared vars the block shows.
      search: (ctx) => {
        const bound = bindingOf(ctx);
        if (!bound.workflow) return null;
        const def = workflowsOf(ctx).find((d) => d.id === bound.workflow);
        return [
          def?.title ?? bound.workflow,
          bound.state ?? '',
          ...(def?.vars ?? []).map((spec) => bound.vars?.[spec.key] ?? ''),
        ];
      },
      value: (ctx) => {
        const bound = bindingOf(ctx);
        if (!bound.workflow) return null;
        const def = workflowsOf(ctx).find((d) => d.id === bound.workflow);
        const specs = def?.vars ?? [];
        return (
          <div className="mb-2 flex flex-wrap items-baseline gap-x-2 text-[11px] text-[var(--text-secondary)]">
            <span>
              workflow:{' '}
              <span className="text-[var(--accent)]">
                {def?.title ?? bound.workflow} · {bound.state ?? '?'}
              </span>
            </span>
            {specs.map((spec) => {
              const v = bound.vars?.[spec.key];
              if (!v) return null;
              return (
                <span key={spec.key}>
                  {spec.label ?? spec.key}: <VarValue value={v} />
                </span>
              );
            })}
          </div>
        );
      },
    },
  ],
  // Banner buttons declared by showState: ‹/› move through states, the
  // trailing `run:<name>` buttons launch the current state's actions.
  onBannerAction: (ctx, actionId) => {
    if (actionId === 'pipeline') {
      ctx.openTab({ kind: 'plugin', view: 'pipeline', label: 'pipeline' });
      return;
    }
    const def = findBound(ctx);
    const bound = bindingOf(ctx);
    if (!def || !bound.state) return;
    if (actionId.startsWith('run:')) {
      const action = findAction(def, bound.state, actionId.slice(4));
      if (!action) return;
      void launchAction(ctx, def, bound.state, action).catch((e) =>
        axnLog('warn', 'dev-workflow', `run '${action.name}' failed: ${String(e)}`),
      );
      return;
    }
    const idx = def.states.indexOf(bound.state);
    const dir = actionId === 'prev' ? -1 : actionId === 'next' ? 1 : 0;
    const target = dir !== 0 && idx >= 0 ? def.states[idx + dir] : undefined;
    if (target) menuMove(ctx, def, target);
  },

  onSessionOpen: (ctx) => {
    // A session opened by startMrReview binds the workflow with the staged
    // MR vars instead of reconciling — the fresh worktree has no state yet.
    const pending = pendingReviews.get(normPath(ctx.getSession().cwd ?? ''));
    if (pending) {
      pendingReviews.delete(normPath(ctx.getSession().cwd ?? ''));
      const def = workflowsOf(ctx).find((d) => d.id === pending.workflow);
      if (!def) {
        // The workflow was removed/disabled between the click and the spawn —
        // without this the session opens bare with no hint why.
        axnLog(
          'warn',
          'dev-workflow',
          `review binding dropped in ${ctx.getSession().cwd}: workflow '${pending.workflow}' is gone`,
        );
        ctx.setAttention({
          level: 'warning',
          message: `review workflow '${pending.workflow}' is no longer configured`,
        });
      } else {
        writeBinding(ctx, { vars: pending.vars });
        void (async () => {
          if ((await attachExisting(ctx, def)) !== undefined) return;
          const res = await transitionTo(
            ctx,
            def,
            pending.state && def.states.includes(pending.state) ? pending.state : def.start,
            { waitForPrompt: true },
          );
          if (res.error) {
            ctx.setAttention({ level: 'warning', message: res.error });
          }
        })().catch((e) =>
          axnLog('warn', 'dev-workflow', `review bind failed: ${String(e)}`),
        );
        return;
      }
    }
    void reconcile(ctx).catch((e) =>
      axnLog('warn', 'dev-workflow', `open reconcile failed for ${ctx.session.id}: ${String(e)}`),
    );
  },

  onSubShellExit: (ctx, tabId, exitCode) => {
    const pending = pendingChecks.get(tabId);
    if (!pending || pending.sessionId !== ctx.session.id) return;
    const def = findBound(ctx);
    if (!def) return;
    recordCheck(ctx, def, pending.state, pending.name, {
      status: exitCode == null ? 'done' : exitCode === 0 ? 'ok' : 'failed',
      rc: exitCode ?? undefined,
      at: Date.now(),
    });
    // keep the mapping — Enter re-runs the check and reports again
  },

  onOutput: (ctx, text) => {
    const bound = bindingOf(ctx);
    if (!bound.workflow) return;
    const def = workflowsOf(ctx).find((d) => d.id === bound.workflow);
    if (!def) return;
    // File-tracked sessions: the file may have been written by an agent.
    if (def.trackingFile) scheduleReconcile(ctx);
    // Every bound session: scan for the state/check/run handoff markers.
    // A state move already rendered the banner — and the session read back
    // here would still be the pre-move snapshot (the host commits plugin
    // state asynchronously), so re-rendering from it would undo the move.
    if (scanMarkers(ctx, def, text)) return;
    // A foreground-process change (agent launch/exit) flips Run eligibility.
    refreshRunAffordance(ctx, def);
  },

  onClose: (ctx) => {
    const timer = reconcileTimers.get(ctx.session.id);
    if (timer) {
      clearTimeout(timer);
      reconcileTimers.delete(ctx.session.id);
    }
    markerTails.delete(ctx.session.id);
    uncommitted.delete(ctx.session.id);
    lastRunKey.delete(ctx.session.id);
    autoMoving.delete(ctx.session.id);
    autoMoveTrail.delete(ctx.session.id);
    clearCheckTimers(ctx.session.id);
    for (const [tabId, p] of pendingChecks) {
      if (p.sessionId === ctx.session.id) pendingChecks.delete(tabId);
    }
    unmirrorInstance(ctx);
  },

  renderRail: ({ appState, updateAppState, sessions, viewActive, toggleView }) => (
    <DevWorkflowRail
      appState={appState}
      updateAppState={updateAppState}
      sessions={sessions}
      viewActive={viewActive}
      toggleView={toggleView}
    />
  ),

  renderView: ({ pluginSettings, appState, updateAppState, sessions, selectSession, sessionApi, close }) => (
    <DevWorkflowView
      pluginSettings={pluginSettings}
      appState={appState}
      updateAppState={updateAppState}
      sessions={sessions}
      selectSession={selectSession}
      sessionApi={sessionApi}
      close={close}
    />
  ),

  // The per-session pipeline tab — opened via `axn-workflow view`, the
  // banner's `pipeline` button, or automatically (background) on every
  // state entry.
  renderSessionTab: (ctx, tab) =>
    tab.view === 'pipeline' ? <WorkflowPipelineView ctx={ctx} /> : null,
};
