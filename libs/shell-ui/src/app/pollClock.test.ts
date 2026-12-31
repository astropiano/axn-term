import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { everySecond } from './pollClock';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('runs every poll in one task, on one timer', () => {
  const order: string[] = [];
  const stops = ['a', 'b', 'c'].map((n) => everySecond(() => void order.push(n)));
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersToNextTimer();
  expect(order).toEqual(['a', 'b', 'c']);
  stops.forEach((stop) => stop());
  expect(vi.getTimerCount()).toBe(0);
});

it('goes on after a broken poll and leaves out a stopped one', () => {
  const kept = vi.fn();
  const stopped = vi.fn();
  const stopBroken = everySecond(() => {
    stopLater();
    throw new Error('broken');
  });
  const stopLater = everySecond(stopped);
  const stopKept = everySecond(kept);
  vi.advanceTimersByTime(2000);
  expect(kept).toHaveBeenCalledTimes(2);
  expect(stopped).not.toHaveBeenCalled();
  stopBroken();
  stopKept();
  expect(vi.getTimerCount()).toBe(0);
  const again = vi.fn();
  const stop = everySecond(again);
  vi.advanceTimersByTime(1000);
  expect(again).toHaveBeenCalledTimes(1);
  stop();
});
