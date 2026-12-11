import { describe, expect, it } from 'vitest';
import { firstPathStats, relayHopCount } from '../../../src/shared/messagePath';
import type { Message, MessageHop } from '../../../src/shared/types';

const msg = (meta: Message['meta']): Message => ({
  id: '1',
  key: 'ch:x',
  fromPublicKeyHex: 'name:nodey',
  body: 'hi',
  ts: 0,
  state: 'received',
  meta,
});

const hop = (kind: MessageHop['kind'], shortId = 'xx'): MessageHop => ({ kind, shortId });

describe('firstPathStats', () => {
  it('counts only kind==="hop" entries from the first path', () => {
    const m = msg({
      paths: [
        {
          id: 'p',
          hashMode: 1,
          finalSnr: 0,
          hops: [hop('origin'), hop('hop'), hop('hop'), hop('sink')],
        },
      ],
    });
    expect(firstPathStats(m)).toEqual({ hops: 2, hashMode: 1 });
  });

  it('uses only the FIRST path when several are present', () => {
    const m = msg({
      paths: [
        { id: 'p1', hashMode: 2, finalSnr: 0, hops: [hop('hop')] },
        { id: 'p2', hashMode: 3, finalSnr: 0, hops: [hop('hop'), hop('hop')] },
      ],
    });
    expect(firstPathStats(m)).toEqual({ hops: 1, hashMode: 2 });
  });

  it('falls back to meta.hops with null hashMode when no paths', () => {
    expect(firstPathStats(msg({ hops: 3 }))).toEqual({ hops: 3, hashMode: null });
  });

  it('returns nulls when meta is absent', () => {
    expect(firstPathStats(msg(undefined))).toEqual({ hops: null, hashMode: null });
  });

  it('returns 0 hops for a direct (origin→sink only) first path', () => {
    const m = msg({
      paths: [{ id: 'p', hashMode: 1, finalSnr: 0, hops: [hop('origin'), hop('sink')] }],
    });
    expect(firstPathStats(m)).toEqual({ hops: 0, hashMode: 1 });
  });

  // What the transport layer actually hands us for a channel message: snr plus
  // paths, and no `hops` scalar at all. The chip has always read this shape
  // correctly; {{ hops }} did not, which is the bug this module exists to close.
  it('derives hops from paths for the library-shaped meta (snr + paths, no hops)', () => {
    const m = msg({
      snr: 5.5,
      paths: [{ id: 'p', hashMode: 1, finalSnr: 6, hops: [hop('origin'), hop('hop'), hop('hop'), hop('sink')] }],
    });
    expect(firstPathStats(m).hops).toBe(2);
  });

  // The DM shape: snr only. Nothing to derive, so null is the honest answer.
  it('returns null hops for the library-shaped DM meta (snr only)', () => {
    expect(firstPathStats(msg({ snr: 5.5 })).hops).toBeNull();
  });

  // #59: a message we sent has no meaningful hop count. Its `meta.paths` are
  // relay echoes (how far a repeater's rebroadcast travelled back to us), not
  // the route the message took to anyone, so the count is suppressed. The
  // hash mode is still a true property of the echo and is kept.
  describe('self-sent messages (#59)', () => {
    const sent = (meta: Message['meta']): Message => ({ ...msg(meta), fromPublicKeyHex: undefined, state: 'heard' });

    it('reports no hop count for a sent message with relay echoes, but keeps the hash mode', () => {
      const m = sent({
        paths: [{ id: 'p', hashMode: 2, finalSnr: 0, hops: [hop('origin'), hop('hop'), hop('hop'), hop('sink')] }],
      });
      expect(firstPathStats(m)).toEqual({ hops: null, hashMode: 2 });
    });

    it('ignores a bare meta.hops on a sent message', () => {
      expect(firstPathStats(sent({ hops: 3 }))).toEqual({ hops: null, hashMode: null });
    });

    it('treats a null sender (the stored self encoding) as self too', () => {
      const m = { ...sent({ hops: 3 }), fromPublicKeyHex: null as unknown as undefined };
      expect(firstPathStats(m).hops).toBeNull();
    });
  });
});

describe('relayHopCount', () => {
  it('counts intermediate relays, excluding origin and sink', () => {
    expect(relayHopCount({ id: 'p', hashMode: 1, finalSnr: 0, hops: [hop('origin'), hop('hop'), hop('sink')] })).toBe(1);
  });

  it('is 0 for a direct path', () => {
    expect(relayHopCount({ id: 'p', hashMode: 1, finalSnr: 0, hops: [hop('origin'), hop('sink')] })).toBe(0);
  });

  it('is 0 for an empty hop list', () => {
    expect(relayHopCount({ id: 'p', hashMode: 1, finalSnr: 0, hops: [] })).toBe(0);
  });
});
