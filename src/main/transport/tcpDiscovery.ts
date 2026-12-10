import type { EventEmitter } from 'node:events';
import { Bonjour } from 'bonjour-service';
import { formatTcpDeviceId } from '../../shared/tcpTarget';
import type { WifiRadio } from '../../shared/types';
import { child } from '../log';

const logger = child('transport:tcp-discovery');

/** How long one discovery listens for answers. mDNS responders answer a query
 *  within ~120 ms; a couple of seconds also catches a slow or sleepy radio. */
export const WIFI_DISCOVERY_WINDOW_MS = 2_500;

/** The fields of a bonjour-service Service this reads. */
export interface DiscoveredService {
  name: string;
  host: string;
  port: number;
  addresses?: string[];
  txt?: Record<string, unknown>;
}

/** A running browse: emits each service it resolves, and any socket failure;
 *  `stop` ends it. */
export interface ServiceBrowser {
  onUp(cb: (service: DiscoveredService) => void): void;
  onError(cb: (err: Error) => void): void;
  stop(): void;
}

/** Browse `_meshcore._tcp` with bonjour-service. MeshCore WiFi companion
 *  firmware publishes it when built with ENABLE_ESP_MDNS, with TXT
 *  `node-name` / `firmware-version`. */
export function bonjourBrowser(): ServiceBrowser {
  // The multicast socket fails asynchronously (EACCES/EADDRINUSE on bind, a
  // failed send): bonjour-service throws it from its default error callback,
  // and multicast-dns emits it with no listener. Both would be uncaught in the
  // main process, so route each to the browse's error handler.
  let onError: (err: Error) => void = (err) => logger.warn(`mDNS browse: ${err.message}`);
  const report = (err: Error) => onError(err);
  const bonjour = new Bonjour({}, report);
  (bonjour as unknown as { server?: { mdns?: EventEmitter } }).server?.mdns?.on('error', report);
  const browser = bonjour.find({ type: 'meshcore', protocol: 'tcp' });
  return {
    onUp: (cb) => {
      browser.on('up', (service) => cb(service));
    },
    onError: (cb) => {
      onError = cb;
    },
    stop: () => {
      onError = (err) => logger.debug(`mDNS browse after stop: ${err.message}`);
      try {
        browser.stop();
        bonjour.destroy();
      } catch (err) {
        logger.debug(`mDNS browse stop: ${(err as Error).message}`);
      }
    },
  };
}

function txtString(txt: Record<string, unknown> | undefined, key: string): string | null {
  const v = txt?.[key];
  if (typeof v === 'string' && v.length > 0) return v;
  if (v instanceof Uint8Array && v.length > 0) return Buffer.from(v).toString('utf8');
  return null;
}

/** Where to dial: the first IPv4 address the responder gave (a `.local` name
 *  needs the OS resolver to speak mDNS, which Windows and some Linux setups
 *  don't), else the advertised host name. */
function dialHost(s: DiscoveredService): string {
  const v4 = s.addresses?.find((a) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a));
  return v4 ?? s.host.replace(/\.$/, '');
}

export function toWifiRadio(s: DiscoveredService): WifiRadio {
  const host = dialHost(s);
  return {
    id: formatTcpDeviceId({ host, port: s.port }),
    name: txtString(s.txt, 'node-name') ?? s.name,
    host,
    port: s.port,
    firmwareVersion: txtString(s.txt, 'firmware-version'),
  };
}

/** Listen for WiFi radios for `windowMs` and return those found, by name,
 *  one entry per address. A socket failure during the window rejects. */
export async function discoverWifiRadios(
  opts: { windowMs?: number; browse?: () => ServiceBrowser } = {},
): Promise<WifiRadio[]> {
  const browser = (opts.browse ?? bonjourBrowser)();
  const found = new Map<string, WifiRadio>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      browser.onError(reject);
      browser.onUp((s) => {
        const radio = toWifiRadio(s);
        found.set(radio.id, radio);
      });
      timer = setTimeout(resolve, opts.windowMs ?? WIFI_DISCOVERY_WINDOW_MS);
    });
  } finally {
    clearTimeout(timer);
    browser.stop();
  }
  logger.debug(`mDNS found ${found.size} WiFi radio(s)`);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
