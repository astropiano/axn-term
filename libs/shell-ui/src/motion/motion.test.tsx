// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StrictMode, act, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { gsap } from 'gsap';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dropdown } from '../app/Dropdown';
import { SettingsProvider } from '../SettingsProvider';
import { isMoving, loadMotion, motionReady, play, resetMotion, settle, settleAll } from './engine';
import { GHOST_ATTR } from './ghost';
import { Fold, MotionList, MotionPage, markerRef, surfaceRef, usePop, useSurface } from './index';
import { DUR_1, DUR_2, EASE_OUT, cubicBezier } from './tokens';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Nothing here waits for a motion: tests put a tween at a point of its
// course, or settle it. The clock is fake, so no timer fires by itself.

let root: Root;
let host: HTMLElement;
let reduced = false;
let hidden = false;
/** Layout does not exist here; tests that need it set a top per element id. */
let tops: Record<string, number> = {};

const render = (node: ReactNode) => act(async () => root.render(node));
const ghosts = () => [...document.querySelectorAll<HTMLElement>(`[${GHOST_ATTR}]`)];
const byId = (id: string) => document.getElementById(id)!;
const tweenOf = (el: Element) => gsap.getTweensOf(el)[0]!;
const setHidden = (value: boolean) => {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(async () => {
  vi.useFakeTimers();
  reduced = false;
  hidden = false;
  tops = {};
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('reduced-motion') ? reduced : true,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = tops[this.id] ?? tops[this.dataset.motionKey ?? ''] ?? 0;
    return new DOMRect(0, top, 100, this.id === 'list' ? 1000 : 20);
  });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await loadMotion();
});

afterEach(async () => {
  await act(async () => root.unmount());
  resetMotion();
  host.remove();
  document.body.replaceChildren();
  Reflect.deleteProperty(document, 'hidden');
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const Dialog = () => (
  <div id="dialog" role="dialog" ref={surfaceRef('dialog')}>
    <div id="panel">
      <input id="field" name="field" defaultValue="" />
      <button type="button">OK</button>
    </div>
  </div>
);

describe('tokens', () => {
  it('match the CSS tokens', () => {
    const css = readFileSync(join(import.meta.dirname, '../styles.css'), 'utf8');
    const token = (name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(css)?.[1];
    expect(token('dur-1')).toBe(`${DUR_1 * 1000}ms`);
    expect(token('dur-2')).toBe(`${DUR_2 * 1000}ms`);
    expect(token('ease-out')).toBe(`cubic-bezier(${EASE_OUT.join(', ')})`);
  });

  it('cubicBezier follows the CSS curve', () => {
    expect(cubicBezier(0, 0, 1, 1)(0.3)).toBeCloseTo(0.3, 3);
    // `ease`, half way: a published value.
    expect(cubicBezier(0.25, 0.1, 0.25, 1)(0.5)).toBeCloseTo(0.8024, 3);
    const ease = cubicBezier(...EASE_OUT);
    expect([ease(0), ease(1)]).toEqual([0, 1]);
  });
});

describe('without GSAP', () => {
  it('surfaces appear and disappear at once', async () => {
    resetMotion();
    expect(motionReady()).toBe(false);
    await render(<Dialog />);
    expect(byId('panel').getAttribute('style')).toBeNull();
    await render(null);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(ghosts()).toHaveLength(0);
  });
});

describe('play', () => {
  it('leaves no inline style behind and gives the own ones back', () => {
    const el = host.appendChild(document.createElement('div'));
    el.style.opacity = '0.6';
    play(el, { from: { opacity: 0, y: 8 }, to: { opacity: 0.6, y: 0 }, duration: 1 });
    tweenOf(el).progress(0.5);
    expect(el.style.transform).not.toBe('');
    settle(el);
    expect(el.style.cssText.replace(/\s/g, '')).toBe('opacity:0.6;');
    expect(isMoving(el)).toBe(false);
  });

  it('a new motion replaces the running one, whose end still runs', () => {
    const el = host.appendChild(document.createElement('div'));
    const first = vi.fn();
    const second = vi.fn();
    play(el, { to: { opacity: 0 }, duration: 1, onEnd: first });
    play(el, { to: { opacity: 1 }, duration: 1, onEnd: second });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(gsap.getTweensOf(el)).toHaveLength(1);
    settleAll();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('ends by a timer when animation frames stop', () => {
    const el = host.appendChild(document.createElement('div'));
    const onEnd = vi.fn();
    play(el, { to: { opacity: 0 }, duration: 0.12, onEnd });
    gsap.ticker.sleep();
    vi.advanceTimersByTime(1000);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('puts the ticker to sleep once nothing moves', () => {
    const a = host.appendChild(document.createElement('div'));
    const b = host.appendChild(document.createElement('div'));
    play(a, { to: { opacity: 0 }, duration: 1 });
    play(b, { to: { opacity: 0 }, duration: 1 });
    // Waking up calls it too: watch from here.
    const sleep = vi.spyOn(gsap.ticker, 'sleep');
    settle(a);
    expect(sleep).not.toHaveBeenCalled();
    settle(b);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('settles everything when the window is hidden, and starts nothing there', async () => {
    await render(<Dialog />);
    expect(isMoving(byId('panel'))).toBe(true);
    setHidden(true);
    expect(isMoving(byId('panel'))).toBe(false);
    await render(null);
    expect(ghosts()).toHaveLength(0);
  });
});

describe('surfaces', () => {
  it('a dialog takes focus and input while it still plays in', async () => {
    await render(<Dialog />);
    const field = byId('field') as HTMLInputElement;
    expect(isMoving(byId('panel'))).toBe(true);
    field.focus();
    expect(document.activeElement).toBe(field);
    expect(byId('dialog').style.pointerEvents).toBe('');
    expect(byId('dialog').hasAttribute('inert')).toBe(false);
  });

  it('closing removes the dialog at once and leaves an inert copy', async () => {
    await render(<Dialog />);
    (byId('field') as HTMLInputElement).value = 'typed';
    byId('field').focus();
    await render(null);
    // What tests, scripts and assistive technology look for is gone.
    expect(byId('dialog')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(document.body);
    const [ghost] = ghosts();
    expect(ghost!.hasAttribute('inert')).toBe(true);
    expect(ghost!.getAttribute('aria-hidden')).toBe('true');
    expect(ghost!.style.pointerEvents).toBe('none');
    const input = ghost!.querySelector('input')!;
    expect(input.value).toBe('typed');
    expect(ghost!.querySelector('[id],[name],[role]')).toBeNull();
    // Killed in the middle, it is gone all the same.
    tweenOf(ghost!).progress(0.4);
    settle(ghost!);
    expect(ghosts()).toHaveLength(0);
  });

  it('reopening in the middle of closing continues from the same opacity', async () => {
    await render(<Dialog />);
    settleAll();
    await render(null);
    // Half way in opacity, whatever the easing says about the time.
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (!el.hasAttribute(GHOST_ATTR)) return computed(el);
      return new Proxy(computed(el), {
        get: (style, name) => {
          if (name === 'opacity') return '0.5';
          const value = Reflect.get(style, name, style) as unknown;
          return typeof value === 'function' ? value.bind(style) : value;
        },
      });
    });
    await render(<Dialog />);
    expect(ghosts()).toHaveLength(0);
    expect(Number(byId('dialog').style.opacity)).toBeCloseTo(0.5, 2);
    settleAll();
    expect(byId('dialog').getAttribute('style') ?? '').toBe('');
  });

  it('rapid open and close leaves one dialog and no copies', async () => {
    for (let i = 0; i < 10; i++) {
      await render(<Dialog />);
      await render(null);
    }
    expect(ghosts().length).toBeLessThanOrEqual(1);
    await render(<Dialog />);
    settleAll();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(ghosts()).toHaveLength(0);
  });

  it('leaves no copy when the whole view goes', async () => {
    const View = () => (
      <section>
        <Dialog />
      </section>
    );
    await render(<View />);
    await render(null);
    expect(ghosts()).toHaveLength(0);
  });

  it('plays once under StrictMode', async () => {
    await render(
      <StrictMode>
        <Dialog />
      </StrictMode>,
    );
    expect(ghosts()).toHaveLength(0);
    expect(isMoving(byId('panel'))).toBe(true);
  });

  it('never moves or copies an element that holds a terminal', async () => {
    const Drawer = () => (
      <div id="drawer" ref={surfaceRef('sidePanel')}>
        <div className="xterm" />
      </div>
    );
    await render(<Drawer />);
    expect(isMoving(byId('drawer'))).toBe(false);
    await render(null);
    expect(ghosts()).toHaveLength(0);
  });

  it('under reduced motion only fades, in the short duration', async () => {
    reduced = true;
    await render(<Dialog />);
    const panel = byId('panel');
    expect(tweenOf(panel).duration()).toBe(DUR_1);
    tweenOf(panel).progress(0.5);
    expect(panel.style.transform).toBe('');
    expect(Number(panel.style.opacity)).toBeLessThan(1);
  });

  it('a placed surface waits for its place', async () => {
    const Card = ({ placed }: { placed: boolean }) => {
      const ref = useRef<HTMLDivElement>(null);
      useSurface(ref, 'popover', placed);
      return <div id="card" ref={ref} />;
    };
    await render(<Card placed={false} />);
    expect(isMoving(byId('card'))).toBe(false);
    await render(<Card placed />);
    expect(isMoving(byId('card'))).toBe(true);
  });

  it('a page plays for another view, not for a terminal coming back', async () => {
    await render(<MotionPage id="page" view="docker" />);
    settleAll();
    await render(<MotionPage id="page" view="docker" />);
    expect(isMoving(byId('page'))).toBe(false);
    await render(<MotionPage id="page" view={null} />);
    expect(isMoving(byId('page'))).toBe(false);
    await render(<MotionPage id="page" view="ram" />);
    expect(isMoving(byId('page'))).toBe(true);
  });

  it('a dropdown gives focus back at once and closes on Escape while opening', async () => {
    await render(
      <SettingsProvider>
        <Dropdown ariaLabel="Fruit" value="a" options={[{ value: 'a', label: 'Apple' }]} onChange={() => {}} />
      </SettingsProvider>,
    );
    const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Fruit"]')!;
    await act(async () => trigger.click());
    expect(document.activeElement?.getAttribute('role')).toBe('option');
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('usePop and markerRef', () => {
  const Badge = ({ value }: { value: string | null }) => <span id="badge" ref={usePop(value)} />;

  it('pops for a new value only', async () => {
    await render(<Badge value="a" />);
    expect(isMoving(byId('badge'))).toBe(false);
    await render(<Badge value="b" />);
    expect(isMoving(byId('badge'))).toBe(true);
    settleAll();
    await render(<Badge value={null} />);
    expect(isMoving(byId('badge'))).toBe(false);
  });

  it('slides the marker over from the item that had it', async () => {
    tops = { m1: 0, m2: 100 };
    const Items = ({ at }: { at: string }) => (
      <>
        {['m1', 'm2'].map((id) => (
          <div key={id}>{at === id && <span id={id} ref={markerRef('test')} />}</div>
        ))}
      </>
    );
    await render(<Items at="m1" />);
    settleAll();
    await render(<Items at="m2" />);
    expect(gsap.getProperty(byId('m2'), 'y')).toBe(-100);
  });
});

describe('MotionList', () => {
  const List = ({ ids, instantKey, note }: { ids: string[]; instantKey?: string; note?: string }) => (
    <MotionList id="list" arrangement={ids.join(' ')} instantKey={instantKey} data-note={note}>
      {ids.map((id) => (
        <div key={id} data-motion-key={id} />
      ))}
    </MotionList>
  );
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-motion-key="${id}"]`)!;

  it('moves what changed its place, fades in what is new', async () => {
    tops = { a: 0, b: 20 };
    await render(<List ids={['a', 'b']} />);
    // Items render before anything is measured again.
    const next = { n: 0, a: 20, b: 40 };
    const measured = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    measured.mockImplementation(function (this: HTMLElement) {
      const key = this.dataset.motionKey ?? '';
      const isNew = document.querySelector('[data-motion-key="n"]') !== null;
      return new DOMRect(0, (isNew ? next : tops)[key as 'a'] ?? 0, 100, key ? 20 : 1000);
    });
    await render(<List ids={['n', 'a', 'b']} />);
    expect(gsap.getProperty(row('a'), 'y')).toBe(-20);
    expect(gsap.getProperty(row('b'), 'y')).toBe(-20);
    expect(gsap.getProperty(row('n'), 'opacity')).toBe(0);
    settleAll();
    expect(row('a').getAttribute('style') ?? '').toBe('');
  });

  it('fades a removed item where it was', async () => {
    await render(<List ids={['a', 'b']} />);
    await render(<List ids={['b']} />);
    expect(row('a')).toBeNull();
    expect(ghosts()).toHaveLength(1);
    expect(ghosts()[0]!.style.position).toBe('absolute');
    settleAll();
    expect(byId('list').children).toHaveLength(1);
  });

  it('measures and moves nothing while the arrangement stays', async () => {
    await render(<List ids={['a', 'b']} />);
    const measured = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    measured.mockClear();
    await render(<List ids={['a', 'b']} note="status" />);
    expect(measured).not.toHaveBeenCalled();
  });

  it('is instant when the instant key changes with it', async () => {
    await render(<List ids={['a', 'b']} instantKey="" />);
    await render(<List ids={['b']} instantKey="query" />);
    expect(ghosts()).toHaveLength(0);
  });

  it('survives being unmounted in the middle', async () => {
    await render(<List ids={['a', 'b']} />);
    await render(<List ids={['b']} />);
    await render(null);
    settleAll();
    expect(host.children).toHaveLength(0);
  });
});

describe('Fold', () => {
  it('renders its content only while open, and opens at rest when mounted', async () => {
    await render(<Fold open id="fold" />);
    expect(isMoving(byId('fold'))).toBe(false);
    await render(<Fold open={false} id="fold" />);
    expect(byId('fold')).toBeNull();
    expect(ghosts()).toHaveLength(1);
    await render(<Fold open id="fold" />);
    expect(isMoving(byId('fold'))).toBe(true);
    settleAll();
    expect(byId('fold').getAttribute('style') ?? '').toBe('');
  });

  it('moves what follows two sections once when one closes and the other opens', async () => {
    const Page = ({ open }: { open: 'a' | 'b' }) => (
      <div>
        <Fold open={open === 'a'} id="a" />
        <div id="middle" />
        <Fold open={open === 'b'} id="b" />
        <div id="end" />
      </div>
    );
    // `a` is 40 high, `b` 60, the rows 20.
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => host });
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      const middle = byId('a') ? 40 : 0;
      const b = byId('b');
      const at: Record<string, number> = {
        middle,
        b: middle + 20,
        end: middle + 20 + (b && b.style.position !== 'absolute' ? 60 : 0),
      };
      return new DOMRect(0, at[this.id] ?? 0, 100, 20);
    });
    await render(<Page open="a" />);
    await render(<Page open="b" />);
    expect(gsap.getProperty(byId('middle'), 'y')).toBe(40);
    // It was at 60 and rests at 80.
    expect(gsap.getProperty(byId('end'), 'y')).toBe(-20);
  });

  it('slides what follows by exactly the room it takes, gaps included', async () => {
    const Page = ({ open }: { open: boolean }) => (
      <div>
        <div>
          <Fold open={open} id="fold" />
        </div>
        <div id="end" />
      </div>
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get: () => host });
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      const fold = byId('fold');
      const takesRoom = fold && fold.style.position !== 'absolute';
      // The row around the section has a padding of 12, the section a gap of 10.
      return new DOMRect(0, this.id === 'end' ? 12 + (takesRoom ? 110 : 0) : 0, 100, 20);
    });
    await render(<Page open={false} />);
    await render(<Page open />);
    expect(gsap.getProperty(byId('end'), 'y')).toBe(-110);
    settleAll();
    expect(byId('fold').getAttribute('style') ?? '').toBe('');
  });
});
