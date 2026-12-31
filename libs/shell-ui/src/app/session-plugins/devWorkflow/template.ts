/**
 * dev-workflow templates: agent launch lines, `{{placeholder}}` rendering, MR
 * refs and var/env expansion. Imports nothing from the engine or the views in
 * `../devWorkflow.tsx`, so agent plugins can use it on its own.
 */
import { promptArg, shellWord } from '../../../shellQuote';
import { agentLauncherFor } from '../agentRegistry';
import type { AgentLaunchTools } from '../agentRegistry';
import { forgeOfRemote } from '../forge';
import { camelKey, type WorkflowAgentSpec, type WorkflowDef } from './definition';

/**
 * Render the agent launch command for a step's `agent` spec. `extraFlags`
 * slots cli-specific flags (an agent launcher's instructions channel)
 * between `args` and the prompt.
 */
export function agentCommand(
  cli: string,
  spec: WorkflowAgentSpec,
  prompt?: string,
  extraFlags?: string,
): string {
  const model = spec.model ? ` --model ${shellWord(spec.model)}` : '';
  const args = spec.args ? ` ${spec.args}` : '';
  const extra = extraFlags ?? '';
  const p = prompt ? promptArg(prompt) : undefined;
  switch (cli) {
    case 'devin':
      // `devin --model X <args> -- "<prompt>"` — `--` keeps the prompt from
      // being parsed as a subcommand.
      return `devin${model}${args}${extra}${p ? ` -- ${p}` : ''}`;
    case 'claude':
      return `claude${model}${args}${extra}${p ? ` ${p}` : ''}`;
    default:
      return `${cli}${model}${args}${extra}${p ? ` -- ${p}` : ''}`;
  }
}

/**
 * Build an agent's launch line through its registered launcher — each agent
 * plugin owns its CLI's semantics (`registerAgentLauncher`: claude appends
 * system-prompt flags, codex inlines a config override, agy sends the
 * prompt via `-i`). Unregistered CLIs get the generic line with `instructions`
 * folded into the seed prompt. A launcher may throw a user-facing refusal
 * — callers surface it as attention.
 */
export async function agentLaunchLine(
  cli: string,
  spec: WorkflowAgentSpec,
  prompt: string | undefined,
  tools: AgentLaunchTools,
  cwd: string,
): Promise<string> {
  const launcher = agentLauncherFor(cli);
  if (launcher) return launcher(spec, prompt, tools, cwd);
  const inst =
    spec.instructions ??
    (spec.instructionsFile
      ? await tools.readFile(spec.instructionsFile, cwd).catch(() => undefined)
      : undefined);
  return agentCommand(cli, spec, inst ? inst + (prompt ? `\n\n${prompt}` : '') : prompt);
}

/**
 * Substitute {{placeholder}}s in a `command:` step template for the shell.
 * Values come from places an attacker can reach — MR titles/branches, the
 * `axn-workflow-var[<token>]:` output marker, card fields — so each one goes
 * in as a single shell word (`shellWord`: plain values stay bare, anything
 * else is single-quoted), never as raw shell text. The template is scanned
 * for its quoting so the word works wherever the placeholder sits: inside
 * "…" or '…' the string is closed around it (`"fix: "'v'""`), and a
 * placeholder that is the whole quoted string (`"{{x}}"`) just replaces it.
 * Inside a comment it goes in on one line; in places a word cannot be
 * spliced safely (backticks, `${…}`, `$((…))`, `$'…'`, heredocs) rendering
 * throws. `rawKeys` (the base64 `{{prompt}}` word from promptArg) are
 * already safe shell words and get the same treatment without shellWord.
 */
export function renderCommandTemplate(
  template: string,
  vars: Record<string, string>,
  rawKeys: readonly string[] = [],
): string {
  type Kind = 'plain' | 'cmd' | 'dq' | 'sq' | 'ansi' | 'bt' | 'param' | 'arith' | 'comment';
  // quoting context stack; `start` = index in `out` of the opening quote,
  // `depth` = open parens/braces for cmd/param/arith
  const stack: Array<{ kind: Kind; start: number; depth: number }> = [
    { kind: 'plain', start: -1, depth: 0 },
  ];
  const top = () => stack[stack.length - 1];
  const push = (kind: Kind, open: string, depth = 0) => {
    stack.push({ kind, start: out.length, depth });
    out += open;
  };
  const placeholder = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/y;
  let out = '';
  let heredoc: 'none' | 'pending' | 'body' = 'none';
  let i = 0;
  // `$((`, `$(` or `${` at i: open the frame and advance
  const openExpansion = (): boolean => {
    if (template.startsWith('$((', i)) {
      i += 3;
      push('arith', '$((', 2);
    } else if (template.startsWith('$(', i)) {
      i += 2;
      push('cmd', '$(', 1);
    } else if (template.startsWith('${', i)) {
      i += 2;
      push('param', '${');
    } else {
      return false;
    }
    return true;
  };
  while (i < template.length) {
    placeholder.lastIndex = i;
    const m = placeholder.exec(template);
    if (m) {
      i += m[0].length;
      const key = m[1];
      const value = vars[key];
      if (value === undefined) {
        out += m[0];
        continue;
      }
      const word = rawKeys.includes(key) ? value : shellWord(value);
      const f = top();
      if (heredoc === 'body' || !['plain', 'cmd', 'dq', 'sq', 'comment'].includes(f.kind)) {
        throw new Error(`{{${key}}} cannot be used inside ${heredoc === 'body' ? 'a heredoc' : CONTEXT_NAME[f.kind]}`);
      } else if (f.kind === 'comment') {
        out += value.replace(/[\r\n]+/g, ' ');
      } else if (f.kind === 'dq' || f.kind === 'sq') {
        const q = f.kind === 'dq' ? '"' : "'";
        if (f.start === out.length - 1 && template[i] === q) {
          // the placeholder is the whole quoted string: drop the quotes
          out = out.slice(0, -1) + word;
          stack.pop();
          i++;
        } else {
          out += q + word + q;
        }
      } else {
        out += word;
      }
      continue;
    }
    const c = template[i];
    const f = top();
    const two = template.slice(i, i + 2);
    switch (f.kind) {
      case 'sq':
        out += c;
        i++;
        if (c === "'") stack.pop();
        continue;
      case 'ansi':
      case 'bt':
        if (c === '\\') {
          out += two;
          i += 2;
          continue;
        }
        out += c;
        i++;
        if (c === (f.kind === 'bt' ? '`' : "'")) stack.pop();
        continue;
      case 'comment':
        if (c === '\n') {
          stack.pop();
          continue;
        }
        out += c;
        i++;
        continue;
      case 'arith':
        out += c;
        i++;
        if (c === '(') f.depth++;
        else if (c === ')' && --f.depth === 0) stack.pop();
        continue;
      case 'dq':
        if (c === '\\') {
          const n = /^[$`"\\\n]$/.test(template[i + 1] ?? '') ? 2 : 1;
          out += template.slice(i, i + n);
          i += n;
        } else if (c === '"') {
          out += c;
          i++;
          stack.pop();
        } else if (c === '`') {
          i++;
          push('bt', c);
        } else if (c === '$' && openExpansion()) {
          // handled
        } else {
          out += c;
          i++;
        }
        continue;
      default: {
        // plain, cmd, param: unquoted shell text
        if (c === '\\') {
          out += two;
          i += 2;
        } else if (c === "'") {
          i++;
          push('sq', c);
        } else if (c === '"') {
          i++;
          push('dq', c);
        } else if (c === '`') {
          i++;
          push('bt', c);
        } else if (two === "$'") {
          i += 2;
          push('ansi', two);
        } else if (c === '$' && openExpansion()) {
          // handled
        } else if (c === '#' && f.kind !== 'param' && /^$|[\s;&|()<>]$/.test(template[i - 1] ?? '')) {
          i++;
          push('comment', c);
        } else {
          if (f.kind === 'cmd' && c === '(') f.depth++;
          else if (f.kind === 'cmd' && c === ')' && --f.depth === 0) stack.pop();
          else if (f.kind === 'param' && c === '}') stack.pop();
          if (heredoc === 'none' && f.kind !== 'param' && two === '<<' && template[i + 2] !== '<' && template[i - 1] !== '<') {
            heredoc = 'pending';
          } else if (heredoc === 'pending' && c === '\n') {
            heredoc = 'body';
          }
          out += c;
          i++;
        }
      }
    }
  }
  return out;
}

const CONTEXT_NAME: Record<string, string> = {
  ansi: "$'…'",
  bt: 'backticks',
  param: '${…}',
  arith: '$((…))',
};

/** Substitute {{placeholder}}s in prompt text (no shell involved). */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(
    /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g,
    (m, key: string) => vars[key] ?? m,
  );
}

/**
 * A merge/pull-request reference parsed from a var value — a GitLab MR url
 * (`…/group/proj/-/merge_requests/123`), a GitHub PR url (`…/pull/45`) or a
 * bare `!123`/`#45`/`group/proj!123`.
 */
export interface MrParsedRef {
  iid: string;
  url?: string;
  project?: string;
  host?: string;
  /** git fetch ref for the head commit (`merge-requests/N/head`, `pull/N/head`). */
  fetchRef?: string;
  /** The sigil of a bare ref: `!` (GitLab MR) or `#` (GitHub PR). */
  sigil?: '!' | '#';
}

export function parseMrRef(value: string): MrParsedRef | undefined {
  const v = value.trim();
  const glab = /^https?:\/\/([^/\s]+)\/(.+?)\/-\/merge_requests\/(\d+)/.exec(v);
  if (glab) {
    return {
      iid: glab[3],
      url: v,
      project: glab[2],
      host: glab[1],
      fetchRef: `merge-requests/${glab[3]}/head`,
    };
  }
  const gh = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/.exec(v);
  if (gh) {
    return { iid: gh[3], url: v, project: gh[2], host: gh[1], fetchRef: `pull/${gh[3]}/head` };
  }
  const bare = /^(?:([\w./~-]+)\s*)?([!#])(\d+)$/.exec(v);
  if (bare) return { iid: bare[3], project: bare[1], sigil: bare[2] as '!' | '#' };
  return undefined;
}

/**
 * The head ref to fetch for a review: what the URL names; for a bare ref
 * `#N` is a GitHub PR (`pull/N/head`) and `!N` a GitLab MR, except that a
 * `!N` typed in a GitHub checkout can only mean its PR.
 */
export function reviewFetchRef(
  ref: MrParsedRef | undefined,
  iid: number,
  remote: string | undefined,
): string {
  if (ref?.fetchRef) return ref.fetchRef;
  const github = ref?.sigil === '#' || forgeOfRemote(remote) === 'github';
  return github ? `pull/${iid}/head` : `merge-requests/${iid}/head`;
}

/**
 * Expand supplied var values: the raw value plus, for `kind: mr` vars, the
 * parsed companions (`<key>_iid`, `<key>_url`, `<key>_project`,
 * `<key>_host`). `extra` merges verbatim (used by the MR action for
 * `<key>_title`/`<key>_branch`/`worktree`).
 */
export function expandVars(
  def: WorkflowDef,
  vars: Record<string, string>,
  extra?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    const key = camelKey(k);
    out[key] = v;
    const spec = def.vars?.find((s) => s.key === key);
    if (spec?.kind === 'mr') {
      const ref = parseMrRef(v);
      if (ref?.iid) out[`${key}_iid`] = ref.iid;
      if (ref?.url) out[`${key}_url`] = ref.url;
      if (ref?.project) out[`${key}_project`] = ref.project;
      if (ref?.host) out[`${key}_host`] = ref.host;
    }
  }
  return { ...out, ...extra };
}

/** Var key → environment variable name (`mrUrl` → `MR_URL`, `mr-url` → `MR_URL`). */
export function envName(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .replace(/[^A-Za-z0-9_]/g, '')
    .toUpperCase();
}

/**
 * `KEY='value' ` env prefix for a launched command — workflow vars ride the
 * shell env, so `command:` scripts read `$MR` and agent processes pass the
 * vars down to anything they spawn. `AXN_WORKFLOW`/`AXN_STATE`/`AXN_ACTION`
 * join in, namespaced.
 */
export function envPrefix(vars: Record<string, string>): string {
  return Object.entries(vars)
    .filter(([k]) => envName(k))
    .map(([k, v]) => `${envName(k)}=${shellWord(v)} `)
    .join('');
}
