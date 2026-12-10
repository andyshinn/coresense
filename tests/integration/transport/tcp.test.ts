import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bus } from '../../../src/main/events/bus';
import {
  type NodeSocketLike,
  TCP_CONNECT_TIMEOUT_MS,
  TCP_RECONNECT_BASE_DELAY_MS,
  TCP_WRITE_TIMEOUT_MS,
  TcpTransport,
} from '../../../src/main/transport/tcp';
import type { RawPacket } from '../../../src/shared/types';
import { captureBus } from '../../support/bus';
import { deferTeardown } from '../../support/teardown';

// TcpTransport against a scripted socket: framing, timeouts and the reconnect
// loop, on fake time. The real-socket path (a mock radio's TCP server) is in
// tests/integration/mock-radio/tcp-transport.test.ts.

const DEVICE = 'tcp:192.168.1.50:5000';

/** A node:net Socket double. `destroy()` closes on the next tick, like Node. */
class FakeSocket extends EventEmitter implements NodeSocketLike {
  destroyed = false;
  readonly written: Uint8Array[] = [];
  /** When false, write callbacks are held — the kernel send buffer is full. */
  flushes = true;
  readonly heldCallbacks: Array<() => void> = [];
  /** When set, every write calls back with this error. */
  writeError: Error | null = null;
  noDelay: boolean | undefined;
  keepAlive: boolean | undefined;

  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): boolean {
    this.written.push(Uint8Array.from(bytes));
    if (cb) {
      const err = this.writeError;
      if (err) process.nextTick(() => cb(err));
      else if (this.flushes) process.nextTick(cb);
      else this.heldCallbacks.push(cb);
    }
    return true;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    process.nextTick(() => this.emit('close'));
  }
  setNoDelay(v?: boolean): void {
    this.noDelay = v;
  }
  setKeepAlive(v?: boolean): void {
    this.keepAlive = v;
  }
}

function harness(opts: { random?: () => number } = {}) {
  const sockets: FakeSocket[] = [];
  const dials: Array<{ host: string; port: number }> = [];
  const t = new TcpTransport({
    createSocket: (host, port) => {
      dials.push({ host, port });
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    random: opts.random ?? (() => 0),
  });
  const libStates: string[] = [];
  t.libTransport.onStateChange((s) => libStates.push(s));
  const frames: Uint8Array[] = [];
  t.libTransport.onData((f) => frames.push(f));
  deferTeardown(() => t.disconnect());
  return { t, sockets, dials, libStates, frames, socket: () => sockets.at(-1) as FakeSocket };
}

/** Bus transportState emits and lib state changes, interleaved in the order
 *  they happened. */
function recordOrder(h: ReturnType<typeof harness>) {
  const order: string[] = [];
  bus.on('transportState', (s, id) => order.push(`bus:${s}${id ? `@${id}` : ''}`));
  h.t.libTransport.onStateChange((s) => {
    h.libStates.push(s);
    order.push(`lib:${s}`);
  });
  return order;
}

/** Start connect(), let the dial happen, then accept it. */
async function connected(h: ReturnType<typeof harness>, deviceId = DEVICE) {
  const p = h.t.connect(deviceId);
  await vi.advanceTimersByTimeAsync(0);
  h.socket().emit('connect');
  await p;
}

describe('TcpTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dials the host and port in the device id and announces connecting, then connected', async () => {
    const h = harness();
    const states = captureBus('transportState');

    await connected(h, 'tcp:[fe80::1]:4403');

    expect(h.dials).toEqual([{ host: 'fe80::1', port: 4403 }]);
    expect(states.calls).toEqual([
      ['connecting', 'tcp:[fe80::1]:4403'],
      ['connected', 'tcp:[fe80::1]:4403'],
    ]);
    expect(h.t.libTransport.getState()).toBe('connected');
    expect(h.socket().noDelay).toBe(true);
    expect(h.socket().keepAlive).toBe(true);
  });

  it('refuses a device id that is not a WiFi radio address without dialing', async () => {
    const h = harness();
    await expect(h.t.connect('a4c138f0e1d2')).rejects.toThrow(/Not a WiFi radio address/);
    expect(h.dials).toEqual([]);
  });

  it('serial-frames each command it sends', async () => {
    const h = harness();
    await connected(h);

    await h.t.libTransport.send(Uint8Array.of(0x16, 0x03));

    expect([...h.socket().written[0]]).toEqual([0x3c, 0x02, 0x00, 0x16, 0x03]);
  });

  it('hands the session each frame once it is whole, and puts it on the packet bus as a tcp packet', async () => {
    const h = harness();
    const packets = captureBus('packet');
    await connected(h);

    // One frame split across two reads, then two frames in one read.
    h.socket().emit('data', Uint8Array.of(0x3e, 0x01));
    expect(h.frames).toEqual([]);
    h.socket().emit('data', Uint8Array.of(0x00, 0x00, 0x3e, 0x01, 0x00, 0x00));

    expect(h.frames.map((f) => [...f])).toEqual([[0x00], [0x00]]);
    expect(packets.values.map((p: RawPacket) => [p.transportType, p.kind, p.hex])).toEqual([
      ['tcp', 'companion', '00'],
      ['tcp', 'companion', '00'],
    ]);
  });

  it('rejects a refused connection, reports idle and does not retry it', async () => {
    const h = harness();
    const states = captureBus('transportState');

    const p = h.t.connect(DEVICE);
    const rejected = expect(p).rejects.toThrow(/ECONNREFUSED/);
    await vi.advanceTimersByTimeAsync(0);
    h.socket().emit('error', Object.assign(new Error('connect ECONNREFUSED 192.168.1.50:5000'), { code: 'ECONNREFUSED' }));
    await rejected;
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(states.values).toEqual(['connecting', 'idle']);
    expect(h.dials).toHaveLength(1);
    expect(h.t.libTransport.getState()).toBe('idle');
  });

  it('gives up on a dial that never answers after the connect timeout', async () => {
    const h = harness();
    const p = h.t.connect(DEVICE);
    const rejected = expect(p).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(TCP_CONNECT_TIMEOUT_MS);

    await rejected;
    expect(h.socket().destroyed).toBe(true);
  });

  it('announces a dropped link on the bus before the session hears it, then reconnects', async () => {
    const h = harness();
    await connected(h);
    const order = recordOrder(h);

    h.socket().destroy(); // the radio went away: FIN/RST
    await vi.advanceTimersByTimeAsync(0);

    expect(order).toEqual([`bus:idle@${DEVICE}`, 'lib:idle']);
    expect(h.dials).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS);
    expect(h.dials).toHaveLength(2);
    h.socket().emit('connect');
    await vi.advanceTimersByTimeAsync(0);

    expect(order).toEqual([
      `bus:idle@${DEVICE}`,
      'lib:idle',
      `bus:connecting@${DEVICE}`,
      `bus:connected@${DEVICE}`,
      'lib:connected',
    ]);
  });

  it('backs off between failed reconnects and reports each failure', async () => {
    const h = harness();
    const errors = captureBus('errorMessage');
    await connected(h);

    h.socket().destroy();
    await vi.advanceTimersByTimeAsync(0);

    // Attempt 1 at +3 s is refused; attempt 2 waits 6 s more; attempt 3, 12 s.
    const refuse = () => h.socket().emit('error', new Error('connect ECONNREFUSED'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.dials).toHaveLength(2);
    refuse();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(h.dials).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.dials).toHaveLength(3);
    refuse();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(h.dials).toHaveLength(4);

    expect(errors.values).toHaveLength(2);
    expect(errors.values[0]).toMatch(new RegExp(`Reconnect to ${DEVICE} failed`));
  });

  it('starts the backoff over once a reconnect succeeds', async () => {
    const h = harness();
    await connected(h);
    for (let drop = 0; drop < 2; drop++) {
      h.socket().destroy();
      await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS);
      h.socket().emit('connect');
      await vi.advanceTimersByTimeAsync(0);
    }
    // Both reconnects waited the base delay, not 3 s then 6 s.
    expect(h.dials).toHaveLength(3);
    expect(h.t.libTransport.getState()).toBe('connected');
  });

  it('stays down after the user disconnects', async () => {
    const h = harness();
    await connected(h);
    const order = recordOrder(h);

    await h.t.disconnect();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(h.socket().destroyed).toBe(true);
    expect(h.dials).toHaveLength(1);
    expect(order).toEqual(['bus:idle', 'lib:idle']);
    await expect(h.t.sendBytes(Buffer.of(0x16))).rejects.toThrow(/Not connected/);
  });

  it('cancels a pending reconnect when the user disconnects', async () => {
    const h = harness();
    await connected(h);
    h.socket().destroy();
    await vi.advanceTimersByTimeAsync(0);

    await h.t.disconnect();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(h.dials).toHaveLength(1);
  });

  it('treats a write that never flushes as a dead link, and fails the send waiting on it', async () => {
    const h = harness();
    await connected(h);
    h.socket().flushes = false;

    const send = h.t.sendBytes(Buffer.of(0x16));
    const failed = expect(send).rejects.toThrow(/TCP write timeout/);
    await vi.advanceTimersByTimeAsync(TCP_WRITE_TIMEOUT_MS - 1);
    expect(h.socket().destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await failed;
    expect(h.socket().destroyed).toBe(true);
    expect(h.t.libTransport.getState()).toBe('idle');
    await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS);
    expect(h.dials).toHaveLength(2);
  });

  it('holds a send until the socket has flushed it, so a caller feels backpressure', async () => {
    const h = harness();
    await connected(h);
    h.socket().flushes = false;
    let done = false;

    const send = h.t.sendBytes(Buffer.of(0x16)).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);

    for (const cb of h.socket().heldCallbacks.splice(0)) cb();
    await send;
    expect(done).toBe(true);
    // Flushed in time: the link is fine.
    await vi.advanceTimersByTimeAsync(TCP_WRITE_TIMEOUT_MS * 2);
    expect(h.socket().destroyed).toBe(false);
  });

  it('fails a send whose write errors', async () => {
    const h = harness();
    await connected(h);
    h.socket().writeError = new Error('write EPIPE');

    await expect(h.t.sendBytes(Buffer.of(0x16))).rejects.toThrow(/EPIPE/);
  });

  it('fails a send still waiting on the socket when the link drops', async () => {
    const h = harness();
    await connected(h);
    h.socket().flushes = false;

    const send = h.t.sendBytes(Buffer.of(0x16));
    const failed = expect(send).rejects.toThrow(/Disconnected/);
    h.socket().destroy();
    await vi.advanceTimersByTimeAsync(0);

    await failed;
  });

  it('does not count a write that flushed in time against the link', async () => {
    const h = harness();
    await connected(h);

    await h.t.sendBytes(Buffer.of(0x16));
    await vi.advanceTimersByTimeAsync(TCP_WRITE_TIMEOUT_MS * 2);

    expect(h.socket().destroyed).toBe(false);
    expect(h.t.libTransport.getState()).toBe('connected');
  });

  it('retires a reconnect still dialing when the user picks another radio', async () => {
    const h = harness();
    const errors = captureBus('errorMessage');
    await connected(h);
    h.socket().destroy(); // radio A drops
    await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS);
    expect(h.dials).toHaveLength(2); // A's redial, not yet answered
    const states = captureBus('transportState');

    await connected(h, 'tcp:192.168.1.51:5000'); // the user picks radio B
    // A's dial is closed under it; nothing of A's may speak for B, or redial.
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(h.dials.map((d) => d.host)).toEqual(['192.168.1.50', '192.168.1.50', '192.168.1.51']);
    expect(states.calls).toEqual([
      ['connecting', 'tcp:192.168.1.51:5000'],
      ['connected', 'tcp:192.168.1.51:5000'],
    ]);
    expect(errors.values).toEqual([]);
    expect(h.t.libTransport.getState()).toBe('connected');
  });

  it('starts a new radio’s backoff from the beginning', async () => {
    const h = harness();
    await connected(h);
    const refuse = () => h.socket().emit('error', new Error('connect ECONNREFUSED'));
    h.socket().destroy();
    await vi.advanceTimersByTimeAsync(3_000);
    refuse(); // A: attempt 1 failed, the next waits 6 s
    await vi.advanceTimersByTimeAsync(0);

    await connected(h, 'tcp:192.168.1.51:5000');
    h.socket().destroy(); // B drops

    await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS);
    expect(h.dials.at(-1)).toEqual({ host: '192.168.1.51', port: 5000 });
    expect(h.dials).toHaveLength(4);
  });

  it('a disconnect during a dial leaves the app idle and does not redial', async () => {
    const h = harness();
    const p = h.t.connect(DEVICE);
    const cancelled = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    await h.t.disconnect();
    await cancelled;
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(h.dials).toHaveLength(1);
    expect(h.t.libTransport.getState()).toBe('idle');
  });

  it('replaces the current link when asked to connect to another radio', async () => {
    const h = harness();
    await connected(h);
    const first = h.socket();

    await connected(h, 'tcp:192.168.1.51:5000');

    expect(first.destroyed).toBe(true);
    expect(h.dials.map((d) => d.host)).toEqual(['192.168.1.50', '192.168.1.51']);
    // The old socket's close must not read as a drop of the new link.
    await vi.advanceTimersByTimeAsync(TCP_RECONNECT_BASE_DELAY_MS * 2);
    expect(h.dials).toHaveLength(2);
    expect(h.t.libTransport.getState()).toBe('connected');
  });
});
