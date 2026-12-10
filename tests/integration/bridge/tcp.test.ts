import { Buffer } from 'node:buffer';
import { connect, type Socket } from 'node:net';
import { Protocol, Transports } from '@andyshinn/meshcore-ts';
import { describe, expect, it, vi } from 'vitest';
import { type BridgeHandle, startBridge } from '../../../src/main/bridge';
import { DIR_CLIENT_TO_RADIO, encodeFrame } from '../../../src/main/bridge/framing';
import { bus, emit } from '../../../src/main/events/bus';
import { transportManager } from '../../../src/main/transport/manager';
import { toRawPacket } from '../../../src/main/transport/rawPacket';
import { FakeTransport } from '../../support/fake-transport';
import { deferTeardown } from '../../support/teardown';

// The bridge's TCP listener (bridge/tcp.ts) on a real socket: framing in both
// directions, and the socket lifecycle feeding the hub. Real time and port 0
// on loopback, so nothing here depends on fake timers or a fixed port; every
// wait is for an observable event (vi.waitFor), not a sleep. The radio is a
// FakeTransport: what the hub forwards lands in `radio.sent`, and frames "from
// the radio" are put on the packet bus as a transport would.
//
// What the bridge does with those frames against a live radio is covered by
// tests/integration/mock-radio/bridge.test.ts.

const { CMD, RESP } = Protocol;

async function bridge(): Promise<{ handle: BridgeHandle; radio: FakeTransport; port: number }> {
  const radio = new FakeTransport();
  transportManager.setTransport(radio);
  const handle = await startBridge({ tcpPort: 0, bindAddress: '127.0.0.1', enableTcp: true });
  deferTeardown(() => handle.close());
  if (handle.tcpPort === null) throw new Error('bridge did not listen');
  return { handle, radio, port: handle.tcpPort };
}

/** A frame from the radio, published as a transport publishes it. */
function fromRadio(bytes: number[]) {
  const frame = Buffer.from(bytes);
  const parsed = Protocol.parseCompanionFrame(frame);
  if (!parsed) throw new Error('unparseable frame');
  emit.packet(toRawPacket(frame, parsed, { timestamp: Date.now(), transportType: 'ble' }));
}

/** 'done' if `p` settles within `ms` of real time (default a second), else
 *  'timed out'. */
function withDeadline(p: Promise<unknown>, ms = 1_000): Promise<'done' | 'timed out'> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), ms);
  });
  return Promise.race([p.then(() => 'done' as const), deadline]).finally(() => clearTimeout(timer));
}

/** A raw socket to the bridge that records everything it receives. */
async function rawClient(port: number): Promise<{ socket: Socket; received: () => Buffer }> {
  const socket = connect(port, '127.0.0.1');
  deferTeardown(() => {
    socket.destroy();
  });
  const chunks: Buffer[] = [];
  socket.on('data', (c: Buffer) => chunks.push(c));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return { socket, received: () => Buffer.concat(chunks) };
}

describe('bridge TCP listener', () => {
  it('a meshcore-ts TCP client’s command reaches the radio and the radio’s reply reaches the client', async () => {
    const { handle, radio, port } = await bridge();
    const client = Transports.createTcp({ host: '127.0.0.1', port });
    deferTeardown(() => client.close());
    const received: number[][] = [];
    client.onData((chunk) => received.push([...chunk]));
    await client.connect();
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(1));

    await client.send(Uint8Array.from([CMD.DEVICE_QUERY, 3]));
    await vi.waitFor(() => expect(radio.sent.map((b) => [...b])).toEqual([[CMD.DEVICE_QUERY, 3]]));
    fromRadio([RESP.CURR_TIME, 0x10, 0x20, 0x30, 0x40]);

    await vi.waitFor(() => expect(received).toEqual([[RESP.CURR_TIME, 0x10, 0x20, 0x30, 0x40]]));
  });

  // Whether the loopback stack hands the listener these writes as one read or
  // several is up to the OS, so this checks the end-to-end result, not that
  // tcp.ts keeps decoder state across reads: chunk-boundary reassembly is
  // FrameDecoder's, covered deterministically in
  // tests/unit/main/bridge/framing.test.ts.
  it('frames written together, after junk, or a byte at a time all reach the radio whole and in order', async () => {
    const { radio, port } = await bridge();
    const { socket } = await rawClient(port);

    const a = encodeFrame(DIR_CLIENT_TO_RADIO, Buffer.from([CMD.GET_DEVICE_TIME]));
    const b = encodeFrame(DIR_CLIENT_TO_RADIO, Buffer.from([CMD.DEVICE_QUERY, 3]));
    const c = encodeFrame(DIR_CLIENT_TO_RADIO, Buffer.from([CMD.GET_CONTACTS]));
    // Junk before a frame is skipped until a client→radio direction byte.
    socket.write(Buffer.concat([Buffer.from([0x00, 0x3e]), a, b]));
    for (const byte of c) socket.write(Buffer.from([byte]));

    await vi.waitFor(() =>
      expect(radio.sent.map((f) => [...f])).toEqual([[CMD.GET_DEVICE_TIME], [CMD.DEVICE_QUERY, 3], [CMD.GET_CONTACTS]]),
    );
  });

  it('a radio frame is sent to every connected client, framed radio→client', async () => {
    const { handle, port } = await bridge();
    const one = await rawClient(port);
    const two = await rawClient(port);
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(2));

    fromRadio([RESP.CURR_TIME, 1, 2, 3, 4]);

    const expected = Buffer.from([0x3e, 5, 0, RESP.CURR_TIME, 1, 2, 3, 4]);
    await vi.waitFor(() => {
      expect(one.received()).toEqual(expected);
      expect(two.received()).toEqual(expected);
    });
  });

  it('a client that hangs up is dropped from the hub and the others are unaffected', async () => {
    const { handle, port, radio } = await bridge();
    const statusChanges: number[] = [];
    handle.on('statusChanged', () => statusChanges.push(handle.getStatus().tcpClients));
    const leaving = await rawClient(port);
    const staying = await rawClient(port);
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(2));

    leaving.socket.end();
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(1));
    staying.socket.write(encodeFrame(DIR_CLIENT_TO_RADIO, Buffer.from([CMD.GET_DEVICE_TIME])));

    await vi.waitFor(() => expect(radio.sent.map((f) => [...f])).toEqual([[CMD.GET_DEVICE_TIME]]));
    expect(statusChanges).toEqual([1, 2, 1]);
  });

  it('closing the bridge with no client connected completes', async () => {
    const { handle, port } = await bridge();
    const client = await rawClient(port);
    client.socket.end();
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(0));

    await expect(withDeadline(handle.close())).resolves.toBe('done');
  });

  /** A bridge with one raw client connected and counted by the hub. */
  async function bridgeWithClient() {
    const { handle, port } = await bridge();
    const client = await rawClient(port);
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(1));
    return { handle, client };
  }

  it('a connected client is counted by the bridge and its socket stays open', async () => {
    const { handle, client } = await bridgeWithClient();

    expect(handle.getStatus().tcpClients).toBe(1);
    expect(client.socket.readyState).toBe('open');
  });

  // BridgeHandle.close() (bridge/index.ts) used to await tcp.close() —
  // net.Server#close, whose callback waits for every open connection to end —
  // BEFORE hub.close(), which is what ends the client sockets. With a client
  // connected it never resolved, and quitting with a bridge client attached
  // skipped the holder / settings flushes and closeDb() that follow. It now
  // closes the hub's clients first, then waits for the server; the client is
  // told why and hung up on.
  it('closing the bridge with a client connected completes, telling the client why', async () => {
    const { handle, client } = await bridgeWithClient();
    const ended = new Promise<void>((resolve) => client.socket.once('end', resolve));

    const closed = await withDeadline(handle.close());
    const hungUp = await withDeadline(ended);

    expect({ closed, hungUp, said: client.received().toString() }).toEqual({
      closed: 'done',
      hungUp: 'done',
      said: '# bridge shutting down\n',
    });
  });

  it('closing the bridge completes even when a client never finishes its side of the connection', async () => {
    const { handle } = await bridge();
    // allowHalfOpen: the client keeps its side open after the bridge's FIN,
    // so the connection only ends if the bridge destroys it.
    const socket = connect({ port: handle.tcpPort ?? 0, host: '127.0.0.1', allowHalfOpen: true });
    deferTeardown(() => {
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    await vi.waitFor(() => expect(handle.getStatus().tcpClients).toBe(1));
    const hungUp = new Promise<void>((resolve) => socket.once('end', resolve));
    socket.resume();

    await expect(withDeadline(handle.close(), 5_000)).resolves.toBe('done');
    await expect(withDeadline(hungUp)).resolves.toBe('done');
    expect(handle.getStatus().tcpClients).toBe(0);
  });

  it('a port already in use leaves the bridge without a listener and says so', async () => {
    const { port } = await bridge();
    const errors: string[] = [];
    bus.on('errorMessage', (msg: string) => errors.push(msg));

    const second = await startBridge({ tcpPort: port, bindAddress: '127.0.0.1', enableTcp: true });
    deferTeardown(() => second.close());

    expect(second.tcpPort).toBeNull();
    expect(second.getStatus().tcpPort).toBeNull();
    expect(errors).toEqual([expect.stringMatching(/^Bridge: TCP listener failed: .*EADDRINUSE/)]);
  });
});
