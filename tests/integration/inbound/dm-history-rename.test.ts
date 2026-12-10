import type { Models } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { ingestObservedContact } from '../../../src/main/state/contactSync';
import { stateHolder } from '../../../src/main/state/holder';
import { messagesStore } from '../../../src/main/storage/messages';
import { searchMessages } from '../../../src/main/storage/search';
import { testRoutes } from '../../support/api';

// A removed contact with kept DMs is indexed under its discovered-pool name;
// renaming or clearing that row must reach the search index.

const PK = 'a1'.repeat(32);
const CTX = { contacts: [], blockRules: [], regexCache: new Map() };

const record = (name: string) =>
  ({
    publicKeyHex: PK,
    name,
    type: 1,
    flags: 0,
    outPathLen: 0xff,
    outPathHex: '',
    lastAdvertUnix: 1_700_000_000,
    gpsLat: 0,
    gpsLon: 0,
    lastmod: 1,
  }) as Models.ContactRecord;

const dmsFor = (query: string) => searchMessages({ query, sort: 'recency' }, CTX).messages.map((m) => m.id);

async function setup() {
  stateHolder().setContacts([]);
  ingestObservedContact(record('Alice'), 'advert');
  messagesStore.insert({ id: 'm1', key: `c:${PK}`, fromPublicKeyHex: PK, body: 'kept', ts: 1, state: 'received' });
  await stateHolder().flushPersistence();
  stateHolder().invalidateConversationsIndex();
  await stateHolder().flushPersistence();
  expect(dmsFor('Alice')).toEqual(['m1']);
}

describe('dm-history index follows the discovered pool', () => {
  it('a re-advert under a new name moves the DMs to it', async () => {
    await setup();

    ingestObservedContact(record('Alicia'), 'advert');
    await stateHolder().flushPersistence();

    expect(dmsFor('Alicia')).toEqual(['m1']);
    expect(dmsFor('Alice')).toEqual([]);
  });

  it('clearing the discovered pool drops the name, and rediscovery restores it', async () => {
    await setup();

    await testRoutes().request('/api/discovered-contacts/clear', { method: 'POST' });
    await stateHolder().flushPersistence();

    expect(dmsFor('Alice')).toEqual([]);

    // She is heard again, still off the radio: the new row names her DMs again.
    ingestObservedContact(record('Alice'), 'advert');
    await stateHolder().flushPersistence();

    expect(dmsFor('Alice')).toEqual(['m1']);
  });
});
