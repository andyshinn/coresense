import { createHash } from 'node:crypto';
import { toHex } from '@andyshinn/meshcore-mock-radio';
import { createMockRadioTest, expect, type MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { emit } from '../../../src/main/events/bus';
import { stateHolder } from '../../../src/main/state/holder';
import { packetStore } from '../../../src/main/storage/packets';
import { DEFAULT_PACKET_LOG_SETTINGS, DEFAULT_UI_STATE, PACKET_LOG_BOUNDS, type RawPacket } from '../../../src/shared/types';
import { json, testRoutes } from '../../support/api';
import { connectApp, DEFAULT_LINK } from '../../support/mock-radio';
import { openPacketLogWindow } from '../../support/packet-log-window';
import { tapPacketBus } from '../../support/packet-tap';
import { bootTestServer } from '../../support/server';
import { deferTeardown } from '../../support/teardown';

// The Packet Log's "Hide sensitive packets" setting, end to end over a mock
// radio: real handshake, real on-air bytes, the real server's packet
// subscriber, the sqlite store and a live WebSocket window. Each kind it hides
// is checked both ways, so an "on" test can never pass because the scenario
// simply didn't produce the packet: the radio's private-key reply, a DM (the
// radio's plaintext CONTACT_MSG_RECV and the TXT_MSG heard on air) and a
// private channel (its CHANNEL_INFO with the secret, the plaintext
// CHANNEL_MSG_RECV and the GRP_TXT heard on air).
//
// The radio starts with a private channel, Team, in slot 1, so the handshake
// enumerates it: that's how the app learns of it, and the CHANNEL_INFO that
// carries its secret goes through the log like any other frame.

type World = MockRadioFixtures['world'];
type Radio = MockRadioFixtures['radio'];

// Its 1-byte channel hash is 0x11, the same as Public's: on air the two are told
// apart only by the MAC, so "Public … stay in the log" below also checks that a
// colliding private channel does not hide Public's posts.
const TEAM_SECRET = '5ec0e7c4a77e1d0b9a8f6c3d2e1f0a9b';
const TEAM = { name: 'Team', secret: TEAM_SECRET };
const TEAM_IDX = 1;

// The filter does not depend on firmware: one profile is enough.
const test = createMockRadioTest({
  clock: 'vitest',
  profile: 'fw-1.19',
  radio: { name: 'Base', channels: ['Public', TEAM] },
  transcript: { limit: 40 },
});

const storedRows = () => packetStore.recent(PACKET_LOG_BOUNDS.storedHistorySize.max);

async function setHideSensitive(hideSensitive: boolean) {
  const res = await testRoutes().request(
    '/api/ui-state',
    json('PUT', { ...DEFAULT_UI_STATE, packetLog: { ...DEFAULT_PACKET_LOG_SETTINGS, hideSensitive } }),
  );
  expect(res.status).toBe(200);
}

/** A frame nothing hides, put on the bus after a scenario. WebSocket messages
 *  arrive in order, so once the window has it, it has everything broadcast
 *  before it. Left out of what `live()` / `stored()` return. */
const SENTINEL: RawPacket = {
  timestamp: 0,
  transportType: 'ble',
  kind: 'companion',
  hex: '83',
  bytes: [0x83],
  payloadHex: 'feedface',
  payloadBytes: [0xfe, 0xed, 0xfa, 0xce],
  code: 0x83,
  codeName: 'PUSH_MSG_WAITING',
};
const notSentinel = (p: RawPacket) => p.payloadHex !== SENTINEL.payloadHex;

/** Boot the server with the setting as given, open a Packet Log window, then
 *  connect, so the handshake itself is logged under the setting. */
async function connectWithPacketLog(transport: MockRadioFixtures['transport'], hideSensitive: boolean) {
  const server = await bootTestServer();
  const window = await openPacketLogWindow(server.port);
  await setHideSensitive(hideSensitive);
  // The state holder outlives the test; don't leave the setting on for the next.
  deferTeardown(() => setHideSensitive(false));
  const app = await connectApp(tapPacketBus(transport));
  /** What the window was sent, once everything broadcast so far has arrived. */
  const live = async () => {
    emit.packet({ ...SENTINEL });
    await vi.waitFor(() => expect(window.some((p) => !notSentinel(p))).toBe(true));
    const rows = window.filter(notSentinel);
    window.length = 0;
    return rows;
  };
  const stored = () => storedRows().filter(notSentinel);
  return { app, live, stored };
}

const heardBy = (world: World, radio: Radio) => world.delivered.filter((d) => d.to === radio.id);
const onAir = (world: World, radio: Radio, payloadType: string) =>
  heardBy(world, radio)
    .filter((d) => d.entry.payloadType === payloadType)
    .map((d) => toHex(d.entry.raw));

const companion = (rows: RawPacket[], codeName: string) =>
  rows.filter((p) => p.kind === 'companion' && p.codeName === codeName);
const meshHexes = (rows: RawPacket[]) => rows.filter((p) => p.kind === 'mesh').map((p) => p.payloadHex);
/** CHANNEL_MSG_RECV_V3 rows for slot `idx` (the idx follows snr + 2 reserved bytes). */
const channelMsgs = (rows: RawPacket[], idx: number) =>
  companion(rows, 'RESP_CHANNEL_MSG_RECV_V3').filter((p) => p.payloadBytes[3] === idx);

describe.each([false, true])('the Packet Log with Hide sensitive packets %s', (hide) => {
  const shown = !hide;

  test('the radio’s private-key reply', async ({ world, radio, transport }) => {
    world.link(radio, world.companion({ name: 'Alice' }), DEFAULT_LINK);
    const { app, live, stored } = await connectWithPacketLog(transport, hide);

    // A raw EXPORT_PRIVATE_KEY on the link stands in for any tool that asks.
    await transport.send(Uint8Array.of(23));
    await app.advance(1_000);

    expect(radio).toHaveResponded('PRIVATE_KEY');
    const rows = await live();
    expect(companion(rows, 'RESP_PRIVATE_KEY').length > 0).toBe(shown);
    const prv = toHex(radio.identity.privateKey).slice(0, 32);
    expect(rows.some((p) => p.hex.includes(prv))).toBe(shown);
    // Never on disk, whatever the setting.
    expect(stored().some((p) => p.hex.includes(prv))).toBe(false);
    // The rest of the log is unaffected.
    expect(companion(rows, 'RESP_SELF_INFO')).toHaveLength(1);
  });

  test('a DM, as the radio hands it over and as heard on air', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const { app, live, stored } = await connectWithPacketLog(transport, hide);

    await world.play((s) => s.dm({ from: alice, text: 'psst' }).advert({ from: alice }).wait('5s'));

    // The app gets the message either way; only the log changes.
    expect(app.dms(alice).map((m) => m.body)).toEqual(['psst']);
    const [txtMsg] = onAir(world, radio, 'TXT_MSG');
    expect(txtMsg).toBeDefined();
    const [advert] = onAir(world, radio, 'ADVERT');

    for (const rows of [await live(), stored()]) {
      expect(companion(rows, 'RESP_CONTACT_MSG_RECV_V3').length > 0).toBe(shown);
      expect(meshHexes(rows).includes(txtMsg)).toBe(shown);
      expect(rows.some((p) => Buffer.from(p.hex, 'hex').includes('psst'))).toBe(shown);
      expect(meshHexes(rows)).toContain(advert);
    }
  });

  test('a private channel: its secret, its messages and its posts on air', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', TEAM] });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live, stored } = await connectWithPacketLog(transport, hide);

    expect(
      stateHolder()
        .getChannels()
        .find((c) => c.name === 'Team'),
    ).toMatchObject({ kind: 'private', idx: TEAM_IDX });
    await world.play((s) => s.channelPost({ from: alice, channel: 'Team', text: 'team only' }).wait('3s'));

    expect(app.channelMessages('Team').map((m) => m.body)).toEqual(['team only']);
    const [teamPost] = onAir(world, radio, 'GRP_TXT');
    expect(teamPost).toBeDefined();

    for (const rows of [await live(), stored()]) {
      // The handshake's CHANNEL_INFO for slot 1 carries Team's secret in the clear.
      const infos = companion(rows, 'RESP_CHANNEL_INFO');
      expect(infos.some((p) => p.payloadHex.includes(TEAM_SECRET))).toBe(shown);
      expect(channelMsgs(rows, TEAM_IDX).length > 0).toBe(shown);
      expect(meshHexes(rows).includes(teamPost)).toBe(shown);
      expect(rows.some((p) => Buffer.from(p.hex, 'hex').includes('team only'))).toBe(shown);
      // Public's CHANNEL_INFO is never hidden: its secret is well known.
      expect(infos.some((p) => p.payloadBytes[0] === 0)).toBe(true);
    }
  });

  test('Public and hashtag channels stay in the log', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', '#mesh'] });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live, stored } = await connectWithPacketLog(transport, hide);
    await app.addChannel('#mesh');
    // The collision this test leans on (see TEAM_SECRET).
    const hashOf = (hex = '') => createHash('sha256').update(Buffer.from(hex, 'hex')).digest()[0];
    const secretOf = (name: string) =>
      stateHolder()
        .getChannels()
        .find((c) => c.name === name)?.secretHex;
    expect(hashOf(secretOf('Team'))).toBe(hashOf(secretOf('Public')));

    await world.play((s) =>
      s
        .channelPost({ from: alice, channel: 'Public', text: 'hello all' })
        .wait('3s')
        .channelPost({ from: alice, channel: '#mesh', text: 'hello tag' })
        .wait('3s'),
    );

    expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['hello all']);
    expect(app.channelMessages('#mesh').map((m) => m.body)).toEqual(['hello tag']);
    const posts = onAir(world, radio, 'GRP_TXT');
    expect(posts).toHaveLength(2);
    const meshIdx = stateHolder()
      .getChannels()
      .find((c) => c.name === '#mesh')?.idx;
    expect(meshIdx).toBeTypeOf('number');

    for (const rows of [await live(), stored()]) {
      expect(meshHexes(rows)).toEqual(expect.arrayContaining(posts));
      expect(channelMsgs(rows, 0)).toHaveLength(1);
      expect(channelMsgs(rows, meshIdx as number)).toHaveLength(1);
    }
  });
});

describe('Hide sensitive packets with a stale slot in storage', () => {
  test('a stored hashtag channel left on Team’s slot by another radio does not unhide Team', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', TEAM] });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live, stored } = await connectWithPacketLog(transport, true);
    // What storage holds after using another radio that had #old in slot 1:
    // the channel keeps that idx, though this radio never reported it.
    const holder = stateHolder();
    holder.setChannels([
      { key: 'ch:#old', name: '#old', kind: 'hashtag', idx: TEAM_IDX, secretHex: 'ab'.repeat(16) },
      ...holder.getChannels(),
    ]);

    await world.play((s) => s.channelPost({ from: alice, channel: 'Team', text: 'team only' }).wait('3s'));

    expect(app.channelMessages('Team').map((m) => m.body)).toEqual(['team only']);
    for (const rows of [await live(), stored()]) {
      expect(channelMsgs(rows, TEAM_IDX)).toEqual([]);
      expect(rows.some((p) => Buffer.from(p.hex, 'hex').includes('team only'))).toBe(false);
    }
  });
});

describe('Hide sensitive packets, switched while connected', () => {
  test('takes effect on the next packet, both ways', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const { app, live, stored } = await connectWithPacketLog(transport, false);
    const dm = async (text: string) => {
      await world.play((s) => s.dm({ from: alice, text }).wait('5s'));
      const rows = await live();
      return companion(rows, 'RESP_CONTACT_MSG_RECV_V3').length;
    };

    expect(await dm('one')).toBe(1);
    await setHideSensitive(true);
    expect(await dm('two')).toBe(0);
    await setHideSensitive(false);
    expect(await dm('three')).toBe(1);

    expect(app.dms(alice).map((m) => m.body)).toEqual(['one', 'two', 'three']);
    expect(companion(stored(), 'RESP_CONTACT_MSG_RECV_V3')).toHaveLength(2);
    expect(stored().map((p) => p.payloadHex)).not.toContain(onAir(world, radio, 'TXT_MSG')[1]);
  });
});
