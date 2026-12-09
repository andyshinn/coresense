import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Features } from '@andyshinn/meshcore-ts';
import type { Message } from '../../shared/types';
import { child } from '../log';

const log = child('db');

// meshcore-ts 0.12.0 changed the id of every inbound channel message.
//
//   before: chmsg-<channelKey>-<senderTs>-<sha1(text WITHOUT "<sender>: ")[:12]>
//   after:  chmsg2-<channelKey>-<senderTs>-<sha1(text WITH "<sender>: ")[:12]>
//
// A row left under its old id would be stored twice the next time the radio
// delivers that message (after its seen-table wraps, after a reboot, or from
// its offline queue). Ids coresense mints for its own outgoing posts
// (`local-…`) never started with `chmsg-` and are left alone.

/** Name of the run-once marker in `schema_migrations`. */
export const CHANNEL_ID_MIGRATION = 'meshcore-ts-0.12-channel-ids';

const LEGACY_PREFIX = 'chmsg-';
/** `<channelKey>-<senderTs>-<hash12>` after the prefix; the key may itself
 *  contain `-`, so ts and hash are anchored at the end. */
const LEGACY_ID_RE = /^chmsg-(.+)-(\d+)-([0-9a-f]{12})$/;

/** The full channel text the firmware sent, which the new id hashes: the
 *  library stores `name:<sender>` + the body with the `"<sender>: "` prefix
 *  stripped, and `unknown` + the whole text when it found no prefix. */
function wireText(fromPk: string | null, body: string): string {
  return fromPk?.startsWith('name:') ? `${fromPk.slice(5)}: ${body}` : body;
}

/** The 0.12 id for a row stored under a pre-0.12 `chmsg-` id, or null when the
 *  id isn't one the library minted. Key and sender timestamp come from the old
 *  id itself rather than the row: coresense stores the local receive time in
 *  `ts` (the sender's clock is `sent_ts`, and missing on older rows), and the
 *  old id carries exactly the values the library hashed. */
export function migratedChannelMessageId(oldId: string, fromPk: string | null, body: string): string | null {
  const m = LEGACY_ID_RE.exec(oldId);
  if (!m) return null;
  // The old id hashed the body as received; a stored body that no longer
  // matches it (messagesStore.insert strips search sentinels) can't yield the
  // id the library will mint, so leave such a row under its old id.
  if (createHash('sha1').update(body).digest('hex').slice(0, 12) !== m[3]) return null;
  return Features.channelMessageId(m[1], Number(m[2]), wireText(fromPk, body));
}

/** The pre-0.12 id the library would have given this inbound channel message,
 *  or null for anything else. Tombstones written before 0.12 hold only the old
 *  id (no sender, no body), so they can't be rewritten ahead of time; this lets
 *  a re-delivery be matched against them instead. */
export function legacyChannelMessageId(message: Pick<Message, 'id' | 'key' | 'body'>): string | null {
  // chmsg2-<key>-<ts>-<hash>; the key is the message's own.
  const head = `chmsg2-${message.key}-`;
  if (!message.id.startsWith(head)) return null;
  const ts = /^(\d+)-[0-9a-f]{12}$/.exec(message.id.slice(head.length))?.[1];
  if (!ts) return null;
  const hash = createHash('sha1').update(message.body).digest('hex').slice(0, 12);
  return `${LEGACY_PREFIX}${message.key}-${ts}-${hash}`;
}

/** Rewrite every stored `chmsg-` channel row to its 0.12 id, once.
 *
 *  Idempotent twice over: a marker row in `schema_migrations` skips it after
 *  the first success, and the WHERE clause only ever matches un-migrated ids.
 *  Runs in one transaction, so a crash part-way leaves the old ids (and no
 *  marker) and the next launch starts again. A row whose new id is already
 *  taken (an unmigrated build stored the re-delivery) is the same message and
 *  is dropped in favour of the existing row. Old ids that don't parse are left
 *  as they are. The `messages_au` trigger keeps the FTS index in step; it
 *  keys on rowid, which an id change doesn't move.
 *
 *  Tombstones (`deleted_messages`) keep only the id, so they can't be
 *  recomputed; see legacyChannelMessageId for how they keep working. */
export function migrateChannelMessageIds(conn: DatabaseSync): void {
  conn.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name       TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`);
  if (conn.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(CHANNEL_ID_MIGRATION)) return;

  // Not db.ts's withTransaction/all/get: db.ts imports this module, so this
  // one stays free of it.
  conn.exec('BEGIN');
  let counts: { renamed: number; merged: number; skipped: number };
  try {
    const rows = conn
      .prepare(`SELECT mid, from_pk, body FROM messages WHERE kind = 'channel' AND substr(mid, 1, 6) = ?`)
      .all(LEGACY_PREFIX) as unknown as { mid: string; from_pk: string | null; body: string }[];
    const exists = conn.prepare('SELECT 1 FROM messages WHERE mid = ?');
    const rename = conn.prepare('UPDATE messages SET mid = ? WHERE mid = ?');
    const drop = conn.prepare('DELETE FROM messages WHERE mid = ?');
    let renamed = 0;
    let merged = 0;
    let skipped = 0;
    for (const row of rows) {
      const next = migratedChannelMessageId(row.mid, row.from_pk, row.body);
      if (next === null) {
        skipped += 1;
        continue;
      }
      if (exists.get(next)) {
        drop.run(row.mid);
        merged += 1;
      } else {
        rename.run(next, row.mid);
        renamed += 1;
      }
    }
    conn.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(CHANNEL_ID_MIGRATION, Date.now());
    conn.exec('COMMIT');
    counts = { renamed, merged, skipped };
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  if (counts.renamed + counts.merged + counts.skipped > 0) {
    log.info(
      `channel-message ids migrated to chmsg2-: ${counts.renamed} renamed, ${counts.merged} merged into an existing row, ${counts.skipped} unparseable left as-is`,
    );
  }
}
