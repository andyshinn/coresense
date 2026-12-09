import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import {
  DUP_COUNTER_FIELDS,
  decodeErrEvents,
  ERR_EVENT_FLAGS,
  ERR_EVENTS_FIELD,
  formatDupCounter,
} from '../../../../src/shared/repeater-admin/status';

describe('ERR_EVENT_FLAGS', () => {
  it('mirrors the library’s ERR_EVENT bits exactly', () => {
    const mirrored = Object.fromEntries(ERR_EVENT_FLAGS.map((f) => [f.key, f.bit]));
    expect(mirrored).toEqual({ ...Protocol.ERR_EVENT });
  });

  it('uses the library’s status field names', () => {
    const raw = Buffer.alloc(64);
    const names = Protocol.decodeStatusFields(raw).map((f) => f.name);
    expect(names).toContain(ERR_EVENTS_FIELD);
    for (const n of DUP_COUNTER_FIELDS) expect(names).toContain(n);
  });
});

describe('decodeErrEvents', () => {
  it('reads nothing from zero', () => {
    expect(decodeErrEvents(0)).toEqual({ flags: [], unknownBits: 0 });
  });

  it('reads each latched flag', () => {
    const { flags, unknownBits } = decodeErrEvents(0x001 | 0x004 | 0x100);
    expect(flags.map((f) => f.key)).toEqual(['FULL', 'STARTRX_TIMEOUT', 'DIAG1']);
    expect(unknownBits).toBe(0);
  });

  it('keeps bits a newer firmware might set', () => {
    const { flags, unknownBits } = decodeErrEvents(0x002 | 0x040);
    expect(flags.map((f) => f.key)).toEqual(['CAD_TIMEOUT']);
    expect(unknownBits).toBe(0x040);
  });
});

describe('formatDupCounter', () => {
  it('shows an ordinary count as-is, with the pre-1.19 wrap hint', () => {
    const f = formatDupCounter(4464);
    expect(f).toMatchObject({ text: '4464', saturated: false });
    expect(f.hint).toContain('wraps');
  });

  it('shows a full counter as 65535+', () => {
    expect(formatDupCounter(65535)).toMatchObject({ text: '65535+', saturated: true });
  });
});
