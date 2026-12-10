import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe, vi } from 'vitest';
import { rows, startBleApp, track } from '../../support/ble-app';
import { DEFAULT_LINK, keyOf, type Mesh, mockRadioTest, PROFILES } from '../../support/mock-radio';

vi.mock('@stoprocent/noble', async () => ({ default: (await import('../../support/fake-noble')).fakeNoble }));

// A radio that is still linked over BLE — every write completes — but has
// stopped answering: it hung, or its notifications are being lost. Nothing at
// the BLE layer fails, so only the protocol layer can notice. Through
// coresense's real BleTransport over a fake noble (tests/support/fake-noble.ts);
// the radio's silence is the mock's own link faults on the link under it.
//
// Where it stands today: nothing notices.
//  - meshcore-ts: the session's liveness poll (every 60 s) WRITES
//    DEVICE_QUERY and GET_BATT_AND_STORAGE but never waits for their replies
//    (MeshCoreSession.startLivenessPoll), so a silent radio passes it forever,
//    and it emits nothing a client could watch for.
//  - coresense: BleTransport declares a link dead only on a write timeout. Its
//    forceLinkDead comment names "no rx traffic for too long" as a trigger, but
//    no such check exists.

const MINUTE = 60_000;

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

  // GAP (meshcore-ts + coresense, see the header): what a user expects is that
  // a radio that stops answering is noticed — reported unresponsive, or the
  // link reset so the reconnect loop can recover it. Either layer could do it:
  // the library's liveness poll could time its replies out and say so, or
  // BleTransport could treat a long rx silence as a dead link.
  //
  // Today, ten minutes in: no transportState change, no error, the GATT link
  // untouched, while the liveness poll's writes keep completing. Any one of
  // those changing — a link reset (and reconnect) at any point, or an error
  // the user sees — counts as noticing.
  test.fails('a radio that stops answering is noticed within ten minutes', async ({ world, radio }) => {
    withAlice({ world, radio });
    const app = await startBleApp(radio);
    await app.connectAndSync();
    const before = app.states.length;
    const writes = app.peripheral.calls.writes.length;
    if (!app.peripheral.link) throw new Error('no link');
    app.peripheral.link.faults.dropNextIn = Number.MAX_SAFE_INTEGER;

    await app.advance(10 * MINUTE);

    // The poll really did keep writing to the silent radio.
    expect(app.peripheral.calls.writes.length - writes).toBeGreaterThanOrEqual(20);
    const noticed =
      app.states.slice(before).some((s) => s.state !== 'connected') ||
      app.errors.length > 0 ||
      app.peripheral.calls.connect > 1;
    expect(noticed).toBe(true);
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
