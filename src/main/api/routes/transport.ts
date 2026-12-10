import type { Hono } from 'hono';
import type { WifiDiscoverResponse } from '../../../shared/api/contract';
import { advertBodySchema, connectBodySchema } from '../../../shared/api/schemas';
import { parseTcpDeviceId } from '../../../shared/tcpTarget';
import { recordSelfAdvert } from '../../node/nodeCache';
import { protocolSession } from '../../protocol';
import { transportManager } from '../../transport/manager';
import { isOwnBridgeRadio, isOwnBridgeTarget } from '../../transport/ownBridge';
import { discoverWifiRadios } from '../../transport/tcpDiscovery';
import { readJson } from '../body';
import { fail503 } from '../errors';
import type { RoutesDeps } from './app';

export function registerTransportRoutes(api: Hono, deps: Pick<RoutesDeps, 'bridgeStatus'>): void {
  const { bridgeStatus } = deps;

  api.get('/api/transport/state', (c) => c.json(transportManager.getState()));

  api.post('/api/transport/advert', async (c) => {
    const body = await readJson(c, advertBodySchema, { optional: true });
    const result = await protocolSession().sendSelfAdvert(body.flood ?? true);
    if (!result.ok) return c.json({ error: result.error }, 503);
    // The radio doesn't report when it last adverted, so My Node shows the
    // last one sent from here.
    recordSelfAdvert(body.flood ?? true);
    return c.json({ ok: true });
  });

  api.post('/api/transport/scan', async (c) => {
    const transport = transportManager.getTransport();
    if (!transport?.scan) return c.json({ error: 'No scan-capable transport' }, 400);
    try {
      await transport.scan();
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });

  // Listens for a couple of seconds, then answers. A browse failure (no
  // usable network interface, multicast blocked) is a 503 like a failed scan.
  api.get('/api/transport/wifi/discover', async (c) => {
    try {
      const found = await discoverWifiRadios();
      const status = bridgeStatus();
      const radios = found.filter((r) => !isOwnBridgeRadio(r, status));
      return c.json({ radios } satisfies WifiDiscoverResponse);
    } catch (err) {
      return fail503(c, err);
    }
  });

  api.post('/api/transport/connect', async (c) => {
    const { deviceId } = await readJson(c, connectBodySchema, { optional: true });
    const target = deviceId ? parseTcpDeviceId(deviceId) : null;
    const status = bridgeStatus();
    if (target && isOwnBridgeTarget(target, status)) {
      return c.json(
        { error: `Port ${status.tcpPort} on this computer is Coresense's own radio bridge, not a WiFi radio` },
        400,
      );
    }
    const transport = transportManager.getTransport();
    if (!transport) return c.json({ error: 'No active transport' }, 400);
    try {
      await transport.connect(deviceId);
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });

  api.post('/api/transport/disconnect', async (c) => {
    const transport = transportManager.getTransport();
    if (!transport) return c.json({ error: 'No active transport' }, 400);
    try {
      await transport.disconnect();
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });
}
