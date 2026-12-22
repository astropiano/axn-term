import type { HTMLAttributes } from 'react';
import { usePageEnter } from './surfaces';

/**
 * A `div` holding whichever page is open. It plays in when `view` changes to
 * another page; `null` means the page is not showing. Leaving is instant, so
 * a terminal behind it is back at once.
 */
export function MotionPage({ view, ...div }: HTMLAttributes<HTMLDivElement> & { view: string | null }) {
  return <div {...div} ref={usePageEnter(view)} />;
}
