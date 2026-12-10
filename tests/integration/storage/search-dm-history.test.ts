import type { Models } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { messagesStore } from '../../../src/main/storage/messages';
import { rebuildConversationsIndex, searchMessages } from '../../../src/main/storage/search';
import type { Contact } from '../../../src/shared/types';

// "Remove from radio" keeps a contact's DMs, and the node stays in the
// discovered pool. Its name must still find those DMs, though it is no longer
// a contact (and so not a conversation hit).

const CTX = { contacts: [], blockRules: [], regexCache: new Map() };
const ALICE = 'a1'.repeat(32);
const BOB = 'b0'.repeat(32);

function discover(pubkey: string, name: string): void {
  const record = {
    publicKeyHex: pubkey,
    name,
    type: 1,
    flags: 0,
    outPathLen: 0xff,
    outPathHex: '',
    lastAdvertUnix: 1_700_000_000,
    gpsLat: 0,
    gpsLon: 0,
    lastmod: 1,
  } as Models.ContactRecord;
  discoveredStore.upsert(record, { onRadio: false, nowMs: 1_750_000_000_000, heardLive: false });
}

function dm(pubkey: string, id: string, body: string): void {
  messagesStore.insert({ id, key: `c:${pubkey}`, fromPublicKeyHex: pubkey, body, ts: 1_700_000_000_000, state: 'received' });
}

const contact = (pubkey: string, name: string): Contact => ({
  key: `c:${pubkey}`,
  publicKeyHex: pubkey,
  name,
  kind: 'chat',
});

const search = (query: string) => searchMessages({ query, sort: 'recency' }, CTX);

describe('search — DMs of a removed contact', () => {
  it('finds them by name and by key prefix, without a conversation hit', () => {
    discover(ALICE, 'Alice');
    dm(ALICE, 'm1', 'keep this thread');
    rebuildConversationsIndex({ channels: [], contacts: [] });

    const byName = search('Alice');
    expect(byName.messages.map((m) => m.id)).toEqual(['m1']);
    expect(byName.conversations).toEqual([]);
    expect(byName.total.conversations).toBe(0);
    expect(search(ALICE.slice(0, 8)).messages.map((m) => m.id)).toEqual(['m1']);
  });

  it('leaves out a discovered node with no DMs, and does not double a current contact', () => {
    discover(ALICE, 'Alice');
    discover(BOB, 'Bob');
    dm(BOB, 'm2', 'hello');
    rebuildConversationsIndex({ channels: [], contacts: [contact(BOB, 'Bob')] });

    expect(search('Alice').messages).toEqual([]);
    const bob = search('Bob');
    expect(bob.conversations.map((c) => [c.kind, c.key])).toEqual([['contact', `c:${BOB}`]]);
    expect(bob.messages.map((m) => m.id)).toEqual(['m2']);
  });

  it('drops out once its history is cleared', () => {
    discover(ALICE, 'Alice');
    dm(ALICE, 'm1', 'gone soon');
    messagesStore.removeConversation(`c:${ALICE}`);
    rebuildConversationsIndex({ channels: [], contacts: [] });

    expect(search('Alice').messages).toEqual([]);
  });

  // Hidden rows get their own budget: 60 better-scoring removed contacts must
  // not push a current contact out of the (50-row) visible results.
  it('does not crowd visible contacts out of the results', () => {
    for (let i = 0; i < 60; i++) {
      const pk = i.toString(16).padStart(2, '0').repeat(32);
      discover(pk, 'Zed');
      dm(pk, `z${i}`, 'hi');
    }
    rebuildConversationsIndex({ channels: [], contacts: [contact(BOB, 'Zed Bob Smith')] });

    const res = searchMessages({ query: 'Zed', sort: 'recency', categories: ['contact'] }, CTX);
    expect(res.conversations.map((c) => c.key)).toEqual([`c:${BOB}`]);
  });
});
