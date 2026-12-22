import { ChevronRight } from 'lucide-react';

/** The disclosure arrow of a section: right when closed, turned down when open. */
export function FoldChevron({ open, className = 'h-3 w-3' }: { open: boolean; className?: string }) {
  return (
    <ChevronRight
      aria-hidden
      className={`${className} shrink-0 transition-transform duration-[var(--dur-2)] ease-[var(--ease-out)] motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
    />
  );
}
