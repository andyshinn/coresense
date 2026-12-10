import { Buffer } from 'node:buffer';
import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { type MeshCoreSession, type Models, Protocol } from '@andyshinn/meshcore-ts';
import { describe } from 'vitest';
import { bus } from '../../../src/main/events/bus';
import { stateHolder } from '../../../src/main/state/holder';
import { meshLockHolder, tryAcquireMeshLock } from '../../../src/main/telemetry/meshLock';
import { transportManager } from '../../../src/main/transport/manager';
import { APP_OWNER, replyRouter } from '../../../src/main/transport/replyRouter';
import { attachBridgeClient, type BridgeLink, bridgeHub, connectBridgeSession, tapRadio } from '../../support/bridge';
import { connectApp, DEFAULT_LINK, keyOf, type Mesh, mockRadioTest, PROFILES } from '../../support/mock-radio';

// The TCP bridge (src/main/bridge) end to end: coresense's real stack is
// connected to a mock radio, and external MeshCore clients share that radio
// through the bridge hub — the hub forwards their commands on coresense's own
// link, fans the radio's frames out to them, and replays the message inbox per
// client (drain.ts / inboxCache.ts).
//
// The clients are in-memory BridgeClients attached to the hub, not real TCP
// sockets: the suite runs on fake timers, which do not wait for socket I/O,
// and scripting a client frame by frame needs control over how its writes
// interleave with the radio's replies. tests/support/bridge.ts explains the
// choice; tcp.ts's framing and socket lifecycle are covered on real time by
// tests/integration/bridge/tcp.test.ts.
//
// "phone" / "tablet" are real meshcore-ts sessions, as a phone app on the
// bridge would be. The other clients are scripted a frame at a time.

const { CMD, RESP, PUSH } = Protocol;
const DM_FRAMES: number[] = [RESP.CONTACT_MSG_RECV, RESP.CONTACT_MSG_RECV_V3];
const CHANNEL_FRAMES: number[] = [RESP.CHANNEL_MSG_RECV, RESP.CHANNEL_MSG_RECV_V3];

/** The hub's send-queue cap (SEND_QUEUE_MAX in bridge/hub.ts). */
const SEND_QUEUE_MAX = 100;

function bodies(rows: Models.Message[]) {
  return rows.map((m) => m.body);
}

/** What a bridge client's own session stored for a conversation. */
function clientRows(session: MeshCoreSession, key: string) {
  return bodies(session.state.getMessagesForKey(key));
}

/** How many frames with these codes the hub handed this client. */
function framesOf(link: BridgeLink, codes: number[]) {
  return link.received.filter((f) => codes.includes(f[0])).length;
}

/** A promise's outcome, without letting a rejection go unhandled while fake
 *  time is advanced past it. */
function settled<T>(p: Promise<T>): Promise<PromiseSettledResult<T>> {
  return Promise.allSettled([p]).then(([r]) => r);
}

/** Every bus error message raised from now on. */
function collectErrors(): string[] {
  const errors: string[] = [];
  bus.on('errorMessage', (msg: string) => errors.push(msg));
  return errors;
}

describe.each(PROFILES)('TCP bridge over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('sharing the radio', () => {
    test('a reply the radio drops for a bridge client does not cost coresense its next command', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      transport.faults.replyTo('GET_DEVICE_TIME', { drop: true });

      phone.write([CMD.GET_DEVICE_TIME]);
      await app.advance(10);
      const res = await app.send(keyOf(alice), 'after the lost reply');
      await app.advance(10_000);

      expect(res.status).toBe(200);
      expect(alice.messages.map((m) => m.text)).toEqual(['after the lost reply']);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['after the lost reply', 'ack']]);
      // …and the phone is not handed coresense's RESP_SENT in place of its
      // lost reply (pushes still reach it, as they reach everyone).
      expect(phone.received.filter((f) => f[0] < 0x80)).toEqual([]);
    });

    test('a bridge client’s command that can’t get its turn is dropped, not sent among coresense’s replies', async ({
      radio,
      transport,
    }) => {
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      const errors = collectErrors();
      radio.frameLog.mark('before');
      // coresense's write still in progress (a slow BLE write): its reply is
      // due once it lands.
      replyRouter.noteCommand(APP_OWNER, Uint8Array.from([CMD.GET_BATT_AND_STORAGE]));

      phone.write([CMD.GET_DEVICE_TIME]);
      await app.advance(11_000);

      expect(radio).not.toHaveReceivedCommand('GET_DEVICE_TIME', undefined, { since: 'mark' });
      expect(phone.received).toEqual([]);
      expect(errors).toContainEqual(expect.stringMatching(/dropped a command .* \(radio busy\)/));
    });

    test('coresense’s channel removal that can’t get its turn is refused, and radio and app still agree', async ({
      radio,
      transport,
    }) => {
      bridgeHub();
      const app = await connectApp(tapRadio(transport));
      radio.frameLog.mark('before');
      // A bridge client holds the turn for 3 s — past the library's 2 s wait
      // for SET_CHANNEL's ack, so sending it once the turn frees would remove
      // the slot on the radio while coresense reports the removal failed.
      const theirs = replyRouter.noteCommand('phone', Uint8Array.from([CMD.GET_BATT_AND_STORAGE]));

      const removed = app.post(`/api/channels/${encodeURIComponent('ch:Public')}/remove-from-device`);
      await app.advance(3_000);
      replyRouter.forget(theirs);
      await app.advance(10_000);

      expect((await removed).status).not.toBe(200);
      expect(radio).not.toHaveReceivedCommand('SET_CHANNEL', undefined, { since: 'mark' });
      expect(radio.state.channels.filter((c) => c.name).map((c) => c.name)).toContain('Public');
      expect(
        stateHolder()
          .getChannels()
          .find((c) => c.name === 'Public')?.idx,
      ).toBe(0);
    });

    test('a bridge client’s handshake is answered by the radio and coresense keeps working', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      radio.frameLog.mark('coresense connected');

      const phone = await connectBridgeSession(hub, { appName: 'phone' });

      expect(radio).toHaveReceivedCommand('APP_START', { appName: 'phone' }, { since: 'mark' });
      expect(phone.session.getSyncProgress().phase).toBe('done');
      expect(phone.session.state.getOwner()?.name).toBe('Base');
      expect(phone.session.state.getContacts().map((c) => c.name)).toEqual(['Alice']);
      expect(phone.session.state.getChannels().map((c) => c.name)).toContain('Public');
      expect(hub.getStatus().tcpClients).toBe(1);
      // coresense saw the whole exchange go by and still drives the radio.
      const res = await app.send(keyOf(alice), 'still here');
      await app.advance(10_000);
      expect(res.status).toBe(200);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['still here', 'ack']]);
    });
    test('a reply goes only to the bridge client whose command it answers', async ({ radio, transport }) => {
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      const tablet = attachBridgeClient(hub);

      phone.write([CMD.GET_DEVICE_TIME]);
      tablet.write([CMD.GET_BATT_AND_STORAGE]);
      await app.advance(2_000);

      expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
      expect(phone.received.map((f) => f[0])).toEqual([RESP.CURR_TIME]);
      expect(tablet.received.map((f) => f[0])).toEqual([RESP.BATT_AND_STORAGE]);
    });
  });

  describe('inbound messages', () => {
    test('a DM reaches coresense and two bridge clients, once each', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });

      await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('5s'));

      expect(bodies(app.dms(alice))).toEqual(['psst']);
      for (const client of [phone, tablet]) {
        expect(clientRows(client.session, keyOf(alice))).toEqual(['psst']);
        expect(framesOf(client.link, DM_FRAMES)).toBe(1);
      }
    });

    test('a channel post reaches coresense and two bridge clients, once each', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'hello all' }).wait('5s'));

      expect(bodies(app.channelMessages('Public'))).toEqual(['hello all']);
      for (const client of [phone, tablet]) {
        expect(clientRows(client.session, 'ch:Public')).toEqual(['hello all']);
        expect(framesOf(client.link, CHANNEL_FRAMES)).toBe(1);
      }
    });

    test('a burst of DMs and posts reaches every party in full while they all drain at once', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'a1' })
          .channelPost({ from: bob, channel: 'Public', text: 'p1' })
          .dm({ from: bob, text: 'b1' })
          .wait('300ms')
          .dm({ from: alice, text: 'a2' })
          .channelPost({ from: alice, channel: 'Public', text: 'p2' })
          .wait('10s'),
      );

      expect(bodies(app.dms(alice)).sort()).toEqual(['a1', 'a2']);
      expect(bodies(app.dms(bob))).toEqual(['b1']);
      expect(bodies(app.channelMessages('Public')).sort()).toEqual(['p1', 'p2']);
      for (const client of [phone, tablet]) {
        expect(clientRows(client.session, keyOf(alice)).sort()).toEqual(['a1', 'a2']);
        expect(clientRows(client.session, keyOf(bob))).toEqual(['b1']);
        expect(clientRows(client.session, 'ch:Public').sort()).toEqual(['p1', 'p2']);
        expect(framesOf(client.link, [...DM_FRAMES, ...CHANNEL_FRAMES])).toBe(5);
      }
    });

    test('DMs queued on the radio before anyone connected reach coresense and a later bridge client, once each', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) =>
        s.dm({ from: alice, text: 'early 1' }).wait('5s').dm({ from: alice, text: 'early 2' }).wait('5s'),
      );
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      // coresense's handshake popped both off the radio; the hub kept a copy.
      expect(bodies(app.dms(alice))).toEqual(['early 1', 'early 2']);

      const phone = await connectBridgeSession(hub);

      expect(clientRows(phone.session, keyOf(alice))).toEqual(['early 1', 'early 2']);
      expect(framesOf(phone.link, DM_FRAMES)).toBe(2);
      // …and it keeps draining: a live DM afterwards arrives too.
      await world.play((s) => s.dm({ from: alice, text: 'live' }).wait('5s'));
      expect(clientRows(phone.session, keyOf(alice))).toEqual(['early 1', 'early 2', 'live']);
      expect(bodies(app.dms(alice))).toEqual(['early 1', 'early 2', 'live']);
    });

    /** A channel post queued on the radio before anyone connected; coresense
     *  connects and drains it, then a bridge client connects and a live DM
     *  arrives. */
    async function postQueuedBeforeClient({ world, radio, transport }: Mesh) {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'early post' }).wait('5s'));
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      const promptsBeforeLive = phone.link.receivedOf(PUSH.MSG_WAITING).length;
      await world.play((s) => s.dm({ from: alice, text: 'live' }).wait('5s'));
      return { alice, app, phone, promptsBeforeLive };
    }

    test('a channel post queued before anyone connected, and a DM after a bridge client joined, reach coresense', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, app, phone, promptsBeforeLive } = await postQueuedBeforeClient({ world, radio, transport });

      expect(bodies(app.channelMessages('Public'))).toEqual(['early post']);
      expect(bodies(app.dms(alice))).toEqual(['live']);
      expect(phone.session.getSyncProgress().phase).toBe('done');
      // The hub handed the phone the queued post, and prompted it about the
      // live DM.
      expect(framesOf(phone.link, CHANNEL_FRAMES)).toBe(1);
      expect(phone.link.receivedOf(PUSH.MSG_WAITING).length).toBeGreaterThan(promptsBeforeLive);
    });

    // meshcore-ts bug, two consequences pinned separately below: the bridge
    // prompts a newly attached client with a MSG_WAITING before its APP_START,
    // so the client's session drains the cached backlog during its handshake,
    // before it has enumerated the channel slots. Its channel-message handler
    // (channelMessagesFeature) then warns "doesn't match any known channel
    // slot", drops the post, and returns WITHOUT pumping the next GET_NEXT_MSG
    // (the `!parsed` early return has the same gap), so `rt.drain.busy` stays
    // true for good and every later MSG_WAITING only sets `pending`. Setup is
    // checked by the sibling test above; each pin fails only on its final
    // assertion.

    // Right behaviour: the handler pumps on every exit while draining, so the
    // prompt about the live DM (sibling: it arrives) is acted on.
    test.fails('a bridge client keeps draining after its backlog held a post for a channel it did not know yet', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, phone } = await postQueuedBeforeClient({ world, radio, transport });

      expect(clientRows(phone.session, keyOf(alice))).toEqual(['live']);
    });

    // Right behaviour: a post replayed before the client knows the channel is
    // still stored once it does (or the client does not drain before it has
    // the channel list).
    test.fails('a channel post queued before a bridge client connected reaches it', async ({ world, radio, transport }) => {
      const { phone } = await postQueuedBeforeClient({ world, radio, transport });

      expect(clientRows(phone.session, 'ch:Public')).toEqual(['early post']);
    });

    test('a bridge client that reconnects gets what arrived while it was away, and nothing twice', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone', remoteIp: '10.1.1.1' });
      await world.play((s) => s.dm({ from: alice, text: 'before' }).wait('5s'));
      expect(clientRows(phone.session, keyOf(alice))).toEqual(['before']);

      phone.link.disconnect();
      phone.session.stop();
      await world.play((s) => s.dm({ from: alice, text: 'while away' }).wait('5s'));
      // Same address, same app name: the same inbox identity.
      const again = await connectBridgeSession(hub, { appName: 'phone', remoteIp: '10.1.1.1' });

      expect(clientRows(again.session, keyOf(alice))).toEqual(['while away']);
      expect(framesOf(again.link, DM_FRAMES)).toBe(1);
      expect(bodies(app.dms(alice))).toEqual(['before', 'while away']);
    });

    test('a brand-new bridge client is replayed the backlog the hub holds', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      await world.play((s) => s.dm({ from: alice, text: 'one' }).wait('5s').dm({ from: alice, text: 'two' }).wait('5s'));

      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });

      expect(clientRows(phone.session, keyOf(alice))).toEqual(['one', 'two']);
      expect(clientRows(tablet.session, keyOf(alice))).toEqual(['one', 'two']);
    });

    test('after the radio link drops and comes back, a bridge client gets the new link’s messages', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      await world.play((s) => s.dm({ from: alice, text: 'first link' }).wait('5s'));
      expect(hub.getStatus().radioConnected).toBe(true);

      transport.faults.disconnect();
      await app.advance(1_000);
      expect(hub.getStatus().radioConnected).toBe(false);
      await world.play((s) => s.dm({ from: alice, text: 'while the link was down' }).wait('5s'));
      transport.reconnect();
      await app.advance(10_000);
      expect(hub.getStatus().radioConnected).toBe(true);
      await world.play((s) => s.dm({ from: alice, text: 'second link' }).wait('5s'));

      expect(bodies(app.dms(alice))).toEqual(['first link', 'while the link was down', 'second link']);
      expect(clientRows(phone.session, keyOf(alice))).toEqual(['first link', 'while the link was down', 'second link']);
    });
  });

  describe('outbound messages', () => {
    /** A bridge client DMs Alice, a neighbour, and the ack comes back. */
    async function phoneSendsDm({ world, radio, transport }: Mesh) {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      const states: string[] = [];
      phone.session.events.on('messageState', (id, state) => states.push(`${id}:${state}`));
      const res = await phone.session.sendDmText(keyOf(alice), 'from the phone', 'phone-1');
      await app.advance(10_000);
      return { alice, app, res, states };
    }

    test('a DM sent by a bridge client goes on air and is acknowledged to that client', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, res, states } = await phoneSendsDm({ world, radio, transport });

      expect(res.ok).toBe(true);
      expect(alice.messages.map((m) => m.text)).toEqual(['from the phone']);
      expect(states).toEqual(['phone-1:sent', 'phone-1:ack']);
      expect(radio).toHavePushed('SEND_CONFIRMED');
    });

    // Intended (decided by the user): a DM a bridge client sends shows in
    // coresense's conversation with that contact, as one of this radio's own
    // outgoing messages (no sender key) — coresense controls how it displays
    // data, and bridge clients' channel posts show there too (see below). The
    // hub used to mirror only SEND_CHAN_TXT_MSG; bridge/dmMirror.ts records a
    // client's SEND_TXT_MSG once the radio accepts it. Setup is checked by the
    // sibling test above.
    test('a DM sent by a bridge client shows in coresense’s conversation with that contact', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, app } = await phoneSendsDm({ world, radio, transport });

      expect(app.dms(alice).map((m) => [m.body, m.fromPublicKeyHex ?? 'outgoing'])).toEqual([
        ['from the phone', 'outgoing'],
      ]);
    });

    test('a bridge client’s mirrored DM is marked acknowledged when the contact acks it', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, app } = await phoneSendsDm({ world, radio, transport });

      expect(radio).toHavePushed('SEND_CONFIRMED');
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['from the phone', 'ack']]);
    });

    test('a bridge client’s DM to a contact coresense has not synced yet shows once it has', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      // The radio learns Alice after coresense's contact sync, as when a
      // bridge client adds her.
      radio.knows(alice);
      const phone = attachBridgeClient(hub);
      const text = Buffer.from('hi new friend', 'utf8');
      const frame = Buffer.alloc(13 + text.length);
      frame[0] = CMD.SEND_TXT_MSG;
      frame.writeUInt32LE(1_700_000_000, 3);
      Buffer.from(alice.publicKey).copy(frame, 7, 0, 6);
      text.copy(frame, 13);

      phone.write(frame);
      await app.advance(10_000);
      expect(phone.receivedOf(RESP.SENT)).toHaveLength(1);
      expect(alice.messages.map((m) => m.text)).toEqual(['hi new friend']);
      expect(app.dms(alice)).toEqual([]);

      const refresh = app.post('/api/contacts/refresh');
      await app.advance(10_000);
      expect(await refresh).toMatchObject({ status: 200 });

      expect(app.dms(alice).map((m) => [m.body, m.state, m.fromPublicKeyHex ?? 'outgoing'])).toEqual([
        ['hi new friend', 'ack', 'outgoing'],
      ]);
    });

    test('a bridge client’s DM the radio never accepts leaves no row in coresense', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      // The radio's RESP_SENT never arrives, as if the send failed.
      transport.faults.replyTo('SEND_TXT_MSG', { drop: true });
      const text = Buffer.from('nobody home', 'utf8');
      const frame = Buffer.alloc(13 + text.length);
      frame[0] = CMD.SEND_TXT_MSG;
      frame.writeUInt32LE(1_700_000_000, 3);
      Buffer.from(alice.publicKey).copy(frame, 7, 0, 6);
      text.copy(frame, 13);

      phone.write(frame);
      await app.advance(5_000);

      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'nobody home' });
      expect(phone.receivedOf(RESP.SENT)).toEqual([]);
      expect(app.dms(alice)).toEqual([]);
    });

    // Intended (decided by the user): coresense's own channel posts and DMs are
    // NOT sent to bridge clients. The official MeshCore client has no good way
    // to show messages its radio sent on someone else's behalf, so the hub
    // mirrors nothing of coresense's sends — unlike a bridge client's channel
    // posts, which are mirrored to coresense and the other clients.
    test('coresense’s own channel posts and DMs are not sent to bridge clients', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });
      const promptsBefore = [phone, tablet].map((c) => c.link.receivedOf(PUSH.MSG_WAITING).length);

      const post = await app.send('ch:Public', 'post from coresense');
      const dm = await app.send(keyOf(alice), 'dm from coresense');
      await app.advance(10_000);

      expect([post.status, dm.status]).toEqual([200, 200]);
      // They went out (and Hilltop relayed the post back within earshot)…
      expect(alice.channelMessages.map((m) => m.message)).toEqual(['post from coresense']);
      expect(alice.messages.map((m) => m.text)).toEqual(['dm from coresense']);
      expect(bodies(app.channelMessages('Public'))).toEqual(['post from coresense']);
      expect(bodies(app.dms(alice))).toEqual(['dm from coresense']);
      // …but no bridge client was handed either one, or prompted to drain.
      for (const [i, client] of [phone, tablet].entries()) {
        expect(framesOf(client.link, [...DM_FRAMES, ...CHANNEL_FRAMES])).toBe(0);
        expect(client.link.receivedOf(PUSH.MSG_WAITING)).toHaveLength(promptsBefore[i]);
        expect(clientRows(client.session, 'ch:Public')).toEqual([]);
        expect(clientRows(client.session, keyOf(alice))).toEqual([]);
      }
    });

    /** coresense DMs Bob (a contact, but out of range: he never acks) while
     *  a bridge client's DM to Alice is in flight. The phone's reply is held
     *  1 s so the two sends reliably overlap; on a real link any overlap does
     *  it. */
    async function dmsInFlightTogether({ world, radio, transport }: Mesh) {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice, bob);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      const phoneStates: string[] = [];
      phone.session.events.on('messageState', (id, state) => phoneStates.push(`${id}:${state}`));

      transport.faults.replyTo('SEND_TXT_MSG', { delay: '1s' }, { text: 'from the phone' });
      const theirs = settled(phone.session.sendDmText(keyOf(alice), 'from the phone', 'phone-1'));
      await app.advance(10);
      const ours = await app.send(keyOf(bob), 'from coresense');
      await app.advance(30_000);
      return { alice, bob, app, ours, theirs: await theirs, phoneStates };
    }

    test('a DM from coresense and one from a bridge client in flight together both go out', async ({
      world,
      radio,
      transport,
    }) => {
      const { alice, bob, app, ours, theirs, phoneStates } = await dmsInFlightTogether({ world, radio, transport });

      expect(theirs).toMatchObject({ status: 'fulfilled', value: { ok: true } });
      expect(phoneStates).toEqual(['phone-1:sent', 'phone-1:ack']);
      expect(alice.messages.map((m) => m.text)).toEqual(['from the phone']);
      expect(ours.status).toBe(200);
      expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'from coresense' });
      expect(bob.messages).toEqual([]);
      expect(bodies(app.dms(bob))).toEqual(['from coresense']);
    });

    // The hub writes a bridge client's commands on the same link as
    // coresense's own MeshCoreSession, and used to fan every reply out to all
    // of them, so coresense's session also received the client's RESP_SENT
    // and — the companion protocol has no correlation id — took it as the
    // answer to its own pending SEND_TXT_MSG. Its DM to Bob, who never got it,
    // was then marked 'ack' when Alice acked the phone's DM. Replies are now
    // routed to whoever wrote the command they answer, by write order
    // (transport/replyRouter.ts), and coresense's session never sees a
    // client's. Setup is checked by the sibling test above.
    test('a bridge client’s DM ack is not taken as coresense’s', async ({ world, radio, transport }) => {
      const { bob, app } = await dmsInFlightTogether({ world, radio, transport });

      expect(app.dms(bob).map((m) => m.state)).not.toContain('ack');
    });

    // Intended: a bridge client's channel post shows in coresense (as this
    // radio's own outgoing post) and in the other bridge clients.
    test('a channel post from a bridge client goes on air once, shows in coresense once and reaches the other client', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub, { appName: 'phone' });
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });

      const res = await phone.session.sendChannelText('ch:Public', 'from the phone');
      await app.advance(10_000);

      expect(res.ok).toBe(true);
      expect(alice.channelMessages.map((m) => [m.sender, m.message])).toEqual([['Base', 'from the phone']]);
      expect(world.onAir.filter((p) => p.from === radio.id && p.payloadType === 'GRP_TXT')).toHaveLength(1);
      const rows = app.channelMessages('Public');
      expect(rows.map((m) => [m.body, m.state])).toEqual([['from the phone', 'sent']]);
      expect(rows[0].fromPublicKeyHex).toBeUndefined();
      expect(clientRows(tablet.session, 'ch:Public')).toEqual(['from the phone']);
      // The sender is not echoed its own post.
      expect(framesOf(phone.link, CHANNEL_FRAMES)).toBe(0);
    });

    test('coresense’s channel send counts only its own relays while a bridge client posts too', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(hill, alice, DEFAULT_LINK);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);

      const ours = await app.send('ch:Public', 'from coresense');
      await app.advance(300);
      await phone.session.sendChannelText('ch:Public', 'from the phone');
      await app.advance(10_000);

      expect(alice.channelMessages.map((m) => m.message)).toEqual(['from coresense', 'from the phone']);
      const row = app.channelMessages('Public').find((m) => m.id === ours.body.id);
      expect(row).toMatchObject({ body: 'from coresense', state: 'heard' });
      expect(row?.meta?.timesHeard).toBe(1);
    });
  });

  describe('the hub under stress', () => {
    test('a client that hangs up while it leads the drain does not stall the client waiting behind it', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const leader = attachBridgeClient(hub, { remoteIp: '10.2.0.1' });
      const follower = attachBridgeClient(hub, { remoteIp: '10.2.0.2' });
      // On the MSG_WAITING push both ask for the next message at once — before
      // coresense's own drain, which waits 250 ms — so the leader's request
      // goes to the radio and the follower's is parked behind it. Then the
      // leader hangs up before the radio answers.
      leader.onData((frame) => {
        if (frame[0] !== PUSH.MSG_WAITING || leader.closed) return;
        leader.write([CMD.GET_NEXT_MSG]);
        follower.write([CMD.GET_NEXT_MSG]);
        leader.disconnect();
      });
      // The follower then drains like a client does: until NO_MORE_MESSAGES.
      follower.onData((frame) => {
        if ([...DM_FRAMES, ...CHANNEL_FRAMES].includes(frame[0])) follower.write([CMD.GET_NEXT_MSG]);
      });

      await world.play((s) => s.dm({ from: alice, text: 'contested' }).wait('5s'));

      expect(leader.closed).toBe(true);
      // It hung up with its request in flight: the hub had nothing cached to
      // answer it with.
      expect(framesOf(leader, DM_FRAMES)).toBe(0);
      expect(framesOf(follower, DM_FRAMES)).toBe(1);
      expect(follower.receivedOf(RESP.NO_MORE_MESSAGES)).toHaveLength(1);
      expect(bodies(app.dms(alice))).toEqual(['contested']);

      // The leader never got it; back under the same identity, it does.
      const back = attachBridgeClient(hub, { remoteIp: '10.2.0.1' });
      await app.advance(10);
      expect(back.receivedOf(PUSH.MSG_WAITING)).toHaveLength(1);
      back.write([CMD.GET_NEXT_MSG]);
      await app.advance(10);
      expect(framesOf(back, DM_FRAMES)).toBe(1);
    });

    test('a client that hangs up with commands still queued does not wedge the hub', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });
      radio.frameLog.mark('clients connected');
      const flaky = attachBridgeClient(hub);

      for (let i = 0; i < 20; i++) flaky.write([CMD.GET_DEVICE_TIME]);
      flaky.disconnect();
      const res = await app.send(keyOf(alice), 'meanwhile');
      await app.advance(10_000);
      await world.play((s) => s.dm({ from: alice, text: 'and back' }).wait('5s'));

      expect(hub.getStatus().tcpClients).toBe(1);
      // Whether a gone client's queued commands still run is not the point
      // (today they do); the hub working on afterwards is.
      expect(res.status).toBe(200);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['meanwhile', 'ack'],
        ['and back', 'received'],
      ]);
      expect(clientRows(tablet.session, keyOf(alice))).toEqual(['and back']);
    });

    test('the send queue holds SEND_QUEUE_MAX commands behind the one in flight and drops the rest with an error', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const tablet = await connectBridgeSession(hub, { appName: 'tablet' });
      radio.frameLog.mark('clients connected');
      const errors = collectErrors();
      const flood = attachBridgeClient(hub);
      const deviceTimes = () =>
        radio.frameLog.since().filter((e) => e.kind === 'command' && e.type === 'GET_DEVICE_TIME').length;

      for (let i = 0; i < 150; i++) flood.write([CMD.GET_DEVICE_TIME]);
      await app.advance(1_000);

      const accepted = SEND_QUEUE_MAX + 1;
      expect(deviceTimes()).toBe(accepted);
      expect(flood.receivedOf(RESP.CURR_TIME)).toHaveLength(accepted);
      const dropped = errors.filter((e) => e.startsWith('Bridge: send queue full'));
      expect(dropped).toHaveLength(150 - accepted);
      expect(dropped[0]).toContain(flood.client.remoteAddr);

      // Once the queue has drained it takes commands again, and the radio still
      // serves coresense and the other client.
      flood.write([CMD.GET_DEVICE_TIME]);
      await app.advance(100);
      expect(deviceTimes()).toBe(accepted + 1);
      const res = await app.send(keyOf(alice), 'after the flood');
      await app.advance(10_000);
      expect(res.status).toBe(200);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
      await world.play((s) => s.dm({ from: alice, text: 'reply' }).wait('5s'));
      expect(clientRows(tablet.session, keyOf(alice))).toEqual(['reply']);
    });

    test('a command from a client while no radio is attached is dropped with an error', async ({
      world,
      radio,
      transport,
    }) => {
      world.link(radio, world.companion({ name: 'Alice' }), DEFAULT_LINK);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      radio.frameLog.mark('connected');
      const errors = collectErrors();
      const client = attachBridgeClient(hub);

      transportManager.clearTransport();
      client.write([CMD.GET_DEVICE_TIME]);
      await app.advance(100);

      expect(errors).toEqual([expect.stringMatching(/^Bridge: dropped 1 bytes from .* \(no radio\)$/)]);
      expect(radio).not.toHaveReceivedCommand('GET_DEVICE_TIME', undefined, { since: 'mark' });
    });
  });

  describe('repeater admin', () => {
    const ADMIN = 'hunter2';

    test('a bridge client logs in and runs CLI without coresense adopting the session or storing the replies', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      const key = keyOf(hill);

      const login = phone.session.repeaterLogin(key, ADMIN);
      await app.advance(5_000);
      await expect(login).resolves.toMatchObject({ isAdmin: true, role: 'admin' });
      const reply = phone.session.repeaterSendCli(key, 'get name');
      await app.advance(10_000);
      await expect(reply).resolves.toBe('> Hilltop');

      expect(hill.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);
      expect((await app.get(`/api/repeater/${encodeURIComponent(key)}/session`)).body).toEqual({ session: null });
      // A bridge client's remote CLI command is not a DM, so it stays out of
      // coresense's conversation even once client DMs are mirrored there.
      expect(app.dms(hill)).toEqual([]);
      expect(clientRows(phone.session, key)).toEqual([]);
    });

    test('coresense logs in and runs CLI on a repeater a bridge client is logged in to', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);
      const key = keyOf(hill);
      const theirs = phone.session.repeaterLogin(key, ADMIN);
      await app.advance(5_000);
      await theirs;

      const ours = app.post(`/api/repeater/${encodeURIComponent(key)}/login`, { password: ADMIN });
      await app.advance(10_000);
      const cli = app.post(`/api/repeater/${encodeURIComponent(key)}/cli`, { command: 'get name' });
      await app.advance(10_000);

      expect(await ours).toMatchObject({ status: 200, body: { session: { contactKey: key, role: 'admin' } } });
      expect(await cli).toMatchObject({ status: 200, body: { reply: '> Hilltop' } });
      expect(app.dms(hill)).toEqual([]);
    });

    test('coresense’s login reply is not taken by a bridge client logging in to the same repeater', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);

      const ours = app.post(`/api/repeater/${encodeURIComponent(keyOf(hill))}/login`, { password: ADMIN });
      await app.advance(50);
      // The phone's login queues behind coresense's for the mesh lock, so
      // coresense's LOGIN_SUCCESS from Hilltop arrives while the phone waits.
      const theirs = settled(phone.session.repeaterLogin(keyOf(hill), 'wrong password'));
      await app.advance(30_000);

      expect(await ours).toMatchObject({ status: 200, body: { session: { role: 'admin' } } });
      expect(await theirs).toMatchObject({ status: 'rejected' });
      expect(radio).toHaveReceivedCommand('SEND_LOGIN', { password: 'wrong password' });
    });

    test('a bridge client’s mesh request still waiting for the lock is not sent once the client hangs up', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      const release = tryAcquireMeshLock('telemetry', toHex(hill.publicKey));
      radio.frameLog.mark('lock held');

      phone.write([CMD.SEND_LOGIN, ...hill.publicKey, ...Buffer.from(ADMIN)]);
      await app.advance(1_000);
      phone.disconnect();
      release?.();
      await app.advance(10_000);

      expect(radio).not.toHaveReceivedCommand('SEND_LOGIN', undefined, { since: 'mark' });
      expect(meshLockHolder()).toBeNull();
    });

    test('coresense’s binary request’s reply is not handed to bridge clients', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = attachBridgeClient(hub);
      const key = encodeURIComponent(keyOf(hill));
      const login = app.post(`/api/repeater/${key}/login`, { password: ADMIN });
      await app.advance(10_000);
      expect(await login).toMatchObject({ status: 200 });

      const acl = app.post(`/api/repeater/${key}/acl`);
      await app.advance(10_000);

      expect(await acl).toMatchObject({ status: 200 });
      expect(radio).toHavePushed('BINARY_RESPONSE');
      expect(phone.receivedOf(PUSH.BINARY_RESPONSE)).toEqual([]);
      expect(phone.receivedOf(PUSH.LOGIN_SUCCESS)).toEqual([]);
    });

    /** coresense logs in to Hilltop; 50 ms later, before Hilltop answers, a
     *  bridge client logs in to Vale. */
    async function loginsInFlightTogether({ world, radio, transport }: Mesh) {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      const vale = world.repeater({ name: 'Vale', password: 'vale-pw' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(radio, vale, DEFAULT_LINK);
      radio.knows(hill, vale);
      const hub = bridgeHub();
      const app = await connectApp(tapRadio(transport));
      const phone = await connectBridgeSession(hub);

      const ours = app.post(`/api/repeater/${encodeURIComponent(keyOf(hill))}/login`, { password: ADMIN });
      await app.advance(50);
      const theirs = settled(phone.session.repeaterLogin(keyOf(vale), 'vale-pw'));
      await app.advance(30_000);
      return { hill, ours: await ours, theirs: await theirs };
    }

    test('a bridge client’s login while coresense’s is in flight succeeds, and both repeaters accept theirs', async ({
      world,
      radio,
      transport,
    }) => {
      const { hill, ours, theirs } = await loginsInFlightTogether({ world, radio, transport });

      expect(theirs).toMatchObject({ status: 'fulfilled', value: { isAdmin: true } });
      expect(radio).toHaveReceivedCommand('SEND_LOGIN', { publicKey: hill.publicKey });
      expect(hill.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);
      // coresense's own login ends one of two ways: the admin session it
      // should get, or the known failure pinned below — the radio never pushed
      // Hilltop's LOGIN_SUCCESS and the request timed out. Anything else is a
      // different fault, which this sibling catches so the pin cannot hide it.
      const hillPrefix = toHex(hill.publicKey).slice(0, 12);
      const hillLoginPushed = radio.frameLog.ofType('LOGIN_SUCCESS').some((e) => toHex(e.frame.pubKeyPrefix) === hillPrefix);
      const session = ours.body.session as { contactKey?: string; role?: string } | undefined;
      const outcome =
        ours.status === 200 && session?.contactKey === keyOf(hill) && session.role === 'admin' && hillLoginPushed
          ? 'admin session'
          : ours.status === 503 &&
              /^admin request login:[0-9a-f]+ timed out/.test(String(ours.body.error)) &&
              !hillLoginPushed
            ? 'pending login overwritten'
            : `unexpected: ${ours.status} ${JSON.stringify(ours.body)} (Hilltop LOGIN_SUCCESS pushed: ${hillLoginPushed})`;
      expect(['admin session', 'pending login overwritten']).toContain(outcome);
    });

    // Companion firmware tracks one pending login, so a second SEND_LOGIN
    // replaces the first and the first repeater's LOGIN_SUCCESS is never
    // pushed. coresense serialises its own admin requests behind the mesh lock
    // (telemetry/meshLock.ts) for that reason, but the hub used to forward a
    // bridge client's SEND_LOGIN straight to the radio, and coresense's login
    // timed out with a 503 although Hilltop accepted it. A client's mesh
    // request now waits for the lock and holds it until its reply is pushed
    // (bridge/meshRequests.ts), so neither kills the other's reply.
    test('a bridge client’s login does not kill coresense’s login in flight', async ({ world, radio, transport }) => {
      const { ours } = await loginsInFlightTogether({ world, radio, transport });

      expect(ours).toMatchObject({ status: 200, body: { session: { role: 'admin' } } });
    });
  });
});
