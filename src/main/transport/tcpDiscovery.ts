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

/** A running browse: emits each service it resolves; `stop` ends it. */
export interface ServiceBrowser {
  onUp(cb: (service: DiscoveredService) => void): void;
  stop(): void;
}

/** Browse `_meshcore._tcp` with bonjour-service. MeshCore WiFi companion
 *  firmware publishes it when built with ENABLE_ESP_MDNS, with TXT
 *  `node-name` / `firmware-version`. */
export function bonjourBrowser(): ServiceBrowser {
  const bonjour = new Bonjour();
  const browser = bonjour.find({ type: 'meshcore', protocol: 'tcp' });
  return {
    onUp: (cb) => {
      browser.on('up', (service) => cb(service));
    },
    stop: () => {
      browser.stop();
      bonjour.destroy();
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
 *  one entry per address. */
export async function discoverWifiRadios(
  opts: { windowMs?: number; browse?: () => ServiceBrowser } = {},
): Promise<WifiRadio[]> {
  const browser = (opts.browse ?? bonjourBrowser)();
  const found = new Map<string, WifiRadio>();
  browser.onUp((s) => {
    const radio = toWifiRadio(s);
    found.set(radio.id, radio);
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, opts.windowMs ?? WIFI_DISCOVERY_WINDOW_MS));
  } finally {
    browser.stop();
  }
  logger.debug(`mDNS found ${found.size} WiFi radio(s)`);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
