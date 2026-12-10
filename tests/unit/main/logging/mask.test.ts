import { describe, expect, it } from 'vitest';
import { getLogBuffer, log } from '../../../../src/main/log';

describe('main logger masking', () => {
  it('redacts nested password keys before the transport sees them', () => {
    log.warn('auth failed', { auth: { password: 'hunter2', user: 'bob' } });
    const entry = getLogBuffer().at(-1);
    expect(entry?.message).toContain('auth failed');
    expect(entry?.message).not.toContain('hunter2');
    expect(entry?.message).toContain('bob');
  });
});
