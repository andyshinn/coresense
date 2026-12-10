import { afterEach, describe, expect, it, vi } from 'vitest';
import { transportManager } from '../../../src/main/transport/manager';
import { makeTestSession } from '../../support/session-harness';
import { runDeferredTeardowns } from '../../support/teardown';

// The harness teardown waits for a stopped session's in-flight handshake, so its
// "handshake abandoned" log cannot outlive the test file's worker. That wait is
// bounded, and the bound must run on the real clock: the global teardown runs
// before anything restores real timers, so a test that leaves its fake clock
// paused would otherwise hang its afterEach.

afterEach(() => {
  vi.useRealTimers();
});

describe('session harness teardown', () => {
  it('gives up on a handshake parked on a paused fake clock in bounded real time', async () => {
    vi.useFakeTimers();
    const s = makeTestSession();
    transportManager.setState('connected');
    s.transport.setState('connected');
    // Let the handshake reach its first write-gap sleep on the fake clock.
    await vi.advanceTimersByTimeAsync(0);

    // The 3 s test timeout is the real-time assertion: performance.now() is
    // faked too, so measuring elapsed time here would read zero.
    await expect(runDeferredTeardowns()).resolves.toBeUndefined();
  }, 3_000);
});
