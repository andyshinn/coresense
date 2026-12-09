import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { userDataDir } from '../../../src/main/runtime/userData';
import { stateHolder } from '../../../src/main/state/holder';
import { CHANNEL_ID_MIGRATION, migrateChannelMessageIds } from '../../../src/main/storage/channelIdMigration';
import { closeDb, openDb } from '../../../src/main/storage/db';
import { messagesStore } from '../../../src/main/storage/messages';
import { searchMessages } from '../../../src/main/storage/search';
import { captureBus } from '../../support/bus';
import { channelMsgV3 } from '../../support/companionFrames';
import { makeTestSession } from '../../support/session-harness';
import type { Message } from '../../../src/shared/types';

// meshcore-ts 0.12.0 re-ids inbound channel messages: chmsg- hashed the text
// with the "<sender>: " prefix stripped, chmsg2- hashes the full text. Stored
// rows must move to the new id, or the next delivery of an old message becomes
// a second row. These tests seed a database exactly as a pre-0.12 build left
// it and open it through openDb(), the way a launch does.

const sha12 = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12);
/** The id meshcore-ts ≤ 0.11 minted (src/features/channelMessages.ts@v0.10.1). */
const oldId = (key: string, ts: number, cleanBody: string) => `chmsg-${key}-${ts}-${sha12(cleanBody)}`;
/** The id meshcore-ts 0.12 mints, computed independently of the code under test. */
const newId = (key: string, ts: number, fullText: string) => `chmsg2-${key}-${ts}-${sha12(fullText)}`;

const TS = 1_700_000_000;
/** coresense's `ts` is the local receive time, not the sender's clock. */
const RECEIVED_MS = 1_765_000_000_000;

/** The pre-0.12 messages/FTS/tombstone schema, as initSchema created it. */
const LEGACY_DDL = `
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY, mid TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, key TEXT NOT NULL,
    ts INTEGER NOT NULL, from_pk TEXT, body TEXT NOT NULL, state TEXT NOT NULL, meta TEXT, sent_ts INTEGER
  );
  CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id',
    tokenize = 'porter unicode61 remove_diacritics 2');
  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.id, old.body);
  END;
  CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, body) VALUES('delete', old.id, old.body);
    INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
  END;
  CREATE TABLE deleted_messages (mid TEXT PRIMARY KEY, ts INTEGER NOT NULL);
`;

interface SeedRow {
  mid: string;
  key: string;
  body: string;
  fromPk: string | null;
  state?: string;
  sentTs?: number | null;
}

function seedLegacyDb(rows: SeedRow[], tombstones: string[] = []): void {
  closeDb();
  const db = new DatabaseSync(join(userDataDir(), 'messages.db'));
  db.exec(LEGACY_DDL);
  const insert = db.prepare(
    `INSERT INTO messages (mid, kind, key, ts, sent_ts, from_pk, body, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    insert.run(
      r.mid,
      r.key.startsWith('ch:') ? 'channel' : 'dm',
      r.key,
      RECEIVED_MS,
      r.sentTs === undefined ? TS * 1000 : r.sentTs,
      r.fromPk,
      r.body,
      r.state ?? 'received',
    );
  }
  const tomb = db.prepare(`INSERT INTO deleted_messages (mid, ts) VALUES (?, ?)`);
  for (const mid of tombstones) tomb.run(mid, RECEIVED_MS);
  db.close();
}

const mids = () => (openDb().prepare('SELECT mid FROM messages ORDER BY id').all() as { mid: string }[]).map((r) => r.mid);

const NATE = { key: 'ch:General', body: 'anyone near the ridge', fromPk: 'name:nate' };

describe('channel-message id migration (meshcore-ts 0.12.0)', () => {
  it('re-ids a named sender’s post over the full "<sender>: <body>" text', () => {
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE }]);

    expect(mids()).toEqual([newId('ch:General', TS, 'nate: anyone near the ridge')]);
  });

  // messagesStore.insert strips search sentinels from the body, so a stored
  // body can differ from the text the old id hashed. Re-hashing it would mint
  // an id the library never will; such a row keeps its old id.
  it('leaves a row whose stored body no longer matches its old id', () => {
    const mid = oldId(NATE.key, TS, 'anyone \u{1F539}START\u{1F539}near the ridge');
    seedLegacyDb([{ mid, ...NATE }]);

    expect(mids()).toEqual([mid]);
  });

  it('gives that row the new id when the message is delivered again', () => {
    const raw = 'anyone \u{1F539}START\u{1F539}near the ridge';
    const mid = oldId(NATE.key, TS, raw);
    seedLegacyDb([{ mid, ...NATE }]);
    expect(mids()).toEqual([mid]);
    const { adapter, receive } = makeTestSession();
    adapter.session.markChannelPresent({ key: 'ch:General', name: 'General', kind: 'public', idx: 0 });
    const deleted = captureBus('messagesDeleted');

    receive(channelMsgV3(0, TS, `nate: ${raw}`));

    const id = newId('ch:General', TS, `nate: ${raw}`);
    expect(mids()).toEqual([id]);
    expect(messagesStore.findById(id)?.ts).toBe(RECEIVED_MS);
    expect(deleted.values).toEqual([{ key: 'ch:General', ids: [mid] }]);
  });

  it('does not hand a legacy row to another sender’s identical post', () => {
    const raw = 'anyone \u{1F539}START\u{1F539}near the ridge';
    const mid = oldId(NATE.key, TS, raw);
    seedLegacyDb([{ mid, ...NATE }]);
    const { adapter, receive } = makeTestSession();
    adapter.session.markChannelPresent({ key: 'ch:General', name: 'General', kind: 'public', idx: 0 });

    receive(channelMsgV3(0, TS, `olga: ${raw}`));

    expect(mids()).toEqual([mid, newId('ch:General', TS, `olga: ${raw}`)]);
  });

  it('hashes the body alone for a post with no sender prefix', () => {
    seedLegacyDb([
      { mid: oldId('ch:General', TS, 'no prefix here'), key: 'ch:General', body: 'no prefix here', fromPk: 'unknown' },
    ]);

    expect(mids()).toEqual([newId('ch:General', TS, 'no prefix here')]);
  });

  it('takes the sender timestamp from the old id, not the receive-time ts', () => {
    // A row from before sent_ts existed: nothing but the id holds the sender clock.
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE, sentTs: null }]);

    expect(mids()).toEqual([newId('ch:General', TS, 'nate: anyone near the ridge')]);
  });

  it('handles a channel key that contains hyphens', () => {
    const key = 'ch:#north-ridge-ops';
    seedLegacyDb([{ mid: oldId(key, TS, 'ok'), key, body: 'ok', fromPk: 'name:a-b' }]);

    expect(mids()).toEqual([newId(key, TS, 'a-b: ok')]);
  });

  it('gives two senders who posted the same words their own ids', () => {
    // Pre-0.12 these would have been merged into one row; two rows only exist
    // when they arrived on different seconds, which is what we can migrate.
    seedLegacyDb([
      { mid: oldId('ch:General', TS, 'hi'), key: 'ch:General', body: 'hi', fromPk: 'name:alice' },
      { mid: oldId('ch:General', TS + 1, 'hi'), key: 'ch:General', body: 'hi', fromPk: 'name:bob' },
    ]);

    expect(mids()).toEqual([newId('ch:General', TS, 'alice: hi'), newId('ch:General', TS + 1, 'bob: hi')]);
  });

  it('leaves our own outgoing posts, DMs and ids it cannot parse alone', () => {
    const kept = [
      { mid: 'local-lz0abc-x1y2z3', key: 'ch:General', body: 'mine', fromPk: null, state: 'heard' },
      { mid: 'dmsg-aabbcc-1700000000-0123456789ab', key: `c:${'ab'.repeat(32)}`, body: 'dm', fromPk: 'aabbccddeeff' },
      { mid: 'chmsg-garbage', key: 'ch:General', body: 'odd', fromPk: 'name:x' },
    ];
    seedLegacyDb(kept);

    expect(mids()).toEqual(kept.map((r) => r.mid));
  });

  it('keeps the row’s data and its search index entry', () => {
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE }]);
    const id = newId('ch:General', TS, 'nate: anyone near the ridge');

    expect(messagesStore.findById(id)).toMatchObject({
      key: 'ch:General',
      body: 'anyone near the ridge',
      fromPublicKeyHex: 'name:nate',
      ts: RECEIVED_MS,
      sentTs: TS * 1000,
    });
    const hits = searchMessages({ query: 'ridge', sort: 'relevance' }, stateHolder().getSearchBlockContext());
    expect(hits.messages.map((m) => m.id)).toEqual([id]);
  });

  it('runs once: a later launch does not touch the table again', () => {
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE }]);
    openDb();
    // Something writes an old-style id after the migration (it can't, but the
    // marker must be what stops a second pass, not the data).
    const late = oldId('ch:General', TS + 9, 'late');
    openDb()
      .prepare(
        `INSERT INTO messages (mid, kind, key, ts, from_pk, body, state) VALUES (?, 'channel', 'ch:General', 1, 'name:z', 'late', 'received')`,
      )
      .run(late);
    closeDb();

    expect(mids()).toContain(late);
    expect(openDb().prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE name = ?').get(CHANNEL_ID_MIGRATION)).toEqual(
      { n: 1 },
    );
  });

  it('is idempotent if forced to run again', () => {
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE }]);
    const after = mids();
    const db = openDb();
    db.prepare('DELETE FROM schema_migrations').run();

    migrateChannelMessageIds(db);

    expect(mids()).toEqual(after);
  });

  it('drops the old row when an unmigrated build already stored its re-delivery', () => {
    const id = newId('ch:General', TS, 'nate: anyone near the ridge');
    seedLegacyDb([
      { mid: oldId(NATE.key, TS, NATE.body), ...NATE },
      { mid: id, ...NATE },
    ]);

    expect(mids()).toEqual([id]);
  });

  it('lets the next delivery merge into the migrated row instead of adding one', () => {
    seedLegacyDb([{ mid: oldId(NATE.key, TS, NATE.body), ...NATE }]);
    const id = newId('ch:General', TS, 'nate: anyone near the ridge');

    // As the library hands it over: its ts is the sender clock.
    const redelivered: Message = { id, ...NATE, fromPublicKeyHex: NATE.fromPk, ts: TS * 1000, state: 'received' };
    expect(stateHolder().recordLibMessage(redelivered, RECEIVED_MS + 60_000)).toBe(true);

    expect(messagesStore.byKey('ch:General')).toHaveLength(1);
    expect(messagesStore.findById(id)?.ts).toBe(RECEIVED_MS);
  });
});

describe('pre-0.12 deletion tombstones', () => {
  // A tombstone holds only the old id: no sender, so it can't be rewritten at
  // migration time. A re-delivery is matched against it by computing the old
  // id from the new message instead.
  const id = newId('ch:General', TS, 'nate: anyone near the ridge');
  const redelivered = (): Message => ({ id, ...NATE, fromPublicKeyHex: NATE.fromPk, ts: TS * 1000, state: 'received' });

  it('keeps a message deleted under its old id from coming back', () => {
    seedLegacyDb([], [oldId(NATE.key, TS, NATE.body)]);

    expect(stateHolder().recordLibMessage(redelivered())).toBe(false);
    expect(messagesStore.findById(id)).toBeNull();
  });

  it('re-records the tombstone under the new id, so the next launch seeds it', () => {
    seedLegacyDb([], [oldId(NATE.key, TS, NATE.body)]);

    stateHolder().recordLibMessage(redelivered());

    expect(messagesStore.deletedIds()).toContain(id);
  });

  it('does not match a different message on the same channel and second', () => {
    seedLegacyDb([], [oldId(NATE.key, TS, NATE.body)]);

    expect(
      stateHolder().recordLibMessage({ ...redelivered(), id: newId('ch:General', TS, 'nate: other'), body: 'other' }),
    ).toBe(true);
  });
});
