import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCoalescedSnapshots } from '@/hooks/useCoalescedSnapshots';

const MS = 100;
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => vi.useRealTimers());

function setup(initial: number[]) {
  return renderHook(({ entries }) => useCoalescedSnapshots(entries, MS), { initialProps: { entries: initial } });
}

describe('useCoalescedSnapshots', () => {
  it('publishes a burst as one trailing snapshot holding the newest rows', () => {
    const { result, rerender } = setup([]);
    rerender({ entries: upTo(1) }); // leading edge
    expect(result.current).toEqual(upTo(1));
    for (let n = 2; n <= 50; n++) {
      act(() => vi.advanceTimersByTime(1));
      rerender({ entries: upTo(n) });
    }
    expect(result.current).toEqual(upTo(1));
    act(() => vi.advanceTimersByTime(MS));
    expect(result.current).toEqual(upTo(50));
  });

  it('publishes a clear at once, ahead of a pending burst', () => {
    const { result, rerender } = setup([]);
    rerender({ entries: upTo(1) });
    rerender({ entries: upTo(30) });
    expect(result.current).toEqual(upTo(1));
    rerender({ entries: [] });
    expect(result.current).toEqual([]);
    // The cancelled trailing publish must not resurrect the cleared rows.
    act(() => vi.advanceTimersByTime(MS * 2));
    expect(result.current).toEqual([]);
  });

  it('publishes the first rows after a clear at once', () => {
    const { result, rerender } = setup([]);
    rerender({ entries: upTo(5) });
    rerender({ entries: [] });
    rerender({ entries: upTo(1) });
    expect(result.current).toEqual(upTo(1));
  });
});
