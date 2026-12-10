import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { type BleApp, rows, startBleApp, track } from '../../support/ble-app';
import { DEFAULT_LINK, keyOf, type Mesh, mockRadioTest, PROFILES } from '../../support/mock-radio';
import { deferTeardown } from '../../support/teardown';

vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));

// A radio that is still linked over BLE — every write completes — but has
// stopped answering: it hung, or its notifications are being lost. Nothing at
// the BLE layer fails, so only the protocol layer can notice. Through
// coresense's real BleTransport over a fake noble (tests/support/fake-noble.ts);
// the radio's silence is the mock's own link faults on the link under it.
//
// Who notices:
//  - meshcore-ts: nothing. The session's liveness poll (every 60 s) WRITES
//    DEVICE_QUERY and GET_BATT_AND_STORAGE but never waits for their replies
//    (MeshCoreSession.startLivenessPoll), so a silent radio passes it forever,
//    and it emits nothing a client could watch for.
//  - coresense: BleTransport declares the link dead on a write timeout, and
//    when a write gets no response frame (code < 0x80; pushes don't count) for
//    three minutes (REPLY_SILENCE_TIMEOUT_MS in src/main/transport/ble.ts). The
//    liveness poll's writes are what keep that clock running on an idle link.

const MINUTE = 60_000;

/** Set the user's silent-radio threshold (Settings › App › Behavior), as a
 *  save would: the transport reads it live. Restored after the test. */
function setSilentRadioResetMin(minutes: number): void {
  const before = stateHolder().getAppSettings();
  deferTeardown(() => stateHolder().setAppSettings(before));
  stateHolder().setAppSettings({ ...stateHolder().getAppSettings(), connection: { silentRadioResetMin: minutes } });
}

/** Connect and sync, then make the radio drop everything the app writes. */
async function silenced(app: BleApp): Promise<number> {
  await app.connectAndSync();
  if (!app.peripheral.link) throw new Error('no link');
  app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;
  return app.states.length;
}

function withAlice({ world, radio }: Pick<Mesh, 'world' | 'radio'>) {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, DEFAULT_LINK);
  radio.knows(alice);
  return alice;
}

describe.each(PROFILES)('a radio that accepts writes but never answers (%s)', (profile) => {
  const test = mockRadioTest(profile);

  test('each send fails on its own timeout', async ({ world, radio }) => {
    const alice = withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    // The radio stops handling anything the app sends.
    if (!app.peripheral.link) throw new Error('no link');
    app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    const channel = track(app.post('/api/messages/ch%3APublic', { body: 'hello?' }));
    const dm = track(app.post(`/api/messages/${encodeURIComponent(keyOf(alice))}`, { body: 'hello?' }));
    await app.advance(MINUTE);
    expect(rows(keyOf(alice))).toEqual([['hello?', 'sending']]);
    // The DM's retries run out after about a minute and a half.
    await app.advance(MINUTE);

    expect(channel.value).toEqual({ status: 503, body: { error: 'radio did not answer the channel send' } });
    expect(dm.value).toEqual({ status: 200, body: { ok: true, id: expect.any(String) } });
    expect(rows('ch:Public')).toEqual([['hello?', 'failed']]);
    expect(rows(keyOf(alice))).toEqual([['hello?', 'failed']]);
    expect(alice.messages).toEqual([]);
  });

  // What a user expects is that a radio that stops answering is noticed —
  // reported unresponsive, or the link reset so the reconnect loop can recover
  // it — while the liveness poll's writes keep completing (the test above shows
  // the fault bites: every send fails). Any one of a link reset (and
  // reconnect) at any point, or an error the user sees, counts as noticing.
  // BleTransport's reply-silence check does it (see the header); the next test
  // pins how.
  test('a radio that stops answering is noticed within ten minutes', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    if (!app.peripheral.link) throw new Error('no link');
    app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    await app.advance(10 * MINUTE);

    const noticed =
      app.states.slice(before).some((s) => s.state !== 'connected') ||
      app.errors.length > 0 ||
      app.peripheral.calls.connect > 1;
    expect(noticed).toBe(true);
  });

  test('a radio that stops answering has its link reset after three minutes, and the reconnect recovers it', async ({
    world,
    radio,
  }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    const link = app.peripheral.link;
    if (!link) throw new Error('no link');
    link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    // The first write to go unanswered is the liveness poll's, a minute after
    // the sync; for three minutes after that the link is left alone.
    await app.advance(3.5 * MINUTE);
    expect(app.states.slice(before)).toEqual([]);
    expect(app.peripheral.calls.connect).toBe(1);

    // Then the link is reset and the reconnect loop brings up a new one, on
    // which the radio answers again.
    await app.advance(MINUTE + 10_000);
    expect(app.states.slice(before)).toEqual([
      { state: 'idle', deviceId: 'radio-1' },
      { state: 'idle' },
      { state: 'connecting', deviceId: 'radio-1' },
      { state: 'connected', deviceId: 'radio-1' },
    ]);
    expect(app.peripheral.calls.connect).toBe(2);
    expect(app.peripheral.link).not.toBe(link);
    expect(app.adapter.getSyncProgress().phase).toBe('done');
    expect(app.errors).toEqual([]);
  });

  test('a quiet radio that still answers is never reset', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;

    await app.advance(15 * MINUTE);

    expect(app.states.slice(before)).toEqual([]);
    expect(app.peripheral.calls.connect).toBe(1);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
  });

  // The silence is measured on a monotonic clock: a wall-clock correction
  // while it runs neither stretches nor shortens it.
  test.for([
    ['back', -60],
    ['forward', 60],
  ] as const)('a wall clock set an hour %s mid-silence does not move the reset', async ([, shiftMin], { world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    const before = await silenced(app);

    await app.advance(1.5 * MINUTE);
    app.setWallClock(shiftMin * MINUTE);
    await app.advance(2 * MINUTE);
    expect(app.states.slice(before)).toEqual([]);

    await app.advance(MINUTE + 10_000);
    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(app.peripheral.calls.connect).toBe(2);
  });

  // A main process that stalls mid-silence (no timer runs for four minutes)
  // resets the link as soon as it resumes, not a full window later.
  test('a stall longer than the window resets the link as soon as the process resumes', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    const before = await silenced(app);

    // The liveness poll's write, a minute in, goes unanswered.
    await app.advance(MINUTE + 5_000);
    expect(app.states.slice(before)).toEqual([]);
    app.stall(4 * MINUTE);
    await app.advance(6_000);

    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
  });

  // The window is the user's setting. In each case the first write to go
  // unanswered is the liveness poll's, a minute after the sync.
  test('the reset waits for the configured threshold', async ({ world, radio }) => {
    withAlice({ world, radio });
    setSilentRadioResetMin(10);
    const app = await startBleApp(radio);
    const before = await silenced(app);

    await app.advance(10.5 * MINUTE);
    expect(app.states.slice(before)).toEqual([]);
    expect(app.peripheral.calls.connect).toBe(1);

    await app.advance(MINUTE);
    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(app.peripheral.calls.connect).toBe(2);
  });

  test('lowering the threshold applies to a silence already under way, without a restart', async ({ world, radio }) => {
    withAlice({ world, radio });
    setSilentRadioResetMin(10);
    const app = await startBleApp(radio);
    const before = await silenced(app);

    await app.advance(2 * MINUTE);
    expect(app.states.slice(before)).toEqual([]);
    setSilentRadioResetMin(2);
    // The next poll write pulls the reset in to two minutes after the first
    // unanswered write: about now, not at eleven minutes.
    await app.advance(1.5 * MINUTE);

    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(app.peripheral.calls.connect).toBe(2);
  });

  test('raising the threshold applies to a silence already under way, without a restart', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    const before = await silenced(app);

    await app.advance(2 * MINUTE);
    setSilentRadioResetMin(10);
    // Past the default's four-minute mark.
    await app.advance(4 * MINUTE);
    expect(app.states.slice(before)).toEqual([]);
    expect(app.peripheral.calls.connect).toBe(1);

    await app.advance(6 * MINUTE);
    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
  });

  // A push (code 0x80+) is the radio talking, not answering: a radio that drops
  // what the app writes but still pushes is reset on the same clock.
  test('pushes from a radio that does not answer do not keep its link alive', async ({ world, radio }) => {
    const alice = withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    if (!app.peripheral.link) throw new Error('no link');
    app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    // Half a minute before the link would be reset (see the test above).
    await app.advance(3.5 * MINUTE);
    // MSG_WAITING push for a DM; the app's sync request for it is dropped.
    await world.play((s) => s.dm({ from: alice, text: 'hello' }).wait('5s'));
    expect(app.states.slice(before)).toEqual([]);
    await app.advance(MINUTE);

    expect(app.states.slice(before)[0]).toEqual({ state: 'idle', deviceId: 'radio-1' });
    expect(app.peripheral.calls.connect).toBe(2);
  });

  // GAP (meshcore-ts): getContacts() resolves once its walk "ends", and 10 s of
  // silence counts as an end even when the radio never started one (no
  // RESP_CONTACTS_START) — with the library's cached list, and nothing to say
  // it is stale. So coresense's refresh reports success with the cached count
  // for a radio that never heard the request. Right behaviour: a walk the
  // radio never acknowledged rejects (or is flagged incomplete), and the
  // refresh answers 503.
  test.fails('a contact refresh the radio never answers reports failure', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    if (!app.peripheral.link) throw new Error('no link');
    app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    const res = await app.settle(app.post('/api/contacts/refresh'), 2 * MINUTE);

    expect(res.status).toBe(503);
  });

  test('a DM that arrived while notifications were lost shows up with the next one', async ({ world, radio }) => {
    const alice = withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const link = app.peripheral.link;
    if (!link) throw new Error('no link');
    // The radio answers, but nothing it sends reaches the app: its
    // MSG_WAITING push for this DM is lost.
    link.faults.dropNext = Number.MAX_SAFE_INTEGER;
    await world.play((s) => s.dm({ from: alice, text: 'during' }).wait('5s'));
    link.faults.reset();

    // Nothing goes back for it: the liveness poll does not sync messages.
    await app.advance(2 * MINUTE);
    expect(rows(keyOf(alice))).toEqual([]);

    // The next DM's MSG_WAITING drains the radio's queue, the lost one too.
    await world.play((s) => s.dm({ from: alice, text: 'after' }).wait('5s'));
    await app.advance(5_000);

    expect(rows(keyOf(alice))).toEqual([
      ['during', 'received'],
      ['after', 'received'],
    ]);
    expect(await app.transportState()).toEqual({ state: 'connected', deviceId: 'radio-1' });
  });
});
