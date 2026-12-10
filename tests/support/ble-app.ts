import { vi } from 'vitest';
import { adminSessions } from '../../src/main/bridge/adminSession';
import { setProtocolSession } from '../../src/main/protocol';
import { SessionAdapter } from '../../src/main/protocol/sessionAdapter';
import { stateHolder } from '../../src/main/state/holder';
import { BleTransport } from '../../src/main/transport/ble';
import { transportManager } from '../../src/main/transport/manager';
import type { TransportState } from '../../src/shared/types';
import { json, testRoutes } from './api';
import { captureBus } from './bus';
import { type FakePeripheral, fakeNoble } from './fake-noble';
import type { Mesh } from './mock-radio';
import { bootTestServer } from './server';
import { deferTeardown } from './teardown';

/** One transportState announcement on the bus, as the renderer receives it. */
export interface StateEvent {
  state: TransportState;
  deviceId?: string;
}

export interface BleApp {
  ble: BleTransport;
  adapter: SessionAdapter;
  /** The mock radio, as a BLE peripheral on the fake adapter. */
  peripheral: FakePeripheral;
  /** Every transportState the bus has carried since the app was built. */
  readonly states: StateEvent[];
  /** Every user-facing error message (emit.error) since the app was built. */
  readonly errors: string[];
  advance(ms: number): Promise<void>;
  /** Advance fake time by `ms` (default 10 s), then return the request's answer. */
  settle<T>(request: Promise<T>, ms?: number): Promise<T>;
  /** POST /api/transport/connect for the peripheral, as the BLE panel does.
   *  Returns the pending request; settle it. */
  connect(deviceId?: string): Promise<ApiAnswer>;
  /** Connect and let the handshake finish. Throws unless it answered 200. */
  connectAndSync(): Promise<void>;
  get(path: string): Promise<ApiAnswer>;
  post(path: string, body?: unknown): Promise<ApiAnswer>;
  /** GET /api/transport/state */
  transportState(): Promise<StateEvent>;
  /** Move the wall clock (Date) by `ms` without moving the monotonic clock
   *  BleTransport measures silence on, as an NTP correction would. */
  setWallClock(ms: number): void;
  /** Move the monotonic clock ahead by `ms` without running any timer, as a
   *  main process stalled for that long would see on resuming. */
  stall(ms: number): void;
}

export interface ApiAnswer {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test-side JSON
  body: any;
}

/** Wire coresense's real BLE stack — BleTransport (over the fake noble), a real
 *  SessionAdapter / MeshCoreSession, the real HTTP server's transportState
 *  subscriber (which moves transportManager) and the /api routes — to a mock
 *  radio, exactly as main/index.ts does at launch. Nothing is connected yet:
 *  call `connect()` / `connectAndSync()`.
 *
 *  The test file must mock noble with the fake:
 *    vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));
 */
export async function startBleApp(radio: Mesh['radio'], opts: { id?: string } = {}): Promise<BleApp> {
  // A fresh adapter, and a fresh install's state (see connectApp).
  fakeNoble.reset();
  const holder = stateHolder();
  holder.setChannels([]);
  holder.setContacts([]);
  holder.setOwner(null);

  const peripheral = fakeNoble.addRadio(radio, { id: opts.id });
  await bootTestServer();
  const stateCap = captureBus('transportState');
  const errorCap = captureBus('errorMessage');

  // BleTransport's monotonic clock. The mock-radio fixture fakes Date but not
  // performance, so derive one from fake time: Date.now() less any wall-clock
  // moves (setWallClock), plus any stalls.
  let monoOffset = 0;
  const ble = new BleTransport({ now: () => Date.now() + monoOffset });
  transportManager.setTransport(ble);
  const adapter = new SessionAdapter(ble.libTransport);
  setProtocolSession(adapter);
  adapter.start();

  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  deferTeardown(async () => {
    // A user disconnect: stops the reconnect loop. Let the fake answer it
    // whatever its switches say, or the teardown waits on a 'disconnect' event
    // that never comes.
    peripheral.set({ disconnects: 'always' });
    const done = ble.disconnect().catch(() => undefined);
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1_000);
    await done;
    adapter.stop();
    setProtocolSession(null);
    adminSessions.clearAll();
    fakeNoble.reset();
  });

  const api = testRoutes();
  const answer = async (res: Response): Promise<ApiAnswer> => ({ status: res.status, body: await res.json() });
  const post = async (path: string, body?: unknown) => answer(await api.request(path, json('POST', body ?? {})));
  const get = async (path: string) => answer(await api.request(path));
  const settle = async <T>(request: Promise<T>, ms = 10_000) => {
    await advance(ms);
    return request;
  };
  const connect = (deviceId = peripheral.id) => post('/api/transport/connect', { deviceId });

  return {
    ble,
    adapter,
    peripheral,
    get states() {
      return stateCap.calls.map(([state, deviceId]) => ({ state, deviceId }));
    },
    get errors() {
      return errorCap.values;
    },
    advance,
    settle,
    connect,
    connectAndSync: async () => {
      const res = await settle(connect(), 1_000);
      if (res.status !== 200) throw new Error(`connect → ${res.status} ${JSON.stringify(res.body)}`);
      await advance(5_000);
    },
    get,
    post,
    transportState: async () => (await get('/api/transport/state')).body as StateEvent,
    setWallClock: (ms) => {
      monoOffset -= ms;
      vi.setSystemTime(Date.now() + ms);
    },
    stall: (ms) => {
      monoOffset += ms;
    },
  };
}

/** A request whose answer the test checks while fake time is still moving:
 *  `settled` flips once it answers, and `value` is the answer. */
export interface Tracked<T> {
  readonly settled: boolean;
  readonly value: T | undefined;
  readonly promise: Promise<T>;
}

export function track<T>(promise: Promise<T>): Tracked<T> {
  const t = { settled: false, value: undefined as T | undefined, promise };
  promise.then(
    (v) => {
      t.settled = true;
      t.value = v;
    },
    () => {
      t.settled = true;
    },
  );
  return t;
}

/** `[body, state]` for each stored message in a conversation, oldest first. */
export function rows(key: string): Array<[string, string]> {
  return stateHolder()
    .getMessagesForKey(key)
    .map((m) => [m.body, m.state]);
}
