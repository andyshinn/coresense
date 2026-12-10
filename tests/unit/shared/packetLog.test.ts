import { describe, expect, it } from 'vitest';
import { normalizePacketLog } from '../../../src/shared/packetLog';
import { DEFAULT_PACKET_LOG_SETTINGS, PACKET_LOG_BOUNDS } from '../../../src/shared/types';

describe('normalizePacketLog', () => {
  it('falls back to defaults for a null or missing packetLog instead of throwing', () => {
    expect(normalizePacketLog(null)).toEqual(DEFAULT_PACKET_LOG_SETTINGS);
    expect(normalizePacketLog(undefined)).toEqual(DEFAULT_PACKET_LOG_SETTINGS);
  });

  it('passes through in-bounds values unchanged', () => {
    expect(normalizePacketLog({ liveBufferSize: 500, storedHistorySize: 1000 })).toEqual({
      liveBufferSize: 500,
      storedHistorySize: 1000,
      hideSensitive: false,
    });
  });

  it('clamps a huge hand-edited storedHistorySize down to the max bound', () => {
    expect(normalizePacketLog({ liveBufferSize: 500, storedHistorySize: 999_999_999 })).toEqual({
      liveBufferSize: 500,
      storedHistorySize: PACKET_LOG_BOUNDS.storedHistorySize.max,
      hideSensitive: false,
    });
  });

  it('clamps below-minimum values up to the min bound', () => {
    expect(normalizePacketLog({ liveBufferSize: 1, storedHistorySize: -5 })).toEqual({
      liveBufferSize: PACKET_LOG_BOUNDS.liveBufferSize.min,
      storedHistorySize: PACKET_LOG_BOUNDS.storedHistorySize.min,
      hideSensitive: false,
    });
  });

  it('falls back to defaults for non-numeric/corrupted values', () => {
    expect(normalizePacketLog({ liveBufferSize: 'nope' as unknown as number, storedHistorySize: Number.NaN })).toEqual(
      DEFAULT_PACKET_LOG_SETTINGS,
    );
  });
});

describe('normalizePacketLog hideSensitive', () => {
  it('defaults to off, so the log shows everything until the user opts out', () => {
    expect(DEFAULT_PACKET_LOG_SETTINGS.hideSensitive).toBe(false);
    expect(normalizePacketLog({ liveBufferSize: 500, storedHistorySize: 1000 }).hideSensitive).toBe(false);
  });

  it('keeps a real true', () => {
    expect(normalizePacketLog({ ...DEFAULT_PACKET_LOG_SETTINGS, hideSensitive: true }).hideSensitive).toBe(true);
  });

  it('turns a garbage value off rather than guessing', () => {
    for (const v of ['true', 1, null, {}]) {
      expect(normalizePacketLog({ hideSensitive: v as unknown as boolean }).hideSensitive).toBe(false);
    }
  });
});
