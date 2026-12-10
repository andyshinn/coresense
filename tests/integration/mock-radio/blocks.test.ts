import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe, vi } from 'vitest';
import { blockingStore } from '../../../src/main/blocking/store';
import { bus } from '../../../src/main/events/bus';
import type { NotificationSpec } from '../../../src/main/notifications/present';
import { setProtocolSession } from '../../../src/main/protocol';
import { stateHolder } from '../../../src/main/state/holder';
import { closeDb } from '../../../src/main/storage/db';
import { flushSettings } from '../../../src/main/storage/settings';
import type { NewBlockRule } from '../../../src/shared/api/contract';
import type { BlockRule, DiscoveredContact, Message } from '../../../src/shared/types';
import type { SearchResults } from '../../../src/shared/types/search';
import { captureBus } from '../../support/bus';
import { contactManagerBlockRules } from '../../support/contactManagerBlock';
import { connectApp, DEFAULT_LINK, keyOf, type Mesh, type MockApp, mockRadioTest, PROFILES } from '../../support/mock-radio';

// Blocked senders end to end: a live session against a mock radio, real
// inbound DMs / channel posts / adverts, and the /api/blocks routes.
//
// What blocking is (docs/superpowers/specs/2026-05-25-block-users-design.md):
// a client-side rule list, keyed by full public key, public-key prefix, exact
// name or name regex. Nothing is dropped or deleted and nothing goes to the
// radio — a matching message is still stored, and main stamps `meta.blocked`
// onto it every time it is read, so the renderer hides it. Notifications and
// the dock badge skip it. Remove or disable the rule and the messages are back.
//
// Channel posts carry only `name:<n>` and an origin hop whose `pk` the library
// never fills in, so only name / nameRegex rules can hide them — which is why
// the Contact Manager's "Block selected" writes an exact-name rule alongside
// the key rule.

// The notification presenter and the dock badge are Electron's; record what
// the real router (src/main/notifications) would have shown instead.
const shown = vi.hoisted(() => ({ notifications: [] as NotificationSpec[], badge: [] as number[] }));
vi.mock('electron', () => ({
  app: { setBadgeCount: (n: number) => shown.badge.push(n) },
  shell: {},
  Notification: { isSupported: () => true },
}));
vi.mock('../../../src/main/notifications/present', () => ({
  electronPresenter: () => ({
    isSupported: () => true,
    show: (spec: NotificationSpec) => shown.notifications.push(spec),
    remove: () => {},
    clearGroup: () => {},
  }),
}));

beforeEach(() => {
  shown.notifications.length = 0;
  shown.badge.length = 0;
  // The blocking store is a process-wide singleton that loaded its rules once;
  // re-read them from this test's (empty) userData dir, then drop any flush
  // timer the previous test's fake clock left armed.
  blockingStore().load();
  blockingStore().flushNow();
});

/** Every conversation push that reaches the renderer as a WS `messages`
 *  message, in order: arrivals (`messages`) and the re-sends a block-rule
 *  change makes (`messagesRefreshed`). */
function toRenderer(): Array<[string, Message[]]> {
  const pushed: Array<[string, Message[]]> = [];
  bus.on('messages', (key, rows) => pushed.push([key, rows]));
  bus.on('messagesRefreshed', (key, rows) => pushed.push([key, rows]));
  return pushed;
}

type RuleInput = Pick<NewBlockRule, 'type' | 'pattern'> & Partial<NewBlockRule>;

/** POST /api/blocks, as the Block sender dialog does. Rules default to
 *  enabled and to hiding everything from that sender, past and future. */
async function block(app: MockApp, ...rules: RuleInput[]): Promise<BlockRule[]> {
  const res = await app.post('/api/blocks', { rules: rules.map((r) => ({ tsFrom: 0, enabled: true, ...r })) });
  expect(res.status).toBe(200);
  return res.body.rules as BlockRule[];
}

const ruleById = (id: string) =>
  stateHolder()
    .getBlockRules()
    .find((r) => r.id === id);

/** [body, blocked] per row — `blocked` is what the renderer hides on. */
const shownAs = (rows: Message[]) => rows.map((m) => [m.body, m.meta?.blocked === true] as const);

const pk = (node: { publicKey: Uint8Array }) => toHex(node.publicKey);

/** Start the real notification router over the bus, as the app does at launch.
 *  It reads the platform once, at start: pretend to be macOS so the dock badge
 *  is driven on every CI runner too. */
async function startNotifications(): Promise<void> {
  const { startNotifications: start } = await import('../../../src/main/notifications');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    start();
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
}

/** Quit and relaunch over the same userData: drain the match counters the way
 *  before-quit does, stop the session, close sqlite, re-read the rule file,
 *  then reconnect to the same radio as a fresh launch would. */
async function restartApp(app: MockApp, transport: Mesh['transport']): Promise<MockApp> {
  blockingStore().flushNow();
  app.adapter.stop();
  setProtocolSession(null);
  // A quitting app drops the radio link; stop() alone leaves it up.
  await transport.close();
  await flushSettings();
  closeDb();
  blockingStore().load();
  transport.reconnect();
  return connectApp(transport);
}

describe.each(PROFILES)('blocked senders over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('direct messages', () => {
    const byType: Array<[NewBlockRule['type'], (node: { publicKey: Uint8Array }) => string]> = [
      ['pubkey', (n) => pk(n)],
      ['pubkeyPrefix', (n) => pk(n).slice(0, 4)],
      ['name', () => 'Mallory'],
      ['nameRegex', () => '^mall'],
    ];
    test.for(byType)(
      'a DM from a contact blocked by %s is stored but hidden, and the radio still acknowledges it',
      async ([type, patternOf], { world, radio, transport }) => {
        const mallory = world.companion({ name: 'Mallory' });
        const alice = world.companion({ name: 'Alice' });
        world.link(radio, mallory, DEFAULT_LINK);
        world.link(radio, alice, DEFAULT_LINK);
        radio.knows(mallory, alice);
        const app = await connectApp(transport);
        const [rule] = await block(app, { type, pattern: patternOf(mallory) });
        const pushed = captureBus('messages');

        await world.play((s) =>
          s.dm({ from: mallory, text: 'buy now' }).wait('3s').dm({ from: alice, text: 'hi' }).wait('3s'),
        );

        expect(shownAs(app.dms(mallory))).toEqual([['buy now', true]]);
        expect(app.dms(mallory)[0].meta?.blockedByRuleId).toBe(rule.id);
        expect(shownAs(app.dms(alice))).toEqual([['hi', false]]);
        // What the renderer is sent carries the flag too.
        const toRenderer = pushed.calls.filter(([key]) => key === keyOf(mallory)).at(-1)?.[1] ?? [];
        expect(shownAs(toRenderer)).toEqual([['buy now', true]]);
        // Blocking is invisible to the sender: firmware ACKs as usual.
        expect(mallory.awaitingAcks).toEqual([]);
        expect(ruleById(rule.id)?.matchCount).toBe(1);
      },
    );

    test('unblocking a contact shows its hidden DMs again, and new ones arrive unhidden', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await world.play((s) => s.dm({ from: mallory, text: 'while blocked' }).wait('3s'));
      const whileBlocked = shownAs(app.dms(mallory));

      const res = await app.del(`/api/blocks/${rule.id}`);
      await world.play((s) => s.dm({ from: mallory, text: 'after unblock' }).wait('3s'));

      expect(res.status).toBe(200);
      expect(whileBlocked).toEqual([['while blocked', true]]);
      expect(shownAs(app.dms(mallory))).toEqual([
        ['while blocked', false],
        ['after unblock', false],
      ]);
    });

    test('disabling a rule unhides its sender; re-enabling hides them again', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'name', pattern: 'Mallory' });
      await world.play((s) => s.dm({ from: mallory, text: 'one' }).wait('3s'));

      await app.put(`/api/blocks/${rule.id}`, { enabled: false });
      const disabled = shownAs(app.dms(mallory));
      await app.put(`/api/blocks/${rule.id}`, { enabled: true });

      expect(disabled).toEqual([['one', false]]);
      expect(shownAs(app.dms(mallory))).toEqual([['one', true]]);
    });

    test('a block hides earlier DMs only as far back as its retro-hide window', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: mallory, text: 'two hours ago' }).wait('3s'));
      await app.advance(60 * 60_000);
      await world.play((s) => s.dm({ from: mallory, text: 'an hour ago' }).wait('3s'));
      await app.advance(60 * 60_000);

      // "Also hide past messages from the last 90 minutes".
      const [rule] = await block(app, { type: 'pubkey', pattern: pk(mallory), tsFrom: Date.now() - 90 * 60_000 });

      expect(shownAs(app.dms(mallory))).toEqual([
        ['two hours ago', false],
        ['an hour ago', true],
      ]);
      // The backfill credits the rule with what it hid retroactively.
      expect(ruleById(rule.id)?.matchCount).toBe(1);
    });

    type RuleChange = 'adding' | 'disabling' | 'removing';
    /** Mallory's DM is already on screen (the renderer was sent it), then a
     *  block rule for Mallory is added, disabled or removed. Returns the last
     *  copy of that conversation the renderer was sent after the change, and
     *  whether the DM should now be hidden. */
    async function ruleChangeAfterDm(change: RuleChange, { world, radio, transport }: Mesh) {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const rule: RuleInput = { type: 'pubkey', pattern: pk(mallory) };
      const [existing] = change === 'adding' ? [] : await block(app, rule);
      await world.play((s) => s.dm({ from: mallory, text: 'already on screen' }).wait('3s'));

      const pushed = toRenderer();
      if (change === 'adding') await block(app, rule);
      else if (change === 'disabling') await app.put(`/api/blocks/${existing.id}`, { enabled: false });
      else await app.del(`/api/blocks/${existing.id}`);
      await app.advance(3_000);

      const sent = pushed.filter(([key]) => key === keyOf(mallory)).at(-1)?.[1];
      return { app, mallory, toRenderer: sent, hidden: change === 'adding' };
    }

    // Checks the pin's setup below: main itself has the new answer.
    test.for(['adding', 'disabling', 'removing'] as const)(
      '%s a rule changes whether an already-received DM reads as hidden',
      async (change, { world, radio, transport }) => {
        const { app, mallory, hidden } = await ruleChangeAfterDm(change, { world, radio, transport });

        expect(shownAs(app.dms(mallory))).toEqual([['already on screen', hidden]]);
      },
    );

    // A rule change re-pushes the conversations it affects: `meta.blocked` is
    // stamped per read, and the renderer's applyBlockRules only trims its
    // cached history, so without the re-push a message the user just blocked
    // stays on screen (and counted unread), and an unblocked sender's messages
    // stay hidden, until something new arrives in that conversation.
    test.for(['adding', 'disabling', 'removing'] as const)(
      '%s a rule re-sends the open conversation with the new blocked flags',
      async (change, { world, radio, transport }) => {
        const { toRenderer, hidden } = await ruleChangeAfterDm(change, { world, radio, transport });

        expect(shownAs(toRenderer ?? [])).toEqual([['already on screen', hidden]]);
      },
    );

    test('our own DMs to a blocked contact are never hidden', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      await block(app, { type: 'pubkey', pattern: pk(mallory) }, { type: 'name', pattern: 'Mallory' });

      const sent = await app.send(keyOf(mallory), 'stop messaging me');
      await app.advance(10_000);

      expect(sent.status).toBe(200);
      expect(mallory.messages.map((m) => m.text)).toEqual(['stop messaging me']);
      expect(app.dms(mallory).map((m) => [m.body, m.state, m.meta?.blocked === true])).toEqual([
        ['stop messaging me', 'ack', false],
      ]);
    });

    test('a blocked sender’s DM is flagged in search results', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, mallory, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(mallory, alice);
      const app = await connectApp(transport);
      await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await world.play((s) =>
        s.dm({ from: mallory, text: 'cheap pizza' }).wait('3s').dm({ from: alice, text: 'pizza tonight?' }).wait('3s'),
      );

      const res = await app.post('/api/search', { query: 'pizza', sort: 'recency' });

      const hits = (res.body as unknown as SearchResults).messages;
      expect(hits.map((h) => [h.body, h.blocked === true]).sort()).toEqual([
        ['cheap pizza', true],
        ['pizza tonight?', false],
      ]);
    });
  });

  describe('channel posts', () => {
    test('a post from a poster blocked by name is stored but hidden; other posters are not', async ({
      world,
      radio,
      transport,
    }) => {
      const spammer = world.companion({ name: 'Spammer' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, spammer, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'name', pattern: 'Spammer' });

      await world.play((s) =>
        s
          .channelPost({ from: spammer, channel: 'Public', text: 'buy now' })
          .wait('3s')
          .channelPost({ from: alice, channel: 'Public', text: 'morning all' })
          .wait('3s'),
      );

      expect(shownAs(app.channelMessages('Public'))).toEqual([
        ['buy now', true],
        ['morning all', false],
      ]);
      expect(ruleById(rule.id)?.matchCount).toBe(1);
    });

    test('a name-regex block hides every poster it matches, case-insensitively', async ({ world, radio, transport }) => {
      const bots = ['SpamBot 1', 'spambot-2'].map((name) => world.companion({ name }));
      const alice = world.companion({ name: 'Alice' });
      for (const n of [...bots, alice]) world.link(radio, n, DEFAULT_LINK);
      const app = await connectApp(transport);
      await block(app, { type: 'nameRegex', pattern: '^spambot' });

      await world.play((s) =>
        s
          .channelPost({ from: bots[0], channel: 'Public', text: 'ad 1' })
          .wait('3s')
          .channelPost({ from: alice, channel: 'Public', text: 'real talk' })
          .wait('3s')
          .channelPost({ from: bots[1], channel: 'Public', text: 'ad 2' })
          .wait('3s'),
      );

      expect(shownAs(app.channelMessages('Public'))).toEqual([
        ['ad 1', true],
        ['real talk', false],
        ['ad 2', true],
      ]);
    });

    /** A contact blocked with the rules the Contact Manager's "Block selected"
     *  posts (contactManagerBlockRules, checked against the real button by
     *  tests/component/contact-manager-block-selected.test.tsx), that then DMs
     *  us and posts in Public. */
    async function blockedFromContactManager({ world, radio, transport }: Mesh) {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      await block(app, ...contactManagerBlockRules({ publicKeyHex: pk(mallory), name: 'Mallory' }));
      await world.play((s) =>
        s
          .dm({ from: mallory, text: 'in a DM' })
          .wait('3s')
          .channelPost({ from: mallory, channel: 'Public', text: 'in a channel' })
          .wait('3s'),
      );
      return { app, mallory };
    }

    // Checks the pin's setup below: the DM is hidden and the post is stored.
    test('a contact blocked from the Contact Manager has its DMs hidden', async ({ world, radio, transport }) => {
      const { app, mallory } = await blockedFromContactManager({ world, radio, transport });

      expect(shownAs(app.dms(mallory))).toEqual([['in a DM', true]]);
      expect(app.channelMessages('Public').map((m) => [m.body, m.fromPublicKeyHex])).toEqual([
        ['in a channel', 'name:Mallory'],
      ]);
    });

    // The user decided: blocking a contact from the Contact Manager hides its
    // channel posts too. A post names its sender only as `name:<n>`, with an
    // origin hop whose `pk` meshcore-ts never fills in, so the key rule cannot
    // match it — the exact-name rule "Block selected" writes alongside does.
    test('a contact blocked from the Contact Manager has its channel posts hidden too', async ({
      world,
      radio,
      transport,
    }) => {
      const { app } = await blockedFromContactManager({ world, radio, transport });

      expect(shownAs(app.channelMessages('Public'))).toEqual([['in a channel', true]]);
    });

    test('unblocking a contact blocked from the Contact Manager shows its DMs and posts again', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, mallory } = await blockedFromContactManager({ world, radio, transport });
      const [{ groupId }] = contactManagerBlockRules({ publicKeyHex: pk(mallory), name: 'Mallory' });

      const res = await app.del(`/api/blocks/groups/${encodeURIComponent(groupId ?? '')}`);

      expect(res.status).toBe(200);
      expect(stateHolder().getBlockRules()).toEqual([]);
      expect(shownAs(app.dms(mallory))).toEqual([['in a DM', false]]);
      expect(shownAs(app.channelMessages('Public'))).toEqual([['in a channel', false]]);
    });

    test('unblocking a poster shows their hidden posts again', async ({ world, radio, transport }) => {
      const spammer = world.companion({ name: 'Spammer' });
      world.link(radio, spammer, DEFAULT_LINK);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'name', pattern: 'Spammer' });
      await world.play((s) => s.channelPost({ from: spammer, channel: 'Public', text: 'buy now' }).wait('3s'));
      const whileBlocked = shownAs(app.channelMessages('Public'));

      await app.del(`/api/blocks/${rule.id}`);

      expect(whileBlocked).toEqual([['buy now', true]]);
      expect(shownAs(app.channelMessages('Public'))).toEqual([['buy now', false]]);
    });
  });

  describe('adverts', () => {
    // Blocking hides messages; it does not stop the radio storing the node.
    // The node is still a contact / discovered entry with its location (so the
    // map can still place it) — the discovered pool just flags it blocked, which
    // is what moves it to the Contact Manager's Blocked tab.
    test('a blocked node heard in auto-add mode still becomes a contact, flagged blocked in the discovered pool', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory', location: { lat: 3, lon: 4 } });
      world.link(radio, mallory, DEFAULT_LINK);
      const app = await connectApp(transport);
      await block(app, { type: 'pubkey', pattern: pk(mallory) });

      radio.hears(mallory, { as: 'auto-add' });
      await app.advance(3_000);

      expect(radio.state.findContact(mallory.publicKey)).toBeDefined();
      expect(
        stateHolder()
          .getContacts()
          .map((c) => c.name),
      ).toEqual(['Mallory']);
      const pool = (await app.get('/api/discovered-contacts')).body as DiscoveredContact[];
      expect(pool).toEqual([
        expect.objectContaining({ key: keyOf(mallory), onRadio: true, blocked: true, gpsLat: 3, gpsLon: 4 }),
      ]);
    });

    test('a blocked node heard in manual-add mode is only discovered, flagged blocked', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory', location: { lat: 3, lon: 4 } });
      world.link(radio, mallory, DEFAULT_LINK);
      const app = await connectApp(transport);
      await block(app, { type: 'name', pattern: 'Mallory' });

      radio.hears(mallory, { as: 'new-advert' });
      await app.advance(3_000);

      expect(radio.state.numContacts).toBe(0);
      expect(stateHolder().getContacts()).toEqual([]);
      const pool = (await app.get('/api/discovered-contacts')).body as DiscoveredContact[];
      expect(pool).toEqual([
        expect.objectContaining({ key: keyOf(mallory), onRadio: false, blocked: true, gpsLat: 3, gpsLon: 4 }),
      ]);
    });

    /** A heard contact, blocked by key after the app has connected, with the
     *  `discovered` broadcasts from the block on recorded. */
    async function blockAfterConnect({ world, radio, transport }: Mesh) {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const discovered = captureBus('discovered');
      await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await app.advance(3_000);
      return { app, mallory, discovered };
    }

    // Checks the pin's setup below: the pool the API serves is right.
    test('blocking a heard node flags it blocked in the discovered pool the API serves', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, mallory } = await blockAfterConnect({ world, radio, transport });

      const pool = (await app.get('/api/discovered-contacts')).body as DiscoveredContact[];
      expect(pool).toEqual([expect.objectContaining({ key: keyOf(mallory), onRadio: true, blocked: true })]);
    });

    // The discovered pool's `blocked` flag is computed when the pool is listed,
    // so a rule change must re-broadcast it — or a contact blocked from its card
    // or the Contact Manager stays out of the Blocked tab, and keeps its Block /
    // Message / Add buttons, until some unrelated advert re-broadcasts the pool.
    test('blocking a heard node re-broadcasts the discovered pool with it flagged blocked', async ({
      world,
      radio,
      transport,
    }) => {
      const { mallory, discovered } = await blockAfterConnect({ world, radio, transport });

      expect(discovered.last()).toEqual([expect.objectContaining({ key: keyOf(mallory), blocked: true })]);
    });
  });

  describe('on the radio', () => {
    test('blocking a contact sends nothing to the radio and leaves it in the radio’s contact table', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const connected = radio.frameLog.mark('connected');

      await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await app.advance(30_000);

      expect(radio.frameLog.since(connected).filter((e) => e.kind === 'command')).toEqual([]);
      expect(radio.state.findContact(mallory.publicKey)).toBeDefined();
      expect(
        stateHolder()
          .getContacts()
          .map((c) => c.name),
      ).toEqual(['Mallory']);
    });
  });

  describe('persistence', () => {
    test('a block still applies after the radio link drops and comes back', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      await block(app, { type: 'pubkey', pattern: pk(mallory) });

      transport.faults.disconnect();
      await app.advance(5_000);
      transport.reconnect();
      await app.advance(10_000);
      await world.play((s) => s.dm({ from: mallory, text: 'after reconnect' }).wait('3s'));

      expect(shownAs(app.dms(mallory))).toEqual([['after reconnect', true]]);
    });

    test('a block, the messages it hides and its match count survive an app restart', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory' });
      const spammer = world.companion({ name: 'Spammer' });
      world.link(radio, mallory, DEFAULT_LINK);
      world.link(radio, spammer, DEFAULT_LINK);
      radio.knows(mallory);
      const first = await connectApp(transport);
      const [byKey, byName] = await block(
        first,
        { type: 'pubkey', pattern: pk(mallory) },
        { type: 'name', pattern: 'Spammer' },
      );
      await world.play((s) =>
        s
          .dm({ from: mallory, text: 'before restart' })
          .wait('3s')
          .channelPost({ from: spammer, channel: 'Public', text: 'ad before restart' })
          .wait('3s'),
      );

      const app = await restartApp(first, transport);
      await world.play((s) =>
        s
          .dm({ from: mallory, text: 'after restart' })
          .wait('3s')
          .channelPost({ from: spammer, channel: 'Public', text: 'ad after restart' })
          .wait('3s'),
      );

      expect(
        stateHolder()
          .getBlockRules()
          .map((r) => [r.id, r.type, r.matchCount]),
      ).toEqual([
        [byKey.id, 'pubkey', 2],
        [byName.id, 'name', 2],
      ]);
      expect(shownAs(app.dms(mallory))).toEqual([
        ['before restart', true],
        ['after restart', true],
      ]);
      expect(shownAs(app.channelMessages('Public'))).toEqual([
        ['ad before restart', true],
        ['ad after restart', true],
      ]);
    });

    test('an unblock survives an app restart', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const first = await connectApp(transport);
      const [rule] = await block(first, { type: 'pubkey', pattern: pk(mallory) });
      await world.play((s) => s.dm({ from: mallory, text: 'hidden for a while' }).wait('3s'));
      await first.del(`/api/blocks/${rule.id}`);

      const app = await restartApp(first, transport);

      expect(stateHolder().getBlockRules()).toEqual([]);
      expect(shownAs(app.dms(mallory))).toEqual([['hidden for a while', false]]);
    });
  });

  describe('notifications', () => {
    test('a DM from a blocked contact raises no notification and is left off the dock badge', async ({
      world,
      radio,
      transport,
    }) => {
      const mallory = world.companion({ name: 'Mallory' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, mallory, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(mallory, alice);
      const app = await connectApp(transport);
      await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await startNotifications();

      await world.play((s) =>
        s
          .dm({ from: mallory, text: 'buy now' })
          .wait('3s')
          .dm({ from: alice, text: 'lunch?' })
          .wait('3s')
          .dm({ from: mallory, text: 'last chance' })
          .wait('3s'),
      );

      expect(shown.notifications.map((n) => [n.title, n.body])).toEqual([['Alice', 'lunch?']]);
      expect(shown.badge.at(-1)).toBe(1);
    });

    test('a channel mention from a blocked poster raises no notification', async ({ world, radio, transport }) => {
      const spammer = world.companion({ name: 'Spammer' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, spammer, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await block(app, { type: 'name', pattern: 'Spammer' });
      await startNotifications();

      await world.play((s) =>
        s
          .channelPost({ from: spammer, channel: 'Public', text: '@Base buy now' })
          .wait('3s')
          .channelPost({ from: alice, channel: 'Public', text: '@Base hello' })
          .wait('3s'),
      );

      expect(shown.notifications.map((n) => n.body)).toEqual([expect.stringContaining('@Base hello')]);
    });

    test('after unblocking, the next DM from that contact notifies again', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await startNotifications();
      await world.play((s) => s.dm({ from: mallory, text: 'while blocked' }).wait('3s'));

      await app.del(`/api/blocks/${rule.id}`);
      await world.play((s) => s.dm({ from: mallory, text: 'after unblock' }).wait('3s'));

      expect(shown.notifications.map((n) => [n.title, n.body])).toEqual([['Mallory', 'after unblock']]);
      // Unblocking brings the hidden DM back as unread, too.
      expect(shown.badge.at(-1)).toBe(2);
    });

    test('unblocking re-sends a hidden DM without notifying it as a new arrival', async ({ world, radio, transport }) => {
      const mallory = world.companion({ name: 'Mallory' });
      world.link(radio, mallory, DEFAULT_LINK);
      radio.knows(mallory);
      const app = await connectApp(transport);
      const [rule] = await block(app, { type: 'pubkey', pattern: pk(mallory) });
      await world.play((s) => s.dm({ from: mallory, text: 'from before the restart' }).wait('3s'));
      // The router starts after the DM arrived, as after an app restart: it
      // has never seen that message.
      await startNotifications();
      const pushed = toRenderer();

      await app.del(`/api/blocks/${rule.id}`);
      await app.advance(10_000);

      expect(shownAs(pushed.find(([key]) => key === keyOf(mallory))?.[1] ?? [])).toEqual([
        ['from before the restart', false],
      ]);
      expect(shown.notifications).toEqual([]);
      // It is unread again, though: the badge counts it.
      expect(shown.badge.at(-1)).toBe(1);
    });

    /** A name-regex block for spam bots, then first adverts from a bot and
     *  from Alice, with the notification router running. */
    async function firstHeardAfterBlock({ world, radio, transport }: Mesh) {
      const spammer = world.companion({ name: 'SpamBot 9' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, spammer, DEFAULT_LINK);
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await block(app, { type: 'nameRegex', pattern: '^spambot' });
      await startNotifications();
      radio.hears(spammer, { as: 'new-advert' });
      radio.hears(alice, { as: 'new-advert' });
      await app.advance(3_000);
      return { app, spammer, alice };
    }

    // Checks the pin's setup below: both nodes were discovered, the bot is
    // flagged blocked, and discovery notifications fire.
    test('an unblocked node heard for the first time raises “new contact discovered”', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, spammer, alice } = await firstHeardAfterBlock({ world, radio, transport });

      const pool = (await app.get('/api/discovered-contacts')).body as DiscoveredContact[];
      expect(pool.map((d) => [d.key, d.blocked]).sort()).toEqual(
        [
          [keyOf(spammer), true],
          [keyOf(alice), false],
        ].sort(),
      );
      expect(shown.notifications.map((n) => [n.title, n.body])).toContainEqual(['New contact discovered', 'Alice']);
    });

    // The user decided: a blocked node must NOT raise "New contact discovered"
    // — a node blocked before it was ever heard (a name or regex rule for a
    // known spammer) is still pooled, flagged blocked, but stays quiet.
    test('a node blocked before it is first heard raises no “new contact discovered” notification', async ({
      world,
      radio,
      transport,
    }) => {
      await firstHeardAfterBlock({ world, radio, transport });

      expect(shown.notifications.filter((n) => n.body === 'SpamBot 9')).toEqual([]);
    });
  });
});
