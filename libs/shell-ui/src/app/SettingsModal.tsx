import { useLayoutEffect, useRef, useState } from 'react';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { ShellSession, Workspace } from '../types';
import { enterSurface, surfaceRef } from '../motion';
import { COARSE_POINTER_QUERY } from '../useMediaQuery';
import { Dialog } from './Dialog';
import { Card, CardNote, ghostBtn, Section } from './pageParts';
import { PanelSearch } from './SessionPanel';
import {
  matchingPlugins,
  pluginEntries,
  pluginKey,
  PluginList,
  PluginPage,
  type PluginEntry,
} from './settings/PluginSettings';
import { matchesQuery, SettingRow } from './settings/SettingRow';
import { SETTINGS_PAGES, type SettingsPage } from './settings/pages';
import { useSettingsPages } from './settings/useSettingsPages';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  embedded?: boolean;
  /** The page to open on; without it, the first one (narrow: the list of pages). */
  page?: SettingsPage;
  /** This window's sessions and workspaces, handed to plugins' `renderSettings`. */
  sessions?: readonly ShellSession[];
  workspaces?: readonly Workspace[];
}

const NONE: readonly never[] = [];

type PageId = SettingsPage;

const PAGES = SETTINGS_PAGES;

/**
 * Settings: pages in a side bar, one search over all of them. Where the
 * panel is narrow (phones, a small window) the list of pages is a screen of
 * its own and a page opens over it.
 */
export function SettingsModal({ open, onClose, embedded, page, sessions = NONE, workspaces = NONE }: SettingsModalProps) {
  const { t } = useLingui();

  if (!open) return null;
  if (embedded) {
    return (
      <div className="@container h-full w-full">
        <SettingsPanel sessions={sessions} workspaces={workspaces} initialPage={page} />
      </div>
    );
  }
  return (
    <Dialog
      label={t`Settings`}
      onClose={onClose}
      closeOnScrim
      // Touch: no field gets the focus, so no keyboard comes up.
      initialFocus={window.matchMedia(COARSE_POINTER_QUERY).matches ? 'panel' : 'auto'}
      className="@container h-[640px] max-h-[calc(100dvh-2rem)] w-[860px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-[var(--radius-xl)] bg-[var(--bg)] shadow-[var(--shadow-pop)] max-sm:h-dvh max-sm:max-h-none max-sm:w-full max-sm:max-w-none max-sm:rounded-none max-sm:pb-[env(safe-area-inset-bottom)] max-sm:pt-[env(safe-area-inset-top)]"
    >
      <SettingsPanel sessions={sessions} workspaces={workspaces} onClose={onClose} initialPage={page} />
    </Dialog>
  );
}

const visible = (el: Element) => el.getClientRects().length > 0;

function SettingsPanel({
  onClose,
  sessions,
  workspaces,
  initialPage,
}: {
  onClose?: () => void;
  initialPage?: PageId;
  sessions: readonly ShellSession[];
  workspaces: readonly Workspace[];
}) {
  const { t } = useLingui();
  const pages = useSettingsPages();
  // null: nothing picked yet — the wide layout shows the first page, the
  // narrow one the list of pages.
  const [picked, setPicked] = useState<PageId | null>(initialPage ?? null);
  const [pluginId, setPluginId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  /** Filter on the plugins page itself — narrows the lists in place. */
  const [pluginQuery, setPluginQuery] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** What to focus on the screen just opened (a selector). */
  const [focusRequest, setFocusRequest] = useState<{ on: string } | null>(null);

  const q = query.trim();
  const page = picked ?? 'general';
  const plugin = page === 'plugins' && !q ? pluginEntries().find((e) => pluginKey(e) === pluginId) : undefined;
  const pageLabel = t(PAGES.find((p) => p.id === page)!.label);
  const pq = pluginQuery.trim();
  const filteredPlugins = pq ? matchingPlugins(pq) : pluginEntries();

  // The control that opened a screen can be gone with the old one. Move the
  // focus on, or keyboard and screen-reader users start over at the top.
  useLayoutEffect(() => {
    if (!focusRequest) return;
    const target = panel.current?.querySelector<HTMLElement>(focusRequest.on);
    if (target && visible(target)) target.focus();
    else if (!document.activeElement || !visible(document.activeElement)) heading.current?.focus();
    // Narrow: a whole column came up, title bar included. (Wide: both
    // columns stay, and the new page plays in on its own.)
    const columns = [...(panel.current?.children ?? [])].filter(visible);
    if (columns.length === 1 && columns[0] instanceof HTMLElement) enterSurface(columns[0], 'page');
  }, [focusRequest]);

  const openPage = (id: PageId) => {
    // Still visible in the wide layout, where the focus stays on it.
    setFocusRequest({ on: `[data-page="${id}"]` });
    setPicked(id);
    setPluginId(null);
    setQuery('');
  };
  const openPlugin = (entry: PluginEntry) => {
    setFocusRequest({ on: '[data-settings-heading]' });
    setPicked('plugins');
    setPluginId(pluginKey(entry));
    setQuery('');
  };
  const back = () => {
    if (plugin) {
      setFocusRequest({ on: `[data-plugin=${JSON.stringify(pluginKey(plugin))}]` });
      setPluginId(null);
    } else {
      setFocusRequest({ on: `[data-page="${page}"]` });
      setPicked(null);
    }
  };

  const closeButton = onClose && (
    <button type="button" aria-label={t`Close`} data-tip={t`Close`} onClick={onClose} className={ghostBtn}>
      <X aria-hidden className="h-4 w-4" />
    </button>
  );
  // Narrow: one of the two columns at a time — both while searching, with
  // the results below the search field.
  const listOnly = picked === null && !q;

  return (
    <div
      ref={panel}
      // Settings explain themselves in small secondary text, on cards. Many
      // themes keep that colour too faint for reading, so it is stronger here.
      className="flex h-full w-full flex-col bg-[var(--bg)] text-[var(--text-primary)] [--text-secondary:var(--text-detail)] @2xl:flex-row"
    >
      <div
        className={`min-h-0 flex-col gap-3 px-2.5 pb-2.5 pt-3 @2xl:flex @2xl:w-52 @2xl:shrink-0 @2xl:bg-[var(--chrome)] @2xl:shadow-[inset_-1px_0_0_var(--hairline)] ${
          listOnly ? 'flex flex-1 @2xl:flex-none' : q ? 'flex shrink-0' : 'hidden'
        }`}
      >
        <div className="flex h-6 shrink-0 items-center justify-between pl-2.5">
          <h2 className="text-[15px] font-semibold">
            <Trans>Settings</Trans>
          </h2>
          <span className="@2xl:hidden">{closeButton}</span>
        </div>
        <div
          data-autofocus
          className="flex shrink-0 pointer-coarse:[&_input]:h-10"
          onKeyDown={(e) => {
            // Escape clears the search first; a second one closes the dialog.
            if (e.key === 'Escape' && query) e.stopPropagation();
          }}
        >
          <PanelSearch value={query} onChange={setQuery} placeholder={t`Search settings`} label={t`Search settings`} />
        </div>
        <nav
          aria-label={t`Settings pages`}
          className={`min-h-0 flex-col gap-0.5 overflow-y-auto @2xl:flex ${q ? 'hidden' : 'flex'}`}
        >
          {PAGES.map(({ id, label, icon: Icon }) => {
            const current = id === page && !q;
            return (
              <button
                key={id}
                type="button"
                data-page={id}
                aria-current={current ? 'page' : undefined}
                onClick={() => openPage(id)}
                className={`flex min-h-10 w-full shrink-0 items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-1 text-left text-[13px] outline-offset-[-2px] transition-colors duration-[var(--dur-1)] pointer-coarse:min-h-12 @2xl:min-h-[30px] @2xl:pointer-coarse:min-h-10 ${
                  current
                    ? '@2xl:bg-[var(--fill-accent)] @2xl:font-semibold'
                    : 'hover:bg-[var(--fill-1)] @2xl:text-[var(--text-secondary)] @2xl:hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon aria-hidden className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{t(label)}</span>
                <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-[var(--text-tertiary)] @2xl:hidden" />
              </button>
            );
          })}
        </nav>
      </div>

      <div className={`min-h-0 min-w-0 flex-1 flex-col @2xl:flex ${listOnly ? 'hidden' : 'flex'}`}>
        <div
          className={`h-12 shrink-0 items-center gap-1 pl-3.5 pr-2.5 shadow-[inset_0_-1px_0_var(--hairline)] @2xl:flex @2xl:pl-5 @2xl:shadow-none ${
            q ? 'hidden' : 'flex'
          }`}
        >
          {!q && (
            <button
              type="button"
              onClick={back}
              aria-label={plugin ? t`All plugins` : t`All settings`}
              data-tip={plugin ? t`All plugins` : t`All settings`}
              className={`${ghostBtn} -ml-2 ${plugin ? '' : '@2xl:hidden'}`}
            >
              <ChevronLeft aria-hidden className="h-4 w-4" />
            </button>
          )}
          <h2
            ref={heading}
            tabIndex={-1}
            data-settings-heading
            className="min-w-0 flex-1 truncate text-[15px] font-semibold outline-none"
          >
            {q ? t`Results for “${q}”` : (plugin?.plugin.title ?? pageLabel)}
          </h2>
          {closeButton}
        </div>
        {/* Keyed: every screen starts at its top. */}
        <div
          key={q ? 'search' : `${page}/${plugin ? pluginKey(plugin) : ''}`}
          className="@container min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
        >
          <div
            ref={surfaceRef('page')}
            data-settings-page
            className="flex flex-col gap-5 px-3.5 pb-6 pt-3 @md:px-5 @md:pt-1"
          >
            {q ? (
              <SearchResults query={q} pages={pages} onOpenPlugin={openPlugin} />
            ) : plugin ? (
              <PluginPage
                key={pluginKey(plugin)}
                entry={plugin}
                sessions={sessions}
                workspaces={workspaces}
              />
            ) : page === 'plugins' ? (
              <>
                <PanelSearch
                  value={pluginQuery}
                  onChange={setPluginQuery}
                  placeholder={t`Filter plugins…`}
                  label={t`Filter plugins`}
                />
                <PluginList
                  title={t`Session plugins`}
                  entries={filteredPlugins.filter((e) => e.kind === 'session')}
                  query={pq || undefined}
                  onOpen={openPlugin}
                />
                <PluginList
                  title={t`File previews`}
                  entries={filteredPlugins.filter((e) => e.kind === 'preview')}
                  query={pq || undefined}
                  onOpen={openPlugin}
                />
                {pq && filteredPlugins.length === 0 && (
                  <CardNote>{t`No plugin matches “${pq}”.`}</CardNote>
                )}
              </>
            ) : (
              pages[page].map((group) => (
                <Section key={group.title} title={group.title}>
                  <Card>
                    {group.settings.map((setting) => (
                      <SettingRow key={setting.id} setting={setting} />
                    ))}
                  </Card>
                </Section>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Every matching setting as its live row, under the page it lives on, then the plugins. */
function SearchResults({
  query,
  pages,
  onOpenPlugin,
}: {
  query: string;
  pages: ReturnType<typeof useSettingsPages>;
  onOpenPlugin: (entry: PluginEntry) => void;
}) {
  const { t } = useLingui();
  const groups = PAGES.flatMap(({ id, label }) => {
    if (id === 'plugins') return [];
    const title = t(label);
    const settings = pages[id].flatMap((group) =>
      group.settings.filter((s) =>
        matchesQuery(query, title, group.title, s.title, typeof s.detail === 'string' && s.detail, s.keywords),
      ),
    );
    return settings.length > 0 ? [{ id, title, settings }] : [];
  });
  const plugins = matchingPlugins(query);
  const count = groups.reduce((n, group) => n + group.settings.length, plugins.length);
  return (
    <>
      <p role="status" className="sr-only">
        <Plural value={count} one="# result" other="# results" />
      </p>
      {groups.map((group) => (
        <Section key={group.id} title={group.title}>
          <Card>
            {group.settings.map((setting) => (
              <SettingRow key={setting.id} setting={setting} query={query} />
            ))}
          </Card>
        </Section>
      ))}
      <PluginList title={t`Plugins`} entries={plugins} query={query} onOpen={onOpenPlugin} />
      {count === 0 && (
        <Card>
          <CardNote>{t`Nothing matches “${query}”. Try another word, or browse the pages.`}</CardNote>
        </Card>
      )}
    </>
  );
}
