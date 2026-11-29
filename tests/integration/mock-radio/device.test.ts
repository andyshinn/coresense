import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { connectApp, DEFAULT_LINK, mockRadioTest, PROFILES } from '../../support/mock-radio';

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

  // BUG (coresense / meshcore-ts): nothing ever sends CMD_SET_DEVICE_TIME.
  // The library has syncDeviceTime() but its handshake doesn't call it and
  // coresense never does. Most boards have no RTC battery and boot with a
  // stale clock, so a radio only ever used with coresense signs its adverts
  // with old timestamps (peers that saw a newer one drop them as replays).
  test.fails('connecting sets a radio whose clock is wrong', async ({ world }) => {
    const radio = world.radio({ id: 'stale', name: 'Stale', rtc: { offset: '-400d' } });

    await connectApp(radio.connectInProcess());

    expect(Math.abs(radio.rtc.now() - Math.floor(Date.now() / 1000))).toBeLessThan(5);
  });

  // BUG (meshcore-ts pickFreeSlot): hard-codes 16 channel slots; the radio
  // reports max_group_channels (40 here, and the handshake enumerates all 40),
  // so slots 16+ are never offered and the 17th channel is refused.
  test.fails('a 17th channel fits on a radio with 40 slots', async ({ world }) => {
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

  // BUG (meshcore-ts + coresense): sendChannelText resolves the channel from
  // the library's own state, which only the connect-time enumeration fills.
  // push-to-device calls markChannelPresent (slot map + presence) but nothing
  // adds the channel to that state, so every send to a channel added this
  // session answers 503 "unknown channel ch:#ops" until the next reconnect.
  // Receiving on it works (channel-messages.test.ts).
  test.fails('a channel added from the app can be posted to straight away', async ({ world, radio, transport }) => {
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
});
