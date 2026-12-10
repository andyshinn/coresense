import { describe, expect, it } from 'vitest';
import { resolveSenderContact } from '../../../src/main/macros/requestContext';
import type { Contact } from '../../../src/shared/types';

const contact = (name: string, publicKeyHex: string): Contact => ({
  key: `c:${publicKeyHex}`,
  publicKeyHex,
  name,
  kind: 'chat',
});

describe('resolveSenderContact', () => {
  const alice = contact('Alice', 'aa11');
  const bob = contact('Bob', 'bb22');

  it('resolves a DM sender by public key', () => {
    expect(resolveSenderContact('bb22', [alice, bob])).toBe(bob);
    expect(resolveSenderContact('cc33', [alice, bob])).toBeNull();
  });

  it('resolves a channel poster by exact name', () => {
    expect(resolveSenderContact('name:Alice', [alice, bob])).toBe(alice);
    expect(resolveSenderContact('name:alice', [alice, bob])).toBeNull();
    expect(resolveSenderContact('name:Stranger', [alice, bob])).toBeNull();
  });

  it('leaves a name two contacts share unresolved rather than guess', () => {
    expect(resolveSenderContact('name:Alice', [alice, contact('Alice', 'dd44')])).toBeNull();
  });

  it('never resolves self or an unidentified sender', () => {
    const named = [alice, contact('unknown', 'ee55')];
    expect(resolveSenderContact(null, named)).toBeNull();
    expect(resolveSenderContact('unknown', named)).toBeNull();
    expect(resolveSenderContact('', named)).toBeNull();
  });
});
