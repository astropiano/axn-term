import { t } from '@lingui/core/macro';
import { Trans, Plural } from '@lingui/react/macro';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  FileCode,
  FileJson,
  FlaskConical,
  GitBranch,
  Image,
  Loader2,
  Play,
  RefreshCw,
  Tag,
  Video,
  X,
  FileDown,
} from 'lucide-react';
import { ghostButtonClass } from '../chromeStyles';
import { PanelSearch } from '../SessionPanel';
import { toggleCollapsedGroup, useCollapsedGroup } from '../collapsedGroups';
import type { SessionViewContext, PluginApi } from './plugin';
import {
  discoverFlows,
  flowMatches,
  flowRunCommand,
  formatDuration,
  formatFlowTimestamp,
  latestReportFor,
  parseFlowReport,
  parseFlowSteps,
  probeFromCtx,
  type FlowEntry,
  type FlowEvidence,
  type FlowStep,
  type FlowStepAssertion,
  type FlowProbe,
  type FlowReport,
  type FlowReportEntry,
  type FlowReportFile,
  type FlowsData,
} from './axnFlows';

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

const iconBtn =
  'rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:opacity-40';

function StatusPill({ passed, label }: { passed: boolean | null; label?: string }) {
  if (passed === null) {
    return (
      <span className="shrink-0 rounded bg-[var(--surface)] px-1.5 text-[11px] text-[var(--text-secondary)]">
        {label ?? '—'}
      </span>
    );
  }
  return (
    <span
      className={`shrink-0 rounded px-1.5 text-[11px] font-semibold ${
        passed
          ? 'bg-[color-mix(in_srgb,var(--green)_15%,transparent)] text-[var(--green)]'
          : 'bg-[color-mix(in_srgb,var(--red)_15%,transparent)] text-[var(--red)]'
      }`}
    >
      {label ?? (passed ? 'passed' : 'failed')}
    </span>
  );
}

function MetaBadge({ children, tip }: { children: React.ReactNode; tip?: string }) {
  return (
    <span
      className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--surface)] px-1 font-mono text-[11px] text-[var(--text-secondary)]"
      data-tip={tip}
    >
      {children}
    </span>
  );
}

function ScopeBadge({ scope, related }: { scope: 'project' | 'global'; related?: boolean }) {
  const isProject = scope === 'project';
  return (
    <span
      className={`shrink-0 rounded px-1 text-[11px] ${
        isProject
          ? 'bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] text-[var(--accent)]'
          : 'bg-[color-mix(in_srgb,var(--violet)_15%,transparent)] text-[var(--violet)]'
      }`}
      data-tip={
        isProject
          ? t`flow declared in this repo`
          : related
            ? t`global flow that uses this repo`
            : t`global flow from an integration repo`
      }
    >
      {isProject ? 'project' : related ? 'global · related' : 'global'}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Flows section — serve's table, as rows
// ---------------------------------------------------------------------------

function FlowRow({
  flow,
  lastReport,
  onRun,
  onOpenFile,
  onOpenFlow,
  onLatestReport,
}: {
  flow: FlowEntry;
  lastReport: FlowReportFile | null;
  onRun: (flow: FlowEntry) => void;
  onOpenFile: (flow: FlowEntry) => void;
  onOpenFlow: (flow: FlowEntry) => void;
  onLatestReport: (report: FlowReportFile, flowName?: string) => void;
}) {
  const lastPassed = lastReport ? lastReport.passed === lastReport.total : null;
  return (
    <div className="group px-3 py-1.5 hover:bg-[var(--surface)]">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <button
              type="button"
              onClick={() => onOpenFlow(flow)}
              className="text-left font-mono text-xs font-semibold text-[var(--text-primary)] hover:text-[var(--accent)]"
            >
              {flow.name}
            </button>
            <MetaBadge tip={flow.file}>{flow.fileName}</MetaBadge>
            {flow.scope === 'global' && <MetaBadge tip={flow.root}>{flow.rootName}</MetaBadge>}
            <ScopeBadge scope={flow.scope} related={flow.related} />
            {flow.adapters.map((a) => (
              <span
                key={a}
                className="shrink-0 rounded bg-[var(--surface)] px-1 font-mono text-[11px] text-[var(--text-secondary)]"
              >
                {a}
              </span>
            ))}
            {flow.tags.map((tag) => (
              <span
                key={tag}
                className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--surface)] px-1 text-[11px] text-[var(--text-secondary)]"
              >
                <Tag className="h-2 w-2" />
                {tag}
              </span>
            ))}
            <StatusPill
              passed={lastPassed}
              label={lastPassed === null ? t`never run` : undefined}
            />
          </div>
          {flow.description && (
            <div className="mt-0.5 break-words text-[11px] text-[var(--text-secondary)]">
              {flow.description}
            </div>
          )}
          {(flow.scenarioNames.length > 0 || flow.models.length > 0) && (
            <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-[var(--text-tertiary)]">
              {flow.scenarioNames.length > 0 && (
                <span>
                  <Trans>scenarios:</Trans>{' '}
                  <code className="font-mono">{flow.scenarioNames.join(', ')}</code>
                </span>
              )}
              {flow.models.length > 0 && (
                <span>
                  <Trans>models:</Trans>{' '}
                  <code className="font-mono">{flow.models.join(', ')}</code>
                </span>
              )}
            </div>
          )}
        </div>
        <span className="mt-0.5 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          {lastReport && (
            <button
              type="button"
              onClick={() => onLatestReport(lastReport, flow.name)}
              data-tip={t`Open latest report for this flow`}
              aria-label={t`Latest report`}
              className={iconBtn}
            >
              <FileJson className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenFile(flow)}
            data-tip={t`Open flow file`}
            aria-label={t`Open file`}
            className={iconBtn}
          >
            <FileCode className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => onRun(flow)}
            data-tip={`axn-dev flow -f ${flow.fileName} -t ${flow.name}`}
            aria-label={t`Run flow`}
            className={`${iconBtn} hover:text-[var(--green)]`}
          >
            <Play className="h-3 w-3" />
          </button>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reports section
// ---------------------------------------------------------------------------

function ReportRow({
  report,
  latest,
  onOpen,
}: {
  report: FlowReportFile;
  latest: boolean;
  onOpen: (report: FlowReportFile) => void;
}) {
  const passed = report.passed === report.total;
  return (
    <button
      type="button"
      onClick={() => onOpen(report)}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-[var(--surface)]"
    >
      <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
      <span className="shrink-0 font-mono text-xs text-[var(--text-primary)]">
        {formatFlowTimestamp(report.timestamp)}
      </span>
      {latest && (
        <span className="shrink-0 rounded bg-[var(--fill-accent)] px-1 text-[11px] font-semibold text-[var(--accent)]">
          <Trans>latest</Trans>
        </span>
      )}
      <StatusPill passed={passed} label={`${report.passed}/${report.total}`} />
      {report.label && (
        <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--violet)_15%,transparent)] px-1 text-[11px] text-[var(--violet)]">
          {report.label}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-secondary)]">
        {report.flowNames.join(', ')}
      </span>
      <span className="shrink-0 font-mono text-[11px] text-[var(--text-tertiary)]">
        {report.fileName}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Report detail — serve's /flow-report view
// ---------------------------------------------------------------------------

function AssertionTable({ entry }: { entry: FlowReportEntry }) {
  const assertions = entry.assertions ?? [];
  if (assertions.length === 0) return null;
  return (
    <div className="mx-3 mt-1 overflow-hidden rounded-[var(--radius-md)] shadow-[0_0_0_1px_var(--hairline)]">
      <table className="w-full text-left text-[11px]">
        <thead>
          <tr className="bg-[var(--raised)] text-[var(--text-secondary)]">
            <th className="px-2 py-1 font-semibold"><Trans>Assertion</Trans></th>
            <th className="px-2 py-1 font-semibold"><Trans>Expected</Trans></th>
            <th className="px-2 py-1 font-semibold"><Trans>Actual</Trans></th>
            <th className="px-2 py-1 font-semibold"><Trans>Result</Trans></th>
          </tr>
        </thead>
        <tbody>
          {assertions.map((a, i) => (
            <tr key={i} className="border-t border-[var(--hairline)]">
              <td className="px-2 py-1 align-top">
                {a.description && (
                  <div className="mb-0.5 text-[var(--text-secondary)]">{a.description}</div>
                )}
                <code className="font-mono text-[var(--text-primary)]">{a.that}</code>
              </td>
              <td className="max-w-48 break-words px-2 py-1 align-top">
                <code className="font-mono">{a.value}</code>
              </td>
              <td className="max-w-48 break-words px-2 py-1 align-top">
                {a.actual !== undefined ? <code className="font-mono">{a.actual}</code> : '—'}
                {a.repeat && (
                  <div className="mt-0.5 text-[var(--text-secondary)]">
                    repeat: {a.repeat.succeeded}/{a.repeat.runs} ok (needed {a.repeat.needed})
                    {a.repeat.failures.length > 0 && (
                      <ul className="ml-3 list-disc">
                        {a.repeat.failures.map((f, j) => (
                          <li key={j}>
                            <code className="font-mono">{f}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {a.notes && <div className="mt-0.5 text-[var(--text-secondary)]">{a.notes}</div>}
              </td>
              <td className="px-2 py-1 align-top">
                <StatusPill passed={a.passed} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const PICTURE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
const VIDEO_MIME: Record<string, string> = {
  webm: 'video/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
};

function evidenceMime(e: FlowEvidence): string {
  const ext = e.path.split('.').pop()?.toLowerCase() ?? '';
  return PICTURE_MIME[ext] ?? VIDEO_MIME[ext] ?? 'application/octet-stream';
}

/** Chip for non-visual evidence (trace archives, captions, other files). */
function EvidenceChip({
  evidence,
  onOpen,
}: {
  evidence: FlowEvidence;
  onOpen: (e: FlowEvidence) => void;
}) {
  const Icon = FileDown;
  return (
    <button
      type="button"
      onClick={() => onOpen(evidence)}
      className="flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--raised)] px-2 py-1 text-left text-[11px] text-[var(--text-primary)] shadow-[0_0_0_1px_var(--hairline)] transition-colors hover:text-[var(--accent)]"
      data-tip={evidence.path}
    >
      <Icon className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
      <span className="font-mono">{evidence.name}</span>
      <span className="text-[var(--text-tertiary)]">{evidence.kind}</span>
      {evidence.stepIndex !== undefined && (
        <span className="rounded bg-[var(--surface)] px-1 text-[var(--text-secondary)]">
          <Trans>step</Trans> {evidence.stepIndex + 1}
        </span>
      )}
    </button>
  );
}

/**
 * Picture/video evidence as an inline thumbnail — the same artifact the
 * run captured, so the report shows the moment instead of a filename.
 * Videos show their final frame (the recorded outcome); clicking opens the
 * artifact in a preview tab via `onOpen`.
 */
function EvidenceThumb({
  evidence,
  readBytes,
  onOpen,
}: {
  evidence: FlowEvidence;
  readBytes?: (path: string) => Promise<Uint8Array>;
  onOpen: (e: FlowEvidence) => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!readBytes) return;
    let live = true;
    let objectUrl: string | null = null;
    readBytes(evidence.path)
      .then((bytes) => {
        if (!live) return;
        objectUrl = URL.createObjectURL(
          new Blob([bytes as BlobPart], { type: evidenceMime(evidence) }),
        );
        setUrl(objectUrl);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [evidence, readBytes]);
  const Icon = evidence.kind === 'video' ? Video : Image;
  return (
    <figure className="w-24 shrink-0">
      <button
        type="button"
        onClick={() => onOpen(evidence)}
        data-tip={evidence.path}
        aria-label={evidence.name}
        className="relative flex h-16 w-24 items-center justify-center overflow-hidden rounded-[var(--radius-md)] bg-[var(--raised)] shadow-[0_0_0_1px_var(--hairline)] transition-shadow hover:shadow-[0_0_0_1px_var(--accent)]"
      >
        {url && evidence.kind === 'picture' && (
          <img src={url} alt={evidence.name} className="h-full w-full object-cover" />
        )}
        {url && evidence.kind === 'video' && (
          <video
            src={url}
            muted
            playsInline
            preload="metadata"
            className="h-full w-full object-cover"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              // Show the final frame — the recorded outcome. Recorded webms
              // can report Infinity duration; a huge seek clamps to the end.
              v.currentTime =
                Number.isFinite(v.duration) && v.duration > 0
                  ? Math.max(0, v.duration - 0.05)
                  : 1e10;
            }}
          />
        )}
        {!url && <Icon className="h-4 w-4 text-[var(--text-tertiary)]" />}
        {evidence.kind === 'video' && (
          <span className="absolute inset-0 flex items-center justify-center">
            <Play className="h-4 w-4 rounded-full bg-[color-mix(in_srgb,var(--bg)_70%,transparent)] p-0.5 text-[var(--text-primary)]" />
          </span>
        )}
      </button>
      <figcaption className="mt-0.5 truncate text-[10px] text-[var(--text-tertiary)]" data-tip={evidence.path}>
        {evidence.name}
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Flow definition — serve's /flow page: ordered step cards, assertions in place
// ---------------------------------------------------------------------------

/** serve's stepKindLabel: engine tags map to badges, scripts sniff the lang. */
function stepKindLabel(step: FlowStep): string {
  if (step.type === 'message' || step.type === 'usermessage') return 'usermessage';
  if (step.type === 'assertions') return 'verify';
  if (step.type === 'picture') return 'picture';
  if (step.type === 'video') return 'video';
  if (step.type === 'repeat') return 'repeat';
  if (step.type === 'metric' || step.type === 'stopwatch') return 'metric';
  if (step.type === 'extract') return 'extract';
  const isTs =
    step.lang === 'ts' ||
    step.lang === 'typescript' ||
    step.runner === 'tsx' ||
    (step.src?.endsWith('.ts') ?? false) ||
    (!step.src && !!step.value && step.type !== 'script');
  return isTs ? 'typescript' : step.lang || step.runner || step.type;
}

const stepKindBadgeClass: Record<string, string> = {
  typescript: 'bg-[color-mix(in_srgb,var(--blue)_18%,transparent)] text-[var(--blue)]',
  usermessage: 'bg-[color-mix(in_srgb,var(--violet)_18%,transparent)] text-[var(--violet)]',
  verify: 'bg-[color-mix(in_srgb,var(--green)_18%,transparent)] text-[var(--green)]',
};

function StepKindBadge({ step }: { step: FlowStep }) {
  const label = stepKindLabel(step);
  return (
    <span
      className={`shrink-0 rounded px-1 font-mono text-[11px] ${stepKindBadgeClass[label] ?? 'bg-[var(--surface)] text-[var(--text-secondary)]'}`}
    >
      {label}
    </span>
  );
}

function AssertList({ asserts }: { asserts: FlowStepAssertion[] }) {
  return (
    <ul className="mt-1 space-y-0.5">
      {asserts.map((a, i) => (
        <li key={i} className="text-[11px]">
          <code className="font-mono text-[var(--violet)]">{a.that}</code>
          <span className="text-[var(--text-tertiary)]"> = </span>
          <code className="font-mono text-[var(--text-primary)]">{a.value}</code>
          {a.description && (
            <span className="ml-1 text-[var(--text-secondary)]">— {a.description}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function StepChildren({ children }: { children: FlowStep[] }) {
  return (
    <ul className="mt-1 space-y-0.5 border-l border-[var(--hairline)] pl-2">
      {children.map((c, i) => (
        <li key={i} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px]">
          <StepKindBadge step={c} />
          {c.src && <code className="font-mono">{c.src}</code>}
          {c.adapter && <span className="text-[var(--text-tertiary)]">{c.adapter}</span>}
          {c.args?.action && <code className="font-mono text-[var(--text-secondary)]">{c.args.action}</code>}
          {c.description ? (
            <span className="text-[var(--text-secondary)]">{c.description}</span>
          ) : c.value ? (
            <code className="max-w-96 truncate font-mono text-[var(--text-secondary)]">{c.value}</code>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** One step of the flow definition — serve's `.step-card`. */
function StepCard({ step, index }: { step: FlowStep; index: number }) {
  const argEntries = Object.entries(step.args ?? {});
  return (
    <div className="mx-3 mt-1.5 rounded-[var(--radius-md)] bg-[var(--raised)] px-2.5 py-1.5 shadow-[0_0_0_1px_var(--hairline)]">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className="w-5 shrink-0 text-center font-mono text-[11px] text-[var(--text-tertiary)]">
          {index + 1}
        </span>
        <StepKindBadge step={step} />
        {step.src && <code className="font-mono text-[11px]">{step.src}</code>}
        {step.adapter && (
          <span className="text-[11px] text-[var(--text-tertiary)]">
            <Trans>adapter:</Trans> <code className="font-mono">{step.adapter}</code>
          </span>
        )}
        {step.runner && (
          <span className="text-[11px] text-[var(--text-tertiary)]">
            <Trans>runner:</Trans> <code className="font-mono">{step.runner}</code>
          </span>
        )}
        {step.lang && (
          <span className="text-[11px] text-[var(--text-tertiary)]">
            <Trans>lang:</Trans> <code className="font-mono">{step.lang}</code>
          </span>
        )}
        {argEntries.map(([k, v]) => (
          <span key={k} className="text-[11px] text-[var(--text-tertiary)]">
            {k}: <code className="font-mono">{v}</code>
          </span>
        ))}
      </div>
      {step.description && (
        <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{step.description}</div>
      )}
      {step.value && (
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-[var(--bg)] p-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
          {step.value}
        </pre>
      )}
      {step.assertions && step.assertions.length > 0 && <AssertList asserts={step.assertions} />}
      {step.type === 'picture' && (
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-[var(--text-tertiary)]">
          {step.name && <code className="font-mono">{step.name}</code>}
          {step.selector && (
            <span>
              <Trans>selector:</Trans> <code className="font-mono">{step.selector}</code>
            </span>
          )}
          {step.fullPage && <span>fullPage</span>}
        </div>
      )}
      {step.type === 'video' && (
        <div className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">
          {step.name && <code className="mr-1.5 font-mono">{step.name}</code>}
          <Trans>records the enclosed steps</Trans>
          {step.children && <StepChildren children={step.children} />}
        </div>
      )}
      {step.type === 'repeat' && (
        <div className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">
          <Trans>
            runs {step.num ?? '?'}× — block passes at ≥{Math.round((step.success ?? 1) * 100)}%
            success
          </Trans>
          {step.children && <StepChildren children={step.children} />}
        </div>
      )}
      {(step.type === 'metric' || step.type === 'stopwatch') && (
        <div className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">
          {step.name && <code className="mr-1.5 font-mono">{step.name}</code>}
          <Trans>collects {(step.collect ?? ['duration']).join(', ')} over the enclosed steps</Trans>
          {step.children && <StepChildren children={step.children} />}
        </div>
      )}
    </div>
  );
}

function ReportEntrySection({
  entry,
  readBytes,
  onOpenEvidence,
}: {
  entry: FlowReportEntry;
  readBytes?: (path: string) => Promise<Uint8Array>;
  onOpenEvidence: (e: FlowEvidence) => void;
}) {
  const [showResponse, setShowResponse] = useState(false);
  const modelLabel = [entry.model?.provider, entry.model?.name].filter(Boolean).join('/');
  // Evidence the manual runner stamped with a step index renders at that
  // step (serve's evidence column); the rest floats in the grid below.
  const stepEvidence = new Map<number, FlowEvidence[]>();
  const looseEvidence: FlowEvidence[] = [];
  const manualStepIndexes = new Set((entry.manualSteps ?? []).map((s) => s.stepIndex));
  for (const e of entry.evidence ?? []) {
    if (e.stepIndex !== undefined && manualStepIndexes.has(e.stepIndex)) {
      const list = stepEvidence.get(e.stepIndex) ?? [];
      list.push(e);
      stepEvidence.set(e.stepIndex, list);
    } else {
      looseEvidence.push(e);
    }
  }
  return (
    <div className="border-b border-[var(--hairline)] pb-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 pt-2">
        <span className="font-mono text-xs font-semibold text-[var(--text-primary)]">
          {entry.flow}
        </span>
        {modelLabel && <MetaBadge>{modelLabel}</MetaBadge>}
        <StatusPill passed={entry.passed} />
        <span className="text-[11px] text-[var(--text-secondary)]">
          {entry.model?.provider === 'manual' ? t`manual run` : formatDuration(entry.durationMs)}
        </span>
        {entry.exitCode !== undefined && (
          <span className="text-[11px] text-[var(--text-secondary)]">
            exit {entry.exitCode}
          </span>
        )}
      </div>
      <AssertionTable entry={entry} />
      {(entry.metrics?.length ?? 0) > 0 && (
        <div className="mx-3 mt-1 text-[11px] text-[var(--text-secondary)]">
          <Trans>metrics:</Trans>{' '}
          {(entry.metrics ?? []).map((m, i) => (
            <code key={i} className="mr-2 font-mono">
              {m.id} {m.name}={m.value}
              {m.unit ?? ''}
            </code>
          ))}
        </div>
      )}
      {(entry.manualSteps?.length ?? 0) > 0 && (
        <div className="mx-3 mt-1 overflow-hidden rounded-[var(--radius-md)] shadow-[0_0_0_1px_var(--hairline)]">
          <table className="w-full text-left text-[11px]">
            <thead>
              <tr className="bg-[var(--raised)] text-[var(--text-secondary)]">
                <th className="px-2 py-1 font-semibold">#</th>
                <th className="px-2 py-1 font-semibold"><Trans>Step</Trans></th>
                <th className="px-2 py-1 font-semibold"><Trans>Notes</Trans></th>
                <th className="px-2 py-1 font-semibold"><Trans>Evidence</Trans></th>
                <th className="px-2 py-1 font-semibold"><Trans>Result</Trans></th>
              </tr>
            </thead>
            <tbody>
              {(entry.manualSteps ?? []).map((s) => (
                <tr key={s.stepIndex} className="border-t border-[var(--hairline)]">
                  <td className="px-2 py-1 align-top">{s.stepIndex + 1}</td>
                  <td className="max-w-64 break-words px-2 py-1 align-top">
                    {s.stepType && <code className="mr-1 font-mono">{s.stepType}</code>}
                    {s.stepDescription ?? '—'}
                  </td>
                  <td className="max-w-48 break-words px-2 py-1 align-top text-[var(--text-secondary)]">
                    {s.notes ?? '—'}
                  </td>
                  <td className="px-2 py-1 align-top">
                    {(stepEvidence.get(s.stepIndex)?.length ?? 0) > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {(stepEvidence.get(s.stepIndex) ?? []).map((e, i) =>
                          e.kind === 'picture' || e.kind === 'video' ? (
                            <EvidenceThumb
                              key={`${e.path}:${i}`}
                              evidence={e}
                              readBytes={readBytes}
                              onOpen={onOpenEvidence}
                            />
                          ) : (
                            <EvidenceChip key={`${e.path}:${i}`} evidence={e} onOpen={onOpenEvidence} />
                          ),
                        )}
                      </div>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-2 py-1 align-top">
                    <StatusPill passed={s.passed} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {looseEvidence.length > 0 && (
        <div className="mx-3 mt-1.5 flex flex-wrap gap-1.5">
          {looseEvidence.map((e, i) =>
            e.kind === 'picture' || e.kind === 'video' ? (
              <EvidenceThumb
                key={`${e.path}:${i}`}
                evidence={e}
                readBytes={readBytes}
                onOpen={onOpenEvidence}
              />
            ) : (
              <EvidenceChip key={`${e.path}:${i}`} evidence={e} onOpen={onOpenEvidence} />
            ),
          )}
        </div>
      )}
      {entry.error && (
        <div className="mx-3 mt-1.5 rounded-[var(--radius-md)] bg-[color-mix(in_srgb,var(--red)_10%,transparent)] px-2.5 py-1.5 text-[11px] text-[var(--red)] shadow-[0_0_0_1px_var(--hairline)]">
          <span className="font-semibold"><Trans>Error:</Trans></span>
          <pre className="mt-0.5 whitespace-pre-wrap font-mono">{entry.error}</pre>
        </div>
      )}
      {entry.response && (
        <div className="mx-3 mt-1.5">
          <button
            type="button"
            onClick={() => setShowResponse((s) => !s)}
            className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <ChevronRight className={`h-3 w-3 transition-transform ${showResponse ? 'rotate-90' : ''}`} />
            <Trans>Response</Trans>
          </button>
          {showResponse && (
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-[var(--radius-md)] bg-[var(--raised)] p-2 font-mono text-[11px] text-[var(--text-secondary)] shadow-[0_0_0_1px_var(--hairline)]">
              {entry.response}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The view — data flows in as props so stories feed fixtures directly
// ---------------------------------------------------------------------------

export interface FlowsViewActions {
  onRunFlow: (flow: FlowEntry) => void;
  onOpenFlowFile: (flow: FlowEntry) => void;
  onOpenReport: (report: FlowReportFile, flowName?: string) => void;
  onOpenReportFile: (report: FlowReportFile) => void;
  /** Open one evidence artifact — preview tab for visuals, reveal for archives. */
  onOpenEvidence: (e: FlowEvidence) => void;
  /** Binary read for inline evidence thumbnails — absent without backend support. */
  readEvidenceBytes?: (path: string) => Promise<Uint8Array>;
  onRefresh: () => void;
}

export function FlowsView({
  data,
  loading,
  selectedReport,
  selectedFlowName,
  reportDetail,
  reportDetailLoading,
  onSelectReport,
  onBack,
  selectedFlow,
  flowSteps,
  flowStepsLoading,
  onSelectFlow,
  actions,
}: {
  data: FlowsData;
  loading: boolean;
  /** Currently open report (file summary) — report detail mode when set. */
  selectedReport: FlowReportFile | null;
  /** Optional flow filter — serve's `&flow=` param on the report page. */
  selectedFlowName: string | null;
  reportDetail: FlowReport | null;
  reportDetailLoading: boolean;
  onSelectReport: (report: FlowReportFile | null, flowName?: string) => void;
  onBack: () => void;
  /** Drill into a flow definition — serve's /flow page. */
  selectedFlow: FlowEntry | null;
  flowSteps: FlowStep[] | null;
  flowStepsLoading: boolean;
  onSelectFlow: (flow: FlowEntry | null) => void;
  actions: FlowsViewActions;
}) {
  const [query, setQuery] = useState('');
  const [detailTab, setDetailTab] = useState<'flow' | 'reports'>('flow');
  const flowsCollapsed = useCollapsedGroup('axn-flows:flows');
  const reportsCollapsed = useCollapsedGroup('axn-flows:reports');

  const filtered = useMemo(
    () => data.flows.filter((f) => flowMatches(f, query)),
    [data.flows, query],
  );
  const projectFlows = filtered.filter((f) => f.scope === 'project');
  const globalFlows = filtered.filter((f) => f.scope === 'global');
  const latestReport = data.reports[0] ?? null;

  // ── Report detail mode ──────────────────────────────────────────────────
  if (selectedReport) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
        <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
          <button
            type="button"
            onClick={onBack}
            data-tip={t`Back to flows`}
            aria-label={t`Back`}
            className={ghostButtonClass}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
            <Trans>Flow report</Trans>
          </span>
          <MetaBadge tip={selectedReport.file}>{selectedReport.fileName}</MetaBadge>
          {selectedFlowName && (
            <span className="flex shrink-0 items-center gap-0.5 rounded bg-[var(--surface)] px-1 font-mono text-[11px] text-[var(--text-secondary)]">
              {selectedFlowName}
              <button
                type="button"
                onClick={() => onSelectReport(selectedReport)}
                data-tip={t`Show all entries in this report`}
                aria-label={t`Clear flow filter`}
                className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
          {reportDetail?.label && (
            <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--violet)_15%,transparent)] px-1 text-[11px] text-[var(--violet)]">
              {reportDetail.label}
            </span>
          )}
          {reportDetail?.git && (
            <MetaBadge tip={reportDetail.git.commit}>
              <GitBranch className="h-2.5 w-2.5" />
              {reportDetail.git.branch ?? 'detached'}@{reportDetail.git.commit.slice(0, 8)}
              {reportDetail.git.clean ? '' : ' · dirty'}
            </MetaBadge>
          )}
          <span className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => actions.onOpenReportFile(selectedReport)}
              data-tip={t`Open report JSON in the editor`}
              aria-label={t`Open file`}
              className={ghostButtonClass}
            >
              <FileJson className="h-3.5 w-3.5" />
            </button>
          </span>
        </div>
        <div className="px-3 pt-1.5 text-[11px] text-[var(--text-secondary)]">
          {formatFlowTimestamp(selectedReport.timestamp)}
          {reportDetail && (
            <>
              {' · '}
              <Plural
                value={reportDetail.flows.length}
                one="# entry"
                other="# entries"
              />
              {reportDetail.durationMs !== undefined && ` · ${formatDuration(reportDetail.durationMs)}`}
            </>
          )}
        </div>
        <div className="mx-3 mt-1 truncate font-mono text-[11px] text-[var(--text-tertiary)]" data-tip={selectedReport.file}>
          {selectedReport.file}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-2">
          {reportDetailLoading ? (
            <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-secondary)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> <Trans>loading report…</Trans>
            </div>
          ) : reportDetail ? (
            (() => {
              const filteredEntries = selectedFlowName
                ? reportDetail.flows.filter((e) => e.flow === selectedFlowName)
                : reportDetail.flows;
              const entries = filteredEntries.length > 0 ? filteredEntries : reportDetail.flows;
              return entries.map((entry, i) => (
                <ReportEntrySection
                  key={`${entry.flow}:${i}`}
                  entry={entry}
                  readBytes={actions.readEvidenceBytes}
                  onOpenEvidence={actions.onOpenEvidence}
                />
              ));
            })()
          ) : (
            <div className="p-4 text-xs italic text-[var(--text-secondary)]">
              <Trans>report could not be read</Trans>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── Flow detail mode — serve's /flow page ────────────────────────────────
  if (selectedFlow) {
    const lastReport = latestReportFor(selectedFlow, data.reports);
    const lastPassed = lastReport ? lastReport.passed === lastReport.total : null;
    const flowReports = data.reports.filter((r) => r.flowNames.includes(selectedFlow.name));
    const tabBtn = (tab: 'flow' | 'reports', label: React.ReactNode) => (
      <button
        type="button"
        onClick={() => setDetailTab(tab)}
        className={`px-2 py-0.5 text-[11px] font-semibold ${
          detailTab === tab
            ? 'border-b-2 border-[var(--accent)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
        }`}
      >
        {label}
      </button>
    );
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
        <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
          <button
            type="button"
            onClick={() => onSelectFlow(null)}
            data-tip={t`Back to flows`}
            aria-label={t`Back`}
            className={ghostButtonClass}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
            {selectedFlow.name}
          </span>
          <MetaBadge tip={selectedFlow.file}>{selectedFlow.fileName}</MetaBadge>
          {selectedFlow.scope === 'global' && (
            <MetaBadge tip={selectedFlow.root}>{selectedFlow.rootName}</MetaBadge>
          )}
          <ScopeBadge scope={selectedFlow.scope} related={selectedFlow.related} />
          {selectedFlow.adapters.map((a) => (
            <span
              key={a}
              className="shrink-0 rounded bg-[var(--surface)] px-1 font-mono text-[11px] text-[var(--text-secondary)]"
            >
              {a}
            </span>
          ))}
          <StatusPill
            passed={lastPassed}
            label={lastPassed === null ? t`never run` : undefined}
          />
          <span className="ml-auto flex items-center gap-1">
            {lastReport && (
              <button
                type="button"
                onClick={() => onSelectReport(lastReport, selectedFlow.name)}
                data-tip={t`Open latest report for this flow`}
                aria-label={t`Latest report`}
                className={ghostButtonClass}
              >
                <FileJson className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => actions.onOpenFlowFile(selectedFlow)}
              data-tip={t`Open flow file`}
              aria-label={t`Open file`}
              className={ghostButtonClass}
            >
              <FileCode className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => actions.onRunFlow(selectedFlow)}
              data-tip={`axn-dev flow -f ${selectedFlow.fileName} -t ${selectedFlow.name}`}
              aria-label={t`Run flow`}
              className={`${ghostButtonClass} hover:text-[var(--green)]`}
            >
              <Play className="h-3.5 w-3.5" />
            </button>
          </span>
        </div>
        {selectedFlow.description && (
          <div className="px-3 pt-1.5 text-[11px] text-[var(--text-secondary)]">
            {selectedFlow.description}
          </div>
        )}
        <div className="flex items-center gap-1 border-b border-[var(--hairline)] px-3 pt-1">
          {tabBtn('flow', <Trans>Flow</Trans>)}
          {tabBtn(
            'reports',
            <>
              <Trans>Reports</Trans>
              {flowReports.length > 0 && (
                <span className="ml-0.5 font-normal">({flowReports.length})</span>
              )}
            </>,
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto pb-2">
          {detailTab === 'flow' ? (
            flowStepsLoading ? (
              <div className="flex items-center gap-2 p-4 text-xs text-[var(--text-secondary)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> <Trans>loading flow…</Trans>
              </div>
            ) : flowSteps && flowSteps.length > 0 ? (
              flowSteps.map((step, i) => <StepCard key={i} step={step} index={i} />)
            ) : (
              <div className="p-4 text-xs italic text-[var(--text-secondary)]">
                <Trans>no steps parsed</Trans>
              </div>
            )
          ) : flowReports.length === 0 ? (
            <div className="p-3 text-xs italic text-[var(--text-secondary)]">
              <Trans>no reports yet</Trans>
            </div>
          ) : (
            flowReports.map((r, i) => (
              <ReportRow
                key={r.file}
                report={r}
                latest={i === 0}
                onOpen={(rep) => onSelectReport(rep, selectedFlow.name)}
              />
            ))
          )}
        </div>
      </div>
    );
  }

  // ── List mode ───────────────────────────────────────────────────────────
  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <div className="flex items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
          <Trans>axn-dev flows</Trans>
        </span>
        {data.repoName && <MetaBadge tip={data.root}>{data.repoName}</MetaBadge>}
        <div className="min-w-0 flex-1">
          <PanelSearch value={query} onChange={setQuery} placeholder={t`Filter flows…`} />
        </div>
        {latestReport && (
          <button
            type="button"
            onClick={() => onSelectReport(latestReport)}
            data-tip={formatFlowTimestamp(latestReport.timestamp)}
            className={`flex h-7 shrink-0 items-center gap-1 rounded-[var(--radius-md)] px-2 text-xs transition-colors duration-[var(--dur-1)] ${
              latestReport.passed === latestReport.total
                ? 'bg-[color-mix(in_srgb,var(--green)_15%,transparent)] text-[var(--green)]'
                : 'bg-[color-mix(in_srgb,var(--red)_15%,transparent)] text-[var(--red)]'
            }`}
          >
            <FileJson className="h-3 w-3" />
            <Trans>Latest report</Trans>
          </button>
        )}
        <button
          type="button"
          onClick={actions.onRefresh}
          data-tip={t`Refresh`}
          aria-label={t`Refresh`}
          className={ghostButtonClass}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {data.error ? (
          <div className="m-3 rounded-[var(--radius-lg)] bg-[var(--raised)] p-3.5 text-xs leading-relaxed text-[var(--text-primary)] shadow-[0_0_0_1px_var(--hairline)]">
            <div className="mb-1 font-semibold text-[var(--red)]">
              <Trans>failed to load flows</Trans>
            </div>
            <div className="text-[var(--text-secondary)]">{data.error}</div>
          </div>
        ) : (
          <>
            <div>
              <button
                type="button"
                onClick={() => toggleCollapsedGroup('axn-flows:flows')}
                className="flex w-full items-center gap-1 px-2 pb-0.5 pt-1 text-[11px] font-semibold text-[var(--text-secondary)]"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${flowsCollapsed ? '' : 'rotate-90'}`}
                />
                <Trans>Flows</Trans>
                <span className="font-normal">{filtered.length}</span>
              </button>
              {!flowsCollapsed && (
                <div className="border-l border-[var(--border)]" style={{ marginLeft: '14px' }}>
                  {projectFlows.map((f) => (
                    <FlowRow
                      key={f.key}
                      flow={f}
                      lastReport={latestReportFor(f, data.reports)}
                      onRun={actions.onRunFlow}
                      onOpenFile={actions.onOpenFlowFile}
                      onOpenFlow={onSelectFlow}
                      onLatestReport={onSelectReport}
                    />
                  ))}
                  {globalFlows.length > 0 && (
                    <>
                      <div className="px-3 pt-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                        <Trans>Global flows using this repo</Trans>
                      </div>
                      {globalFlows.map((f) => (
                        <FlowRow
                          key={f.key}
                          flow={f}
                          lastReport={latestReportFor(f, data.reports)}
                          onRun={actions.onRunFlow}
                          onOpenFile={actions.onOpenFlowFile}
                          onOpenFlow={onSelectFlow}
                          onLatestReport={onSelectReport}
                        />
                      ))}
                    </>
                  )}
                  {filtered.length === 0 && (
                    <div className="p-3 text-xs italic text-[var(--text-secondary)]">
                      {loading ? t`loading…` : query ? t`no matches` : t`no flows found`}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div>
              <button
                type="button"
                onClick={() => toggleCollapsedGroup('axn-flows:reports')}
                className="flex w-full items-center gap-1 px-2 pb-0.5 pt-1.5 text-[11px] font-semibold text-[var(--text-secondary)]"
              >
                <ChevronRight
                  className={`h-3 w-3 transition-transform ${reportsCollapsed ? '' : 'rotate-90'}`}
                />
                <Trans>Reports</Trans>
                <span className="font-normal">{data.reports.length}</span>
              </button>
              {!reportsCollapsed && (
                <div className="border-l border-[var(--border)]" style={{ marginLeft: '14px' }}>
                  {data.reports.length === 0 ? (
                    <div className="p-3 text-xs italic text-[var(--text-secondary)]">
                      <Trans>no reports yet</Trans>
                    </div>
                  ) : (
                    data.reports.map((r, i) => (
                      <ReportRow
                        key={r.file}
                        report={r}
                        latest={i === 0}
                        onOpen={onSelectReport}
                      />
                    ))
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Session-bound wrapper — loads through the session's backend (remote-aware)
// ---------------------------------------------------------------------------

export function AxnFlowsView({ ctx }: { ctx: SessionViewContext & PluginApi }) {
  const probe: FlowProbe = useMemo(() => probeFromCtx(ctx), [ctx]);
  const [data, setData] = useState<FlowsData>({ flows: [], reports: [], repoScenarios: [], scannedRoots: [] });
  const [loading, setLoading] = useState(false);
  const [selectedReport, setSelectedReport] = useState<FlowReportFile | null>(null);
  const [selectedFlowName, setSelectedFlowName] = useState<string | null>(null);
  const [reportDetail, setReportDetail] = useState<FlowReport | null>(null);
  const [reportDetailLoading, setReportDetailLoading] = useState(false);
  const [selectedFlow, setSelectedFlow] = useState<FlowEntry | null>(null);
  const [flowSteps, setFlowSteps] = useState<FlowStep[] | null>(null);
  const [flowStepsLoading, setFlowStepsLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const cwd = (await ctx.getCwd()) ?? ctx.getSession().cwd;
      setData(await discoverFlows(probe, { cwd }));
    } catch (e) {
      setData((d) => ({
        ...d,
        error: e instanceof Error ? e.message : String(e),
      }));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probe]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openReport = useCallback(
    (report: FlowReportFile | null, flowName?: string) => {
      setSelectedReport(report);
      setSelectedFlowName(flowName ?? null);
      setReportDetail(null);
      if (!report) return;
      setReportDetailLoading(true);
      void probe
        .readFile(report.file)
        .then((text) => setReportDetail(parseFlowReport(text)))
        .catch(() => setReportDetail(null))
        .finally(() => setReportDetailLoading(false));
    },
    [probe],
  );

  const openFlow = useCallback(
    (flow: FlowEntry | null) => {
      setSelectedFlow(flow);
      setFlowSteps(null);
      if (!flow || flow.file.endsWith('.feature')) return;
      setFlowStepsLoading(true);
      void probe
        .readFile(flow.file)
        .then((text) => setFlowSteps(parseFlowSteps(text)?.get(flow.name) ?? null))
        .catch(() => setFlowSteps(null))
        .finally(() => setFlowStepsLoading(false));
    },
    [probe],
  );

  const actions: FlowsViewActions = useMemo(
    () => ({
      onRunFlow: (flow) => ctx.openSubShell(flowRunCommand(flow), flow.root, flow.name),
      onOpenFlowFile: (flow) => ctx.openTab({ path: flow.file, kind: 'editor' }),
      onOpenReport: openReport,
      onOpenReportFile: (report) => ctx.openTab({ path: report.file, kind: 'editor' }),
      // Visual artifacts open in a preview tab; archives (playwright
      // trace .zip) reveal in the file browser, where a text preview
      // would just show binary.
      onOpenEvidence: (e) =>
        ctx.openTab(
          e.kind === 'trace'
            ? { path: e.path.replace(/\/[^/]*$/, '') || '/', kind: 'browser' }
            : { path: e.path, kind: 'preview' },
        ),
      readEvidenceBytes: probe.readBytes ? (p) => probe.readBytes!(p) : undefined,
      onRefresh: () => void refresh(),
    }),
    [ctx, probe, openReport, refresh],
  );

  return (
    <FlowsView
      data={data}
      loading={loading}
      selectedReport={selectedReport}
      selectedFlowName={selectedFlowName}
      reportDetail={reportDetail}
      reportDetailLoading={reportDetailLoading}
      onSelectReport={openReport}
      onBack={() => setSelectedReport(null)}
      selectedFlow={selectedFlow}
      flowSteps={flowSteps}
      flowStepsLoading={flowStepsLoading}
      onSelectFlow={openFlow}
      actions={actions}
    />
  );
}
