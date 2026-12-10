import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { type BleApp, rows, startBleApp, track } from '../../support/ble-app';
import { DEFAULT_LINK, keyOf, type Mesh, mockRadioTest, PROFILES } from '../../support/mock-radio';

vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));

// A live BLE link going away — dropped by the OS or the radio, or declared
// dead by the app when a write never completes — and the reconnect loop
// bringing it back, through coresense's real BleTransport over a fake noble
// whose peripheral is a mock radio (tests/support/fake-noble.ts).
//
// The reconnect backoff starts at 3 s plus up to 1 s of jitter
// (src/main/transport/ble.ts), so "after 5 s" below is "after the first retry".

const RESP_CONTACT = 0x03;
const RETRY_MS = 5_000;

/** Alice, one hop away and stored on the radio. */
function withAlice({ world, radio }: Pick<Mesh, 'world' | 'radio'>) {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, DEFAULT_LINK);
  radio.knows(alice);
  return alice;
}

/** The states announced from index `from` on, as the renderer saw them. */
const statesSince = (app: BleApp, from: number) => app.states.slice(from);

const contactNames = () =>
  stateHolder()
    .getContacts()
    .map((c) => c.name)
    .sort();

describe.each(PROFILES)('a BLE link that drops (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe.each([
    { who: 'the OS reports it', drop: (app: BleApp) => app.peripheral.drop() },
    // A firmware reboot or the radio ending the BLE connection.
    { who: 'the radio closes it', drop: (app: BleApp) => app.peripheral.link?.faults.disconnect() },
  ])('while idle, when $who', ({ drop }) => {
    test('reports idle, then reconnects and resyncs on its own', async ({ world, radio }) => {
      withAlice({ world, radio });
      const app = await startBleApp(radio);
      await app.connectAndSync();
      radio.frameLog.mark('synced');
      const before = app.states.length;

      drop(app);
      await app.advance(100);

      expect(statesSince(app, before)).toEqual([{ state: 'idle', deviceId: 'radio-1' }]);
      const snap = (await app.get('/api/state/snapshot')).body;
      expect(snap.transport).toEqual({ state: 'idle', deviceId: 'radio-1' });
      expect(snap.channelPresence).toEqual([]);
      expect(snap.syncProgress.phase).toBe('idle');
      // What the app knew survives the drop.
      expect(snap.contacts.map((c: { name: string }) => c.name)).toEqual(['Alice']);
      expect(app.errors).toEqual([]);

      await app.advance(RETRY_MS);
      await app.advance(5_000);

      expect(statesSince(app, before)).toEqual([
        { state: 'idle', deviceId: 'radio-1' },
        { state: 'idle' },
        { state: 'connecting', deviceId: 'radio-1' },
        { state: 'connected', deviceId: 'radio-1' },
      ]);
      expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
      expect(app.adapter.getSyncProgress().phase).toBe('done');
      expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: 'mark' });
      expect(contactNames()).toEqual(['Alice']);
      expect(stateHolder().getChannels()).toMatchObject([{ key: 'ch:Public', idx: 0 }]);
      // One retry did it: no second GATT connect, no error toast.
      expect(app.peripheral.calls.connect).toBe(2);
      expect(app.errors).toEqual([]);
    });
  });

  test('mid-handshake, the reconnect runs a clean handshake from the start', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.settle(app.connect(), 1_000);
    await world.advanceUntil(() => app.adapter.getSyncProgress().channels.done >= 3, { step: 10 });
    expect(app.adapter.getSyncProgress().phase).toBe('syncing');
    radio.frameLog.mark('dropped mid-handshake');

    app.peripheral.drop();
    await app.advance(100);
    expect(app.adapter.getSyncProgress().phase).toBe('idle');
    await app.advance(RETRY_MS);
    await app.advance(5_000);

    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 1, total: 1 } });
    expect(radio).toHaveReceivedCommand('DEVICE_QUERY', undefined, { since: 'mark' });
    expect(radio).toHaveReceivedCommand('APP_START', undefined, { since: 'mark' });
    expect(contactNames()).toEqual(['Alice']);
    expect(stateHolder().getChannels()).toMatchObject([{ key: 'ch:Public', idx: 0 }]);
    expect(app.errors).toEqual([]);
  });

  test('mid-contact-walk, the reconnect re-walks every contact exactly once', async ({ world, radio }) => {
    const names = Array.from({ length: 12 }, (_, i) => `Node${String(i + 1).padStart(2, '0')}`);
    radio.knows(...names.map((name) => world.companion({ name })));
    const app = await startBleApp(radio);
    let contacts = 0;
    app.peripheral.onNotify = (frame) => {
      if (frame[0] !== RESP_CONTACT) return;
      contacts += 1;
      // Cut the link after the 5th of 12 records has reached the app.
      if (contacts === 6) {
        app.peripheral.onNotify = null;
        app.peripheral.drop();
      }
    };

    await app.settle(app.connect(), 1_000);
    expect(contacts).toBe(6);
    expect(await app.transportState()).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(stateHolder().getContacts().length).toBeLessThan(names.length);
    await app.advance(RETRY_MS);
    await app.advance(5_000);

    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 12, total: 12 } });
    expect(contactNames()).toEqual(names);
    // The cut walk released its guard: a refresh is a real walk, not "already
    // syncing".
    const refresh = await app.settle(app.post('/api/contacts/refresh'), 5_000);
    expect(refresh).toEqual({ status: 200, body: { ok: true, count: 12 } });
  });

  test('mid-DM, a DM the radio already took is retried on the new link and acked', async ({ world, radio }) => {
    const alice = withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    radio.frameLog.mark('synced');
    const sendsSinceMark = () =>
      radio.frameLog.since().filter((e) => e.kind === 'command' && e.type === 'SEND_TXT_MSG').length;

    const res = await app.post(`/api/messages/${encodeURIComponent(keyOf(alice))}`, { body: 'are you there' });
    await world.advanceUntil(() => sendsSinceMark() === 1);
    // The radio has it; the link goes before Alice's ACK can come back.
    app.peripheral.drop();
    await app.advance(100);

    expect(res).toEqual({ status: 200, body: { ok: true, id: expect.any(String) } });
    expect(rows(keyOf(alice))).toEqual([['are you there', 'sent']]);

    await app.advance(RETRY_MS);
    await app.advance(30_000);

    // The DM outlives the link: the library's retry sends it again on the new
    // one, and that copy's ACK lands. Alice has both copies, because the first
    // one's ACK went down with the old link.
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(rows(keyOf(alice))).toEqual([['are you there', 'ack']]);
    expect(sendsSinceMark()).toBe(2);
    expect(alice.messages.map((m) => m.text)).toEqual(['are you there', 'are you there']);
  });

  test('mid-channel-send, the send fails and the row is marked failed', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    // The radio's OK for this send is slow; the link goes before it arrives.
    app.peripheral.link?.faults.replyTo('SEND_CHANNEL_TXT_MSG', { delay: '2s' });

    const res = track(app.post('/api/messages/ch%3APublic', { body: 'anyone?' }));
    await app.advance(1_000);
    expect(res.settled).toBe(false);
    app.peripheral.drop();
    await app.advance(100);

    expect(res.value).toEqual({ status: 503, body: { error: expect.any(String) } });
    expect(rows('ch:Public')).toEqual([['anyone?', 'failed']]);
    await app.advance(RETRY_MS);
    await app.advance(5_000);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(rows('ch:Public')).toEqual([['anyone?', 'failed']]);
  });
});

describe.each(PROFILES)('a BLE write that never completes (%s)', (profile) => {
  const test = mockRadioTest(profile);

  test('declares the link dead after 15 s, fails the sends waiting on it, then reconnects', async ({ world, radio }) => {
    const alice = withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    // The link died without the OS noticing: writes are swallowed.
    app.peripheral.set({ write: 'hang' });

    const first = track(app.post('/api/messages/ch%3APublic', { body: 'one' }));
    const second = track(app.post('/api/messages/ch%3APublic', { body: 'two' }));
    const dm = track(app.post(`/api/messages/${encodeURIComponent(keyOf(alice))}`, { body: 'dm' }));
    await app.advance(14_000);

    expect(first.settled).toBe(false);
    expect(second.settled).toBe(false);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });

    await app.advance(1_100);

    // The stuck write fails with the timeout; the ones queued behind it find
    // the link already gone.
    expect(first.value).toEqual({ status: 503, body: { error: 'BLE write timeout after 15000ms' } });
    expect(second.value).toEqual({ status: 503, body: { error: expect.any(String) } });
    expect(dm.value).toEqual({ status: 200, body: { ok: true, id: expect.any(String) } });
    expect(rows('ch:Public')).toEqual([
      ['one', 'failed'],
      ['two', 'failed'],
    ]);
    expect(rows(keyOf(alice))).toEqual([['dm', 'failed']]);
    expect(statesSince(app, before)).toEqual([{ state: 'idle', deviceId: 'radio-1' }]);
    expect(await app.transportState()).toEqual({ state: 'idle', deviceId: 'radio-1' });
    // forceLinkDead tore the GATT link down itself.
    expect(app.peripheral.calls.disconnect).toBe(1);
    expect(app.peripheral.link).toBeNull();

    app.peripheral.heal();
    await app.advance(RETRY_MS);
    await app.advance(5_000);

    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress().phase).toBe('done');
    expect(app.peripheral.calls.connect).toBe(2);
    expect(app.errors).toEqual([]);
  });

  test("noble's disconnect event landing with the write timeout is handled once", async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    app.peripheral.set({ write: 'hang' });

    const send = track(app.post('/api/messages/ch%3APublic', { body: 'one' }));
    await app.advance(0);
    // Armed after the write's own 15 s timer, so it fires in the same tick,
    // right behind it: the OS noticing the dead link at the same moment.
    setTimeout(() => app.peripheral.drop('connection timeout'), 15_000);
    await app.advance(15_100);

    expect(send.value).toEqual({ status: 503, body: { error: 'BLE write timeout after 15000ms' } });
    expect(statesSince(app, before)).toEqual([{ state: 'idle', deviceId: 'radio-1' }]);

    app.peripheral.heal();
    await app.advance(120_000);

    // One teardown, one reconnect: a second handling would have scheduled a
    // second, overlapping retry.
    expect(statesSince(app, before)).toEqual([
      { state: 'idle', deviceId: 'radio-1' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(app.peripheral.calls.connect).toBe(2);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
  });

  test('a write timeout recovers on its own when noble never reports the disconnect', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    // The wedged link also swallows the forced disconnect: no callback, no
    // 'disconnect' event. Only the transport itself can move on.
    app.peripheral.set({ write: 'hang', disconnects: 'never' });

    const send = track(app.post('/api/messages/ch%3APublic', { body: 'one' }));
    await app.advance(15_100);

    expect(send.value).toEqual({ status: 503, body: { error: 'BLE write timeout after 15000ms' } });
    expect(statesSince(app, before)).toEqual([{ state: 'idle', deviceId: 'radio-1' }]);
    expect(app.peripheral.calls.disconnect).toBe(1);

    app.peripheral.heal();
    await app.advance(120_000);

    expect(statesSince(app, before)).toEqual([
      { state: 'idle', deviceId: 'radio-1' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(app.peripheral.calls.connect).toBe(2);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
    expect(app.adapter.getSyncProgress().phase).toBe('done');
  });

  test("a drop during a stuck write fails it at once, and its timer can't kill the next link", async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    app.peripheral.set({ write: 'hang' });

    const send = track(app.post('/api/messages/ch%3APublic', { body: 'one' }));
    await app.advance(2_000);
    app.peripheral.heal();
    app.peripheral.drop();
    await app.advance(100);

    expect(send.value).toEqual({ status: 503, body: { error: 'Peripheral disconnected' } });

    // Reconnected at ~5 s, well inside the stuck write's 15 s: when that would
    // have fired, the new link must be left alone.
    await app.advance(RETRY_MS);
    await app.advance(30_000);

    expect(statesSince(app, before)).toEqual([
      { state: 'idle', deviceId: 'radio-1' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(app.peripheral.calls.disconnect).toBe(0);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
  });
});
