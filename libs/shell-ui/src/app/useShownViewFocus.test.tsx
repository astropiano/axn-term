// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useShownViewFocus } from './useShownViewFocus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let coarse = false;
let ready = true;
let retake: () => void;
const $ = (id: string) => document.getElementById(id)!;

function App({ view }: { view: string | null }) {
  retake = useShownViewFocus(view, () => {
    if (ready) $(view!).focus();
    return ready;
  });
  return null;
}
const show = (view: string | null) => act(async () => root.render(<App view={view} />));
const hide = (id: string) => vi.spyOn($(id), 'getClientRects').mockReturnValue([] as unknown as DOMRectList);
const press = (id: string) => {
  $(id).dispatchEvent(new Event('pointerdown', { bubbles: true }));
  $(id).focus();
};
const focused = () => document.activeElement?.id;

beforeEach(async () => {
  vi.useFakeTimers();
  coarse = false;
  ready = true;
  vi.spyOn(window, 'matchMedia').mockImplementation(() => ({ matches: coarse }) as MediaQueryList);
  document.body.innerHTML =
    '<div id="root"></div><button id="button"></button><input id="search"><textarea id="a"></textarea><textarea id="b"></textarea>' +
    '<div role="dialog"><button id="ok"></button></div>';
  root = createRoot($('root'));
  await show(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('gives the first view the focus', async () => {
  await show('a');
  expect(focused()).toBe('a');
});

it('takes it from a clicked button, also when the view was shown already', async () => {
  press('button');
  await show('a');
  expect(focused()).toBe('a');
  press('button');
  retake();
  expect(focused()).toBe('a');
});

it('never leaves it on the clicked button while the view is not ready', async () => {
  ready = false;
  press('button');
  await show('a');
  expect(document.activeElement).toBe(document.body);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));
  ready = true;
  vi.advanceTimersByTime(60);
  expect(focused()).toBe('a');
});

it('moves on from a terminal that got hidden while typing', async () => {
  await show('a');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  hide('a');
  await show('b');
  expect(focused()).toBe('b');
});

it('leaves a field in use and keyboard navigation alone', async () => {
  press('search');
  await show('a');
  expect(focused()).toBe('search');
  press('button');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
  await show('b');
  expect(focused()).toBe('button');
});

it('stops waiting for a view when a field is used meanwhile', async () => {
  ready = false;
  await show('a');
  press('search');
  ready = true;
  vi.advanceTimersByTime(3000);
  expect(focused()).toBe('search');
});

it('waits for the dialog that brought the view up', async () => {
  press('ok');
  await show('a');
  expect(focused()).toBe('ok');
  $('ok').parentElement!.remove();
  vi.advanceTimersByTime(60);
  expect(focused()).toBe('a');
});

it('on touch a tap opens no keyboard, but an open one moves on', async () => {
  coarse = true;
  await show('a');
  press('button');
  await show('b');
  retake();
  expect(focused()).toBe('button');
  $('a').focus();
  hide('a');
  await show('b');
  await show(null);
  $('a').focus();
  await show('b');
  expect(focused()).toBe('b');
});
