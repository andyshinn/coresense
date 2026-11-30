import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { connectApp, DEFAULT_LINK, keyOf, mockRadioTest, PROFILES } from '../../support/mock-radio';

// What connecting does to (and learns from) the radio itself.

describe.each(PROFILES)('connecting to a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  test('the handshake mirrors identity, contacts and channels into the app', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice' });
    const hill = world.repeater({ name: 'Hilltop' });
    world.link(radio, hill, DEFAULT_LINK);
    world.link(hill, alice, DEFAULT_LINK);
    radio.knows(alice, hill);

    const app = await connectApp(transport);

    expect(app.adapter.getSyncProgress()).toMatchObject({ phase: 'done', contacts: { done: 2, total: 2 } });
    expect(stateHolder().getOwner()).toMatchObject({ name: 'Base' });
    expect(
      stateHolder()
        .getContacts()
        .map((c) => [c.name, c.kind])
        .sort(),
    ).toEqual([
      ['Alice', 'chat'],
      ['Hilltop', 'repeater'],
    ]);
    expect(stateHolder().getChannels()).toMatchObject([{ key: 'ch:Public', idx: 0 }]);
    expect(world.warnings).toEqual([]);
  });

  // Most boards have no RTC battery and boot with a stale clock; left alone,
  // the radio signs adverts with old timestamps and peers drop them as
  // replays. Fixed in meshcore-ts 0.10.0 (#42): the handshake syncs the clock.
  test('connecting sets a radio whose clock is wrong', async ({ world }) => {
    const radio = world.radio({ id: 'stale', name: 'Stale', rtc: { offset: '-400d' } });

    await connectApp(radio.connectInProcess());

    expect(Math.abs(radio.rtc.now() - Math.floor(Date.now() / 1000))).toBeLessThan(5);
  });

  // The radio reports max_group_channels (40 here); slots 16+ must be offered.
  // Fixed in meshcore-ts 0.10.0 (#41), which used to hard-code 16.
  test('a 17th channel fits on a radio with 40 slots', async ({ world }) => {
    const channels = ['Public', ...Array.from({ length: 15 }, (_, i) => `#room${i + 1}`)];
    const radio = world.radio({ id: 'full', name: 'Full', channels });
    const app = await connectApp(radio.connectInProcess(), { settleMs: 8_000 });
    expect(stateHolder().getChannels()).toHaveLength(16);

    await app.addChannel('#seventeen');

    expect(
      stateHolder()
        .getChannels()
        .find((c) => c.name === '#seventeen')?.idx,
    ).toBe(16);
  });

  // Fixed in meshcore-ts 0.10.0 (#36): a channel pushed to the radio this
  // session used to answer 503 "unknown channel" until the next reconnect.
  test('a channel added from the app can be posted to straight away', async ({ world, radio, transport }) => {
    const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
    world.link(radio, alice, DEFAULT_LINK);
    const app = await connectApp(transport);

    await app.addChannel('#ops');
    const res = await app.send('ch:#ops', 'ops check');
    await app.advance(3_000);

    expect(res).toEqual({ status: 200, body: { ok: true, id: expect.any(String) } });
    expect(alice.channelMessages.map((m) => [m.channel, m.message])).toEqual([['#ops', 'ops check']]);
  });

  test('a flood advert relayed from a new node shows up as a contact with its location', async ({
    world,
    radio,
    transport,
  }) => {
    const relay = world.repeater({ name: 'Relay' });
    const dave = world.companion({ name: 'Dave', location: { lat: 30.27, lon: -97.74 } });
    world.link(radio, relay, DEFAULT_LINK);
    world.link(relay, dave, DEFAULT_LINK);
    await connectApp(transport);

    await world.play((s) => s.advert({ from: dave }).wait('10s'));

    const contact = stateHolder()
      .getContacts()
      .find((c) => c.name === 'Dave');
    // No hop count: Contact.hops comes from the stored out-path, and a node
    // only ever heard by flood has none yet.
    expect(contact).toMatchObject({ kind: 'chat', gpsLat: 30.27, gpsLon: -97.74 });
    // Auto-add is on, so firmware announces it with PUSH_ADVERT (0x80).
    expect(radio).toHavePushed('ADVERT');
  });

  test('a node first heard mid-session becomes a contact that can be messaged both ways', async ({
    world,
    radio,
    transport,
  }) => {
    const bob = world.companion({ name: 'Bob', location: { lat: 1.5, lon: 2.5 } });
    world.link(radio, bob, DEFAULT_LINK);
    const app = await connectApp(transport);
    expect(stateHolder().getContacts()).toEqual([]);

    radio.hears(bob);
    await app.advance(5_000);

    expect(radio).toHavePushed('ADVERT', { publicKey: bob.publicKey });
    expect(stateHolder().getContacts()).toEqual([
      expect.objectContaining({ key: keyOf(bob), name: 'Bob', kind: 'chat', gpsLat: 1.5, gpsLon: 2.5 }),
    ]);
    await world.play((s) => s.dm({ from: bob, text: 'new here' }).wait('5s'));
    const sent = await app.send(keyOf(bob), 'welcome');
    await app.advance(10_000);
    expect(sent.status).toBe(200);
    expect(app.dms(bob).map((m) => [m.body, m.state])).toEqual([
      ['new here', 'received'],
      ['welcome', 'ack'],
    ]);
    expect(bob.messages.map((m) => m.text)).toEqual(['welcome']);
  });
});
