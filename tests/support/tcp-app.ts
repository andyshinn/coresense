import { expect, vi } from 'vitest';
import { adminSessions } from '../../src/main/bridge/adminSession';
import { setProtocolSession } from '../../src/main/protocol';
import { SessionAdapter } from '../../src/main/protocol/sessionAdapter';
import { stateHolder } from '../../src/main/state/holder';
import { transportManager } from '../../src/main/transport/manager';
import { SwitchingTransport } from '../../src/main/transport/switching';
import { TcpTransport } from '../../src/main/transport/tcp';
import { channelKey } from '../../src/shared/conversationKey';
import { formatTcpDeviceId } from '../../src/shared/tcpTarget';
import { json, testRoutes } from './api';
import { keyOf } from './mock-radio';
import { bootTestServer } from './server';
import { deferTeardown } from './teardown';

// coresense's production transport stack for tests that dial a mock radio
// over a real TCP socket: SwitchingTransport + TcpTransport, a SessionAdapter
// over it, the real HTTP/WS server's bus subscribers (packet store, transport
// state) and the /api routes. Real sockets need real time: nothing here fakes
// timers.

/** Real time a mesh step is given before a wait fails. */
export const REAL_WAIT = { timeout: 10_000, interval: 25 };

export type TcpApp = Awaited<ReturnType<typeof bootTcpApp>>;

/** Install the stack. Nothing is connected yet. */
export async function bootTcpApp() {
  // A fresh install: the holder is a process-wide singleton (see connectApp).
  const holder = stateHolder();
  holder.setChannels([]);
  holder.setContacts([]);
  holder.setOwner(null);
  await holder.flushPersistence();

  await bootTestServer();
  // No jitter: the reconnect after a drop comes exactly 3 s later.
  const tcp = new TcpTransport({ random: () => 0 });
  const transport = new SwitchingTransport({
    ble: () => Promise.reject(new Error('BLE is not part of a TCP test')),
    tcp: () => tcp,
  });
  transportManager.setTransport(transport);
  const adapter = new SessionAdapter(transportManager.getLibTransport());
  setProtocolSession(adapter);
  adapter.start();
  deferTeardown(async () => {
    await transport.shutdown();
    adapter.stop();
    setProtocolSession(null);
    adminSessions.clearAll();
  });

  const api = testRoutes();
  const post = async (path: string, body: unknown) => {
    const res = await api.request(path, json('POST', body));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const messages = (key: string) => stateHolder().getMessagesForKey(key);
  return {
    transport,
    adapter,
    /** POST /api/transport/connect, as the WiFi form does. */
    connect: (deviceId: string) => post('/api/transport/connect', { deviceId }),
    /** POST /api/messages/:key, as the composer does. */
    send: (key: string, body: string) => post(`/api/messages/${encodeURIComponent(key)}`, { body }),
    dms: (node: { publicKey: Uint8Array }) => messages(keyOf(node)),
    channelMessages: (name: string) => messages(channelKey(name)),
  };
}

/** Boot the stack and connect it to the radio listening on `port`; wait out
 *  the handshake and the contact + channel sync. */
export async function connectTcpApp(port: number, radioName: string) {
  const app = await bootTcpApp();
  const deviceId = formatTcpDeviceId({ host: '127.0.0.1', port });
  const res = await app.connect(deviceId);
  expect(res).toEqual({ status: 200, body: { ok: true } });
  await vi.waitFor(() => {
    expect(stateHolder().getOwner()?.name).toBe(radioName);
    expect(app.adapter.getSyncProgress().phase).toBe('done');
  }, REAL_WAIT);
  return { ...app, deviceId };
}
