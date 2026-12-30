import { t } from '@lingui/core/macro';
import { FoldChevron } from '../FoldChevron';
import { Fold, surfaceRef, useSurface } from '../../motion';
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Layers, List, MemoryStick, Orbit, SquareTerminal, X } from 'lucide-react';
import { PanelHeader, PanelHeaderButton, PanelHeaderChip, PanelHeaderSpacer } from '../PanelHeader';
import { PanelSearch } from '../SessionPanel';
import { EmptyState } from '../EmptyState';
import { toggleCollapsedGroup, useCollapsedGroup } from '../collapsedGroups';
import { Segmented } from './tracker/parts';
import {
  arcLine,
  arcPath,
  drawnAngles,
  formatKb,
  layoutSunburst,
  mapNodes,
  onLowerHalf,
  pressureColor,
  processCount,
  processTotalKb,
  sessionProcessKb,
  sessionStackKb,
  sessionTotalKb,
  stackTotalKb,
  type MapNode,
  type RamProcess,
  type RamSession,
  type RamSnapshot,
  type RamStack,
  type StackVia,
} from './ramModel';

export interface RamViewState {
  view?: 'list' | 'map';
  query?: string;
  /** Session id the map is drilled into. */
  drill?: string;
}

/** A session's colour on the map and in the list's dots; grey for "no session". */
export function hueColor(hue: number, depth = 0, dark = false): string {
  if (hue < 0) return `hsl(215 8% ${50 + depth * 8}%)`;
  const h = (hue * 47 + 205) % 360;
  return `hsl(${h} ${dark ? 62 : 52}% ${(dark ? 36 : 56) + depth * 7}%)`;
}

const pctOf = (kb: number, total: number) => (total > 0 ? Math.max(0, Math.min(100, (kb / total) * 100)) : 0);

/** Thin horizontal share bar — width relative to `max`, `color` as given. */
function ShareBar({ kb, max, color }: { kb: number; max: number; color: string }) {
  return (
    <span className="relative h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-[var(--fill-1)]" aria-hidden>
      <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${pctOf(kb, max)}%`, background: color }} />
    </span>
  );
}

const sizeClass = 'w-[4.5rem] shrink-0 text-right font-mono text-xs tabular-nums text-[var(--text-primary)]';

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function ProcessRows({ p, depth, max, color }: { p: RamProcess; depth: number; max: number; color: string }) {
  return (
    <>
      <div className="flex items-center gap-2 py-[3px] pr-3 text-xs hover:bg-[var(--fill-1)]" style={{ paddingLeft: 30 + depth * 16 }}>
        <SquareTerminal className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
        <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" data-tip={p.command ? `${p.command}\npid ${p.pid}` : `pid ${p.pid}`}>
          {p.name}
          {p.pid > 0 && <span className="ml-1.5 font-mono text-[11px] text-[var(--text-tertiary)]">{p.pid}</span>}
        </span>
        <ShareBar kb={p.rssKb} max={max} color={color} />
        <span className={sizeClass} data-tip={p.children.length > 0 ? t`Its own memory — its sub-processes are listed below` : undefined}>
          {formatKb(p.rssKb)}
        </span>
      </div>
      {p.children.map((c) => (
        <ProcessRows key={c.pid} p={c} depth={depth + 1} max={max} color={color} />
      ))}
    </>
  );
}

function viaLabel(via: StackVia | undefined): string | undefined {
  if (!via) return undefined;
  return via.kind === 'cwd' ? t`from the session's folder` : t`from related folder ${via.folder}`;
}

function StackRows({ stack, via, max, color, groupKey }: { stack: RamStack; via?: StackVia; max: number; color: string; groupKey: string }) {
  const collapsed = useCollapsedGroup(groupKey);
  return (
    <>
      <button
        type="button"
        onClick={() => toggleCollapsedGroup(groupKey)}
        className="flex w-full items-center gap-2 py-[3px] pl-[22px] pr-3 text-left text-xs hover:bg-[var(--fill-1)] focus-visible:outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--accent)]"
      >
        <FoldChevron open={!collapsed} className="h-3 w-3 text-[var(--text-tertiary)]" />
        <Layers className="h-3 w-3 shrink-0 text-[var(--accent)]" />
        <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" data-tip={stack.workingDir}>
          <span className="text-[var(--text-secondary)]">docker compose</span> {stack.project}
          {via && <span className="ml-2 text-[11px] text-[var(--text-tertiary)]">{viaLabel(via)}</span>}
        </span>
        <span className="text-[11px] text-[var(--text-tertiary)]">{stack.containers.length === 1 ? t`1 container` : t`${stack.containers.length} containers`}</span>
        <ShareBar kb={stackTotalKb(stack)} max={max} color={color} />
        <span className={sizeClass}>{formatKb(stackTotalKb(stack))}</span>
      </button>
      <Fold open={!collapsed}>
        {stack.containers.map((c) => (
          <div key={c.id} className="flex items-center gap-2 py-[3px] pl-[58px] pr-3 text-xs hover:bg-[var(--fill-1)]">
            <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" data-tip={c.name}>
              {c.service ?? c.name}
            </span>
            <ShareBar kb={c.rssKb} max={stackTotalKb(stack)} color={color} />
            <span className={sizeClass}>{formatKb(c.rssKb)}</span>
          </div>
        ))}
      </Fold>
    </>
  );
}

function SessionGroup({ s, index, max, selected, onSelect }: { s: RamSession; index: number; max: number; selected: boolean; onSelect: () => void }) {
  const key = `ram:${s.sessionId}`;
  const collapsed = useCollapsedGroup(key);
  const total = sessionTotalKb(s);
  const procs = processCount(s.processes);
  const color = hueColor(index);
  const meta = [procs === 1 ? t`1 process` : t`${procs} processes`, ...(s.stacks.length > 0 ? [s.stacks.length === 1 ? t`1 docker stack` : t`${s.stacks.length} docker stacks`] : [])].join(' · ');
  return (
    <div className={selected ? 'bg-[var(--fill-accent)]/40' : undefined}>
      <div className="flex items-center gap-2 py-1 pl-1.5 pr-3 text-[13px]">
        <button
          type="button"
          onClick={() => toggleCollapsedGroup(key)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t`Expand ${s.name}` : t`Collapse ${s.name}`}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] hover:bg-[var(--fill-2)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
        >
          <FoldChevron open={!collapsed} className="h-3.5 w-3.5" />
        </button>
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
        <button
          type="button"
          onClick={onSelect}
          data-tip={t`Go to this session`}
          className="min-w-0 truncate rounded-[var(--radius-sm)] text-left font-medium text-[var(--text-primary)] hover:underline focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
        >
          {s.name}
        </button>
        <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-tertiary)]">{meta}</span>
        <ShareBar kb={total} max={max} color={color} />
        <span className={`${sizeClass} font-semibold`} data-tip={t`Processes ${formatKb(sessionProcessKb(s))} · docker ${formatKb(sessionStackKb(s))}`}>
          {formatKb(total)}
        </span>
      </div>
      <Fold open={!collapsed} className="pb-1.5">
          {s.processes.map((p) => (
            <ProcessRows key={p.pid} p={p} depth={0} max={Math.max(...s.processes.map(processTotalKb), 1)} color={color} />
          ))}
          {s.stacks.map(({ stack, via }) => (
            <StackRows key={stack.project} stack={stack} via={via} max={total} color={hueColor(index, 0, true)} groupKey={`ram:${s.sessionId}:${stack.project}`} />
          ))}
      </Fold>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Map (sunburst)
// ---------------------------------------------------------------------------

const KIND_LABEL: Record<MapNode['kind'], () => string> = {
  session: () => t`Session`,
  process: () => t`Process`,
  stack: () => t`Docker compose stack`,
  container: () => t`Container`,
  other: () => t`Docker without a session`,
};

/**
 * What an arc says about itself, pinned where it was clicked or tapped — the
 * touch counterpart of the hover tooltip, and the only way to read an arc too
 * narrow for a label. Goes away on a click anywhere else, on Esc, or with ×.
 */
function ArcPopover({
  node,
  total,
  x,
  y,
  onClose,
  onZoom,
  onGoToSession,
}: {
  node: MapNode;
  total: number;
  x: number;
  y: number;
  onClose: () => void;
  onZoom?: () => void;
  onGoToSession?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('keydown', key);
    };
  }, [onClose]);
  useSurface(ref, 'popover', true);
  const { pid, command, workingDir, via } = node.meta ?? {};
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={node.label}
      className="absolute z-20 w-64 rounded-[var(--radius-lg)] bg-[var(--elevated)] p-3 text-xs shadow-[0_8px_24px_rgb(0_0_0/0.4),0_0_0_1px_var(--hairline)]"
      style={{ left: x, top: y }}
    >
      <button type="button" onClick={onClose} aria-label={t`Close`} className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)]">
        <X className="h-3 w-3" />
      </button>
      <div className="flex items-center gap-1.5 pr-5 text-[11px] text-[var(--text-tertiary)]">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: hueColor(node.hue, 0, node.kind === 'stack' || node.kind === 'container') }} />
        {KIND_LABEL[node.kind]()}
      </div>
      <div className="mt-0.5 break-words text-[13px] font-semibold text-[var(--text-primary)]">{node.label}</div>
      <div className="mt-1 font-mono tabular-nums text-[var(--text-primary)]">
        {formatKb(node.valueKb)} <span className="text-[var(--text-tertiary)]">· {total > 0 ? Math.max(0.1, Math.round((node.valueKb / total) * 1000) / 10) : 0}%</span>
      </div>
      {pid !== undefined && pid > 0 && <div className="mt-1.5 text-[var(--text-secondary)]">{t`pid`} <span className="font-mono">{pid}</span></div>}
      {command && <div className="mt-1 break-all font-mono text-[11px] text-[var(--text-secondary)]">{command}</div>}
      {workingDir && <div className="mt-1.5 break-all font-mono text-[11px] text-[var(--text-secondary)]">{workingDir}</div>}
      {via && <div className="mt-0.5 text-[11px] text-[var(--text-tertiary)]">{viaLabel(via)}</div>}
      {(onZoom || onGoToSession) && (
        <div className="mt-2.5 flex gap-1.5">
          {onZoom && (
            <button type="button" onClick={onZoom} className="h-7 rounded-[var(--radius-md)] bg-[var(--fill-1)] px-2.5 text-xs text-[var(--text-primary)] hover:bg-[var(--fill-2)]">
              {t`Zoom in`}
            </button>
          )}
          {onGoToSession && (
            <button type="button" onClick={onGoToSession} className="h-7 rounded-[var(--radius-md)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]">
              {t`Go to session`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const SIZE = 520;
const C = SIZE / 2;
const RING = [
  [62, 128],
  [130, 188],
  [190, 244],
] as const;

function RamMap({
  snapshot,
  drill,
  onDrill,
  onSelectSession,
}: {
  snapshot: RamSnapshot;
  drill: string | undefined;
  onDrill: (id: string | undefined) => void;
  onSelectSession: (id: string) => void;
}) {
  const [hover, setHover] = useState<MapNode | null>(null);
  const [pinned, setPinned] = useState<{ node: MapNode; x: number; y: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  // Responsive: below this width the legend stacks under the map and folds away until asked for.
  const [width, setWidth] = useState(1000);
  const [legendOpen, setLegendOpen] = useState(false);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const narrow = width < 760;
  const pin = (node: MapNode, e: ReactMouseEvent) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    // beside the pointer, kept inside the map area (the card is 256px wide, ~190px tall)
    setPinned({ node, x: Math.max(4, Math.min(e.clientX - rect.left + 10, rect.width - 264)), y: Math.max(4, Math.min(e.clientY - rect.top + 10, rect.height - 200)) });
  };
  const all = useMemo(() => mapNodes(snapshot), [snapshot]);
  const drilled = drill ? all.find((n) => n.id === drill) : undefined;
  const roots = drilled ? drilled.children : all;
  const { arcs } = useMemo(() => layoutSunburst(roots, 3), [roots]);
  const total = roots.reduce((n, x) => n + x.valueKb, 0);
  const shown = hover ?? drilled ?? null;
  return (
    <div ref={wrapRef} className={`relative flex min-h-0 flex-1 overflow-auto p-5 ${narrow ? 'flex-col items-center gap-4' : 'gap-6'}`}>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="aspect-square w-full max-w-[520px] shrink-0" role="img" aria-label={t`Memory by session`}>
        {arcs.map(({ node, depth, a0: t0, a1: t1, tiny }) => {
          const [a0, a1] = drawnAngles({ a0: t0, a1: t1 });
          // A name on the arc when there is room: curved along the ring if the arc is long
          // enough, else straight along the radius if the ring is thick enough for a short name.
          const rm = (RING[depth][0] + RING[depth][1]) / 2;
          const arcLen = rm * (a1 - a0);
          const thick = RING[depth][1] - RING[depth][0];
          const am = (a0 + a1) / 2;
          const lower = onLowerHalf(am);
          const clip = (n: number) => (node.label.length > n ? `${node.label.slice(0, n - 1)}…` : node.label);
          const curvedFit = Math.floor((arcLen - 6) / 6.3);
          const radialFit = Math.floor((thick - 6) / 6.3);
          const mode = tiny ? null : curvedFit >= 5 ? 'curved' : arcLen >= 14 && radialFit >= 4 ? 'radial' : null;
          const textStyle = { paintOrder: 'stroke', stroke: 'rgb(0 0 0 / 0.55)', strokeWidth: 3 } as const;
          const [r0, r1] = RING[depth];
          const dark = node.kind === 'stack' || node.kind === 'container';
          return (
            <g key={node.id}>
            <path
              d={arcPath(C, C, r0, r1, a0, a1)}
              fill={hueColor(node.hue, depth, dark)}
              stroke="var(--bg)"
              strokeWidth={1.5}
              opacity={hover && hover.id !== node.id ? 0.7 : 1}
              className="cursor-pointer"
              role="button"
              aria-label={`${node.label}, ${formatKb(node.valueKb)}`}
              data-tip={`${node.label}\n${formatKb(node.valueKb)} · ${Math.round(pctOf(node.valueKb, total))}%`}
              onMouseEnter={() => setHover(node)}
              onMouseLeave={() => setHover(null)}
              onClick={(e) => pin(node, e)}
            />
            {mode === 'curved' && (
              <>
                {/* the text runs along the ring's centre line; its baseline sits 4px off it so it is centred in the ring */}
                <path id={`ram-arc-${node.id}`} d={arcLine(C, C, lower ? rm + 4 : rm - 4, a0, a1, lower)} fill="none" stroke="none" />
                <text className="pointer-events-none fill-white text-[11px]" style={textStyle}>
                  <textPath href={`#ram-arc-${node.id}`} startOffset="50%" textAnchor="middle">
                    {clip(curvedFit)}
                  </textPath>
                </text>
              </>
            )}
            {mode === 'radial' && (
              <text
                x={C + rm * Math.sin(am)}
                y={C - rm * Math.cos(am)}
                dy={4}
                textAnchor="middle"
                transform={`rotate(${((am * 180) / Math.PI - 90 + (am > Math.PI ? 180 : 0)).toFixed(1)} ${(C + rm * Math.sin(am)).toFixed(1)} ${(C - rm * Math.cos(am)).toFixed(1)})`}
                className="pointer-events-none fill-white text-[11px]"
                style={textStyle}
              >
                {clip(radialFit)}
              </text>
            )}
            </g>
          );
        })}
        <g
          className={drilled ? 'cursor-pointer' : undefined}
          onClick={() => drilled && onDrill(undefined)}
          role={drilled ? 'button' : undefined}
          aria-label={drilled ? t`Back to all sessions` : undefined}
        >
          <circle cx={C} cy={C} r={RING[0][0] - 4} fill="var(--bg)" />
          <text x={C} y={C - 14} textAnchor="middle" className="fill-[var(--text-secondary)] text-xs">
            {shown ? (shown.label.length > 22 ? `${shown.label.slice(0, 21)}…` : shown.label) : t`All sessions`}
          </text>
          <text x={C} y={C + 8} textAnchor="middle" className="fill-[var(--text-primary)] text-[18px] font-semibold">
            {formatKb(shown ? shown.valueKb : total)}
          </text>
          <text x={C} y={C + 26} textAnchor="middle" className="fill-[var(--text-tertiary)] text-[11px]">
            {drilled && !hover ? t`click to go back` : ''}
          </text>
        </g>
      </svg>
      <div className={`flex flex-col gap-3 text-xs ${narrow ? 'w-full max-w-[520px] shrink-0' : 'min-w-[220px] flex-1'}`}>
        {narrow && (
          <button
            type="button"
            onClick={() => setLegendOpen((v) => !v)}
            aria-expanded={legendOpen}
            className="flex h-7 items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--fill-1)] px-2.5 text-left text-xs text-[var(--text-primary)] hover:bg-[var(--fill-2)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
          >
            <FoldChevron open={legendOpen} className="h-3.5 w-3.5" />
            {t`Legend`}
            <span className="tabular-nums text-[var(--text-tertiary)]">{roots.length}</span>
          </button>
        )}
        {(!narrow || legendOpen) && (<>
        <div className="text-[11px] text-[var(--text-tertiary)]">
          {drilled ? t`Inside ${drilled.label}: inner ring processes and docker stacks, outer rings their sub-processes and containers.` : t`Inner ring: sessions. Next rings: their processes and docker stacks, then sub-processes and containers. Docker stacks are drawn darker.`}
        </div>
        {drilled && (
          <div className="flex gap-1.5">
            <button type="button" onClick={() => onDrill(undefined)} className="h-7 rounded-[var(--radius-md)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]">
              {t`← All sessions`}
            </button>
            <button type="button" onClick={() => onSelectSession(drilled.id)} className="h-7 rounded-[var(--radius-md)] bg-[var(--fill-1)] px-2.5 text-xs text-[var(--text-primary)] hover:bg-[var(--fill-2)]">
              {t`Go to session`}
            </button>
          </div>
        )}
        <ul className="flex flex-col gap-0.5">
          {[...roots].sort((a, b) => b.valueKb - a.valueKb).map((n) => (
            <li key={n.id} className="flex flex-col">
              <button
                type="button"
                onMouseEnter={() => setHover(n)}
                onMouseLeave={() => setHover(null)}
                onClick={() => !drilled && n.kind === 'session' && onDrill(n.id)}
                className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1 text-left hover:bg-[var(--fill-1)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
              >
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: hueColor(n.hue, 0, n.kind === 'stack') }} />
                <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{n.label}</span>
                <span className="font-mono tabular-nums text-[var(--text-secondary)]">{formatKb(n.valueKb)}</span>
                <span className="w-9 text-right tabular-nums text-[11px] text-[var(--text-tertiary)]">{Math.round(pctOf(n.valueKb, total))}%</span>
              </button>
              {drilled &&
                [...n.children].sort((a, b) => b.valueKb - a.valueKb).map((c) => (
                  <div key={c.id} onMouseEnter={() => setHover(c)} onMouseLeave={() => setHover(null)} className="flex items-center gap-2 rounded-[var(--radius-sm)] py-0.5 pl-6 pr-1.5 text-[var(--text-secondary)] hover:bg-[var(--fill-1)]">
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    <span className="font-mono tabular-nums">{formatKb(c.valueKb)}</span>
                    <span className="w-9" />
                  </div>
                ))}
            </li>
          ))}
        </ul>
        </>)}
      </div>
      {pinned && (
        <ArcPopover
          node={pinned.node}
          total={total}
          x={pinned.x}
          y={pinned.y}
          onClose={() => setPinned(null)}
          onZoom={!drilled && pinned.node.kind === 'session' ? () => { onDrill(pinned.node.id); setPinned(null); } : undefined}
          onGoToSession={pinned.node.kind === 'session' ? () => { onSelectSession(pinned.node.id); setPinned(null); } : undefined}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

/** One stacked bar for the machine: sessions, docker without a session, axn-term, everything else, free. */
function MachineBar({ snapshot }: { snapshot: RamSnapshot }) {
  const sessionsKb = snapshot.sessions.reduce((n, s) => n + sessionTotalKb(s), 0);
  const looseDockerKb = snapshot.unattributed.reduce((n, s) => n + stackTotalKb(s), 0);
  const usedKb = snapshot.totalKb - snapshot.availableKb;
  const otherKb = Math.max(0, usedKb - sessionsKb - looseDockerKb - snapshot.appRssKb);
  const parts = [
    { label: t`Sessions`, kb: sessionsKb, color: 'var(--accent)' },
    { label: t`Docker, no session`, kb: looseDockerKb, color: 'var(--orange)' },
    { label: 'axn-term', kb: snapshot.appRssKb, color: 'var(--yellow)' },
    { label: t`Other apps`, kb: otherKb, color: 'var(--fill-3)' },
  ];
  return (
    <div className="flex flex-col gap-1.5 px-3.5 pb-2 pt-2.5">
      <div className="flex h-2 overflow-hidden rounded-full bg-[var(--fill-1)]">
        {parts.map((p) => (
          <span key={p.label} style={{ width: `${pctOf(p.kb, snapshot.totalKb)}%`, background: p.color }} data-tip={`${p.label}: ${formatKb(p.kb)}`} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
        {parts.map((p) => (
          <span key={p.label} className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: p.color }} />
            {p.label} <span className="tabular-nums text-[var(--text-primary)]">{formatKb(p.kb)}</span>
          </span>
        ))}
        <span className="ml-auto">
          {t`Free`} <span className="tabular-nums text-[var(--text-primary)]">{formatKb(snapshot.availableKb)}</span>
        </span>
      </div>
      {snapshot.swapTotalKb > 0 && (
        <div className="mt-1 flex flex-col gap-1.5">
          <div className="flex h-2 overflow-hidden rounded-full bg-[var(--fill-1)]">
            <span
              style={{ width: `${pctOf(snapshot.swapUsedKb, snapshot.swapTotalKb)}%`, background: pressureColor(0, snapshot.swapUsedKb) }}
              data-tip={t`Swap in use: ${formatKb(snapshot.swapUsedKb)} of ${formatKb(snapshot.swapTotalKb)}`}
            />
          </div>
          <div className="flex text-[11px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: pressureColor(0, snapshot.swapUsedKb) }} />
              {t`Swap`} <span className="tabular-nums text-[var(--text-primary)]">{formatKb(snapshot.swapUsedKb)}</span>
              <span className="text-[var(--text-tertiary)]">/ {formatKb(snapshot.swapTotalKb)}</span>
            </span>
            <span className="ml-auto">
              {t`Free`} <span className="tabular-nums text-[var(--text-primary)]">{formatKb(snapshot.swapTotalKb - snapshot.swapUsedKb)}</span>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export function RamView({
  snapshot,
  selectedSessionId,
  onSelectSession,
  appState,
  updateAppState,
  close,
}: {
  /** `null` while the first measurement is on its way. */
  snapshot: RamSnapshot | null;
  selectedSessionId?: string;
  onSelectSession: (sessionId: string) => void;
  appState: unknown;
  updateAppState: (patch: Partial<RamViewState>) => void;
  close: () => void;
}) {
  const state = (appState ?? {}) as RamViewState;
  const view = state.view === 'map' ? 'map' : 'list';
  const query = (state.query ?? '').trim().toLowerCase();
  const sessions = useMemo(() => {
    if (!snapshot) return [];
    const matches = (s: RamSession) =>
      !query ||
      s.name.toLowerCase().includes(query) ||
      JSON.stringify(s.processes).toLowerCase().includes(query) ||
      s.stacks.some(({ stack }) => `${stack.project} ${stack.containers.map((c) => c.service ?? c.name).join(' ')}`.toLowerCase().includes(query));
    return snapshot.sessions
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => matches(s))
      .sort((a, b) => sessionTotalKb(b.s) - sessionTotalKb(a.s));
  }, [snapshot, query]);
  const max = Math.max(...sessions.map(({ s }) => sessionTotalKb(s)), 1);
  const used = snapshot ? snapshot.totalKb - snapshot.availableKb : 0;
  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg)]">
      <PanelHeader
        icon={<MemoryStick />}
        title={t`RAM usage`}
        meta={snapshot ? <PanelHeaderChip title={t`Used of the machine's memory`}>{`${formatKb(used)} / ${formatKb(snapshot.totalKb)}`}</PanelHeaderChip> : undefined}
      >
        <div className="min-w-[8rem] flex-1">
          <PanelSearch value={state.query ?? ''} onChange={(v) => updateAppState({ query: v })} placeholder={t`Filter sessions, processes, stacks…`} />
        </div>
        <Segmented
          ariaLabel={t`View`}
          value={view}
          onChange={(v) => updateAppState({ view: v })}
          options={[
            { value: 'list', label: t`List`, icon: <List /> },
            { value: 'map', label: t`Map`, icon: <Orbit /> },
          ]}
        />
        <PanelHeaderSpacer />
        <PanelHeaderButton title={t`Close`} onClick={close}>
          <X className="h-3.5 w-3.5" />
        </PanelHeaderButton>
      </PanelHeader>
      {!snapshot ? (
        <div className="p-6 text-xs text-[var(--text-secondary)]">{t`Measuring…`}</div>
      ) : snapshot.sessions.length === 0 ? (
        <EmptyState icon={<MemoryStick />} title={t`No sessions to measure`}>
          <p className="mt-2 text-[13px] text-[var(--text-secondary)]">{t`Open a session and its processes show up here with what each one uses.`}</p>
        </EmptyState>
      ) : (
        <>
          <MachineBar snapshot={snapshot} />
          {view === 'map' ? (
            <RamMap
              snapshot={snapshot}
              drill={state.drill && snapshot.sessions.some((s) => s.sessionId === state.drill) ? state.drill : undefined}
              onDrill={(id) => updateAppState({ drill: id })}
              onSelectSession={onSelectSession}
            />
          ) : (
            <div ref={surfaceRef('content')} className="min-h-0 flex-1 overflow-y-auto pb-2">
              {sessions.length === 0 && <div className="p-4 text-xs italic text-[var(--text-secondary)]">{t`No matches`}</div>}
              {sessions.map(({ s, i }) => (
                <SessionGroup key={s.sessionId} s={s} index={i} max={max} selected={s.sessionId === selectedSessionId} onSelect={() => onSelectSession(s.sessionId)} />
              ))}
              {snapshot.unattributed.length > 0 && !query && (
                <div className="mt-1 border-t border-[var(--hairline)] pt-1">
                  <div className="px-3.5 pb-0.5 pt-1.5 text-[11px] font-semibold text-[var(--text-secondary)]" data-tip={t`Running docker compose stacks that were not started from any session's folders`}>
                    {t`Docker stacks without a session`}
                  </div>
                  {snapshot.unattributed.map((stack) => (
                    <StackRows key={stack.project} stack={stack} max={stackTotalKb(stack)} color={hueColor(-1)} groupKey={`ram:none:${stack.project}`} />
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
