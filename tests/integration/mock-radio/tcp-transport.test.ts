import { createServer } from 'node:net';
import { createMockRadioTest, expect, type MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { packetStore } from '../../../src/main/storage/packets';
import { transportManager } from '../../../src/main/transport/manager';
import { formatTcpDeviceId } from '../../../src/shared/tcpTarget';
import { captureBus } from '../../support/bus';
import { DEFAULT_LINK, keyOf, PROFILES, type Profile } from '../../support/mock-radio';
import { bootTcpApp, connectTcpApp, REAL_WAIT } from '../../support/tcp-app';
import { deferTeardown } from '../../support/teardown';

// The WiFi transport end to end over real sockets: coresense's /api routes,
// SwitchingTransport and TcpTransport (meshcore-ts Transports.Tcp underneath)
// dial a mock radio's TCP listener — what `meshcore-mock-radio serve --tcp`
// runs — and the real server's bus subscribers record packets and transport
// state. Real sockets need real time, so the mesh runs on the real clock and
// each step waits for its outcome rather than advancing a fake one.

const tests = new Map<Profile, ReturnType<typeof createMockRadioTest>>();
function tcpRadioTest(profile: Profile) {
  let t = tests.get(profile);
  if (!t) {
    t = createMockRadioTest({
      clock: 'real',
      profile,
      radio: { name: 'Base', channels: ['Public'] },
      transcript: { limit: 40 },
    });
    tests.set(profile, t);
  }
  return t;
}

type Radio = MockRadioFixtures['radio'];

/** A port nothing listens on: bind an ephemeral one, then let it go. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Listen on an ephemeral TCP port and connect the app to it through the
 *  connect route, as the WiFi form does; wait out the handshake. */
async function connectOverTcp(radio: Radio) {
  const listener = await radio.listen({ tcp: 0 });
  deferTeardown(() => listener.close());
  const tcpServer = listener.tcp;
  if (!tcpServer) throw new Error('no TCP listener');
  const app = await connectTcpApp(tcpServer.port, 'Base');
  return { ...app, listener: tcpServer };
}

describe.each(PROFILES)('a WiFi radio over TCP (%s)', { timeout: 30_000 }, (profile) => {
  const test = tcpRadioTest(profile);

  test('connecting by address runs the handshake and reports the radio as connected', async ({ radio }) => {
    const app = await connectOverTcp(radio);

    expect(transportManager.getState()).toEqual({ state: 'connected', deviceId: app.deviceId });
    expect(app.transport.type).toBe('tcp');
    expect(radio).toHaveReceivedCommand('APP_START');
    expect(radio).toHaveReceivedCommand('DEVICE_QUERY');
    expect(app.listener.connections).toHaveLength(1);
  });
});

describe('a WiFi radio over TCP', { timeout: 30_000 }, () => {
  const test = tcpRadioTest('fw-1.19');

  test('frames from the radio reach the Packet Log as tcp packets', async ({ radio }) => {
    const packets = captureBus('packet');
    await connectOverTcp(radio);

    expect(packets.values.length).toBeGreaterThan(0);
    expect(new Set(packets.values.map((p) => p.transportType))).toEqual(new Set(['tcp']));
    // The server's subscriber stored them: what the Packet Log loads.
    const stored = packetStore.recent(500);
    expect(stored.length).toBe(packets.values.length);
    expect(stored.every((p) => p.transportType === 'tcp')).toBe(true);
    expect(stored.some((p) => p.kind === 'companion' && p.codeName === 'RESP_SELF_INFO')).toBe(true);
  });

  test('a DM from a neighbour arrives, and a reply goes out and is delivered', async ({ world, radio }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const app = await connectOverTcp(radio);

    await world.play((s) => s.dm({ from: alice, text: 'over wifi?' }));
    await vi.waitFor(
      () => expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['over wifi?', 'received']]),
      REAL_WAIT,
    );

    const res = await app.send(keyOf(alice), 'over wifi!');
    expect(res).toMatchObject({ status: 200, body: { ok: true } });
    await vi.waitFor(() => expect(alice.messages.map((m) => m.text)).toEqual(['over wifi!']), REAL_WAIT);
    await vi.waitFor(() => expect(app.dms(alice).find((m) => m.id === res.body.id)?.state).toBe('ack'), REAL_WAIT);
    expect(radio).toHavePushed('SEND_CONFIRMED');
  });

  test('when the radio drops the link the app shows it down, reconnects and syncs again', async ({ radio }) => {
    const states = captureBus('transportState');
    const app = await connectOverTcp(radio);
    const mark = radio.frameLog.mark('first link up');

    app.listener.faults.disconnect();
    await vi.waitFor(
      () => expect(transportManager.getState()).toEqual({ state: 'idle', deviceId: app.deviceId }),
      REAL_WAIT,
    );
    expect(app.transport.libTransport.getState()).toBe('idle');

    // Backoff: 3 s, plus no jitter here.
    await vi.waitFor(() => expect(transportManager.getState().state).toBe('connected'), REAL_WAIT);
    await vi.waitFor(() => expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: mark }), REAL_WAIT);
    expect(states.calls).toEqual([
      ['connecting', app.deviceId],
      ['connected', app.deviceId],
      ['idle', app.deviceId],
      ['connecting', app.deviceId],
      ['connected', app.deviceId],
    ]);
  });

  test('a user disconnect closes the socket and stays down', async ({ radio }) => {
    const app = await connectOverTcp(radio);

    await app.transport.disconnect();

    await vi.waitFor(() => expect(app.listener.connections).toHaveLength(0), REAL_WAIT);
    expect(transportManager.getState().state).toBe('idle');
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(app.listener.connections).toHaveLength(0);
    expect(transportManager.getState().state).toBe('idle');
  });

  test('a refused connection answers 503 with the reason and leaves the app idle', async () => {
    const app = await bootTcpApp();
    const port = await closedPort();

    const res = await app.connect(formatTcpDeviceId({ host: '127.0.0.1', port }));

    expect(res.status).toBe(503);
    expect(String(res.body.error)).toMatch(/ECONNREFUSED/);
    expect(transportManager.getState().state).toBe('idle');
  });

  test('a malformed WiFi address is rejected before anything is dialed', async () => {
    const app = await bootTcpApp();

    const res = await app.connect('tcp:radio.lan');

    expect(res.status).toBe(400);
    expect(transportManager.getState().state).toBe('idle');
  });
});
