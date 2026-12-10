import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect, type MockRadioServer, startMockRadio } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, test, vi } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { transportManager } from '../../../src/main/transport/manager';
import { channelKey, contactKey } from '../../../src/shared/conversationKey';
import { E2E_SCENARIO, RADIO_NAME } from '../../e2e/support/mock-radio-scenario';
import { connectTcpApp, REAL_WAIT } from '../../support/tcp-app';
import { deferTeardown } from '../../support/teardown';

// The e2e mock-radio flows, run against coresense's main-process stack over a
// real TCP socket to the same `serve` the Playwright fixture starts, with the
// same scenario and the same `exec` lines. What the specs in
// tests/e2e/mock-radio-tcp.spec.ts then add is only the renderer on top: if
// this file passes and a spec fails, look at the UI, not the mesh.

async function serveScenario(): Promise<MockRadioServer> {
  const server = await startMockRadio(E2E_SCENARIO, { tcp: 0, log: { frames: false } });
  deferTeardown(() => server.close());
  return server;
}

async function connect(server: MockRadioServer) {
  if (server.tcpPort === undefined) throw new Error('serve has no TCP listener');
  return connectTcpApp(server.tcpPort, RADIO_NAME);
}

const keyOfNode = (server: MockRadioServer, id: string) => contactKey(toHex(server.nodes[id].publicKey));

// Real time: each flow takes a few seconds of mesh latency.
describe('the e2e mock-radio scenario over TCP', { timeout: 30_000 }, () => {
  test('connects and lists the radio’s contacts and channel', async () => {
    const server = await serveScenario();
    await connect(server);

    await vi.waitFor(
      () =>
        expect(
          stateHolder()
            .getContacts()
            .map((c) => c.name)
            .sort(),
        ).toEqual(['Alice', 'Bob']),
      REAL_WAIT,
    );
    expect(
      stateHolder()
        .getChannels()
        .map((c) => c.key),
    ).toContain(channelKey('Public'));
  });

  test('`dm alice` lands in Alice’s conversation', async () => {
    const server = await serveScenario();
    await connect(server);

    expect(await server.exec('dm alice "hello over wifi"')).not.toMatch(/^error/);

    await vi.waitFor(
      () =>
        expect(
          stateHolder()
            .getMessagesForKey(keyOfNode(server, 'alice'))
            .map((m) => [m.body, m.state]),
        ).toEqual([['hello over wifi', 'received']]),
      REAL_WAIT,
    );
  });

  test('a DM to Bob goes sending → sent → ack over the slow link', async () => {
    const server = await serveScenario();
    const app = await connect(server);
    const key = keyOfNode(server, 'bob');
    const seen: string[] = [];
    // As the spec does: hold the radio's SENT so 'sending' lasts long enough
    // to see; Bob's slow link does the same for 'sent'.
    server.listeners.tcp?.faults.replyTo('SEND_TXT_MSG', { delay: '1500ms' });

    const res = await app.send(key, 'are you there?');
    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      const state = stateHolder()
        .getMessagesForKey(key)
        .find((m) => m.id === res.body.id)?.state;
      if (state && seen.at(-1) !== state) seen.push(state);
      expect(state).toBe('ack');
    }, REAL_WAIT);

    expect(seen).toEqual(['sending', 'sent', 'ack']);
    expect(server.nodes.bob).toMatchObject({ messages: [expect.objectContaining({ text: 'are you there?' })] });
  });

  test('a post on Public is heard once, relayed by Hilltop', async () => {
    const server = await serveScenario();
    const app = await connect(server);

    const res = await app.send(channelKey('Public'), 'anyone on wifi?');
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      const row = app.channelMessages('Public').find((m) => m.id === res.body.id);
      expect(row?.state).toBe('heard');
      expect(row?.meta?.paths ?? []).toHaveLength(1);
    }, REAL_WAIT);
  });

  test('`advert dave` makes Dave a contact', async () => {
    const server = await serveScenario();
    await connect(server);
    await vi.waitFor(() => expect(stateHolder().getContacts()).toHaveLength(2), REAL_WAIT);

    expect(await server.exec('advert dave')).not.toMatch(/^error/);

    await vi.waitFor(
      () =>
        expect(
          stateHolder()
            .getContacts()
            .map((c) => c.name),
        ).toContain('Dave'),
      REAL_WAIT,
    );
  });

  test('dropping the link from the radio side shows idle, then reconnects', async () => {
    const server = await serveScenario();
    const app = await connect(server);

    server.listeners.tcp?.faults.disconnect();
    await vi.waitFor(
      () => expect(transportManager.getState()).toEqual({ state: 'idle', deviceId: app.deviceId }),
      REAL_WAIT,
    );

    await vi.waitFor(() => expect(transportManager.getState().state).toBe('connected'), REAL_WAIT);
    expect(server.listeners.tcp?.connections).toHaveLength(1);
  });
});
