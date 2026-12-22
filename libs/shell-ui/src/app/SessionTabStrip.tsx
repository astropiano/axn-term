import { useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Bot, Eye, FileText, Folder, GitBranch, Puzzle, SquareTerminal, Terminal, X , PanelLeft} from 'lucide-react';
import type { EditorTab, SessionMainView } from '../types';
import { defaultTabLabel } from './subshellPromote';
import { parseDiagramPath } from './preview-plugins/diagramRef';
import { useSettings } from '../SettingsProvider';
import { tabStripTabClasses } from './tabStyles';
import { TabStrip, tabProps } from './TabStrip';

/**
 * A session's tab strip: `shell` pinned leftmost, then its sub-view tabs —
 * drag-and-drop reorderable, right-click (Shift+F10 / the Menu key on a
 * focused tab) for the tab menu, Delete to close. A sub-shell tab
 * whose agent reports hook status shows it as a dot (red pulsing: blocked),
 * and its on-screen task list as done/total (the list in the tooltip).
 */
/** A file tab's label: the basename, or "doc.md · diagram 2" for a diagram tab. */
export function tabFileLabel(path: string, diagram: (name: string, n: number) => string): string {
  const ref = parseDiagramPath(path);
  const base = (p: string) => p.split('/').pop() || p;
  return ref ? diagram(base(ref.document), ref.index + 1) : base(path);
}

export function SessionTabStrip({
  editors,
  activeTab,
  mainView,
  mainLabel,
  onSelect,
  onTabMenu,
  onReorder,
  onCloseTab,
}: {
  editors: EditorTab[];
  activeTab: string;
  /** The pinned leftmost tab's view — 'agent' shows the agent chat instead of the shell. */
  mainView?: SessionMainView;
  /** Label for the pinned agent tab (the agent command); absent falls back to 'agent'. */
  mainLabel?: string;
  onSelect: (tabId: string) => void;
  onTabMenu: (tab: EditorTab, x: number, y: number) => void;
  onReorder: (dragId: string, targetId: string) => void;
  onCloseTab: (tabId: string) => void;
}) {
  const { t } = useLingui();
  const [tabDragId, setTabDragId] = useState<string | null>(null);
  const [tabDropId, setTabDropId] = useState<string | null>(null);
  const { settings } = useSettings();
  return (
    <TabStrip
      activeTab={activeTab}
      style={{ zoom: settings.uiZoom ? settings.uiZoom / 100 : undefined }}
    >
      <button
        type="button"
        {...tabProps(activeTab === 'shell')}
        data-tab-id="shell"
        onClick={() => onSelect('shell')}
        data-tip={mainView === 'agent' ? t`Agent` : t`Shell`}
        className={`relative flex shrink-0 items-center gap-1.5 px-2.5 text-xs transition-colors duration-[var(--dur-1)] ${tabStripTabClasses(
          activeTab === 'shell',
        )}`}
      >
        {mainView === 'agent' ? (
          <Bot className="h-3.5 w-3.5" />
        ) : (
          <SquareTerminal className="h-3.5 w-3.5" />
        )}
        {mainView === 'agent' ? (mainLabel ?? t`agent`) : t`Shell`}
      </button>
      {editors.map((ed) => (
        <div
          key={ed.id}
          role="presentation"
          data-tab-id={ed.id}
          data-motion-key={ed.id}
          onContextMenu={(e) => {
            e.preventDefault();
            onTabMenu(ed, e.clientX, e.clientY);
          }}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData('application/x-axn-tab', ed.id);
            e.dataTransfer.effectAllowed = 'move';
            setTabDragId(ed.id);
          }}
          onDragEnd={() => {
            setTabDragId(null);
            setTabDropId(null);
          }}
          onDragOver={(e) => {
            if (!tabDragId || tabDragId === ed.id) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setTabDropId(ed.id);
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (tabDragId && tabDragId !== ed.id) {
              onReorder(tabDragId, ed.id);
            }
            setTabDragId(null);
            setTabDropId(null);
          }}
          className={`relative flex shrink-0 items-center pl-2.5 pr-1 text-xs transition-colors duration-[var(--dur-1)] ${tabStripTabClasses(
            activeTab === ed.id,
          )}${tabDragId === ed.id ? ' opacity-40' : ''}${
            tabDropId === ed.id && tabDragId !== ed.id
              ? " before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-[var(--accent)] before:content-['']"
              : ''
          }`}
        >
          <button
            type="button"
            {...tabProps(activeTab === ed.id)}
            onClick={() => onSelect(ed.id)}
            data-tip={
              ed.kind === 'shell' || ed.kind === 'plugin'
                ? (ed.label ?? (ed.kind === 'plugin' ? ed.view : defaultTabLabel(ed)))
                : ed.path
            }
            className="flex items-center gap-1.5"
          >
            {ed.kind === 'browser' ? (
              <Folder className="h-3.5 w-3.5" />
            ) : ed.kind === 'ide' ? (
              <PanelLeft className="h-3.5 w-3.5" />
            ) : ed.kind === 'shell' ? (
              <Terminal className="h-3.5 w-3.5" />
            ) : ed.kind === 'preview' ? (
              <Eye className="h-3.5 w-3.5" />
            ) : ed.kind === 'git' ? (
              <GitBranch className="h-3.5 w-3.5" />
            ) : ed.kind === 'acp' ? (
              <Bot className="h-3.5 w-3.5" />
            ) : ed.kind === 'plugin' ? (
              <Puzzle className="h-3.5 w-3.5" />
            ) : (
              <FileText className="h-3.5 w-3.5" />
            )}
            <span className="max-w-40 truncate">
              {ed.kind === 'shell'
                ? (ed.label ?? defaultTabLabel(ed))
                : ed.kind === 'acp'
                  ? (ed.label ?? ed.acpCommand?.[0] ?? 'agent')
                  : ed.kind === 'plugin'
                    ? (ed.label ?? ed.view ?? 'plugin')
                    : tabFileLabel(ed.path, (name, n) => t`${name} · diagram ${n}`)}
            </span>
            {ed.dirty && (
              <span role="img" aria-label={t`Unsaved changes`} className="h-1.5 w-1.5 rounded-full bg-[var(--orange)]" />
            )}
            {(ed.kind === 'shell' || ed.kind === 'acp') && (ed.tasks?.length ?? 0) > 0 && (
            <span
              data-tip={ed.tasks!.map((t) => `${t.done ? '✓' : '•'} ${t.title}`).join('\n')}
              className="text-[11px] tabular-nums text-[var(--text-secondary)]"
            >
              {ed.tasks!.filter((t) => t.done).length}/{ed.tasks!.length}
            </span>
          )}
          {(ed.kind === 'shell' || ed.kind === 'acp') && ed.hookStatus && ed.hookStatus !== 'idle' && (
              <span
                role="img"
                aria-label={
                  ed.hookStatus === 'blocked' ? t`Blocked` : ed.hookStatus === 'running' ? t`Running` : t`Completed`
                }
                data-tip={ed.hookAttention?.message ?? ed.hookStatus}
                className={`h-1.5 w-1.5 rounded-full ${
                  ed.hookStatus === 'blocked'
                    ? 'animate-pulse bg-[var(--red)]'
                    : ed.hookStatus === 'running'
                      ? 'bg-[var(--blue)]'
                      : 'bg-[var(--green)]'
                }`}
              />
            )}
          </button>
          <button
            type="button"
            onClick={() => onCloseTab(ed.id)}
            data-tip={t`Close tab`}
            aria-label={t`Close tab`}
            data-tab-close
            // One tab stop for the strip, plus the showing tab's close button; Delete closes any focused tab.
            tabIndex={activeTab === ed.id ? 0 : -1}
            className="ml-1 flex h-[18px] w-[18px] items-center justify-center rounded-[var(--radius-sm)] text-[var(--text-tertiary)] transition-colors duration-[var(--dur-1)] hover:bg-[var(--fill-2)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </TabStrip>
  );
}
