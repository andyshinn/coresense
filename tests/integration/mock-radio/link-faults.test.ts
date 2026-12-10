import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { connectApp, DEFAULT_LINK, keyOf, type Mesh, type MockApp, mockRadioTest, PROFILES } from '../../support/mock-radio';

// A slow or lossy link between the app and its radio (BLE congestion, a busy
// serial bridge), as opposed to a lossy mesh. The in-process transport's
// `faults` add latency to every radio→client frame (`delay`, order kept), hold
// back or drop the reply to one command (`replyTo`), or lose frames either way
// (`dropNext` / `dropNextIn`). `splitWrites` and `cutNext` are TCP / serial
// WebSocket framing faults; the in-process transport ignores them (its frames
// are atomic, like BLE), so they are not covered here.
//
// Lost SEND command frames are covered in direct-messages / channel-messages.

/** meshcore-ts REQUEST_TIMEOUT_MS: how long a command waits for its reply. */
const REQUEST_TIMEOUT_MS = 5_000;

/** The request's answer and when it came, in fake ms after the call. */
async function timed<T>(app: MockApp, request: Promise<T>, ms: number): Promise<{ answer: T; afterMs: number }> {
  const start = Date.now();
  let afterMs = -1;
  const answered = request.then((answer) => {
    afterMs = Date.now() - start;
    return answer;
  });
  await app.advance(ms);
  return { answer: await answered, afterMs };
}

/** Advance in small steps until the connect handshake reports done. */
async function untilSynced(app: MockApp, maxMs = 60_000) {
  for (let waited = 0; waited < maxMs && app.adapter.getSyncProgress().phase !== 'done'; waited += 500) {
    await app.advance(500);
  }
}

/** Lose the radio→client frame that follows the CONTACT record for `name`. */
function dropFrameAfterContact({ radio, transport }: Pick<Mesh, 'radio' | 'transport'>, name: string) {
  let armed = true;
  radio.frameLog.on('frame', (e) => {
    // Logged once its own delivery is decided, so this hits the next frame.
    if (armed && e.dir === 'out' && e.type === 'CONTACT' && (e.frame as { name?: string }).name === name) {
      transport.faults.dropNext = 1;
      armed = false;
    }
  });
}

/** Types of the radio→client frames a fault dropped since `mark`. */
function droppedOut(radio: Mesh['radio'], mark: ReturnType<Mesh['radio']['frameLog']['mark']>) {
  return radio.frameLog
    .since(mark)
    .filter((e) => e.dir === 'out' && e.dropped?.length)
    .map((e) => e.type);
}

const contactNames = () =>
  stateHolder()
    .getContacts()
    .map((c) => c.name)
    .sort();

describe.each(PROFILES)('a slow or lossy link to a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);
  const hasCli = profile !== 'fw-1.17';

  describe('steady latency', () => {
    test.for(['0ms', '500ms', '2s'])(
      'with %s of latency the handshake and contact walk leave the app the same as a clean link',
      async (delay, { world, radio, transport }) => {
        const alice = world.companion({ name: 'Alice' });
        const hill = world.repeater({ name: 'Hilltop' });
        world.link(radio, hill, DEFAULT_LINK);
        world.link(hill, alice, DEFAULT_LINK);
        radio.knows(alice, hill);
        transport.faults.delay = delay;

        const app = await connectApp(transport, { settleMs: 1_000 });
        await untilSynced(app);
        await app.advance(10_000);

        const holder = stateHolder();
        expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 2, total: 2 } });
        expect(holder.getOwner()).toMatchObject({ name: 'Base', publicKeyHex: toHex(radio.publicKey) });
        expect(
          holder
            .getContacts()
            .map((c) => [c.key, c.name, c.kind])
            .sort(),
        ).toEqual([
          [keyOf(alice), 'Alice', 'chat'],
          [keyOf(hill), 'Hilltop', 'repeater'],
        ]);
        expect(holder.getChannels().map((c) => [c.key, c.idx])).toEqual([['ch:Public', 0]]);
        expect(holder.getDeviceInfo()).toMatchObject({ batteryMv: 4100, storageTotalKb: 1024, maxChannels: 40 });
        expect(holder.getRadioSettings()).toMatchObject({ frequencyHz: 915_000_000, spreadingFactor: 10 });
        expect(world.warnings).toEqual([]);
      },
    );

    test('over a 2 s link a DM is acknowledged and a channel post is heard, each sent once', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      // A repeater, so the post has a relay for the app to hear.
      world.link(radio, world.repeater({ name: 'Hilltop' }), DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      transport.faults.delay = '2s';

      const dm = await app.send(keyOf(alice), 'slow dm');
      await app.advance(20_000);
      const post = await app.settle(app.send('ch:Public', 'slow post'));

      expect(dm.status).toBe(200);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['slow dm', 'ack']]);
      expect(alice.messages.map((m) => m.attempt)).toEqual([0]);
      expect(post.status).toBe(200);
      expect(app.channelMessages('Public').map((m) => [m.body, m.state, m.meta?.timesHeard])).toEqual([
        ['slow post', 'heard', 1],
      ]);
      expect(alice.channelMessages.map((m) => m.message)).toEqual(['slow post']);
    });

    test('over a 2 s link the API answers inside its request timeouts', async ({ radio, transport }) => {
      const app = await connectApp(transport);
      transport.faults.delay = '2s';

      const clock = await timed(app, app.get('/api/device/clock'), 10_000);
      const refresh = await timed(app, app.post('/api/contacts/refresh'), 15_000);

      expect(clock.answer).toEqual({ status: 200, body: { epochSecs: expect.any(Number) } });
      expect(clock.afterMs).toBeLessThan(REQUEST_TIMEOUT_MS);
      expect(refresh.answer).toEqual({ status: 200, body: { ok: true, count: 0 } });
      if (hasCli) {
        const cli = await timed(app, app.post('/api/device/cli', { command: 'get name' }), 10_000);
        expect(cli.answer).toEqual({ status: 200, body: { reply: '> Base' } });
        expect(cli.afterMs).toBeLessThan(REQUEST_TIMEOUT_MS);
      }
      expect(radio).toHaveReceivedCommand('GET_DEVICE_TIME');
    });

    test('over a 1 s link a channel added from the app lands on the radio', async ({ radio, transport }) => {
      const app = await connectApp(transport);
      transport.faults.delay = '1s';

      const added = app.addChannel('#ops').then(
        () => 'ok',
        (err: unknown) => String(err),
      );
      await app.advance(10_000);

      expect(await added).toBe('ok');
      expect(radio.state.channels[1]?.name).toBe('#ops');
      expect(
        stateHolder()
          .getChannels()
          .find((c) => c.key === 'ch:#ops')?.idx,
      ).toBe(1);
    });

    // meshcore-ts setChannel waits SET_CHANNEL_TIMEOUT_MS (2 s), not the 5 s
    // every other request gets. On a link with 2 s of latency the radio writes
    // the slot, but the OK lands after the wait: push-to-device answers 503,
    // the app holds the channel with no slot, and posting to it answers
    // "unknown channel" while the radio is in fact listening on it. Right
    // behaviour: the add succeeds as it does at 1 s, like any other request
    // that answers inside REQUEST_TIMEOUT_MS.
    test.fails('over a 2 s link a channel added from the app lands on the radio and can be posted to', async ({
      radio,
      transport,
    }) => {
      const app = await connectApp(transport);
      transport.faults.delay = '2s';

      const added = app.addChannel('#ops').then(
        () => 'ok',
        (err: unknown) => String(err),
      );
      await app.advance(10_000);
      // The radio did store it either way.
      expect(radio.state.channels[1]?.name).toBe('#ops');

      expect(await added).toBe('ok');
      const post = await app.settle(app.send('ch:#ops', 'ops check'));
      expect(post.status).toBe(200);
    });
  });

  describe('late replies to sends', () => {
    test('a channel post whose OK is 3 s late reads sending until it comes, then sent', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '3s' });

      const pending = app.send('ch:Public', 'late ok');
      await app.advance(1_000);
      expect(app.channelMessages('Public').map((m) => m.state)).toEqual(['sending']);
      const { answer, afterMs: afterMore } = await timed(app, pending, 5_000);
      const afterMs = afterMore + 1_000;

      expect(answer).toEqual({ status: 200, body: { ok: true, id: expect.any(String) } });
      expect(afterMs).toBeGreaterThanOrEqual(3_000);
      expect(app.channelMessages('Public').map((m) => m.state)).toEqual(['sent']);
      expect(alice.channelMessages.map((m) => m.message)).toEqual(['late ok']);
    });

    // The relay of the post is heard ~1 s in, but its LOG_RX_DATA push queues
    // behind the late OK and reaches the app in the same burst (as one TCP /
    // serial read would). meshcore-ts handles the push before coresense's
    // send continuation can call registerChannelSend, so it matches no pending
    // send and the ✓ never appears; the lib keeps no unmatched observation for
    // a later registration. Right behaviour: the post ends 'heard' ×1, as it
    // does on a clean link (needs a meshcore-ts change, e.g. registering the
    // pending send before writing, or matching buffered observations on
    // register).
    test.fails('a channel post whose OK arrives in one burst with its relay is still marked heard', async ({
      world,
      radio,
      transport,
    }) => {
      world.link(radio, world.repeater({ name: 'Hilltop' }), DEFAULT_LINK);
      const app = await connectApp(transport);
      transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '3s' });

      const res = await app.settle(app.send('ch:Public', 'echo me'));

      expect(res.status).toBe(200);
      expect(radio).toHavePushed('LOG_RX_DATA');
      expect(app.channelMessages('Public').map((m) => [m.state, m.meta?.timesHeard])).toEqual([['heard', 1]]);
    });

    test('a channel post whose OK comes after the timeout fails, and the late OK is not taken by the next post', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '7s' }, { text: 'first' });
      transport.faults.replyTo('SEND_CHANNEL_TXT_MSG', { drop: true }, { text: 'second' });

      const first = await timed(app, app.send('ch:Public', 'first'), 5_500);
      // Sent while the first OK is still on its way: if that OK were handed
      // to this post, it would read 'sent' though its own reply was lost.
      const second = await timed(app, app.send('ch:Public', 'second'), 10_000);
      const third = await app.settle(app.send('ch:Public', 'third'));

      expect(first.answer).toEqual({ status: 503, body: { error: 'radio did not answer the channel send' } });
      expect(first.afterMs).toBe(REQUEST_TIMEOUT_MS);
      expect(second.answer.status).toBe(503);
      expect(third.status).toBe(200);
      expect(app.channelMessages('Public').map((m) => [m.body, m.state])).toEqual([
        ['first', 'failed'],
        ['second', 'failed'],
        ['third', 'sent'],
      ]);
      // 'failed' means "the radio never confirmed it": all three went on air.
      expect(alice.channelMessages.map((m) => m.message)).toEqual(['first', 'second', 'third']);
    });

    test('a DM whose SENT reply is 3 s late is sent once and acknowledged', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      transport.faults.replyTo('SEND_TXT_MSG', { delay: '3s' });

      const res = await app.send(keyOf(alice), 'late sent');
      await app.advance(1_000);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['sending']);
      await app.advance(60_000);

      expect(res.status).toBe(200);
      expect(app.dms(alice).map((m) => [m.id, m.state])).toEqual([[res.body.id, 'ack']]);
      expect(alice.messages.map((m) => [m.text, m.attempt])).toEqual([['late sent', 0]]);
    });

    test('a DM whose SENT reply comes after the timeout is retried and acknowledged, and does not take over the next DM', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob', ack: false });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);
      transport.faults.replyTo('SEND_TXT_MSG', { delay: '7s' }, { text: 'to alice' });

      await app.send(keyOf(alice), 'to alice');
      await app.advance(5_500);
      // Bob never ACKs: if Alice's late SENT (and with it her ACK) were taken
      // for this DM, it would read 'ack'.
      await app.send(keyOf(bob), 'to bob');
      await app.advance(150_000);

      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['to alice', 'ack']]);
      expect(app.dms(bob).map((m) => [m.body, m.state])).toEqual([['to bob', 'failed']]);
      // The SENT reply came after its 5 s wait, so the lib dropped it and could
      // not match Alice's ACK to it; the per-attempt wait then retried. That is
      // the only extra copy, and the app shows one row.
      expect(alice.messages.map((m) => m.attempt)).toEqual([0, 1]);
      expect(bob.messages.map((m) => m.attempt)).toEqual([0, 1, 2]);
    });
  });

  describe('lost and late replies to queries', () => {
    test('a clock read whose reply is lost answers 503 at the request timeout, and the next read works', async ({
      radio,
      transport,
    }) => {
      const app = await connectApp(transport);
      transport.faults.replyTo('GET_DEVICE_TIME', { drop: true });

      const lost = await timed(app, app.get('/api/device/clock'), 10_000);
      const askedAt = radio.rtc.now();
      const next = await app.settle(app.get('/api/device/clock'));

      expect(lost.answer.status).toBe(503);
      expect(lost.afterMs).toBe(REQUEST_TIMEOUT_MS);
      expect(next).toEqual({ status: 200, body: { epochSecs: askedAt } });
    });

    test('a clock reply later than the timeout answers 503 at the timeout', async ({ transport }) => {
      const app = await connectApp(transport);
      transport.faults.replyTo('GET_DEVICE_TIME', { delay: '7s' });

      const late = await timed(app, app.get('/api/device/clock'), 10_000);

      expect(late.answer.status).toBe(503);
      expect(late.afterMs).toBe(REQUEST_TIMEOUT_MS);
    });

    // meshcore-ts: when a typed request (here GET_DEVICE_TIME → CURR_TIME)
    // times out, its ack-FIFO tombstone is retired with consumeAnswer: false,
    // so the late CURR_TIME is not swallowed: it resolves the next pending
    // CURR_TIME request instead. GET /api/device/clock then answers 200 with
    // the radio's time from 5 s earlier (the first read's), and the second
    // read's own reply goes unclaimed. Right behaviour: the late reply is
    // dropped and the second read gets its own answer, as the radio CLI does
    // (see the 504 test below).
    test.fails('a clock reply later than the timeout is not given to the read asked while it was on its way', async ({
      radio,
      transport,
    }) => {
      const app = await connectApp(transport);
      transport.faults.replyTo('GET_DEVICE_TIME', { delay: '7s' });

      const first = app.get('/api/device/clock');
      await app.advance(5_500);
      expect((await first).status).toBe(503);
      // Asked at 5.5 s; the first read's CURR_TIME arrives at 7 s, before this
      // read's own.
      const askedAt = radio.rtc.now();
      const next = await timed(app, app.get('/api/device/clock'), 10_000);

      expect(next.answer).toEqual({ status: 200, body: { epochSecs: askedAt } });
    });

    test.skipIf(profile === 'fw-1.17')(
      'a radio CLI reply later than the timeout is a 504, and the next command gets its own reply',
      async ({ transport }) => {
        const app = await connectApp(transport);
        transport.faults.replyTo('RUN_CLI_COMMAND', { delay: '7s' }, { command: expect.stringMatching(/tz\.offset$/) });

        const late = await timed(app, app.post('/api/device/cli', { command: 'get tz.offset' }), 5_500);
        const next = await app.settle(app.post('/api/device/cli', { command: 'get name' }), 5_000);

        expect(late.answer).toEqual({
          status: 504,
          body: { error: 'The radio did not answer the CLI command in time', code: 'cli_timeout' },
        });
        expect(late.afterMs).toBe(REQUEST_TIMEOUT_MS);
        expect(next).toEqual({ status: 200, body: { reply: '> Base' } });
      },
    );

    test('a handshake whose contact list is lost still connects, and a refresh fetches the contacts', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      radio.knows(alice);
      transport.faults.replyTo('GET_CONTACTS', { drop: true });

      const app = await connectApp(transport, { settleMs: 1_000 });
      await untilSynced(app);

      // The walk is given up after 10 s of silence; the rest of the handshake
      // goes on.
      expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', channels: { done: 40 } });
      expect(
        stateHolder()
          .getChannels()
          .map((c) => c.key),
      ).toEqual(['ch:Public']);
      expect(contactNames()).toEqual([]);

      const refresh = await app.settle(app.post('/api/contacts/refresh'));
      expect(refresh).toEqual({ status: 200, body: { ok: true, count: 1 } });
      expect(contactNames()).toEqual(['Alice']);
    });

    test('a refresh whose end-of-contacts is lost answers after the idle wait and keeps every contact', async ({
      world,
      radio,
      transport,
    }) => {
      const nodes = ['Alice', 'Bob', 'Carol'].map((name) => world.companion({ name }));
      radio.knows(...nodes);
      const app = await connectApp(transport);
      const mark = radio.frameLog.mark('handshake done');
      // Carol is the last record, so the lost frame is END_OF_CONTACTS.
      dropFrameAfterContact({ radio, transport }, 'Carol');

      const lost = await timed(app, app.post('/api/contacts/refresh'), 15_000);

      expect(droppedOut(radio, mark)).toEqual(['END_OF_CONTACTS']);
      // Held until meshcore-ts gives the silent walk up (10 s idle), not
      // answered as soon as the records were in.
      expect(lost.afterMs).toBeGreaterThanOrEqual(9_000);
      expect(lost.afterMs).toBeLessThanOrEqual(10_000);
      expect(lost.answer).toEqual({ status: 200, body: { ok: true, count: 3 } });
      expect(contactNames()).toEqual(['Alice', 'Bob', 'Carol']);
      // The refresh guard was released: the next one runs instead of 'skipped'.
      const next = await app.settle(app.post('/api/contacts/refresh'));
      expect(next).toEqual({ status: 200, body: { ok: true, count: 3 } });
    });

    test('a contact record lost mid-refresh does not remove that contact from the app', async ({
      world,
      radio,
      transport,
    }) => {
      const nodes = ['Alice', 'Bob', 'Carol'].map((name) => world.companion({ name }));
      radio.knows(...nodes);
      const app = await connectApp(transport);
      const mark = radio.frameLog.mark('handshake done');
      dropFrameAfterContact({ radio, transport }, 'Alice');

      const res = await app.settle(app.post('/api/contacts/refresh'), 15_000);

      expect(droppedOut(radio, mark)).toEqual(['CONTACT']);
      expect(res).toEqual({ status: 200, body: { ok: true, count: 3 } });
      expect(contactNames()).toEqual(['Alice', 'Bob', 'Carol']);
    });
  });

  describe('lost frames while draining messages', () => {
    /** Alice, known to the radio, and a connected app with a mark after its
     *  handshake. */
    async function aliceAndApp({ world, radio, transport }: Mesh) {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const mark = radio.frameLog.mark('handshake done');
      return { alice, app, mark };
    }

    /** A DM from Alice whose drain reply (the message itself) is lost. */
    async function loseSyncReply(mesh: Mesh) {
      const setup = await aliceAndApp(mesh);
      mesh.transport.faults.replyTo('SYNC_NEXT_MESSAGE', { drop: true });
      await mesh.world.play((s) => s.dm({ from: setup.alice, text: 'lost' }).wait('5s'));
      return setup;
    }

    /** A DM from Alice whose drain request (GET_NEXT_MSG) is lost. */
    /** A DM from Alice whose drain request (GET_NEXT_MSG) is lost. With
     *  `disconnect`, the link drops the moment the radio logs the lost request,
     *  before fake time moves on, so a drain retry has no chance to run. */
    async function loseSyncRequest(mesh: Mesh, { disconnect = false } = {}) {
      const setup = await aliceAndApp(mesh);
      mesh.transport.faults.dropNextIn = 1;
      if (disconnect) {
        let armed = true;
        mesh.radio.frameLog.on('frame', (e) => {
          if (armed && e.dir === 'in' && e.type === 'SYNC_NEXT_MESSAGE' && e.dropped?.length) {
            armed = false;
            mesh.transport.faults.disconnect();
          }
        });
      }
      await mesh.world.play((s) => s.dm({ from: setup.alice, text: 'held' }).wait('5s'));
      return setup;
    }

    // The setup the first pin below starts from, checked where a failure counts.
    test('a message whose sync reply is lost is gone: the radio had already handed it over', async ({
      world,
      radio,
      transport,
    }) => {
      const mesh = { world, radio, transport };
      const { app, alice, mark } = await loseSyncReply(mesh);

      expect(mesh.radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE', undefined, { since: mark });
      expect(droppedOut(mesh.radio, mark)).toEqual([expect.stringMatching(/^CONTACT_MSG_RECV/)]);
      expect(mesh.radio.state.offlineQueue).toHaveLength(0);
      expect(app.dms(alice)).toEqual([]);
    });

    // meshcore-ts's drain (scheduleDrain) sets `busy` when it writes
    // GET_NEXT_MSG and clears it only on a message or NO_MORE_MESSAGES. Lose
    // that reply and nothing ever clears it: every later MSG_WAITING just
    // marks a round "pending", so no message reaches the app again until a
    // reconnect. The message whose reply was lost is gone for good (the radio
    // dequeued it, as the test above shows), but the next one should arrive.
    // Right behaviour: the drain gives up on an unanswered GET_NEXT_MSG after
    // a timeout and drains again on the next MSG_WAITING.
    test.fails('a message whose sync reply is lost does not stop later messages arriving', async ({
      world,
      radio,
      transport,
    }) => {
      const mesh = { world, radio, transport };
      const { app, alice } = await loseSyncReply(mesh);

      await mesh.world.play((s) => s.dm({ from: alice, text: 'after' }).wait('60s'));

      expect(app.dms(alice).map((m) => m.body)).toEqual(['after']);
    });

    // The setup the second pin starts from, and the recovery that works today:
    // a reconnect's handshake drains again. Disconnected as soon as the
    // request is lost, so the result does not depend on whether the drain
    // ever recovers on its own.
    test('a message held back by a lost sync request arrives after a reconnect, with one sent meanwhile', async ({
      world,
      radio,
      transport,
    }) => {
      const mesh = { world, radio, transport };
      const { app, alice, mark } = await loseSyncRequest(mesh, { disconnect: true });
      const lostRequests = mesh.radio.frameLog
        .since(mark)
        .filter((e) => e.dir === 'in' && e.type === 'SYNC_NEXT_MESSAGE' && e.dropped?.length);
      expect(lostRequests).toHaveLength(1);
      expect(mesh.transport.getState()).toBe('idle');
      expect(mesh.radio.state.offlineQueue).toHaveLength(1);
      expect(app.dms(alice)).toEqual([]);

      await mesh.world.play((s) => s.dm({ from: alice, text: 'next' }).wait('5s'));
      mesh.transport.reconnect();
      await app.advance(10_000);

      expect(
        app
          .dms(alice)
          .map((m) => m.body)
          .sort(),
      ).toEqual(['held', 'next']);
    });

    // The same wedge, with the GET_NEXT_MSG command itself lost (setup checked
    // by the test above): the radio still holds the message, so the protocol
    // can recover it on the next MSG_WAITING. Right behaviour: both arrive
    // without a reconnect.
    test.fails('a lost sync request is recovered on the next message-waiting push', async ({ world, radio, transport }) => {
      const mesh = { world, radio, transport };
      const { app, alice } = await loseSyncRequest(mesh);

      await mesh.world.play((s) => s.dm({ from: alice, text: 'next' }).wait('60s'));

      expect(
        app
          .dms(alice)
          .map((m) => m.body)
          .sort(),
      ).toEqual(['held', 'next']);
    });
  });
});
