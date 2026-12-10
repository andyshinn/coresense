import type { TelemetryWatch } from '../../shared/telemetry/subscriptions';
import { openDb } from './db';

/** A node the user wants live telemetry from, as persisted. */
export interface WantedSubscription {
  /** Bare lowercase 64-hex public key. */
  nodeKey: string;
  minDeltas: TelemetryWatch[];
  updatedAt: number;
}

interface Row {
  node_key: string;
  min_deltas_json: string;
  updated_at: number;
}

/** Thresholds from the stored JSON; a hand-edited row that doesn't parse reads
 *  as no thresholds, which the service refuses to send. */
function parseWatches(json: string): TelemetryWatch[] {
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return [];
    return v
      .filter(
        (w): w is TelemetryWatch =>
          typeof w === 'object' &&
          w !== null &&
          typeof (w as TelemetryWatch).channel === 'number' &&
          typeof (w as TelemetryWatch).type === 'number' &&
          typeof (w as TelemetryWatch).delta === 'number',
      )
      .map((w) => ({ channel: w.channel, type: w.type, delta: w.delta }));
  } catch {
    return [];
  }
}

/** Which nodes the user wants live telemetry from (telemetry/subscriptions.ts). */
export const telemetrySubscriptionStore = {
  list(): WantedSubscription[] {
    const rows = openDb().prepare('SELECT * FROM telemetry_subscriptions ORDER BY updated_at').all() as unknown as Row[];
    return rows.map((r) => ({ nodeKey: r.node_key, minDeltas: parseWatches(r.min_deltas_json), updatedAt: r.updated_at }));
  },

  put(nodeKey: string, minDeltas: readonly TelemetryWatch[], now = Date.now()): void {
    openDb()
      .prepare(
        `INSERT INTO telemetry_subscriptions (node_key, min_deltas_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(node_key) DO UPDATE SET min_deltas_json = excluded.min_deltas_json, updated_at = excluded.updated_at`,
      )
      .run(nodeKey, JSON.stringify(minDeltas), now);
  },

  delete(nodeKey: string): void {
    openDb().prepare('DELETE FROM telemetry_subscriptions WHERE node_key = ?').run(nodeKey);
  },
};
