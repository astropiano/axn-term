import { load as loadYaml } from 'js-yaml';
import type { DirEntry, PathStat } from '@axn-term/session-backend';
import { shellQuote } from '../../shellQuote';

/**
 * Architecture dashboard model — pure parsing plus a loader over a small IO
 * seam, so everything here is unit-tested without a backend.
 *
 * Two kinds of data, kept apart in the model and the UI:
 * - **inferred**: `axn-dev c4model scan` output — facts read off the tree,
 *   cached per repo root + commit (`scanCache`);
 * - **curated**: files the repository owns under `.axn-dev/` —
 *   `architecture/architecture.yaml` (components and their relations) and
 *   the `c4model/<slug>/` working directories `axn-dev c4model init`
 *   creates. Re-read on every load: they change without a commit.
 */

export const CURATED_FILE = '.axn-dev/architecture/architecture.yaml';
export const C4_ROOT = '.axn-dev/c4model';

// ---------------------------------------------------------------------------
// inferred: `axn-dev c4model scan`
// ---------------------------------------------------------------------------

export interface RepoScan {
  root: string;
  name: string;
  git?: { branch: string; remote?: string };
  readme?: { path: string; excerpt: string };
  manifests: { file: string; kind: string; summary?: string }[];
  tree: string[];
  sources: Record<string, number>;
  notables: string[];
}

/** Parse `axn-dev c4model scan` stdout — tolerant of log lines around the JSON. */
export function parseScan(output: string): RepoScan {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(output.trim() || 'axn-dev printed no scan output.');
  let value: Partial<RepoScan>;
  try {
    value = JSON.parse(output.slice(start, end + 1)) as Partial<RepoScan>;
  } catch {
    throw new Error('axn-dev printed a scan that is not valid JSON.');
  }
  if (typeof value.root !== 'string' || !Array.isArray(value.tree) || !Array.isArray(value.manifests)) {
    throw new Error('axn-dev returned an unrecognized repository scan.');
  }
  return {
    root: value.root,
    name: typeof value.name === 'string' ? value.name : value.root.split('/').pop() || value.root,
    git: value.git,
    readme: value.readme,
    manifests: value.manifests,
    tree: value.tree,
    sources: value.sources && typeof value.sources === 'object' ? value.sources : {},
    notables: Array.isArray(value.notables) ? value.notables : [],
  };
}

// ---------------------------------------------------------------------------
// curated: .axn-dev/architecture/architecture.yaml
// ---------------------------------------------------------------------------

export interface CuratedComponent {
  id: string;
  name: string;
  /** Free text: app, library, service, database, external, … */
  kind?: string;
  description?: string;
  /** Repo-relative files/folders that implement the component. */
  paths: string[];
  /** Ids of components this one depends on. */
  dependsOn: string[];
}

export interface CuratedArchitecture {
  system?: { name?: string; description?: string };
  components: CuratedComponent[];
}

export interface ParsedCurated {
  model: CuratedArchitecture;
  /** Problems found while reading — shown, never fatal. */
  issues: string[];
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).filter((s): s is string => !!s) : str(v) ? [str(v)!] : [];

/**
 * Parse and validate `architecture.yaml`:
 *
 * ```yaml
 * system: { name: axn-term, description: … }
 * components:
 *   - id: shell-ui
 *     name: Shell UI
 *     kind: library
 *     description: Protocol-agnostic UI
 *     paths: [libs/shell-ui]
 *     depends-on: [session-backend]
 * ```
 *
 * Invalid entries are dropped with an issue; unknown `depends-on` ids and
 * duplicate ids are reported. Throws only when the YAML itself is broken.
 */
export function parseCurated(text: string): ParsedCurated {
  const issues: string[] = [];
  if (!text.trim()) return { model: { components: [] }, issues };
  let raw: unknown;
  try {
    raw = loadYaml(text);
  } catch (e) {
    throw new Error(`${CURATED_FILE} is not valid YAML: ${(e as Error).message.split('\n')[0]}`);
  }
  if (raw == null) return { model: { components: [] }, issues };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${CURATED_FILE} must be a mapping with a components list.`);
  }
  const doc = raw as Record<string, unknown>;
  const sys = doc.system && typeof doc.system === 'object' ? (doc.system as Record<string, unknown>) : undefined;
  const system = sys ? { name: str(sys.name), description: str(sys.description) } : undefined;

  const components: CuratedComponent[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(doc.components) ? doc.components : [];
  if (doc.components !== undefined && !Array.isArray(doc.components)) {
    issues.push('components must be a list.');
  }
  list.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') {
      issues.push(`components[${i}] is not a mapping.`);
      return;
    }
    const e = entry as Record<string, unknown>;
    const id = str(e.id);
    if (!id) {
      issues.push(`components[${i}] has no id.`);
      return;
    }
    if (seen.has(id)) {
      issues.push(`Component id '${id}' is used more than once.`);
      return;
    }
    seen.add(id);
    components.push({
      id,
      name: str(e.name) ?? id,
      kind: str(e.kind),
      description: str(e.description),
      paths: strList(e.paths),
      dependsOn: strList(e['depends-on'] ?? e.dependsOn),
    });
  });
  for (const c of components) {
    for (const dep of c.dependsOn) {
      if (!seen.has(dep)) issues.push(`'${c.id}' depends on unknown component '${dep}'.`);
    }
  }
  return { model: { system, components }, issues };
}

/** Components depending on `id` — the reverse edges of `dependsOn`. */
export function dependents(model: CuratedArchitecture, id: string): CuratedComponent[] {
  return model.components.filter((c) => c.dependsOn.includes(id));
}

// ---------------------------------------------------------------------------
// curated: .axn-dev/c4model/<slug>/ (axn-dev c4model init)
// ---------------------------------------------------------------------------

export interface C4Level {
  file: string;
  /** Repo-relative path of the level file. */
  path: string;
  /** "Context", "Containers", … from the file name. */
  label: string;
  /** Holds more than the stub comment `init` writes. */
  written: boolean;
  hasDiagram: boolean;
}

export interface C4Workdir {
  slug: string;
  path: string;
  title: string;
  date?: string;
  levels: C4Level[];
  /** The rendered `c4-decomposition.md` when `render` wrote one there. */
  rendered?: string;
}

/** `02-containers.md` → `Containers`. */
export function levelLabel(file: string): string {
  const base = file.replace(/\.md$/i, '').replace(/^\d+[-_]?/, '');
  return base ? base.charAt(0).toUpperCase() + base.slice(1).replace(/[-_]/g, ' ') : file;
}

/** A level counts as written once it holds text beyond HTML comments. */
export function levelWritten(text: string): boolean {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0;
}

export function parseMeta(text: string): { title?: string; date?: string } {
  try {
    const v = loadYaml(text) as Record<string, unknown> | null;
    if (!v || typeof v !== 'object') return {};
    const date = v.date instanceof Date ? v.date.toISOString().slice(0, 10) : str(v.date);
    return { title: str(v.title), date };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// loader
// ---------------------------------------------------------------------------

/** The slice of `PluginApi` the loader needs. */
export interface ArchitectureIO {
  exec: (command: string, cwd?: string) => Promise<string>;
  readFile: (path: string, cwd?: string) => Promise<string>;
  listDir: (path: string, cwd?: string) => Promise<DirEntry[] | null>;
  statPath: (path: string, cwd?: string) => Promise<PathStat | null>;
}

export interface RepoIdentity {
  root: string;
  commit: string;
}

export interface ArchitectureSnapshot {
  repo: RepoIdentity;
  /** Unset until a scan ran for this commit (scans run only on request). */
  scan?: RepoScan;
  scanError?: string;
  /** Unset when the repo has no architecture.yaml. */
  curated?: ParsedCurated;
  curatedError?: string;
  c4: C4Workdir[];
  /** Last failed `axn-dev c4model init|render` from the view. */
  c4Error?: string;
  /** Curated component paths that do not exist in the checkout. */
  missingPaths: string[];
  /** When the scan was taken (ms). */
  scannedAt?: number;
}

/** Repo toplevel + HEAD for a directory; throws outside a git repo. */
export async function resolveRepo(io: ArchitectureIO, cwd: string): Promise<RepoIdentity> {
  const out = await io.exec(
    `git -C ${shellQuote(cwd)} rev-parse --show-toplevel HEAD 2>/dev/null || true`,
    cwd,
  );
  const [root, commit] = out.trim().split('\n').map((l) => l.trim());
  if (!root) throw new Error('not-a-repo');
  return { root, commit: commit && /^[0-9a-f]{7,64}$/i.test(commit) ? commit : 'no-commit' };
}

const scanCache = new Map<string, { scan: RepoScan; at: number }>();
const SCAN_CACHE_MAX = 20;

/** Clears the per-commit scan cache (tests). */
export function clearScanCache() {
  scanCache.clear();
}

/**
 * `axn-dev c4model scan`, cached per repo root + commit so sessions on the
 * same checkout share one result. `force` rescans (the manual refresh) —
 * uncommitted changes never move the key.
 */
export async function loadScan(
  io: ArchitectureIO,
  repo: RepoIdentity,
  force = false,
): Promise<{ scan: RepoScan; at: number }> {
  const key = `${repo.root}@${repo.commit}`;
  const hit = scanCache.get(key);
  if (hit && !force) return hit;
  const output = await io.exec(`axn-dev c4model scan --repo ${shellQuote(repo.root)}`, repo.root);
  const entry = { scan: parseScan(output), at: Date.now() };
  scanCache.delete(key);
  scanCache.set(key, entry);
  while (scanCache.size > SCAN_CACHE_MAX) scanCache.delete(scanCache.keys().next().value!);
  return entry;
}

/** `axn-dev c4model init` for a new working directory under `.axn-dev/c4model/`. */
export function c4InitCommand(title: string): string {
  return `axn-dev c4model init --title ${shellQuote(title)}`;
}

/** `axn-dev c4model render` of one working directory (single file, default output). */
export function c4RenderCommand(dir: string): string {
  return `axn-dev c4model render --dir ${shellQuote(dir)}`;
}

async function loadC4(io: ArchitectureIO, root: string): Promise<C4Workdir[]> {
  const dirs = (await io.listDir(C4_ROOT, root)) ?? [];
  const out: C4Workdir[] = [];
  for (const d of dirs.filter((e) => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${C4_ROOT}/${d.name}`;
    const meta = parseMeta(await io.readFile(`${path}/meta.yaml`, root).catch(() => ''));
    const files = ((await io.listDir(`${path}/levels`, root)) ?? [])
      .filter((e) => e.isFile && /\.md$/i.test(e.name))
      .map((e) => e.name)
      .sort();
    const levels: C4Level[] = [];
    for (const file of files) {
      const text = await io.readFile(`${path}/levels/${file}`, root).catch(() => '');
      levels.push({
        file,
        path: `${path}/levels/${file}`,
        label: levelLabel(file),
        written: levelWritten(text),
        hasDiagram: /```mermaid/i.test(text),
      });
    }
    const rendered = (await io.statPath(`${path}/c4-decomposition.md`, root))
      ? `${path}/c4-decomposition.md`
      : undefined;
    out.push({ slug: d.name, path, title: meta.title ?? d.name, date: meta.date, levels, rendered });
  }
  return out;
}

/** The cached scan of this commit, without running axn-dev. */
export function peekScan(repo: RepoIdentity): { scan: RepoScan; at: number } | undefined {
  return scanCache.get(`${repo.root}@${repo.commit}`);
}

/**
 * Everything the dashboard shows for one repo. Each part fails on its own:
 * a missing axn-dev still shows the curated files, a broken YAML still
 * shows the scan. `scan: 'cached'` (the default) never runs axn-dev — it
 * only reuses this commit's earlier scan; `'run'` rescans.
 */
export async function loadArchitecture(
  io: ArchitectureIO,
  repo: RepoIdentity,
  scanMode: 'cached' | 'run' = 'cached',
): Promise<ArchitectureSnapshot> {
  const snap: ArchitectureSnapshot = { repo, c4: [], missingPaths: [] };
  const [scan, curatedText, c4] = await Promise.all([
    scanMode === 'run'
      ? loadScan(io, repo, true).catch((e: unknown) => e as Error)
      : Promise.resolve(peekScan(repo)),
    io.statPath(CURATED_FILE, repo.root).then((s) =>
      s ? io.readFile(CURATED_FILE, repo.root) : undefined,
    ).catch((e: unknown) => e as Error),
    loadC4(io, repo.root).catch(() => [] as C4Workdir[]),
  ]);
  if (scan instanceof Error) snap.scanError = scan.message;
  else if (scan) {
    snap.scan = scan.scan;
    snap.scannedAt = scan.at;
  }
  if (curatedText instanceof Error) snap.curatedError = curatedText.message;
  else if (curatedText !== undefined) {
    try {
      snap.curated = parseCurated(curatedText);
    } catch (e) {
      snap.curatedError = (e as Error).message;
    }
  }
  snap.c4 = c4;
  if (snap.curated) {
    const paths = [...new Set(snap.curated.model.components.flatMap((c) => c.paths))];
    const stats = await Promise.all(paths.map((p) => io.statPath(p, repo.root).catch(() => null)));
    snap.missingPaths = paths.filter((_, i) => !stats[i]);
  }
  return snap;
}
