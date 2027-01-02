// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import {
  claimSessionBuffer,
  dropSessionBuffer,
  hasSessionBuffer,
  releaseSessionBuffer,
  serializeTerminal,
  trackSessionBuffer,
  unregisterTerminal,
} from './terminalRegistry';

it('hands a session buffer to exactly one claimant until released', async () => {
  const buf = trackSessionBuffer('s-1');
  await new Promise<void>((resolve) => buf.write('scrollback\r\n', resolve));
  expect(hasSessionBuffer('s-1')).toBe(true);

  expect(claimSessionBuffer('s-1')).toBe(buf);
  // A second view for the same session cannot take it — it replays instead.
  expect(claimSessionBuffer('s-1')).toBeUndefined();
  expect(hasSessionBuffer('s-1')).toBe(true);

  releaseSessionBuffer('s-1');
  expect(claimSessionBuffer('s-1')).toBe(buf);

  unregisterTerminal('s-1', buf);
  dropSessionBuffer('s-1');
  expect(hasSessionBuffer('s-1')).toBe(false);
  expect(await serializeTerminal('s-1')).toBeUndefined();
});

it('a dropped buffer frees the claim for the next buffer under the id', () => {
  trackSessionBuffer('s-2');
  expect(claimSessionBuffer('s-2')).toBeDefined();
  // Session gone while claimed: the claim dies with the buffer object.
  dropSessionBuffer('s-2');
  const next = trackSessionBuffer('s-2');
  expect(claimSessionBuffer('s-2')).toBe(next);
  dropSessionBuffer('s-2');
});
