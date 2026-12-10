import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { channelKey } from '../../../src/shared/conversationKey';
import type { DiscoveredContact, Message, SearchOptions, SearchResults } from '../../../src/shared/types';
import {
  connectApp,
  DEFAULT_LINK,
  keyOf,
  type Mesh,
  type MockApp,
  mockRadioTest,
  PROFILES,
  pathKey,
} from '../../support/mock-radio';

// The search index under live traffic: messages and contacts arrive through a
// real session on a mock radio, and every assertion goes through
// POST /api/search, the route the renderer's search panel calls. Storage-level
// ranking, escaping and paging are covered in tests/integration/storage/
// search-*.test.ts; this suite is about what gets INTO the index (and out of
// it) as the mesh and the user act.
//
// Message bodies are indexed by sqlite triggers on the messages table, so they
// are searchable the moment a row is written. Conversation names (channels,
// contacts) are rebuilt from the holder on a coalesced 1 s timer, so every
// contact/channel change below is followed by an `app.advance` before the
// search.

async function search(app: MockApp, query: string, opts: Partial<SearchOptions> = {}): Promise<SearchResults> {
  const res = await app.post('/api/search', { query, sort: 'recency', ...opts });
  if (res.status !== 200) throw new Error(`POST /api/search → ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as unknown as SearchResults;
}

/** [key, body] for every message hit, newest first. */
const messageHits = (r: SearchResults) => r.messages.map((m) => [m.key, m.body]);
/** [kind, name] for every conversation hit. */
const conversationHits = (r: SearchResults) => r.conversations.map((c) => [c.kind, c.name]);
/** A well-formed search answer, whatever it found. A pin's passing sibling
 *  asserts this on the pin's own query, so a failing request (search() throws
 *  on a non-200) can't hide inside the test.fails. */
const WELL_FORMED = {
  conversations: expect.any(Array),
  messages: expect.any(Array),
  total: { conversations: expect.any(Number), messages: expect.any(Number) },
};

/** Drop the link, bring it back, and check the app really ran a fresh
 *  handshake (rather than searching the same sqlite file while offline). */
async function reconnect(app: MockApp, transport: Mesh['transport']): Promise<void> {
  transport.faults.disconnect();
  await app.advance(1_000);
  expect(app.adapter.getSyncProgress().phase).toBe('idle');
  transport.reconnect();
  await app.advance(10_000);
  expect(app.adapter.getSyncProgress().phase).toBe('done');
  expect(transport.connection.id).toBe('in-process-2');
}

describe.each(PROFILES)('search under live traffic (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('messages', () => {
    test('a received channel post is searchable right away, under its channel and poster', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'meet at the north ridge' }).wait('3s'));

      const res = await search(app, 'ridge');
      expect(res.total.messages).toBe(1);
      expect(res.messages[0]).toMatchObject({
        id: app.channelMessages('Public')[0].id,
        key: 'ch:Public',
        fromPublicKeyHex: 'name:Alice',
        body: 'meet at the north ridge',
        snippet: 'meet at the north <mark>ridge</mark>',
      });
      // The channel's conversation hit counts it too.
      expect((await search(app, 'Public')).conversations).toEqual([
        expect.objectContaining({ kind: 'channel', key: 'ch:Public', name: 'Public' }),
      ]);
      expect((await search(app, 'ridge')).conversations).toEqual([]);
    });

    test('a received DM is searchable in that contact’s conversation, and by the contact’s name', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      await world.play((s) =>
        s.dm({ from: alice, text: 'the gate code changed' }).wait('3s').dm({ from: bob, text: 'lunch?' }).wait('3s'),
      );

      const byBody = await search(app, 'gate code');
      expect(byBody.messages).toEqual([
        expect.objectContaining({
          key: keyOf(alice),
          fromPublicKeyHex: toHex(alice.publicKey),
          body: 'the gate code changed',
        }),
      ]);
      // Searching her name finds the contact and, through it, everything she sent.
      const byName = await search(app, 'Alice');
      expect(byName.conversations).toEqual([
        expect.objectContaining({ kind: 'contact', key: keyOf(alice), publicKeyHex: toHex(alice.publicKey) }),
      ]);
      expect(messageHits(byName)).toEqual([[keyOf(alice), 'the gate code changed']]);
    });

    test('our own sends are searchable as ours, in the conversation they went to', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const dm = await app.send(keyOf(alice), 'bringing the antenna');
      await app.advance(5_000);
      const post = await app.send('ch:Public', 'antenna test in five');
      await app.advance(5_000);

      const res = await search(app, 'antenna');
      expect(res.messages.map((m) => [m.id, m.key, m.fromPublicKeyHex])).toEqual([
        [post.body.id, 'ch:Public', null],
        [dm.body.id, keyOf(alice), null],
      ]);
      expect(messageHits(await search(app, 'antenna', { fromPk: 'self', categories: ['dm'] }))).toEqual([
        [keyOf(alice), 'bringing the antenna'],
      ]);
    });

    test('posts with colons and unicode are findable by their words', async ({ world, radio, transport }) => {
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

      const bodies = async (q: string, opts?: Partial<SearchOptions>) =>
        (await search(app, q, opts)).messages.map((m) => m.body);
      // Colons are query syntax to FTS5; the search treats them as spaces.
      expect(await bodies('re: the plan')).toEqual(['re: the plan: go at 10:30']);
      expect(await bodies('10:30')).toEqual(['re: the plan: go at 10:30']);
      // Diacritics fold both ways.
      expect(await bodies('hello')).toEqual(['héllo 👋 mesh — ünïcödé']);
      expect(await bodies('ünïcödé')).toEqual(['héllo 👋 mesh — ünïcödé']);
      expect(await bodies('unicode')).toEqual(['héllo 👋 mesh — ünïcödé']);
      // A poster name with a colon-free emoji still narrows by sender.
      expect(await bodies('ok', { fromPk: 'name:Ops 🛰' })).toEqual(['ok']);
    });

    test('a full-length post is findable by a word at its very end', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      // Firmware caps "name: text" at 160 bytes; fill it, ending on a unique word.
      const tail = ' zebracrossing';
      const filler = 'lorem ipsum dolor sit amet '.repeat(10).slice(0, 160 - 'Alice: '.length - tail.length);
      const text = filler + tail;

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text }).wait('3s'));

      expect(app.channelMessages('Public').map((m) => m.body)).toEqual([text]);
      const res = await search(app, 'zebracrossing');
      expect(res.messages.map((m) => m.body)).toEqual([text]);
      // The snippet is a window around the match, not the whole body.
      expect(res.messages[0].snippet).toMatch(/^….*<mark>zebracrossing<\/mark>$/);
    });

    test('a post heard over two routes is one search hit, not two', async ({ world, radio, transport }) => {
      // Diamond: Alice — North — Base and Alice — South1 — South2 — Base; the
      // longer route's copy lands after the message was already delivered.
      const alice = world.companion({ name: 'Alice' });
      const north = world.repeater({ name: 'North' });
      const south1 = world.repeater({ name: 'South1' });
      const south2 = world.repeater({ name: 'South2' });
      world.link(alice, north, DEFAULT_LINK);
      world.link(north, radio, DEFAULT_LINK);
      world.link(alice, south1, DEFAULT_LINK);
      world.link(south1, south2, DEFAULT_LINK);
      world.link(south2, radio, DEFAULT_LINK);
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'diamond route' }).wait('10s'));

      expect(app.channelMessages('Public')[0].meta?.paths).toHaveLength(2);
      const res = await search(app, 'diamond');
      expect(res.total.messages).toBe(1);
      expect(res.messages).toHaveLength(1);
      expect((await search(app, 'route')).total.messages).toBe(1);
    });
  });

  describe('deleting messages', () => {
    test('a deleted DM and a deleted channel post drop out of search; the rest stay', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'beacon one' })
          .wait('2s')
          .dm({ from: alice, text: 'beacon two' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'beacon three' })
          .wait('3s'),
      );
      const [dmOne] = app.dms(alice);
      const [post] = app.channelMessages('Public');

      const delDm = await app.del(`/api/messages/${pathKey(alice)}/${encodeURIComponent(dmOne.id)}`);
      const delPost = await app.del(`/api/messages/${encodeURIComponent('ch:Public')}/${encodeURIComponent(post.id)}`);

      expect([delDm.status, delPost.status]).toEqual([200, 200]);
      expect(messageHits(await search(app, 'beacon'))).toEqual([[keyOf(alice), 'beacon two']]);
      expect((await search(app, 'three')).total.messages).toBe(0);
    });

    test('a deleted channel post stays out of search when a slower route’s copy arrives afterwards', async ({
      world,
      radio,
      transport,
    }) => {
      // Two routes; the long one is slow, so its copy of the post lands after
      // the user has already deleted the row the first copy made.
      const alice = world.companion({ name: 'Alice' });
      const north = world.repeater({ name: 'North' });
      const south = world.repeater({ name: 'South' });
      world.link(alice, north, DEFAULT_LINK);
      world.link(north, radio, DEFAULT_LINK);
      world.link(alice, south, DEFAULT_LINK);
      world.link(south, radio, { ...DEFAULT_LINK, latency: '8s' });
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'delete me please' }).wait('3s'));
      const [row] = app.channelMessages('Public');
      expect(row.meta?.paths).toHaveLength(1);
      const del = await app.del(`/api/messages/${encodeURIComponent('ch:Public')}/${encodeURIComponent(row.id)}`);
      const heardBefore = world.delivered.filter((d) => d.to === radio.id && d.entry.payloadType === 'GRP_TXT').length;
      await app.advance(15_000);
      const heardAfter = world.delivered.filter((d) => d.to === radio.id && d.entry.payloadType === 'GRP_TXT').length;

      expect(del.status).toBe(200);
      // The second copy really did reach the radio after the delete…
      expect([heardBefore, heardAfter]).toEqual([1, 2]);
      // …and brought back neither the row nor its search hit.
      expect(app.channelMessages('Public')).toEqual([]);
      expect((await search(app, 'delete me')).total.messages).toBe(0);
    });

    test('a deleted message stays out of search across a reconnect', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: 'Public', text: 'gone for good' })
          .wait('2s')
          .channelPost({ from: alice, channel: 'Public', text: 'here for good' })
          .wait('3s'),
      );
      const [gone] = app.channelMessages('Public');
      await app.del(`/api/messages/${encodeURIComponent('ch:Public')}/${encodeURIComponent(gone.id)}`);

      await reconnect(app, transport);

      expect(messageHits(await search(app, 'good'))).toEqual([['ch:Public', 'here for good']]);
    });
  });

  describe('contacts', () => {
    test('contacts already on the radio are searchable by name and by public-key prefix or suffix', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const hill = world.repeater({ name: 'Hilltop' });
      radio.knows(alice, hill);
      const app = await connectApp(transport);
      const pk = toHex(alice.publicKey);

      expect(conversationHits(await search(app, 'Alice'))).toEqual([['contact', 'Alice']]);
      expect((await search(app, 'Hilltop')).conversations).toEqual([
        expect.objectContaining({ key: keyOf(hill), contactKind: 'repeater' }),
      ]);
      expect(conversationHits(await search(app, pk.slice(0, 8)))).toEqual([['contact', 'Alice']]);
      expect(conversationHits(await search(app, pk.slice(-8)))).toEqual([['contact', 'Alice']]);
    });

    test('a node auto-added from its advert becomes searchable', async ({ world, radio, transport }) => {
      const carol = world.companion({ name: 'Carol' });
      const app = await connectApp(transport);
      expect((await search(app, 'Carol')).conversations).toEqual([]);

      radio.hears(carol, { as: 'auto-add' });
      await app.advance(3_000);

      expect(radio).toHavePushed('ADVERT', { publicKey: carol.publicKey });
      expect((await search(app, 'Carol')).conversations).toEqual([
        expect.objectContaining({ kind: 'contact', key: keyOf(carol), name: 'Carol' }),
      ]);
    });

    test('a node only discovered in manual-add mode is not searchable until it is added', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol' });
      const app = await connectApp(transport);

      radio.hears(carol, { as: 'new-advert' });
      await app.advance(3_000);
      const beforeAdd = await search(app, 'Carol');
      const added = await app.settle(app.post(`/api/contacts/${pathKey(carol)}/add-to-radio`));

      expect(beforeAdd.conversations).toEqual([]);
      expect(added.status).toBe(200);
      expect(conversationHits(await search(app, 'Carol'))).toEqual([['contact', 'Carol']]);
    });

    test('a re-advert under a new name replaces the old name in search', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      // The body names neither name, so only sender expansion can find it.
      await world.play((s) => s.dm({ from: alice, text: 'new handle soon' }).wait('3s'));
      const beforeRename = messageHits(await search(app, 'Alice'));

      alice.name = 'Ally';
      radio.hears(alice, { timestamp: '10s' });
      await app.advance(3_000);

      expect(beforeRename).toEqual([[keyOf(alice), 'new handle soon']]);
      expect(radio.state.findContact(alice.publicKey)?.name).toBe('Ally');
      const old = await search(app, 'Alice');
      expect([old.conversations, old.messages]).toEqual([[], []]);
      const res = await search(app, 'Ally');
      expect(res.conversations).toEqual([expect.objectContaining({ key: keyOf(alice), name: 'Ally' })]);
      // Her history follows the contact: same key, found through the new name.
      expect(messageHits(res)).toEqual([[keyOf(alice), 'new handle soon']]);
    });

    // "Remove from radio" frees a slot and keeps the node discovered; it is not
    // "Remove (clears history)", so the conversation's messages remain.
    const removeAliceFromRadio = async ({ world, radio, transport }: Mesh) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'keep this thread' }).wait('3s'));
      const before = messageHits(await search(app, 'Alice'));
      const removed = await app.settle(app.post(`/api/contacts/${pathKey(alice)}/remove-from-radio`));
      // The pin's query, run here so the passing test below sees it answer.
      const byName = await search(app, 'Alice');
      return { app, alice, before, status: removed.status, byName };
    };

    test('a contact removed from the radio keeps its DMs searchable by their text', async ({ world, radio, transport }) => {
      const { app, alice, before, status, byName } = await removeAliceFromRadio({ world, radio, transport });

      expect(before).toEqual([[keyOf(alice), 'keep this thread']]);
      expect(status).toBe(200);
      expect(byName).toEqual(WELL_FORMED);
      expect(messageHits(await search(app, 'thread'))).toEqual([[keyOf(alice), 'keep this thread']]);
    });

    // Searching the contact's NAME still finds their DMs after "Remove from
    // radio" — the history is kept, so it stays reachable the way it was
    // before the removal. The name→sender expansion in storage/search.ts runs
    // over conversations_fts, which indexes a removed node that still has DMs
    // (named from the discovered pool) for exactly this. The setup is checked
    // by the passing test above.
    test('a contact removed from the radio still has its DMs found by its name', async ({ world, radio, transport }) => {
      const { alice, byName } = await removeAliceFromRadio({ world, radio, transport });

      expect(messageHits(byName)).toEqual([[keyOf(alice), 'keep this thread']]);
    });

    // What the renderer does with that hit: open the conversation (read-only
    // while no contact holds its key, named from the discovered pool), add the
    // node back, and message it. The view swaps back to the normal DM view on
    // an exact key match, so the returning contact must carry the hit's key.
    test('a removed contact’s DMs open from search, and messaging works again once it is added back', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, alice, byName } = await removeAliceFromRadio({ world, radio, transport });
      const [hit] = byName.messages;
      const contactKeys = () =>
        stateHolder()
          .getContacts()
          .map((c) => c.key);
      const discoveredAlice = async () => {
        const res = await app.get('/api/discovered-contacts');
        return (res.body as DiscoveredContact[]).find((d) => d.key === hit.key);
      };

      expect(hit.key).toBe(keyOf(alice));
      expect(contactKeys()).not.toContain(hit.key);
      // Open: the history loads with no contact behind it, and the pool still names her.
      const opened = await app.get(`/api/messages/${encodeURIComponent(hit.key)}`);
      expect(opened.status).toBe(200);
      expect((opened.body as Message[]).map((m) => m.body)).toEqual(['keep this thread']);
      expect(await discoveredAlice()).toMatchObject({ name: 'Alice', onRadio: false, blocked: false });

      // Add back, the way the view's button does.
      const added = await app.settle(app.post(`/api/contacts/${pathKey(alice)}/add-to-radio`));
      expect(added.status).toBe(200);
      expect(radio.state.findContact(alice.publicKey)?.name).toBe('Alice');
      expect(contactKeys()).toContain(hit.key);
      expect(await discoveredAlice()).toMatchObject({ onRadio: true });

      // The conversation works again: a send reaches her and is acked, in the same history.
      const sent = await app.send(hit.key, 'back on the radio');
      await app.advance(5_000);
      expect(sent.status).toBe(200);
      expect(alice.messages.map((m) => m.text)).toEqual(['back on the radio']);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['keep this thread', 'received'],
        ['back on the radio', 'ack'],
      ]);
    });

    test('a contact another client removed from the radio leaves the app’s contacts after the next sync', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      radio.knows(alice, bob);
      const app = await connectApp(transport);

      radio.forgets(alice);
      await app.advance(2_000);
      const beforeSync = conversationHits(await search(app, 'Alice'));
      const refresh = await app.settle(app.post('/api/contacts/refresh'));

      // Firmware pushes nothing on a removal, so the app keeps listing her
      // until it reads the contact table again.
      expect(beforeSync).toEqual([['contact', 'Alice']]);
      expect(refresh.status).toBe(200);
      expect(
        stateHolder()
          .getContacts()
          .map((c) => c.name),
      ).toEqual(['Bob']);
      expect(conversationHits(await search(app, 'Bob'))).toEqual([['contact', 'Bob']]);
      // Whether Alice herself is still a search hit is deliberately not
      // asserted: the name-search test above keeps her history reachable by
      // name, though not as a conversation hit.
    });

    const deleteAlice = async ({ world, radio, transport }: Mesh) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'forget all of this' }).wait('3s'));
      const before = messageHits(await search(app, 'forget'));
      const res = await app.settle(app.del(`/api/contacts/${pathKey(alice)}`));
      // The pin's query, run here so the passing test below sees it answer.
      const after = await search(app, 'forget');
      return { app, alice, before, status: res.status, after };
    };

    test('deleting a contact removes it from the contact results', async ({ world, radio, transport }) => {
      const { app, alice, before, status, after } = await deleteAlice({ world, radio, transport });

      expect(before).toEqual([[keyOf(alice), 'forget all of this']]);
      expect(status).toBe(200);
      expect(after).toEqual(WELL_FORMED);
      expect((await search(app, 'Alice')).conversations).toEqual([]);
    });

    // The menu item is "Remove (clears history)": DELETE /api/contacts/:key
    // deletes (and tombstones) the contact's messages with it, so search finds
    // none of its history. The setup is checked by the passing test above.
    test('deleting a contact clears its DMs from search', async ({ world, radio, transport }) => {
      const { after } = await deleteAlice({ world, radio, transport });

      expect(after.total.messages).toBe(0);
    });
  });

  describe('channels', () => {
    test('a channel added in the app is searchable, and its posts are found under it', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);

      await app.addChannel('#ops');
      await world.play((s) => s.channelPost({ from: alice, channel: '#ops', text: 'ops standup moved' }).wait('3s'));

      expect((await search(app, 'ops')).conversations).toEqual([
        expect.objectContaining({ kind: 'channel', key: channelKey('#ops'), messageMatches: 1 }),
      ]);
      expect(messageHits(await search(app, 'standup'))).toEqual([[channelKey('#ops'), 'ops standup moved']]);
      expect(messageHits(await search(app, 'standup', { key: 'ch:Public' }))).toEqual([]);
    });

    test('a channel removed from the radio keeps its name and history searchable', async ({ world, radio, transport }) => {
      // "Remove from device" frees the slot; the channel stays in the app with
      // its history ("history is preserved either way").
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await app.addChannel('#ops');
      await world.play((s) => s.channelPost({ from: alice, channel: '#ops', text: 'ops standup moved' }).wait('3s'));

      const removed = await app.settle(
        app.post(`/api/channels/${encodeURIComponent(channelKey('#ops'))}/remove-from-device`),
      );
      const afterRemove = {
        convos: conversationHits(await search(app, 'ops')),
        msgs: messageHits(await search(app, 'standup')),
      };
      await reconnect(app, transport);

      expect(removed.status).toBe(200);
      expect(radio.state.channels.map((c) => c.name)).not.toContain('#ops');
      const expected = { convos: [['channel', '#ops']], msgs: [[channelKey('#ops'), 'ops standup moved']] };
      expect(afterRemove).toEqual(expected);
      // A reconnect re-reads the radio's channel slots; the app-only channel survives it.
      expect({
        convos: conversationHits(await search(app, 'ops')),
        msgs: messageHits(await search(app, 'standup')),
      }).toEqual(expected);
    });

    test('a failed re-add rolls back without clearing a removed-from-device channel’s history', async ({
      world,
      radio,
      transport,
    }) => {
      // The user kept the history ("Remove from device") and adding the
      // channel back fails at the radio — on a 2 s link the slot write times
      // out (meshcore-ts#160). The add-channel popover then undoes its PUT with
      // DELETE ?keepHistory=1, which must not take the history. (The popover's
      // duplicate-name check stops this re-add while the channel is still
      // listed; this drives the routes the way its submit does.)
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await app.addChannel('#ops');
      await world.play((s) => s.channelPost({ from: alice, channel: '#ops', text: 'ops standup moved' }).wait('3s'));
      const key = channelKey('#ops');
      const path = `/api/channels/${encodeURIComponent(key)}`;
      await app.settle(app.post(`${path}/remove-from-device`));

      transport.faults.delay = '2s';
      const put = await app.put(path, { key, name: '#ops', kind: 'hashtag' });
      const pushed = await app.settle(app.post(`${path}/push-to-device`), 10_000);
      const rolledBack = await app.del(`${path}?keepHistory=1`);
      await app.advance(2_000);

      expect([put.status, pushed.status, rolledBack.status]).toEqual([200, 503, 200]);
      expect(app.channelMessages('#ops').map((m) => m.body)).toEqual(['ops standup moved']);
      expect(messageHits(await search(app, 'standup'))).toEqual([[key, 'ops standup moved']]);
    });

    const deleteOps = async ({ world, radio, transport }: Mesh) => {
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await app.addChannel('#ops');
      await world.play((s) => s.channelPost({ from: alice, channel: '#ops', text: 'ops standup moved' }).wait('3s'));
      const before = messageHits(await search(app, 'standup'));
      const key = encodeURIComponent(channelKey('#ops'));
      const removed = await app.settle(app.post(`/api/channels/${key}/remove-from-device`));
      const deleted = await app.del(`/api/channels/${key}`);
      await app.advance(2_000);
      // The pin's query, run here so the passing test below sees it answer.
      const after = await search(app, 'standup');
      return { app, before, statuses: [removed.status, deleted.status], after };
    };

    test('deleting a channel from the app removes it from the channel results', async ({ world, radio, transport }) => {
      const { app, before, statuses, after } = await deleteOps({ world, radio, transport });

      expect(before).toEqual([[channelKey('#ops'), 'ops standup moved']]);
      expect(statuses).toEqual([200, 200]);
      expect(after).toEqual(WELL_FORMED);
      expect((await search(app, 'ops')).conversations).toEqual([]);
    });

    // The menu item is "Delete from app (clears history)": DELETE
    // /api/channels/:key deletes (and tombstones) the channel's posts with it,
    // so search finds none of them and re-adding a channel of the same name
    // starts empty. The setup is checked by the passing test above.
    test('deleting a channel from the app clears its posts from search', async ({ world, radio, transport }) => {
      const { after } = await deleteOps({ world, radio, transport });

      expect(after.total.messages).toBe(0);
    });
  });
});
