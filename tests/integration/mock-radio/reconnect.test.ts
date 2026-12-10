import { resolveChannel } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe, vi } from 'vitest';
import { adminSessions } from '../../../src/main/bridge/adminSession';
import { emit } from '../../../src/main/events/bus';
import { isContactAutoRefreshRunning } from '../../../src/main/state/contactRefresh';
import { isContactWalkInFlight } from '../../../src/main/state/contactWalk';
import { stateHolder } from '../../../src/main/state/holder';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { meshLockHolder, resetMeshLock } from '../../../src/main/telemetry/meshLock';
import { transportManager } from '../../../src/main/transport/manager';
import type { Contact } from '../../../src/shared/types';
import { captureBus } from '../../support/bus';
import {
  announceTransportState,
  connectApp,
  DEFAULT_LINK,
  keyOf,
  type Mesh,
  type MockApp,
  mockRadioTest,
  PROFILES,
  pathKey,
  repeaterChain,
} from '../../support/mock-radio';
import { bootTestServer } from '../../support/server';

// The link to the radio drops and comes back on the same session: what the app
// re-learns from the radio's handshake, what it keeps of its own, and what the
// drop does to work that was in flight. `transport.faults.disconnect()` is the
// radio side going away; `transport.reconnect()` is a new link (the next
// in-process-N connection id) with the same session and callbacks.

/** Long enough for a reconnect's whole handshake, contact and channel walks
 *  and offline-queue drain included. */
const HANDSHAKE_MS = 10_000;
/** A mesh round trip, or the request's own deadline. */
const ROUND_TRIP_MS = 30_000;
/** The sensor firmware's default admin password. */
const SENSOR_PASSWORD = 'password';
/** An unused channel slot as firmware stores it: empty name, zero secret. */
const EMPTY_SLOT = { name: '', secret: new Uint8Array(32), hash: 0 };

type Transport = Mesh['transport'];

/** The radio drops the link. */
async function dropLink(app: MockApp, transport: Transport, ms = 1_000): Promise<void> {
  transport.faults.disconnect();
  await app.advance(ms);
}

/** A new link comes up and the session re-handshakes. */
async function restoreLink(app: MockApp, transport: Transport): Promise<void> {
  transport.reconnect();
  await app.advance(HANDSHAKE_MS);
}

const appContacts = () =>
  stateHolder()
    .getContacts()
    .map((c) => c.name)
    .sort();
const appContact = (name: string) =>
  stateHolder()
    .getContacts()
    .find((c) => c.name === name);
const poolRow = (node: { publicKey: Uint8Array }) => discoveredStore.get(keyOf(node).slice(2));
/** [name, onRadio] for every row in the discovered pool. */
const pool = () =>
  discoveredStore
    .list([])
    .map((d) => [d.name, d.onRadio] as const)
    .sort();
const appChannel = (key: string) =>
  stateHolder()
    .getChannels()
    .find((c) => c.key === key);

describe.each(PROFILES)('reconnecting to a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  beforeEach(() => {
    resetMeshLock();
  });

  describe('contacts', () => {
    test('contacts the radio gained or lost while disconnected are reflected, and the app keeps what is its own', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const bob = world.companion({ name: 'Bob' });
      const carol = world.companion({ name: 'Carol' });
      for (const node of [alice, bob, carol]) world.link(radio, node, DEFAULT_LINK);
      radio.knows(alice, bob);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'before the drop' }).wait('5s'));
      await app.settle(app.put(`/api/contacts/${pathKey(bob)}/favourite`, { favourite: true }));
      const muted = await app.put(`/api/contacts/${pathKey(bob)}`, { ...(appContact('Bob') as Contact), muted: true });
      const heard = { alice: poolRow(alice)?.last_heard_ms, bob: poolRow(bob)?.last_heard_ms };

      await dropLink(app, transport);
      radio.forgets(alice).knows(carol);
      await restoreLink(app, transport);

      expect(muted.status).toBe(200);
      expect(appContacts()).toEqual(['Bob', 'Carol']);
      expect(appContact('Bob')).toMatchObject({ favourite: true, muted: true });
      // The contact the radio lost moves back to the discovered pool, with the
      // last-heard time its DM gave it; the conversation stays.
      expect(pool()).toEqual([
        ['Alice', false],
        ['Bob', true],
        ['Carol', true],
      ]);
      expect(poolRow(alice)?.last_heard_ms).toBe(heard.alice);
      // Being listed again is not hearing the node.
      expect(poolRow(bob)?.last_heard_ms).toBe(heard.bob);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([['before the drop', 'received']]);
      expect(world.warnings).toEqual([]);
    });

    test('a contact the radio gained while disconnected can be messaged both ways after reconnect', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol' });
      world.link(radio, carol, DEFAULT_LINK);
      const app = await connectApp(transport);

      await dropLink(app, transport);
      radio.knows(carol);
      await restoreLink(app, transport);
      await world.play((s) => s.dm({ from: carol, text: 'hello again' }).wait('5s'));
      const sent = await app.send(keyOf(carol), 'hi carol');
      await app.advance(10_000);

      expect(sent.status).toBe(200);
      expect(app.dms(carol).map((m) => [m.body, m.state])).toEqual([
        ['hello again', 'received'],
        ['hi carol', 'ack'],
      ]);
      expect(carol.messages.map((m) => m.text)).toEqual(['hi carol']);
    });
  });

  describe('channels', () => {
    /** A radio with Public, #ops and #old, and Bob listening on all of them
     *  plus #new. */
    async function channelsMesh({ world }: Pick<Mesh, 'world'>) {
      const radio = world.radio({ id: 'chans', name: 'Chans', channels: ['Public', '#ops', '#old'] });
      const bob = world.companion({ name: 'Bob', channels: ['Public', '#ops', '#old', '#new'] });
      world.link(radio, bob, DEFAULT_LINK);
      const transport = radio.connectInProcess();
      const app = await connectApp(transport);
      return { radio, bob, transport, app };
    }

    test('a slot renamed while disconnected moves to the new channel; the old one keeps its history but is off the radio', async ({
      world,
    }) => {
      const { radio, bob, transport, app } = await channelsMesh({ world });
      await world.play((s) => s.channelPost({ from: bob, channel: '#old', text: 'old news' }).wait('3s'));

      await dropLink(app, transport);
      radio.state.setChannel(2, resolveChannel('#new'));
      await restoreLink(app, transport);
      await world.play((s) => s.channelPost({ from: bob, channel: '#new', text: 'fresh' }).wait('3s'));
      const toOld = await app.settle(app.send('ch:#old', 'anyone?'));
      const toNew = await app.settle(app.send('ch:#new', 'hello new'));

      expect(appChannel('ch:#new')).toMatchObject({ idx: 2 });
      // Kept (membership is the user's call), but no longer claims the slot.
      expect(appChannel('ch:#old')).toBeDefined();
      expect(appChannel('ch:#old')?.idx).toBeUndefined();
      expect(app.adapter.getDevicePresence().sort()).toEqual(['ch:#new', 'ch:#ops', 'ch:Public']);
      expect(app.channelMessages('#old').map((m) => [m.body, m.state])).toEqual([
        ['old news', 'received'],
        ['anyone?', 'failed'],
      ]);
      expect(toOld.status).toBe(503);
      expect(toNew.status).toBe(200);
      expect(app.channelMessages('#new').map((m) => m.body)).toEqual(['fresh', 'hello new']);
      expect(bob.channelMessages.map((m) => [m.channel, m.message])).toEqual([['#new', 'hello new']]);
    });

    test('a channel added to a free slot while disconnected is listed and receives posts', async ({ world }) => {
      const { radio, bob, transport, app } = await channelsMesh({ world });

      await dropLink(app, transport);
      radio.state.setChannel(3, resolveChannel('#new'));
      await restoreLink(app, transport);
      await world.play((s) => s.channelPost({ from: bob, channel: '#new', text: 'first post' }).wait('3s'));

      expect(appChannel('ch:#new')).toMatchObject({ idx: 3, kind: 'hashtag' });
      expect(app.adapter.getDevicePresence()).toContain('ch:#new');
      expect(app.channelMessages('#new').map((m) => m.body)).toEqual(['first post']);
    });

    /** #ops's slot (1) emptied on the radio while the link was down, then a
     *  send to it. */
    async function sendToEmptiedSlot({ world }: Pick<Mesh, 'world'>) {
      const { radio, transport, app } = await channelsMesh({ world });
      await dropLink(app, transport);
      radio.state.setChannel(1, EMPTY_SLOT);
      await restoreLink(app, transport);
      const mark = radio.frameLog.mark('slot 1 emptied');
      const res = await app.settle(app.send('ch:#ops', 'into the void'));
      return { radio, app, mark, res };
    }

    test('a channel whose slot was emptied while disconnected is kept but no longer on the radio', async ({ world }) => {
      const { radio, app, mark, res } = await sendToEmptiedSlot({ world });
      const outcome = {
        status: res.status,
        states: app.channelMessages('#ops').map((m) => m.state),
        sentToRadio: radio.frameLog.since(mark).some((e) => e.kind === 'command' && e.type === 'SEND_CHANNEL_TXT_MSG'),
      };

      expect(appChannel('ch:#ops')).toBeDefined();
      expect(app.adapter.getDevicePresence().sort()).toEqual(['ch:#old', 'ch:Public']);
      expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done' });
      // The send ends one of exactly two ways, so the pin below can only be
      // failing on the stale slot: today's bug, or the fixed behaviour (at
      // which point the pin starts passing and must be turned into a test).
      expect([
        { status: 200, states: ['sent'], sentToRadio: true },
        { status: 503, states: ['failed'], sentToRadio: false },
      ]).toContainEqual(outcome);
    });

    // BUG (meshcore-ts 0.12.0): when a slot comes back empty on the next
    // handshake, applyChannelInfo's empty-slot branch drops the slot from the
    // live index and the presence set but leaves the persisted channel's `idx`
    // in place. sendChannelText then falls back to that stale idx, finds no
    // occupant in the slot, and sends on the empty slot: the radio answers OK
    // and the row reads 'sent' though the channel is gone and nobody can hear
    // it. A renamed slot is caught (the test above), only an emptied one is
    // not. Right behaviour: an emptied slot clears the channel's idx, the send
    // never reaches the radio, and it fails 503 with a 'failed' row, like
    // '#old' above. The setup is checked by the passing test above; this one
    // asserts only the send.
    test.fails('a send to a channel whose slot was emptied while disconnected is refused', async ({ world }) => {
      const { radio, app, mark, res } = await sendToEmptiedSlot({ world });

      expect({
        status: res.status,
        states: app.channelMessages('#ops').map((m) => m.state),
        sentToRadio: radio.frameLog.since(mark).some((e) => e.kind === 'command' && e.type === 'SEND_CHANNEL_TXT_MSG'),
      }).toEqual({ status: 503, states: ['failed'], sentToRadio: false });
    });

    test('channel order and mute set in the app survive the reconnect’s re-enumeration', async ({ world }) => {
      const { transport, app } = await channelsMesh({ world });
      const ops = appChannel('ch:#ops');
      await app.put(`/api/channels/${encodeURIComponent('ch:#ops')}`, { ...ops, muted: true });
      await app.post('/api/channels/reorder', { keys: ['ch:#old', 'ch:#ops', 'ch:Public'] });

      await dropLink(app, transport);
      await restoreLink(app, transport);

      const byKey = Object.fromEntries(
        stateHolder()
          .getChannels()
          .map((c) => [c.key, [c.order, c.muted ?? false]]),
      );
      expect(byKey).toEqual({ 'ch:#old': [0, false], 'ch:#ops': [1, true], 'ch:Public': [2, false] });
    });
  });

  describe('messages that arrived while disconnected', () => {
    test('DMs and channel posts drain once on reconnect, in order, after the rows already stored', async ({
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
        s.dm({ from: alice, text: 'one' }).wait('5s').channelPost({ from: bob, channel: 'Public', text: 'p1' }).wait('5s'),
      );
      const storedIds = [...app.dms(alice), ...app.channelMessages('Public')].map((m) => m.id);

      await dropLink(app, transport);
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'two' })
          .wait('20s')
          .channelPost({ from: bob, channel: 'Public', text: 'p2' })
          .wait('20s')
          .dm({ from: alice, text: 'three' })
          .wait('20s')
          .channelPost({ from: bob, channel: 'Public', text: 'p3' })
          .wait('20s'),
      );
      expect(app.dms(alice).map((m) => m.body)).toEqual(['one']);
      const queuedOnRadio = radio.state.offlineQueue.length;
      const announced = captureBus('messages');
      await restoreLink(app, transport);

      const dms = app.dms(alice);
      const posts = app.channelMessages('Public');
      expect(dms.map((m) => [m.body, m.state])).toEqual([
        ['one', 'received'],
        ['two', 'received'],
        ['three', 'received'],
      ]);
      expect(posts.map((m) => m.body)).toEqual(['p1', 'p2', 'p3']);
      // The rows from before the drop are the same rows, not re-stored copies.
      expect([dms[0].id, posts[0].id]).toEqual(storedIds);
      expect(new Set([...dms, ...posts].map((m) => m.id)).size).toBe(6);
      // Each queued message was handled once: one broadcast apiece (a second
      // handling of the same id would upsert silently but announce again),
      // and the radio's queue is empty.
      expect(queuedOnRadio).toBe(4);
      expect(announced.calls.map(([key, rows]) => [key, rows.at(-1)?.body])).toEqual([
        [keyOf(alice), 'two'],
        ['ch:Public', 'p2'],
        [keyOf(alice), 'three'],
        ['ch:Public', 'p3'],
      ]);
      expect(radio.state.offlineQueue).toEqual([]);
    });
  });

  describe('transport states', () => {
    test('a refused reconnect reports error, and the retry connects and resyncs', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      await bootTestServer();
      announceTransportState(transport);
      const app = await connectApp(transport);
      // The in-process link starts out connected without a notification, so
      // announce the first connect the way a coresense transport would.
      emit.transportState('connected', 'mock-radio');
      const upFirst = isContactAutoRefreshRunning();
      const states = captureBus('transportState');
      const phases = captureBus('syncProgress');
      const snapshot = async () =>
        ((await app.get('/api/state/snapshot')).body as { transport: { state: string; deviceId?: string } }).transport;

      await dropLink(app, transport);
      const down = { snapshot: await snapshot(), autoRefresh: isContactAutoRefreshRunning() };
      transport.faults.refuse = true;
      transport.reconnect();
      await app.advance(HANDSHAKE_MS);
      const refused = {
        state: transport.getState(),
        snapshot: await snapshot(),
        send: await app.settle(app.send(keyOf(alice), 'are you there')),
      };
      transport.faults.refuse = false;
      await restoreLink(app, transport);
      const sent = await app.send(keyOf(alice), 'back online');
      await app.advance(10_000);

      expect(upFirst).toBe(true);
      expect(down).toEqual({ snapshot: { state: 'idle', deviceId: 'mock-radio' }, autoRefresh: false });
      expect(refused).toMatchObject({
        state: 'error',
        snapshot: { state: 'error', deviceId: 'mock-radio' },
        send: { status: 200 },
      });
      expect(states.calls).toEqual([
        ['idle', 'mock-radio'],
        ['error', 'mock-radio'],
        ['connected', 'mock-radio'],
      ]);
      // Down: progress resets to idle. Refused: no handshake starts. Retry: a
      // full handshake runs to done.
      const seen = phases.values.map((p) => p.phase).filter((p, i, all) => p !== all[i - 1]);
      expect(seen).toEqual(['idle', 'syncing', 'done']);
      expect(transportManager.getState()).toEqual({ state: 'connected', deviceId: 'mock-radio' });
      expect(isContactAutoRefreshRunning()).toBe(true);
      expect(transport.connection.id).toBe('in-process-2');
      expect(sent.status).toBe(200);
      // The send made while refused failed; the one after the retry got through.
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([
        ['are you there', 'failed'],
        ['back online', 'ack'],
      ]);
      expect(alice.messages.map((m) => m.text)).toEqual(['back online']);
    });
  });

  describe('repeated drops', () => {
    test('after three drop/reconnect cycles a message is stored and announced exactly once, and no timers leak', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const timersAfterConnect = vi.getTimerCount();

      for (let i = 0; i < 3; i++) {
        await dropLink(app, transport, 2_000);
        await restoreLink(app, transport);
      }
      const timersAfterCycles = vi.getTimerCount();
      const announced = captureBus('messages');
      const mark = radio.frameLog.mark('after the third reconnect');
      await world.play((s) =>
        s
          .dm({ from: alice, text: 'after three' })
          .wait('5s')
          .channelPost({ from: alice, channel: 'Public', text: 'post' })
          .wait('5s'),
      );

      expect(transport.connection.id).toBe('in-process-4');
      expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 1, total: 1 } });
      expect(timersAfterCycles).toBe(timersAfterConnect);
      expect(app.dms(alice).map((m) => m.body)).toEqual(['after three']);
      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['post']);
      // One broadcast per message: a listener wired once per connect would
      // announce (and persist) each one again per reconnect.
      expect(announced.calls.map(([key, rows]) => [key, rows.length])).toEqual([
        [keyOf(alice), 1],
        ['ch:Public', 1],
      ]);
      // Each MSG_WAITING is drained once: the message, then "no more".
      const drains = radio.frameLog.since(mark).filter((e) => e.kind === 'command' && e.type === 'SYNC_NEXT_MESSAGE');
      expect(drains).toHaveLength(4);
      expect(world.warnings).toEqual([]);
    });
  });

  describe('a drop during the handshake', () => {
    test('a drop in the middle of the contact walk, then reconnect, finishes a clean sync', async ({
      world,
      radio,
      transport,
    }) => {
      const nodes = Array.from({ length: 8 }, (_, i) => world.companion({ name: `N${i}` }));
      radio.knows(...nodes.slice(0, 4));
      const app = await connectApp(transport);
      await dropLink(app, transport);
      radio.forgets(nodes[0]).knows(...nodes.slice(4));
      // Cut the link the moment the third of eight contacts has arrived.
      let armed = true;
      app.adapter.session.events.on('syncProgress', (p) => {
        if (armed && p.contacts.done === 3) {
          armed = false;
          transport.faults.disconnect();
        }
      });

      transport.reconnect();
      await app.advance(HANDSHAKE_MS);
      const afterCut = {
        contacts: appContacts(),
        walkInFlight: isContactWalkInFlight(),
        phase: app.adapter.getSyncProgress().phase,
      };
      await restoreLink(app, transport);

      // A partial walk changes nothing it did not see to the end: no contact
      // is dropped for not having been listed yet.
      expect(afterCut).toEqual({ contacts: ['N0', 'N1', 'N2', 'N3'], walkInFlight: false, phase: 'idle' });
      expect(appContacts()).toEqual(['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7']);
      expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 7, total: 7 } });
      expect(isContactWalkInFlight()).toBe(false);
      expect(pool()).toEqual([['N0', false], ...['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7'].map((n) => [n, true] as const)]);
      expect(world.warnings).toEqual([]);
    });

    test('a drop in the middle of the channel walk, then reconnect, keeps every channel and restores presence', async ({
      world,
    }) => {
      const radio = world.radio({ id: 'chans', name: 'Chans', channels: ['Public', '#ops', '#old'] });
      const transport = radio.connectInProcess();
      const app = await connectApp(transport);
      await dropLink(app, transport);
      let armed = true;
      app.adapter.session.events.on('syncProgress', (p) => {
        if (armed && p.channels.done === 2) {
          armed = false;
          transport.faults.disconnect();
        }
      });

      transport.reconnect();
      await app.advance(HANDSHAKE_MS);
      const afterCut = {
        channels: stateHolder()
          .getChannels()
          .map((c) => [c.key, c.idx]),
        presence: app.adapter.getDevicePresence(),
      };
      await restoreLink(app, transport);

      expect(afterCut).toEqual({
        channels: [
          ['ch:Public', 0],
          ['ch:#ops', 1],
          ['ch:#old', 2],
        ],
        presence: [],
      });
      expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done' });
      expect(app.adapter.getDevicePresence().sort()).toEqual(['ch:#old', 'ch:#ops', 'ch:Public']);
      expect(
        stateHolder()
          .getChannels()
          .map((c) => [c.key, c.idx]),
      ).toEqual([
        ['ch:Public', 0],
        ['ch:#ops', 1],
        ['ch:#old', 2],
      ]);
    });
  });

  describe('work in flight when the link drops', () => {
    test('a pending telemetry request is saved as an error and frees the radio', async ({ world, radio, transport }) => {
      const sensor = world.sensor({ name: 'Weather', telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 18.5 }] });
      repeaterChain(world, radio, sensor, 1, DEFAULT_LINK);
      radio.knows(sensor);
      const app = await connectApp(transport);
      const key = pathKey(sensor);
      await app.settle(app.post(`/api/repeater/${key}/login`, { password: SENSOR_PASSWORD }), ROUND_TRIP_MS);

      const pending = app.post(`/api/telemetry/${key}/request`);
      await app.advance(100);
      const holder = meshLockHolder();
      await dropLink(app, transport);
      const res = await pending;
      const lockAfterDrop = meshLockHolder();
      await restoreLink(app, transport);
      await app.settle(app.post(`/api/repeater/${key}/login`, { password: SENSOR_PASSWORD }), ROUND_TRIP_MS);
      const retry = await app.settle(app.post(`/api/telemetry/${key}/request`), ROUND_TRIP_MS);

      expect(holder).toMatchObject({ owner: 'telemetry' });
      expect(res).toMatchObject({ status: 200, body: { outcome: 'error', repliedAt: null } });
      const history = (await app.get(`/api/telemetry/${key}`)).body as { id: string; outcome: string }[];
      expect(history.find((r) => r.id === res.body.id)).toMatchObject({ outcome: 'error' });
      expect(lockAfterDrop).toBeNull();
      expect(retry).toMatchObject({ status: 200, body: { outcome: 'ok' } });
      expect(meshLockHolder()).toBeNull();
    });

    test('a pending admin login fails and frees the radio, and logging in after reconnect works', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = pathKey(hill);
      // The repeater sits on the login: no reply before the link goes.
      hill.loginHook = () => null;

      const pending = app.post(`/api/repeater/${key}/login`, { password: 'hunter2' });
      await app.advance(500);
      const holder = meshLockHolder();
      await dropLink(app, transport);
      const res = await pending;
      const lockAfterDrop = meshLockHolder();
      await restoreLink(app, transport);
      hill.loginHook = undefined;
      const retry = await app.settle(app.post(`/api/repeater/${key}/login`, { password: 'hunter2' }), ROUND_TRIP_MS);

      expect(holder).toMatchObject({ owner: 'login' });
      expect(res.status).toBe(503);
      expect(lockAfterDrop).toBeNull();
      expect(retry).toMatchObject({ status: 200, body: { session: { role: 'admin' } } });
      expect(adminSessions.getSession(keyOf(hill))).toMatchObject({ role: 'admin' });
      expect(meshLockHolder()).toBeNull();
    });

    // The status route answers 200 once the request is written and holds the
    // mesh lock until the reply, its deadline, or a transport edge on the bus.
    // The bus edge is what a coresense transport announces, so the mock link
    // announces it here too.
    test('a pending status request frees the radio when the link drops', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill);
      announceTransportState(transport);
      const app = await connectApp(transport);
      const key = pathKey(hill);
      await app.settle(app.post(`/api/repeater/${key}/login`, { password: 'hunter2' }), ROUND_TRIP_MS);

      const res = await app.post(`/api/repeater/${key}/status`);
      const holder = meshLockHolder();
      await dropLink(app, transport);
      const lockAfterDrop = meshLockHolder();
      await restoreLink(app, transport);
      const next = await app.post(`/api/repeater/${key}/status`);

      expect(res.status).toBe(200);
      expect(holder).toMatchObject({ owner: 'status' });
      expect(lockAfterDrop).toBeNull();
      expect(next.status).toBe(200);
    });
  });
});
