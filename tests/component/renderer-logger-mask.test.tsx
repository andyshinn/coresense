import { afterEach, describe, expect, it } from 'vitest';
import { log, setRendererLogSink } from '../../src/renderer/lib/logger';
import type { LogEntry } from '../../src/shared/types';

describe('renderer logger masking', () => {
  afterEach(() => setRendererLogSink(null));

  it('redacts nested password keys before the sink sees them', () => {
    const entries: LogEntry[] = [];
    setRendererLogSink((e) => entries.push(e));
    log.warn('auth failed', { auth: { password: 'hunter2', user: 'bob' } });
    expect(entries).toHaveLength(1);
    expect(entries[0].message).not.toContain('hunter2');
    expect(entries[0].message).toContain('bob');
  });
});
