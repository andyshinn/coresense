import { Buffer } from 'node:buffer';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { MeshCoreSession, type Models, type Ports } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import type { BridgeClient } from '../../src/main/bridge/hub';
import { BridgeHub } from '../../src/main/bridge/hub';
import { emit } from '../../src/main/events/bus';
import { transportManager } from '../../src/main/transport/manager';
import type { ITransport } from '../../src/main/transport/types';
import { announceTransportState } from './mock-radio';
import { tapPacketBus } from './packet-tap';
import { deferTeardown } from './teardown';

type InProcessTransport = MockRadioFixtures['transport'];

// Support for driving coresense's TCP bridge (src/main/bridge) against a mock
// radio.
//
// Why in-memory clients rather than real sockets: the mock-radio suites run on
// Vitest fake timers, and socket I/O is not a timer — `advanceTimersByTimeAsync`
// neither waits for bytes to cross a loopback socket nor lets the test decide
// how a client's writes interleave with the radio's replies. A `BridgeClient`
// is only `send`/`close`, and everything tcp.ts adds on top of it (the
// `<`/`>` + u16 length framing, connect → hub.add, close → hub.remove) is
// covered on its own, on real time, by tests/integration/bridge/tcp.test.ts.
// So these clients plug straight into the hub, and each crossing (client →
// hub, hub → client) is a queued microtask, as a socket read is never
// synchronous with the write that caused it.

type Frame = Uint8Array;

/** The device id the mock link's state changes are announced under. */
const MOCK_DEVICE_ID = 'mock-radio';

/** Wire a mock radio's transport the way production wires a radio for the
 *  bridge: its frames go on the packet bus before the app's session sees them
 *  (tapPacketBus — the hub fans them out to its clients from there), its link
 *  state changes are announced on the bus (announceTransportState — the hub
 *  resets its inbox replay when the radio comes back), and it is installed as
 *  transportManager's active transport, whose `sendBytes` is the hub's send
 *  path. The hub and the app's session then share the one link, as they share
 *  a BLE link in the app.
 *
 *  The in-process link starts out 'connected' without announcing it, and
 *  registering a state callback replays nothing, so the current state is
 *  announced here once, as a transport announces its connect — the hub's
 *  `radioConnected` then tracks every edge, not just the first reconnect.
 *
 *  Call after bridgeHub() (so the hub hears that announcement) and before
 *  connectApp() (both taps wrap the callback the session registers), and pass
 *  the same transport to connectApp(). */
export function tapRadio(transport: InProcessTransport): InProcessTransport {
  tapPacketBus(transport);
  announceTransportState(transport, MOCK_DEVICE_ID);
  const radio: ITransport = {
    type: 'ble',
    libTransport: transport,
    sendBytes: (bytes) => transport.send(bytes),
    connect: async () => {
      /* the mock link is opened by the fixture, and reopened with reconnect() */
    },
    disconnect: () => transport.close(),
  };
  transportManager.setTransport(radio);
  emit.transportState(transport.getState(), MOCK_DEVICE_ID);
  return transport;
}

/** A bridge hub as startBridge() builds it, minus the listeners. Create it
 *  before tapRadio() and connectApp() — in the app the bridge is up before the
 *  radio connects, so it hears the connect and sees the handshake's own
 *  message drain. */
export function bridgeHub(): BridgeHub {
  const hub = new BridgeHub();
  deferTeardown(() => hub.close());
  return hub;
}

/** One external client attached to the hub, seen from the client's side: a
 *  `Ports.Transport` a MeshCoreSession can run over, plus a log of every frame
 *  the hub sent it. */
export interface BridgeLink extends Ports.Transport {
  readonly client: BridgeClient;
  /** Every frame the hub sent this client, in order. */
  readonly received: Buffer[];
  /** Frames received with this response/push code. */
  receivedOf(code: number): Buffer[];
  /** Hand `frame` to the hub now, synchronously — for a test scripting a raw
   *  client frame by frame (`send` crosses on a microtask, like a socket). */
  write(frame: Uint8Array | number[]): void;
  /** The client hangs up, as a TCP socket closing: the hub drops it. */
  disconnect(): void;
  /** True once the client hung up or the hub closed it. */
  readonly closed: boolean;
}

let nextClient = 0;

/** Attach an in-memory client to `hub`, as tcp.ts does for an accepted socket.
 *  Clients on the same `remoteIp` that announce the same APP_START name share
 *  an inbox identity (see bridge/identity.ts), so give concurrent clients
 *  distinct IPs unless the test is about that. */
export function attachBridgeClient(hub: BridgeHub, opts: { remoteIp?: string } = {}): BridgeLink {
  nextClient += 1;
  const remoteIp = opts.remoteIp ?? `10.0.0.${nextClient}`;
  const received: Buffer[] = [];
  let dataCb: ((chunk: Frame) => void) | undefined;
  let stateCb: ((s: Models.TransportState) => void) | undefined;
  let closed = false;

  const hangUp = () => {
    if (closed) return;
    closed = true;
    stateCb?.('idle');
  };

  const client: BridgeClient = {
    id: `mem-${nextClient}`,
    kind: 'tcp',
    remoteAddr: `${remoteIp}:${40_000 + nextClient}`,
    remoteIp,
    send(payload) {
      if (closed) return;
      const copy = Buffer.from(payload);
      received.push(copy);
      queueMicrotask(() => {
        if (!closed) dataCb?.(Uint8Array.from(copy));
      });
    },
    close() {
      hangUp();
    },
  };
  hub.add(client);

  return {
    client,
    received,
    receivedOf: (code) => received.filter((f) => f[0] === code),
    get closed() {
      return closed;
    },
    write(frame) {
      if (closed) throw new Error('bridge client: not connected');
      hub.handleClientFrame(client, Buffer.from(frame));
    },
    disconnect() {
      if (closed) return;
      hangUp();
      hub.remove(client);
    },
    async send(bytes) {
      if (closed) throw new Error('bridge client: not connected');
      const frame = Buffer.from(bytes);
      queueMicrotask(() => {
        if (!closed) hub.handleClientFrame(client, frame);
      });
    },
    onData(cb) {
      dataCb = cb;
    },
    onStateChange(cb) {
      stateCb = cb;
    },
    getState: () => (closed ? 'idle' : 'connected'),
  };
}

export interface BridgeSession {
  link: BridgeLink;
  session: MeshCoreSession;
}

/** A real meshcore-ts client (what a phone app on the bridge amounts to) on a
 *  fresh bridge connection, through its connect handshake. */
export async function connectBridgeSession(
  hub: BridgeHub,
  opts: { appName?: string; remoteIp?: string; settleMs?: number } = {},
): Promise<BridgeSession> {
  const link = attachBridgeClient(hub, { remoteIp: opts.remoteIp });
  const session = new MeshCoreSession({ transport: link, appName: opts.appName ?? 'bridge-client' });
  session.start();
  deferTeardown(() => session.stop());
  await vi.advanceTimersByTimeAsync(opts.settleMs ?? 5_000);
  return { link, session };
}
