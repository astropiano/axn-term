// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { refitOnFontLoad } from './terminalRenderer';

let loaded: boolean;
let finish: () => void;

beforeEach(() => {
  loaded = false;
  const load = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  Object.defineProperty(document, 'fonts', { configurable: true, value: { check: () => loaded, load } });
});
afterEach(() => {
  Reflect.deleteProperty(document, 'fonts');
});

/** Measures like xterm: when an option gets another value. */
function terminal() {
  let family = 'Shell Font';
  const term = {
    measuredWith: [] as string[],
    options: {
      fontSize: 14,
      get fontFamily() {
        return family;
      },
      set fontFamily(value: string) {
        if (value === family) return;
        family = value;
        if (loaded) term.measuredWith.push(value);
      },
    },
  };
  return term;
}

it('measures with the shell font once it is loaded, then fits', async () => {
  const term = terminal();
  const refit = vi.fn(() => expect(term.measuredWith.at(-1)).toBe('Shell Font'));
  refitOnFontLoad(term, refit);
  expect(refit).not.toHaveBeenCalled();
  loaded = true;
  finish();
  await vi.waitFor(() => expect(refit).toHaveBeenCalledOnce());
});

it('does nothing for a loaded font, or after the view is gone', async () => {
  const refit = vi.fn();
  const term = terminal();
  refitOnFontLoad(term, refit)();
  loaded = true;
  finish();
  await Promise.resolve();
  refitOnFontLoad(term, refit);
  await Promise.resolve();
  expect(refit).not.toHaveBeenCalled();
  expect(term.measuredWith).toEqual([]);
});
