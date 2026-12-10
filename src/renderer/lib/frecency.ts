import { DAY_MS } from '../../shared/time';
import type { UsageEntry, UsageMap } from '../../shared/types';

/** Curated, airtime-aware seed shown before the user has any history. */
export const EMOJI_SEED: readonly string[] = ['👍', '✅', '📡', '🔋', '😂', '❤️'];

const HALF_LIFE_MS = 14 * DAY_MS; // recency weight halves every ~2 weeks

/** Frecency: usage count decayed by how long ago it was last used. An absent
 *  entry scores 0, so never-used ids rank below every used one. */
export function score(entry: UsageEntry | undefined, nowMs: number): number {
  if (!entry) return 0;
  const ageMs = Math.max(0, nowMs - entry.lastUsedMs);
  const recency = 2 ** (-ageMs / HALF_LIFE_MS); // 1 now → 0.5 at one half-life
  return entry.count * recency;
}

/** Top-N ids by frecency, backfilled from `seed` (deduped) to always yield N. */
export function topIds(usage: UsageMap, nowMs: number, n: number, seed: readonly string[]): string[] {
  const ranked = Object.keys(usage).sort((a, b) => score(usage[b], nowMs) - score(usage[a], nowMs));
  const out: string[] = [];
  for (const e of ranked) {
    if (out.length >= n) break;
    if (!out.includes(e)) out.push(e);
  }
  for (const e of seed) {
    if (out.length >= n) break;
    if (!out.includes(e)) out.push(e);
  }
  return out.slice(0, n);
}

// emojibase-data 18 dropped the redundant FE0F from emoji that already default
// to emoji presentation (👍️ → 👍, ⌚️ → ⌚). Usage recorded from the v17 picker,
// or synced from a client still on it, keys the old form; stripping FE0F after
// an Emoji_Presentation code point maps all 152 changed emoji onto v18's form
// and leaves every other emoji (❤️, #️⃣) as-is.
const REDUNDANT_VS16 = /(\p{Emoji_Presentation})\uFE0F/gu;

/** The canonical (emojibase 18, fully-qualified) form of an emoji string. */
export function canonicalEmoji(emoji: string): string {
  return emoji.replace(REDUNDANT_VS16, '$1');
}

/** Merge emoji usage entries that differ only by a redundant FE0F: counts add,
 *  the latest use wins. Returns `usage` itself when nothing needs merging. */
export function canonicalEmojiUsage(usage: UsageMap): UsageMap {
  if (Object.keys(usage).every((e) => canonicalEmoji(e) === e)) return usage;
  // A Map, not `{}`: synced keys are arbitrary strings, and a plain object
  // would read inherited props for keys like `constructor` / `__proto__`.
  const out = new Map<string, UsageMap[string]>();
  for (const [e, entry] of Object.entries(usage)) {
    const key = canonicalEmoji(e);
    const prev = out.get(key);
    out.set(
      key,
      prev ? { count: prev.count + entry.count, lastUsedMs: Math.max(prev.lastUsedMs, entry.lastUsedMs) } : entry,
    );
  }
  return Object.fromEntries(out);
}

/** Immutably bump an id's count and last-used timestamp. */
export function recordUsage(usage: UsageMap, id: string, nowMs: number): UsageMap {
  const prev = usage[id];
  return { ...usage, [id]: { count: (prev?.count ?? 0) + 1, lastUsedMs: nowMs } };
}
