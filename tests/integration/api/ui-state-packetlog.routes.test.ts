import { beforeEach, describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { packetStore } from '../../../src/main/storage/packets';
import { DEFAULT_PACKET_LOG_SETTINGS, DEFAULT_UI_STATE, PACKET_LOG_BOUNDS } from '../../../src/shared/types';
import { json, testRoutes } from '../../support/api';
import { captureBus } from '../../support/bus';

const putUiState = (body: unknown) => testRoutes().request('/api/ui-state', json('PUT', body));
const putPacketLog = (body: unknown) => testRoutes().request('/api/settings/packet-log', json('PUT', body));
const held = () => stateHolder().getUiState().packetLog;

// The state holder outlives a test; start each from the shipped defaults.
beforeEach(async () => {
  expect((await putPacketLog(DEFAULT_PACKET_LOG_SETTINGS)).status).toBe(200);
});

// packetLog sizes main's packets-table prune and decides what the Packet Log
// records at all (hideSensitive), and every client adopts it from the uiState
// broadcast, so main must never store or broadcast a missing/garbage value.
describe('PUT /api/settings/packet-log', () => {
  it('applies a patch, answers with the result and broadcasts it', async () => {
    const broadcast = captureBus('uiState');

    const res = await putPacketLog({ hideSensitive: true });

    expect(res.status).toBe(200);
    const on = { ...DEFAULT_PACKET_LOG_SETTINGS, hideSensitive: true };
    expect(await res.json()).toEqual({ ok: true, packetLog: on });
    expect(held()).toEqual(on);
    expect(broadcast.last()?.packetLog).toEqual(on);
  });

  it('keeps every field the patch omits, so a retention save cannot undo hideSensitive', async () => {
    await putPacketLog({ hideSensitive: true });
    await putPacketLog({ liveBufferSize: 3000 });
    expect(held()).toEqual({ ...DEFAULT_PACKET_LOG_SETTINGS, liveBufferSize: 3000, hideSensitive: true });

    await putPacketLog({ hideSensitive: false });
    expect(held()).toEqual({ ...DEFAULT_PACKET_LOG_SETTINGS, liveBufferSize: 3000, hideSensitive: false });
  });

  it('clamps out-of-range retention and answers with the clamped value', async () => {
    const res = await putPacketLog({ liveBufferSize: 1, storedHistorySize: 1e12 });
    const clamped = {
      liveBufferSize: PACKET_LOG_BOUNDS.liveBufferSize.min,
      storedHistorySize: PACKET_LOG_BOUNDS.storedHistorySize.max,
      hideSensitive: false,
    };
    expect(held()).toEqual(clamped);
    expect(((await res.json()) as { packetLog: unknown }).packetLog).toEqual(clamped);
  });

  it('rejects a malformed patch without changing anything', async () => {
    for (const body of [{ hideSensitive: 'yes' }, { liveBufferSize: '5000' }, null]) {
      expect((await putPacketLog(body)).status).toBe(400);
    }
    expect(held()).toEqual(DEFAULT_PACKET_LOG_SETTINGS);
  });

  it('prunes stored packets as soon as stored history is lowered, including to 0', async () => {
    await putPacketLog({ storedHistorySize: 1000 });
    const pkt = { transportType: 'ble', kind: 'mesh', hex: '88', bytes: [], payloadHex: '15', payloadBytes: [] } as const;
    for (let i = 0; i < 3; i++) packetStore.record({ ...pkt, timestamp: i, bytes: [], payloadBytes: [] }, 1000);

    await putPacketLog({ storedHistorySize: 0 });
    expect(packetStore.recent(10)).toEqual([]);
  });
});

// Clients PUT their whole UiState on any `ui` change. The packetLog in it may
// be stale (another window changed it since) or one the user never confirmed,
// so main keeps its own.
describe('PUT /api/ui-state leaves packetLog alone', () => {
  it('ignores a stale packetLog, so another field’s write cannot switch hideSensitive off', async () => {
    await putPacketLog({ hideSensitive: true, liveBufferSize: 5000 });
    const broadcast = captureBus('uiState');

    const res = await putUiState({ ...DEFAULT_UI_STATE, leftOpen: false });

    expect(res.status).toBe(200);
    const kept = { ...DEFAULT_PACKET_LOG_SETTINGS, liveBufferSize: 5000, hideSensitive: true };
    expect(held()).toEqual(kept);
    expect(stateHolder().getUiState().leftOpen).toBe(false);
    expect(broadcast.last()?.packetLog).toEqual(kept);
  });

  it('ignores a null, garbage or missing packetLog', async () => {
    await putPacketLog({ storedHistorySize: 90_000 });
    const { packetLog: _omitted, ...legacy } = DEFAULT_UI_STATE;
    for (const body of [
      { ...DEFAULT_UI_STATE, packetLog: null },
      { ...DEFAULT_UI_STATE, packetLog: { liveBufferSize: 'x', storedHistorySize: -1, hideSensitive: 1 } },
      legacy,
    ]) {
      expect((await putUiState(body)).status).toBe(200);
      expect(held()).toEqual({ ...DEFAULT_PACKET_LOG_SETTINGS, storedHistorySize: 90_000 });
    }
  });
});
