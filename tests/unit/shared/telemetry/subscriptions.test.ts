import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import type { Reading } from '../../../../src/shared/telemetry/lpp';
import {
  LPP_TYPES_UNWATCHABLE,
  SUBSCRIBE_MAX_SECS,
  truncatedDelta,
  WATCH_MAX_BYTES,
  WATCH_MIN_BYTES,
  WATCH_TYPES,
  watchCandidates,
  watchSetBytes,
  watchSetProblem,
} from '../../../../src/shared/telemetry/subscriptions';

const r = (
  ch: number,
  typeId: number,
  offset: number,
  value: number | { lat: number; lon: number; alt: number } = 1,
): Reading => ({
  ch,
  typeId,
  offset,
  len: 4,
  value,
});

describe('firmware facts copied from meshcore-ts', () => {
  it('sizes, multipliers and unwatchable types match the library', () => {
    for (const [type, t] of Object.entries(WATCH_TYPES)) {
      expect([Number(type), t.size, t.mult]).toEqual([
        Number(type),
        Protocol.lppDataSize(Number(type)),
        Protocol.lppMultiplier(Number(type)),
      ]);
    }
    expect([...LPP_TYPES_UNWATCHABLE].sort()).toEqual([...Protocol.LPP_TYPES_UNWATCHABLE].sort());
    expect([WATCH_MIN_BYTES, WATCH_MAX_BYTES, SUBSCRIBE_MAX_SECS]).toEqual([
      Protocol.TELEM_MIN_DELTAS_MIN_BYTES,
      Protocol.TELEM_MIN_DELTAS_MAX_BYTES,
      Protocol.TELEM_SUBSCRIBE_MAX_SECS,
    ]);
  });

  it('counts bytes as the library encodes them', () => {
    const set = [
      { channel: 1, type: 116, delta: 0.05 },
      { channel: 2, type: 103, delta: 0.5 },
      { channel: 2, type: 142, delta: 0 },
    ];
    expect(watchSetBytes(set)).toBe(Protocol.encodeTelemetryMinDeltas(set).length);
  });

  it('every default threshold encodes, and truncates the way the library does', () => {
    for (const [type, t] of Object.entries(WATCH_TYPES)) {
      if (Number(type) === 136) continue; // GPS encodes a distance, not the reading's own form
      const sent = Protocol.decodeTelemetryMinDeltas(
        Protocol.encodeTelemetryMinDeltas([{ channel: 2, type: Number(type), delta: t.delta + 0.6 / t.mult }]),
      );
      expect(sent[0].delta).toBeCloseTo(truncatedDelta(Number(type), t.delta + 0.6 / t.mult), 9);
    }
    // A 0.6 switch delta goes out as 0, so 0 → 1 still pushes.
    expect(truncatedDelta(142, 0.6)).toBe(0);
    // Float noise near a whole step counts as that step.
    expect(truncatedDelta(116, 0.29)).toBe(0.29);
  });
});

describe('watchCandidates', () => {
  it('marks every reading after a humidity reading, the unwatchable types and second readings of a type', () => {
    const readings = [
      r(1, 116, 0),
      r(1, 103, 4), // first temperature on ch 1: watchable
      r(2, 103, 8),
      r(2, 104, 12), // humidity: unwatchable, and hides what follows
      r(2, 115, 15),
      r(3, 116, 19),
      r(1, 103, 23), // MCU temp, second on ch 1 — after humidity too
    ];
    expect(watchCandidates(readings, false).map((c) => c.unavailable)).toEqual([
      null,
      null,
      null,
      'unwatchable',
      'afterHumidity',
      'afterHumidity',
      'afterHumidity',
    ]);
  });

  it('a second reading of a type on a channel is a duplicate', () => {
    expect(watchCandidates([r(1, 116, 0), r(1, 103, 4), r(1, 103, 8)], false).map((c) => c.unavailable)).toEqual([
      null,
      null,
      'duplicate',
    ]);
  });

  it('offers GPS only on a sensor', () => {
    const gps = [r(1, 136, 0, { lat: 1, lon: 2, alt: 3 })];
    expect(watchCandidates(gps, false)[0].unavailable).toBe('unsupported');
    expect(watchCandidates(gps, true)[0]).toMatchObject({ unavailable: null, defaultDelta: 50, value: null });
  });

  it('carries the default threshold', () => {
    expect(watchCandidates([r(1, 116, 0, 4.1)], false)[0]).toMatchObject({ value: 4.1, defaultDelta: 0.05 });
  });
});

describe('watchSetProblem', () => {
  it('accepts a set the node takes', () => {
    expect(watchSetProblem([{ channel: 1, type: 116, delta: 0.05 }])).toBeNull();
  });

  it.each([
    [[], 'Pick at least one'],
    [[{ channel: 2, type: 104, delta: 1 }], 'can’t be watched'],
    [[{ channel: 2, type: 133, delta: 1 }], 'isn’t offered'],
    [[{ channel: 1, type: 116, delta: -1 }], '0 or more'],
    [[{ channel: 1, type: 116, delta: Number.NaN }], '0 or more'],
    [
      [
        { channel: 1, type: 116, delta: 1 },
        { channel: 1, type: 116, delta: 2 },
      ],
      'once',
    ],
    [[2, 3, 4, 5].map((channel) => ({ channel, type: 103, delta: 0.5 })), 'Too many'],
  ])('refuses %j', (set, message) => {
    expect(watchSetProblem(set)).toContain(message);
  });
});
