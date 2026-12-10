import { describe, expect, it } from 'vitest';
import { advertisedName, contactBlockRules, groupBlockRules } from '../../../../src/renderer/lib/blockRuleGroups';
import type { BlockRule } from '../../../../src/shared/types';

const PK = 'ab'.repeat(32);

function stored(id: string, over: Partial<BlockRule> = {}): BlockRule {
  return { id, type: 'pubkey', pattern: id, createdAt: 1, tsFrom: 0, enabled: true, matchCount: 0, ...over };
}

describe('contactBlockRules', () => {
  it('blocks a named contact by key and by exact name, linked as one group', () => {
    expect(contactBlockRules({ publicKeyHex: PK, name: 'Mallory' })).toEqual([
      { type: 'pubkey', pattern: PK, tsFrom: 0, enabled: true, groupId: `contact:${PK}` },
      { type: 'name', pattern: 'Mallory', tsFrom: 0, enabled: true, groupId: `contact:${PK}` },
    ]);
  });

  it('writes the key rule alone for a contact with no name', () => {
    for (const name of [undefined, '']) {
      expect(contactBlockRules({ publicKeyHex: PK, name }).map((r) => r.type)).toEqual(['pubkey']);
    }
  });
});

describe('groupBlockRules', () => {
  it('buckets by groupId in first-seen order; an ungrouped rule stands alone', () => {
    const rules = [
      stored('a', { groupId: 'g1' }),
      stored('b'),
      stored('c', { groupId: 'g2' }),
      stored('d', { groupId: 'g1' }),
      stored('e'),
    ];

    expect(groupBlockRules(rules).map((g) => g.map((r) => r.id))).toEqual([['a', 'd'], ['b'], ['c'], ['e']]);
  });
});

describe('advertisedName', () => {
  it('drops the pool’s key-prefix label for a nameless node', () => {
    expect(advertisedName({ publicKeyHex: PK, name: PK.slice(0, 12) })).toBeUndefined();
    expect(advertisedName({ publicKeyHex: PK, name: '' })).toBeUndefined();
    expect(advertisedName(undefined)).toBeUndefined();
    expect(advertisedName({ publicKeyHex: PK, name: 'Mallory' })).toBe('Mallory');
  });
});
