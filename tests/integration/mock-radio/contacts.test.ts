import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { captureBus } from '../../support/bus';
import {
  connectApp,
  DEFAULT_LINK,
  keyOf,
  type Mesh,
  mockRadioTest,
  PROFILES,
  pathKey,
  repeaterChain,
} from '../../support/mock-radio';

// Contact management end to end: the /api/contacts routes change the radio's
// own contact table, and the radio's adverts and pushes change the app's.

/** Contact flags byte: bit 0 favourite, bits 1-3 telemetry base / loc / env. */
const FLAG = { favourite: 0x01, base: 0x02, loc: 0x04, env: 0x08 };
/** out_path_len for "no path known: flood". */
const OUT_PATH_UNKNOWN = 0xff;

const appContacts = () =>
  stateHolder()
    .getContacts()
    .map((c) => c.name)
    .sort();
const appContact = (name: string) =>
  stateHolder()
    .getContacts()
    .find((c) => c.name === name);
/** [name, onRadio] for every row in the discovered pool. */
const discovered = () =>
  discoveredStore
    .list([])
    .map((d) => [d.name, d.onRadio] as const)
    .sort();

describe.each(PROFILES)('contacts on a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);
  const radioContacts = (radio: Mesh['radio']) =>
    radio.state.contactTable
      .filter((c) => c.name)
      .map((c) => c.name)
      .sort();

  describe('flags', () => {
    test('favourite and telemetry permissions are written to the radio’s contact flags', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const fav = await app.settle(app.put(`/api/contacts/${pathKey(alice)}/favourite`, { favourite: true }));
      const perms = await app.settle(
        app.put(`/api/contacts/${pathKey(alice)}/telemetry-perms`, { base: true, loc: false, env: true }),
      );

      expect([fav.status, perms.status]).toEqual([200, 200]);
      // The permission write rewrites the whole record and must keep the favourite bit.
      expect(radio.state.findContact(alice.publicKey)?.flags).toBe(FLAG.favourite | FLAG.base | FLAG.env);
      expect(appContact('Alice')).toMatchObject({
        favourite: true,
        telemetryPerms: { base: true, loc: false, env: true },
      });
    });

    test('a contact already a favourite on the radio is one in the app after connecting', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      radio.knows(alice, bob);
      const entry = radio.state.findContact(alice.publicKey);
      if (entry) entry.flags |= FLAG.favourite;

      await connectApp(transport);

      expect(appContact('Alice')?.favourite).toBe(true);
      expect(appContact('Bob')?.favourite).toBe(false);
    });
  });

  describe('paths', () => {
    test('a path set by hand is stored on the radio and the next DM follows it', async ({ world, radio, transport }) => {
      const far = world.companion({ name: 'Far' });
      const chain = repeaterChain(world, radio, far, 2, DEFAULT_LINK);
      radio.knows(far);
      const app = await connectApp(transport);
      const outPathHex = chain.map((r) => toHex(r.publicKey).slice(0, 2)).join('');

      const set = await app.settle(app.put(`/api/contacts/${pathKey(far)}/path`, { outPathHex }));
      await app.send(keyOf(far), 'over the manual path');
      await app.advance(15_000);

      expect(set.status).toBe(200);
      const entry = radio.state.findContact(far.publicKey);
      expect([entry?.outPathLen, toHex(entry?.outPath.slice(0, 2) ?? new Uint8Array())]).toEqual([2, outPathHex]);
      expect(appContact('Far')).toMatchObject({ outPathHex, hops: 2, pathManual: true });
      // Sent direct (not flooded) through both relays, and acknowledged.
      expect(far.messages.map((m) => [m.text, m.flood, m.relays])).toEqual([['over the manual path', false, 2]]);
      expect(app.dms(far).map((m) => m.state)).toEqual(['ack']);
    });

    test('resetting a path makes the radio flood the next DM', async ({ world, radio, transport }) => {
      const far = world.companion({ name: 'Far' });
      const chain = repeaterChain(world, radio, far, 2, DEFAULT_LINK);
      radio.knows(far);
      const app = await connectApp(transport);
      const outPathHex = chain.map((r) => toHex(r.publicKey).slice(0, 2)).join('');
      await app.settle(app.put(`/api/contacts/${pathKey(far)}/path`, { outPathHex }));

      const reset = await app.settle(app.del(`/api/contacts/${pathKey(far)}/path`));
      const outPathLenAfterReset = radio.state.findContact(far.publicKey)?.outPathLen;
      const contactAfterReset = appContact('Far');
      await app.send(keyOf(far), 'flooded');
      await app.advance(15_000);

      expect(reset.status).toBe(200);
      expect(outPathLenAfterReset).toBe(OUT_PATH_UNKNOWN);
      expect([contactAfterReset?.outPathHex, contactAfterReset?.hops]).toEqual([undefined, undefined]);
      expect(far.messages.map((m) => [m.text, m.flood])).toEqual([['flooded', true]]);
    });

    test('the inbound hop count of a contact heard through a relay can be measured', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const relay = world.repeater({ name: 'Relay' });
      radio.knows(alice);
      const app = await connectApp(transport);
      radio.hears(alice, { timestamp: '10s', via: [relay] });
      await app.advance(3_000);

      const res = await app.settle(app.post(`/api/contacts/${pathKey(alice)}/advert-path?force=1`));

      expect(res).toEqual({
        status: 200,
        body: {
          cached: true,
          hops: 1,
          pathHex: toHex(relay.publicKey).slice(0, 2),
          recvTimestampUnix: expect.any(Number),
          fromCache: false,
        },
      });
    });

    test('measuring a node that is not on the radio is a 422, not a radio error', async ({ world, transport }) => {
      const stranger = world.companion({ name: 'Stranger' });
      const app = await connectApp(transport);

      const res = await app.settle(app.post(`/api/contacts/${pathKey(stranger)}/advert-path?force=1`));

      expect(res).toEqual({ status: 422, body: { error: 'contact is not on the radio', code: 'not_on_radio' } });
    });
  });

  describe('adding and removing', () => {
    test('removing a contact from the radio keeps it discovered, and adding it back restores messaging', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      const removed = await app.settle(app.post(`/api/contacts/${pathKey(alice)}/remove-from-radio`));
      const afterRemove = { app: appContacts(), radio: radioContacts(radio), pool: discovered() };
      const added = await app.settle(app.post(`/api/contacts/${pathKey(alice)}/add-to-radio`));
      await app.send(keyOf(alice), 'back again');
      await app.advance(10_000);

      expect([removed.status, added.status]).toEqual([200, 200]);
      expect(afterRemove).toEqual({
        app: ['Bob'],
        radio: ['Bob'],
        pool: [
          ['Alice', false],
          ['Bob', true],
        ],
      });
      expect([appContacts(), radioContacts(radio)]).toEqual([
        ['Alice', 'Bob'],
        ['Alice', 'Bob'],
      ]);
      expect(alice.messages.map((m) => m.text)).toEqual(['back again']);
      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
    });

    test('deleting a contact removes it from the radio as well', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      const res = await app.settle(app.del(`/api/contacts/${pathKey(alice)}`));

      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect([appContacts(), radioContacts(radio)]).toEqual([['Bob'], ['Bob']]);
      expect(radio).toHaveReceivedCommand('REMOVE_CONTACT');
    });

    test('a refresh picks up a contact the radio gained without announcing it', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      radio.knows(alice);
      const app = await connectApp(transport);
      radio.knows(bob); // silent: no push
      expect(appContacts()).toEqual(['Alice']);

      const res = await app.settle(app.post('/api/contacts/refresh'));

      expect(res).toEqual({ status: 200, body: { ok: true, count: 2 } });
      expect(appContacts()).toEqual(['Alice', 'Bob']);
    });
  });

  describe('adverts from new nodes', () => {
    test('in auto-add mode a new node shows up live, heard now, with its inbound hops (#45)', async ({
      world,
      radio,
      transport,
    }) => {
      const dave = world.companion({ name: 'Dave' });
      const relay = world.repeater({ name: 'Relay' });
      const app = await connectApp(transport);
      // What an already-open window receives. A row that only reaches the REST
      // snapshot still leaves the Contact Manager stale until a reload.
      const liveContacts = captureBus('contacts');
      const liveDiscovered = captureBus('discovered');
      const before = Date.now();

      radio.hears(dave, { via: [relay] });
      await app.advance(3_000);
      const pool = (await app.get('/api/discovered-contacts')).body as Array<Record<string, unknown>>;
      const pushedDave = liveDiscovered.last()?.find((d) => d.key === keyOf(dave));

      // The firmware announces an auto-added node with the 33-byte PUSH_ADVERT,
      // not PUSH_NEW_ADVERT (that one means "refused"), so this is the frame
      // that has to put Dave in the list without a reconnect.
      expect(radio).toHavePushed('ADVERT');
      expect(radio).not.toHavePushed('NEW_ADVERT');
      expect(appContacts()).toEqual(['Dave']);
      expect(pool).toEqual([
        expect.objectContaining({
          key: keyOf(dave),
          onRadio: true,
          lastHeardMs: expect.any(Number),
          observedHops: 1,
          observedPathHex: toHex(relay.publicKey).slice(0, 2),
        }),
      ]);
      expect(pool[0].lastHeardMs).toBeGreaterThanOrEqual(before);
      expect(liveContacts.last()?.map((c) => c.name)).toEqual(['Dave']);
      expect(pushedDave).toMatchObject({
        onRadio: true,
        lastHeardMs: pool[0].lastHeardMs,
        observedHops: 1,
        observedPathHex: toHex(relay.publicKey).slice(0, 2),
      });
    });

    test('in manual-add mode a new node is only discovered until it is added, then it can be messaged', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol', location: { lat: 3, lon: 4 } });
      world.link(radio, carol, DEFAULT_LINK);
      const app = await connectApp(transport);

      radio.hears(carol, { as: 'new-advert' });
      await app.advance(3_000);
      await world.play((s) => s.dm({ from: carol, text: 'before I am a contact' }).wait('3s'));
      const beforeAdd = { app: appContacts(), radio: radio.state.numContacts, dms: app.dms(carol).length };
      const pool = (await app.get('/api/discovered-contacts')).body;
      const added = await app.settle(app.post(`/api/contacts/${pathKey(carol)}/add-to-radio`));
      await app.send(keyOf(carol), 'hello carol');
      await app.advance(10_000);

      expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol' });
      expect(beforeAdd).toEqual({ app: [], radio: 0, dms: 0 });
      expect(pool).toEqual([
        expect.objectContaining({ key: keyOf(carol), name: 'Carol', kind: 'chat', onRadio: false, gpsLat: 3, gpsLon: 4 }),
      ]);
      expect(added.status).toBe(200);
      expect(radioContacts(radio)).toEqual(['Carol']);
      expect(appContact('Carol')).toMatchObject({ kind: 'chat', gpsLat: 3, gpsLon: 4 });
      expect(carol.messages.map((m) => m.text)).toEqual(['hello carol']);
      expect(app.dms(carol).map((m) => [m.body, m.state])).toEqual([['hello carol', 'ack']]);
    });

    test('with the contact table full a new node stays discovered and adding it is refused', async ({ world }) => {
      const radio = world.radio({ id: 'tiny', name: 'Tiny', limits: { maxContacts: 2 } });
      const [a1, a2, a3] = ['A1', 'A2', 'A3'].map((name) => world.companion({ name }));
      radio.knows(a1, a2);
      const app = await connectApp(radio.connectInProcess());

      radio.hears(a3);
      await app.advance(3_000);
      const res = await app.settle(app.post(`/api/contacts/${pathKey(a3)}/add-to-radio`));

      expect(radio).toHavePushed('CONTACTS_FULL');
      expect(appContacts()).toEqual(['A1', 'A2']);
      expect(discovered()).toEqual([
        ['A1', true],
        ['A2', true],
        ['A3', false],
      ]);
      expect(res).toEqual({
        status: 409,
        body: {
          error: 'Contact list full — remove a contact or enable overwrite-oldest.',
          code: 'contact_table_full',
        },
      });
    });

    test('with overwrite-oldest on, a new node replaces the oldest contact in the app too', async ({ world }) => {
      const AUTO_ADD_OVERWRITE_OLDEST = 0x01;
      const radio = world.radio({
        id: 'tiny',
        name: 'Tiny',
        limits: { maxContacts: 2 },
        prefs: { autoaddConfig: AUTO_ADD_OVERWRITE_OLDEST },
      });
      const [a1, a2, a3] = ['A1', 'A2', 'A3'].map((name) => world.companion({ name }));
      radio.knows(a1, a2);
      const app = await connectApp(radio.connectInProcess());
      await app.advance(2_000);

      radio.hears(a3);
      await app.advance(3_000);

      expect(radio).toHavePushed('CONTACT_DELETED');
      expect(radioContacts(radio)).toEqual(['A2', 'A3']);
      expect(appContacts()).toEqual(['A2', 'A3']);
      expect(discovered()).toEqual([
        ['A1', false],
        ['A2', true],
        ['A3', true],
      ]);
    });
  });
});
