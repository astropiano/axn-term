import type { PluginSettings, PluginSettingsSection } from '../../pluginSettings';
import { jiraConfig, jiraRequest, statusColor, type JiraConfig } from '../jira';
import { axnLog } from '../../log';
import { runCommand } from './exec';
import type {
  Board,
  DetailFact,
  BoardColumn,
  BoardRef,
  BoardSwimlanes,
  ItemDetail,
  StateCategory,
  TrackerItem,
  TrackerProvider,
  TrackerUser,
} from './model';

/**
 * Jira Cloud through the jira plugin's login (`jira:` section — base-url,
 * email, token/keychain): agile boards (columns and their status mapping
 * from the board configuration), "assigned to me and not done" as the
 * inbox, and issues in detail with the workflow's transitions, comments and
 * assign-me. A drop runs the transition that lands in one of the target
 * column's statuses.
 */

/** Guard against a runaway loop, not a page budget. */
const ISSUE_MAX = 50_000;
const PAGE = 100;
/** Done work older than this is history, not board state (the board's last column is no archive). */
const DONE_DAYS = 30;
const FIELDS = 'summary,status,assignee,issuetype,labels,updated,project,parent';

function config(settings: PluginSettings): JiraConfig {
  const r = jiraConfig(settings.jira as PluginSettingsSection | undefined);
  if (!r.ok) throw new Error(`Jira is not set up: ${r.reason}`);
  return r.config;
}

const call = (c: JiraConfig, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) =>
  jiraRequest(c, method, path, body, runCommand);

const CATEGORIES: Record<string, StateCategory> = { new: 'new', indeterminate: 'indeterminate', done: 'done' };

interface RawUser {
  accountId?: string;
  displayName?: string;
  emailAddress?: string;
  avatarUrls?: Record<string, string>;
}
interface RawIssue {
  id?: string;
  key?: string;
  fields?: {
    summary?: string;
    status?: { id?: string; name?: string; statusCategory?: { key?: string } };
    assignee?: RawUser | null;
    reporter?: RawUser | null;
    issuetype?: { name?: string };
    labels?: string[];
    /** The issue's sprint (agile endpoints) — `active` / `future` / `closed`. */
    sprint?: { state?: string } | null;
    updated?: string;
    created?: string;
    project?: { key?: string };
    description?: unknown;
    comment?: { total?: number; comments?: { id?: string; author?: RawUser; body?: unknown; created?: string }[] };
    priority?: { name?: string } | null;
    duedate?: string | null;
    fixVersions?: { name?: string }[];
    /** The epic / parent issue. */
    parent?: { key?: string; fields?: { summary?: string } } | null;
    timetracking?: { originalEstimate?: string; remainingEstimate?: string } | null;
  };
}

export function jiraFacts(baseUrl: string, raw: RawIssue): DetailFact[] {
  const f = raw.fields ?? {};
  const out: DetailFact[] = [];
  if (f.priority?.name) out.push({ kind: 'priority', value: f.priority.name });
  if (f.parent?.key) out.push({ kind: 'linked', value: f.parent.fields?.summary ? `${f.parent.key} · ${f.parent.fields.summary}` : f.parent.key, url: `${baseUrl}/browse/${f.parent.key}` });
  for (const v of f.fixVersions ?? []) if (v.name) out.push({ kind: 'milestone', value: v.name });
  if (f.duedate) out.push({ kind: 'due', value: f.duedate });
  const est = f.timetracking?.remainingEstimate ?? f.timetracking?.originalEstimate;
  if (est) out.push({ kind: 'estimate', value: est });
  return out;
}

const user = (u?: RawUser | null): TrackerUser | undefined =>
  u?.accountId
    ? { login: u.accountId, name: u.displayName, avatarUrl: u.avatarUrls?.['48x48'] ?? u.avatarUrls?.['24x24'] }
    : undefined;

export function issueToItem(baseUrl: string, raw: RawIssue): TrackerItem | undefined {
  if (!raw.key) return undefined;
  const f = raw.fields ?? {};
  const assignee = user(f.assignee);
  return {
    key: raw.key,
    ref: raw.key,
    kind: 'issue',
    title: f.summary ?? '',
    url: `${baseUrl}/browse/${raw.key}`,
    status: f.status?.name ?? '',
    category: CATEGORIES[f.status?.statusCategory?.key ?? ''] ?? 'new',
    project: f.project?.key,
    assignees: assignee ? [assignee] : [],
    labels: (f.labels ?? []).map((name) => ({ name })),
    updatedAt: f.updated,
    type: f.issuetype?.name,
    parent: f.parent?.key ? { key: f.parent.key, title: f.parent.fields?.summary ?? '' } : undefined,
    handle: f.status?.id,
  };
}

/** Atlassian Document Format → Markdown-ish text (paragraphs, lists, code, mentions, links). */
export function adfToText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as { type?: string; text?: string; content?: unknown[]; attrs?: Record<string, unknown>; marks?: { type?: string; attrs?: { href?: string } }[] };
  const kids = (sep = '') => (n.content ?? []).map(adfToText).join(sep);
  switch (n.type) {
    case 'text': {
      let t = n.text ?? '';
      for (const m of n.marks ?? []) {
        if (m.type === 'code') t = `\`${t}\``;
        else if (m.type === 'strong') t = `**${t}**`;
        else if (m.type === 'em') t = `_${t}_`;
        else if (m.type === 'link' && m.attrs?.href) t = `[${t}](${m.attrs.href})`;
      }
      return t;
    }
    case 'hardBreak':
      return '\n';
    case 'mention':
      return String(n.attrs?.text ?? '@someone');
    case 'emoji':
      return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
    case 'inlineCard':
      return String(n.attrs?.url ?? '');
    case 'heading':
      return `${'#'.repeat(Number(n.attrs?.level ?? 2))} ${kids()}\n\n`;
    case 'paragraph':
      return `${kids()}\n\n`;
    case 'codeBlock':
      return `\`\`\`\n${kids()}\n\`\`\`\n\n`;
    case 'blockquote':
      return `${kids().trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
    case 'bulletList':
      return `${(n.content ?? []).map((li) => `- ${adfToText(li).trim()}`).join('\n')}\n\n`;
    case 'orderedList':
      return `${(n.content ?? []).map((li, i) => `${i + 1}. ${adfToText(li).trim()}`).join('\n')}\n\n`;
    case 'rule':
      return '---\n\n';
    default:
      return kids();
  }
}

/** Plain text → an ADF document, one paragraph per blank-line block. */
export function textToAdf(text: string): unknown {
  const blocks = text.trim().split(/\n{2,}/);
  return {
    type: 'doc',
    version: 1,
    content: blocks.map((b) => ({
      type: 'paragraph',
      content: b.split('\n').flatMap((line, i) => [
        ...(i > 0 ? [{ type: 'hardBreak' }] : []),
        ...(line ? [{ type: 'text', text: line }] : []),
      ]),
    })),
  };
}

interface RawBoardConfig {
  /** `scrum` or `kanban`. */
  type?: string;
  columnConfig?: { columns?: { name?: string; statuses?: { id?: string }[] }[] };
}

/** Board columns from the board configuration; `meta['col:<id>']` lists the column's status ids. */
/** Jira's swimlane method → how the view groups (`Stories` = children under their parent, `Spaces` = projects). */
export function swimlaneStrategyOf(raw: string | undefined): Exclude<BoardSwimlanes['strategy'], 'custom'> | undefined {
  const s = raw?.toLowerCase() ?? '';
  if (!s || s === 'none') return 'none';
  if (s.includes('assignee')) return 'assignee';
  if (s.includes('epic') || s.includes('parent') || s.includes('stories')) return 'parent';
  if (s.includes('project') || s.includes('space')) return 'project';
  return undefined;
}

interface RawSwimlaneModel {
  swimlanesConfig?: { swimlaneStrategy?: string; swimlanes?: { id?: number | string; name?: string; isDefault?: boolean; position?: number }[] };
}
interface RawWorkData {
  swimlanesData?: { customSwimlanesData?: { swimlanes?: { id?: number | string; name?: string; issueIds?: (number | string)[]; defaultSwimlane?: boolean; position?: number }[] } };
  issuesData?: { issues?: { id?: number | string; key?: string }[] };
}

/**
 * The swimlanes configured on the board. Jira's agile API does not expose
 * them, its own board page reads `greenhopper` (unsupported, so every failure
 * means "no configured swimlanes" and the view offers its own grouping):
 * `rapidviewconfig/editmodel` names the method; for JQL lanes (`custom`)
 * `xboard/work/allData` has Jira's own assignment of each issue to a lane.
 */
export async function boardSwimlanes(c: JiraConfig, boardId: string): Promise<BoardSwimlanes | undefined> {
  try {
    const model = (await call(c, 'GET', `/rest/greenhopper/1.0/rapidviewconfig/editmodel.json?rapidViewId=${encodeURIComponent(boardId)}`)) as RawSwimlaneModel;
    const method = model?.swimlanesConfig?.swimlaneStrategy;
    if (method !== 'custom') {
      const strategy = swimlaneStrategyOf(method);
      return strategy ? { strategy } : undefined;
    }
    const work = (await call(c, 'GET', `/rest/greenhopper/1.0/xboard/work/allData.json?rapidViewId=${encodeURIComponent(boardId)}`)) as RawWorkData;
    const raw = work?.swimlanesData?.customSwimlanesData?.swimlanes ?? [];
    if (raw.length === 0) return undefined;
    const keyOfId = new Map((work.issuesData?.issues ?? []).map((i) => [String(i.id), i.key ?? '']));
    const lanes = [...raw].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    const laneOf: Record<string, string> = {};
    for (const lane of lanes) {
      for (const id of lane.issueIds ?? []) {
        const key = keyOfId.get(String(id));
        if (key) laneOf[key] = String(lane.id);
      }
    }
    return {
      strategy: 'custom',
      lanes: lanes.map((l) => ({ id: String(l.id), name: l.name ?? '' })),
      laneOf,
      defaultLane: (lanes.find((l) => l.defaultSwimlane) ?? lanes[lanes.length - 1])?.id?.toString(),
    };
  } catch (e) {
    axnLog('warn', 'jira', `swimlane config not read: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

export function columnsOf(cfg: RawBoardConfig): { columns: BoardColumn[]; statusToColumn: Map<string, string>; meta: Record<string, string> } {
  const raw = cfg.columnConfig?.columns ?? [];
  const statusToColumn = new Map<string, string>();
  const meta: Record<string, string> = {};
  const columns = raw.map((c, i) => {
    const id = `col:${i}`;
    const ids = (c.statuses ?? []).map((s) => s.id).filter((s): s is string => !!s);
    for (const s of ids) statusToColumn.set(s, id);
    meta[id] = ids.join(',');
    return {
      id,
      name: c.name ?? `Column ${i + 1}`,
      category: (i === 0 ? 'new' : i === raw.length - 1 ? 'done' : 'indeterminate') as StateCategory,
      droppable: ids.length > 0,
    };
  });
  return { columns, statusToColumn, meta };
}

async function me(c: JiraConfig): Promise<RawUser> {
  return (await call(c, 'GET', '/rest/api/3/myself')) as RawUser;
}

export const jiraProvider: TrackerProvider = {
  id: 'jira',
  name: 'Jira',
  logo: 'Ticket',
  hasBacklog: true,
  enabled: (settings) =>
    jiraConfig(settings.jira as PluginSettingsSection | undefined).ok,
  settingsKey: (settings) => {
    const r = jiraConfig(settings.jira as PluginSettingsSection | undefined);
    return r.ok ? `${r.config.baseUrl}|${r.config.projectKeys.join(',')}` : '';
  },
  isActive: (status, category, settings) => {
    const r = jiraConfig(settings.jira as PluginSettingsSection | undefined);
    const listed = r.ok ? r.config.inFlightStatuses : undefined;
    return listed ? listed.includes(status.trim().toLowerCase()) : category === 'indeterminate';
  },
  statusColor: (status, category, settings) => {
    const r = jiraConfig(settings.jira as PluginSettingsSection | undefined);
    return r.ok ? statusColor(r.config.statusColors, status, category ?? '') : undefined;
  },

  async listBoards(settings) {
    const c = config(settings);
    // One configured board: ask for just that one (its name and project).
    if (c.boardId) {
      const b = (await call(c, 'GET', `/rest/agile/1.0/board/${encodeURIComponent(c.boardId)}`)) as {
        id?: number;
        name?: string;
        location?: { projectKey?: string };
      };
      const project = b?.location?.projectKey ?? c.projectKeys[0];
      return [
        {
          id: String(b?.id ?? c.boardId),
          title: b?.name ?? `Board ${c.boardId}`,
          scope: project,
          url: `${c.baseUrl}/jira/software/projects/${project}/boards/${c.boardId}`,
        },
      ];
    }
    // One request per project key, side by side. A key Jira rejects (a typo,
    // a project the account cannot see: HTTP 400 "No project could be found")
    // must not take the other projects' boards down with it.
    const results = await Promise.all(
      c.projectKeys.map(async (project) => {
        try {
          const res = (await call(c, 'GET', `/rest/agile/1.0/board?maxResults=50&projectKeyOrId=${encodeURIComponent(project)}`)) as {
            values?: { id?: number; name?: string; type?: string; location?: { projectKey?: string } }[];
          };
          return { project, values: res?.values ?? [] };
        } catch (e) {
          return { project, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
    const failed = results.filter((r): r is { project: string; error: string } => 'error' in r);
    if (failed.length > 0) {
      const detail = failed.map((f) => `${f.project}: ${f.error}`).join('; ');
      // Everything failed: that is a real error (auth, network) — say which keys.
      if (failed.length === results.length) throw new Error(`Jira: no board list for ${detail}`);
      axnLog('warn', 'jira', `boards skipped — ${detail}`);
    }
    const out: BoardRef[] = [];
    for (const r of results) {
      if ('error' in r) continue;
      for (const b of r.values) {
        if (!b.id || out.some((o) => o.id === String(b.id))) continue;
        out.push({
          id: String(b.id),
          title: b.name ?? `Board ${b.id}`,
          scope: b.location?.projectKey ?? r.project,
          url: `${c.baseUrl}/jira/software/projects/${b.location?.projectKey ?? r.project}/boards/${b.id}`,
        });
      }
    }
    return out;
  },

  async loadBoard(ref, settings, onProgress) {
    const c = config(settings);
    const [cfg, self, swimlanes] = await Promise.all([
      call(c, 'GET', `/rest/agile/1.0/board/${ref.id}/configuration`) as Promise<RawBoardConfig>,
      me(c).catch(() => undefined),
      boardSwimlanes(c, ref.id),
    ]);
    const { columns: allColumns, statusToColumn, meta } = columnsOf(cfg);
    // Jira keeps the backlog apart from the board: a Scrum board shows the active sprint (the rest is the
    // backlog), a Kanban board's "Backlog" column is not a lane. Here too: `items` are the board's, `backlog` the rest.
    const scrum = cfg.type === 'scrum';
    const backlogCol = !scrum && /^backlog$/i.test(allColumns[0]?.name ?? '') ? allColumns[0]!.id : undefined;
    const columns = backlogCol ? allColumns.filter((col) => col.id !== backlogCol) : allColumns;
    const hasBacklog = scrum || !!backlogCol;
    const backlog: TrackerItem[] = [];
    const fields = scrum ? `${FIELDS},sprint` : FIELDS;
    const jql = encodeURIComponent(`statusCategory != Done OR updated >= -${DONE_DAYS}d ORDER BY Rank ASC`);
    const items: TrackerItem[] = [];
    const placement: Record<string, string> = {};
    let total = 0;
    let seen = 0;
    const snapshot = (): Board => ({ ref, columns, items: [...items], swimlanes, backlog: hasBacklog ? [...backlog] : undefined, placement: { ...placement }, total, viewer: self?.accountId, truncated: seen < total, meta });
    for (let startAt = 0; startAt < ISSUE_MAX; startAt += PAGE) {
      const page = (await call(
        c,
        'GET',
        `/rest/agile/1.0/board/${ref.id}/issue?maxResults=${PAGE}&startAt=${startAt}&fields=${fields}&jql=${jql}`,
      )) as { issues?: RawIssue[]; total?: number };
      const batch = page?.issues ?? [];
      seen += batch.length;
      total = page?.total ?? seen;
      for (const r of batch) {
        const item = issueToItem(c.baseUrl, r);
        if (!item) continue;
        const col = item.handle ? statusToColumn.get(item.handle) : undefined;
        if (scrum && r.fields?.sprint?.state !== 'active') {
          // Outside the active sprint: the backlog (finished work is no backlog).
          if (item.category !== 'done') backlog.push(item);
          continue;
        }
        if (!col) continue; // statuses the board does not map are not on it
        if (col === backlogCol) {
          backlog.push(item);
          continue;
        }
        items.push(item);
        placement[item.key] = col;
      }
      // Jira may cap maxResults below what was asked: page by what came back.
      if (batch.length === 0 || seen >= total) break;
      startAt = seen - PAGE;
      onProgress?.(snapshot());
    }
    return snapshot();
  },

  async moveItem(board, item, column, settings) {
    const c = config(settings);
    const targets = new Set((board.meta?.[column.id] ?? '').split(',').filter(Boolean));
    const res = (await call(c, 'GET', `/rest/api/3/issue/${encodeURIComponent(item.key)}/transitions`)) as {
      transitions?: { id?: string; to?: { id?: string } }[];
    };
    const tr = (res?.transitions ?? []).find((t) => t.to?.id && targets.has(t.to.id));
    if (!tr?.id) throw new Error(`The workflow has no transition from “${item.status}” to “${column.name}”.`);
    await call(c, 'POST', `/rest/api/3/issue/${encodeURIComponent(item.key)}/transitions`, { transition: { id: tr.id } });
  },

  async listTodos(settings) {
    const c = config(settings);
    const res = (await call(c, 'POST', '/rest/api/3/search/jql', {
      jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
      maxResults: 50,
      fields: FIELDS.split(','),
    })) as { issues?: RawIssue[] };
    return (res?.issues ?? [])
      .map((r) => issueToItem(c.baseUrl, r))
      .filter((i): i is TrackerItem => !!i)
      .map((i) => ({
        id: i.key,
        title: i.title,
        reason: 'assigned' as const,
        kind: 'issue' as const,
        project: i.project,
        url: i.url,
        itemKey: i.key,
        ref: i.ref,
        type: i.type,
        status: i.status,
        category: i.category,
        unread: i.category === 'new',
        updatedAt: i.updatedAt ?? '',
      }));
  },

  async loadDetail(key, settings) {
    const c = config(settings);
    const k = encodeURIComponent(key);
    const [raw, tr, self] = await Promise.all([
      call(c, 'GET', `/rest/api/3/issue/${k}?fields=${FIELDS},description,reporter,created,comment,priority,duedate,fixVersions,timetracking`) as Promise<RawIssue>,
      call(c, 'GET', `/rest/api/3/issue/${k}/transitions`) as Promise<{
        transitions?: { id?: string; name?: string; to?: { statusCategory?: { key?: string } } }[];
      }>,
      me(c).catch(() => undefined),
    ]);
    const item = issueToItem(c.baseUrl, raw);
    if (!item) throw new Error(`Jira: ${key} not found`);
    const f = raw.fields ?? {};
    return {
      item,
      body: adfToText(f.description).trim(),
      author: user(f.reporter),
      createdAt: f.created,
      comments: (f.comment?.comments ?? []).map((cm) => ({
        id: cm.id ?? '',
        body: adfToText(cm.body).trim(),
        createdAt: cm.created ?? '',
        author: user(cm.author) ?? { login: 'unknown' },
      })),
      assignedToMe: !!self?.accountId && item.assignees.some((a) => a.login === self.accountId),
      facts: jiraFacts(c.baseUrl, raw),
      commentCount: f.comment?.total,
      transitions: (tr?.transitions ?? [])
        .filter((t) => t.id && t.name)
        .map((t) => ({ id: t.id!, name: t.name!, category: CATEGORIES[t.to?.statusCategory?.key ?? ''] })),
    } satisfies ItemDetail;
  },

  async addComment(key, body, settings) {
    await call(config(settings), 'POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: textToAdf(body) });
  },

  async transition(key, transitionId, settings) {
    await call(config(settings), 'POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      transition: { id: transitionId },
    });
  },

  async assignMe(key, assign, settings) {
    const c = config(settings);
    const self = assign ? await me(c) : undefined;
    await call(c, 'PUT', `/rest/api/3/issue/${encodeURIComponent(key)}/assignee`, {
      accountId: self?.accountId ?? null,
    });
  },
};

