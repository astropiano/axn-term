import { lazy, Suspense, type ComponentProps, type ComponentType, type ReactNode } from 'react';

/** Placeholder a lazy view shows while its chunk loads (usually a few ms). */
export function ViewSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4" aria-busy="true">
      <div className="h-5 w-40 animate-pulse rounded-[var(--radius-sm)] bg-[var(--fill-1)]" />
      <div className="h-4 w-2/3 animate-pulse rounded-[var(--radius-sm)] bg-[var(--fill-1)]" />
      <div className="h-4 w-1/2 animate-pulse rounded-[var(--radius-sm)] bg-[var(--fill-1)]" />
    </div>
  );
}

/**
 * Wrap a view body so its module (and its dependencies) loads on first
 * render instead of with the main bundle. Plugin registration, rail items,
 * badges and pollers stay eager; only the component passed here is split.
 * Tests that need the view synchronously import the view module directly.
 */
export function lazyView<C extends ComponentType<any>>(
  load: () => Promise<C>,
  fallback: ReactNode = <ViewSkeleton />,
): ComponentType<ComponentProps<C>> & { preload: () => Promise<unknown> } {
  const Lazy = lazy(() => load().then((c) => ({ default: c })));
  const View = (props: ComponentProps<C>) => (
    <Suspense fallback={fallback}>
      <Lazy {...(props as any)} />
    </Suspense>
  );
  return Object.assign(View, { preload: () => load().catch(() => undefined) });
}
