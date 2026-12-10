import { macThenDecrypt, sharedSecret, toHex } from '@andyshinn/meshcore-mock-radio';
import { expect, type MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import {
  type AckPayload,
  type AdvertPayload,
  type GroupTextPayload,
  MeshCoreDecoder,
  PayloadType,
  RouteType,
  type TextMessagePayload,
} from '@michaelhart/meshcore-decoder';
import { describe, vi } from 'vitest';
import WebSocket from 'ws';
import { getApiKey } from '../../../src/main/api/middleware/auth';
import { stateHolder } from '../../../src/main/state/holder';
import { packetStore } from '../../../src/main/storage/packets';
import { summarizePacket } from '../../../src/renderer/lib/decodePacket';
import { inspectPacket, meshTypeName } from '../../../src/renderer/lib/packetInspect';
import { originHop, packetHeardVia } from '../../../src/renderer/lib/packetPath';
import type { LivePacket } from '../../../src/renderer/lib/store/types';
import { DEFAULT_UI_STATE, PACKET_LOG_BOUNDS, type RawPacket, type StateSnapshot } from '../../../src/shared/types';
import { captureBus } from '../../support/bus';
import {
  connectApp,
  DEFAULT_LINK,
  keyOf,
  type MockApp,
  mockRadioTest,
  PROFILES,
  repeaterChain,
} from '../../support/mock-radio';
import { tapPacketBus } from '../../support/packet-tap';
import { bootTestServer } from '../../support/server';
import { deferTeardown } from '../../support/teardown';

// The Packet Log end to end, from real on-air bytes: the mock radio pushes a
// LOG_RX_DATA (0x88) for every copy of every packet it hears, carrying the
// exact encrypted, signed bytes that went on air. Those frames ride the same
// packet bus a BLE radio feeds (tapPacketBus), through the real server's
// packet subscriber into the sqlite packet store, and back out of the
// snapshot route the renderer hydrates from. Decoding uses the renderer's own
// Packet Log code (decodePacket / packetInspect / packetPath) over
// @michaelhart/meshcore-decoder, so what is checked here is what the user sees.
//
// The log is a raw receive log: every reception is its own row, including a
// second copy of one flood over another route. Grouping copies into one
// "heard N times" packet is the renderer's job (packetHeardVia), not storage's.

type World = MockRadioFixtures['world'];
type Radio = MockRadioFixtures['radio'];
type Node = { id: string; publicKey: Uint8Array };

/** Everything the store holds, oldest first. */
const storedRows = () => packetStore.recent(PACKET_LOG_BOUNDS.storedHistorySize.max);
/** The stored on-air packets (LOG_RX_DATA), leaving out companion frames. */
const meshRows = () => storedRows().filter((p) => p.kind === 'mesh');

/** Every copy of a transmission that reached `radio`, in arrival order. */
const heardBy = (world: World, radio: Radio) => world.delivered.filter((d) => d.to === radio.id);

/** A node's 1-byte path hash / source hash, as firmware writes it. */
const hashOf = (node: Node) => toHex(node.publicKey).slice(0, 2);

/** The LOG_RX_DATA frame firmware writes for a packet: 0x88, SNR×4 (int8),
 *  RSSI (int8), then the packet verbatim. */
function logRxFrameHex(snr: number, rssi: number, raw: Uint8Array): string {
  return toHex(Uint8Array.of(0x88, Math.round(snr * 4) & 0xff, rssi & 0xff, ...raw));
}

/** The app's channel secrets, as the renderer's useChannelKeyStore builds them. */
function appKeyStore() {
  const secrets = stateHolder()
    .getChannels()
    .map((c) => c.secretHex)
    .filter((s): s is string => !!s);
  return MeshCoreDecoder.createKeyStore({ channelSecrets: secrets });
}

const decode = (row: RawPacket) =>
  MeshCoreDecoder.decode(row.payloadHex, { keyStore: appKeyStore(), attemptDecryption: true });

/** A Packet Log window: a WebSocket client on the server, collecting every
 *  `packet` message it is sent, in arrival order. */
async function openPacketLogWindow(port: number): Promise<RawPacket[]> {
  const received: RawPacket[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${getApiKey()}`);
  deferTeardown(() => ws.terminate());
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as { type: string; payload: unknown };
    if (msg.type === 'packet') received.push(msg.payload as RawPacket);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return received;
}

/** Boot the server (it owns the packet-bus subscriber that stores and
 *  broadcasts), open a Packet Log window on it, put the transport on the
 *  packet bus, and connect. `live()` is what that window was sent, once every
 *  packet put on the bus has arrived over the socket: a server that stopped
 *  broadcasting times out there. */
async function connectWithPacketLog(transport: MockRadioFixtures['transport']) {
  const server = await bootTestServer();
  const window = await openPacketLogWindow(server.port);
  const emitted = captureBus('packet');
  const app = await connectApp(tapPacketBus(transport));
  const live = async () => {
    await vi.waitFor(() => expect(window).toHaveLength(emitted.values.length));
    return window;
  };
  return { app, live };
}

async function setRetention(app: MockApp, packetLog: { liveBufferSize: number; storedHistorySize: number }) {
  const res = await app.put('/api/ui-state', { ...DEFAULT_UI_STATE, packetLog });
  expect(res.status).toBe(200);
}

describe.each(PROFILES)('the Packet Log from on-air bytes (%s)', (profile) => {
  const test = mockRadioTest(profile);

  test('a channel post is stored as the exact LOG_RX_DATA frame, with the link’s SNR, RSSI and receive time', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    await connectWithPacketLog(transport);

    await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'hello mesh' }).wait('3s'));

    const [heard] = heardBy(world, radio);
    expect(heardBy(world, radio)).toHaveLength(1);
    const rows = meshRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'mesh',
      timestamp: heard.at,
      snr: DEFAULT_LINK.snr,
      rssi: DEFAULT_LINK.rssi,
      payloadHex: toHex(heard.entry.raw),
      hex: logRxFrameHex(DEFAULT_LINK.snr, DEFAULT_LINK.rssi, heard.entry.raw),
    });
    // The byte arrays are re-derived from hex on read; they must match too.
    expect(rows[0].payloadBytes).toEqual([...heard.entry.raw]);
  });

  test('a channel post decodes as a zero-hop flood and decrypts with the app’s channel key', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    await connectWithPacketLog(transport);

    const postedAt = Math.floor(Date.now() / 1000);
    await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'hello mesh' }).wait('3s'));

    const [row] = meshRows();
    const decoded = decode(row);
    expect(decoded).toMatchObject({
      isValid: true,
      routeType: RouteType.Flood,
      payloadType: PayloadType.GroupText,
      pathLength: 0,
    });
    const g = decoded.payload.decoded as GroupTextPayload;
    expect(g.decrypted).toMatchObject({ sender: 'Alice', message: 'hello mesh' });
    // Within the play's first second: the post carries the sender's clock.
    expect(g.decrypted?.timestamp).toBeGreaterThanOrEqual(postedAt);
    expect(g.decrypted?.timestamp).toBeLessThanOrEqual(postedAt + 1);

    // What the list row and the inspector show.
    expect(meshTypeName(row.payloadHex)).toBe('Group Text');
    const inspected = inspectPacket(row.payloadHex, { keyStore: appKeyStore() });
    expect(inspected).toMatchObject({ ok: true, routeName: 'Flood', payloadTypeName: 'Group Text', hops: 0 });
    expect(inspected.sender).toEqual({ name: 'Alice', publicKeyHex: null, hashHex: null });
    expect(inspected.payload?.secondary).toMatchObject({ kind: 'decrypted', available: true });
    const secondary = inspected.payload?.secondary;
    const message = secondary?.available ? secondary.fields.find((f) => f.name === 'Message') : undefined;
    expect(message?.value).toBe('Alice: hello mesh');
  });

  test('a post on a channel the app does not have is still logged, but stays sealed', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', '#secret'] });
    world.link(radio, alice, DEFAULT_LINK);
    await connectWithPacketLog(transport);

    await world.play((s) => s.channelPost({ from: alice, channel: '#secret', text: 'shh' }).wait('3s'));

    const rows = meshRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].payloadHex).toBe(toHex(heardBy(world, radio)[0].entry.raw));
    const g = decode(rows[0]).payload.decoded as GroupTextPayload;
    expect(g.decrypted).toBeUndefined();
    expect(inspectPacket(rows[0].payloadHex, { keyStore: appKeyStore() }).payload?.secondary).toMatchObject({
      kind: 'encrypted',
      available: false,
    });
  });

  test('a DM is logged as a flood TXT_MSG from the sender’s hash to this radio’s, sealed with their shared secret', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const { app } = await connectWithPacketLog(transport);

    await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('5s'));
    expect(app.dms(alice).map((m) => m.body)).toEqual(['psst']);

    const dm = heardBy(world, radio).find((d) => d.entry.payloadType === 'TXT_MSG');
    const rows = meshRows().filter((r) => r.payloadHex === toHex(dm?.entry.raw ?? new Uint8Array()));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ timestamp: dm?.at, snr: DEFAULT_LINK.snr, rssi: DEFAULT_LINK.rssi });

    const decoded = decode(rows[0]);
    expect(decoded).toMatchObject({ routeType: RouteType.Flood, payloadType: PayloadType.TextMessage, pathLength: 0 });
    const t = decoded.payload.decoded as TextMessagePayload;
    expect(t.sourceHash.toLowerCase()).toBe(hashOf(alice));
    expect(t.destinationHash.toLowerCase()).toBe(hashOf(radio));

    // The renderer's decoder cannot open a DM (it holds no private keys), and
    // the inspector says so rather than showing ciphertext as text.
    const inspected = inspectPacket(rows[0].payloadHex, { keyStore: appKeyStore() });
    expect(inspected.sender).toEqual({ name: null, publicKeyHex: null, hashHex: hashOf(alice) });
    expect(inspected.payload?.secondary).toMatchObject({ kind: 'encrypted', available: false });

    // The stored ciphertext is the real thing: the radio's ECDH secret with
    // Alice opens it to timestamp(4) · flags(1) · text.
    const sealed = Uint8Array.from(rows[0].payloadBytes.slice(2 + 2)); // header, path len, dest, src
    const plain = macThenDecrypt(sharedSecret(radio.identity, alice.publicKey), sealed);
    expect(plain).not.toBeNull();
    expect(new TextDecoder().decode(plain?.subarray(5)).replace(/\0+$/, '')).toBe('psst');
  });

  test('an advert is logged with the sender’s public key and name', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    await connectWithPacketLog(transport);

    await world.play((s) => s.advert({ from: alice }).wait('3s'));

    const [heard] = heardBy(world, radio);
    expect(heard.entry.payloadType).toBe('ADVERT');
    const rows = meshRows();
    expect(rows.map((r) => r.payloadHex)).toEqual([toHex(heard.entry.raw)]);
    expect(rows[0]).toMatchObject({ timestamp: heard.at, snr: DEFAULT_LINK.snr, rssi: DEFAULT_LINK.rssi });

    const decoded = decode(rows[0]);
    expect(decoded).toMatchObject({ isValid: true, routeType: RouteType.Flood, payloadType: PayloadType.Advert });
    const a = decoded.payload.decoded as AdvertPayload;
    expect(a.publicKey.toLowerCase()).toBe(toHex(alice.publicKey));
    expect(a.appData.name).toBe('Alice');
    expect(summarizePacket(rows[0].payloadHex)).toMatchObject({ typeName: 'Advert', isValid: true });
    expect(inspectPacket(rows[0].payloadHex).sender).toEqual({
      name: 'Alice',
      publicKeyHex: toHex(alice.publicKey),
      hashHex: null,
    });
  });

  test('a post relayed by two repeaters is logged with both relays’ hashes in its path', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    // Base — Relay1 — Relay2 — Alice: Relay2 relays first, so it is first on the path.
    const [nearBase, nearAlice] = repeaterChain(world, radio, alice, 2, DEFAULT_LINK);
    await connectWithPacketLog(transport);

    await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'far away' }).wait('10s'));

    const heard = heardBy(world, radio);
    expect(heard).toHaveLength(1);
    expect(heard[0].entry.path).toEqual([hashOf(nearAlice), hashOf(nearBase)]);
    const rows = meshRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ timestamp: heard[0].at, payloadHex: toHex(heard[0].entry.raw) });

    const decoded = decode(rows[0]);
    expect(decoded).toMatchObject({ routeType: RouteType.Flood, payloadType: PayloadType.GroupText, pathLength: 2 });
    expect(decoded.path?.map((h) => h.toLowerCase())).toEqual(heard[0].entry.path);
    expect((decoded.payload.decoded as GroupTextPayload).decrypted?.message).toBe('far away');

    const inspected = inspectPacket(rows[0].payloadHex);
    expect(inspected.hops).toBe(2);
    expect(inspected.pathArrows?.toLowerCase()).toBe(`${hashOf(nearAlice)} → ${hashOf(nearBase)}`);
  });

  test('the ack for a DM the app sent is logged as a direct ACK carrying the checksum the radio expected', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const { app } = await connectWithPacketLog(transport);

    // The radio knows no route to Alice yet, so the first DM floods and Alice
    // answers with a PATH (the ack rides inside it). The second goes direct
    // over that path and gets a bare ACK.
    await app.settle(app.send(keyOf(alice), 'one'), 15_000);
    await app.settle(app.send(keyOf(alice), 'two'), 15_000);
    expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
      ['one', 'ack'],
      ['two', 'ack'],
    ]);

    const types = heardBy(world, radio).map((d) => `${d.entry.routeType} ${d.entry.payloadType}`);
    expect(types).toEqual(['FLOOD PATH', 'DIRECT ACK']);
    const rows = meshRows();
    expect(rows.map((r) => r.payloadHex)).toEqual(heardBy(world, radio).map((d) => toHex(d.entry.raw)));

    const ack = decode(rows[1]);
    expect(ack).toMatchObject({ isValid: true, routeType: RouteType.Direct, payloadType: PayloadType.Ack });
    // RESP_SENT for "two" told the app which ack code to wait for.
    const sent = radio.frameLog.ofType('SENT');
    expect(sent).toHaveLength(2);
    const expected = Buffer.alloc(4);
    expected.writeUInt32LE(sent[1].frame.expectedAck);
    expect((ack.payload.decoded as AckPayload).checksum.toLowerCase()).toBe(expected.toString('hex'));
    expect(summarizePacket(rows[1].payloadHex)).toMatchObject({ routeName: 'Direct', typeName: 'Ack' });

    expect(decode(rows[0])).toMatchObject({ routeType: RouteType.Flood, payloadType: PayloadType.Path });
  });

  test('a flood heard over two routes is two rows, which the Packet Log groups as one packet heard twice', async ({
    world,
    radio,
    transport,
  }) => {
    // Diamond, no direct link: Alice — North — Base and Alice — South — Base.
    const alice = world.companion({ name: 'Alice' });
    const relays = ['North', 'South'].map((name) => {
      const r = world.repeater({ name });
      world.link(alice, r, DEFAULT_LINK);
      world.link(r, radio, DEFAULT_LINK);
      return r;
    });
    const { app } = await connectWithPacketLog(transport);

    await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'diamond' }).wait('10s'));

    // The message is one row; the log keeps every reception.
    expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['diamond']);
    const heard = heardBy(world, radio);
    expect(heard).toHaveLength(2);
    const rows = meshRows();
    expect(rows.map((r) => r.payloadHex)).toEqual(heard.map((d) => toHex(d.entry.raw)));
    expect(rows.map((r) => r.timestamp)).toEqual(heard.map((d) => d.at));
    expect(rows.map((r) => decode(r).path?.map((h) => h.toLowerCase()))).toEqual(
      expect.arrayContaining(relays.map((r) => [hashOf(r)])),
    );
    // One packet: the firmware dedup hash ignores the path.
    expect(new Set(rows.map((r) => decode(r).messageHash)).size).toBe(1);

    const log: LivePacket[] = rows.map((r, i) => ({ ...r, id: `pkt-${i}` }));
    const via = packetHeardVia(log[0], log, {
      origin: originHop(inspectPacket(log[0].payloadHex, { keyStore: appKeyStore() }).sender, []),
      ownerName: 'Base',
    });
    expect(via?.timesHeard).toBe(2);
    expect(via?.paths.map((p) => p.hops.map((h) => h.shortId))).toEqual(heard.map((d) => ['al', d.entry.path[0], 'ba']));
  });

  test('every frame reaches the live log in order, and the snapshot serves the same rows back', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live } = await connectWithPacketLog(transport);

    await world.play((s) =>
      s
        .channelPost({ from: alice, channel: 'Public', text: 'one' })
        .wait('2s')
        .advert({ from: alice })
        .wait('2s')
        .channelPost({ from: alice, channel: 'Public', text: 'two' })
        .wait('3s'),
    );

    // The handshake's companion frames are logged too, not just mesh packets.
    const stored = storedRows();
    expect(stored.some((p) => p.kind === 'companion' && p.codeName === 'RESP_SELF_INFO')).toBe(true);
    expect(await live()).toEqual(stored);
    expect(stored.filter((p) => p.kind === 'mesh').map((p) => p.payloadHex)).toEqual(
      heardBy(world, radio).map((d) => toHex(d.entry.raw)),
    );

    const snap = await app.get('/api/state/snapshot');
    expect(snap.status).toBe(200);
    expect((snap.body as StateSnapshot).packets).toEqual(stored);
  });
});

// PATH_SUMMARY_FROM_CIPHERTEXT (coresense, src/renderer/lib/decodePacket.ts
// detailFor): a PATH payload is dest hash · src hash · MAC · ciphertext, the
// returned path itself being encrypted. @michaelhart/meshcore-decoder 0.3.0
// parses it as if it were plaintext, reads the dest hash as a path-length byte
// and flags the payload invalid ("reserved hash size"); detailFor ignores that
// flag and the list row shows "path len=0" for every returned path. Right
// behaviour: a sealed PATH summarises like a DM (hashes and/or "encrypted"),
// never a path length read from the wrong bytes. Decoder-independent, so one
// profile is enough.
describe('Packet Log summaries of a returned path (fw-1.19)', () => {
  const test = mockRadioTest('fw-1.19');

  // The flood PATH Alice returns for the first DM below. The world is seeded
  // and runs on fake time, so these bytes are the same every run; the first
  // test proves it, and the pin checks only them, so nothing in the radio
  // setup can supply test.fails' expected failure.
  const PATH_REPLY_HEX = '2100f3694d46f0dd2cd6f117af548f927b802e5121f6';

  test('a DM to a contact with no known route logs her flood PATH reply', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    radio.knows(alice);
    const { app } = await connectWithPacketLog(transport);

    await app.settle(app.send(keyOf(alice), 'one'), 15_000);

    expect(meshRows().map((r) => r.payloadHex)).toEqual([PATH_REPLY_HEX]);
    expect(decode(meshRows()[0])).toMatchObject({ routeType: RouteType.Flood, payloadType: PayloadType.Path });
  });

  test.fails('a PATH reply is not summarised with a path length read from its ciphertext', () => {
    expect(summarizePacket(PATH_REPLY_HEX).detail ?? '').not.toMatch(/path len=/);
  });
});

// Retention does not depend on firmware: one profile is enough.
describe('Packet Log retention over a mock radio', () => {
  const test = mockRadioTest('fw-1.19');

  async function postBurst(world: World, from: ReturnType<World['companion']>, n: number) {
    await world.play((s) => {
      for (let i = 0; i < n; i++) s.channelPost({ from, channel: 'Public', text: `post ${i}` }).wait('1s');
      s.wait('2s');
    });
  }

  test('stored history keeps only the newest packets', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live } = await connectWithPacketLog(transport);
    await setRetention(app, { liveBufferSize: 2_000, storedHistorySize: 4 });

    await postBurst(world, alice, 6);

    const stored = storedRows();
    const window = await live();
    expect(stored).toEqual(window.slice(-4));
    // The live log got everything; only disk is capped.
    expect(window.filter((p) => p.kind === 'mesh')).toHaveLength(6);
  });

  test('a stored history of 0 writes nothing, but the live log still gets every packet', async ({
    world,
    radio,
    transport,
  }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    const { app, live } = await connectWithPacketLog(transport);
    await setRetention(app, { liveBufferSize: 2_000, storedHistorySize: 0 });

    await postBurst(world, alice, 3);

    expect(storedRows()).toEqual([]);
    expect((await live()).filter((p) => p.kind === 'mesh')).toHaveLength(3);
    expect(((await app.get('/api/state/snapshot')).body as StateSnapshot).packets).toEqual([]);
  });

  test('the snapshot serves no more than the live buffer, newest last', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, DEFAULT_LINK);
    const { app } = await connectWithPacketLog(transport);
    const liveBufferSize = PACKET_LOG_BOUNDS.liveBufferSize.min;
    await setRetention(app, { liveBufferSize, storedHistorySize: 10_000 });

    // The handshake alone logs ~100 frames; top it up past the live buffer.
    const missing = liveBufferSize - storedRows().length + 5;
    await postBurst(world, alice, Math.max(missing, 5));

    const stored = storedRows();
    expect(stored.length).toBeGreaterThan(liveBufferSize);
    const snap = (await app.get('/api/state/snapshot')).body as StateSnapshot;
    expect(snap.packets).toEqual(stored.slice(-liveBufferSize));
  });

  test('the radio’s private key shows in the live log but is never written to disk', async ({ world, radio, transport }) => {
    world.link(radio, world.companion({ name: 'Alice' }), DEFAULT_LINK);
    const { app, live } = await connectWithPacketLog(transport);

    // Nothing in coresense asks for it; a raw EXPORT_PRIVATE_KEY on the link
    // stands in for any tool that does.
    await transport.send(Uint8Array.of(23));
    await app.advance(1_000);

    expect(radio).toHaveResponded('PRIVATE_KEY');
    expect((await live()).some((p) => p.kind === 'companion' && p.codeName === 'RESP_PRIVATE_KEY')).toBe(true);
    expect(storedRows().some((p) => p.codeName === 'RESP_PRIVATE_KEY')).toBe(false);
    const prv = toHex(radio.identity.privateKey);
    expect(storedRows().some((p) => p.hex.includes(prv.slice(0, 32)))).toBe(false);
  });
});
