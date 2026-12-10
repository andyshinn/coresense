import { Transports } from '@andyshinn/meshcore-ts';
import { describe, expect, it, vi } from 'vitest';
import { SwitchingTransport, transportKindFor } from '../../../src/main/transport/switching';
import type { ITransport, TransportKind } from '../../../src/main/transport/types';

/** A transport double over a lib Loopback, recording what it was asked. */
function fake(type: TransportKind) {
  const loopback = new Transports.Loopback();
  loopback.setState('idle');
  const calls: string[] = [];
  const t: ITransport = {
    type,
    libTransport: loopback,
    connect: vi.fn(async (id: string) => {
      calls.push(`connect ${id}`);
      loopback.setState('connected');
    }),
    disconnect: vi.fn(async () => {
      calls.push('disconnect');
      loopback.setState('idle');
    }),
    scan: vi.fn(async () => {
      calls.push('scan');
    }),
    sendBytes: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {
      calls.push('shutdown');
    }),
  };
  return { t, loopback, calls };
}

function harness() {
  const ble = fake('ble');
  const tcp = fake('tcp');
  const bleFactory = vi.fn(async () => ble.t);
  const s = new SwitchingTransport({ ble: bleFactory, tcp: () => tcp.t });
  const states: string[] = [];
  const data: number[][] = [];
  s.libTransport.onStateChange((st) => states.push(st));
  s.libTransport.onData((d) => data.push([...d]));
  return { s, ble, tcp, bleFactory, states, data };
}

describe('SwitchingTransport', () => {
  it('reads a tcp: id as a WiFi radio and anything else as a BLE peripheral', () => {
    expect(transportKindFor('tcp:10.0.0.7:5000')).toBe('tcp');
    expect(transportKindFor('a4c138f0e1d2')).toBe('ble');
  });

  it('reports idle before any radio, without loading BLE', () => {
    const h = harness();
    expect(h.s.libTransport.getState()).toBe('idle');
    expect(h.s.type).toBe('ble');
    expect(h.bleFactory).not.toHaveBeenCalled();
  });

  it('connects a WiFi radio over TCP without loading BLE', async () => {
    const h = harness();
    await h.s.connect('tcp:10.0.0.7:5000');

    expect(h.tcp.calls).toEqual(['connect tcp:10.0.0.7:5000']);
    expect(h.bleFactory).not.toHaveBeenCalled();
    expect(h.s.type).toBe('tcp');
    expect(h.s.libTransport.getState()).toBe('connected');
    expect(h.states).toEqual(['connected']);
  });

  it('builds BLE once, on its first use', async () => {
    const h = harness();
    await h.s.connect('a4c138f0e1d2');
    await h.s.connect('a4c138f0e1d2');
    expect(h.bleFactory).toHaveBeenCalledOnce();
    expect(h.ble.calls).toEqual(['connect a4c138f0e1d2', 'connect a4c138f0e1d2']);
  });

  it('disconnects the current radio before connecting one of the other kind', async () => {
    const h = harness();
    await h.s.connect('a4c138f0e1d2');
    await h.s.connect('tcp:10.0.0.7:5000');

    expect(h.ble.calls).toEqual(['connect a4c138f0e1d2', 'disconnect']);
    expect(h.tcp.calls).toEqual(['connect tcp:10.0.0.7:5000']);
    // The session saw the BLE link go down, then the TCP one come up.
    expect(h.states).toEqual(['connected', 'idle', 'connected']);
  });

  it('passes on frames and states only from the active transport', async () => {
    const h = harness();
    await h.s.connect('a4c138f0e1d2');
    await h.s.connect('tcp:10.0.0.7:5000');

    h.ble.loopback.receive(Uint8Array.of(0x01));
    h.ble.loopback.setState('connected');
    h.tcp.loopback.receive(Uint8Array.of(0x02));

    expect(h.data).toEqual([[0x02]]);
    expect(h.states.at(-1)).toBe('connected');
    expect(h.s.libTransport.getState()).toBe('connected');
  });

  it('sends through the active transport', async () => {
    const h = harness();
    await expect(h.s.libTransport.send(Uint8Array.of(0x16))).rejects.toThrow(/Not connected/);
    await expect(h.s.sendBytes(Buffer.of(0x16))).rejects.toThrow(/Not connected/);

    await h.s.connect('tcp:10.0.0.7:5000');
    await h.s.libTransport.send(Uint8Array.of(0x16));
    await h.s.sendBytes(Buffer.of(0x17));

    expect(h.tcp.loopback.sent.map((b) => [...b])).toEqual([[0x16]]);
    expect(h.tcp.t.sendBytes).toHaveBeenCalledWith(Buffer.of(0x17));
  });

  it('refuses a BLE scan while a WiFi radio is connected', async () => {
    const h = harness();
    await h.s.connect('tcp:10.0.0.7:5000');

    await expect(h.s.scan()).rejects.toThrow(/WiFi radio/);
    expect(h.ble.calls).toEqual([]);
    expect(h.tcp.calls).toEqual(['connect tcp:10.0.0.7:5000']);
  });

  it('scans for BLE radios once the WiFi radio is down, cancelling its reconnect', async () => {
    const h = harness();
    await h.s.connect('tcp:10.0.0.7:5000');
    h.tcp.loopback.setState('idle'); // dropped; its reconnect timer is pending

    await h.s.scan();

    expect(h.tcp.calls).toEqual(['connect tcp:10.0.0.7:5000', 'disconnect']);
    expect(h.ble.calls).toEqual(['scan']);
    expect(h.s.type).toBe('ble');
  });

  it('disconnects only the active radio, and shuts down every transport it built', async () => {
    const h = harness();
    await h.s.disconnect(); // nothing yet: a no-op
    await h.s.connect('a4c138f0e1d2');
    await h.s.connect('tcp:10.0.0.7:5000');
    await h.s.disconnect();
    await h.s.shutdown();

    expect(h.tcp.calls).toEqual(['connect tcp:10.0.0.7:5000', 'disconnect', 'shutdown']);
    expect(h.ble.calls).toEqual(['connect a4c138f0e1d2', 'disconnect', 'shutdown']);
  });
});
