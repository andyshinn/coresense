import { EventEmitter } from 'node:events';
import { Transports } from '@andyshinn/meshcore-ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITransport } from '../../../src/main/transport/types';

// A BLE connect overtaken by disconnect() — directly, or by the app switching
// to a WiFi radio — must stop where it is: open no link, and announce nothing
// over the state its successor set.

const nobleMock = vi.hoisted(() => {
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  return {
    listeners,
    on: vi.fn((ev: string, fn: (...a: unknown[]) => void) => {
      listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
    }),
    removeListener: vi.fn((ev: string, fn: (...a: unknown[]) => void) => {
      listeners.set(
        ev,
        (listeners.get(ev) ?? []).filter((f) => f !== fn),
      );
    }),
    startScanning: vi.fn((_u?: string[], _d?: boolean, cb?: (err?: Error | null) => void) => cb?.(null)),
    stopScanning: vi.fn((cb?: () => void) => cb?.()),
    state: 'poweredOn',
    discover(p: unknown) {
      for (const fn of listeners.get('discover') ?? []) fn(p);
    },
    powerOn() {
      this.state = 'poweredOn';
      for (const fn of listeners.get('stateChange') ?? []) fn('poweredOn');
    },
    count: (ev: string) => listeners.get(ev)?.length ?? 0,
  };
});
vi.mock('@stoprocent/noble', () => ({ default: nobleMock }));

import { BleTransport, ConnectCancelledError } from '../../../src/main/transport/ble';
import { SwitchingTransport } from '../../../src/main/transport/switching';
import { captureBus } from '../../support/bus';

const ID = 'a4c138f0e1d2';

/** A noble Peripheral whose GATT connect answers only when told to. */
class FakePeripheral extends EventEmitter {
  readonly id = ID;
  readonly advertisement = { localName: 'MeshCore-test', serviceUuids: [] };
  readonly rssi = -60;
  readonly services = [];
  connectCb: ((err?: Error) => void) | null = null;
  connect = vi.fn((cb: (err?: Error) => void) => {
    this.connectCb = cb;
  });
  discoverSomeServicesAndCharacteristics = vi.fn();
  disconnect = vi.fn((cb?: () => void) => cb?.());
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('a BLE connect overtaken by a disconnect', () => {
  beforeEach(() => {
    nobleMock.listeners.clear();
    nobleMock.state = 'poweredOn';
    nobleMock.startScanning.mockClear();
    nobleMock.stopScanning.mockClear();
  });

  it('stops while still scanning: the radio found afterwards is never connected', async () => {
    const t = new BleTransport();
    const states = captureBus('transportState');
    const p = t.connect(ID);
    const cancelled = expect(p).rejects.toBeInstanceOf(ConnectCancelledError);
    await flush();

    await t.disconnect();
    const peripheral = new FakePeripheral();
    nobleMock.discover(peripheral);
    await cancelled;

    expect(peripheral.connect).not.toHaveBeenCalled();
    expect(states.values).toEqual(['idle', 'connecting', 'idle']);
    expect(t.libTransport.getState()).toBe('idle');
  });

  it('stops during the GATT connect: the link it opened is closed and nothing is announced', async () => {
    const t = new BleTransport();
    const peripheral = new FakePeripheral();
    const p = t.connect(ID);
    const cancelled = expect(p).rejects.toBeInstanceOf(ConnectCancelledError);
    await flush();
    nobleMock.discover(peripheral);
    await flush();
    expect(peripheral.connect).toHaveBeenCalledOnce();
    const states = captureBus('transportState');

    await t.disconnect();
    peripheral.connectCb?.(); // the GATT connect completes anyway
    await cancelled;

    expect(peripheral.discoverSomeServicesAndCharacteristics).not.toHaveBeenCalled();
    expect(peripheral.disconnect).toHaveBeenCalled();
    expect(states.values).toEqual(['idle']);
    expect(t.libTransport.getState()).toBe('idle');
  });

  it('switching to a WiFi radio mid-connect leaves the WiFi radio’s state standing', async () => {
    const ble = new BleTransport();
    const loopback = new Transports.Loopback();
    loopback.setState('idle');
    const tcp: ITransport = {
      type: 'tcp',
      libTransport: loopback,
      connect: async (id) => {
        const { emit } = await import('../../../src/main/events/bus');
        emit.transportState('connected', id);
        loopback.setState('connected');
      },
      disconnect: async () => {},
      sendBytes: async () => {},
    };
    const s = new SwitchingTransport({ ble: async () => ble, tcp: () => tcp });
    const states = captureBus('transportState');

    const bleConnect = s.connect(ID);
    const cancelled = expect(bleConnect).rejects.toBeInstanceOf(ConnectCancelledError);
    await flush();
    await s.connect('tcp:10.0.0.7:5000');
    const peripheral = new FakePeripheral();
    nobleMock.discover(peripheral); // the BLE radio turns up late
    await cancelled;
    await flush();

    expect(peripheral.connect).not.toHaveBeenCalled();
    expect(states.calls.at(-1)).toEqual(['connected', 'tcp:10.0.0.7:5000']);
    expect(states.values.filter((v) => v === 'connected')).toHaveLength(1);
    expect(s.libTransport.getState()).toBe('connected');
  });

  it('ends its scan window at once, not when the window would have timed out', async () => {
    const t = new BleTransport();
    const own = nobleMock.count('discover'); // the transport's scan-list listener
    const p = t.connect(ID);
    const cancelled = expect(p).rejects.toBeInstanceOf(ConnectCancelledError);
    await flush();
    expect(nobleMock.count('discover')).toBe(own + 1);
    nobleMock.stopScanning.mockClear();

    await t.disconnect();
    await cancelled;

    expect(nobleMock.stopScanning).toHaveBeenCalled();
    expect(nobleMock.count('discover')).toBe(own);
  });

  // A connect the user starts with Bluetooth off fails at once ("Bluetooth is
  // off", ble-connect.test.ts); it waits only for an adapter that hasn't
  // reported its state yet, which is the wait cancelled here.
  it('stops waiting for Bluetooth to power on: switching it on later starts no scan', async () => {
    nobleMock.state = 'unknown';
    const t = new BleTransport();
    const p = t.connect(ID);
    const cancelled = expect(p).rejects.toBeInstanceOf(ConnectCancelledError);
    await flush();
    expect(nobleMock.count('stateChange')).toBe(1);

    await t.disconnect();
    await cancelled;
    expect(nobleMock.count('stateChange')).toBe(0);
    nobleMock.powerOn();
    await flush();

    expect(nobleMock.startScanning).not.toHaveBeenCalled();
  });
});

// A scan with Bluetooth off fails at once ("Bluetooth is off",
// ble-connect.test.ts); it waits only for an adapter that hasn't reported its
// state yet ('unknown' just after launch), which is the wait overtaken here.
describe('a BLE scan overtaken while the adapter is not ready', () => {
  beforeEach(() => {
    nobleMock.listeners.clear();
    nobleMock.state = 'unknown';
    nobleMock.startScanning.mockClear();
  });

  it('never starts once the app has switched to a WiFi radio', async () => {
    const ble = new BleTransport();
    const loopback = new Transports.Loopback();
    loopback.setState('idle');
    const tcp: ITransport = {
      type: 'tcp',
      libTransport: loopback,
      connect: async (id) => {
        const { emit } = await import('../../../src/main/events/bus');
        emit.transportState('connected', id);
        loopback.setState('connected');
      },
      disconnect: async () => {},
      sendBytes: async () => {},
    };
    const s = new SwitchingTransport({ ble: async () => ble, tcp: () => tcp });
    const scan = s.scan?.();
    await flush();
    await s.connect('tcp:10.0.0.7:5000');
    await scan;
    const states = captureBus('transportState');

    nobleMock.powerOn(); // Bluetooth comes on after the switch
    await flush();

    expect(nobleMock.startScanning).not.toHaveBeenCalled();
    expect(states.values).toEqual([]);
    expect(nobleMock.count('stateChange')).toBe(0);
  });

  it('a stopped scan neither starts nor announces itself', async () => {
    const t = new BleTransport();
    const scan = t.scan();
    await flush();
    await t.stopScan();
    await scan;
    const states = captureBus('transportState');
    nobleMock.powerOn();
    await flush();

    expect(nobleMock.startScanning).not.toHaveBeenCalled();
    expect(states.values).toEqual([]);
  });
});
