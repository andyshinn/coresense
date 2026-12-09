import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { DM_TEXT_BUDGET } from '../../../src/shared/messageBudget';
import { firstPathStats } from '../../../src/shared/messagePath';
import { connectApp, DEFAULT_LINK, keyOf, mockRadioTest, PROFILES, repeaterChain } from '../../support/mock-radio';

// Direct messages end to end against a mock radio: real ECDH-encrypted
// TXT_MSG / PATH / ACK packets on a simulated mesh, coresense's real
// SessionAdapter + holder + sqlite + /api routes on the companion side.

function contact(node: { publicKey: Uint8Array }) {
  const pk = toHex(node.publicKey);
  return stateHolder()
    .getContacts()
    .find((c) => c.publicKeyHex === pk);
}

describe.each(PROFILES)('direct messages over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('receiving', () => {
    test('a DM from a neighbour lands in that contact’s conversation', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const before = Date.now();
      await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('3s'));

      const rows = app.dms(alice);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        key: keyOf(alice),
        body: 'psst',
        fromPublicKeyHex: toHex(alice.publicKey),
        state: 'received',
      });
      expect(rows[0].ts).toBeGreaterThanOrEqual(before);
      expect(rows[0].sentTs).toBe(Math.floor(before / 1000) * 1000);
      expect(rows[0].meta?.snr).toBe(DEFAULT_LINK.snr);
      // The radio ACKs on its own; Alice hears it.
      expect(alice.awaitingAcks).toEqual([]);
    });

    // Fixed in meshcore-ts 0.10.0 (#39): inbound DM rows used to carry no hop
    // count at all, though CONTACT_MSG_RECV_V3 has path_len.
    test.for([0, 1, 3])('a DM over %i relay(s) reports its hop count', async (hops, { world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      repeaterChain(world, radio, alice, hops, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      await world.play((s) => s.dm({ from: alice, text: 'how far?' }).wait('10s'));

      const rows = app.dms(alice);
      expect(rows.map((m) => m.body)).toEqual(['how far?']);
      expect(firstPathStats(rows[0]).hops).toBe(hops);
    });

    test('a DM over three relays arrives once and is acknowledged', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      repeaterChain(world, radio, alice, 3, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      await world.play((s) => s.dm({ from: alice, text: 'long haul' }).wait('15s'));

      expect(app.dms(alice).map((m) => m.body)).toEqual(['long haul']);
      expect(alice.awaitingAcks).toEqual([]);
    });

    test('DMs from two contacts stay in their own conversations, in arrival order', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', rtc: { offset: '-3d' } });
      const bob = world.companion({ name: 'Bob', rtc: { offset: '400d' } });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'a1' })
          .wait('2s')
          .dm({ from: bob, text: 'b1' })
          .wait('2s')
          .dm({ from: alice, text: 'a2' })
          .wait('2s')
          .dm({ from: bob, text: 'b2' })
          .wait('2s')
          .dm({ from: alice, text: 'a3' })
          .wait('3s'),
      );

      expect(app.dms(alice).map((m) => m.body)).toEqual(['a1', 'a2', 'a3']);
      expect(app.dms(bob).map((m) => m.body)).toEqual(['b1', 'b2']);
      for (const rows of [app.dms(alice), app.dms(bob)]) {
        const ts = rows.map((m) => m.ts);
        expect(ts).toEqual([...ts].sort((a, b) => a - b));
      }
    });

    test('a DM bumps the sender’s last-heard time', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await app.advance(60_000);
      const before = Date.now();

      await world.play((s) => s.dm({ from: alice, text: 'still here' }).wait('3s'));

      expect(contact(alice)?.lastSeenMs).toBeGreaterThanOrEqual(before);
    });

    // Fixed in meshcore-ts 0.10.0 (#38): whenever our ACK was lost the sender's
    // firmware retried and the conversation showed the message up to 3 times.
    test('a retried DM the radio hears twice is shown once', async ({ world, radio, transport }) => {
      // The script replays what Alice's firmware sends when it misses our ACK:
      // the same message — same timestamp and text — with the next attempt
      // number. (The mock companion does not retry on its own, so a one-way
      // link would not produce these.)
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const sentAt = Math.floor(Date.now() / 1000);

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'did you get this?', sentAt, attempt: 0 })
          .wait('4s')
          .dm({ from: alice, text: 'did you get this?', sentAt, attempt: 1 })
          .wait('4s')
          .dm({ from: alice, text: 'did you get this?', sentAt, attempt: 2 })
          .wait('4s'),
      );

      expect(app.dms(alice).map((m) => m.body)).toEqual(['did you get this?']);
    });

    test('a DM from a node the radio has no contact for is not delivered', async ({ world, radio, transport }) => {
      const stranger = world.companion({ name: 'Stranger' });
      world.link(radio, stranger, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) => s.dm({ from: stranger, text: 'hello?' }).wait('5s'));

      expect(app.dms(stranger)).toEqual([]);
      expect(radio).not.toHavePushed('MSG_WAITING');
    });

    test('an advert adds the contact, and its next DM is delivered', async ({ world, radio, transport }) => {
      const carol = world.companion({ name: 'Carol' });
      world.link(radio, carol, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) => s.advert({ from: carol }).wait('5s').dm({ from: carol, text: 'now you know me' }).wait('5s'));

      expect(contact(carol)).toMatchObject({ name: 'Carol', kind: 'chat' });
      expect(app.dms(carol).map((m) => m.body)).toEqual(['now you know me']);
    });

    test('DMs and channel posts queued while no client was connected all arrive', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'dm 1' })
          .wait('20s')
          .channelPost({ from: bob, channel: 'Public', text: 'post 1' })
          .wait('20s')
          .dm({ from: bob, text: 'dm 2' })
          .wait('20s')
          .dm({ from: alice, text: 'dm 3' })
          .wait('20s'),
      );
      const app = await connectApp(radio.connectInProcess());

      expect(
        app
          .dms(alice)
          .map((m) => m.body)
          .sort(),
      ).toEqual(['dm 1', 'dm 3']);
      expect(app.dms(bob).map((m) => m.body)).toEqual(['dm 2']);
      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['post 1']);
    });

    test('a DM survives a dropped MSG_WAITING push', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      // Drop the next two radio→client frames: the RX-log push and MSG_WAITING.
      transport.faults.dropNext = 2;
      await world.play((s) => s.dm({ from: alice, text: 'lost tickle' }).wait('3s'));
      // Nothing told the app a message is waiting. The next tickle (or the
      // app's own poll) has to pick both up.
      await world.play((s) => s.dm({ from: alice, text: 'second' }).wait('60s'));

      // Sorted: both drain in one tick, and rows sharing a receive-millisecond
      // come back reversed (the ordering bug pinned in channel-messages.test.ts).
      expect(
        app
          .dms(alice)
          .map((m) => m.body)
          .sort(),
      ).toEqual(['lost tickle', 'second']);
    });
  });

  describe('sending', () => {
    test('a DM to a neighbour goes sending → sent → ack and is delivered once', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const res = await app.send(keyOf(alice), 'hi alice');
      expect(res).toMatchObject({ status: 200, body: { ok: true } });
      await app.advance(10_000);

      expect(alice.messages.map((m) => m.text)).toEqual(['hi alice']);
      const rows = app.dms(alice);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: res.body.id, body: 'hi alice', state: 'ack' });
      expect(rows[0].fromPublicKeyHex).toBeUndefined();
      expect(radio).toHavePushed('SEND_CONFIRMED');
    });

    // A firmware ≥ v1.19 recipient drops a DM holding a control character with
    // no ACK, so it would retry five times and fail silently. coresense refuses
    // it up front (meshcore-ts 0.12.0 also would), on every profile.
    test('a DM with a control character is refused with the reason and nothing goes on air', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const onAirBefore = world.onAir.length;

      const res = await app.send(keyOf(alice), 'red \u001b[31malert');
      await app.advance(10_000);

      expect(res.status).toBe(422);
      expect(res.body.error).toMatch(/U\+001B/);
      expect(app.dms(alice)).toEqual([]);
      expect(world.onAir.length).toBe(onAirBefore);
      expect(alice.messages).toEqual([]);
    });

    test.for([1, 3])(
      'a DM over %i relay(s) is acknowledged and the path is learned',
      async (hops, { world, radio, transport }) => {
        const alice = world.companion({ name: 'Alice' });
        repeaterChain(world, radio, alice, hops, DEFAULT_LINK);
        radio.knows(alice);
        const app = await connectApp(transport);

        await app.send(keyOf(alice), 'first, by flood');
        await app.advance(20_000);
        await app.send(keyOf(alice), 'second, direct');
        await app.advance(20_000);

        expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
          ['first, by flood', 'ack'],
          ['second, direct', 'ack'],
        ]);
        // The direct-routed copy still crossed every relay.
        expect(alice.messages.map((m) => [m.text, m.flood, m.relays])).toEqual([
          ['first, by flood', true, hops],
          ['second, direct', false, hops],
        ]);
        // The app's contact shows the learned route.
        expect(contact(alice)?.hops).toBe(hops);
        expect((contact(alice)?.outPathHex ?? '').length).toBe(hops * 2);
      },
    );

    test('a DM nobody acknowledges retries, then fails', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', ack: false });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const res = await app.send(keyOf(alice), 'anyone home?');
      await app.advance(5_000);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['sent']);
      await app.advance(120_000);

      expect(app.dms(alice)).toHaveLength(1);
      expect(app.dms(alice)[0]).toMatchObject({ id: res.body.id, state: 'failed' });
      // Three flood attempts, each a distinct attempt number.
      expect(alice.messages.map((m) => m.attempt)).toEqual([0, 1, 2]);
    });

    test('a DM is acknowledged when the peer comes back mid-retry', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      alice.offline();

      await app.send(keyOf(alice), 'wake up');
      await app.advance(8_000);
      alice.online();
      await app.advance(120_000);

      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
      expect(alice.messages.map((m) => m.text)).toEqual(['wake up']);
    });

    test('a DM to a learned path that broke falls back to flood and is delivered', async ({ world, radio, transport }) => {
      // Learn a 1-hop path via North, then North dies; South still connects.
      const alice = world.companion({ name: 'Alice' });
      const north = world.repeater({ name: 'North' });
      const south = world.repeater({ name: 'South' });
      world.link(radio, north, DEFAULT_LINK);
      world.link(north, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await app.send(keyOf(alice), 'learn the path');
      await app.advance(20_000);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);

      north.offline();
      world.link(radio, south, DEFAULT_LINK);
      world.link(south, alice, DEFAULT_LINK);
      await app.send(keyOf(alice), 'reroute');
      await app.advance(180_000);

      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['learn the path', 'ack'],
        ['reroute', 'ack'],
      ]);
      expect(alice.messages.filter((m) => m.text === 'reroute').length).toBeGreaterThanOrEqual(1);
    });

    test('two DMs sent back to back are both acknowledged, each on its own row', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const hill = world.repeater({ name: 'Hilltop' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(hill, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const one = await app.send(keyOf(alice), 'one');
      await app.advance(50);
      const two = await app.send(keyOf(alice), 'two');
      await app.advance(60_000);

      const rows = app.dms(alice);
      expect(rows.map((m) => [m.id, m.body, m.state])).toEqual([
        [one.body.id, 'one', 'ack'],
        [two.body.id, 'two', 'ack'],
      ]);
      expect(alice.messages.map((m) => m.text).sort()).toEqual(['one', 'two']);
    });

    test('DMs to two contacts in parallel are acknowledged independently', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob', ack: false });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      await app.send(keyOf(bob), 'to bob');
      await app.send(keyOf(alice), 'to alice');
      await app.advance(120_000);

      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
      expect(app.dms(bob).map((m) => m.state)).toEqual(['failed']);
    });

    test('a conversation interleaving sends and replies stays in order', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', autoReply: (m) => `re: ${m.text}`, autoReplyDelay: '2s' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      for (const text of ['one', 'two', 'three']) {
        await app.send(keyOf(alice), text);
        await app.advance(8_000);
      }

      expect(app.dms(alice).map((m) => m.body)).toEqual(['one', 're: one', 'two', 're: two', 'three', 're: three']);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack', 'received', 'ack', 'received', 'ack', 'received']);
    });

    test('a DM to a key the radio has no contact for fails instead of hanging', async ({ world, radio, transport }) => {
      const stranger = world.companion({ name: 'Stranger' });
      world.link(radio, stranger, DEFAULT_LINK);
      const app = await connectApp(transport);

      const res = await app.send(keyOf(stranger), 'who are you');
      await app.advance(5_000);

      expect(res.status).toBe(200);
      expect(app.dms(stranger).map((m) => m.state)).toEqual(['failed']);
      expect(stranger.messages).toEqual([]);
    });

    test('a DM in flight when the link drops fails instead of staying sending', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', ack: false });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      await app.send(keyOf(alice), 'going down');
      await app.advance(2_000);
      transport.faults.disconnect();
      await app.advance(180_000);

      expect(app.dms(alice).map((m) => m.state)).toEqual(['failed']);
    });

    test('a DM whose command frame is lost is retried and delivered', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      transport.faults.dropNextIn = 1;

      await app.send(keyOf(alice), 'try again');
      await app.advance(120_000);

      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
      expect(alice.messages.map((m) => m.text)).toEqual(['try again']);
    });

    test('the longest DM the composer allows arrives intact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const text = 'x'.repeat(DM_TEXT_BUDGET);

      await app.send(keyOf(alice), text);
      await app.advance(10_000);

      expect(alice.messages.map((m) => m.text)).toEqual([text]);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
    });

    // An oversize DM used to be written anyway, never went on air, and sat at
    // 'sending' until the ACK wait gave up minutes later. coresense now refuses
    // it before recording a row (#70), and meshcore-ts 0.10.1 refuses it before
    // writing (#56) for any caller that gets past that.
    test('a DM too long for one packet is never sent', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      await app.send(keyOf(alice), 'z'.repeat(300));
      await app.advance(1_000);

      expect(alice.messages).toEqual([]);
      expect(radio).not.toHaveSentOnAir('TXT_MSG');
      expect(app.dms(alice)).toEqual([]);
    });

    // coresense #70: the DM route used to answer 200 before the send was
    // attempted. The length check now runs first, so the caller gets the reason.
    test('a DM too long for one packet is refused by the API', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const res = await app.send(keyOf(alice), 'z'.repeat(300));
      await app.advance(5_000);

      expect(res).toEqual({
        status: 413,
        body: { error: 'message is 300 bytes; a direct message fits at most 158 bytes in one packet' },
      });
    });
  });
});
