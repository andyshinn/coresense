// A WiFi radio's address as a transport device id. BLE radios are named by
// noble's peripheral id; a WiFi radio by `tcp:<host>:<port>` (`tcp:[v6]:<port>`
// for an IPv6 literal), so every path that already carries a device id — the
// connect route, transportState, the remembered device, the footer's
// reconnect — carries a WiFi radio too without a second field.

/** MeshCore WiFi companion firmware's default listener (`TCP_PORT` in
 *  examples/companion_radio/main.cpp). */
export const MESHCORE_TCP_DEFAULT_PORT = 5000;

export const TCP_DEVICE_PREFIX = 'tcp:';

export interface TcpTarget {
  host: string;
  port: number;
}

export function isTcpDeviceId(deviceId: string): boolean {
  return deviceId.startsWith(TCP_DEVICE_PREFIX);
}

/** `tcp:<host>:<port>`, bracketing an IPv6 literal. */
export function formatTcpDeviceId({ host, port }: TcpTarget): string {
  return `${TCP_DEVICE_PREFIX}${formatHostPort({ host, port })}`;
}

/** `<host>:<port>`, bracketing an IPv6 literal. */
export function formatHostPort({ host, port }: TcpTarget): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/** The target in a `tcp:` device id, or null when the id is not one or is
 *  malformed. The port is required here: the id is what we stored, not what
 *  someone typed. */
export function parseTcpDeviceId(deviceId: string): TcpTarget | null {
  if (!isTcpDeviceId(deviceId)) return null;
  return parseHostPort(deviceId.slice(TCP_DEVICE_PREFIX.length), null);
}

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.?$/;
const IPV6_RE = /^[0-9A-Fa-f:.]+(%[A-Za-z0-9_.-]+)?$/;

/** Parse what a user typed: `host`, `host:port`, `[v6]` or `[v6]:port`.
 *  A missing port takes `defaultPort`; with `defaultPort` null it is an error.
 *  Returns null for anything that is not a plausible hostname or IP. */
export function parseHostPort(input: string, defaultPort: number | null = MESHCORE_TCP_DEFAULT_PORT): TcpTarget | null {
  const s = input.trim();
  if (!s) return null;
  let host: string;
  let portStr: string | undefined;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0) return null;
    host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      portStr = rest.slice(1);
    }
    if (!IPV6_RE.test(host) || !host.includes(':')) return null;
  } else {
    const colons = s.split(':').length - 1;
    if (colons > 1) {
      // A bare IPv6 literal: no port can be told apart from its last group.
      host = s;
      if (!IPV6_RE.test(host)) return null;
    } else if (colons === 1) {
      const i = s.indexOf(':');
      host = s.slice(0, i);
      portStr = s.slice(i + 1);
      if (!HOST_RE.test(host)) return null;
    } else {
      host = s;
      if (!HOST_RE.test(host)) return null;
    }
  }
  let port: number;
  if (portStr === undefined) {
    if (defaultPort === null) return null;
    port = defaultPort;
  } else {
    if (!/^\d{1,5}$/.test(portStr)) return null;
    port = Number(portStr);
  }
  if (port < 1 || port > 65_535) return null;
  return { host, port };
}
