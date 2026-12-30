/**
 * dev-workflow transition rules: whether a move is allowed and whether a
 * `when:` gate holds. Pure; imports nothing from the engine or the views in
 * `../devWorkflow.tsx`.
 */
import type {
  ActionCheck,
  EvalRecord,
  TransitionCondition,
  TransitionEdge,
  WorkflowDef,
} from './definition';

export function checkKey(state: string, name: string): string {
  return `${state}:${name}`;
}

/**
 * What `when:` conditions evaluate against — the binding's checks, vars
 * and evals. Callers without a live binding pass `{}` (gated edges then
 * read as unmet).
 */
export interface TransitionEval {
  checks?: Record<string, ActionCheck>;
  vars?: Record<string, string>;
  evals?: Record<string, EvalRecord>;
}

/** Whether every clause of a `when` condition holds right now. */
export function conditionMet(
  when: TransitionCondition,
  state: string,
  evalCtx: TransitionEval,
): boolean {
  if (when.check) {
    const key = when.check.includes(':') ? when.check : checkKey(state, when.check);
    const want = when.status ?? 'ok';
    if (evalCtx.checks?.[key]?.status !== want) return false;
  }
  if (when.var) {
    const v = evalCtx.vars?.[when.var];
    const ok = when.equals !== undefined ? v === when.equals : !!(v ?? '').trim();
    if (!ok) return false;
  }
  if (when.eval) {
    const key = when.eval.includes(':') ? when.eval : checkKey(state, when.eval);
    const rec = evalCtx.evals?.[key];
    if (!rec || rec.verdict !== 'pass') return false;
    if (when.min !== undefined && (rec.score ?? 0) < when.min) return false;
  }
  return true;
}

/** Human-readable form of a `when` — used in gate-refusal messages. */
export function conditionText(when: TransitionCondition): string {
  const parts: string[] = [];
  if (when.check) parts.push(`check '${when.check}' = ${when.status ?? 'ok'}`);
  if (when.var) {
    parts.push(
      when.equals !== undefined ? `var '${when.var}' = '${when.equals}'` : `var '${when.var}' set`,
    );
  }
  if (when.eval) {
    parts.push(
      when.min !== undefined
        ? `eval '${when.eval}' pass ≥ ${when.min}`
        : `eval '${when.eval}' pass`,
    );
  }
  return parts.join(' and ') || 'condition';
}

/**
 * Reason a move is refused, or undefined when allowed: `to` must be a
 * declared state; when `transitions` lists `from`, `to` must appear; and a
 * `when` edge's condition must hold against `evalCtx`. Several edges may
 * share a target — one satisfied (or unconditioned) edge is enough.
 */
export function transitionBlock(
  def: WorkflowDef,
  from: string | undefined,
  to: string,
  evalCtx?: TransitionEval,
): string | undefined {
  if (!def.states.includes(to)) return `unknown state '${to}'`;
  const edges = from ? def.transitions?.[from] : undefined;
  if (!edges) return undefined;
  const candidates = edges.filter((e) => e.to === to);
  if (candidates.length === 0) return `not allowed by '${def.id}' transitions`;
  const unmet = candidates.find(
    (e) => e.when && !conditionMet(e.when, from!, evalCtx ?? {}),
  );
  if (unmet && candidates.every((e) => e.when && !conditionMet(e.when, from!, evalCtx ?? {}))) {
    return `requires ${conditionText(unmet.when!)}`;
  }
  return undefined;
}

/**
 * Whether moving `from` → `to` is valid interactively. Edges with `when:`
 * additionally require their condition to hold against `evalCtx` (the
 * binding's checks/vars); without an evalCtx a gated edge reads as unmet.
 */
export function transitionAllowed(
  def: WorkflowDef,
  from: string | undefined,
  to: string,
  evalCtx?: TransitionEval,
): boolean {
  return transitionBlock(def, from, to, evalCtx) === undefined;
}

/**
 * The `when`-only gate for agent-driven moves (state marker, tracking
 * file): the `transitions` allowlist deliberately does not apply to them,
 * but a declared `when:` on the edge does — that is what makes the gate
 * unbypassable by the agent. Edges without `when` stay advisory here.
 */
export function gateBlock(
  def: WorkflowDef,
  from: string | undefined,
  to: string,
  evalCtx: TransitionEval,
): string | undefined {
  if (!from || !def.states.includes(to)) return undefined;
  const edges = (def.transitions?.[from] ?? []).filter((e) => e.to === to);
  if (edges.length === 0 || edges.some((e) => !e.when)) return undefined;
  const unmet = edges.filter((e) => e.when && !conditionMet(e.when, from, evalCtx));
  return unmet.length === edges.length ? `requires ${conditionText(edges[0].when!)}` : undefined;
}

/**
 * Targets autopilot may advance to from `state`: the declared transition
 * list, or the next state in `states` order when `transitions` doesn't
 * restrict the state — a state absent from `transitions` moves freely (the
 * same rule `transitionAllowed` applies).
 */
export function transitionTargets(def: WorkflowDef, state: string): TransitionEdge[] {
  const declared = def.transitions?.[state];
  if (declared) return declared;
  const idx = def.states.indexOf(state);
  return idx >= 0 && idx < def.states.length - 1 ? [{ to: def.states[idx + 1] }] : [];
}

/**
 * Whether a transition edge's `when` gate passes for the state the move
 * would leave — all clause kinds (check/var/eval) judge against `evalCtx`.
 * Unconditioned targets always qualify — in a multi-target list an
 * unconditioned entry is the jBPM-style default branch.
 */
export function gateSatisfied(
  when: TransitionCondition | undefined,
  evalCtx: TransitionEval,
  from: string,
): boolean {
  return !when || conditionMet(when, from, evalCtx);
}
