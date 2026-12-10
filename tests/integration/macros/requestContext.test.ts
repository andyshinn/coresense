import { describe, expect, it } from 'vitest';
import { resolveSenderContact } from '../../../src/main/macros/requestContext';
import { resolveIdentity } from '../../../src/renderer/lib/identity';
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

  it('resolves a name two contacts share to the first, as the People roster does', () => {
    const otherAlice = contact('Alice', 'dd44');
    expect(resolveSenderContact('name:Alice', [alice, otherAlice])).toBe(alice);
    expect(resolveSenderContact('name:Alice', [otherAlice, alice])).toBe(otherAlice);
  });

  it('agrees with the People roster on who a channel poster is', () => {
    const contacts = [bob, alice, contact('Alice', 'dd44')];
    const roster = resolveIdentity('name:Alice', contacts, new Map());
    expect(resolveSenderContact('name:Alice', contacts)?.publicKeyHex).toBe(roster.pubkey);
  });

  it('never resolves self or an unidentified sender', () => {
    const named = [alice, contact('unknown', 'ee55')];
    expect(resolveSenderContact(null, named)).toBeNull();
    expect(resolveSenderContact('unknown', named)).toBeNull();
    expect(resolveSenderContact('', named)).toBeNull();
  });
});
