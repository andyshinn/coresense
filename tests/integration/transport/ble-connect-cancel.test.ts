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
});
