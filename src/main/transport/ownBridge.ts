import { hostname, networkInterfaces } from 'node:os';
import { parseTcpDeviceId, type TcpTarget } from '../../shared/tcpTarget';
import type { BridgeStatus, WifiRadio } from '../../shared/types';

// coresense's own radio bridge speaks the same framing on the same mDNS type
// (`_meshcore._tcp`) as a WiFi radio. Dialing it would loop the app back into
// itself — the bridge relays to the radio the app is about to drop — so it is
// neither listed as a WiFi radio nor accepted as one.

/** Names and addresses that reach this machine. */
export function localHostNames(): Set<string> {
  const names = new Set(['localhost', '0.0.0.0', '::']);
  const host = hostname().toLowerCase();
  const base = host.replace(/\..*$/, '');
  names.add(host);
  names.add(base);
  names.add(`${base}.local`);
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) names.add(a.address.toLowerCase().replace(/%.*$/, ''));
  }
  return names;
}

function isLocalHost(host: string, local: Set<string>): boolean {
  const h = host.toLowerCase().replace(/\.$/, '').replace(/%.*$/, '');
  return local.has(h) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === '::1' || /^::ffff:127\./.test(h);
}

/** True when `target` is this app's own bridge listener. */
export function isOwnBridgeTarget(target: TcpTarget, status: BridgeStatus, local: Set<string> = localHostNames()): boolean {
  if (status.tcpPort === null || target.port !== status.tcpPort) return false;
  return isLocalHost(target.host, local) || (status.lanAddress !== null && target.host === status.lanAddress);
}

/** True when a discovered radio is this app's own bridge advert: on our port,
 *  and either at one of our addresses or under our mDNS service name (the
 *  bridge publishes no `node-name`, so the instance name is what shows). */
export function isOwnBridgeRadio(radio: WifiRadio, status: BridgeStatus, local?: Set<string>): boolean {
  if (status.tcpPort === null || radio.port !== status.tcpPort) return false;
  return radio.name === status.mdnsServiceName || isOwnBridgeTarget(radio, status, local);
}

/** Why connecting to `deviceId` must be refused — it is this app's own bridge
 *  — or null. Every connect path (the API route, CORESENSE_TCP_RADIO at
 *  launch) asks before dialing. */
export function ownBridgeRefusal(deviceId: string, status: BridgeStatus, local?: Set<string>): string | null {
  const target = parseTcpDeviceId(deviceId);
  if (!target || !isOwnBridgeTarget(target, status, local)) return null;
  return `Port ${status.tcpPort} on this computer is Coresense's own radio bridge, not a WiFi radio`;
}
