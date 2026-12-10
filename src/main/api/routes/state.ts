import type { Hono } from 'hono';
import type { PacketLogSettingsResponse } from '../../../shared/api/contract';
import { draftBodySchema, packetLogPatchSchema, uiStateBodySchema } from '../../../shared/api/schemas';
import { normalizePacketLog } from '../../../shared/packetLog';
import type { StateSnapshot, UiState } from '../../../shared/types';
import { macrosStore } from '../../macros/store';
import { nodeCacheSnapshot } from '../../node/nodeCache';
import { protocolSession } from '../../protocol';
import { commit } from '../../state/commit';
import { stateHolder } from '../../state/holder';
import { discoveredStore } from '../../storage/discoveredContacts';
import { packetStore } from '../../storage/packets';
import { telemetryInFlightSnapshot } from '../../telemetry/service';
import { telemetrySubscriptionsSnapshot } from '../../telemetry/subscriptions';
import { transportManager } from '../../transport/manager';
import { readJson } from '../body';
import { buildTileManifest } from '../tiles';
import { buildCapabilities, type RoutesDeps } from './app';

export function registerStateRoutes(api: Hono, deps: RoutesDeps): void {
  const { bridgeStatus } = deps;
  // Single hydration endpoint. Renderer calls this on cold boot or after a
  // reconnect; thereafter it follows WS push events. Per-resource endpoints
  // (PUT /api/settings/app, etc.) update state and trigger broadcasts.
  api.get('/api/state/snapshot', async (c) => {
    const t = transportManager.getState();
    const holder = stateHolder();
    const retention = normalizePacketLog(holder.getUiState().packetLog);
    const payload: StateSnapshot = {
      capabilities: buildCapabilities(deps),
      bridge: bridgeStatus(),
      transport: { state: t.state, deviceId: t.deviceId },
      owner: holder.getOwner(),
      ownerDeviceId: holder.getOwnerDeviceId(),
      channels: holder.getChannels(),
      channelPresence: protocolSession().getDevicePresence(),
      syncProgress: protocolSession().getSyncProgress(),
      contacts: holder.getContacts(),
      discoveredContacts: discoveredStore.list(holder.getBlockRules()),
      messages: holder.getRecentMessages(),
      appSettings: holder.getAppSettings(),
      radioSettings: holder.getRadioSettings(),
      mapSettings: holder.getMapSettings(),
      mapManifest: await buildTileManifest(),
      mapTileStatus: holder.getMapTileStatus(),
      // Serve the same clamped retention the history query just used.
      uiState: { ...holder.getUiState(), packetLog: retention },
      drafts: holder.getDrafts(),
      deviceIdentity: holder.getDeviceIdentity(),
      autoAddConfig: holder.getAutoAddConfig(),
      telemetryPolicy: holder.getTelemetryPolicy(),
      gpsConfig: holder.getGpsConfig(),
      deviceInfo: holder.getDeviceInfo(),
      deviceCapabilities: holder.getDeviceCapabilities(),
      radioLimits: holder.getRadioLimits(),
      nodeCache: nodeCacheSnapshot(),
      blockRules: holder.getBlockRules(),
      macros: macrosStore.list(),
      packets: packetStore.recent(Math.min(retention.liveBufferSize, retention.storedHistorySize)),
      telemetryInFlight: telemetryInFlightSnapshot(),
      telemetrySubscriptions: telemetrySubscriptionsSnapshot(),
    };
    return c.json(payload);
  });

  api.put('/api/ui-state', async (c) => {
    const body = await readJson(c, uiStateBodySchema);
    // packetLog is main's: it sizes the packets-table prune and decides what the
    // Packet Log may record at all (hideSensitive). Clients PUT their whole
    // UiState on any change, often carrying a packetLog that is stale or that
    // the user never confirmed, so this route keeps main's and only
    // PUT /api/settings/packet-log changes it.
    const holder = stateHolder();
    const next: UiState = { ...body, packetLog: holder.getUiState().packetLog };
    commit.uiState(next);
    return c.json({ ok: true });
  });

  // The Packet Log settings, patched field by field: a client sends only what
  // its user edited, so a concurrent change to another field from another
  // window survives. Answers with the normalised result, which is what the
  // client adopts; every client also gets it in the uiState broadcast.
  api.put('/api/settings/packet-log', async (c) => {
    const patch = await readJson(c, packetLogPatchSchema);
    const holder = stateHolder();
    const current = holder.getUiState().packetLog;
    const packetLog = normalizePacketLog({ ...current, ...patch });
    commit.uiState({ ...holder.getUiState(), packetLog });
    // A smaller stored history takes effect now. At 0 nothing is inserted, so
    // without this the old rows would linger and come back if it's raised again.
    if (packetLog.storedHistorySize < current.storedHistorySize) packetStore.prune(packetLog.storedHistorySize);
    return c.json({ ok: true, packetLog } satisfies PacketLogSettingsResponse);
  });

  // Composer drafts, one key at a time. Deliberately NOT part of the UiState
  // payload and deliberately NOT broadcast: draft text is per-window
  // in-progress typing, so fanning it to every connected client would fight a
  // second window's typist — and the server binds to 0.0.0.0 when the proxy is
  // configured with bindAll. The key travels in the BODY rather than the path
  // because conversation keys can contain a literal '%' (e.g. `ch:100% Club`),
  // which is the double-decode footgun fixed in c3ab086; see the note on the
  // `:key` routes in routes/channels.ts. Empty text deletes the entry.
  api.put('/api/drafts', async (c) => {
    const body = await readJson(c, draftBodySchema);
    const next = { ...stateHolder().getDrafts() };
    if (body.text) next[body.key] = body.text;
    else delete next[body.key];
    stateHolder().setDrafts(next);
    return c.json({ ok: true });
  });

  api.post('/api/packets/clear', (c) => {
    packetStore.clear();
    return c.json({ ok: true } as const);
  });
}
