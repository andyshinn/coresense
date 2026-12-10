import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeWithin } from '../../../../src/main/bootstrap/closeWithin';

afterEach(() => {
  vi.useRealTimers();
});

describe('closeWithin', () => {
  it('runs every step and resolves once all of them finished', async () => {
    const closed: string[] = [];
    const onFail = vi.fn();
    await closeWithin(
      [
        { label: 'a', close: async () => void closed.push('a'), timeoutMs: 1000 },
        { label: 'b', close: async () => void closed.push('b'), timeoutMs: 1000 },
      ],
      onFail,
    );
    expect(closed).toEqual(['a', 'b']);
    expect(onFail).not.toHaveBeenCalled();
  });

  it('stops waiting on a step that never settles once its timeout passes, and reports it', async () => {
    vi.useFakeTimers();
    const failures: string[] = [];
    let done = false;
    const closing = closeWithin(
      [
        { label: 'bridge close', close: () => new Promise<void>(() => {}), timeoutMs: 3000 },
        { label: 'server close', close: async () => {}, timeoutMs: 3000 },
      ],
      (label, err) => failures.push(`${label}: ${(err as Error).message}`),
    ).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(failures).toEqual(['bridge close: bridge close timed out after 3000ms']);
  });

  it('reports a step that rejects or throws, and still waits for the others', async () => {
    const failures: string[] = [];
    const closed: string[] = [];
    await closeWithin(
      [
        {
          label: 'mdns close',
          close: async () => {
            throw new Error('boom');
          },
          timeoutMs: 1000,
        },
        {
          label: 'server close',
          close: () => {
            throw new Error('sync boom');
          },
          timeoutMs: 1000,
        },
        { label: 'transport shutdown', close: async () => void closed.push('transport'), timeoutMs: 1000 },
      ],
      (label, err) => failures.push(`${label}: ${(err as Error).message}`),
    );
    expect(failures).toEqual(['mdns close: boom', 'server close: sync boom']);
    expect(closed).toEqual(['transport']);
  });
});
