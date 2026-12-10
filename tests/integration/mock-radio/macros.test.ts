import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe } from 'vitest';
import { resetMacrosCacheForTests } from '../../../src/main/macros/store';
import { stateHolder } from '../../../src/main/state/holder';
import { flushSettings } from '../../../src/main/storage/settings';
import { MACRO_PLACEHOLDER } from '../../../src/shared/macros';
import type { MacroTemplate, RenderResult } from '../../../src/shared/macros/types';
import { messageTextBudget } from '../../../src/shared/messageBudget';
import { DEFAULT_APP_SETTINGS } from '../../../src/shared/types';
import {
  connectApp,
  DEFAULT_LINK,
  keyOf,
  type Mesh,
  type MockApp,
  mockRadioTest,
  PROFILES,
  repeaterChain,
} from '../../support/mock-radio';

// Macros against a live session: the context a macro expands in comes from
// what the session actually holds — the radio's SELF_INFO, its battery, its
// contact table, the messages it delivered — and the expansion is sent through
// the mock radio to a peer on the simulated mesh. Saving, expanding and sending
// go through /api exactly as the renderer does it (features/macros/inchat.ts):
// the composer's `/` picker expands in `send` mode bound to the conversation,
// the message quick bar in `reply` mode with only the message id, both with the
// `?` placeholder for a variable that has no value.

/** Save a macro the way the Macros tool does. */
async function saveMacro(app: MockApp, template: string, name = 'm'): Promise<string> {
  const res = await app.post('/api/macros', { name, template, scope: 'global' });
  if (res.status !== 200) throw new Error(`POST /api/macros → ${res.status} ${JSON.stringify(res.body)}`);
  return (res.body.macro as MacroTemplate).id;
}

type Target =
  | { mode: 'send'; contactKey: string }
  | { mode: 'send'; channelKey: string }
  | { mode: 'reply'; messageId: string };

/** Expand a saved macro as the composer / quick bar does (inchat.renderMacroSafe). */
async function expand(app: MockApp, macroId: string, target: Target): Promise<RenderResult> {
  const res = await app.post('/api/macros/render', { macroId, ...target, placeholder: MACRO_PLACEHOLDER });
  return res.body as unknown as RenderResult;
}

/** Save `template` and expand it, expecting it to render. */
async function render(app: MockApp, template: string, target: Target): Promise<string> {
  const result = await expand(app, await saveMacro(app, template), target);
  if (!result.ok) throw new Error(`render failed: ${JSON.stringify(result.error)}`);
  return result.text;
}

const contactKeyOf = (node: { publicKey: Uint8Array }) => ({ mode: 'send', contactKey: keyOf(node) }) as const;
const replyTo = (messageId: string) => ({ mode: 'reply', messageId }) as const;

// Austin and Round Rock: 27.5 km apart, Round Rock 13° (NNE) of Austin.
const AUSTIN = { lat: 30.2672, lon: -97.7431 };
const ROUND_ROCK = { lat: 30.5083, lon: -97.6789 };

const DISTANCE = '{{ my_pos | distance: peer_pos | unit }} {{ my_pos | bearing: peer_pos }}';

/** Hilltop (in Austin) knowing Alice (in Round Rock), a distance macro saved. */
async function distanceSetup(world: Mesh['world']) {
  const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN });
  const alice = world.companion({ name: 'Alice', location: ROUND_ROCK });
  world.link(radio, alice, DEFAULT_LINK);
  radio.knows(alice);
  const app = await connectApp(radio.connectInProcess());
  return { app, alice, macro: await saveMacro(app, DISTANCE) };
}

/** The unit change the Settings screen makes. */
const switchToImperial = (app: MockApp) =>
  app.put('/api/settings/app', { ...stateHolder().getAppSettings(), distanceUnit: 'imperial' });

/** What the composer sends after the message quick bar drops a reply macro's
 *  expansion into an empty draft: insertReaction's `@[sender] text `, trimmed
 *  on submit (Composer.tsx). */
const composeReply = (sender: string, text: string) => `@[${sender}] ${text} `.trim();

const PEER_LINK = '{{ peer_rssi }} dBm / {{ peer_snr }} dB';
const REPLY_LINK = '{{ rssi }} dBm, {{ snr }} dB';

/** A DM from Alice has just arrived over a DEFAULT_LINK; link-metric macros saved. */
async function dmHeardSetup({ world, radio, transport }: Mesh) {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, DEFAULT_LINK);
  radio.knows(alice);
  const app = await connectApp(transport);
  await world.play((s) => s.dm({ from: alice, text: 'signal report?' }).wait('3s'));
  return {
    app,
    alice,
    peerLink: await saveMacro(app, PEER_LINK),
    replyLink: await saveMacro(app, REPLY_LINK),
    dmId: app.dms(alice)[0]?.id ?? '',
  };
}

const IN_CHANNEL = 'here on {{ channel }}';
const KNOWN_POSTER = '@[{{ sender_name }}] {{ sender_id }} {{ my_pos | distance: sender_pos | unit }}';
const UNKNOWN_POSTER = '@[{{ sender_name }}] ({{ sender_id }})';

/** Hilltop (Austin) hears a #ops post from Alice (a contact, in Round Rock)
 *  and a Public post from Stranger (never advertised, so no contact); reply
 *  macros saved. Alice's post is on an added channel, not the default, so a
 *  channel resolved from the replied-to post can't be told from a fallback. */
async function channelPostsSetup(world: Mesh['world']) {
  const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN });
  const alice = world.companion({ name: 'Alice', location: ROUND_ROCK, channels: ['Public', '#ops'] });
  const stranger = world.companion({ name: 'Stranger' });
  world.link(radio, alice, DEFAULT_LINK);
  world.link(radio, stranger, DEFAULT_LINK);
  radio.knows(alice);
  const app = await connectApp(radio.connectInProcess());
  await app.addChannel('#ops');
  await world.play((s) =>
    s
      .channelPost({ from: alice, channel: '#ops', text: 'anyone on?' })
      .wait('3s')
      .channelPost({ from: stranger, channel: 'Public', text: 'hello?' })
      .wait('3s'),
  );
  const idOf = (channel: string, body: string) => app.channelMessages(channel).find((m) => m.body === body)?.id ?? '';
  return {
    app,
    alice,
    inChannel: await saveMacro(app, IN_CHANNEL),
    knownPoster: await saveMacro(app, KNOWN_POSTER),
    unknownPoster: await saveMacro(app, UNKNOWN_POSTER),
    fromAlice: idOf('#ops', 'anyone on?'),
    fromStranger: idOf('Public', 'hello?'),
  };
}

describe.each(PROFILES)('macros on a live session (%s)', (profile) => {
  const test = mockRadioTest(profile);

  // The macro store caches across tests while userData is per-test, and the
  // state holder is a process-wide singleton: a unit set by one test must not
  // be the next one's starting point.
  beforeEach(() => {
    resetMacrosCacheForTests();
    stateHolder().setAppSettings(DEFAULT_APP_SETTINGS);
  });

  describe('our own radio', () => {
    test('name, id and public key are the connected radio’s identity', async ({ world }) => {
      const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN });
      const app = await connectApp(radio.connectInProcess());
      const pk = toHex(radio.publicKey);

      const text = await render(app, '{{ my_name }}|{{ my_callsign }}|{{ my_id }}|{{ my_pubkey }}', {
        mode: 'send',
        channelKey: 'ch:Public',
      });

      expect(text).toBe(`Hilltop|Hilltop|${pk.slice(0, 12)}|${pk}`);
    });

    test('position and battery are what the radio reports', async ({ world }) => {
      const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN, battery: { mv: 3870 } });
      const app = await connectApp(radio.connectInProcess());

      const text = await render(app, '{{ my_pos.lat }},{{ my_pos.lon }} {{ my_battery_mv }}mV {{ my_battery_v }}V', {
        mode: 'send',
        channelKey: 'ch:Public',
      });

      expect(text).toBe('30.2672,-97.7431 3870mV 3.87V');
    });

    test('a radio with no position leaves my_pos and any distance from it as the placeholder', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice', location: ROUND_ROCK });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const text = await render(app, '[{{ my_pos }}] [{{ my_pos | distance: peer_pos | unit }}]', contactKeyOf(alice));

      expect(text).toBe('[?] [?]');
    });

    test('a rename made from the app is what the next expansion says', async ({ world }) => {
      const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN });
      const app = await connectApp(radio.connectInProcess());
      const macro = await saveMacro(app, 'de {{ my_name }}');

      const renamed = await app.settle(app.put('/api/device/identity', { name: 'Ridge' }));
      const after = await expand(app, macro, { mode: 'send', channelKey: 'ch:Public' });

      expect(renamed.status).toBe(200);
      expect(radio.state.prefs.nodeName).toBe('Ridge');
      expect(after).toEqual({ ok: true, text: 'de Ridge' });
    });
  });

  describe('the contact being addressed', () => {
    test('name, key and position come from the contact the radio holds', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', location: ROUND_ROCK });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);

      const text = await render(
        app,
        '{{ peer_name }}|{{ peer_id }}|{{ peer_pos.lat }},{{ peer_pos.lon }}|{{ channel }}',
        contactKeyOf(alice),
      );

      // No channel in a DM.
      expect(text).toBe(`Alice|${toHex(alice.publicKey)}|30.5083,-97.6789|?`);
    });

    test('distance and bearing to the contact follow the distance-unit setting', async ({ world }) => {
      const { app, alice, macro } = await distanceSetup(world);

      const metric = await expand(app, macro, contactKeyOf(alice));
      const put = await switchToImperial(app);
      // The pinned test below renders here, before the settings write lands.
      // Whichever unit that shows (see the pin), it must still expand.
      const immediate = await expand(app, macro, contactKeyOf(alice));
      // Let the settings write land, as it has long before a user picks a macro.
      await flushSettings();
      const imperial = await expand(app, macro, contactKeyOf(alice));

      expect(metric).toEqual({ ok: true, text: '27.5 km 13° NNE' });
      expect(put.status).toBe(200);
      expect(immediate).toEqual({ ok: true, text: expect.stringMatching(/^(27\.5 km|17\.1 mi) 13° NNE$/) });
      expect(stateHolder().getAppSettings().distanceUnit).toBe('imperial');
      expect(imperial).toEqual({ ok: true, text: '17.1 mi 13° NNE' });
    });

    // BUG (coresense, src/main/macros/service.ts renderMacro): the engine's
    // distance unit is read from app-settings.json on disk
    // (settingsStore.loadAppSettings) on every render, not from the state
    // holder that PUT /api/settings/app updates. The disk write is
    // fire-and-forget, so an expansion made before it lands — or after it
    // failed — uses the old unit while every other surface shows the new one.
    // It also re-reads and re-parses the settings file per render. Right
    // behaviour: render with stateHolder().getAppSettings().distanceUnit.
    // (Deterministic: nothing between the PUT and the render below yields to
    // the event loop, so the file write cannot have completed.) The setup and
    // the PUT are checked by the passing test above.
    test.fails('a distance-unit change applies to the very next expansion', async ({ world }) => {
      const { app, alice, macro } = await distanceSetup(world);

      await switchToImperial(app);
      const imperial = await expand(app, macro, contactKeyOf(alice));

      expect(imperial).toEqual({ ok: true, text: '17.1 mi 13° NNE' });
    });

    test('hops are those of the path the radio learned to the contact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      repeaterChain(world, radio, alice, 2, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const macro = await saveMacro(app, '{{ peer_hops }} hops');

      // Known only from the radio's table: no path yet, so no hop count.
      const before = await expand(app, macro, contactKeyOf(alice));
      // Her flooded DM makes the radio send a path back; it now has one.
      await world.play((s) => s.dm({ from: alice, text: 'hi' }).wait('10s'));
      const after = await expand(app, macro, contactKeyOf(alice));

      expect(before).toEqual({ ok: true, text: '? hops' });
      expect(after).toEqual({ ok: true, text: '2 hops' });
    });

    test('last-seen moves forward when the contact is heard', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      const macro = await saveMacro(app, '{{ peer_last_seen }}');
      await app.advance(60_000);
      const heardAfter = Date.now();

      const before = await expand(app, macro, contactKeyOf(alice));
      await world.play((s) => s.dm({ from: alice, text: 'still here' }).wait('3s'));
      const after = await expand(app, macro, contactKeyOf(alice));

      expect(before.ok && Number(before.text)).toBeLessThan(heardAfter);
      expect(after.ok && Number(after.text)).toBeGreaterThanOrEqual(heardAfter);
      expect(after).toEqual({ ok: true, text: String(stateHolder().getContacts()[0].lastSeenMs) });
    });
  });

  describe('the channel', () => {
    test('channel is the conversation’s channel name, for the default and an added hashtag channel', async ({
      radio,
      transport,
    }) => {
      const app = await connectApp(transport);
      await app.addChannel('#ops');
      const macro = await saveMacro(app, 'on {{ channel }}, no peer: {{ peer_name }}');

      const pub = await expand(app, macro, { mode: 'send', channelKey: 'ch:Public' });
      const ops = await expand(app, macro, { mode: 'send', channelKey: 'ch:#ops' });

      expect(radio.state.channels.map((c) => c?.name)).toContain('#ops');
      expect([pub, ops]).toEqual([
        { ok: true, text: 'on Public, no peer: ?' },
        { ok: true, text: 'on #ops, no peer: ?' },
      ]);
    });
  });

  describe('replying to a message', () => {
    test('a DM reply sees the message, its sender, SNR, hops and the named relays it came through', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      const relays = repeaterChain(world, radio, alice, 2, DEFAULT_LINK);
      radio.knows(alice, ...relays);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'radio check' }).wait('10s'));
      const [dm] = app.dms(alice);

      const text = await render(
        app,
        '{{ sender_name }}|{{ sender_id }}|{{ message_body }}|{{ snr }}|{{ hops }}|{{ times_heard }}|{{ received_ago }}|' +
          '{{ paths | map: "hops" | first | map: "name" | join: " > " | default: "direct" }}|{{ channel }}',
        replyTo(dm.id),
      );

      // Heard from Alice through Relay2 then Relay1 (the radio's neighbour).
      expect(text).toBe(`Alice|${toHex(alice.publicKey)}|radio check|${DEFAULT_LINK.snr}|2|1|just now|Relay2 > Relay1|?`);
    });

    test('a direct DM reply reads zero hops and no relays', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'next door' }).wait('3s'));

      const text = await render(
        app,
        '{{ hops }} / {{ paths | map: "hops" | first | map: "short_id" | join: "," | default: "direct" }}',
        replyTo(app.dms(alice)[0].id),
      );

      expect(text).toBe('0 / direct');
    });

    test('received_ago counts from when the message arrived', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'ping' }).wait('3s'));
      const macro = await saveMacro(app, 'seen {{ received_ago }} ago');
      const id = app.dms(alice)[0].id;

      await app.advance(5 * 60_000);
      const later = await expand(app, macro, replyTo(id));
      await app.advance(2 * 3_600_000);
      const muchLater = await expand(app, macro, replyTo(id));

      expect([later, muchLater]).toEqual([
        { ok: true, text: 'seen 5m ago' },
        { ok: true, text: 'seen 2h ago' },
      ]);
    });

    test('a channel post heard over two routes reports both paths and times heard', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const relays = ['North', 'South'].map((name) => {
        const r = world.repeater({ name });
        world.link(alice, r, DEFAULT_LINK);
        world.link(r, radio, DEFAULT_LINK);
        return r;
      });
      radio.knows(...relays);
      const app = await connectApp(transport);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'diamond' }).wait('10s'));
      const [post] = app.channelMessages('Public');

      const text = await render(
        app,
        '{{ message_body }} x{{ times_heard }} via {{ paths | map: "hops" | map: "first" | map: "name" | sort | join: "+" }} ({{ hops }} hop)',
        replyTo(post.id),
      );

      expect(text).toBe('diamond x2 via North+South (1 hop)');
    });
  });

  describe('link metrics', () => {
    test('after a DM, macros using the link metrics expand, with the SNR the radio reported', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, alice, peerLink, replyLink, dmId } = await dmHeardSetup({ world, radio, transport });

      const peer = await expand(app, peerLink, contactKeyOf(alice));
      const reply = await expand(app, replyLink, replyTo(dmId));

      expect(app.dms(alice).map((m) => [m.id, m.body])).toEqual([[dmId, 'signal report?']]);
      expect(peer).toMatchObject({ ok: true });
      // Only the part that does not depend on the pinned gaps below.
      expect(reply).toEqual({ ok: true, text: expect.stringMatching(new RegExp(`, ${DEFAULT_LINK.snr} dB$`)) });
    });

    // NEEDS meshcore-ts (and coresense #33): the radio's contact record carries
    // no link metrics, so Contact.rssi / .snr are never assigned and peer_rssi /
    // peer_snr always expand to the placeholder — even right after a DM from
    // the contact arrived at -80 dBm / 8 dB. A user expects the contact's
    // last-heard link. Populating them means correlating the 0x88 RX-log push
    // (which carries the packet and its RSSI/SNR) onto the contact in the lib.
    // Setup checked by the passing test above.
    test.fails('peer RSSI and SNR are the contact’s last-heard link', async ({ world, radio, transport }) => {
      const { app, alice, peerLink } = await dmHeardSetup({ world, radio, transport });

      const peer = await expand(app, peerLink, contactKeyOf(alice));

      expect(peer).toEqual({ ok: true, text: `${DEFAULT_LINK.rssi} dBm / ${DEFAULT_LINK.snr} dB` });
    });

    // NEEDS meshcore-ts (and coresense #33): nothing writes Message.meta.rssi —
    // the V3 message frames carry SNR and two reserved bytes, no RSSI — so
    // `{{ rssi }}` always expands to the placeholder, though the replied-to
    // message arrived at -80 dBm. A user replying "copy, -80 dBm" expects the
    // RSSI of the message being replied to. The RSSI is on the 0x88 RX-log
    // push; the lib has to correlate it onto the message it carried. Setup
    // checked by the passing test above.
    test.fails('rssi is the RSSI of the message being replied to', async ({ world, radio, transport }) => {
      const { app, replyLink, dmId } = await dmHeardSetup({ world, radio, transport });

      const reply = await expand(app, replyLink, replyTo(dmId));

      expect(reply).toEqual({ ok: true, text: `${DEFAULT_LINK.rssi} dBm, ${DEFAULT_LINK.snr} dB` });
    });
  });

  describe('replying to a channel post', () => {
    test('reply macros expand against posts from a contact and from an unknown poster', async ({ world }) => {
      const { app, inChannel, knownPoster, unknownPoster, fromAlice, fromStranger } = await channelPostsSetup(world);

      const results = [
        await expand(app, inChannel, replyTo(fromAlice)),
        await expand(app, knownPoster, replyTo(fromAlice)),
        await expand(app, unknownPoster, replyTo(fromStranger)),
      ];

      const rows = (channel: string) => app.channelMessages(channel).map((m) => [m.id, m.body, m.fromPublicKeyHex]);
      expect([rows('#ops'), rows('Public')]).toEqual([
        [[fromAlice, 'anyone on?', 'name:Alice']],
        [[fromStranger, 'hello?', 'name:Stranger']],
      ]);
      // Alice is a contact (with a position); Stranger never advertised.
      expect(stateHolder().getContacts()).toEqual([expect.objectContaining({ name: 'Alice', gpsLat: ROUND_ROCK.lat })]);
      expect(results).toEqual([
        { ok: true, text: expect.stringMatching(/^here on /) },
        { ok: true, text: expect.stringMatching(/^@\[/) },
        { ok: true, text: expect.stringMatching(/^@\[/) },
      ]);
    });

    // BUG (coresense, src/main/macros/requestContext.ts): a reply render gets
    // only the message id (MessageQuickBar → expandMacroReply sends
    // { mode: 'reply', messageId }), and the context takes `channel` from
    // target.channelKey alone, so replying to a channel post expands
    // `{{ channel }}` to the placeholder. Right behaviour: derive the channel
    // from the replied-to message's key when it is a `ch:` key. Setup checked
    // by the passing test above.
    test.fails('a reply to a channel post knows which channel it is in', async ({ world }) => {
      const { app, inChannel, fromAlice } = await channelPostsSetup(world);

      const result = await expand(app, inChannel, replyTo(fromAlice));

      expect(result).toEqual({ ok: true, text: 'here on #ops' });
    });

    // BUG (coresense, src/main/macros/requestContext.ts + contextBuilder.ts):
    // a channel post's sender is stored as `name:<poster>` (channel posts carry
    // no key), and the reply context looks the sender up by public key only.
    // So on a reply to a channel post sender_name / peer_name are the
    // placeholder, sender_pos is unknown, and sender_id leaks the internal
    // `name:Alice` encoding. Right behaviour: take the poster's name from the
    // `name:` sender (shared/sender.ts parseSender) and resolve the contact by
    // exact name, as the channel People roster does — then sender_id is her
    // key and her advertised position is available. Setup checked by the
    // passing test above.
    test.fails('a reply to a channel post from a known contact resolves the poster', async ({ world }) => {
      const { app, alice, knownPoster, fromAlice } = await channelPostsSetup(world);

      const result = await expand(app, knownPoster, replyTo(fromAlice));

      expect(result).toEqual({ ok: true, text: `@[Alice] ${toHex(alice.publicKey)} 27.5 km` });
    });

    // Same bug as above, for a poster who has never advertised: there is no
    // contact, but the name is on the post. Right behaviour: sender_name is
    // the posted name and sender_id is the placeholder, not `name:Stranger`.
    test.fails('a reply to a channel post from an unknown poster still names them', async ({ world }) => {
      const { app, unknownPoster, fromStranger } = await channelPostsSetup(world);

      const result = await expand(app, unknownPoster, replyTo(fromStranger));

      expect(result).toEqual({ ok: true, text: '@[Stranger] (?)' });
    });
  });

  describe('sending an expansion', () => {
    test('an expanded macro sent to a contact arrives at the peer intact', async ({ world }) => {
      const radio = world.radio({ id: 'me', name: 'Hilltop', location: AUSTIN });
      const alice = world.companion({ name: 'Alice', location: ROUND_ROCK });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(radio.connectInProcess());
      const text = await render(
        app,
        '{{ peer_name }}, {{ my_name }} → you: {{ my_pos | distance: peer_pos | unit }} @ {{ my_pos | bearing: peer_pos }}',
        contactKeyOf(alice),
      );

      const sent = await app.send(keyOf(alice), text);
      await app.advance(10_000);

      expect(text).toBe('Alice, Hilltop → you: 27.5 km @ 13° NNE');
      expect(sent.status).toBe(200);
      expect(alice.messages.map((m) => m.text)).toEqual([text]);
      expect(app.dms(alice).map((m) => [m.body, m.state])).toEqual([[text, 'ack']]);
    });

    test('an expanded macro posted to a channel arrives at the peer intact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await app.addChannel('#ops');
      const text = await render(app, '{{ my_name }} on {{ channel }}: QRV, batt {{ my_battery_v }}V', {
        mode: 'send',
        channelKey: 'ch:#ops',
      });

      const sent = await app.send('ch:#ops', text);
      await app.advance(3_000);

      expect(text).toBe('Base on #ops: QRV, batt 4.1V');
      expect(sent.status).toBe(200);
      expect(alice.channelMessages.map((m) => [m.channel, m.message])).toEqual([['#ops', text]]);
    });

    test('a reply macro sent back to the DM’s sender arrives intact', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      const relays = repeaterChain(world, radio, alice, 2, DEFAULT_LINK);
      radio.knows(alice, ...relays);
      const app = await connectApp(transport);
      await world.play((s) => s.dm({ from: alice, text: 'radio check' }).wait('10s'));
      const text = await render(
        app,
        '"{{ message_body }}" heard {{ snr }} dB SNR via {{ paths | map: "hops" | first | map: "name" | join: " > " }}',
        replyTo(app.dms(alice)[0].id),
      );
      const draft = composeReply('Alice', text);

      const sent = await app.send(keyOf(alice), draft);
      await app.advance(15_000);

      expect(draft).toBe('@[Alice] "radio check" heard 8 dB SNR via Relay2 > Relay1');
      expect(sent.status).toBe(200);
      expect(alice.messages.map((m) => m.text)).toEqual([draft]);
    });

    // coresense #70: the composer lets a macro expansion put the draft over the
    // packet budget (typing is capped; an insertion is not) and shows it over;
    // the send path refuses it before recording a row or writing to the radio.
    // A channel's budget depends on our node name as the radio reports it.
    test('an expansion over the packet budget is refused, with the composer’s budget for the radio’s name', async ({
      world,
    }) => {
      // "Hilltop Base Station: " leaves 160 − 22 = 138 bytes for a channel post.
      const radio = world.radio({ id: 'me', name: 'Hilltop Base Station' });
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      radio.knows(alice);
      const app = await connectApp(radio.connectInProcess());
      const macro = await saveMacro(app, '{% for i in (1..7) %}{{ my_name }} {% endfor %}');
      const onChannel = await expand(app, macro, { mode: 'send', channelKey: 'ch:Public' });
      const text = onChannel.ok ? onChannel.text : '';
      const ownerName = stateHolder().getOwner()?.name;

      const posted = await app.send('ch:Public', text);
      const dmed = await app.send(keyOf(alice), text);
      await app.advance(10_000);

      expect(text).toBe('Hilltop Base Station '.repeat(7));
      // What the composer would show this draft against: over on the channel,
      // under in the DM.
      expect([messageTextBudget('ch:Public', ownerName), messageTextBudget(keyOf(alice), ownerName)]).toEqual([138, 158]);
      expect(posted).toEqual({
        status: 413,
        body: { error: 'message is 147 bytes; a channel post fits at most 138 bytes in one packet' },
      });
      expect(app.channelMessages('Public')).toEqual([]);
      expect(radio).not.toHaveReceivedCommand('SEND_CHANNEL_TXT_MSG');
      // The same 147 bytes fit a DM, and arrive whole.
      expect(dmed.status).toBe(200);
      expect(alice.messages.map((m) => m.text)).toEqual([text]);
    });

    // The expansion alone fits; the `@[Alice] ` mention the quick bar puts in
    // front of it does not, so the composer shows the draft over and the send
    // path refuses that same text.
    test('a reply quoting a long post goes over budget once mentioned, and is refused, not truncated', async ({
      world,
      radio,
      transport,
    }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      const long = 'x'.repeat(150);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: long }).wait('3s'));
      const text = await render(app, '{{ message_body }}', replyTo(app.channelMessages('Public')[0].id));
      const draft = composeReply('Alice', text);

      const sent = await app.send('ch:Public', draft);
      await app.advance(3_000);

      expect(text).toBe(long);
      expect(messageTextBudget('ch:Public', stateHolder().getOwner()?.name)).toBe(154);
      expect(draft).toBe(`@[Alice] ${long}`);
      expect(sent).toEqual({
        status: 413,
        body: { error: 'message is 159 bytes; a channel post fits at most 154 bytes in one packet' },
      });
      expect(app.channelMessages('Public').map((m) => m.body)).toEqual([long]);
      expect(alice.channelMessages).toEqual([]);
    });
  });
});
