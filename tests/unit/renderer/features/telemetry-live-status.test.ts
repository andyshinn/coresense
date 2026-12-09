import { describe, expect, it } from 'vitest';
import { routeLabel } from '../../../../src/renderer/features/telemetry/format';
import { liveStatusLine, watchesFromRows, watchRows } from '../../../../src/renderer/features/telemetry/liveStatus';
import type { TelemetrySubscriptionStatus } from '../../../../src/shared/telemetry/subscriptions';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

const status = (over: Partial<TelemetrySubscriptionStatus>): TelemetrySubscriptionStatus => ({
  nodeKey: 'ab'.repeat(32),
  wanted: true,
  minDeltas: [{ channel: 1, type: 116, delta: 0.05 }],
  phase: 'active',
  lease: null,
  lastPushAt: null,
  nextAttemptAt: null,
  lastEnd: null,
  lastError: null,
  ...over,
});

describe('liveStatusLine', () => {
  it('reads off for an untracked node', () => {
    expect(liveStatusLine(null, '24h', NOW)).toEqual({ tone: 'off', text: 'Off' });
  });

  it('says how long a lease lasts and when the last push came', () => {
    const line = liveStatusLine(
      status({
        lease: { grantedSecs: 3600, scopeName: 'austin', subscribedAt: NOW, expiresAt: NOW + 3_600_000, minDeltas: [] },
        lastPushAt: NOW - 120_000,
      }),
      '24h',
      NOW,
    );
    expect(line.tone).toBe('ok');
    expect(line.text).toMatch(/^Live until .+ · region austin · last push 2 \S+ ago$/);
  });

  it('explains a missing first push', () => {
    const line = liveStatusLine(
      status({ lease: { grantedSecs: 60, scopeName: '', subscribedAt: NOW, expiresAt: NOW + 60_000, minDeltas: [] } }),
      '24h',
      NOW,
    );
    expect(line.text).toContain('no push yet');
  });

  it('gives the reason for a stop', () => {
    const line = liveStatusLine(
      status({ phase: 'stopped', lastError: { code: 'refused', message: 'The node refused', at: NOW } }),
      '24h',
      NOW,
    );
    expect(line).toEqual({ tone: 'bad', text: 'Stopped: The node refused' });
  });

  it('asks for a login after a reconnect', () => {
    const line = liveStatusLine(status({ phase: 'waitingLogin', lastEnd: { reason: 'disconnected', at: NOW } }), '24h', NOW);
    expect(line.text).toMatch(/^Waiting for login.* · last lease radio disconnected/);
  });

  it('warns while a lease the user stopped is still running out', () => {
    const line = liveStatusLine(
      status({
        wanted: false,
        lease: { grantedSecs: 3600, scopeName: 'a', subscribedAt: NOW, expiresAt: NOW + 3_600_000, minDeltas: [] },
        lastError: { code: 'unsubscribeFailed', message: 'no confirmation', at: NOW },
      }),
      '24h',
      NOW,
    );
    expect(line.tone).toBe('warn');
    expect(line.text).toMatch(/^Stop failed: no confirmation · the node may push until/);
  });
});

describe('watch rows', () => {
  it('stands in a battery row before any reply, ticked by default', () => {
    const rows = watchRows(null, false, null);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ checked: true, delta: '0.05', unit: 'V', latest: null });
    expect(watchesFromRows(rows)).toEqual([{ channel: 1, type: 116, delta: 0.05 }]);
  });

  it('ticks the thresholds already chosen, and skips unwatchable rows', () => {
    const readings = [
      { ch: 1, typeId: 116, offset: 0, len: 4, value: 4.1 },
      { ch: 2, typeId: 104, offset: 4, len: 3, value: 50 },
      { ch: 2, typeId: 103, offset: 7, len: 4, value: 20 },
    ];
    const rows = watchRows(readings, false, [{ channel: 1, type: 116, delta: 0.1 }]);
    expect(rows.map((r) => [r.checked, r.delta, r.candidate.unavailable])).toEqual([
      [true, '0.1', null],
      [false, '0', 'unwatchable'],
      [false, '0', 'afterHumidity'],
    ]);
  });

  it('keeps a chosen watch the newest reply lacks, so saving an edit doesn’t drop it', () => {
    // A guest poll: base telemetry only, no temperature.
    const readings = [{ ch: 1, typeId: 116, offset: 0, len: 4, value: 4.1 }];
    const chosen = [
      { channel: 1, type: 116, delta: 0.05 },
      { channel: 2, type: 103, delta: 1 },
    ];
    const rows = watchRows(readings, false, chosen);
    expect(rows.map((r) => [r.candidate.channel, r.candidate.type, r.checked, r.delta, r.latest])).toEqual([
      [1, 116, true, '0.05', '4.10 V'],
      [2, 103, true, '1', 'not in the latest reply'],
    ]);
    expect(watchesFromRows(rows)).toEqual(chosen);
  });

  it('an empty threshold is not a number', () => {
    const rows = watchRows(null, false, null).map((r) => ({ ...r, delta: ' ' }));
    expect(Number.isNaN(watchesFromRows(rows)[0].delta)).toBe(true);
  });
});

describe('routeLabel', () => {
  it('labels a pushed sample', () => {
    expect(routeLabel({ hops: null, route: null, trigger: 'push' })).toBe('pushed');
    expect(routeLabel({ hops: 2, route: 'direct' })).toBe('2 hops');
  });
});
