import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { conversationKind } from '../../shared/conversationKey';
import { DAY_MS, HOUR_MS } from '../../shared/time';
import type { ActivityBand, ChannelActivity, ChannelStats, Message, MessageMeta, MessageState } from '../../shared/types';
import { legacyChannelMessageId } from './channelIdMigration';
import { all, clampLimit, get, openDb, withTransaction } from './db';

/** The columns every Message read selects; keep in step with Row. */
const MESSAGE_COLUMNS = 'mid, kind, key, ts, sent_ts, from_pk, body, state, meta';

interface Row {
  mid: string;
  kind: string;
  key: string;
  ts: number;
  sent_ts: number | null;
  from_pk: string | null;
  body: string;
  state: string;
  meta: string | null;
}

function rowToMessage(row: Row): Message {
  const meta = row.meta ? (JSON.parse(row.meta) as MessageMeta) : undefined;
  return {
    id: row.mid,
    key: row.key,
    fromPublicKeyHex: row.from_pk ?? undefined,
    body: row.body,
    ts: row.ts,
    ...(row.sent_ts != null ? { sentTs: row.sent_ts } : {}),
    state: row.state as MessageState,
    meta,
  };
}

/** `SELECT <MESSAGE_COLUMNS> FROM messages <tail>` mapped to Messages, in row order. */
function selectMessages(db: DatabaseSync, tail: string, ...params: SQLInputValue[]): Message[] {
  return all<Row>(db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages ${tail}`), ...params).map(rowToMessage);
}

function kindFromKey(key: string): 'channel' | 'dm' {
  const kind = conversationKind(key);
  if (!kind) throw new Error(`unrecognized message key '${key}'`);
  return kind;
}

// search.ts wraps FTS5 snippet output with a private-use-area sentinel pair
// to round-trip <mark> tags through HTML escape. If a message body somehow
// contains the sentinel (effectively impossible — they're rare codepoints
// only emitted by us), strip it on the way in so a search snippet can't
// gain an unintended <mark>. Belt and braces; ~free.
const SENTINEL_RE = /\u{1F539}(?:START|END)\u{1F539}/gu;
function sanitizeBody(body: string): string {
  return body.replace(SENTINEL_RE, '');
}

/** Local-midnight edges for `n` calendar days ending with the day containing `now`.
 *  Returns n+1 timestamps: edges[i] opens bucket i, edges[n] closes the last one.
 *  Stepped with setDate() rather than ms arithmetic so DST days stay one bucket. */
function localDayEdges(now: number, n: number): number[] {
  const edges: number[] = [];
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (n - 1));
  for (let i = 0; i <= n; i++) {
    edges.push(d.getTime());
    d.setDate(d.getDate() + 1);
  }
  return edges;
}

/** Index of the bucket containing `ts`, or -1 if outside. `edges` is ascending. */
function edgeIndex(edges: number[], ts: number): number {
  if (ts < edges[0] || ts >= edges[edges.length - 1]) return -1;
  let lo = 0;
  let hi = edges.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (ts < edges[mid]) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** Below this many messages in the trailing 168h, naming a "peak" is noise. */
const BAND_MIN_SAMPLES = 8;

/** Best contiguous `width`-hour band on a 24-slot hour-of-day histogram, searched
 *  circularly so a band may wrap midnight. Strict comparison means ties break
 *  toward the earlier start hour, which keeps the result deterministic. */
function bestBand(hist: number[], width: number, pick: 'max' | 'min'): ActivityBand {
  let bestStart = 0;
  let bestSum = pick === 'max' ? -1 : Number.POSITIVE_INFINITY;
  for (let start = 0; start < 24; start++) {
    let s = 0;
    for (let k = 0; k < width; k++) s += hist[(start + k) % 24];
    if (pick === 'max' ? s > bestSum : s < bestSum) {
      bestSum = s;
      bestStart = start;
    }
  }
  return { startHour: bestStart, endHour: (bestStart + width) % 24 };
}

export const messagesStore = {
  insert(message: Message): void {
    const db = openDb();
    const kind = kindFromKey(message.key);
    // Idempotent on app-level id (`mid`). The integer rowid is assigned by
    // SQLite and is internal — FTS5 uses it as the anchor. Updating an
    // existing row triggers the AU sync to messages_fts. `sent_ts` is
    // write-once: a re-insert built without it (a state or path update from a
    // partial Message) must not null out the packet time.
    db.prepare(
      `INSERT INTO messages (mid, kind, key, ts, sent_ts, from_pk, body, state, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mid) DO UPDATE SET
         kind=excluded.kind, key=excluded.key, ts=excluded.ts,
         sent_ts=COALESCE(excluded.sent_ts, messages.sent_ts),
         from_pk=excluded.from_pk, body=excluded.body, state=excluded.state,
         meta=excluded.meta`,
    ).run(
      message.id,
      kind,
      message.key,
      message.ts,
      message.sentTs ?? null,
      message.fromPublicKeyHex ?? null,
      sanitizeBody(message.body),
      message.state,
      message.meta ? JSON.stringify(message.meta) : null,
    );
  },

  byKey(key: string, opts: { limit?: number; before?: number; around?: string } = {}): Message[] {
    const db = openDb();
    // SQLite reads a negative LIMIT as "no limit", so a request for ?limit=0
    // (or an empty/NaN/negative one) would dump an entire 50k-row conversation
    // through the block annotator and out as a single response.
    const limit = clampLimit(opts.limit, 200);

    // Centred window, for jumping to a search hit. FTS searches the whole
    // table, so a hit is routinely older than the trailing window the
    // conversation loads with — without this the renderer simply has no row to
    // scroll to. Half the budget each side. Both legs ride
    // messages_by_key_ts (key, ts DESC).
    if (opts.around) {
      const anchor = get<{ rid: number; ts: number }>(
        db.prepare(`SELECT rowid AS rid, ts FROM messages WHERE mid = ? AND key = ?`),
        opts.around,
        key,
      );
      if (anchor) {
        const half = Math.max(1, Math.floor(limit / 2));
        // The split is on (ts, rowid), not ts alone. Ordering by ts alone
        // leaves ties in an arbitrary order, so a burst of messages sharing one
        // timestamp could push the anchor itself out of the lower leg while the
        // strict `ts >` upper leg excluded it too — omitting the very row that
        // was asked for. Tie-breaking on rowid makes the anchor's membership
        // exact rather than incidental.
        const before = selectMessages(
          db,
          `WHERE key = ? AND (ts < ? OR (ts = ? AND rowid <= ?)) ORDER BY ts DESC, rowid DESC LIMIT ?`,
          key,
          anchor.ts,
          anchor.ts,
          anchor.rid,
          half,
        );
        const after = selectMessages(
          db,
          `WHERE key = ? AND (ts > ? OR (ts = ? AND rowid > ?)) ORDER BY ts ASC, rowid ASC LIMIT ?`,
          key,
          anchor.ts,
          anchor.ts,
          anchor.rid,
          Math.max(0, limit - half),
        );
        return [...before.reverse(), ...after];
      }
      // Unknown id — fall through to the plain trailing window rather than
      // returning nothing, so a stale search hit still shows the conversation.
    }

    // Newest-first then reversed, so the rowid tie-break must run DESC too:
    // without it, rows sharing one receive-millisecond (an offline-queue drain
    // on connect, a burst over a fast link) come back in index order and the
    // reverse flips them, showing q1, q2, q3 as q3, q2, q1. Every query below
    // that orders by ts carries the same tie-break, for the same reason.
    //
    // `before` is a ts-only cursor with a strict `<`, so a page boundary that
    // falls inside a same-ts burst skips the rest of that burst. Nothing in
    // the app pages with it today (the renderer only asks for `around`); a
    // real pager would need a (ts, rowid) cursor like the `around` legs above.
    const messages = opts.before
      ? selectMessages(db, `WHERE key = ? AND ts < ? ORDER BY ts DESC, rowid DESC LIMIT ?`, key, opts.before, limit)
      : selectMessages(db, `WHERE key = ? ORDER BY ts DESC, rowid DESC LIMIT ?`, key, limit);
    return messages.reverse();
  },

  statsByKey(key: string, now: number = Date.now()): ChannelStats {
    const db = openDb();
    const since24h = now - DAY_MS;
    const since7d = now - 7 * DAY_MS;

    // An aggregate with no GROUP BY always yields exactly one row; the fallback
    // only satisfies the type.
    const agg = get<{ count: number; firstTs: number | null; lastTs: number | null }>(
      db.prepare(`SELECT COUNT(*) AS count, MIN(ts) AS firstTs, MAX(ts) AS lastTs FROM messages WHERE key = ?`),
      key,
    ) ?? { count: 0, firstTs: null, lastTs: null };

    const win = get<{ c24: number | null; c7: number | null }>(
      db.prepare(
        `SELECT
           SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS c24,
           SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS c7
         FROM messages WHERE key = ?`,
      ),
      since24h,
      since7d,
      key,
    );

    const senderRows = all<{ fromPk: string | null; count: number; lastTs: number }>(
      db.prepare(
        `SELECT from_pk AS fromPk, COUNT(*) AS count, MAX(ts) AS lastTs
         FROM messages WHERE key = ? GROUP BY from_pk ORDER BY lastTs DESC`,
      ),
      key,
    );

    const roster = senderRows.map((r) => ({ fromPk: r.fromPk, count: r.count, lastTs: r.lastTs }));
    const distinctSenders = roster.filter((r) => r.fromPk !== null && r.fromPk !== 'unknown').length;

    // Bucket the last 7 calendar days (local tz), index 6 = today.
    const perDay = [0, 0, 0, 0, 0, 0, 0];
    const tsRows = all<{ ts: number }>(db.prepare(`SELECT ts FROM messages WHERE key = ? AND ts >= ?`), key, since7d);
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startMs = startOfToday.getTime();
    for (const { ts } of tsRows) {
      const bucket = 6 + Math.floor((ts - startMs) / DAY_MS);
      if (bucket >= 0 && bucket < 7) perDay[bucket] += 1;
    }

    return {
      count: agg.count,
      firstTs: agg.firstTs,
      lastTs: agg.lastTs,
      count24h: win?.c24 ?? 0,
      count7d: win?.c7 ?? 0,
      distinctSenders,
      roster,
      perDay,
    };
  },

  activityByKey(key: string, now: number = Date.now()): ChannelActivity {
    const db = openDb();

    // Hourly window: 24 buckets on the wall-clock hour grid, ending with the hour
    // `now` currently sits in — a partial bucket that fills as the hour progresses.
    // Grid alignment is load-bearing, not cosmetic: the renderer labels axis ticks
    // and tooltips from each bucket's start edge via getHours(), which is only
    // truthful when the edges are real clock hours.
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    const h24Start = hourStart.getTime() - 23 * HOUR_MS;
    const h24End = h24Start + 24 * HOUR_MS;
    const prev24Start = h24Start - 24 * HOUR_MS;

    const d7 = localDayEdges(now, 7);
    const d30 = localDayEdges(now, 30);

    // Previous equal periods. The 30d one is the oldest cutoff we need to read.
    const prev7Start = localDayEdges(d7[0] - 1, 7)[0];
    const prev30Start = localDayEdges(d30[0] - 1, 30)[0];
    const since = Math.min(prev24Start, prev7Start, prev30Start);

    const rows = all<{ ts: number }>(db.prepare(`SELECT ts FROM messages WHERE key = ? AND ts >= ?`), key, since);

    const b24 = new Array<number>(24).fill(0);
    const b7 = new Array<number>(7).fill(0);
    const b30 = new Array<number>(30).fill(0);
    let prev24 = 0;
    let prev7 = 0;
    let prev30 = 0;

    // Rhythm bands: an hour-of-day histogram over the trailing 168h (independent
    // of the day-grid windows above), searched below for the busiest/calmest runs.
    const bandSince = now - 168 * HOUR_MS;
    const hourHist = new Array<number>(24).fill(0);
    let bandSamples = 0;

    for (const { ts } of rows) {
      if (ts >= h24Start && ts < h24End) b24[Math.floor((ts - h24Start) / HOUR_MS)] += 1;
      else if (ts >= prev24Start && ts < h24Start) prev24 += 1;

      const i7 = edgeIndex(d7, ts);
      if (i7 >= 0) b7[i7] += 1;
      else if (ts >= prev7Start && ts < d7[0]) prev7 += 1;

      const i30 = edgeIndex(d30, ts);
      if (i30 >= 0) b30[i30] += 1;
      else if (ts >= prev30Start && ts < d30[0]) prev30 += 1;

      if (ts >= bandSince && ts <= now) {
        hourHist[new Date(ts).getHours()] += 1;
        bandSamples += 1;
      }
    }

    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    const lastRow = get<{ lastTs: number | null }>(db.prepare(`SELECT MAX(ts) AS lastTs FROM messages WHERE key = ?`), key);

    return {
      windows: {
        '24h': { buckets: b24, total: sum(b24), prevTotal: prev24, startMs: h24Start },
        '7d': { buckets: b7, total: sum(b7), prevTotal: prev7, startMs: d7[0] },
        '30d': { buckets: b30, total: sum(b30), prevTotal: prev30, startMs: d30[0] },
      },
      peakBand: bandSamples >= BAND_MIN_SAMPLES ? bestBand(hourHist, 3, 'max') : null,
      quietBand: bandSamples >= BAND_MIN_SAMPLES ? bestBand(hourHist, 4, 'min') : null,
      lastTs: lastRow?.lastTs ?? null,
    };
  },

  recent(limit = 500): Message[] {
    return selectMessages(openDb(), `ORDER BY ts DESC, rowid DESC LIMIT ?`, limit).reverse();
  },

  /** All messages with ts >= cutoff, ordered by ts asc. Used by the block-rule
   *  backfill pass to credit retro-matches. Capped to avoid runaway scans on
   *  cutoff=0. */
  sinceTs(cutoffMs: number, limit = 50_000): Message[] {
    return selectMessages(openDb(), `WHERE ts >= ? ORDER BY ts ASC, rowid ASC LIMIT ?`, cutoffMs, limit);
  },

  /** Every conversation key that holds at least one message. */
  keys(): string[] {
    return all<{ key: string }>(openDb().prepare(`SELECT DISTINCT key FROM messages`)).map((r) => r.key);
  },

  findById(id: string): Message | null {
    return selectMessages(openDb(), `WHERE mid = ?`, id)[0] ?? null;
  },

  markState(id: string, state: MessageState): void {
    const db = openDb();
    db.prepare(`UPDATE messages SET state = ? WHERE mid = ?`).run(state, id);
  },

  // Trim per-key history to keep the DB bounded. Default 1000 keeps the last
  // thousand messages per channel/DM. The DELETE trigger keeps messages_fts
  // in sync.
  trimPerKey(key: string, keep = 1000): void {
    const db = openDb();
    db.prepare(
      `DELETE FROM messages WHERE key = ? AND id NOT IN (
         SELECT id FROM messages WHERE key = ? ORDER BY ts DESC, id DESC LIMIT ?
       )`,
    ).run(key, key, keep);
  },

  /** Hard-delete messages by app-level id (`mid`), scoped to one conversation,
   *  and tombstone exactly the ones that existed. Scoping lives here rather
   *  than in the caller so every caller — the single-message route today, a
   *  bulk delete tomorrow — gets the ownership check for free. The messages_ad
   *  trigger keeps messages_fts in sync — do not touch that table here.
   *  Returns the ids actually removed. */
  remove(key: string, ids: string[]): string[] {
    if (ids.length === 0) return [];
    const db = openDb();
    const probe = ids.map(() => '?').join(', ');
    return withTransaction(db, () => {
      const rows = all<{ mid: string }>(
        db.prepare(`SELECT mid FROM messages WHERE key = ? AND mid IN (${probe})`),
        key,
        ...ids,
      );
      if (rows.length === 0) return [];
      const found = rows.map((r) => r.mid);
      const holes = found.map(() => '?').join(', ');
      db.prepare(`DELETE FROM messages WHERE key = ? AND mid IN (${holes})`).run(key, ...found);
      const tombstone = db.prepare(`INSERT OR IGNORE INTO deleted_messages (mid, ts) VALUES (?, ?)`);
      const now = Date.now();
      for (const mid of found) tombstone.run(mid, now);
      return found;
    });
  },

  /** Hard-delete every message in one conversation and tombstone each id —
   *  the history half of deleting a contact or channel. Tombstoned like a
   *  single delete, so a late copy of one of these messages (a slower flood
   *  route, the radio's offline queue) can't re-create it, and re-adding a
   *  channel of the same name doesn't bring the old posts back. Returns the
   *  ids removed. */
  removeConversation(key: string): string[] {
    const db = openDb();
    return withTransaction(db, () => {
      const found = all<{ mid: string }>(db.prepare(`DELETE FROM messages WHERE key = ? RETURNING mid`), key).map(
        (r) => r.mid,
      );
      const tombstone = db.prepare(`INSERT OR IGNORE INTO deleted_messages (mid, ts) VALUES (?, ?)`);
      const now = Date.now();
      for (const mid of found) tombstone.run(mid, now);
      return found;
    });
  },

  /** Every key messages are stored under that equals `key` ignoring case — a
   *  DM conversation's key is a hex pubkey, which a caller may have stored in
   *  either case. A scan (the key index is case-sensitive); only the rare
   *  contact delete uses it. */
  keysMatchingIgnoringCase(key: string): string[] {
    return all<{ key: string }>(
      openDb().prepare(`SELECT DISTINCT key FROM messages WHERE key = ? COLLATE NOCASE ORDER BY key`),
      key,
    ).map((r) => r.key);
  },

  /** Move DMs stored under a placeholder sender (`c:<6-byte-prefix>`) to the
   *  real contact `c:<publicKeyHex>`, widening a prefix-only sender to the
   *  full key. meshcore-ts (0.11.0+) re-keys the rows it holds in memory, but
   *  not ones stored by an earlier run of the app, which only this can reach.
   *  Returns the moved ids. */
  rekeyPlaceholder(publicKeyHex: string): string[] {
    const pk = publicKeyHex.toLowerCase();
    const prefix = pk.slice(0, 12);
    if (pk.length !== 64) return [];
    return all<{ mid: string }>(
      openDb().prepare(
        `UPDATE messages SET key = ?, from_pk = CASE WHEN from_pk = ? THEN ? ELSE from_pk END
         WHERE key = ? RETURNING mid`,
      ),
      `c:${pk}`,
      prefix,
      pk,
      `c:${prefix}`,
    ).map((r) => r.mid);
  },

  /** A channel row the 0.12 id migration left under its `chmsg-` id (its
   *  stored body no longer hashed to that id) takes the 0.12 id when the same
   *  message is delivered again, rather than gaining a twin. The old id hashed
   *  the body without the sender, so the sender must match too. Returns the
   *  old id when it renamed a row. */
  adoptLegacyChannelRow(message: Pick<Message, 'id' | 'key' | 'body' | 'fromPublicKeyHex'>): string | null {
    const legacy = legacyChannelMessageId(message);
    if (legacy === null || this.findById(message.id)) return null;
    const renamed = openDb()
      .prepare(`UPDATE messages SET mid = ? WHERE mid = ? AND key = ? AND from_pk IS ?`)
      .run(message.id, legacy, message.key, message.fromPublicKeyHex ?? null);
    return Number(renamed.changes) > 0 ? legacy : null;
  },

  /** True when the user deleted this id. */
  isDeleted(id: string): boolean {
    const db = openDb();
    return get<{ present: number }>(db.prepare(`SELECT 1 AS present FROM deleted_messages WHERE mid = ?`), id) != null;
  },

  /** True when the user deleted this message, under its id or, for a channel
   *  message, under the id meshcore-ts gave it before 0.12.0. A tombstone
   *  written before 0.12 holds only that old id (no sender, so it can't be
   *  rewritten ahead of time); a match is re-recorded under the current id so
   *  the next launch seeds the library's suppression with it. Guards the
   *  inbound write path. */
  isDeletedMessage(message: Pick<Message, 'id' | 'key' | 'body'>): boolean {
    if (this.isDeleted(message.id)) return true;
    const legacy = legacyChannelMessageId(message);
    if (legacy === null || !this.isDeleted(legacy)) return false;
    openDb().prepare(`INSERT OR IGNORE INTO deleted_messages (mid, ts) VALUES (?, ?)`).run(message.id, Date.now());
    return true;
  },

  /** Every tombstoned id, oldest first: the seed for the library's id
   *  suppression at session start. */
  deletedIds(): string[] {
    return all<{ mid: string }>(openDb().prepare(`SELECT mid FROM deleted_messages ORDER BY ts, mid`)).map((r) => r.mid);
  },
};
