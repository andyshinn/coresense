import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { startBleApp, track } from '../../support/ble-app';
import { captureBus } from '../../support/bus';
import { fakeNoble, type GattStep } from '../../support/fake-noble';
import { DEFAULT_LINK, mockRadioTest, PROFILES } from '../../support/mock-radio';

vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));

// Connecting, scanning and the Bluetooth adapter, through coresense's real
// BleTransport over a fake noble whose peripheral is a mock radio (see
// tests/support/fake-noble.ts). The BLE layer does not depend on firmware, so
// these run against one profile; ble-link.test.ts runs every profile for the
// resyncs.

describe('connecting over BLE', () => {
  const test = mockRadioTest(PROFILES[0]);

  test('a connect scans for the radio, links, subscribes and syncs', async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const app = await startBleApp(radio);

    const res = await app.settle(app.connect(), 1_000);
    await app.advance(5_000);

    expect(res).toEqual({ status: 200, body: { ok: true } });
    // The leading 'idle' is connect()'s opening stopScan() with no scan running.
    expect(app.states).toEqual([
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(fakeNoble.scanning).toBe(false);
    expect(app.adapter.getSyncProgress().phase).toBe('done');
    expect(
      stateHolder()
        .getContacts()
        .map((c) => c.name),
    ).toEqual(['Alice']);
    expect(app.errors).toEqual([]);

    // The packet tap: every frame the radio notified went to the Packet Log as
    // a BLE packet.
    const snap = (await app.get('/api/state/snapshot')).body;
    expect(snap.transport).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(snap.packets.length).toBeGreaterThan(0);
    expect(new Set(snap.packets.map((p: { transportType: string }) => p.transportType))).toEqual(new Set(['ble']));
  });

  test('disconnecting from the app releases the radio and does not reconnect', async ({ radio }) => {
    const app = await startBleApp(radio);
    await app.connectAndSync();

    const res = await app.settle(app.post('/api/transport/disconnect'), 1_000);
    await app.advance(120_000);

    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(await app.transportState()).toEqual({ state: 'idle' });
    expect(app.states.at(-1)).toEqual({ state: 'idle' });
    expect(app.peripheral).toMatchObject({ state: 'disconnected', link: null });
    expect(app.peripheral.calls.connect).toBe(1);
    expect(app.ble.libTransport.getState()).toBe('idle');
  });

  // Each GATT step of connect() is bounded (src/main/transport/ble.ts: 15 s
  // connect, 15 s service discovery, 10 s subscribe), so a step that wedges or
  // fails ends the attempt instead of leaving the panel on "connecting".
  describe.each<{ step: 'connect' | 'discover' | 'subscribe'; fault: GattStep; error: string; timeout: number }>([
    { step: 'connect', fault: 'hang', error: 'peripheral.connect timed out after 15000ms', timeout: 15_000 },
    {
      step: 'discover',
      fault: 'hang',
      error: 'discoverSomeServicesAndCharacteristics timed out after 15000ms',
      timeout: 15_000,
    },
    { step: 'discover', fault: new Error('GATT discovery failed'), error: 'GATT discovery failed', timeout: 0 },
    { step: 'subscribe', fault: 'hang', error: 'characteristic.subscribe timed out after 10000ms', timeout: 10_000 },
    { step: 'subscribe', fault: new Error('notify refused'), error: 'notify refused', timeout: 0 },
  ])('a $step step that $fault', ({ step, fault, error, timeout }) => {
    test('fails the connect, leaves nothing half-connected, and a later connect works', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await startBleApp(radio);
      app.peripheral.set({ [step]: fault });

      const res = track(app.connect());
      if (timeout > 0) {
        await app.advance(timeout - 1_000);
        expect(res.settled).toBe(false);
        expect(await app.transportState()).toEqual({ state: 'connecting', deviceId: 'radio-1' });
      }
      await app.advance(2_000);

      expect(res.value).toEqual({ status: 503, body: { error } });
      expect(app.states.map((s) => s.state)).toEqual(['idle', 'connecting', 'idle']);
      expect(await app.transportState()).toEqual({ state: 'idle' });
      // Nothing half-connected: the GATT link is closed, the library still
      // thinks the link is down, and no handshake ever reached the radio.
      expect(app.peripheral).toMatchObject({ state: 'disconnected', link: null });
      expect(app.ble.libTransport.getState()).toBe('idle');
      expect(app.adapter.getSyncProgress().phase).toBe('idle');
      expect(radio).not.toHaveReceivedCommand('APP_START');
      // A connect the user asked for is not retried behind their back.
      await app.advance(120_000);
      expect(app.peripheral.calls.connect).toBe(1);
      expect(app.states.map((s) => s.state)).toEqual(['idle', 'connecting', 'idle']);
      expect(app.errors).toEqual([]);

      app.peripheral.heal();
      await app.connectAndSync();

      expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
      expect(app.adapter.getSyncProgress().phase).toBe('done');
      expect(
        stateHolder()
          .getContacts()
          .map((c) => c.name),
      ).toEqual(['Alice']);
    });
  });

  // BUG (coresense, src/main/transport/ble.ts connect()'s catch block): after a
  // failed connect, the cleanup awaits `peripheral.disconnect(cb)` with no
  // bound. noble only calls `cb` on a 'disconnect' event, and the macOS binding
  // forgets a peripheral whose connect failed (didFailToConnectPeripheral,
  // node_modules/@stoprocent/noble/lib/mac/src/ble_manager.mm:195-207), so its
  // disconnect() does nothing and the event never comes. The request never
  // answers and the panel stays on "connecting" until the app restarts (a new
  // connect still works). Right behaviour: answer 503 with the error and
  // announce 'idle', as for the steps above — skip or bound the cleanup
  // disconnect.
  test.fails('a GATT connect the OS refuses fails the connect and releases "connecting"', async ({ radio }) => {
    const app = await startBleApp(radio);
    app.peripheral.set({ connect: new Error('connection failed') });

    const res = track(app.connect());
    await app.advance(60_000);

    expect(res.value).toEqual({ status: 503, body: { error: 'connection failed' } });
    expect(await app.transportState()).toEqual({ state: 'idle' });
  });

  test('a radio that is not advertising is not found within the 10 s scan window', async ({ radio }) => {
    const app = await startBleApp(radio);
    app.peripheral.set({ advertising: false });

    const res = await app.settle(app.connect(), 11_000);

    expect(res).toEqual({ status: 503, body: { error: 'Device radio-1 not found within scan window' } });
    expect(await app.transportState()).toEqual({ state: 'idle' });
    expect(fakeNoble.scanning).toBe(false);
    expect(app.peripheral.calls.connect).toBe(0);
  });
});

describe('scanning over BLE', () => {
  const test = mockRadioTest(PROFILES[0]);

  test('a scan lists the radio and stops itself after 10 s', async ({ radio }) => {
    const app = await startBleApp(radio);
    const results = captureBus('scanResults');

    const res = await app.settle(app.post('/api/transport/scan'), 1_000);

    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(await app.transportState()).toEqual({ state: 'scanning' });
    expect(results.last()).toEqual([{ id: 'radio-1', name: 'MeshCore-Base', rssi: -60 }]);

    await app.advance(9_500);
    const emitted = results.calls.length;

    expect(app.states).toEqual([{ state: 'scanning' }, { state: 'idle' }]);
    expect(await app.transportState()).toEqual({ state: 'idle' });
    expect(fakeNoble.scanning).toBe(false);
    await app.advance(10_000);
    expect(results.calls.length).toBe(emitted);
  });

  test('a scan is refused while a radio is connected', async ({ radio }) => {
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const scans = fakeNoble.calls.startScanning;

    const res = await app.settle(app.post('/api/transport/scan'), 1_000);

    expect(res).toEqual({ status: 503, body: { error: 'Already connected to radio-1 — disconnect before scanning' } });
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(fakeNoble.calls.startScanning).toBe(scans);
  });

  test('connecting while a scan runs ends the scan and connects to the radio it found', async ({ radio }) => {
    const app = await startBleApp(radio);
    await app.settle(app.post('/api/transport/scan'), 1_000);
    const scans = fakeNoble.calls.startScanning;

    const res = await app.settle(app.connect(), 1_000);
    // Past the scan's own 10 s window: its timer must not announce 'idle'
    // over the live link.
    await app.advance(15_000);

    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(app.states).toEqual([
      { state: 'scanning' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    // Found in the scan: connected straight away, without a second scan.
    expect(fakeNoble.calls.startScanning).toBe(scans);
    expect(fakeNoble.scanning).toBe(false);
    expect(app.adapter.getSyncProgress().phase).toBe('done');
  });

  // BUG (coresense, src/main/transport/ble.ts scan()): 'scanning' is announced
  // before noble.startScanning() is called, and when startScanning fails the
  // error goes back to the caller without anything announcing the state that
  // replaces it (the 10 s stop timer is only armed on success). The panel is
  // left on "scanning" for good. Right behaviour: answer 503 and go back to
  // 'idle'.
  test.fails('a scan the adapter refuses releases "scanning"', async ({ radio }) => {
    const app = await startBleApp(radio);
    fakeNoble.refuseScan = new Error('scan refused');

    const res = await app.settle(app.post('/api/transport/scan'), 20_000);

    expect(res).toEqual({ status: 503, body: { error: 'scan refused' } });
    expect(await app.transportState()).toEqual({ state: 'idle' });
  });
});

describe('the Bluetooth adapter turning off and on', () => {
  const test = mockRadioTest(PROFILES[0]);

  test('turning off while connected drops the link; it reconnects when Bluetooth is back', async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const app = await startBleApp(radio);
    await app.connectAndSync();
    radio.frameLog.mark('connected');
    const before = app.states.length;

    fakeNoble.setAdapterState('poweredOff');
    await app.advance(100);

    expect(app.states.slice(before)).toEqual([{ state: 'idle', deviceId: 'radio-1' }]);
    expect(await app.transportState()).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress().phase).toBe('idle');

    // The reconnect loop's attempt waits for the adapter: "connecting", with no
    // GATT connect tried and no error while Bluetooth is off.
    await app.advance(120_000);
    expect(app.states.slice(before)).toEqual([
      { state: 'idle', deviceId: 'radio-1' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
    ]);
    expect(app.peripheral.calls.connect).toBe(1);
    expect(app.errors).toEqual([]);

    fakeNoble.setAdapterState('poweredOn');
    await app.advance(10_000);

    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress().phase).toBe('done');
    expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: 'mark' });
    expect(
      stateHolder()
        .getContacts()
        .map((c) => c.name),
    ).toEqual(['Alice']);
  });

  test('turning off mid-scan leaves "scanning" until the scan window closes', async ({ radio }) => {
    const app = await startBleApp(radio);
    await app.settle(app.post('/api/transport/scan'), 1_000);

    fakeNoble.setAdapterState('poweredOff');
    await app.advance(1_000);
    expect(await app.transportState()).toEqual({ state: 'scanning' });
    await app.advance(9_000);

    expect(app.states).toEqual([{ state: 'scanning' }, { state: 'idle' }]);
    expect(await app.transportState()).toEqual({ state: 'idle' });

    fakeNoble.setAdapterState('poweredOn');
    const results = captureBus('scanResults');
    const res = await app.settle(app.post('/api/transport/scan'), 1_000);
    expect(res.status).toBe(200);
    expect(results.last()).toEqual([expect.objectContaining({ id: 'radio-1' })]);
  });

  // BUG (coresense, src/main/transport/ble.ts waitForPoweredOn()): it settles
  // only on 'poweredOn' (or rejects on 'unsupported'/'unauthorized'), so with
  // Bluetooth switched off a scan or a connect waits for the user to turn it
  // back on. The request never answers and a connect shows "connecting" the
  // whole time. Right behaviour: answer 503 saying Bluetooth is off (and leave
  // the state 'idle'). noble's own startScanning fails at once in that state.
  test.fails('scanning with Bluetooth off answers instead of waiting for it', async ({ radio }) => {
    const app = await startBleApp(radio);
    fakeNoble.setAdapterState('poweredOff');

    const res = track(app.post('/api/transport/scan'));
    await app.advance(60_000);

    expect(res.settled).toBe(true);
    expect(res.value?.status).toBe(503);
    expect(await app.transportState()).toEqual({ state: 'idle' });
  });

  test.fails('connecting with Bluetooth off answers instead of waiting for it', async ({ radio }) => {
    const app = await startBleApp(radio);
    fakeNoble.setAdapterState('poweredOff');

    const res = track(app.connect());
    await app.advance(60_000);

    expect(res.settled).toBe(true);
    expect(res.value?.status).toBe(503);
    expect(await app.transportState()).toEqual({ state: 'idle' });
  });
});
