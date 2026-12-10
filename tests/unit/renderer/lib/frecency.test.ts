import { describe, expect, it } from 'vitest';
import {
  canonicalEmoji,
  canonicalEmojiUsage,
  EMOJI_SEED,
  recordUsage,
  score,
  topIds,
} from '../../../../src/renderer/lib/frecency';
import type { UsageMap } from '../../../../src/shared/types';

const NOW = 1_000_000_000_000;
const DAY = 86_400_000;

describe('score', () => {
  it('rewards higher count and more recent use', () => {
    const recent = score({ count: 3, lastUsedMs: NOW }, NOW);
    const old = score({ count: 3, lastUsedMs: NOW - 30 * DAY }, NOW);
    expect(recent).toBeGreaterThan(old);
    const more = score({ count: 10, lastUsedMs: NOW }, NOW);
    expect(more).toBeGreaterThan(recent);
  });

  it('scores an absent entry as 0 so unranked ids sort last', () => {
    expect(score(undefined, NOW)).toBe(0);
    expect(score({ count: 1, lastUsedMs: NOW - 365 * DAY }, NOW)).toBeGreaterThan(0);
  });
});

describe('topIds', () => {
  it('returns empty usage as the seed, capped to n', () => {
    expect(topIds({}, NOW, 5, EMOJI_SEED)).toEqual(EMOJI_SEED.slice(0, 5));
  });

  it('orders used ids by frecency, then backfills from the seed without dupes', () => {
    const usage: UsageMap = {
      '🔥': { count: 5, lastUsedMs: NOW },
      '👍': { count: 1, lastUsedMs: NOW - 10 * DAY },
    };
    const top = topIds(usage, NOW, 5, EMOJI_SEED);
    expect(top[0]).toBe('🔥'); // highest frecency first
    expect(top).toContain('👍');
    expect(new Set(top).size).toBe(top.length); // no duplicates
    expect(top).toHaveLength(5);
  });
});

describe('recordUsage', () => {
  it('increments count and updates the timestamp immutably', () => {
    const before: UsageMap = { '👍': { count: 2, lastUsedMs: NOW - DAY } };
    const after = recordUsage(before, '👍', NOW);
    expect(after['👍']).toEqual({ count: 3, lastUsedMs: NOW });
    expect(before['👍'].count).toBe(2); // original untouched
  });

  it('creates a new entry for a first-seen id', () => {
    expect(recordUsage({}, '📡', NOW)['📡']).toEqual({ count: 1, lastUsedMs: NOW });
  });
});

describe('canonicalEmoji (emojibase-data 18 FE0F change)', () => {
  it('drops a redundant FE0F after an emoji-presentation code point', () => {
    expect(canonicalEmoji('\u{1F44D}\uFE0F')).toBe('\u{1F44D}'); // 👍️ → 👍
    expect(canonicalEmoji('\u231A\uFE0F')).toBe('\u231A'); // ⌚️ → ⌚
  });

  it('keeps FE0F where it is required for emoji presentation', () => {
    expect(canonicalEmoji('\u2764\uFE0F')).toBe('\u2764\uFE0F'); // ❤️
    expect(canonicalEmoji('#\uFE0F\u20E3')).toBe('#\uFE0F\u20E3'); // #️⃣
    expect(canonicalEmoji('\u{1F3F3}\uFE0F\u200D\u{1F308}')).toBe('\u{1F3F3}\uFE0F\u200D\u{1F308}'); // 🏳️‍🌈
  });

  it('every seed emoji is already canonical', () => {
    for (const e of EMOJI_SEED) expect(canonicalEmoji(e)).toBe(e);
  });
});

describe('canonicalEmojiUsage', () => {
  it('returns the same map when every key is canonical', () => {
    const usage: UsageMap = { '\u{1F44D}': { count: 1, lastUsedMs: NOW } };
    expect(canonicalEmojiUsage(usage)).toBe(usage);
  });

  it('merges a v17 FE0F key into its canonical form (counts add, latest use wins)', () => {
    const usage: UsageMap = {
      '\u{1F44D}\uFE0F': { count: 3, lastUsedMs: NOW - DAY },
      '\u{1F44D}': { count: 2, lastUsedMs: NOW },
    };
    expect(canonicalEmojiUsage(usage)).toEqual({ '\u{1F44D}': { count: 5, lastUsedMs: NOW } });
  });

  it('does not read inherited props for keys like constructor / __proto__', () => {
    const usage: UsageMap = JSON.parse(
      '{"constructor":{"count":2,"lastUsedMs":10},"__proto__":{"count":1,"lastUsedMs":5},"\\ud83d\\udc4d\\ufe0f":{"count":3,"lastUsedMs":7}}',
    );
    const merged = canonicalEmojiUsage(usage);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(merged, 'constructor')?.value).toEqual({ count: 2, lastUsedMs: 10 });
    expect(Object.getOwnPropertyDescriptor(merged, '__proto__')?.value).toEqual({ count: 1, lastUsedMs: 5 });
    expect(merged['\u{1F44D}']).toEqual({ count: 3, lastUsedMs: 7 });
  });

  it('keeps topIds from showing 👍 twice when history holds the old form', () => {
    const usage: UsageMap = { '\u{1F44D}\uFE0F': { count: 9, lastUsedMs: NOW } };
    const ids = topIds(canonicalEmojiUsage(usage), NOW, 5, EMOJI_SEED);
    expect(ids.filter((e) => e === '\u{1F44D}')).toHaveLength(1);
    expect(ids.some((e) => e.includes('\u{1F44D}\uFE0F'))).toBe(false);
  });
});
