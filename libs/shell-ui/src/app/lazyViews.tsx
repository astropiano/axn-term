import { lazy, Suspense, type ComponentProps } from 'react';
import type { EditorView as EditorViewImpl } from './EditorView';
import type { GitInspectView as GitInspectViewImpl } from './GitInspectView';
import type { IdeView as IdeViewImpl } from './IdeView';
import type { SettingsModal as SettingsModalImpl } from './SettingsModal';
import { lazyView } from './lazyView';

// Monaco is ~3.8 MB of JS — keep it out of the startup bundle. Both views
// pull it in through ./monacoSetup, so they load on first use (or on idle,
// via preloadMonacoViews) instead of before the first terminal renders.
const loadEditor = () => import('./EditorView');
const loadGitInspect = () => import('./GitInspectView');
const loadIde = () => import('./IdeView');

const LazyEditorView = lazy(() => loadEditor().then((m) => ({ default: m.EditorView })));
const LazyGitInspectView = lazy(() =>
  loadGitInspect().then((m) => ({ default: m.GitInspectView })),
);
const LazyIdeView = lazy(() => loadIde().then((m) => ({ default: m.IdeView })));

export function EditorView(props: ComponentProps<typeof EditorViewImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyEditorView {...props} />
    </Suspense>
  );
}

export function GitInspectView(props: ComponentProps<typeof GitInspectViewImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyGitInspectView {...props} />
    </Suspense>
  );
}

export function IdeView(props: ComponentProps<typeof IdeViewImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyIdeView {...props} />
    </Suspense>
  );
}

/** Warm the Monaco chunks once the app is idle, so the first editor opens fast. */
export function preloadMonacoViews(): void {
  void loadEditor().catch(() => {});
  void loadGitInspect().catch(() => {});
  void loadIde().catch(() => {});
}

const loadSettings = () => import('./SettingsModal');
const LazySettingsModal = lazy(() => loadSettings().then((m) => ({ default: m.SettingsModal })));

/**
 * Settings opens rarely; its body (theme and font pickers, plugin settings
 * forms) loads on first open. Closed, it renders nothing and loads nothing.
 */
export function SettingsModal(props: ComponentProps<typeof SettingsModalImpl>) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazySettingsModal {...props} />
    </Suspense>
  );
}

// Tab bodies only some sessions ever open: the in-app browser, file preview
// (markdown/html/image renderers).
export const BrowserView = lazyView(() => import('./BrowserView').then((m) => m.BrowserView), null);
export const PreviewView = lazyView(() => import('./PreviewView').then((m) => m.PreviewView), null);
