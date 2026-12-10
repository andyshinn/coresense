import { wireNodeCacheSession } from '../node/nodeCache';
import { wireAdvertPathSession } from '../state/advertPath';
import { wireTelemetrySubscriptionSession } from '../telemetry/subscriptions';
import { transportManager } from '../transport/manager';
import { SessionAdapter } from './sessionAdapter';

let _session: SessionAdapter | null = null;

export function protocolSession(): SessionAdapter {
  if (!_session) {
    _session = new SessionAdapter(transportManager.getLibTransport());
  }
  return _session;
}

/** The session if one has been built, without building it. For callers that
 *  only need to tell a live session something it would otherwise learn at
 *  start() (e.g. a deletion, which start() seeds from storage anyway). */
export function existingProtocolSession(): SessionAdapter | null {
  return _session;
}

wireAdvertPathSession(protocolSession);
wireNodeCacheSession(protocolSession);
wireTelemetrySubscriptionSession(protocolSession);

/** Test seam: inject a SessionAdapter double, or pass null to drop the lazy
 *  singleton so the next protocolSession() rebuilds it. Mirrors the
 *  setAppLifecycle/setSecretStore DI seams. */
export function setProtocolSession(session: SessionAdapter | null): void {
  _session = session;
}

export { SessionAdapter } from './sessionAdapter';
