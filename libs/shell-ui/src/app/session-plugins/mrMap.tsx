import { t } from '@lingui/core/macro';
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { ChevronDown, ChevronRight, ExternalLink, Orbit, SquareTerminal, X } from 'lucide-react';
import { EmptyState } from '../EmptyState';
import { Segmented } from './tracker/parts';
import { NAMED_CHIP_COLORS } from './cardEnrichers';
import { MrActionColumn, sessionsForMr } from './MrActionColumn';
import type { MrRowEnv } from './mrActions';
import type { MrTone } from './mrStatus';
import {
  arcLine,
  arcPath,
  arcPoint,
  drawnAngles,
  hueColor,
  layoutSunburst,
  onLowerHalf,
} from './sunburst';
import { mrMapNodes, type MrMapItem, type MrMapNode } from './mrMapModel';

/** One switchable MR set behind the map — the plugins' 'assigned' and 'review' lists. */
export interface MrMapSet<T extends MrMapItem> {
  id: string;
  label: string;
  mrs: T[];
}

export interface MrMapStatus {
  tone: MrTone;
  reasons: string[];
}

const SIZE = 520;
const C = SIZE / 2;
/** Arc bands by depth: repo → responsible → the MR itself. */
const ARC_RING = [
  [62, 122],
  [124, 178],
  [180, 224],
] as const;
/** The per-MR dots' orbit sits this far outside the deepest drawn ring. */
const DOT_TRACK_GAP = 12;
const DOT_R_MAX = 10;
const DOT_R_MIN = 2.4;

const pctOf = (n: number, total: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

const clipTo = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The MR arc's text: `!123 · KEY-42` when it fits, else just the reference. */
function mrArcText(node: MrMapNode, fit: number): string {
  const ref = node.mr?.reference ?? node.label;
  const full = node.ticket ? `${ref} · ${node.ticket}` : ref;
  return full.length <= fit ? full : clipTo(ref, fit);
}

function personKindLabel(node: MrMapNode): string {
  switch (node.role) {
    case 'author':
      return t`Author — no assignee`;
    case 'assignees':
      return t`Assignees`;
    default:
      return t`Assignee`;
  }
}

// ---------------------------------------------------------------------------
// Pinned popover — the click/tap counterpart of the hover tooltip, and where
// an MR dot's open actions live.
// ---------------------------------------------------------------------------

function MrMapPopover<T extends MrMapItem>({
  node,
  total,
  statusOf,
  env,
  itemCount,
  x,
  y,
  onClose,
  onZoom,
}: {
  node: MrMapNode<T>;
  total: number;
  statusOf: (m: T) => MrMapStatus;
  env: MrRowEnv;
  itemCount: (n: number) => string;
  x: number;
  y: number;
  onClose: () => void;
  onZoom?: () => void;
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
  const mr = node.mr;
  const status = mr ? statusOf(mr) : undefined;
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={node.label}
      className="absolute z-20 w-64 rounded-[var(--radius-lg)] bg-[var(--elevated)] p-3 text-xs shadow-[0_8px_24px_rgb(0_0_0/0.4),0_0_0_1px_var(--hairline)]"
      style={{ left: x, top: y }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={t`Close`}
        className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)]"
      >
        <X className="h-3 w-3" />
      </button>
      <div className="flex items-center gap-1.5 pr-5 text-[11px] text-[var(--text-tertiary)]">
        {status ? (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: NAMED_CHIP_COLORS[status.tone] }} />
            {status.reasons.join(' · ')}
          </>
        ) : (
          <>
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: hueColor(node.hue, node.kind === 'person' ? 1 : 0, node.role === 'assignees') }} />
            {node.kind === 'repo' ? t`Repository` : personKindLabel(node)}
          </>
        )}
      </div>
      {mr ? (
        <>
          <a href={mr.url} target="_blank" rel="noreferrer" className="mt-0.5 block break-words pr-4 text-[13px] font-semibold text-[var(--text-primary)] hover:underline">
            <span className="text-[var(--accent)]">{mr.reference}</span> {mr.title}
          </a>
          <div className="mt-1 text-[11px] text-[var(--text-tertiary)]">
            {mr.project}
            <br />
            {mr.sourceBranch} → {mr.targetBranch}
          </div>
          <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
            {mr.assignees.length > 0 ? t`assigned to ${mr.assignees.join(', ')}` : t`by ${mr.author}`}
            {mr.draft ? ` · ${t`draft`}` : ''}
          </div>
        </>
      ) : (
        <>
          <div className="mt-0.5 break-words pr-4 text-[13px] font-semibold text-[var(--text-primary)]">
            {node.kind === 'person' ? (node.people ?? []).join(', ') : node.label}
          </div>
          <div className="mt-1 tabular-nums text-[var(--text-primary)]">
            {itemCount(node.value)} <span className="text-[var(--text-tertiary)]">· {pctOf(node.value, total)}%</span>
          </div>
        </>
      )}
      {(mr || onZoom) && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {mr && (
            <a
              href={mr.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-[var(--radius-md)] bg-[var(--fill-1)] px-2.5 text-xs text-[var(--text-primary)] hover:bg-[var(--fill-2)]"
            >
              <ExternalLink className="h-3 w-3" />
              {t`Open`}
            </a>
          )}
          {onZoom && (
            <button
              type="button"
              onClick={onZoom}
              className="h-7 rounded-[var(--radius-md)] bg-[var(--fill-1)] px-2.5 text-xs text-[var(--text-primary)] hover:bg-[var(--fill-2)]"
            >
              {t`Zoom in`}
            </button>
          )}
        </div>
      )}
      {mr && (
        <div className="mt-2">
          <MrActionColumn mr={mr} env={env} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Map
// ---------------------------------------------------------------------------

/**
 * The MR sets as a sunburst: inner ring = repositories, middle ring = who is
 * responsible for the MR (the assignee; the author when unassigned; one "N
 * assignees" node per shared multi-assignee set), the next lane = the MRs
 * themselves (reference, plus ticket key when it fits), and one status-
 * coloured dot per MR on the outer track. Clicking pins a popover with the
 * open actions.
 */
export function MrMap<T extends MrMapItem>({
  sets,
  activeSet,
  onSetChange,
  statusOf,
  todoOf,
  ticketOf,
  env,
  itemCount,
  itemCountShort,
  mapAriaLabel,
  setAriaLabel,
}: {
  sets: MrMapSet<T>[];
  activeSet: string;
  onSetChange: (id: string) => void;
  statusOf: (m: T) => MrMapStatus;
  /** Things to do on an MR — open threads + failing pipeline + conflicts — shown inside its dot. */
  todoOf: (m: T) => number;
  /** Ticket key spotted in the title via the plugin's ticketRegex — appended to the reference when the arc has room. */
  ticketOf?: (m: T) => string | undefined;
  env: MrRowEnv;
  /** Count caption for repo/person nodes — the view supplies the i18n'd plural. */
  itemCount: (n: number) => string;
  /** Short count for the centre — "2 MRs" / "3 PRs" — it fits the hole where "merge requests" would not. */
  itemCountShort: (n: number) => string;
  /** aria-labels — the view overrides with "pull request" wording for GitHub. */
  mapAriaLabel?: string;
  setAriaLabel?: string;
}) {
  const [hover, setHover] = useState<MrMapNode<T> | null>(null);
  const [pinned, setPinned] = useState<{ node: MrMapNode<T>; x: number; y: number } | null>(null);
  /** Repo node id the map is drilled into. */
  const [drill, setDrill] = useState<string | undefined>(undefined);
  const wrapRef = useRef<HTMLDivElement>(null);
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
  const set = sets.find((s) => s.id === activeSet) ?? sets[0];
  const switchSet = (id: string) => {
    setHover(null);
    setPinned(null);
    setDrill(undefined);
    onSetChange(id);
  };
  const pin = (node: MrMapNode<T>, e: ReactMouseEvent) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    // beside the pointer, kept inside the map area (the card is 256px wide, ~190px tall)
    setPinned({
      node,
      x: Math.max(4, Math.min(e.clientX - rect.left + 10, rect.width - 264)),
      y: Math.max(4, Math.min(e.clientY - rect.top + 10, rect.height - 200)),
    });
  };
  const statusByKey = useMemo(() => {
    const map = new Map<string, MrMapStatus>();
    for (const s of sets) for (const m of s.mrs) map.set(m.key, statusOf(m));
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sets, statusOf]);
  const all = useMemo(() => mrMapNodes(set?.mrs ?? [], statusOf, ticketOf), [set, statusOf, ticketOf]);
  const drilled = drill ? all.find((n) => n.id === drill) : undefined;
  const roots = drilled ? drilled.children : all;
  const { arcs } = useMemo(() => layoutSunburst(roots, 3), [roots]);
  /** The dots hug the deepest drawn ring — ring 2 undrilled, ring 1 when drilled into a repo. */
  const dotTrack = ARC_RING[Math.min(2, arcs.reduce((d, a) => Math.max(d, a.depth), 0))][1] + DOT_TRACK_GAP;
  const total = roots.reduce((n, x) => n + x.value, 0);
  const shown = hover ?? drilled ?? null;
  const chartLabel = mapAriaLabel ?? t`Merge requests by repository`;
  const pickerLabel = setAriaLabel ?? t`Which merge requests to map`;
  const dimmed = (node: MrMapNode<T>) => (hover && hover.id !== node.id ? 0.6 : 1);
  return (
    <div className="flex h-full min-h-0 flex-col">
      {sets.length > 1 && (
        <div className="flex items-center gap-2 px-4 pt-2.5">
          <Segmented
            ariaLabel={pickerLabel}
            value={set?.id ?? ''}
            onChange={switchSet}
            options={sets.map((s) => ({ value: s.id, label: s.label, count: s.mrs.length }))}
          />
        </div>
      )}
      {!set || set.mrs.length === 0 ? (
        <div className="flex-1 overflow-y-auto">
          <EmptyState
            icon={<Orbit />}
            title={t`Nothing to map`}
            description={t`This list is empty — nothing matches the current filters.`}
          />
        </div>
      ) : (
        <div ref={wrapRef} className={`relative flex min-h-0 flex-1 overflow-auto p-5 ${narrow ? 'flex-col items-center gap-4' : 'gap-6'}`}>
          <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="aspect-square w-full max-w-[520px] shrink-0" role="img" aria-label={chartLabel}>
            {/* the dots' orbit */}
            <circle cx={C} cy={C} r={dotTrack} fill="none" stroke="var(--hairline)" strokeWidth={1} strokeDasharray="2 4" />
            {arcs.map(({ node, depth, a0: t0, a1: t1, tiny }) => {
              const am = (t0 + t1) / 2;
              const [a0, a1] = drawnAngles({ a0: t0, a1: t1 });
              // A name on the arc when there is room: curved along the ring if the arc is long
              // enough, else straight along the radius if the ring is thick enough for a short name.
              const rm = (ARC_RING[depth][0] + ARC_RING[depth][1]) / 2;
              const arcLen = rm * (a1 - a0);
              const thick = ARC_RING[depth][1] - ARC_RING[depth][0];
              const lower = onLowerHalf(am);
              const curvedFit = Math.floor((arcLen - 6) / 6.3);
              const radialFit = Math.floor((thick - 6) / 6.3);
              // A session already running on this MR (the list's jump button): its icon goes
              // next to the reference in the MR lane, so it shows without opening the popover.
              const hasSession = node.kind === 'mr' && !!node.mr && sessionsForMr(env.sessions, node.mr.url).length > 0;
              const iconRoom = hasSession ? 2 : 0; // characters of label the icon displaces
              const mode = tiny ? null : curvedFit >= 5 + iconRoom ? 'curved' : arcLen >= 14 + iconRoom * 6 && radialFit >= 4 + iconRoom ? 'radial' : null;
              const textStyle = { paintOrder: 'stroke', stroke: 'rgb(0 0 0 / 0.55)', strokeWidth: 3 } as const;
              const [r0, r1] = ARC_RING[depth];
              const isMr = node.kind === 'mr';
              const dark = node.role === 'assignees';
              const mrStatus = node.mr ? statusByKey.get(node.mr.key) : undefined;
              const tip = isMr
                ? `${node.mr?.reference} ${node.mr?.title}\n${node.mr?.project}\n${(mrStatus?.reasons ?? []).join(' · ')}`
                : node.kind === 'person' && node.role === 'assignees'
                  ? `${(node.people ?? []).join(', ')}\n${itemCount(node.value)}`
                  : `${node.label}\n${itemCount(node.value)}`;
              const arcText = isMr ? (mode ? mrArcText(node, (mode === 'curved' ? curvedFit : radialFit) - iconRoom) : null) : null;
              // One status-coloured dot per MR, at its share's mid-angle on the outer track;
              // the number inside counts the things to do on it (threads, pipeline, conflicts).
              const dot = isMr ? arcPoint(C, C, dotTrack, am) : null;
              const todo = node.mr ? todoOf(node.mr) : 0;
              const shareR = Math.max(DOT_R_MIN, Math.min(DOT_R_MAX, ((t1 - t0) * dotTrack) / 2 - 1.5));
              const dotR = todo > 0 ? Math.max(shareR, 8.5) : shareR;
              return (
                <g key={node.id}>
                  <path
                    d={arcPath(C, C, r0, r1, a0, a1)}
                    fill={hueColor(node.hue, depth, dark)}
                    stroke="var(--bg)"
                    strokeWidth={1.5}
                    opacity={dimmed(node)}
                    className="cursor-pointer"
                    role="button"
                    aria-label={isMr ? node.label : `${node.label}, ${itemCount(node.value)}`}
                    data-tip={tip}
                    onMouseEnter={() => setHover(node)}
                    onMouseLeave={() => setHover(null)}
                    onClick={(e) => pin(node, e)}
                  />
                  {mode === 'curved' && (
                    <>
                      {/* the text runs along the ring's centre line; its baseline sits 4px off it so it is centred in the ring */}
                      <path id={`mrmap-arc-${node.id}`} d={arcLine(C, C, lower ? rm + 4 : rm - 4, a0, a1, lower)} fill="none" stroke="none" />
                      <text className="pointer-events-none fill-white text-[11px]" style={textStyle}>
                        <textPath href={`#mrmap-arc-${node.id}`} startOffset="50%" textAnchor="middle">
                          {arcText ?? clipTo(node.label, curvedFit - iconRoom)}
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
                      {arcText ?? clipTo(node.label, radialFit - iconRoom)}
                    </text>
                  )}
                  {hasSession && !tiny && (() => {
                    // Left of the label in its reading direction. The label is centred on the arc
                    // (~6.3px a character), so the icon sits half a label plus a gap before it.
                    const label = arcText ?? clipTo(node.label, (mode === 'radial' ? radialFit : curvedFit) - iconRoom);
                    const off = mode ? (label.length * 6.3) / 2 + 11 : 0;
                    let px: number;
                    let py: number;
                    let rot: number;
                    if (mode === 'radial') {
                      const cx = C + rm * Math.sin(am);
                      const cy = C - rm * Math.cos(am);
                      rot = (am * 180) / Math.PI - 90 + (am > Math.PI ? 180 : 0);
                      const r = (rot * Math.PI) / 180;
                      px = cx - off * Math.cos(r);
                      py = cy - off * Math.sin(r);
                    } else {
                      // along the ring: text reads clockwise on the upper half, counter-clockwise below
                      const da = off / rm;
                      const ai = lower ? am + da : am - da;
                      px = C + rm * Math.sin(ai);
                      py = C - rm * Math.cos(ai);
                      rot = (ai * 180) / Math.PI + (lower ? 180 : 0);
                    }
                    return (
                      <g transform={`translate(${px.toFixed(1)} ${py.toFixed(1)}) rotate(${rot.toFixed(1)})`} className="pointer-events-none">
                        {/* A dark plate under the icon, plus a halo like the label text's (3px, rgb(0 0 0 / .55)).
                            lucide draws in a 24-unit box scaled to 10px (1 unit = .42px: white 1.5px, halo 4.5px = the text's 3px halo + the stroke); inline styles because
                            a stylesheet rule on svg strokes would beat the presentation attributes. */}
                        <rect x={-6} y={-6} width={12} height={12} rx={3} fill="#000" fillOpacity={0.55} />
                        <SquareTerminal x={-5} y={-5} width={10} height={10} aria-hidden="true" style={{ overflow: 'visible', stroke: '#000', strokeOpacity: 0.55, strokeWidth: 10.8 }} />
                        <SquareTerminal x={-5} y={-5} width={10} height={10} aria-hidden="true" style={{ overflow: 'visible', stroke: '#fff', strokeWidth: 3.6 }} />
                      </g>
                    );
                  })()}
                  {dot && (
                    <>
                      <circle
                        cx={dot.x}
                        cy={dot.y}
                        r={dotR}
                        fill={mrStatus ? NAMED_CHIP_COLORS[mrStatus.tone] : 'var(--fill-3)'}
                        stroke="var(--bg)"
                        strokeWidth={1.5}
                        opacity={dimmed(node)}
                        className="cursor-pointer"
                        role="button"
                        aria-label={node.label}
                        data-tip={tip}
                        onMouseEnter={() => setHover(node)}
                        onMouseLeave={() => setHover(null)}
                        onClick={(e) => pin(node, e)}
                      />
                      {todo > 0 && dotR >= 7 && (
                        <text
                          x={dot.x}
                          y={dot.y}
                          dy={3.5}
                          textAnchor="middle"
                          className="pointer-events-none fill-white text-[9px] font-semibold"
                          style={{ paintOrder: 'stroke', stroke: 'rgb(0 0 0 / 0.55)', strokeWidth: 2 }}
                        >
                          {todo > 9 ? '9+' : todo}
                        </text>
                      )}
                    </>
                  )}
                </g>
              );
            })}
            <g
              className={drilled ? 'cursor-pointer' : undefined}
              onClick={() => drilled && setDrill(undefined)}
              role={drilled ? 'button' : undefined}
              aria-label={drilled ? t`Back to all repositories` : undefined}
            >
              <circle cx={C} cy={C} r={ARC_RING[0][0] - 6} fill="var(--bg)" />
              <text x={C} y={C - 14} textAnchor="middle" className="fill-[var(--text-secondary)] text-xs">
                {shown ? clipTo(shown.kind === 'mr' && shown.mr ? shown.mr.reference : shown.label, 22) : set.label}
              </text>
              <text x={C} y={C + 8} textAnchor="middle" className="fill-[var(--text-primary)] text-[18px] font-semibold">
                {shown?.kind === 'mr' ? clipTo(shown.mr?.title ?? '', 14) : itemCountShort(shown ? shown.value : total)}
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
                {legendOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {t`Legend`}
                <span className="tabular-nums text-[var(--text-tertiary)]">{roots.length}</span>
              </button>
            )}
            {(!narrow || legendOpen) && (
              <>
                {drilled && (
                  <button
                    type="button"
                    onClick={() => setDrill(undefined)}
                    className="h-7 self-start rounded-[var(--radius-md)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--fill-1)] hover:text-[var(--text-primary)]"
                  >
                    {t`← All repositories`}
                  </button>
                )}
                <ul className="flex flex-col gap-0.5">
                  {[...roots].sort((a, b) => b.value - a.value).map((n) => (
                    <li key={n.id} className="flex flex-col">
                      <button
                        type="button"
                        onMouseEnter={() => setHover(n)}
                        onMouseLeave={() => setHover(null)}
                        onClick={() => !drilled && n.kind === 'repo' && setDrill(n.id)}
                        className="flex w-full items-center gap-2 rounded-[var(--radius-sm)] px-1.5 py-1 text-left hover:bg-[var(--fill-1)] focus-visible:outline-none focus-visible:shadow-[0_0_0_2px_var(--ring)]"
                      >
                        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: hueColor(n.hue, 0, n.role === 'assignees') }} />
                        <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{n.label}</span>
                        <span className="tabular-nums text-[var(--text-secondary)]">{n.value}</span>
                        <span className="w-9 text-right tabular-nums text-[11px] text-[var(--text-tertiary)]">{pctOf(n.value, total)}%</span>
                      </button>
                      {drilled &&
                        n.children.map((c) => {
                          const s = c.mr ? statusByKey.get(c.mr.key) : undefined;
                          return (
                            <div
                              key={c.id}
                              onMouseEnter={() => setHover(c)}
                              onMouseLeave={() => setHover(null)}
                              className="flex items-center gap-2 rounded-[var(--radius-sm)] py-0.5 pl-6 pr-1.5 text-[var(--text-secondary)] hover:bg-[var(--fill-1)]"
                            >
                              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: s ? NAMED_CHIP_COLORS[s.tone] : 'var(--fill-3)' }} />
                              <span className="min-w-0 flex-1 truncate">{c.label}</span>
                            </div>
                          );
                        })}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
          {pinned && (
            <MrMapPopover
              node={pinned.node}
              total={total}
              statusOf={statusOf}
              env={env}
              itemCount={itemCount}
              x={pinned.x}
              y={pinned.y}
              onClose={() => setPinned(null)}
              onZoom={!drilled && pinned.node.kind === 'repo' ? () => { setDrill(pinned.node.id); setPinned(null); } : undefined}
            />
          )}
        </div>
      )}
    </div>
  );
}
