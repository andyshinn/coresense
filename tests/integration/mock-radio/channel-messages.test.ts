import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { MAX_MESSAGE_LENGTH } from '../../../src/renderer/lib/messageLimits';
import { relayHopCount } from '../../../src/shared/messagePath';
import { connectApp, DEFAULT_LINK, mockRadioTest, PROFILES, repeaterChain } from '../../support/mock-radio';

// Channel messages end to end: a simulated mesh behind a mock companion radio,
// coresense's real SessionAdapter + holder + sqlite + /api routes in front of
// it. Nothing here injects frames — every byte the app sees is what firmware
// would have sent for the on-air traffic the test scripts.

// BUG (coresense #69, storage/messages.ts byKey), pinned by three tests below: the
// trailing window is `ORDER BY ts DESC LIMIT ?` then reversed, with no rowid
// tie-break, so rows sharing one receive-millisecond come back in REVERSE
// arrival order. An offline-queue drain or a burst over a fast link lands in
// one tick. Grep BYKEY_TIEBREAK to find the tests to un-fail with the fix.

describe.each(PROFILES)('channel messages over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('receiving', () => {
    test('a zero-hop post lands as one received row with the poster and packet time', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      const before = Date.now();
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'hello mesh' }).wait('3s'));

      const rows = app.channelMessages('Public');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        key: 'ch:Public',
        body: 'hello mesh',
        fromPublicKeyHex: 'name:Alice',
        state: 'received',
      });
      // ts is OUR receive time; sentTs is the poster's packet time (seconds).
      expect(rows[0].ts).toBeGreaterThanOrEqual(before);
      expect(rows[0].sentTs).toBe(Math.floor(before / 1000) * 1000);
      expect(rows[0].meta?.snr).toBe(DEFAULT_LINK.snr);
      const paths = rows[0].meta?.paths ?? [];
      expect(paths).toHaveLength(1);
      expect(relayHopCount(paths[0])).toBe(0);
    });

    test.for([1, 2, 3, 5])(
      'a post relayed by %i repeater(s) reports that hop count',
      async (hops, { world, radio, transport }) => {
        const alice = world.companion({ name: 'Alice' });
        repeaterChain(world, radio, alice, hops, DEFAULT_LINK);
        const app = await connectApp(transport);

        await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'far away' }).wait('10s'));

        const rows = app.channelMessages('Public');
        expect(rows).toHaveLength(1);
        const paths = rows[0].meta?.paths ?? [];
        expect(paths).toHaveLength(1);
        expect(relayHopCount(paths[0])).toBe(hops);
      },
    );

    test('a post heard over two equal-length routes is one row carrying both paths', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      for (const name of ['North', 'South']) {
        const r = world.repeater({ name });
        world.link(alice, r, DEFAULT_LINK);
        world.link(r, radio, DEFAULT_LINK);
      }
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'diamond' }).wait('10s'));

      const rows = app.channelMessages('Public');
      expect(rows).toHaveLength(1);
      expect((rows[0].meta?.paths ?? []).map(relayHopCount)).toEqual([1, 1]);
    });

    // BUG (meshcore-ts): an inbound channel message only gets the RX-log
    // observations that arrived BEFORE the client pulled it off the radio
    // (meshObs.consumeMatching inside the CHANNEL_MSG_RECV handler). A copy
    // over a longer route lands after that — the normal case for a second
    // route — and is never merged, so the row keeps one path and timesHeard
    // never moves. Outgoing messages do get late echoes (messagePathHeard).
    test.fails('a second, longer route arriving after the message was delivered is still merged', async ({
      world,
      radio,
      transport,
    }) => {
      // Diamond: Alice — North — Base and Alice — South1 — South2 — Base.
      const alice = world.companion({ name: 'Alice' });
      const north = world.repeater({ name: 'North' });
      const south1 = world.repeater({ name: 'South1' });
      const south2 = world.repeater({ name: 'South2' });
      world.link(alice, north, DEFAULT_LINK);
      world.link(north, radio, DEFAULT_LINK);
      world.link(alice, south1, DEFAULT_LINK);
      world.link(south1, south2, DEFAULT_LINK);
      world.link(south2, radio, { snr: 2, rssi: -110 });
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'diamond' }).wait('10s'));

      const rows = app.channelMessages('Public');
      expect(rows).toHaveLength(1);
      const paths = rows[0].meta?.paths ?? [];
      expect(paths.map(relayHopCount).sort()).toEqual([1, 2]);
    });

    test('posts keep arrival order whatever the posters’ clocks say', async ({ world, radio, transport }) => {
      // Bob's RTC is two days behind, Carol's a year ahead: the app sorts on
      // its own receive time and keeps each packet time as display-only sentTs.
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob', rtc: { offset: '-2d' } });
      const carol = world.companion({ name: 'Carol', rtc: { offset: '365d' } });
      for (const n of [alice, bob, carol]) world.link(radio, n, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) =>
        s
          .channelPost({ from: carol, channel: 'Public', text: 'one' })
          .wait('2s')
          .channelPost({ from: bob, channel: 'Public', text: 'two' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'three' })
          .wait('2s')
          .channelPost({ from: bob, channel: 'Public', text: 'four' })
          .wait('3s'),
      );

      const rows = app.channelMessages('Public');
      expect(rows.map((m) => m.body)).toEqual(['one', 'two', 'three', 'four']);
      expect(rows.map((m) => m.fromPublicKeyHex)).toEqual(['name:Carol', 'name:Bob', 'name:Alice', 'name:Bob']);
      const ts = rows.map((m) => m.ts);
      expect(ts).toEqual([...ts].sort((a, b) => a - b));
      // The skewed packet times survive untouched on sentTs.
      const day = 86_400_000;
      expect((rows[0].sentTs ?? 0) - rows[0].ts).toBeGreaterThan(364 * day);
      expect(rows[1].ts - (rows[1].sentTs ?? 0)).toBeGreaterThan(1.9 * day);
    });

    // BUG: see BYKEY_TIEBREAK.
    test.fails('a burst of posts in the same second all land, in order', async ({ world, radio, transport }) => {
      const posters = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve'].map((name) => world.companion({ name }));
      for (const n of posters) world.link(radio, n, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) => {
        for (const [i, n] of posters.entries()) s.channelPost({ from: n, channel: 'Public', text: `burst ${i}` });
        s.wait('5s');
      });

      expect(app.channelMessages('Public').map((m) => m.body)).toEqual([0, 1, 2, 3, 4].map((i) => `burst ${i}`));
    });

    test('the same text posted twice by one sender is two rows', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: 'Public', text: 'ping' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'ping' })
          .wait('3s'),
      );

      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['ping', 'ping']);
    });

    test('the body survives colons, unicode and a sender name with a colon', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: 'Public', text: 're: the plan: go at 10:30' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'héllo 👋 mesh — ünïcödé' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'ok', senderName: 'Ops 🛰' })
          .wait('3s'),
      );

      const rows = app.channelMessages('Public');
      expect(rows.map((m) => m.body)).toEqual(['re: the plan: go at 10:30', 'héllo 👋 mesh — ünïcödé', 'ok']);
      expect(rows.map((m) => m.fromPublicKeyHex)).toEqual(['name:Alice', 'name:Alice', 'name:Ops 🛰']);
    });

    test('posts on a second channel go to that channel only; an unknown channel is not received', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops', '#secret'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await app.addChannel('#ops');

      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: '#ops', text: 'ops only' })
          .wait('2s')
          .channelPost({ from: alice, channel: '#secret', text: 'not for us' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'for all' })
          .wait('3s'),
      );

      expect(app.channelMessages('#ops').map((m) => m.body)).toEqual(['ops only']);
      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['for all']);
      expect(app.channelMessages('#secret')).toEqual([]);
    });

    // BUG: see BYKEY_TIEBREAK.
    test.fails('posts queued on the radio while no client was connected drain in order on connect', async ({
      world,
      radio,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);

      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: 'Public', text: 'q1' })
          .wait('30s')
          .channelPost({ from: bob, channel: 'Public', text: 'q2' })
          .wait('30s')
          .channelPost({ from: alice, channel: 'Public', text: 'q3' })
          .wait('60s'),
      );
      const connectedAt = Date.now();
      const app = await connectApp(radio.connectInProcess());

      const rows = app.channelMessages('Public');
      expect(rows.map((m) => m.body)).toEqual(['q1', 'q2', 'q3']);
      // Receive time is when the app got them (now), not when the radio did;
      // the packet times still tell the real spacing.
      for (const m of rows) expect(m.ts).toBeGreaterThanOrEqual(connectedAt);
      expect((rows[2].sentTs ?? 0) - (rows[0].sentTs ?? 0)).toBe(60_000);
    });

    // BUG: see BYKEY_TIEBREAK.
    test.fails('a live post arriving while the offline queue drains keeps its place after it', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      await world.play((s) => {
        for (let i = 0; i < 8; i++) s.channelPost({ from: alice, channel: 'Public', text: `old ${i}` }).wait('2s');
      });

      // The post goes on air now and lands mid-handshake.
      alice.channelPost('Public', 'live');
      const app = await connectApp(radio.connectInProcess());

      const bodies = app.channelMessages('Public').map((m) => m.body);
      expect(bodies).toEqual([...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `old ${i}`), 'live']);
    });
  });

  describe('sending', () => {
    test('a send with nobody in range goes out and stays sent', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const res = await app.send('ch:Public', 'anyone?');
      await app.advance(10_000);

      expect(res).toMatchObject({ status: 200, body: { ok: true } });
      expect(radio).toHaveReceivedCommand('SEND_CHAN_TXT_MSG');
      expect(radio).toHaveSentOnAir('GRP_TXT');
      const rows = app.channelMessages('Public');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: res.body.id, body: 'anyone?', state: 'sent' });
      expect(rows[0].fromPublicKeyHex).toBeUndefined();
    });

    test('a send reaches a listener and turns heard once a repeater relays it', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(hill, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      const res = await app.send('ch:Public', 'hello out there');
      await app.advance(5_000);

      expect(alice.channelMessages.map((m) => [m.sender, m.message, m.hops])).toEqual([['Base', 'hello out there', 1]]);
      const rows = app.channelMessages('Public');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: res.body.id, state: 'heard' });
      expect(rows[0].meta?.timesHeard).toBe(1);
    });

    test('a send relayed by three repeaters in range counts three heard echoes', async ({ world, radio, transport }) => {
      for (const name of ['R1', 'R2', 'R3']) world.link(radio, world.repeater({ name }), DEFAULT_LINK);
      const app = await connectApp(transport);

      await app.send('ch:Public', 'count me');
      await app.advance(5_000);

      const [row] = app.channelMessages('Public');
      expect(row.state).toBe('heard');
      expect(row.meta?.timesHeard).toBe(3);
      expect(row.meta?.paths).toHaveLength(3);
    });

    test('two sends in flight each get their own heard echo', async ({ world, radio, transport }) => {
      // The relay of the FIRST send is slow, so it comes back after the second
      // send's — arrival order would attribute it to the wrong row. Fast is
      // linked only for the second send, so the counts differ: 'first' is
      // heard once (Slow), 'second' twice (Fast + Slow).
      const slow = world.repeater({ name: 'Slow' });
      world.link(radio, slow, { ...DEFAULT_LINK, latency: '300ms', reverse: { latency: '4s' } });
      const app = await connectApp(transport);

      const first = await app.send('ch:Public', 'first');
      await app.advance(1_100);
      const fast = world.repeater({ name: 'Fast' });
      world.link(radio, fast, DEFAULT_LINK);
      const second = await app.send('ch:Public', 'second');
      await app.advance(10_000);

      const rows = app.channelMessages('Public');
      const byId = new Map(rows.map((m) => [m.id, m]));
      expect(rows.map((m) => m.body)).toEqual(['first', 'second']);
      expect(byId.get(first.body.id as string)?.state).toBe('heard');
      expect(byId.get(second.body.id as string)?.state).toBe('heard');
      expect(byId.get(first.body.id as string)?.meta?.timesHeard).toBe(1);
      expect(byId.get(second.body.id as string)?.meta?.timesHeard).toBe(2);
    });

    test('our own send is not echoed back as an inbound row', async ({ world, radio, transport }) => {
      for (const name of ['R1', 'R2']) world.link(radio, world.repeater({ name }), DEFAULT_LINK);
      const app = await connectApp(transport);

      await app.send('ch:Public', 'just once');
      await app.advance(8_000);

      expect(app.channelMessages('Public').map((m) => [m.body, m.fromPublicKeyHex])).toEqual([['just once', undefined]]);
    });

    test('a conversation interleaving sends and receives stays in order', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(hill, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      await app.send('ch:Public', 'a1');
      await app.advance(2_000);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'b1' }).wait('2s'));
      await app.send('ch:Public', 'a2');
      await app.advance(2_000);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'b2' }).wait('2s'));

      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['a1', 'b1', 'a2', 'b2']);
      expect(alice.channelMessages.map((m) => m.message)).toEqual(['a1', 'a2']);
    });

    test('a send after the link dropped fails instead of hanging', async ({ transport }) => {
      const app = await connectApp(transport);
      transport.faults.disconnect();
      await app.advance(100);

      const res = await app.send('ch:Public', 'into the void');
      await app.advance(15_000);

      expect(res.status).toBe(503);
      expect(app.channelMessages('Public').map((m) => m.state)).toEqual(['failed']);
    });

    // BUG (meshcore-ts sendChannelText): resolves { ok: true } as soon as the
    // frame is written — the radio's RESP_OK / RESP_ERR / silence only reaches
    // a log line — so coresense marks a send 'sent' that never went on air.
    test.fails('a send whose command frame is lost fails instead of reading sent', async ({ transport }) => {
      const app = await connectApp(transport);
      transport.faults.dropNextIn = 1;

      const pending = app.send('ch:Public', 'lost on the wire');
      await app.advance(30_000);
      const res = await pending;

      expect(res.status).toBe(503);
      expect(app.channelMessages('Public').map((m) => m.state)).toEqual(['failed']);
    });

    test('the longest text the app accepts arrives intact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      // Firmware caps "name: text" at MAX_TEXT_LEN (160) bytes.
      const text = 'x'.repeat(160 - 'Base: '.length);

      const res = await app.send('ch:Public', text);
      await app.advance(3_000);

      expect(res.status).toBe(200);
      expect(alice.channelMessages.map((m) => m.message)).toEqual([text]);
    });

    // BUG (coresense #71, Composer): the cap is `maxLength={MAX_MESSAGE_LENGTH}` —
    // UTF-16 code units — while the firmware limit is bytes. 132 CJK characters are 396
    // bytes: the composer lets it through, the frame is oversize, the radio
    // drops it and (per the bug below) the row still reads 'sent'.
    test.fails('a composer-legal full-length message of multi-byte text is delivered', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      const text = '日'.repeat(MAX_MESSAGE_LENGTH);

      await app.send('ch:Public', text);
      await app.advance(3_000);

      expect(alice.channelMessages.map((m) => m.message)).toEqual([text]);
    });

    // BUG (coresense #70 + meshcore-ts #37): the 132-char cap lives only in the
    // renderer's Composer. POST /api/messages (also the notification reply and
    // macro path) takes any length; the lib encodes an oversize frame, the
    // radio drops it, and the row still ends up 'sent'.
    test.fails('text too long for one packet is refused, not silently truncated', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      const text = 'y'.repeat(300);

      const res = await app.send('ch:Public', text);
      await app.advance(3_000);

      expect(alice.channelMessages).toEqual([]);
      expect(res.status).not.toBe(200);
      expect(app.channelMessages('Public').map((m) => m.state)).toEqual(['failed']);
    });
  });
});
