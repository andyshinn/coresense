// Copy and form state for the Telemetry tab's live-updates strip
// (LiveUpdates.tsx). Pure, so the wording is unit-tested without a DOM.

import { describeReading } from '../../../shared/telemetry/describe';
import { fmtAge } from '../../../shared/telemetry/format';
import type { Reading } from '../../../shared/telemetry/lpp';
import {
  defaultWatches,
  type TelemetrySubscriptionStatus,
  type TelemetryWatch,
  WATCH_TYPES,
  type WatchCandidate,
  type WatchUnavailableReason,
  watchCandidates,
} from '../../../shared/telemetry/subscriptions';
import type { TimeFormatPref } from '../../../shared/types';
import { fmtTime } from '../../lib/time';

/** Companion firmware v1.18 (ver code 14) is the first to hand unmatched
 *  responses, i.e. pushes, to the app. Mirrors main's MIN_COMPANION_VER_CODE. */
export const MIN_COMPANION_VER_CODE = 14;

export type StatusTone = 'ok' | 'warn' | 'bad' | 'off';

export interface StatusLine {
  tone: StatusTone;
  text: string;
}

const END_LABEL = { expired: 'expired', unsubscribed: 'stopped', disconnected: 'radio disconnected' } as const;

/** One line saying where a node's live updates stand. */
export function liveStatusLine(
  sub: TelemetrySubscriptionStatus | null,
  pref: TimeFormatPref,
  now: number = Date.now(),
): StatusLine {
  const lastPush = sub?.lastPushAt ? `last push ${fmtAge(sub.lastPushAt, now)}` : null;
  if (!sub) return { tone: 'off', text: 'Off' };
  const join = (...parts: Array<string | null>) => parts.filter(Boolean).join(' · ');
  if (!sub.wanted) {
    if (sub.phase === 'unsubscribing') return { tone: 'off', text: 'Stopping…' };
    const until = sub.lease ? `the node may push until ${fmtTime(sub.lease.expiresAt, pref)}` : null;
    return { tone: 'warn', text: join(`Stop failed: ${sub.lastError?.message ?? 'no reply'}`, until) };
  }
  switch (sub.phase) {
    case 'waitingLogin':
      return {
        tone: 'off',
        text: join(
          'Waiting for login: live updates start when you log in as read-only or admin',
          sub.lastEnd ? `last lease ${END_LABEL[sub.lastEnd.reason]} ${fmtTime(sub.lastEnd.at, pref)}` : null,
        ),
      };
    case 'subscribing':
      return { tone: 'off', text: 'Subscribing…' };
    case 'renewing':
      return { tone: 'ok', text: join('Renewing…', lastPush) };
    case 'unsubscribing':
      return { tone: 'off', text: 'Stopping…' };
    case 'stopped':
      return { tone: 'bad', text: `Stopped: ${sub.lastError?.message ?? 'unknown error'}` };
    case 'retrying': {
      const at = sub.nextAttemptAt ? `retrying at ${fmtTime(sub.nextAttemptAt, pref)}` : 'retrying';
      const why = sub.lastError?.message ?? (sub.lastEnd?.reason === 'expired' ? 'lease expired' : null);
      return { tone: 'warn', text: join(capitalise(at), why, lastPush) };
    }
    default: {
      // active
      const until = sub.lease ? `Live until ${fmtTime(sub.lease.expiresAt, pref)}` : 'Live';
      const scope = sub.lease?.scopeName ? `region ${sub.lease.scopeName}` : null;
      return {
        tone: 'ok',
        text: join(until, scope, lastPush ?? 'no push yet: one comes within a minute unless the watched values sit near 0'),
      };
    }
  }
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const UNAVAILABLE: Record<WatchUnavailableReason, string> = {
  unwatchable: 'firmware can’t watch this type',
  afterHumidity: 'after a humidity reading: the node never finds it',
  duplicate: 'only the first of a type on a channel can be watched',
  unsupported: 'no threshold for this type',
};

export function unavailableLabel(reason: WatchUnavailableReason): string {
  return UNAVAILABLE[reason];
}

/** One row of the threshold form. */
export interface WatchRow {
  candidate: WatchCandidate;
  /** "Battery", "Temperature", … */
  label: string;
  /** The latest value with unit, or null. */
  latest: string | null;
  unit: string;
  checked: boolean;
  /** The threshold as typed. */
  delta: string;
}

/** Rows for a node: its readings from the newest reply, with the thresholds
 *  already chosen (`chosen`, from the subscription) ticked. With no reply
 *  yet, a battery row stands in (every node reports ch 1 voltage first). */
export function watchRows(
  readings: readonly Reading[] | null,
  isSensor: boolean,
  chosen: readonly TelemetryWatch[] | null,
): WatchRow[] {
  const source: Reading[] =
    readings && readings.length > 0 ? [...readings] : [{ ch: 1, typeId: 116, offset: 0, len: 4, value: Number.NaN }];
  const picked = chosen ?? defaultWatches();
  const candidates = watchCandidates(source, isSensor);
  const rows = candidates.map((candidate): WatchRow => {
    const reading = source.find((r) => r.ch === candidate.channel && r.typeId === candidate.type) as Reading;
    const described = describeReading(reading, source);
    const hit = candidate.unavailable
      ? undefined
      : picked.find((w) => w.channel === candidate.channel && w.type === candidate.type);
    return {
      candidate,
      label: `${described.label} · ch ${candidate.channel}`,
      latest: Number.isNaN(candidate.value ?? Number.NaN) ? null : described.text,
      unit: WATCH_TYPES[candidate.type]?.unit ?? '',
      checked: hit !== undefined,
      delta: String(hit?.delta ?? candidate.defaultDelta),
    };
  });
  // A watch the subscription holds but the newest reply lacks (a guest poll
  // sees base telemetry only, say) stays in the form, ticked, so saving an
  // edit elsewhere doesn't silently drop it.
  for (const w of chosen ?? []) {
    if (candidates.some((c) => c.channel === w.channel && c.type === w.type)) continue;
    const reading: Reading = { ch: w.channel, typeId: w.type, offset: 0, len: 0, value: Number.NaN };
    rows.push({
      candidate: { channel: w.channel, type: w.type, value: null, unavailable: null, defaultDelta: w.delta },
      label: `${describeReading(reading, [reading]).label} · ch ${w.channel}`,
      latest: 'not in the latest reply',
      unit: WATCH_TYPES[w.type]?.unit ?? '',
      checked: true,
      delta: String(w.delta),
    });
  }
  return rows;
}

/** The thresholds a form state asks for, in the node's order. NaN for a
 *  threshold that isn't a number (the caller shows the validation message). */
export function watchesFromRows(rows: readonly WatchRow[]): TelemetryWatch[] {
  return rows
    .filter((r) => r.checked && !r.candidate.unavailable)
    .map((r) => ({
      channel: r.candidate.channel,
      type: r.candidate.type,
      delta: r.delta.trim() === '' ? Number.NaN : Number(r.delta),
    }));
}
