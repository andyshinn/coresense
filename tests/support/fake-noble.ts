// A fake `@stoprocent/noble` that puts a mock radio behind coresense's real
// BleTransport. Writes to the RX characteristic go into the radio's in-process
// transport; the radio's frames come back as TX notifications.
//
// Use it from a test file with
//
//   vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));
//
// and import `fakeNoble` from this module for the switches.
//
// What it copies from noble 2.8.0 and its macOS binding (the platform the app
// ships on), because BleTransport depends on each:
//  - `state` and `stateChange`. Leaving 'poweredOn' runs noble's
//    `_cleanupPeriperals()` (lib/noble.js:100-140): a connected peripheral gets
//    'disconnect' (reason 'cleanup'), a connecting one gets its connect
//    callback with Error('cleanup'), and `_peripherals` is emptied.
//  - `startScanning`'s callback fires on 'scanStart', or at once with an error
//    when the adapter is not poweredOn (lib/noble.js:192-223). Discovering a
//    peripheral adds it to `_peripherals`, the private map findPeripheral reads.
//  - `peripheral.disconnect(cb)` hangs `cb` on the next 'disconnect' event
//    (lib/peripheral.js). The macOS binding forgets a peripheral when its link
//    goes down or a connect fails, and `disconnect` of a peripheral it has
//    forgotten does nothing (lib/mac/src/ble_manager.mm:195-215), so then no
//    'disconnect' event ever comes. `switches.disconnects` models that.
//  - `startScanning` with service UUIDs only discovers peripherals that
//    advertise one of them (CoreBluetooth filters by service), and
//    `discoverSomeServicesAndCharacteristics` returns only what was asked for,
//    failing with noble's 'Could not find all requested services' otherwise.
//  - `characteristic.write(data, withoutResponse, cb)` keeps one pending
//    callback per characteristic (noble's onceExclusive('write')). On macOS a
//    write WITH response (withoutResponse=false, what BleTransport passes)
//    calls back on the device's GATT acknowledgement
//    (didWriteValueForCharacteristic); one WITHOUT response calls back as soon
//    as it is queued; and a write to a peripheral the binding has forgotten
//    never calls back (lib/mac/src/ble_manager.mm:331-350).
//  - `subscribe(cb)` calls back once; data arrives as
//    `emit('data', buffer, true)`.
//
// No source under src/ is imported here: test files import this module from
// inside a vi.mock factory.

import { EventEmitter } from 'node:events';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';

type MockRadio = MockRadioFixtures['radio'];
type InProcessLink = ReturnType<MockRadio['connectInProcess']>;

/** noble's id form for a UUID: lowercase, no dashes. */
const uuid = (u: string) => u.toLowerCase().replace(/-/g, '');
export const SERVICE_UUID = uuid('6e400001-b5a3-f393-e0a9-e50e24dcca9e');
export const RX_UUID = uuid('6e400002-b5a3-f393-e0a9-e50e24dcca9e');
export const TX_UUID = uuid('6e400003-b5a3-f393-e0a9-e50e24dcca9e');

/** What one GATT step does: answer, never call back, or fail. */
export type GattStep = 'ok' | 'hang' | Error;

type NodeCallback = (err?: Error | null) => void;

/** How long a fake GATT operation takes, in fake-timer ms. Small but non-zero
 *  so a test can catch the app between steps. */
const GATT_LATENCY_MS = 20;
/** How long after a scan starts a powered radio is seen advertising, and how
 *  often it is seen again while the scan runs. */
const ADVERTISE_AFTER_MS = 100;
const ADVERTISE_EVERY_MS = 1_000;

/** noble's NobleEventEmitter: `onceExclusive` keeps at most one pending
 *  callback per event, dropping the previous one. */
class NobleEmitter extends EventEmitter {
  private readonly exclusive = new Map<string, (...args: unknown[]) => void>();

  protected onceExclusive<A extends unknown[]>(event: string, cb: (...args: A) => void): void {
    const prev = this.exclusive.get(event);
    if (prev) this.removeListener(event, prev);
    const wrapped = (...args: unknown[]) => {
      this.exclusive.delete(event);
      cb(...(args as A));
    };
    this.exclusive.set(event, wrapped);
    this.once(event, wrapped);
  }
}

export class FakeCharacteristic extends NobleEmitter {
  constructor(
    private readonly peripheral: FakePeripheral,
    readonly uuid: string,
  ) {
    super();
  }

  write(data: Buffer | Uint8Array, withoutResponse: boolean, cb?: NodeCallback): void {
    if (cb) this.onceExclusive('write', (err?: Error | null) => cb(err ?? null));
    this.peripheral.onWrite(this, Buffer.from(data), withoutResponse);
  }

  subscribe(cb?: NodeCallback): void {
    this.peripheral.onSubscribe(this, cb);
  }
}

export interface PeripheralSwitches {
  /** peripheral.connect */
  connect: GattStep;
  /** discoverSomeServicesAndCharacteristics */
  discover: GattStep;
  /** The TX characteristic's subscribe */
  subscribe: GattStep;
  /** Every RX write from now on. 'hang' is a link that died without the OS
   *  noticing: the radio gets nothing and the GATT acknowledgement never comes,
   *  so a write with response never calls back. */
  write: GattStep;
  /** Whether `peripheral.disconnect()` gets its 'disconnect' event.
   *  'when-linked' (macOS): only while the binding still holds a link or a
   *  pending connect for it (state 'connecting', 'connected' or
   *  'disconnecting'). 'always' and 'never' force it either way. */
  disconnects: 'when-linked' | 'always' | 'never';
  /** Whether the radio advertises, i.e. a scan finds it. */
  advertising: boolean;
}

export class FakePeripheral extends NobleEmitter {
  readonly id: string;
  readonly uuid: string;
  readonly address: string;
  readonly advertisement: { localName: string; serviceUuids: string[] };
  rssi = -60;
  state: 'disconnected' | 'connecting' | 'connected' | 'disconnecting' | 'error' = 'disconnected';
  services: Array<{ uuid: string; characteristics: FakeCharacteristic[] }> | null = null;
  readonly switches: PeripheralSwitches = {
    connect: 'ok',
    discover: 'ok',
    subscribe: 'ok',
    write: 'ok',
    disconnects: 'when-linked',
    advertising: true,
  };
  /** The current link to the mock radio, while one is up. Its `faults` act on
   *  the companion protocol under the BLE layer. */
  link: InProcessLink | null = null;
  /** Every connect() call, every write the app attempted (whatever happened to
   *  it) and whether it asked for a response, and every disconnect() call. */
  readonly calls = { connect: 0, disconnect: 0, writes: [] as Buffer[], withoutResponse: [] as boolean[] };
  /** Called with each frame just before it is notified to the app, so a test
   *  can drop the link at an exact point in the radio's output. */
  onNotify: ((frame: Uint8Array) => void) | null = null;
  private tx: FakeCharacteristic | null = null;
  private notifying = false;

  constructor(
    readonly radio: MockRadio,
    opts: { id: string; name: string },
  ) {
    super();
    this.id = opts.id;
    this.uuid = opts.id;
    this.address = opts.id;
    this.advertisement = { localName: opts.name, serviceUuids: [SERVICE_UUID] };
  }

  /** Set switches; returns this for chaining. */
  set(switches: Partial<PeripheralSwitches>): this {
    Object.assign(this.switches, switches);
    return this;
  }

  /** The switches back to a healthy radio. */
  heal(): this {
    return this.set({ connect: 'ok', discover: 'ok', subscribe: 'ok', write: 'ok', disconnects: 'when-linked' });
  }

  connect(cb?: NodeCallback): void {
    this.calls.connect += 1;
    if (cb) this.onceExclusive('connect', cb);
    if (this.state === 'connected') {
      this.emit('connect', new Error('Peripheral already connected'));
      return;
    }
    if (this.state === 'connecting') return;
    this.state = 'connecting';
    const step = this.switches.connect;
    if (step === 'hang') return;
    setTimeout(() => {
      if (this.state !== 'connecting') return;
      if (step instanceof Error) {
        this.state = 'error';
        this.emit('connect', step);
        return;
      }
      this.state = 'connected';
      this.openLink();
      this.emit('connect', null);
    }, GATT_LATENCY_MS);
  }

  discoverSomeServicesAndCharacteristics(
    services: string[],
    chars: string[],
    cb: (err: Error | string | null, services: unknown, chars: FakeCharacteristic[] | null) => void,
  ): void {
    const step = this.switches.discover;
    if (step === 'hang') return;
    setTimeout(() => {
      if (step instanceof Error) return cb(step, null, null);
      // noble's own wording (lib/peripheral.js) when a requested service is absent.
      if (services.some((u) => u !== SERVICE_UUID)) return cb('Could not find all requested services', null, null);
      const rx = new FakeCharacteristic(this, RX_UUID);
      const tx = new FakeCharacteristic(this, TX_UUID);
      const found = [rx, tx].filter((c) => chars.length === 0 || chars.includes(c.uuid));
      this.tx = found.includes(tx) ? tx : null;
      this.notifying = false;
      this.services = [{ uuid: SERVICE_UUID, characteristics: found }];
      cb(null, this.services, found);
    }, GATT_LATENCY_MS);
  }

  disconnect(cb?: NodeCallback): void {
    this.calls.disconnect += 1;
    if (cb) this.onceExclusive('disconnect', () => cb(null));
    const linked = this.state === 'connected' || this.state === 'connecting' || this.state === 'disconnecting';
    const answers = this.switches.disconnects === 'always' || (this.switches.disconnects === 'when-linked' && linked);
    if (linked) this.state = 'disconnecting';
    this.closeLink();
    if (!answers) return;
    setTimeout(() => this.dropped('local'), GATT_LATENCY_MS);
  }

  /** The link went down on its own (out of range, radio rebooted, supervision
   *  timeout) and the OS noticed: noble emits 'disconnect'. */
  drop(reason = 'connection timeout'): void {
    this.closeLink();
    this.dropped(reason);
  }

  /** noble's `_onDisconnect`. */
  dropped(reason: string): void {
    this.state = 'disconnected';
    this.notifying = false;
    this.emit('disconnect', reason);
  }

  // ---- called by FakeCharacteristic ----

  onWrite(c: FakeCharacteristic, bytes: Buffer, withoutResponse: boolean): void {
    this.calls.writes.push(bytes);
    this.calls.withoutResponse.push(withoutResponse);
    // The binding has forgotten a peripheral whose link is down: nothing is
    // written and nothing ever calls back.
    const link = this.link;
    if (!link || this.state !== 'connected') return;
    const step = this.switches.write;
    if (step === 'ok') {
      // The bytes are on the air. The radio's answer is the companion
      // protocol's business, independent of the GATT acknowledgement below.
      setTimeout(() => {
        if (this.link === link) link.send(bytes).catch(() => undefined);
      }, 0);
    }
    if (withoutResponse) {
      // Queued locally: called back at once, whether or not it ever arrives.
      setTimeout(() => c.emit('write', null), 0);
      return;
    }
    if (step === 'hang') return;
    setTimeout(() => c.emit('write', step instanceof Error ? step : null), 0);
  }

  onSubscribe(c: FakeCharacteristic, cb?: NodeCallback): void {
    if (c.uuid !== TX_UUID) {
      cb?.(new Error('characteristic does not notify'));
      return;
    }
    const step = this.switches.subscribe;
    if (step === 'hang') return;
    setTimeout(() => {
      if (step instanceof Error) return cb?.(step);
      this.notifying = true;
      cb?.(null);
    }, GATT_LATENCY_MS);
  }

  private openLink(): void {
    const link = this.radio.connectInProcess();
    this.link = link;
    link.onData((frame) => {
      // Before subscribe completes the radio's notifications go nowhere.
      if (this.link !== link || !this.notifying) return;
      this.onNotify?.(frame);
      if (this.link !== link) return;
      this.tx?.emit('data', Buffer.from(frame), true);
    });
    link.onStateChange((s) => {
      // The radio closed it (radio.stop(), a reboot, faults.disconnect()).
      if (s !== 'connected' && this.link === link) {
        this.link = null;
        this.dropped('remote');
      }
    });
  }

  private closeLink(): void {
    const link = this.link;
    this.link = null;
    if (link) void link.close();
  }
}

export class FakeNoble extends EventEmitter {
  state: 'unknown' | 'poweredOn' | 'poweredOff' | 'unauthorized' | 'unsupported' = 'poweredOn';
  /** noble's private peripheral map; BleTransport.findPeripheral reads it. */
  _peripherals = new Map<string, FakePeripheral>();
  /** Every radio in range, advertising or not. */
  readonly radios = new Map<string, FakePeripheral>();
  scanning = false;
  readonly calls = { startScanning: 0, stopScanning: 0, stop: 0 };
  /** The service UUIDs the running scan filters on (empty: none). */
  private scanFilter: string[] = [];
  private advertiseTimer: NodeJS.Timeout | null = null;

  /** A fresh adapter: no radios, no listeners. Call before building a
   *  BleTransport (it subscribes to 'discover' in its constructor). */
  reset(): void {
    this.removeAllListeners();
    this._peripherals.clear();
    this.radios.clear();
    this.state = 'poweredOn';
    this.scanning = false;
    this.scanFilter = [];
    this.calls.startScanning = 0;
    this.calls.stopScanning = 0;
    this.calls.stop = 0;
    if (this.advertiseTimer) clearTimeout(this.advertiseTimer);
    this.advertiseTimer = null;
  }

  /** Put a mock radio in range as a MeshCore BLE peripheral. */
  addRadio(radio: MockRadio, opts: { id?: string; name?: string } = {}): FakePeripheral {
    const p = new FakePeripheral(radio, { id: opts.id ?? 'radio-1', name: opts.name ?? 'MeshCore-Base' });
    this.radios.set(p.id, p);
    return p;
  }

  startScanning(uuids: string[] | undefined, _allowDuplicates: boolean, cb?: (err: Error | null) => void): void {
    this.calls.startScanning += 1;
    if (this.state !== 'poweredOn') {
      cb?.(new Error(`Could not start scanning, state is ${this.state} (not poweredOn)`));
      return;
    }
    // While poweredOn noble cannot fail a scan: its callback waits for
    // 'scanStart' (lib/noble.js:192-223).
    this.scanFilter = uuids ?? [];
    queueMicrotask(() => {
      this.scanning = true;
      cb?.(null);
      this.scheduleAdverts();
    });
  }

  stopScanning(cb?: () => void): void {
    this.calls.stopScanning += 1;
    this.scanning = false;
    if (this.advertiseTimer) clearTimeout(this.advertiseTimer);
    this.advertiseTimer = null;
    if (cb) queueMicrotask(cb);
  }

  stop(): void {
    this.calls.stop += 1;
  }

  /** The adapter turned off or on (the user toggled Bluetooth). */
  setAdapterState(state: FakeNoble['state']): void {
    if (state !== 'poweredOn' && this.state === 'poweredOn') {
      // noble's _cleanupPeriperals().
      for (const p of this._peripherals.values()) {
        if (p.state === 'connecting') {
          p.state = 'error';
          p.emit('connect', new Error('cleanup'));
        } else if (p.state === 'connected' || p.state === 'disconnecting') {
          p.drop('cleanup');
        }
      }
      this._peripherals.clear();
      this.scanning = false;
      if (this.advertiseTimer) clearTimeout(this.advertiseTimer);
      this.advertiseTimer = null;
    }
    this.state = state;
    this.emit('stateChange', state);
  }

  /** While scanning, every advertising radio is discovered shortly after the
   *  scan starts, and again every few seconds. */
  private scheduleAdverts(delay = ADVERTISE_AFTER_MS): void {
    if (this.advertiseTimer) clearTimeout(this.advertiseTimer);
    this.advertiseTimer = setTimeout(() => {
      this.advertiseTimer = null;
      if (!this.scanning || this.state !== 'poweredOn') return;
      for (const p of this.radios.values()) {
        if (!p.switches.advertising || p.state === 'connected') continue;
        const filter = this.scanFilter;
        if (filter.length > 0 && !p.advertisement.serviceUuids.some((u) => filter.includes(u))) continue;
        this._peripherals.set(p.id, p);
        this.emit('discover', p);
      }
      if (this.scanning) this.scheduleAdverts(ADVERTISE_EVERY_MS);
    }, delay);
  }
}

/** The single fake adapter every test file's vi.mock hands BleTransport. */
export const fakeNoble = new FakeNoble();
