import { describe, expect, it } from 'vitest';
import {
  isOwnBridgeRadio,
  isOwnBridgeTarget,
  localHostNames,
  ownBridgeRefusal,
} from '../../../../src/main/transport/ownBridge';
import type { BridgeStatus, WifiRadio } from '../../../../src/shared/types';
import { stubBridgeStatus } from '../../../support/api';

const BRIDGE: BridgeStatus = {
  ...stubBridgeStatus(),
  tcpPort: 5000,
  bindAddress: '0.0.0.0',
  lanAddress: '192.168.1.20',
  mdnsServiceName: 'studio-mac',
};
const LOCAL = new Set(['localhost', 'studio-mac', 'studio-mac.local', '192.168.1.20', 'fe80::1c']);

const radio = (over: Partial<WifiRadio>): WifiRadio => ({
  id: 'tcp:192.168.1.50:5000',
  name: 'Base Camp',
  host: '192.168.1.50',
  port: 5000,
  firmwareVersion: null,
  ...over,
});

describe("coresense's own radio bridge", () => {
  it.each([['127.0.0.1'], ['127.0.1.1'], ['::1'], ['localhost'], ['Studio-Mac.local'], ['192.168.1.20'], ['fe80::1c%en0']])(
    'is %s on the bridge port',
    (host) => {
      expect(isOwnBridgeTarget({ host, port: 5000 }, BRIDGE, LOCAL)).toBe(true);
    },
  );

  it('is not a radio elsewhere on the LAN, nor this machine on another port', () => {
    expect(isOwnBridgeTarget({ host: '192.168.1.50', port: 5000 }, BRIDGE, LOCAL)).toBe(false);
    expect(isOwnBridgeTarget({ host: '127.0.0.1', port: 5001 }, BRIDGE, LOCAL)).toBe(false);
  });

  it('is nothing while the bridge is not listening', () => {
    const off = { ...BRIDGE, tcpPort: null };
    expect(isOwnBridgeTarget({ host: '127.0.0.1', port: 5000 }, off, LOCAL)).toBe(false);
    expect(isOwnBridgeRadio(radio({ name: 'studio-mac' }), off, LOCAL)).toBe(false);
  });

  it('is the discovered advert under our service name or at our address, on our port', () => {
    expect(isOwnBridgeRadio(radio({ name: 'studio-mac' }), BRIDGE, LOCAL)).toBe(true);
    expect(isOwnBridgeRadio(radio({ name: 'renamed', host: '192.168.1.20' }), BRIDGE, LOCAL)).toBe(true);
    expect(isOwnBridgeRadio(radio({}), BRIDGE, LOCAL)).toBe(false);
    expect(isOwnBridgeRadio(radio({ name: 'studio-mac', port: 4403 }), BRIDGE, LOCAL)).toBe(false);
  });

  it('knows this machine by loopback name and interface address', () => {
    const local = localHostNames();
    expect(local.has('localhost')).toBe(true);
    expect(local.has('127.0.0.1')).toBe(true);
  });

  it('gives every connect path the same refusal, and none for a radio or a BLE id', () => {
    expect(ownBridgeRefusal('tcp:127.0.0.1:5000', BRIDGE, LOCAL)).toMatch(/Port 5000 .* own radio bridge/);
    expect(ownBridgeRefusal('tcp:192.168.1.50:5000', BRIDGE, LOCAL)).toBeNull();
    expect(ownBridgeRefusal('a4c138f0e1d2', BRIDGE, LOCAL)).toBeNull();
  });
});
