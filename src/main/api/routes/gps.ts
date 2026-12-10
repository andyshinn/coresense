import type { Context, Hono } from 'hono';
import type { GpsDiagResponse, GpsOnceResponse, GpsReceiverSnapshot, OkResponse } from '../../../shared/api/contract';
import { gpsFirstFixTimeoutBodySchema, gpsOnceBodySchema, gpsPeriodBodySchema } from '../../../shared/api/schemas';
import {
  classifyGpsCliError,
  gpsOnce,
  gpsSync,
  readGpsDiag,
  readGpsReceiver,
  setGpsFirstFixTimeout,
  setGpsPeriod,
} from '../../device/gpsReceiver';
import { protocolSession } from '../../protocol';
import { readJson } from '../body';

/** Run a GPS CLI call and answer its result, or its classified failure
 *  (device/gpsReceiver.ts lists the codes). */
async function answer<T>(c: Context, run: () => Promise<T>) {
  try {
    return c.json(await run());
  } catch (err) {
    const failure = classifyGpsCliError(err);
    return c.json(failure.body, failure.status);
  }
}

/** The radio's GPS receiver over its own CLI (companion firmware 1.19+). The
 *  on/off switch stays on PUT /api/device/gps (the `gps` custom var), which
 *  every firmware with GPS understands. */
export function registerGpsRoutes(api: Hono): void {
  api.get('/api/device/gps/receiver', (c) => answer<GpsReceiverSnapshot>(c, () => readGpsReceiver(protocolSession())));

  api.get('/api/device/gps/diag', (c) =>
    answer<GpsDiagResponse>(c, async () => ({ text: await readGpsDiag(protocolSession()) })),
  );

  api.put('/api/device/gps/period', async (c) => {
    const { seconds } = await readJson(c, gpsPeriodBodySchema);
    return answer<OkResponse>(c, async () => {
      await setGpsPeriod(protocolSession(), seconds);
      return { ok: true };
    });
  });

  api.put('/api/device/gps/first-fix-timeout', async (c) => {
    const { seconds } = await readJson(c, gpsFirstFixTimeoutBodySchema);
    return answer<OkResponse>(c, async () => {
      await setGpsFirstFixTimeout(protocolSession(), seconds);
      return { ok: true };
    });
  });

  api.post('/api/device/gps/once', async (c) => {
    const { syncClock } = await readJson(c, gpsOnceBodySchema);
    return answer<GpsOnceResponse>(c, async () => ({ state: await gpsOnce(protocolSession(), syncClock ?? false) }));
  });

  api.post('/api/device/gps/sync', (c) =>
    answer<OkResponse>(c, async () => {
      await gpsSync(protocolSession());
      return { ok: true };
    }),
  );
}
