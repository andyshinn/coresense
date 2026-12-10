import { afterEach, describe, expect, it, vi } from 'vitest';
import { log, setRendererLogSink } from '../../src/renderer/lib/logger';
import type { LogEntry } from '../../src/shared/types';

describe('renderer logger masking', () => {
  afterEach(() => {
    setRendererLogSink(null);
    vi.restoreAllMocks();
  });

  it('redacts nested password keys before the sink sees them', () => {
    const entries: LogEntry[] = [];
    setRendererLogSink((e) => entries.push(e));
    log.warn('auth failed', { auth: { password: 'hunter2', user: 'bob' } });
    expect(entries).toHaveLength(1);
    expect(entries[0].message).not.toContain('hunter2');
    expect(entries[0].message).toContain('bob');
  });

  it('hands the console a masked text snapshot, not live objects', () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
    const spies = methods.map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const payload = { auth: { password: 'hunter2', user: 'bob' } };
    log.warn('auth failed', payload);
    const args = spies.flatMap((s) => s.mock.calls.flat());
    expect(args.length).toBeGreaterThan(0);
    // passObjectsNatively: false — tslog 5 would otherwise trail the live
    // object after the meta prefix (its default wherever `window` exists).
    for (const arg of args) expect(typeof arg).toBe('string');
    const text = args.join(' ');
    expect(text).toContain('bob');
    expect(text).not.toContain('hunter2');
  });
});
