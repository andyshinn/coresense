import type { Context, Hono } from 'hono';
import type { AdvertLinkResponse, ApiErrorBody, DeviceClockResponse } from '../../../shared/api/contract';
import {
  autoAddConfigSchema,
  customVarBodySchema,
  deviceIdentityPatchSchema,
  gpsConfigSchema,
  pathHashModeBodySchema,
  radioPatchBodySchema,
  telemetryPolicyPatchSchema,
} from '../../../shared/api/schemas';
import { errorMessage } from '../../../shared/errors';
import { validateTxPower } from '../../../shared/radio';
import { type DeviceStats, GPS_UNAVAILABLE_REASON, LOCAL_STATS_MIN_VER_CODE } from '../../../shared/types';
import {
  applyAutoAddConfig,
  applyDeviceIdentity,
  applyGpsConfig,
  applyRadioSettings,
  applyTelemetryPolicy,
  type DeviceWriteResult,
} from '../../device/deviceSettings';
import { LocalStatsSkipped, readLocalStats } from '../../device/localStats';
import { child } from '../../log';
import { currentNodeEntry, refreshAdvertLink } from '../../node/nodeCache';
import { protocolSession } from '../../protocol';
import { stateHolder } from '../../state/holder';
import { transportManager } from '../../transport/manager';
import { InvalidBodyError, readJson } from '../body';
import { fail503 } from '../errors';
import { isUserCommandInFlight } from '../middleware/userCommandGate';

const log = child('device');

function deviceWriteResponse(c: Context, res: DeviceWriteResult) {
  return res.status === 'ok' ? c.json({ ok: true }) : c.json({ error: res.message }, 503);
}

export function registerDeviceRoutes(api: Hono): void {
  // ---- Device-side settings (parity with the official mobile app) ----

  api.put('/api/device/identity', async (c) => {
    return deviceWriteResponse(c, await applyDeviceIdentity(await readJson(c, deviceIdentityPatchSchema)));
  });

  api.put('/api/device/auto-add', async (c) => {
    return deviceWriteResponse(c, await applyAutoAddConfig(await readJson(c, autoAddConfigSchema)));
  });

  api.get('/api/device/auto-add', (c) => c.json(stateHolder().getAutoAddConfig()));

  // Change some radio params and keep the rest as the radio holds them: the
  // body is merged onto the holder's radioSettings (the radio's latest
  // SELF_INFO), never onto a client's copy, so a stale renderer can't write old
  // modulation back. Always a push, so it needs a radio — and, for TX power,
  // that radio's reported maximum (device/radioLimits.ts).
  api.put('/api/device/radio', async (c) => {
    const patch = await readJson(c, radioPatchBodySchema);
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    const holder = stateHolder();
    if (patch.txPowerDbm !== undefined) {
      const limits = holder.getRadioLimits();
      if (limits.maxTxPowerDbm === null) return c.json({ error: 'TX power limit not known yet' }, 503);
      const tx = validateTxPower(patch.txPowerDbm, limits);
      if (!tx.ok) throw new InvalidBodyError([{ path: 'txPowerDbm', message: tx.error }]);
    }
    return deviceWriteResponse(c, await applyRadioSettings({ ...holder.getRadioSettings(), ...patch }, true));
  });

  // A PATCH in all but verb: only the fields being changed, merged onto the
  // radio's value (see device/deviceSettings.applyTelemetryPolicy).
  api.put('/api/device/telemetry-policy', async (c) => {
    return deviceWriteResponse(c, await applyTelemetryPolicy(await readJson(c, telemetryPolicyPatchSchema)));
  });

  api.put('/api/device/gps', async (c) => {
    return deviceWriteResponse(c, await applyGpsConfig(await readJson(c, gpsConfigSchema)));
  });

  // Sensor settings: every custom var the radio reports (CMD_GET_CUSTOM_VARS),
  // as the raw key → value map. `{}` is a real answer — a radio with no GPS
  // hardware reports nothing — so "no GPS" is `!('gps' in vars)`, distinct
  // from a failed read (503). `gps_interval` is write-only in firmware and
  // never appears; GpsConfig.intervalSec is the value last set from CoreSense.
  api.get('/api/device/custom-vars', async (c) => {
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    try {
      return c.json(await protocolSession().requestCustomVars(''));
    } catch (err) {
      return fail503(c, err);
    }
  });

  // Write ONE sensor setting, `{ key, value }`. One per call so a key the radio
  // rejects (T1000 refuses `gps_interval`) fails alone and the UI can report a
  // partial save. A `gps`/`gps_interval` write also lands in GpsConfig, which
  // is where the write-only interval is remembered: the library updates its
  // mirror and emits `gpsConfig`, which adapterEvents commits.
  api.put('/api/device/custom-vars', async (c) => {
    const { key, value } = await readJson(c, customVarBodySchema);
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    // As PUT /api/device/gps: a radio that listed no `gps` setting refuses
    // these, so don't send.
    if ((key === 'gps' || key === 'gps_interval') && stateHolder().getDeviceCapabilities().gps === false) {
      return c.json({ error: GPS_UNAVAILABLE_REASON, code: 'gps_unavailable' } satisfies ApiErrorBody, 409);
    }
    let ok: boolean;
    try {
      ok = await protocolSession().setCustomVar(key, value);
    } catch (err) {
      return fail503(c, err);
    }
    if (!ok) return c.json({ error: `radio rejected ${key}` }, 503);
    return c.json({ ok: true });
  });

  // POST /api/device/refresh — issues DEVICE_QUERY + GET_BATT_AND_STORAGE +
  // GET_AUTO_ADD_CONFIG + GET_CUSTOM_VARS. Each reply lands asynchronously and
  // is broadcast via WS — the caller just gets "ok" once the writes succeeded.
  //
  // Custom vars is one request, not one per key: firmware ignores the key and
  // returns every setting. The connect handshake reads them too (meshcore-ts
  // 0.12), so this one only matters for a change made on the radio since; it
  // also refreshes deviceCapabilities.gps. It is fired, not awaited: the library makes
  // requestCustomVars await RESP_CUSTOM_VARS and reject on RESP_ERR (firmware
  // without CMD_GET_CUSTOM_VARS), a timeout or a not-yet-commandable session,
  // and none of those should fail the whole refresh.
  api.post('/api/device/refresh', async (c) => {
    if (!transportManager.isConnected()) {
      return c.json({ error: 'no radio attached' }, 503);
    }
    const session = protocolSession();
    try {
      await session.requestDeviceInfo();
      await session.requestBattAndStorage();
      await session.requestAutoAddConfig();
      void session
        .requestCustomVars('')
        .catch((err: unknown) => log.warn(`custom vars refresh failed: ${errorMessage(err)}`));
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });

  // My Node's Radio stats: core, radio and packets, read one after another
  // (device/localStats.ts). Polled, so it steps aside for a user command:
  // checked before each subtype, a busy link answers 409 `busy_skip` and the
  // poller tries again next tick.
  api.post('/api/device/stats', async (c) => {
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    if (stateHolder().getDeviceInfo().firmwareVerCode < LOCAL_STATS_MIN_VER_CODE) {
      return c.json({ error: 'this firmware has no CMD_GET_STATS', code: 'stats_unsupported' } satisfies ApiErrorBody, 501);
    }
    let stats: DeviceStats;
    try {
      stats = await readLocalStats(protocolSession(), { shouldStop: isUserCommandInFlight });
    } catch (err) {
      if (err instanceof LocalStatsSkipped) {
        return c.json({ error: 'a user command is in flight', code: 'busy_skip' } satisfies ApiErrorBody, 409);
      }
      return fail503(c, err);
    }
    return c.json(stats);
  });

  // The radio's own signed advert (CMD_EXPORT_CONTACT, no key): the contact
  // link and QR My Node shares. Cached in the node cache, which drops it when
  // the name or position changes; exported again here when it's missing.
  api.get('/api/device/advert-link', async (c) => {
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    const hex = currentNodeEntry()?.advertLinkHex ?? (await refreshAdvertLink());
    if (!hex) return c.json({ error: 'radio did not export its advert' }, 503);
    return c.json({ hex, uri: `meshcore://${hex}` } satisfies AdvertLinkResponse);
  });

  api.get('/api/device/clock', async (c) => {
    if (!transportManager.isConnected()) return c.json({ error: 'no radio attached' }, 503);
    try {
      return c.json({ epochSecs: await protocolSession().getDeviceTime() } satisfies DeviceClockResponse);
    } catch (err) {
      return fail503(c, err);
    }
  });

  api.post('/api/device/reboot', async (c) => {
    const r = await protocolSession().reboot();
    if (!r.ok) return c.json({ error: r.error }, 503);
    return c.json({ ok: true });
  });

  // Radio-wide path-hash mode (1, 2, or 3 bytes per hop).
  api.put('/api/radio/path-hash-mode', async (c) => {
    const { size } = await readJson(c, pathHashModeBodySchema);
    try {
      await protocolSession().setPathHashMode(size);
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });
}
