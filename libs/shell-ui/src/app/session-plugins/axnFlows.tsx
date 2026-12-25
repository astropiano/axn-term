import { t } from '@lingui/core/macro';
import { lazyView } from '../lazyView';
import { sh } from '../../shellQuote';
import { load as loadYaml } from 'js-yaml';
import type { DirEntry } from '@axn-term/session-backend';
import type { SessionViewContext, PluginApi, SessionViewPlugin } from './plugin';

// The flows tab body loads on first open.
const AxnFlowsView = lazyView(() =>
  import('./axnFlowsView').then((m) => m.AxnFlowsView),
);

// ---------------------------------------------------------------------------
// Model — mirrors axn-dev's FlowInfo / FlowReportFile / FlowReport
// (packages/flow-format/src/flow-util.ts), parsed here without the CLI's
// dependency tree so the view also works on remote sessions.
// ---------------------------------------------------------------------------

export interface FlowEntry {
  /** `${file}::${name}` — stable React key, also used to open the flow. */
  key: string;
  name: string;
  description?: string;
  /** Absolute path of the .xml/.feature file. */
  file: string;
  fileName: string;
  /** Repo root that owns the flows dir. */
  root: string;
  rootName: string;
  /** 'project' = the session's repo; 'global' = an integration repo. */
  scope: 'project' | 'global';
  /** Global flow that references the session's repo (scenario or text match). */
  related?: boolean;
  adapters: string[];
  models: string[];
  /** `<scenario name>` / frontmatter scenario names referenced by the flow. */
  scenarioNames: string[];
  tags: string[];
  /** Number of steps the file lists for this flow (best-effort count). */
  stepCount?: number;
}

/** Summary of one `flow-report-*.json` — what `listFlowReports` yields. */
export interface FlowReportFile {
  file: string;
  fileName: string;
  root: string;
  rootName?: string;
  timestamp: string;
  label?: string;
  total: number;
  passed: number;
  flowNames: string[];
}

export interface FlowAssertionResult {
  that: string;
  value: string;
  passed: boolean;
  actual?: string;
  description?: string;
  notes?: string;
  repeat?: { runs: number; succeeded: number; needed: number; failures: string[] };
}

/** One artifact a flow run produced — `kind` is `picture`, `video`, `trace`, `captions`, … */
export interface FlowEvidence {
  kind: string;
  name: string;
  path: string;
  /** Manual-step index this artifact was captured at (manual runs only). */
  stepIndex?: number;
}

export interface FlowReportEntry {
  flow: string;
  model?: { provider?: string; name?: string };
  passed: boolean;
  assertions?: FlowAssertionResult[];
  response?: string;
  error?: string;
  exitCode?: number;
  durationMs?: number;
  metrics?: { id: string; name: string; value: number; unit?: string }[];
  evidence?: FlowEvidence[];
  manualSteps?: {
    stepIndex: number;
    stepDescription?: string;
    stepType?: string;
    response?: string;
    passed: boolean;
    notes?: string;
  }[];
  interactive?: { index: number; label: string; outcome: string; failedAttempts?: string[] }[];
}

export interface FlowReport {
  timestamp: string;
  durationMs?: number;
  label?: string;
  git?: { branch: string | null; commit: string; clean: boolean };
  flows: FlowReportEntry[];
}

// ---------------------------------------------------------------------------
// Flow-file parsing — regex-based, reads only what the list view shows.
// ---------------------------------------------------------------------------

const FLOW_RE = /<flow\b[^>]*>([\s\S]*?)<\/flow>/g;
const ATTR_RE = /([\w-]+)\s*=\s*"([^"]*)"/g;
const SCENARIO_RE = /<scenario\b([^>]*?)\/?>/g;
const MODEL_RE = /<model\b([^>]*?)\/?>/g;
const DESCRIPTION_RE = /<description\b[^>]*>([\s\S]*?)<\/description>/;
const TAGS_RE = /<tags\b[^>]*>([\s\S]*?)<\/tags>/;
const TAG_RE = /<tag\b[^>]*>([\s\S]*?)<\/tag>/g;
const STEP_RE = /<(usermessage|step|script|assertions|picture|video|repeat|extract|metric|stopwatch)\b/g;

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(ATTR_RE)) out[m[1]] = m[2];
  return out;
}

function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() ?? '';
}

/** `flows/e2e.xml`, `/abs/path/flows/e2e.xml` — names axn-dev considers flow files. */
export function isFlowFileName(name: string): boolean {
  return name.endsWith('.xml') || name.endsWith('.feature');
}

/** Parse one XML flow file into its `<flow>` entries. */
export function parseFlowXml(file: string, root: string, text: string, scope: FlowEntry['scope']): FlowEntry[] {
  const out: FlowEntry[] = [];
  for (const m of text.matchAll(FLOW_RE)) {
    const openTag = m[0].slice(0, m[0].indexOf('>'));
    const a = attrs(openTag);
    const name = a.name?.trim();
    if (!name) continue;
    const body = m[1];
    const scenarioNames: string[] = [];
    const adapters = new Set<string>(a.adapter ? [a.adapter] : []);
    for (const sm of body.matchAll(SCENARIO_RE)) {
      const sa = attrs(sm[1]);
      if (sa.name) scenarioNames.push(sa.name);
      if (sa.adapter) adapters.add(sa.adapter);
    }
    const models: string[] = [];
    for (const mm of body.matchAll(MODEL_RE)) {
      const ma = attrs(mm[1]);
      const model = [ma.provider, ma.name].filter(Boolean).join('/');
      if (model) models.push(model);
    }
    const tagsBody = TAGS_RE.exec(body)?.[1] ?? '';
    const tags = [...tagsBody.matchAll(TAG_RE)].map((tm) => tm[1].trim()).filter(Boolean);
    out.push({
      key: `${file}::${name}`,
      name,
      description: DESCRIPTION_RE.exec(body)?.[1].trim() || undefined,
      file,
      fileName: baseName(file),
      root,
      rootName: baseName(root),
      scope,
      adapters: [...adapters],
      models,
      scenarioNames,
      tags,
      stepCount: body.match(STEP_RE)?.length,
    });
  }
  return out;
}

interface FeatureFrontmatter {
  scenarios?: { name?: string; adapter?: string }[];
  models?: { provider?: string; name?: string }[];
  tags?: string[];
  adapter?: string;
  orchestrator?: string;
}

/**
 * Parse one `.feature` file: each `Scenario:`/`Scenario Outline:` section is a
 * flow; the YAML frontmatter carries scenarios/models/tags. Descriptions are
 * the free text lines between the `Scenario:` heading and its first step.
 */
export function parseFlowFeature(file: string, root: string, text: string, scope: FlowEntry['scope']): FlowEntry[] {
  let fm: FeatureFrontmatter = {};
  let body = text;
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (fmMatch) {
    try {
      fm = (loadYaml(fmMatch[1]) as FeatureFrontmatter) ?? {};
    } catch {
      fm = {};
    }
    body = text.slice(fmMatch[0].length);
  }
  const fmScenarios = (fm.scenarios ?? []).map((s) => s?.name).filter((n): n is string => !!n);
  const fmAdapters = new Set<string>([
    ...(fm.adapter ? [fm.adapter] : []),
    ...(fm.scenarios ?? []).flatMap((s) => (s?.adapter ? [s.adapter] : [])),
  ]);
  const fmModels = (fm.models ?? [])
    .map((m) => [m?.provider, m?.name].filter(Boolean).join('/'))
    .filter(Boolean);

  const out: FlowEntry[] = [];
  const lines = body.split('\n');
  let pendingTags: string[] = [];
  let current: FlowEntry | null = null;
  let stepCount = 0;
  const flush = () => {
    if (current) {
      current.stepCount = stepCount;
      out.push(current);
    }
    current = null;
    stepCount = 0;
  };
  const STEP_LINE = /^\s*(Given|When|Then|And|But|\*)\b/;
  for (const line of lines) {
    const tagLine = /^\s*@([\w-]+)/.exec(line);
    if (tagLine) {
      pendingTags.push(tagLine[1]);
      continue;
    }
    const scenario = /^\s*Scenario(?:\s+Outline)?\s*:\s*(.+?)\s*$/.exec(line);
    if (scenario) {
      flush();
      current = {
        key: `${file}::${scenario[1]}`,
        name: scenario[1],
        file,
        fileName: baseName(file),
        root,
        rootName: baseName(root),
        scope,
        adapters: [...fmAdapters],
        models: [...fmModels],
        scenarioNames: [...fmScenarios],
        tags: [...pendingTags, ...(fm.tags ?? [])],
      };
      pendingTags = [];
      continue;
    }
    if (current) {
      if (!current.description && !STEP_LINE.test(line) && line.trim() && !/^\s*(Feature|Examples|Background|Rule)\b/.test(line) && !/^\s*\|/.test(line)) {
        current.description = line.trim();
      }
      if (STEP_LINE.test(line)) stepCount++;
    }
  }
  flush();
  return out;
}

/** Dispatch on extension; unknown/garbled files yield no entries. */
export function parseFlowFile(file: string, root: string, text: string, scope: FlowEntry['scope']): FlowEntry[] {
  return file.endsWith('.feature')
    ? parseFlowFeature(file, root, text, scope)
    : parseFlowXml(file, root, text, scope);
}

// ---------------------------------------------------------------------------
// Report parsing
// ---------------------------------------------------------------------------

export function parseFlowReport(text: string): FlowReport | null {
  try {
    const data = JSON.parse(text) as FlowReport;
    if (!Array.isArray(data?.flows)) return null;
    return data;
  } catch {
    return null;
  }
}

const REPORT_NAME_RE = /^flow-report-(?:(.+)-)?(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z)\.json$/;

/**
 * Summary of one report file — the label comes from the filename
 * (`flow-report-<label>-<ts>.json`) or `report.label`, the pass counts from
 * the entries. Returns null for files that don't parse.
 */
export function flowReportSummary(file: string, root: string, text: string): FlowReportFile | null {
  const report = parseFlowReport(text);
  if (!report) return null;
  const fileName = baseName(file);
  const m = REPORT_NAME_RE.exec(fileName);
  const entries = report.flows ?? [];
  return {
    file,
    fileName,
    root,
    rootName: baseName(root),
    timestamp: report.timestamp ?? m?.[2] ?? '',
    label: report.label ?? m?.[1],
    total: entries.length,
    passed: entries.filter((e) => e.passed).length,
    flowNames: entries.map((e) => e.flow),
  };
}

/** Report timestamps store `:`/`.` as `-` (`2026-09-05T09-57-38-027Z`). */
export function formatFlowTimestamp(ts: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z?$/.exec(ts);
  const iso = m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ? `.${m[5]}` : ''}Z` : ts;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? ts : d.toLocaleString();
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

/** Latest report (reports are newest-first) containing the flow — serve's status column. */
export function latestReportFor(flow: FlowEntry, reports: FlowReportFile[]): FlowReportFile | null {
  return reports.find((r) => r.flowNames.includes(flow.name)) ?? null;
}

export function flowMatches(f: FlowEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = `${f.name} ${f.fileName} ${f.rootName} ${f.description ?? ''} ${f.tags.join(' ')}`.toLowerCase();
  return haystack.includes(q);
}

// ---------------------------------------------------------------------------
// Discovery — all through the session-bound probe so remote sessions work too
// ---------------------------------------------------------------------------

/** The filesystem/exec surface the loader needs — built from the plugin ctx. */
export interface FlowProbe {
  exec: (command: string, cwd?: string) => Promise<string>;
  readFile: (path: string, cwd?: string) => Promise<string>;
  /** Binary read for evidence thumbnails — absent on backends without it. */
  readBytes?: (path: string, cwd?: string) => Promise<Uint8Array>;
  listDir: (path: string, cwd?: string) => Promise<DirEntry[] | null>;
}

export function probeFromCtx(ctx: SessionViewContext & PluginApi): FlowProbe {
  return {
    exec: (command, cwd) => ctx.exec(command, cwd),
    readFile: (path, cwd) => ctx.readFile(path, cwd),
    readBytes: ctx.readBytes ? (path, cwd) => ctx.readBytes!(path, cwd) : undefined,
    listDir: (path, cwd) => ctx.listDir(path, cwd),
  };
}

// ---------------------------------------------------------------------------
// Ordered step parsing — the flow-definition view, mirroring serve's /flow.
// DOM-based (flow XML is authored well-formed); returns null where DOMParser
// is missing or the file is malformed — the view then shows no steps.
// ---------------------------------------------------------------------------

/** One `<assert>` — `that` is the predicate kind, `value` the expected value. */
export interface FlowStepAssertion {
  that: string;
  value: string;
  description?: string;
}

/** One element of `<steps>` in document order — subset of ParsedStep. */
export interface FlowStep {
  /** Tag name: usermessage|step|script|assertions|picture|video|repeat|
   *  metric|stopwatch|extract — or a custom adapter tag. */
  type: string;
  description?: string;
  value?: string;
  src?: string;
  lang?: string;
  runner?: string;
  adapter?: string;
  name?: string;
  selector?: string;
  fullPage?: boolean;
  num?: number;
  /** repeat success rate, normalized to 0..1 */
  success?: number;
  attr?: string;
  url?: string;
  collect?: string[];
  /** Pass-through per-step args (action=, file=, adapter keys, …). */
  args?: Record<string, string>;
  /** `assertions` blocks: the asserts; other steps: their step-scoped asserts. */
  assertions?: FlowStepAssertion[];
  /** Container steps (video/repeat/metric/stopwatch): the enclosed steps. */
  children?: FlowStep[];
}

const CONTAINER_STEP_TAGS = new Set(['video', 'repeat', 'metric', 'stopwatch']);
const STEP_ARG_SKIP = new Set([
  'src', 'script', 'description', 'desc', 'adapter', 'value', 'name',
  'selector', 'fullpage', 'full-page', 'num', 'success', 'attr', 'url',
  'collect', 'lang', 'runner', 'trace',
]);

/** Direct text of an element — a step's inline code/message, excluding child elements. */
function directText(el: Element): string {
  let out = '';
  el.childNodes.forEach((n) => {
    if (n.nodeType === 3 || n.nodeType === 4) out += n.textContent;
  });
  return out.trim();
}

function parseAssertEl(el: Element, blockDesc?: string): FlowStepAssertion {
  return {
    that: el.getAttribute('that') ?? '',
    value: el.getAttribute('value') ?? '',
    description:
      (el.getAttribute('description') ??
        el.getAttribute('desc') ??
        directText(el)) ||
      blockDesc,
  };
}

function collectAsserts(el: Element): FlowStepAssertion[] {
  const asserts: FlowStepAssertion[] = [];
  // When el itself is an <assertions> block, its desc labels the group.
  const ownDesc =
    el.tagName.toLowerCase() === 'assertions'
      ? ((el.getAttribute('description') ?? el.getAttribute('desc') ?? directText(el)) || undefined)
      : undefined;
  for (const c of Array.from(el.children)) {
    const tag = c.tagName.toLowerCase();
    if (tag === 'assert') asserts.push(parseAssertEl(c, ownDesc));
    else if (tag === 'assertions') {
      const desc =
        (c.getAttribute('description') ?? c.getAttribute('desc') ?? directText(c)) || undefined;
      for (const a of Array.from(c.children)) {
        if (a.tagName.toLowerCase() === 'assert') asserts.push(parseAssertEl(a, desc));
      }
    }
  }
  return asserts;
}

function parseStepEl(el: Element): FlowStep {
  const type = el.tagName.toLowerCase();
  const g = (n: string) => el.getAttribute(n) ?? undefined;
  const step: FlowStep = {
    type,
    description: g('description') ?? g('desc'),
    src: g('src') ?? g('script'),
    lang: g('lang'),
    runner: g('runner'),
    adapter: g('adapter'),
    name: g('name'),
    selector: g('selector'),
    attr: g('attr'),
    url: g('url'),
  };
  if (el.hasAttribute('fullpage') || el.hasAttribute('full-page')) step.fullPage = true;
  const num = g('num');
  if (num !== undefined) {
    const n = parseInt(num, 10);
    if (!isNaN(n)) step.num = n;
  }
  const success = g('success');
  if (success !== undefined) {
    const n = Number(success.replace(/%$/, ''));
    if (!isNaN(n)) step.success = n > 1 ? n / 100 : n;
  }
  const collect = g('collect');
  if (collect) step.collect = collect.split(',').map((s) => s.trim()).filter(Boolean);
  const text = directText(el);
  if (text) step.value = g('value') ?? text;
  else if (g('value') !== undefined) step.value = g('value');
  const args: Record<string, string> = {};
  for (const a of Array.from(el.attributes)) {
    if (!STEP_ARG_SKIP.has(a.name)) args[a.name] = a.value;
  }
  if (Object.keys(args).length > 0) step.args = args;
  if (CONTAINER_STEP_TAGS.has(type)) {
    // In a container, <assertions> is a verify child step like anywhere in
    // <steps>; on producing steps it is a step-scoped assert instead.
    const children = Array.from(el.children)
      .filter((c) => {
        const tag = c.tagName.toLowerCase();
        return !tag.endsWith('-settings') && tag !== 'settings';
      })
      .map(parseStepEl);
    if (children.length > 0) step.children = children;
  } else {
    const asserts = collectAsserts(el);
    if (asserts.length > 0) step.assertions = asserts;
  }
  return step;
}

/** Flow-level children that are metadata, never steps — everything else
 *  renders in document order, `<steps>` unwrapping its children in place.
 *  That covers both authored placements of <assertions>: inside <steps>
 *  and as a legacy direct <flow> child (which the engine's ordered parse
 *  ignores — a viewer still shows what was written). */
const FLOW_META_TAGS = new Set([
  'steps-meta',
  'description',
  'scenarios',
  'scenario',
  'setup',
  'models',
  'model',
  'env',
  'var',
  'tags',
  'tag',
  'readiness',
  'orchestrator',
]);

function flowStepsOf(flow: Element): FlowStep[] {
  const out: FlowStep[] = [];
  for (const c of Array.from(flow.children)) {
    const tag = c.tagName.toLowerCase();
    if (tag === 'steps') {
      for (const s of Array.from(c.children)) out.push(parseStepEl(s));
    } else if (FLOW_META_TAGS.has(tag) || tag.endsWith('-settings')) {
      continue;
    } else if (tag === 'assert') {
      out.push({ type: 'assertions', assertions: [parseAssertEl(c)] });
    } else {
      out.push(parseStepEl(c));
    }
  }
  return out;
}

/**
 * Ordered step stream per `<flow name>` — `<steps>` children plus any
 * step-like elements written directly under `<flow>`, in document order.
 * `null` when DOMParser is unavailable or the file isn't well-formed XML.
 */
export function parseFlowSteps(text: string): Map<string, FlowStep[]> | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.querySelector('parsererror')) return null;
  const out = new Map<string, FlowStep[]>();
  for (const flow of Array.from(doc.querySelectorAll('flow'))) {
    const name = flow.getAttribute('name')?.trim();
    if (!name) continue;
    out.set(name, flowStepsOf(flow));
  }
  return out;
}

export interface FlowsData {
  /** Session cwd the discovery ran from. */
  cwd?: string;
  /** Session repo root — absent outside a git checkout. */
  root?: string;
  repoName?: string;
  /** Scenario directory names declared in the session repo. */
  repoScenarios: string[];
  flows: FlowEntry[];
  reports: FlowReportFile[];
  /** Roots that were scanned for flows/reports. */
  scannedRoots: string[];
  error?: string;
}

interface AxnDevConfig {
  integration?: string[];
  paths?: { flows?: string | string[]; scenarios?: string | string[] };
  repos?: Record<string, string>;
}

function parseConfig(text: string): AxnDevConfig {
  try {
    return (loadYaml(text) as AxnDevConfig) ?? {};
  } catch {
    return {};
  }
}

/** `paths.flows` can be a string or a list; default `['flows']`. */
function flowDirNames(config?: AxnDevConfig): string[] {
  const v = config?.paths?.flows;
  const names = Array.isArray(v) ? v : v ? [v] : [];
  return names.length > 0 ? names.filter((n): n is string => typeof n === 'string') : ['flows'];
}

function scenarioDirNames(config?: AxnDevConfig): string[] {
  const v = config?.paths?.scenarios;
  const names = Array.isArray(v) ? v : v ? [v] : [];
  return names.length > 0 ? names.filter((n): n is string => typeof n === 'string') : ['scenarios'];
}

function joinPath(root: string, name: string): string {
  return name.startsWith('/') ? name : `${root.replace(/\/+$/, '')}/${name}`;
}

async function readYamlFile(probe: FlowProbe, path: string): Promise<AxnDevConfig> {
  try {
    return parseConfig(await probe.readFile(path));
  } catch {
    return {};
  }
}

async function scanFlowsDir(
  probe: FlowProbe,
  root: string,
  dirName: string,
  scope: FlowEntry['scope'],
): Promise<FlowEntry[]> {
  const dir = joinPath(root, dirName);
  const entries = (await probe.listDir(dir)) ?? [];
  const flows: FlowEntry[] = [];
  for (const e of entries) {
    if (e.isDirectory || !isFlowFileName(e.name)) continue;
    const file = `${dir}/${e.name}`;
    let text = '';
    try {
      text = await probe.readFile(file);
    } catch {
      continue;
    }
    flows.push(...parseFlowFile(file, root, text, scope));
  }
  return flows;
}

async function scanReportsDir(
  probe: FlowProbe,
  root: string,
  dirName: string,
): Promise<FlowReportFile[]> {
  const dir = `${joinPath(root, dirName)}/.reports`;
  const entries = (await probe.listDir(dir)) ?? [];
  const reports: FlowReportFile[] = [];
  for (const e of entries) {
    if (e.isDirectory || !e.name.startsWith('flow-report-') || !e.name.endsWith('.json')) continue;
    const file = `${dir}/${e.name}`;
    let text = '';
    try {
      text = await probe.readFile(file);
    } catch {
      continue;
    }
    const summary = flowReportSummary(file, root, text);
    if (summary) reports.push(summary);
  }
  return reports;
}

/**
 * Discover flows for a session repo:
 * - project flows in the repo's flows dirs (default `flows/`, overridable via
 *   `paths.flows` in `<root>/.axn-dev/config.yaml`)
 * - global flows in each configured integration repo — reduced to the ones
 *   that *use the current repo*: the flow references a scenario declared in
 *   `<repo>/scenarios/`, or the file text mentions the repo name.
 * Reports are collected from every scanned flows dir's `.reports/`.
 */
export async function discoverFlows(
  probe: FlowProbe,
  opts: { cwd?: string; home?: string } = {},
): Promise<FlowsData> {
  const data: FlowsData = { flows: [], reports: [], repoScenarios: [], scannedRoots: [] };
  let cwd = opts.cwd;
  if (!cwd) return { ...data, error: 'no session cwd' };

  const root = (await probe.exec('git rev-parse --show-toplevel', cwd).catch(() => '')).trim();
  if (!root) return { ...data, cwd, error: 'not inside a git repository' };
  data.cwd = cwd;
  data.root = root;
  const repoName = baseName(root);
  data.repoName = repoName;

  const home = opts.home ?? (await probe.exec('printf %s "$HOME"', cwd).catch(() => '')).trim();
  const globalConfig = home ? await readYamlFile(probe, `${home}/.axn-dev/config.yaml`) : {};
  const localConfig = await readYamlFile(probe, `${root}/.axn-dev/config.yaml`);

  const localFlowDirs = flowDirNames(localConfig.paths?.flows ? localConfig : globalConfig);
  const localScenarioDirs = scenarioDirNames(localConfig.paths?.scenarios ? localConfig : globalConfig);
  const integrationRoots = (globalConfig.integration ?? []).filter(
    (p) => typeof p === 'string' && p !== root,
  );

  data.scannedRoots = [root, ...integrationRoots];

  // Scenario names declared in the session repo — used for the relatedness match.
  for (const dirName of localScenarioDirs) {
    const entries = (await probe.listDir(joinPath(root, dirName))) ?? [];
    for (const e of entries) if (e.isDirectory) data.repoScenarios.push(e.name);
  }

  // Project flows.
  const allFlows: FlowEntry[] = [];
  const allReports: FlowReportFile[] = [];
  for (const dirName of localFlowDirs) {
    allFlows.push(...(await scanFlowsDir(probe, root, dirName, 'project')));
    allReports.push(...(await scanReportsDir(probe, root, dirName)));
  }

  // Global flows — keep only the ones related to this repo.
  for (const intRoot of integrationRoots) {
    const intConfig = await readYamlFile(probe, `${intRoot}/.axn-dev/config.yaml`);
    const intFlowDirs = flowDirNames(intConfig.paths?.flows ? intConfig : globalConfig);
    for (const dirName of intFlowDirs) {
      const dir = joinPath(intRoot, dirName);
      const entries = (await probe.listDir(dir)) ?? [];
      for (const e of entries) {
        if (e.isDirectory || !isFlowFileName(e.name)) continue;
        const file = `${dir}/${e.name}`;
        let text = '';
        try {
          text = await probe.readFile(file);
        } catch {
          continue;
        }
        // A global flow "uses the current repo" when it runs one of the
        // repo's own scenarios, or its name/description/tags mention it —
        // per flow, so unrelated flows in the same file stay out.
        const repoMention = new RegExp(
          `\\b${repoName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
          'i',
        );
        for (const f of parseFlowFile(file, intRoot, text, 'global')) {
          const mentionsRepo = repoMention.test(
            `${f.name} ${f.description ?? ''} ${f.scenarioNames.join(' ')} ${f.tags.join(' ')}`,
          );
          if (f.scenarioNames.some((n) => data.repoScenarios.includes(n)) || mentionsRepo) {
            allFlows.push({ ...f, related: true });
          }
        }
      }
      allReports.push(...(await scanReportsDir(probe, intRoot, dirName)));
    }
  }

  data.flows = allFlows.sort((a, b) => a.name.localeCompare(b.name));
  data.reports = allReports.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return data;
}

/** The `axn-dev flow` invocation a Run button opens as a sub-shell tab. */
export function flowRunCommand(flow: Pick<FlowEntry, 'file' | 'name'>): string {
  return sh`axn-dev flow -f ${flow.file} -t ${flow.name}`;
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

export const axnFlowsPlugin: SessionViewPlugin = {
  id: 'axn-flows',
  title: 'axn-dev flows',
  version: '0.1.0',
  // Opt-in like the scenarios plugin — needs the `axn-dev` CLI on PATH.
  defaultEnabled: false,
  detect: ['axn-dev'],

  commands: [
    {
      name: 'axn-flows',
      run: (ctx) => {
        ctx.openTab({ kind: 'plugin', view: 'flows', label: 'flows' });
        return false;
      },
    },
  ],

  // Right-click a session → "Flows": opens the flows tab bound to that
  // session's repo (per plugin+view dedupe — reopening just activates it).
  sessionMenuItems: (ctx) => [
    {
      label: t`Flows`,
      onClick: () => ctx.openTab({ kind: 'plugin', view: 'flows', label: 'flows' }),
    },
  ],

  renderSessionTab: (ctx, tab) =>
    tab.view === 'flows' ? <AxnFlowsView ctx={ctx} /> : null,
};
