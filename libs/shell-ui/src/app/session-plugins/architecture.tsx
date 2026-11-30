import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bot,
  Box,
  ClipboardCopy,
  FileCode2,
  FileText,
  FolderTree,
  House,
  Layers,
  RefreshCw,
  TriangleAlert,
  Workflow,
} from 'lucide-react';
import { i18n } from '../../i18n';
import { shellServices } from '../../services';
import { shellQuote } from '../../shellQuote';
import type { AgentCli, EditorTab } from '../../types';
import { EmptyState } from '../EmptyState';
import { PanelHeader, PanelHeaderButton, PanelHeaderChip, PanelHeaderSpacer } from '../PanelHeader';
import { primaryButtonClass, quietButtonClass, secondaryButtonClass } from '../chromeStyles';
import type { PluginApi, SessionViewContext, SessionViewPlugin } from './plugin';
import { relativeAgo } from './relativeTime';
import {
  CURATED_FILE,
  c4InitCommand,
  c4RenderCommand,
  dependents,
  loadArchitecture,
  resolveRepo,
  type ArchitectureSnapshot,
  type C4Workdir,
  type CuratedComponent,
} from './architectureModel';

type SessionApi = SessionViewContext & PluginApi;
type OpenTab = (tab: { path: string; kind: 'editor' | 'browser' | 'preview' }) => void;

/** Seeds an agent to write a whole-system C4 decomposition. */
export function decomposePrompt(title: string): string {
  return `Use the c4-decomposition skill to write a C4 decomposition of this whole repository: run axn-dev c4model init --title ${JSON.stringify(title)}, fill every level from the source you inspect, then run axn-dev c4model render on that directory.`;
}

/** Pasted into an agent session to create the curated file. */
export const CURATE_PROMPT =
  'Use the axn-term-architecture skill to write .axn-dev/architecture/architecture.yaml for this repository from the source you inspect.';

/** Pasted into an agent session to bring an existing curated file up to date. */
export const UPDATE_CURATED_PROMPT =
  'Use the axn-term-architecture skill to bring .axn-dev/architecture/architecture.yaml up to date with this repository: check every component, path and dependency against the source you inspect, fix what changed, add what is missing and drop what is gone.';

const AGENT_CLIS: readonly AgentCli[] = ['claude', 'devin', 'codex', 'agy'];

/**
 * The line that starts `agent` interactively with `prompt` as its first
 * message. Unknown CLIs get the prompt as their first argument.
 */
export function agentLaunchLine(agent: string, prompt: string): string {
  const q = shellQuote(prompt);
  switch (agent) {
    case 'devin':
      return `devin -- ${q}`;
    case 'agy':
      return `agy -i ${q}`;
    default:
      return `${agent} ${q}`;
  }
}

type LoadState =
  | { kind: 'idle' }
  | { kind: 'not-a-repo'; cwd: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; snap: ArchitectureSnapshot };

const cardClass =
  'rounded-[var(--radius-lg)] bg-[var(--raised)] p-3 shadow-[0_0_0_1px_var(--hairline)]';
const chipClass =
  'inline-flex items-center gap-1 rounded-full bg-[var(--fill-1)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]';
const linkClass =
  'rounded-[var(--radius-sm)] text-left text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline';

const docRowClass =
  'flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1 text-left text-xs hover:bg-[var(--fill-1)] disabled:cursor-default disabled:hover:bg-transparent';
const docIconClass = 'h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]';
const docFileClass = 'ml-auto truncate font-mono text-[11px] text-[var(--text-tertiary)]';

const joinPath = (root: string, rel: string) =>
  rel.startsWith('/') ? rel : `${root.replace(/\/$/, '')}/${rel.replace(/^\.\//, '')}`;

function SectionTitle({ icon, title, badge }: { icon: ReactNode; title: ReactNode; badge?: ReactNode }) {
  return (
    <h3 className="mb-2 flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)] [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:text-[var(--text-secondary)]">
      {icon}
      {title}
      {badge}
    </h3>
  );
}

function SourceBadge({ curated }: { curated: boolean }) {
  const { t } = useLingui();
  return (
    <span
      data-tip={
        curated
          ? t`Written by people or agents and committed to the repository`
          : t`Read off the file tree by axn-dev — facts, not design`
      }
      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
        curated
          ? 'bg-[var(--fill-accent)] text-[var(--accent)]'
          : 'bg-[var(--fill-1)] text-[var(--text-secondary)]'
      }`}
    >
      {curated ? <Trans>Curated</Trans> : <Trans>Inferred</Trans>}
    </span>
  );
}

function ComponentRow({
  component,
  root,
  missing,
  selected,
  usedBy,
  onSelect,
  openTab,
}: {
  component: CuratedComponent;
  root: string;
  missing: Set<string>;
  selected: boolean;
  usedBy: CuratedComponent[];
  onSelect: (id: string) => void;
  openTab?: OpenTab;
}) {
  const { t } = useLingui();
  return (
    <div
      id={`arch-component-${component.id}`}
      className={`rounded-[var(--radius-md)] px-2.5 py-2 ${selected ? 'bg-[var(--fill-accent)]' : ''}`}
    >
      <button type="button" onClick={() => onSelect(component.id)} className="flex w-full items-baseline gap-2 text-left">
        <span className="text-[13px] font-medium text-[var(--text-primary)]">{component.name}</span>
        {component.kind && <span className={chipClass}>{component.kind}</span>}
        <span className="ml-auto font-mono text-[11px] text-[var(--text-tertiary)]">{component.id}</span>
      </button>
      {component.description && (
        <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">{component.description}</p>
      )}
      {component.paths.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
          {component.paths.map((p) =>
            missing.has(p) ? (
              <span key={p} data-tip={t`Not found in this checkout`} className="text-[var(--orange)] line-through">
                {p}
              </span>
            ) : openTab ? (
              <button
                key={p}
                type="button"
                className={linkClass}
                data-tip={t`Open in a tab`}
                onClick={() => openTab({ path: joinPath(root, p), kind: /\.[^/]+$/.test(p) ? 'editor' : 'browser' })}
              >
                {p}
              </button>
            ) : (
              <span key={p} className="text-[var(--text-primary)]">{p}</span>
            ),
          )}
        </div>
      )}
      {(component.dependsOn.length > 0 || usedBy.length > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
          {component.dependsOn.map((id) => (
            <button key={`d-${id}`} type="button" className={chipClass} onClick={() => onSelect(id)} data-tip={t`Depends on ${id}`}>
              <ArrowRight className="h-3 w-3" />
              {id}
            </button>
          ))}
          {usedBy.map(({ id: user }) => (
            <button key={`u-${user}`} type="button" className={chipClass} onClick={() => onSelect(user)} data-tip={t`Used by ${user}`}>
              <ArrowLeft className="h-3 w-3" />
              {user}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function CuratedSection({
  snap,
  openTab,
  onPrepare,
}: {
  snap: ArchitectureSnapshot;
  openTab?: OpenTab;
  /** Starts the agent with `prompt`; unset when no agent is configured. */
  onPrepare?: (prompt: string) => void;
}) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<string>();
  const select = (id: string) => {
    setSelected(id);
    document.getElementById(`arch-component-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  const root = snap.repo.root;

  if (snap.curatedError) {
    return (
      <section className={cardClass}>
        <SectionTitle icon={<Workflow />} title={<Trans>Components</Trans>} badge={<SourceBadge curated />} />
        <p role="alert" className="text-xs text-[var(--orange)]">{snap.curatedError}</p>
      </section>
    );
  }
  if (!snap.curated) {
    return (
      <section className={cardClass}>
        <SectionTitle icon={<Workflow />} title={<Trans>Components</Trans>} badge={<SourceBadge curated />} />
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          <Trans>
            This repository has no <code className="font-mono">{CURATED_FILE}</code> yet. Ask an agent to write it — it
            names the components, what each is responsible for, the paths that implement it and what it depends on.
          </Trans>
        </p>
        <div className="mt-2.5 flex flex-wrap gap-2">
          {onPrepare && (
            <button
              type="button"
              className={primaryButtonClass}
              onClick={() => onPrepare(CURATE_PROMPT)}
              data-tip={t`Opens a tab running the agent in the repository root`}
            >
              <Bot className="h-3.5 w-3.5" />
              <Trans>Prepare with agent</Trans>
            </button>
          )}
          <button
            type="button"
            className={secondaryButtonClass}
            onClick={() => void shellServices()?.copyText(CURATE_PROMPT)}
            data-tip={t`Paste it into an agent session in this repository`}
          >
            <ClipboardCopy className="h-3.5 w-3.5" />
            <Trans>Copy agent prompt</Trans>
          </button>
        </div>
      </section>
    );
  }
  const { model, issues } = snap.curated;
  const missing = new Set(snap.missingPaths);
  const missingCount = missing.size;
  return (
    <section className={cardClass}>
      <SectionTitle icon={<Workflow />} title={<Trans>Components</Trans>} badge={<SourceBadge curated />} />
      {(model.system?.name || model.system?.description) && (
        <div className="mb-2 text-xs leading-relaxed">
          {model.system?.name && (
            <div className="text-[13px] font-medium text-[var(--text-primary)]">{model.system.name}</div>
          )}
          {model.system?.description && <p className="text-[var(--text-secondary)]">{model.system.description}</p>}
        </div>
      )}
      {(issues.length > 0 || missing.size > 0) && (
        <ul className="mb-2 space-y-0.5 text-xs text-[var(--orange)]">
          {issues.map((issue) => (
            <li key={issue} className="flex gap-1.5">
              <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
              {issue}
            </li>
          ))}
          {missing.size > 0 && (
            <li className="flex gap-1.5">
              <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" />
              <Trans>{missingCount} referenced paths do not exist in this checkout.</Trans>
            </li>
          )}
        </ul>
      )}
      {model.components.length === 0 ? (
        <p className="text-xs text-[var(--text-secondary)]"><Trans>No components listed.</Trans></p>
      ) : (
        <div className="-mx-1 divide-y divide-[var(--hairline)]">
          {model.components.map((c) => (
            <ComponentRow
              key={c.id}
              component={c}
              root={root}
              missing={missing}
              selected={selected === c.id}
              usedBy={dependents(model, c.id)}
              onSelect={select}
              openTab={openTab}
            />
          ))}
        </div>
      )}
      <div className="mt-2.5 flex flex-wrap gap-2">
        {onPrepare && (
          <button
            type="button"
            className={secondaryButtonClass}
            onClick={() => onPrepare(UPDATE_CURATED_PROMPT)}
            data-tip={t`Opens a tab where the agent checks the file against the source and fixes what changed`}
          >
            <Bot className="h-3.5 w-3.5" />
            <Trans>Update with agent</Trans>
          </button>
        )}
        <button
          type="button"
          className={quietButtonClass}
          onClick={() => void shellServices()?.copyText(UPDATE_CURATED_PROMPT)}
          data-tip={t`Paste it into an agent session in this repository`}
        >
          <ClipboardCopy className="h-3.5 w-3.5" />
          <Trans>Copy agent prompt</Trans>
        </button>
        {openTab && (
          <button
            type="button"
            className={quietButtonClass}
            onClick={() => openTab({ path: joinPath(root, CURATED_FILE), kind: 'editor' })}
            data-tip={CURATED_FILE}
          >
            <FileCode2 className="h-3.5 w-3.5" />
            <Trans>Edit file</Trans>
          </button>
        )}
      </div>
    </section>
  );
}

function C4Section({
  snap,
  openTab,
  busy,
  onDecompose,
  onScaffold,
  onRender,
}: {
  snap: ArchitectureSnapshot;
  openTab?: OpenTab;
  /** An axn-dev c4model call is running. */
  busy: boolean;
  onDecompose?: () => void;
  onScaffold: () => void;
  onRender: (w: C4Workdir) => void;
}) {
  const { t } = useLingui();
  const root = snap.repo.root;
  const open = (path: string) => openTab?.({ path: joinPath(root, path), kind: 'preview' });
  const actions = (
    <div className="mt-2.5 flex flex-wrap gap-2">
      {onDecompose && (
        <button
          type="button"
          className={snap.c4.length ? secondaryButtonClass : primaryButtonClass}
          onClick={onDecompose}
          data-tip={t`Opens a tab where the agent runs axn-dev c4model init, fills the levels and renders them`}
        >
          <Bot className="h-3.5 w-3.5" />
          <Trans>Decompose with agent</Trans>
        </button>
      )}
      <button
        type="button"
        className={quietButtonClass}
        onClick={onScaffold}
        disabled={busy}
        data-tip={t`Runs axn-dev c4model init — empty level stubs to fill yourself`}
      >
        <Layers className="h-3.5 w-3.5" />
        <Trans>Scaffold</Trans>
      </button>
    </div>
  );
  return (
    <section className={cardClass}>
      <SectionTitle icon={<Layers />} title={<Trans>C4 decompositions</Trans>} badge={<SourceBadge curated />} />
      {snap.c4Error && (
        <p role="alert" className="mb-2 break-words text-xs text-[var(--orange)]">{snap.c4Error}</p>
      )}
      {snap.c4.length === 0 ? (
        <>
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            <Trans>
              None yet. <code className="font-mono">axn-dev c4model init</code> creates one under{' '}
              <code className="font-mono">.axn-dev/c4model/</code>; the c4-decomposition skill fills its levels.
            </Trans>
          </p>
          {actions}
        </>
      ) : (
        <div className="space-y-2.5">
          {snap.c4.map((w: C4Workdir) => (
            <div key={w.slug}>
              <div className="flex items-baseline gap-2">
                <span className="text-[13px] font-medium text-[var(--text-primary)]">{w.title}</span>
                {w.date && <span className="text-[11px] text-[var(--text-tertiary)]">{w.date}</span>}
                <span className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    className={quietButtonClass}
                    onClick={() => onRender(w)}
                    disabled={busy || !w.levels.some((l) => l.written)}
                    data-tip={t`Runs axn-dev c4model render — assembles the levels into c4-decomposition.md`}
                  >
                    <FileText className="h-3.5 w-3.5" />
                    {w.rendered ? <Trans>Render again</Trans> : <Trans>Render</Trans>}
                  </button>
                </span>
              </div>
              <ul className="mt-1.5 flex flex-col" data-testid="c4-documents">
                {w.rendered && (
                  <li>
                    <button
                      type="button"
                      disabled={!openTab}
                      onClick={() => open(w.rendered!)}
                      data-tip={t`All levels in one document, as assembled by Render`}
                      className={docRowClass}
                    >
                      <BookOpen className={docIconClass} />
                      <span className="text-[var(--text-primary)]">
                        <Trans>Full document</Trans>
                      </span>
                      <span className={docFileClass}>c4-decomposition.md</span>
                    </button>
                  </li>
                )}
                {w.levels.map((l, i) => {
                  const n = Number(/^\d+/.exec(l.file)?.[0] ?? i + 1);
                  return (
                    <li key={l.file}>
                      <button
                        type="button"
                        disabled={!openTab}
                        onClick={() => open(l.path)}
                        data-tip={l.written ? (l.hasDiagram ? t`Written, with a diagram` : t`Written`) : t`Still the stub from init`}
                        className={`${docRowClass} ${l.written ? '' : 'opacity-60'}`}
                      >
                        {l.hasDiagram ? <Workflow className={docIconClass} /> : <FileText className={docIconClass} />}
                        <span className="text-[var(--text-primary)]">
                          <Trans>
                            Level {n} · {l.label}
                          </Trans>
                        </span>
                        {!l.written && (
                          <span className="text-[11px] text-[var(--text-tertiary)]">
                            <Trans>stub</Trans>
                          </span>
                        )}
                        <span className={docFileClass}>{l.file}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {actions}
        </div>
      )}
    </section>
  );
}

function InferredSections({
  snap,
  scanning,
  onScan,
}: {
  snap: ArchitectureSnapshot;
  scanning: boolean;
  onScan: () => void;
}) {
  const { t } = useLingui();
  if (snap.scanError || !snap.scan) {
    return (
      <section className={`${cardClass} lg:col-span-2`}>
        <SectionTitle icon={<Box />} title={<Trans>Repository scan</Trans>} badge={<SourceBadge curated={false} />} />
        {snap.scanError ? (
          <>
            <p role="alert" className="break-words text-xs text-[var(--orange)]">{snap.scanError}</p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              <Trans>The scan needs a current axn-dev on the PATH of the session's login shell.</Trans>
            </p>
          </>
        ) : (
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            <Trans>
              <code className="font-mono">axn-dev c4model scan</code> reads the file tree, manifests and README of
              this commit. The result is kept until the commit changes.
            </Trans>
          </p>
        )}
        <button type="button" className={`${secondaryButtonClass} mt-2.5`} onClick={onScan} disabled={scanning}>
          <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
          {scanning ? <Trans>Scanning…</Trans> : <Trans>Scan repository</Trans>}
        </button>
      </section>
    );
  }
  const scan = snap.scan;
  const ago = snap.scannedAt ? relativeAgo(snap.scannedAt) : null;
  const sources = Object.entries(scan.sources).sort(([, a], [, b]) => b - a);
  return (
    <>
      <section className={cardClass}>
        <SectionTitle
          icon={<Box />}
          title={<Trans>Repository</Trans>}
          badge={
            <>
              <SourceBadge curated={false} />
              {ago && <span className="ml-auto text-[11px] font-normal text-[var(--text-tertiary)]"><Trans>scanned {ago}</Trans></span>}
              <button
                type="button"
                className={`${quietButtonClass} ${ago ? '' : 'ml-auto'}`}
                onClick={onScan}
                disabled={scanning}
                data-tip={t`Run axn-dev c4model scan again`}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
                <Trans>Rescan</Trans>
              </button>
            </>
          }
        />
        {scan.git?.remote && <p className="break-all font-mono text-[11px] text-[var(--text-secondary)]">{scan.git.remote}</p>}
        {scan.readme && (
          <p className="mt-2 line-clamp-6 whitespace-pre-line text-xs leading-relaxed text-[var(--text-secondary)]">
            {scan.readme.excerpt}
          </p>
        )}
        {scan.notables.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5" data-tip={t`Infrastructure files found in the repository`}>
            {scan.notables.map((n) => (
              <span key={n} className={`${chipClass} font-mono`}>{n}</span>
            ))}
          </div>
        )}
      </section>
      <section className={cardClass}>
        <SectionTitle icon={<FileCode2 />} title={<Trans>Projects and source files</Trans>} badge={<SourceBadge curated={false} />} />
        {scan.manifests.length ? (
          <div className="-mx-1 divide-y divide-[var(--hairline)]">
            {scan.manifests.map((m) => (
              <div key={m.file} className="px-1 py-1.5">
                <div className="text-xs">
                  <span className="font-mono text-[var(--text-primary)]">{m.file}</span>{' '}
                  <span className="text-[var(--text-tertiary)]">· {m.kind}</span>
                </div>
                {m.summary && <p className="mt-0.5 break-words text-[11px] text-[var(--text-secondary)]">{m.summary}</p>}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-secondary)]"><Trans>No supported manifests found.</Trans></p>
        )}
        {sources.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {sources.map(([ext, count]) => (
              <span key={ext} className={chipClass}>
                .{ext} <span className="tabular-nums text-[var(--text-tertiary)]">{count}</span>
              </span>
            ))}
          </div>
        )}
      </section>
      <section className={`${cardClass} lg:col-span-2`}>
        <SectionTitle icon={<FolderTree />} title={<Trans>Repository map</Trans>} badge={<SourceBadge curated={false} />} />
        <pre className="max-h-72 overflow-auto whitespace-pre font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
          {scan.tree.join('\n')}
        </pre>
      </section>
    </>
  );
}

export function ArchitectureView({
  tab,
  api,
  isVisible,
  agent,
}: {
  tab: EditorTab;
  api: SessionApi;
  isVisible: boolean;
  /** CLI "Prepare with agent" launches; empty hides the button. */
  agent: string;
}) {
  const { t } = useLingui();
  const [state, setState] = useState<LoadState>({ kind: 'idle' });
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [c4Busy, setC4Busy] = useState(false);
  const seq = useRef(0);
  // The api is rebuilt with every session snapshot — read it through a ref so
  // effects only follow the tab's repo.
  const apiRef = useRef(api);
  apiRef.current = api;
  const dir = tab.path;

  const load = useCallback(
    async (scanMode: 'cached' | 'run') => {
      const run = ++seq.current;
      const io = apiRef.current;
      setLoading(true);
      if (scanMode === 'run') setScanning(true);
      try {
        const repo = await resolveRepo(io, dir).catch((e: Error) => {
          if (e.message === 'not-a-repo') return null;
          throw e;
        });
        if (run !== seq.current) return;
        if (!repo) {
          setState({ kind: 'not-a-repo', cwd: dir });
          return;
        }
        const snap = await loadArchitecture(io, repo, scanMode);
        if (run === seq.current) setState({ kind: 'ready', snap });
      } catch (e) {
        if (run === seq.current) setState({ kind: 'error', message: (e as Error).message ?? String(e) });
      } finally {
        if (run === seq.current) {
          setLoading(false);
          setScanning(false);
        }
      }
    },
    [dir],
  );

  // Coming to the front re-reads the repo's curated files (cheap) and picks
  // up this commit's scan if one ran — axn-dev itself runs only on request.
  useEffect(() => {
    if (isVisible) void load('cached');
  }, [isVisible, load]);

  const snap = state.kind === 'ready' ? state.snap : undefined;
  const cwd = state.kind === 'not-a-repo' ? state.cwd : undefined;
  const name = snap?.scan?.name ?? (snap?.repo.root ?? dir).split('/').pop();
  const openTab: OpenTab = (t) => apiRef.current.openTab(t);
  const runC4 = async (command: string) => {
    if (!snap) return;
    setC4Busy(true);
    try {
      await apiRef.current.exec(command, snap.repo.root);
      await load('cached');
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      setState((s) => (s.kind === 'ready' ? { kind: 'ready', snap: { ...s.snap, c4Error: message } } : s));
    } finally {
      setC4Busy(false);
    }
  };
  const decompose =
    agent && snap
      ? () =>
          apiRef.current.openSubShell(
            agentLaunchLine(agent, decomposePrompt(`${name} system`)),
            snap.repo.root,
            i18n._(msg`C4 agent`),
            (AGENT_CLIS as readonly string[]).includes(agent) ? (agent as AgentCli) : undefined,
          )
      : undefined;
  const prepare =
    agent && snap
      ? (prompt: string) =>
          apiRef.current.openSubShell(
            agentLaunchLine(agent, prompt),
            snap.repo.root,
            i18n._(msg`Architecture agent`),
            (AGENT_CLIS as readonly string[]).includes(agent) ? (agent as AgentCli) : undefined,
          )
      : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--bg)]">
      <PanelHeader
        icon={<House />}
        title={<Trans>Architecture</Trans>}
        meta={
          <PanelHeaderChip title={snap?.repo.root ?? dir}>
            {name}
            {snap?.scan?.git?.branch && ` · ${snap.scan.git.branch}`}
            {snap && snap.repo.commit !== 'no-commit' && ` @ ${snap.repo.commit.slice(0, 7)}`}
          </PanelHeaderChip>
        }
      >
        <PanelHeaderSpacer />
        <PanelHeaderButton title={t`Reload the architecture files`} onClick={() => void load('cached')}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading && !scanning ? 'animate-spin' : ''}`} />
        </PanelHeaderButton>
      </PanelHeader>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {state.kind === 'idle' && (
          <p className="text-xs text-[var(--text-secondary)]"><Trans>Reading the repository…</Trans></p>
        )}
        {cwd !== undefined && (
          <EmptyState
            icon={<House />}
            title={<Trans>Not inside a Git repository</Trans>}
            description={<Trans><b>{cwd}</b> is not inside a Git repository.</Trans>}
          />
        )}
        {state.kind === 'error' && (
          <p role="alert" className="text-xs text-[var(--orange)]">{state.message}</p>
        )}
        {snap && (
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="space-y-3 lg:col-span-2">
              <CuratedSection snap={snap} openTab={openTab} onPrepare={prepare} />
              <C4Section
                snap={snap}
                openTab={openTab}
                busy={c4Busy}
                onDecompose={decompose}
                onScaffold={() => void runC4(c4InitCommand(`${name} system`))}
                onRender={(w) => void runC4(c4RenderCommand(w.path))}
              />
            </div>
            <InferredSections snap={snap} scanning={scanning} onScan={() => void load('run')} />
          </div>
        )}
      </div>
    </div>
  );
}

/** Opens (or brings back) the session's architecture tab for its repo. */
export async function openArchitectureTab(ctx: SessionApi): Promise<void> {
  const cwd = (await ctx.getCwd().catch(() => null)) || ctx.session.cwd;
  if (!cwd) return;
  const repo = await resolveRepo(ctx, cwd).catch(() => null);
  ctx.openTab({ kind: 'plugin', path: repo?.root ?? cwd, label: i18n._(msg`Architecture`) });
}

export const architecturePlugin: SessionViewPlugin = {
  id: 'architecture',
  title: 'Architecture',
  logo: 'House',
  version: '0.1.0',
  // Opt-in: the inferred half needs axn-dev, which most installs lack.
  defaultEnabled: false,
  settings: [
    {
      key: 'agent',
      label: 'Agent for "Prepare with agent"',
      description:
        'CLI started in a sub-shell tab to write architecture.yaml (it must be on PATH in the session environment). Off hides the button.',
      type: 'string',
      options: [
        { value: '', label: 'Off' },
        { value: 'claude', label: 'Claude' },
        { value: 'devin', label: 'Devin' },
        { value: 'codex', label: 'Codex' },
        { value: 'agy', label: 'Antigravity' },
      ],
      default: 'claude',
    },
  ],
  sessionMenuItems: (ctx) => [
    { label: i18n._(msg`Architecture`), onClick: () => void openArchitectureTab(ctx) },
  ],
  renderTab: ({ tab, isVisible, api }) => {
    const settings = (api.pluginSettings ?? {}) as { agent?: unknown };
    const agent = typeof settings.agent === 'string' ? settings.agent : 'claude';
    return <ArchitectureView tab={tab} api={api} isVisible={isVisible} agent={agent} />;
  },
};
