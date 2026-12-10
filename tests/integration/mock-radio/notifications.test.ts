import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import type { BrowserWindow } from 'electron';
import { describe, vi } from 'vitest';
import { startNotifications } from '../../../src/main/notifications';
import { stateHolder } from '../../../src/main/state/holder';
import { setMainWindow } from '../../../src/main/window/registry';
import { channelKey } from '../../../src/shared/conversationKey';
import { type AppSettings, DEFAULT_APP_SETTINGS, DEFAULT_UI_STATE, type UiState } from '../../../src/shared/types';
import { captureBus } from '../../support/bus';
import { connectApp, DEFAULT_LINK, keyOf, type Mesh, type MockApp, mockRadioTest, PROFILES } from '../../support/mock-radio';
import { deferTeardown } from '../../support/teardown';

// Native notifications driven by real mesh traffic: DMs and channel posts from
// the mock world reach coresense's real SessionAdapter → holder → bus, and the
// real notification router (startNotifications, as the app boots it) decides
// what to show. Only Electron itself is faked — `Notification` records what
// would have been posted and lets a test click / reply / act on it, and
// `app.setBadgeCount` records the dock badge.
//
// Platform: the router reads process.platform once at start; these run it as
// macOS, the platform with every capability (subtitle, groups, inline reply,
// action buttons, dock badge), whatever the host is.

const electronFake = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeNotification {
    static posted: FakeNotification[] = [];
    static removedGroups: string[] = [];
    static isSupported() {
      return true;
    }
    static removeGroup(groupId: string) {
      FakeNotification.removedGroups.push(groupId);
      for (const n of FakeNotification.posted) if (n.opts.groupId === groupId) n.removed = true;
    }
    readonly handlers = new Map<string, Handler[]>();
    /** Taken off screen by the app (close() or removeGroup). */
    removed = false;
    constructor(readonly opts: Electron.NotificationConstructorOptions) {}
    on(event: string, cb: Handler) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
      return this;
    }
    show() {
      FakeNotification.posted.push(this);
    }
    close() {
      this.removed = true;
      this.fire('close');
    }
    fire(event: string, ...args: unknown[]) {
      for (const h of this.handlers.get(event) ?? []) h(...args);
    }
    /** What the user does to a posted notification, as Electron 44 reports it. */
    click() {
      this.fire('click');
    }
    /** Only possible when the notification offers an inline reply field. */
    reply(text: string) {
      if (!this.opts.hasReply) throw new Error(`notification ${this.opts.id} offers no reply field`);
      this.fire('reply', { reply: text });
    }
    /** Press the button with this label; it has to be one the notification offers. */
    action(label: string) {
      const index = (this.opts.actions ?? []).findIndex((a) => a.text === label);
      if (index < 0) throw new Error(`notification ${this.opts.id} offers no "${label}" button`);
      this.fire('action', { actionIndex: index });
    }
  }
  const badge: number[] = [];
  return { FakeNotification, badge };
});

vi.mock('electron', () => ({
  Notification: electronFake.FakeNotification,
  app: { setBadgeCount: (n: number) => electronFake.badge.push(n) },
}));

type Posted = InstanceType<typeof electronFake.FakeNotification>;

/** Boot the app's notification router (as main/index.ts does) against a fake
 *  main window. Call before connectApp so a drain on connect is seen too. */
function startOsNotifications() {
  // The state holder is a per-file singleton, and connectApp resets only its
  // mesh state: a previous test's notification settings, read markers and
  // open conversation would otherwise still apply.
  stateHolder().setAppSettings(DEFAULT_APP_SETTINGS);
  stateHolder().setUiState(DEFAULT_UI_STATE);
  electronFake.FakeNotification.posted.length = 0;
  electronFake.FakeNotification.removedGroups.length = 0;
  electronFake.badge.length = 0;
  const window = { focused: false, focus: vi.fn() };
  const fake = {
    isFocused: () => window.focused,
    isMinimized: () => false,
    restore: () => {},
    focus: window.focus,
    on: () => fake,
  };
  setMainWindow(fake as unknown as BrowserWindow);
  deferTeardown(() => setMainWindow(null));

  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    startNotifications();
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
  return {
    window,
    /** Every notification posted so far, oldest first. */
    get posted(): Posted[] {
      return electronFake.FakeNotification.posted;
    },
    /** The posted notifications' visible text. */
    get shown() {
      return electronFake.FakeNotification.posted.map((n) => {
        const { title, subtitle, body } = n.opts;
        return subtitle ? { title, subtitle, body } : { title, body };
      });
    },
    get removedGroups() {
      return electronFake.FakeNotification.removedGroups;
    },
    /** The ids still on screen: the latest post per id (macOS replaces a
     *  notification re-posted under the same id), minus what the app removed. */
    get onScreen(): string[] {
      const latest = new Map(electronFake.FakeNotification.posted.map((n) => [n.opts.id, n]));
      return [...latest.values()].filter((n) => !n.removed).map((n) => String(n.opts.id));
    },
    /** The dock badge as last set (0 before anything set it). */
    get badge() {
      return electronFake.badge.at(-1) ?? 0;
    },
  };
}

/** Change notification settings through the API, as the Settings screen does. */
async function setNotifications(app: MockApp, patch: Partial<AppSettings['notifications']>) {
  const current = stateHolder().getAppSettings();
  const res = await app.put('/api/settings/app', { ...current, notifications: { ...current.notifications, ...patch } });
  expect(res.status).toBe(200);
}

/** PUT /api/ui-state, as the renderer does when the user opens a conversation
 *  (it becomes active and is marked read up to now). */
async function openConversation(app: MockApp, key: string) {
  const ui: UiState = stateHolder().getUiState();
  const res = await app.put('/api/ui-state', {
    ...ui,
    activeKey: key,
    lastReadByKey: { ...ui.lastReadByKey, [key]: Date.now() },
  });
  expect(res.status).toBe(200);
}

/** The contact as the app holds it now. */
function contactOf(node: { publicKey: Uint8Array }) {
  const key = keyOf(node);
  const c = stateHolder()
    .getContacts()
    .find((x) => x.key === key);
  if (!c) throw new Error(`no contact ${key}`);
  return c;
}

/** Three conversations' backlog drains on connect (three summaries); the link
 *  drops, three more conversations queue up for over five minutes, and the
 *  reconnect drains them, taking the backlog to six conversations. */
async function tipBacklogPastFive({ world, radio }: Pick<Mesh, 'world' | 'radio'>) {
  const first = ['Ann', 'Ben', 'Cat'].map((name) => world.companion({ name }));
  const later = ['Dan', 'Eve', 'Fay'].map((name) => world.companion({ name }));
  for (const n of [...first, ...later]) world.link(radio, n, DEFAULT_LINK);
  radio.knows(...first, ...later);
  await world.play((s) => {
    for (const n of first) s.dm({ from: n, text: `from ${n.name}` }).wait('5s');
    s.wait('6m');
  });
  const os = startOsNotifications();
  const link = radio.connectInProcess();
  const app = await connectApp(link);
  const firstDrainOnScreen = os.onScreen;

  link.faults.disconnect();
  await world.play((s) => {
    for (const n of later) s.dm({ from: n, text: `from ${n.name}` }).wait('5s');
    s.wait('6m');
  });
  link.reconnect();
  await app.advance(10_000);
  return { os, first, firstDrainOnScreen };
}

describe.each(PROFILES)('notifications from mesh traffic (%s)', (profile) => {
  const test = mockRadioTest(profile);

  describe('what notifies', () => {
    test('a DM raises one notification titled with the contact and carrying its text', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);

      await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('3s'));

      const [row] = app.dms(alice);
      expect(os.posted.map((n) => n.opts)).toEqual([
        {
          id: `msg:${row.id}`,
          groupId: keyOf(alice),
          title: 'Alice',
          body: 'psst',
          silent: false,
          hasReply: true,
          replyPlaceholder: 'Reply…',
          actions: [
            { type: 'button', text: 'Mark as read' },
            { type: 'button', text: 'Mute' },
          ],
        },
      ]);
      expect(os.badge).toBe(1);
    });

    test('a channel post is quiet by default and notifies with the poster once channel messages are on', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'just chatting' }).wait('3s'));
      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);

      await setNotifications(app, { channelMessage: true });
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'still chatting' }).wait('3s'));

      expect(os.shown).toEqual([{ title: 'Public', subtitle: 'Alice', body: 'still chatting' }]);
      expect(os.posted[0].opts.groupId).toBe(channelKey('Public'));
      // Both posts are unread now that channel messages count.
      expect(os.badge).toBe(2);
    });

    test.for([
      ['@Base are you there?', true],
      ['ping @[Base]', true],
      ['base, you on?', true],
      ['baseline looks fine', false],
    ] as const)(
      'a channel post saying %j is a mention of our node: %s',
      async ([text, mention], { world, radio, transport }) => {
        const alice = world.companion({ name: 'Alice' });
        world.link(radio, alice, DEFAULT_LINK);
        const os = startOsNotifications();
        await connectApp(transport);

        await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text }).wait('3s'));

        // Channel messages are off by default; only a mention gets through.
        expect(os.shown).toEqual(mention ? [{ title: 'Public • mention', subtitle: 'Alice', body: text }] : []);
        expect(os.badge).toBe(mention ? 1 : 0);
      },
    );

    test('a live burst of DMs notifies once per message in one group, newest last, and the badge counts them all', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'one' })
          .wait('2s')
          .dm({ from: alice, text: 'two' })
          .wait('2s')
          .dm({ from: alice, text: 'three' })
          .wait('3s'),
      );

      expect(os.shown).toEqual(['one', 'two', 'three'].map((body) => ({ title: 'Alice', body })));
      expect(new Set(os.posted.map((n) => n.opts.groupId))).toEqual(new Set([keyOf(alice)]));
      expect(os.posted.map((n) => n.opts.id)).toEqual(app.dms(alice).map((m) => `msg:${m.id}`));
      expect(os.badge).toBe(3);
    });

    test('a DM the sender retried because our ACK was lost notifies once', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      await connectApp(transport);
      const sentAt = Math.floor(Date.now() / 1000);

      await world.play((s) =>
        s
          .dm({ from: alice, text: 'did you get this?', sentAt, attempt: 0 })
          .wait('4s')
          .dm({ from: alice, text: 'did you get this?', sentAt, attempt: 1 })
          .wait('4s'),
      );

      expect(os.shown).toEqual([{ title: 'Alice', body: 'did you get this?' }]);
      expect(os.badge).toBe(1);
    });

    test('a mention heard over two routes notifies once', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      for (const name of ['North', 'South']) {
        const r = world.repeater({ name });
        world.link(alice, r, DEFAULT_LINK);
        world.link(r, radio, DEFAULT_LINK);
      }
      const os = startOsNotifications();
      const app = await connectApp(transport);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base diamond' }).wait('10s'));

      expect(app.channelMessages('Public')[0].meta?.paths).toHaveLength(2);
      expect(os.shown).toEqual([{ title: 'Public • mention', subtitle: 'Alice', body: '@Base diamond' }]);
    });
  });

  describe('our own traffic', () => {
    test('our channel send and its heard echoes never notify', async ({ world, radio, transport }) => {
      for (const name of ['R1', 'R2']) world.link(radio, world.repeater({ name }), DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await setNotifications(app, { channelMessage: true });

      // Name ourselves, so the echo would read as a mention if it came back in.
      await app.send(channelKey('Public'), 'Base here, anyone?');
      await app.advance(8_000);

      expect(app.channelMessages('Public').map((m) => [m.state, m.meta?.timesHeard])).toEqual([['heard', 2]]);
      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });

    test('our DM and its acknowledgement never notify', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);

      await app.send(keyOf(alice), 'hi alice');
      await app.advance(10_000);

      expect(app.dms(alice).map((m) => m.state)).toEqual(['ack']);
      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });
  });

  describe('messages queued on the radio while disconnected', () => {
    test('a backlog older than five minutes arrives as one summary per conversation', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'dm 1' })
          .wait('20s')
          .channelPost({ from: bob, channel: 'Public', text: 'hey @Base' })
          .wait('20s')
          .dm({ from: alice, text: 'dm 2' })
          .wait('20s')
          .channelPost({ from: alice, channel: 'Public', text: 'Base?' })
          .wait('20s')
          .dm({ from: alice, text: 'dm 3' })
          .wait('6m'),
      );
      const os = startOsNotifications();
      const app = await connectApp(radio.connectInProcess());

      expect(app.dms(alice)).toHaveLength(3);
      // A summary is re-posted under the same id as its count grows; what the
      // user ends up with is the latest one per id.
      const latest = new Map(os.posted.map((n) => [n.opts.id, n.opts]));
      expect([...latest.values()].map(({ id, title, body }) => ({ id, title, body }))).toEqual(
        expect.arrayContaining([
          { id: `summary:${keyOf(alice)}`, title: 'Alice', body: '3 new messages' },
          { id: `summary:${channelKey('Public')}`, title: 'Public', body: '2 messages from Bob, Alice' },
        ]),
      );
      expect(latest.size).toBe(2);
      expect(os.posted.every((n) => !String(n.opts.id).startsWith('msg:'))).toBe(true);
      expect(os.badge).toBe(5);
    });

    test('a backlog spanning the five-minute line summarizes the old part and notifies the recent part', async ({
      world,
      radio,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'old 1' })
          .wait('5s')
          .dm({ from: alice, text: 'old 2' })
          .wait('8m')
          .dm({ from: alice, text: 'recent' })
          .wait('1m'),
      );
      const os = startOsNotifications();
      await connectApp(radio.connectInProcess());

      expect(os.posted.map(({ opts: { id, body } }) => [String(id).replace(/:.*/, ''), body])).toEqual([
        ['msg', 'recent'],
        ['summary', '2 new messages'],
      ]);
      expect(os.badge).toBe(3);
    });

    test('a backlog queued only briefly notifies one by one', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) =>
        s.dm({ from: alice, text: 'early' }).wait('30s').dm({ from: alice, text: 'late' }).wait('30s'),
      );
      const os = startOsNotifications();
      await connectApp(radio.connectInProcess());

      expect(os.shown).toEqual([
        { title: 'Alice', body: 'early' },
        { title: 'Alice', body: 'late' },
      ]);
      expect(os.badge).toBe(2);
    });

    test('with backlog summaries off, an old backlog notifies one by one', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) =>
        s.dm({ from: alice, text: 'early' }).wait('30s').dm({ from: alice, text: 'late' }).wait('10m'),
      );
      const os = startOsNotifications();
      const settings = stateHolder().getAppSettings();
      stateHolder().setAppSettings({ ...settings, notifications: { ...settings.notifications, summarizeBacklog: false } });
      await connectApp(radio.connectInProcess());

      expect(os.shown).toEqual([
        { title: 'Alice', body: 'early' },
        { title: 'Alice', body: 'late' },
      ]);
    });

    test('an old backlog across more than five conversations rolls up into one summary', async ({ world, radio }) => {
      const senders = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve', 'Fay'].map((name) => world.companion({ name }));
      for (const n of senders) world.link(radio, n, DEFAULT_LINK);
      radio.knows(...senders);
      await world.play((s) => {
        for (const n of senders) s.dm({ from: n, text: `from ${n.name}` }).wait('5s');
        s.wait('6m');
      });
      const os = startOsNotifications();
      const app = await connectApp(radio.connectInProcess());
      const menu = captureBus('menuAction');

      const last = os.posted.at(-1);
      expect(last?.opts).toMatchObject({
        id: 'summary:__all__',
        title: 'CoreSense',
        body: '6 messages across 6 conversations',
      });
      last?.click();
      // The combined summary opens the conversation drained last: Fay's.
      expect(menu.values).toEqual([{ kind: 'focusFirstUnread', key: keyOf(senders[5]) }]);
      expect(os.badge).toBe(6);
      expect(app.dms(senders[0])).toHaveLength(1);
    });

    // PINNED BUG. Decided by the user: once a later drain tips the backlog past
    // five conversations, the combined "CoreSense" summary REPLACES the
    // per-conversation summaries already on screen — they are removed, not left
    // beside it. Today the router only posts summary:__all__ and the earlier
    // summary:<key> notifications stay up, so the backlog shows twice.
    //
    // A plain test rather than test.fails, so that a setup or teardown error
    // still fails it: only the last assertion is inverted. When the router is
    // fixed it fails there; change `.not.toEqual` to `.toEqual` then.
    test('a later drain that tips the backlog past five conversations posts one combined summary (replacing the others: pinned bug)', async ({
      world,
      radio,
    }) => {
      const { os, first, firstDrainOnScreen } = await tipBacklogPastFive({ world, radio });

      expect(firstDrainOnScreen.sort()).toEqual(first.map((n) => `summary:${keyOf(n)}`).sort());
      expect(os.posted.at(-1)?.opts).toMatchObject({
        id: 'summary:__all__',
        title: 'CoreSense',
        body: '6 messages across 6 conversations',
      });
      expect(os.onScreen).toContain('summary:__all__');
      expect(os.badge).toBe(6);
      // Intended: toEqual(['summary:__all__']).
      expect(os.onScreen).not.toEqual(['summary:__all__']);
    });

    test('clicking a backlog summary opens the conversation at its first unread', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) => s.dm({ from: alice, text: 'a' }).wait('5s').dm({ from: alice, text: 'b' }).wait('6m'));
      const os = startOsNotifications();
      await connectApp(radio.connectInProcess());
      const menu = captureBus('menuAction');

      os.posted.at(-1)?.click();

      expect(os.window.focus).toHaveBeenCalled();
      expect(menu.values).toEqual([{ kind: 'focusFirstUnread', key: keyOf(alice) }]);
    });
  });

  describe('what suppresses a notification', () => {
    test('a muted contact’s DMs neither notify nor count on the badge', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      const key = keyOf(alice);
      const res = await app.put(`/api/contacts/${encodeURIComponent(key)}`, { ...contactOf(alice), muted: true });
      expect(res.status).toBe(200);

      await world.play((s) => s.dm({ from: alice, text: 'shh' }).wait('3s'));

      expect(app.dms(alice).map((m) => m.body)).toEqual(['shh']);
      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });

    test('a muted channel’s mentions neither notify nor count on the badge', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      const key = channelKey('Public');
      const channel = stateHolder()
        .getChannels()
        .find((c) => c.key === key);
      const res = await app.put(`/api/channels/${encodeURIComponent(key)}`, { ...channel, muted: true });
      expect(res.status).toBe(200);

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base ping' }).wait('3s'));

      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['@Base ping']);
      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });

    test('with DM notifications off, a DM neither notifies nor counts on the badge', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await setNotifications(app, { directMessage: false });

      await world.play((s) => s.dm({ from: alice, text: 'hello?' }).wait('3s'));

      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });

    test('with mention notifications off, a mention is quiet', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await setNotifications(app, { channelMention: false });

      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base ping' }).wait('3s'));

      expect(os.posted).toEqual([]);
      expect(os.badge).toBe(0);
    });

    test('with sound off, a DM still notifies, silently', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await setNotifications(app, { sound: false });

      await world.play((s) => s.dm({ from: alice, text: 'quietly' }).wait('3s'));

      expect(os.posted.map((n) => [n.opts.body, n.opts.silent])).toEqual([['quietly', true]]);
    });

    test('turning the dock badge off clears it, and DMs still notify without bringing it back', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'badge on' }).wait('3s'));
      expect(os.badge).toBe(1);

      await setNotifications(app, { dockBadge: false });
      // Settings changes reach the badge through a 1 s coalescer.
      await app.advance(2_000);
      expect(os.badge).toBe(0);

      await world.play((s) => s.dm({ from: alice, text: 'badge off' }).wait('3s'));

      expect(os.shown).toEqual([
        { title: 'Alice', body: 'badge on' },
        { title: 'Alice', body: 'badge off' },
      ]);
      expect(os.badge).toBe(0);
    });

    test('a DM to the conversation open in the focused window is quiet; another conversation’s notifies silently', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await openConversation(app, keyOf(alice));
      os.window.focused = true;

      await world.play((s) =>
        s.dm({ from: alice, text: 'you see this' }).wait('3s').dm({ from: bob, text: 'over here' }).wait('3s'),
      );

      expect(os.posted.map((n) => [n.opts.title, n.opts.body, n.opts.silent])).toEqual([['Bob', 'over here', true]]);
    });

    test('with the window in the background, the open conversation’s DMs still notify', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await openConversation(app, keyOf(alice));

      await world.play((s) => s.dm({ from: alice, text: 'you away?' }).wait('3s'));

      expect(os.posted.map((n) => [n.opts.body, n.opts.silent])).toEqual([['you away?', false]]);
    });
  });

  describe('acting on a notification', () => {
    test('replying to a DM notification sends the reply to that contact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'lunch?' }).wait('3s'));

      os.posted[0].reply('on my way');
      await app.advance(10_000);

      expect(alice.messages.map((m) => m.text)).toEqual(['on my way']);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['lunch?', 'received'],
        ['on my way', 'ack'],
      ]);
      expect(os.posted).toHaveLength(1);
    });

    test('replying to a mention posts the reply to that channel', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base status?' }).wait('3s'));

      os.posted[0].reply('all good');
      await app.advance(5_000);

      expect(alice.channelMessages.map((m) => [m.sender, m.message])).toEqual([['Base', 'all good']]);
      expect(app.channelMessages('Public').map((m) => [m.body, m.state])).toEqual([
        ['@Base status?', 'received'],
        ['all good', 'sent'],
      ]);
      expect(os.posted).toHaveLength(1);
    });

    // coresense #70: the reply goes through the same send path as the composer,
    // which refuses text over the packet budget before recording a row. The
    // notification has no UI to show the reason, so it is logged.
    test.for([
      ['DM', 'dm'],
      ['mention', 'channel'],
    ] as const)(
      'a %s reply too long for one packet is refused: nothing recorded, nothing on air',
      async ([, kind], { world, radio, transport }) => {
        const alice = world.companion({ name: 'Alice' });
        world.link(radio, alice, DEFAULT_LINK);
        radio.knows(alice);
        const os = startOsNotifications();
        const app = await connectApp(transport);
        const key = kind === 'dm' ? keyOf(alice) : channelKey('Public');
        await world.play((s) =>
          kind === 'dm'
            ? s.dm({ from: alice, text: 'write me an essay' }).wait('3s')
            : s.channelPost({ from: alice, channel: 'Public', text: '@Base write me an essay' }).wait('3s'),
        );
        const before = app.messages(key);
        const logs = captureBus('log:entry');

        os.posted[0].reply('z'.repeat(300));
        await app.advance(10_000);

        expect(app.messages(key)).toEqual(before);
        expect(alice.messages).toEqual([]);
        expect(alice.channelMessages).toEqual([]);
        expect(radio).not.toHaveSentOnAir(kind === 'dm' ? 'TXT_MSG' : 'GRP_TXT');
        expect(logs.values.filter((e) => e.level === 'warn').map((e) => e.message)).toEqual([
          expect.stringMatching(new RegExp(`notification reply to ${key} failed: message is 300 bytes`)),
        ]);
      },
    );

    test('a blank reply sends nothing', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'hello' }).wait('3s'));

      os.posted[0].reply('   ');
      await app.advance(10_000);

      expect(app.dms(alice).map((m) => m.body)).toEqual(['hello']);
      expect(alice.messages).toEqual([]);
    });

    test('replying to a backlog summary sends to that conversation', async ({ world, radio }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await world.play((s) => s.dm({ from: alice, text: 'a' }).wait('5s').dm({ from: alice, text: 'b' }).wait('6m'));
      const os = startOsNotifications();
      const app = await connectApp(radio.connectInProcess());
      const summary = os.posted.at(-1);
      expect(summary?.opts).toMatchObject({ id: `summary:${keyOf(alice)}`, hasReply: true });

      summary?.reply('sorry, was out');
      await app.advance(10_000);

      expect(alice.messages.map((m) => m.text)).toEqual(['sorry, was out']);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['a', 'received'],
        ['b', 'received'],
        ['sorry, was out', 'ack'],
      ]);
    });

    test('clicking a notification brings the window forward and opens that message, without marking it read', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'look' }).wait('3s'));
      const menu = captureBus('menuAction');

      os.posted[0].click();

      expect(os.window.focus).toHaveBeenCalledOnce();
      expect(menu.values).toEqual([{ kind: 'focusMessage', key: keyOf(alice), messageId: app.dms(alice)[0].id }]);
      // Reading is the renderer's call once it shows the conversation.
      expect(stateHolder().getUiState().lastReadByKey[keyOf(alice)]).toBeUndefined();
      expect(os.badge).toBe(1);
    });

    test('opening the conversation clears its notifications and its badge count', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      world.link(radio, alice, DEFAULT_LINK);
      world.link(radio, bob, DEFAULT_LINK);
      radio.knows(alice, bob);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'a1' })
          .wait('2s')
          .dm({ from: alice, text: 'a2' })
          .wait('2s')
          .dm({ from: bob, text: 'b1' })
          .wait('3s'),
      );
      expect(os.badge).toBe(3);

      await openConversation(app, keyOf(alice));

      expect(os.removedGroups).toContain(keyOf(alice));
      expect(os.removedGroups).not.toContain(keyOf(bob));
      expect(os.badge).toBe(1);
    });

    test('Mark as read clears the conversation’s notifications and its badge count', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'one' }).wait('2s').dm({ from: alice, text: 'two' }).wait('3s'));
      expect(os.badge).toBe(2);
      const uiStates = captureBus('uiState');

      os.posted[1].action('Mark as read');

      expect(os.removedGroups).toContain(keyOf(alice));
      expect(os.badge).toBe(0);
      // The renderer hears it as a read marker past both messages.
      const marker = uiStates.last()?.lastReadByKey[keyOf(alice)] ?? 0;
      for (const m of app.dms(alice)) expect(marker).toBeGreaterThanOrEqual(m.ts);

      // A later message is unread again.
      await world.play((s) => s.dm({ from: alice, text: 'three' }).wait('3s'));
      expect(os.shown.at(-1)).toEqual({ title: 'Alice', body: 'three' });
      expect(os.badge).toBe(1);
    });

    test('Mute mutes the conversation, so its next message is quiet and off the badge', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'one' }).wait('3s'));

      os.posted[0].action('Mute');
      await app.advance(2_000);

      expect(contactOf(alice).muted).toBe(true);
      expect(os.badge).toBe(0);
      await world.play((s) => s.dm({ from: alice, text: 'two' }).wait('3s'));
      expect(os.shown).toEqual([{ title: 'Alice', body: 'one' }]);
      expect(os.badge).toBe(0);
    });
    test('Mute on a mention mutes the channel', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base one' }).wait('3s'));

      os.posted[0].action('Mute');
      await app.advance(2_000);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: '@Base two' }).wait('3s'));

      expect(
        stateHolder()
          .getChannels()
          .find((c) => c.key === channelKey('Public'))?.muted,
      ).toBe(true);
      expect(os.posted).toHaveLength(1);
      expect(os.badge).toBe(0);
    });
  });
  describe('reconnects and new nodes', () => {
    test('after a reconnect, only what arrived while disconnected notifies', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const os = startOsNotifications();
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'before' }).wait('3s'));

      transport.faults.disconnect();
      await world.play((s) => s.dm({ from: alice, text: 'while away' }).wait('10s'));
      // Held on the radio, not yet seen by the app.
      expect(radio.state.offlineQueue).toHaveLength(1);
      expect(app.dms(alice).map((m) => m.body)).toEqual(['before']);
      expect(os.shown).toEqual([{ title: 'Alice', body: 'before' }]);
      transport.reconnect();
      await app.advance(10_000);

      expect(app.dms(alice).map((m) => m.body)).toEqual(['before', 'while away']);
      expect(os.shown).toEqual([
        { title: 'Alice', body: 'before' },
        { title: 'Alice', body: 'while away' },
      ]);
      expect(os.badge).toBe(2);
    });

    test('an advert from a node never heard before raises a discovered-contact notification that opens it', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol' });
      world.link(radio, carol, DEFAULT_LINK);
      const os = startOsNotifications();
      await connectApp(transport);
      const menu = captureBus('menuAction');

      await world.play((s) => s.advert({ from: carol }).wait('5s').advert({ from: carol }).wait('5s'));

      expect(os.shown).toEqual([{ title: 'New contact discovered', body: 'Carol' }]);
      os.posted[0].click();
      expect(menu.values).toEqual([{ kind: 'focusKey', key: keyOf(carol) }]);
    });

    test('a discovered-contact notification is held back while the window is focused', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol' });
      world.link(radio, carol, DEFAULT_LINK);
      const os = startOsNotifications();
      await connectApp(transport);
      os.window.focused = true;

      await world.play((s) => s.advert({ from: carol }).wait('5s'));

      expect(os.posted).toEqual([]);
    });
  });
});
