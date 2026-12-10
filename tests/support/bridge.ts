import { Buffer } from 'node:buffer';
import type { MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { MeshCoreSession, type Models, type Ports, Protocol } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import type { BridgeClient } from '../../src/main/bridge/hub';
import { BridgeHub } from '../../src/main/bridge/hub';
import { emit } from '../../src/main/events/bus';
import { transportManager } from '../../src/main/transport/manager';
import { toRawPacket } from '../../src/main/transport/rawPacket';
import type { ITransport } from '../../src/main/transport/types';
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

/** The radio as production wires it: an ITransport whose received frames are
 *  published on the packet bus (where the bridge hub picks them up for its
 *  clients) and then handed to the app's MeshCoreSession, in that order, as
 *  BleTransport.onData does. Its `sendBytes` (the hub's send path) and the
 *  session's own `send` share one link to the radio.
 *
 *  Link state edges are published as bus `transportState`, which is what makes
 *  the hub reset its inbox replay when the radio comes back. */
export class BusTappedRadio implements ITransport, Ports.Transport {
  readonly type = 'ble' as const;
  readonly libTransport: Ports.Transport = this;
  private dataCb?: (chunk: Frame) => void;
  private stateCb?: (s: Models.TransportState) => void;

  constructor(readonly inner: InProcessTransport) {
    inner.onData((chunk) => {
      const frame = Buffer.from(chunk);
      const parsed = Protocol.parseCompanionFrame(frame);
      if (parsed) emit.packet(toRawPacket(frame, parsed, { timestamp: Date.now(), transportType: 'ble' }));
      this.dataCb?.(chunk);
    });
    inner.onStateChange((s) => {
      transportManager.setState(s, 'mock-radio');
      emit.transportState(s, 'mock-radio');
      this.stateCb?.(s);
    });
  }

  send(bytes: Frame): Promise<void> {
    return this.inner.send(bytes);
  }
  onData(cb: (chunk: Frame) => void): void {
    this.dataCb = cb;
  }
  onStateChange(cb: (s: Models.TransportState) => void): void {
    this.stateCb = cb;
  }
  getState(): Models.TransportState {
    return this.inner.getState();
  }
  async sendBytes(bytes: Buffer): Promise<void> {
    await this.inner.send(bytes);
  }
  async connect(): Promise<void> {
    /* the mock link is opened by the fixture, and reopened with inner.reconnect() */
  }
  async disconnect(): Promise<void> {
    await this.inner.close();
  }
}

/** Install `transport` as coresense's active radio (the hub writes through
 *  transportManager.getTransport()) with its frames tapped onto the bus. Pass
 *  the result to connectApp(). */
export function tapRadio(transport: InProcessTransport): BusTappedRadio {
  const radio = new BusTappedRadio(transport);
  transportManager.setTransport(radio);
  return radio;
}

/** A bridge hub as startBridge() builds it, minus the listeners. Create it
 *  before connectApp() — in the app the bridge is up before the radio connects,
 *  so it sees the handshake's own message drain. */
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
