// tests/unit/main/macros/contextBuilder.test.ts
import { describe, expect, it } from 'vitest';
import { buildReplyContext, buildSendContext } from '../../../../src/main/macros/contextBuilder';
import { createMacroEngine } from '../../../../src/shared/macros/engine';
import { renderTemplate } from '../../../../src/shared/macros/render';
import type { Contact, DeviceIdentity, DeviceInfo, Message, Owner } from '../../../../src/shared/types';

const owner: Owner = { name: 'N0CALL', publicKeyHex: 'aabbccdd', publicKeyShort: 'aabbccdd' };
const deviceInfo = { batteryMv: 4100 } as DeviceInfo;
const deviceIdentity = { lat: 37.7749, lon: -122.4194 } as DeviceIdentity;
const self = { owner, deviceInfo, deviceIdentity };

// Shaped like a contact @andyshinn/meshcore-ts actually emits: key, pubkey,
// name, kind, lastSeenMs (from last_advert), hops (from out_path_len), favourite
// (flags bit 0), the out-path pair and the advert's GPS fix — and NO rssi/snr,
// because no frame the radio sends carries them. It used to set rssi: -80 /
// snr: 7, which is a contact that has never existed on any mesh and which hid
// the fact that {{ peer_rssi }} and {{ peer_snr }} are dead.
const alice: Contact = {
  key: 'c:alice',
  publicKeyHex: 'alicepk',
  name: 'Alice',
  kind: 'chat',
  lastSeenMs: 1700000000000,
  hops: 1,
  favourite: false,
  gpsLat: 37.8,
  gpsLon: -122.27,
};

describe('buildSendContext', () => {
  it('maps self + peer for a DM and leaves reply fields empty', () => {
    const ctx = buildSendContext({ self, peerContact: alice, channelName: null });
    expect(ctx.my_callsign).toBe('N0CALL');
    expect(ctx.my_pos).toEqual({ lat: 37.7749, lon: -122.4194 });
    expect(ctx.my_battery_v).toBeCloseTo(4.1, 3);
    expect(ctx.peer_name).toBe('Alice');
    expect(ctx.peer_pos).toEqual({ lat: 37.8, lon: -122.27 });
    expect(ctx.message_body).toBeNull();
    expect(ctx.paths).toEqual([]);
  });

  it('nulls peer for a channel broadcast', () => {
    const ctx = buildSendContext({ self, peerContact: null, channelName: 'General' });
    expect(ctx.channel).toBe('General');
    expect(ctx.peer_name).toBeNull();
    expect(ctx.peer_pos).toBeNull();
  });

  it('nulls my_pos when device position is absent', () => {
    const ctx = buildSendContext({
      self: { owner, deviceInfo, deviceIdentity: { lat: null, lon: null } as DeviceIdentity },
      peerContact: null,
      channelName: null,
    });
    expect(ctx.my_pos).toBeNull();
  });
});

describe('buildReplyContext', () => {
  const pathHops = [
    { kind: 'origin' as const, shortId: 'aa', name: 'Alice', pk: 'alicepk' },
    { kind: 'hop' as const, shortId: 'a1', name: null, pk: null },
    { kind: 'hop' as const, shortId: '37', name: null, pk: null },
    { kind: 'sink' as const, shortId: 'bb', name: 'Me', pk: 'aabbccdd' },
  ];

  const message: Message = {
    id: 'm1',
    key: 'ch:General',
    fromPublicKeyHex: 'alicepk',
    body: 'hi',
    ts: 1700000000000,
    state: 'received',
    meta: {
      rssi: -95,
      snr: 5.5,
      hops: 2,
      timesHeard: 3,
      paths: [{ id: 'p1', hashMode: 1, finalSnr: 6, hops: pathHops }],
    },
  };

  const directMessage: Message = {
    ...message,
    meta: {
      ...message.meta,
      paths: [{ id: 'p2', hashMode: 1, finalSnr: 6, hops: [pathHops[0], pathHops[3]] }],
    },
  };

  const repeater = (name: string, publicKeyHex: string): Contact => ({
    key: `c:${publicKeyHex}`,
    publicKeyHex,
    name,
    kind: 'repeater',
  });

  const reply = (over: { message?: Message; repeaters?: Contact[] } = {}) =>
    buildReplyContext({
      self,
      message: over.message ?? message,
      senderContact: alice,
      channelName: 'General',
      repeaters: over.repeaters ?? [],
      now: 1700000300000,
    });

  it('maps message signal, sender, and peer-from-sender on a channel', () => {
    const ctx = reply();
    expect(ctx.message_body).toBe('hi');
    expect(ctx.rssi).toBe(-95);
    expect(ctx.times_heard).toBe(3);
    expect(ctx.sender_name).toBe('Alice');
    expect(ctx.sender_id).toBe('alicepk');
    expect(ctx.peer_name).toBe('Alice'); // peer resolved from the sender, even on a channel
    expect(ctx.received_ago).toBe('5m');
    expect(ctx.paths).toHaveLength(1);
    expect(ctx.paths[0].final_snr).toBe(6);
  });

  describe('the sender of a channel post (`name:<poster>`, no key)', () => {
    const post: Message = { ...message, fromPublicKeyHex: 'name:Alice' };
    const replyTo = (m: Message, senderContact: Contact | null) =>
      buildReplyContext({ self, message: m, senderContact, channelName: 'General', repeaters: [] });

    it('takes name, id and position from the resolved contact', () => {
      const ctx = replyTo(post, alice);
      expect([ctx.sender_name, ctx.sender_id, ctx.sender_pos]).toEqual(['Alice', 'alicepk', { lat: 37.8, lon: -122.27 }]);
      expect(ctx.peer_name).toBe('Alice');
    });

    it('still names a poster who is not a contact, and never leaks the name: form as an id', () => {
      const ctx = replyTo(post, null);
      expect([ctx.sender_name, ctx.sender_id, ctx.sender_pos, ctx.peer_name]).toEqual(['Alice', null, null, null]);
    });
  });

  it('has no sender name or id for an unidentified sender, or for our own message', () => {
    for (const fromPublicKeyHex of ['unknown', undefined]) {
      const ctx = buildReplyContext({
        self,
        message: { ...message, fromPublicKeyHex },
        senderContact: null,
        channelName: null,
        repeaters: [],
      });
      expect([ctx.sender_name, ctx.sender_id]).toEqual([null, null]);
    }
  });

  it('keeps a DM sender key as the id when the sender is not a contact', () => {
    const ctx = buildReplyContext({ self, message, senderContact: null, channelName: null, repeaters: [] });
    expect([ctx.sender_name, ctx.sender_id]).toEqual([null, 'alicepk']);
  });

  it('exposes only relay hops in hops, and the full timeline in all_hops', () => {
    const ctx = reply();
    expect(ctx.paths[0].hops.map((h) => h.short_id)).toEqual(['a1', '37']);
    expect(ctx.paths[0].hops.every((h) => h.kind === 'hop')).toBe(true);
    expect(ctx.paths[0].all_hops.map((h) => h.short_id)).toEqual(['aa', 'a1', '37', 'bb']);
    expect(ctx.paths[0].all_hops.map((h) => h.name)).toEqual(['Alice', null, null, 'Me']);
  });

  it('reports length as the relay count, not the timeline length', () => {
    expect(reply().paths[0].length).toBe(2);
  });

  // Regression: {{ hops }} rendered `?` on every real message. The fixture
  // above sets BOTH meta.hops and meta.paths, so it could not catch it — the
  // transport only ever emits the paths half.
  describe('hops (derived from paths, not the dead meta.hops scalar)', () => {
    const libShaped: Message = {
      ...message,
      meta: { snr: 5.5, paths: [{ id: 'p1', hashMode: 1, finalSnr: 6, hops: pathHops }] },
    };

    it('derives the hop count from the first path when meta.hops is absent', () => {
      expect(reply({ message: libShaped }).hops).toBe(2);
    });

    it('agrees with the path length it ships alongside', () => {
      const ctx = reply({ message: libShaped });
      expect(ctx.hops).toBe(ctx.paths[0].length);
    });

    it('reports 0 — not null — for a direct path, so it never renders as "?"', () => {
      const direct: Message = {
        ...message,
        meta: { snr: 5.5, paths: [{ id: 'p2', hashMode: 1, finalSnr: 6, hops: [pathHops[0], pathHops[3]] }] },
      };
      expect(reply({ message: direct }).hops).toBe(0);
    });

    it('is null for a DM, which carries no path observation', () => {
      expect(reply({ message: { ...message, meta: { snr: 5.5 } } }).hops).toBeNull();
    });

    it('still honours a stored meta.hops when no paths are present', () => {
      expect(reply({ message: { ...message, meta: { hops: 3 } } }).hops).toBe(3);
    });

    // #59: a message we sent has no hop count — its paths are relay echoes.
    // The echoes themselves stay in `paths` (they are real observations).
    it('is null for a message we sent, while its relay echoes stay in paths', () => {
      const sent: Message = {
        ...libShaped,
        fromPublicKeyHex: undefined,
        state: 'heard',
        meta: { ...libShaped.meta, hops: 2 },
      };
      const ctx = reply({ message: sent });
      expect(ctx.hops).toBeNull();
      expect(ctx.paths).toHaveLength(1);
      expect(ctx.paths[0].hash_mode).toBe(1);
    });
  });

  it('reports length 0 and empty hops for a direct path', () => {
    const ctx = reply({ message: directMessage });
    expect(ctx.paths[0].length).toBe(0);
    expect(ctx.paths[0].hops).toEqual([]);
    expect(ctx.paths[0].all_hops).toHaveLength(2);
  });

  it('resolves a relay hop name and pk from an unambiguous repeater match', () => {
    const ctx = reply({ repeaters: [repeater('Tarrytown East Solar', 'a137f2aa')] });
    expect(ctx.paths[0].hops[0]).toMatchObject({
      short_id: 'a1',
      name: 'Tarrytown East Solar',
      pk: 'a137f2aa',
    });
    expect(ctx.paths[0].hops[1]).toMatchObject({ short_id: '37', name: null, pk: null });
  });

  it('leaves name and pk null when two repeaters share the prefix', () => {
    const ctx = reply({ repeaters: [repeater('One', 'a137f2aa'), repeater('Two', 'a1ff0000')] });
    expect(ctx.paths[0].hops[0]).toMatchObject({ name: null, pk: null });
  });

  it('ignores a non-repeater contact whose pubkey matches the prefix', () => {
    // A phone must never be named as a mesh relay. resolveHop guards on kind
    // itself, so this holds even if a caller forgets to pre-filter.
    const phone: Contact = { key: 'c:a1cafe', publicKeyHex: 'a1cafe22', name: 'Bob (phone)', kind: 'chat' };
    expect(reply({ repeaters: [phone] }).paths[0].hops[0]).toMatchObject({ name: null, pk: null });
  });

  it('does not let a non-repeater manufacture ambiguity', () => {
    // The Path viewer resolves against repeaters only; a chat contact sharing
    // the prefix must not blank out a name the viewer shows confidently.
    const phone: Contact = { key: 'c:a1cafe', publicKeyHex: 'a1cafe22', name: 'Bob (phone)', kind: 'chat' };
    const ctx = reply({ repeaters: [repeater('Tarrytown East Solar', 'a137f2aa'), phone] });
    expect(ctx.paths[0].hops[0].name).toBe('Tarrytown East Solar');
  });

  it('leaves name and pk null for an empty short_id', () => {
    const blank: Message = {
      ...message,
      meta: {
        ...message.meta,
        paths: [{ id: 'p3', hashMode: 1, finalSnr: 6, hops: [{ kind: 'hop', shortId: '', name: null, pk: null }] }],
      },
    };
    const ctx = reply({ message: blank, repeaters: [repeater('Only', 'deadbeef')] });
    expect(ctx.paths[0].hops[0]).toMatchObject({ name: null, pk: null });
  });

  it('origin and sink never carry a resolved pk', () => {
    const ctx = reply({ repeaters: [repeater('Tarrytown', 'a137f2aa')] });
    const ends = ctx.paths[0].all_hops.filter((h) => h.kind !== 'hop');
    expect(ends.map((h) => h.pk)).toEqual([null, null]);
  });
});

// Regression: `{{ peer_rssi }}` and `{{ peer_snr }}` were documented with no
// caveat and previewed as -80 / 7, while every real send transmitted "?". They
// read Contact.rssi / Contact.snr, which nothing writes — the contact record the
// radio sends stops at gps/lastmod, so the library never has a value to put
// there. Asserted against the library-shaped `alice` above, NOT a fixture that
// sets the dead fields; that is precisely how the `{{ hops }}` bug in #32 and
// the `{{ rssi }}` one in #33 both survived their own tests.
describe('peer_rssi / peer_snr (dead — no frame carries a contact link metric)', () => {
  const engine = createMacroEngine({ defaultDistanceUnit: 'metric' });
  const render = (t: string, ctx: object) => renderTemplate(engine, t, ctx);

  const message: Message = {
    id: 'm1',
    key: 'c:alicepk',
    fromPublicKeyHex: 'alicepk',
    body: 'hi',
    ts: 1700000000000,
    state: 'received',
    meta: { snr: 5.5 },
  };

  const send = () => buildSendContext({ self, peerContact: alice, channelName: null });
  const reply = () =>
    buildReplyContext({ self, message, senderContact: alice, channelName: null, repeaters: [], now: message.ts });

  it('resolves both to null on a new send', () => {
    const ctx = send();
    expect(ctx.peer_rssi).toBeNull();
    expect(ctx.peer_snr).toBeNull();
  });

  it('resolves both to null on a reply, where the peer is the message sender', () => {
    const ctx = reply();
    expect(ctx.peer_name).toBe('Alice'); // the contact itself resolved fine
    expect(ctx.peer_rssi).toBeNull();
    expect(ctx.peer_snr).toBeNull();
  });

  it('renders the ? placeholder, which is what a macro built on them transmits', () => {
    for (const ctx of [send(), reply()]) {
      expect(render('Heard you at {{ peer_rssi }}dBm', ctx)).toEqual({ ok: true, text: 'Heard you at ?dBm' });
      expect(render('{{ peer_snr }}dB', ctx)).toEqual({ ok: true, text: '?dB' });
    }
  });

  it('leaves the peer fields that ARE populated alone', () => {
    const ctx = send();
    expect(ctx.peer_hops).toBe(1); // derived by the lib from out_path_len
    expect(ctx.peer_last_seen).toBe(1700000000000);
    expect(ctx.peer_pos).toEqual({ lat: 37.8, lon: -122.27 });
  });

  it('still resolves the message-level snr on a reply — the working substitute', () => {
    expect(reply().snr).toBe(5.5);
    expect(render('{{ snr }}dB', reply())).toEqual({ ok: true, text: '5.5dB' });
  });
});
