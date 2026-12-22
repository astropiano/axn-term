import { holdsTerminal, motionReady, play, type Pose } from './engine';
import { DUR_1 } from './tokens';

/** Marks a ghost; also how the list code tells one from a real row. */
export const GHOST_ATTR = 'data-motion-ghost';

/** Larger surfaces go at once: copying them would cost more than it shows. */
const MAX_NODES = 3000;

/**
 * Exits are played by a ghost. React removes the real element the moment it
 * is closed, so focus, listeners, tests and assistive technology see it gone
 * immediately; what fades out is an inert copy that cannot be clicked,
 * focused or read, and that removes itself.
 */
export function makeGhost(el: HTMLElement): HTMLElement | null {
  if (!motionReady() || holdsTerminal(el) || el.getElementsByTagName('*').length > MAX_NODES) return null;
  const ghost = el.cloneNode(true) as HTMLElement;
  const originals = [el, ...el.querySelectorAll<HTMLElement>('*')];
  const copies = [ghost, ...ghost.querySelectorAll<HTMLElement>('*')];
  originals.forEach((node, i) => {
    const copy = copies[i];
    if (!copy) return;
    copyLiveState(node, copy);
    for (const { name } of [...copy.attributes]) {
      if (name.startsWith('data-') || name.startsWith('aria-') || STRIP.has(name)) copy.removeAttribute(name);
    }
  });
  // These would load, play or run again.
  ghost.querySelectorAll('iframe,video,audio,object,embed,script').forEach((n) => n.replaceWith(blankLike(n)));
  ghost.setAttribute(GHOST_ATTR, '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.setAttribute('inert', '');
  ghost.style.pointerEvents = 'none';
  return ghost;
}

const STRIP = new Set(['id', 'name', 'for', 'role', 'autofocus', 'tabindex', 'draggable']);

function copyLiveState(from: HTMLElement, to: HTMLElement) {
  if (from instanceof HTMLInputElement && to instanceof HTMLInputElement) {
    if (from.type !== 'file') to.value = from.value;
    to.checked = from.checked;
  } else if (from instanceof HTMLTextAreaElement && to instanceof HTMLTextAreaElement) {
    to.value = from.value;
  } else if (from instanceof HTMLCanvasElement && to instanceof HTMLCanvasElement) {
    try {
      to.getContext('2d')?.drawImage(from, 0, 0);
    } catch {
      // a tainted or lost canvas: the copy stays blank
    }
  }
}

function blankLike(node: Element): HTMLElement {
  const blank = document.createElement('div');
  blank.className = node.className;
  return blank;
}

/** Scroll offsets, read while the original is still in the document. */
export function readScroll(el: HTMLElement): (ghost: HTMLElement) => void {
  const scrolled: [number, number, number][] = [];
  [el, ...el.querySelectorAll('*')].forEach((n, i) => {
    if (n.scrollTop || n.scrollLeft) scrolled.push([i, n.scrollTop, n.scrollLeft]);
  });
  return (ghost) => {
    if (scrolled.length === 0) return;
    const nodes = [ghost, ...ghost.querySelectorAll('*')];
    for (const [i, top, left] of scrolled) {
      if (nodes[i]) Object.assign(nodes[i], { scrollTop: top, scrollLeft: left });
    }
  };
}

/** Lay an in-flow element's ghost exactly over the place it had. */
export function pinGhost(ghost: HTMLElement, rect: DOMRect, size: { width: number; height: number }): void {
  Object.assign(ghost.style, {
    position: 'absolute',
    margin: '0',
    left: '0px',
    top: '0px',
    width: `${size.width}px`,
    height: `${size.height}px`,
  });
  // Measured instead of derived, so zoomed and scrolled containers work too.
  const now = ghost.getBoundingClientRect();
  const zoom = size.width > 0 && now.width > 0 ? now.width / size.width : 1;
  ghost.style.left = `${(rect.left - now.left) / zoom}px`;
  ghost.style.top = `${(rect.top - now.top) / zoom}px`;
}

/** Play a ghost out and drop it. */
export function fadeGhost(ghost: HTMLElement, to: Pose, duration = DUR_1): void {
  play(ghost, { to, duration, onEnd: () => ghost.remove() });
}
