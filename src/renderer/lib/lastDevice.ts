import { isTcpDeviceId, parseTcpDeviceId, type TcpTarget } from '../../shared/tcpTarget';

const KEY = 'coresense.lastDevice';
// The last WiFi radio, kept apart from lastDevice so connecting a BLE radio
// doesn't make the WiFi form forget its address.
const TCP_KEY = 'coresense.lastTcpTarget';

export interface LastDevice {
  id: string;
  name: string | null;
}

export function loadLastDevice(): LastDevice | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastDevice>;
    if (typeof parsed.id !== 'string') return null;
    return { id: parsed.id, name: typeof parsed.name === 'string' ? parsed.name : null };
  } catch {
    return null;
  }
}

export function saveLastDevice(device: LastDevice): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(device));
    if (isTcpDeviceId(device.id)) localStorage.setItem(TCP_KEY, device.id);
  } catch {
    // no-op
  }
}

/** The WiFi radio last connected to, for prefilling the address field. */
export function loadLastTcpTarget(): TcpTarget | null {
  try {
    const id = localStorage.getItem(TCP_KEY);
    return id ? parseTcpDeviceId(id) : null;
  } catch {
    return null;
  }
}
