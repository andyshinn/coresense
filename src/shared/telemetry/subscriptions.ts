// Telemetry subscriptions ("live updates"): a repeater (firmware 1.19+) or a
// sensor (1.18+) pushes its telemetry when a watched reading moves by more
// than a threshold. Main owns the subscription (telemetry/subscriptions.ts);
// this file is the shared vocabulary plus the firmware facts the renderer
// needs to offer only thresholds the node can honour. Pure: the renderer can't
// import meshcore-ts, so the LPPData sizing below is a copy, pinned to the
// library's Protocol.lppDataSize / lppMultiplier / LPP_TYPES_UNWATCHABLE by a
// unit test.

import type { Reading } from './lpp';

/** One watched value: push when the reading on `channel` of LPP `type` moves
 *  by more than `delta` (in the type's base unit; metres for GPS). */
export interface TelemetryWatch {
  channel: number;
  type: number;
  delta: number;
}

/** Why the session stopped tracking a lease (meshcore-ts
 *  TelemetrySubscriptionEndReason). */
export type TelemetrySubscriptionEndReason = 'expired' | 'unsubscribed' | 'disconnected';

/**
 * Where a node's live updates stand.
 * - `waitingLogin`: wanted, but this connection has no read-only-or-better
 *   login to the node (or no radio). Subscriptions need one and never survive
 *   a reconnect; coresense never logs in on its own.
 * - `subscribing`: a SUBSCRIBE is waiting for the radio or its reply.
 * - `active`: the node granted a lease (see `lease`).
 * - `renewing`: re-subscribing before the lease ends, or with new thresholds.
 * - `retrying`: a renewal failed or the lease lapsed; next try at `nextAttemptAt`.
 * - `unsubscribing`: an UNSUBSCRIBE is waiting for the radio or its reply.
 * - `stopped`: gave up on an error that needs the user (see `lastError`).
 */
export type TelemetrySubscriptionPhase =
  | 'waitingLogin'
  | 'subscribing'
  | 'active'
  | 'renewing'
  | 'retrying'
  | 'unsubscribing'
  | 'stopped';

/**
 * Why an attempt failed.
 * - `refused`: the node answered with a lifetime of 0 (no flood-scope region,
 *   or a sensor refusing GPS alerts to a shared read-only login).
 * - `noReply`: no answer: a guest login, or firmware without subscriptions.
 * - `guestLogin`: refused before sending: the login is a guest's.
 * - `companionTooOld`: refused before sending: companion firmware before
 *   v1.18 drops pushes instead of handing them to the app.
 * - `notOnRadio`: the radio doesn't store the node.
 * - `unsubscribeFailed`: the node didn't acknowledge an UNSUBSCRIBE; it keeps
 *   pushing until the lease ends.
 * - `failed`: anything else (radio refused the send, …).
 */
export type TelemetrySubscriptionErrorCode =
  | 'refused'
  | 'noReply'
  | 'guestLogin'
  | 'companionTooOld'
  | 'notOnRadio'
  | 'unsubscribeFailed'
  | 'failed';

export interface TelemetrySubscriptionLease {
  /** Seconds the node granted on the last (re)subscribe; at most 3600 on a repeater. */
  grantedSecs: number;
  /** Flood-scope region the node pushes under. */
  scopeName: string;
  /** Epoch ms the granted request was sent; the lease counts from here. */
  subscribedAt: number;
  /** Epoch ms the lease ends unless renewed first. */
  expiresAt: number;
  /** The thresholds the node holds (as requested, before firmware truncation). */
  minDeltas: TelemetryWatch[];
}

export interface TelemetrySubscriptionStatus {
  /** Bare lowercase 64-hex public key. */
  nodeKey: string;
  /** The user wants live updates from this node (persisted). False while an
   *  unsubscribe is pending or a lease the node didn't let go of runs out. */
  wanted: boolean;
  /** The thresholds the user asked for. */
  minDeltas: TelemetryWatch[];
  phase: TelemetrySubscriptionPhase;
  /** The lease the node granted on this connection; null when none. */
  lease: TelemetrySubscriptionLease | null;
  /** Epoch ms of the last push saved from this node, on any connection. */
  lastPushAt: number | null;
  /** Epoch ms of the next attempt while `retrying`. */
  nextAttemptAt: number | null;
  /** How the last lease ended. */
  lastEnd: { reason: TelemetrySubscriptionEndReason; at: number; error?: string } | null;
  /** The last failed attempt; cleared by the next grant. */
  lastError: { code: TelemetrySubscriptionErrorCode; message: string; at: number } | null;
}

/** WS `telemetrySubscriptions`: every tracked node, full snapshot each time. */
export interface TelemetrySubscriptionsPayload {
  subscriptions: TelemetrySubscriptionStatus[];
}

/** PUT /api/telemetry/:nodeKey/subscription. */
export interface TelemetrySubscriptionBody {
  minDeltas: TelemetryWatch[];
}

// ---- Firmware facts ---------------------------------------------------------

/** The channel a node reports its own battery and MCU temperature on. */
export const TELEM_CHANNEL_SELF = 1;
/** LPP type ids used below (MeshCore LPPDataHelpers.h). */
export const LPP_VOLTAGE = 116;
export const LPP_RELATIVE_HUMIDITY = 104;
export const LPP_GPS = 136;

/** Bytes of thresholds a node accepts (`min_deltas_len >= 3 && <= 14`,
 *  simple_repeater/MyMesh.cpp:477, ClientACL.h `min_deltas[14]`). */
export const WATCH_MIN_BYTES = 3;
export const WATCH_MAX_BYTES = 14;
/** A repeater caps a lease at an hour (TELEM_SUBSCRIBE_MAX_SECS). */
export const SUBSCRIBE_MAX_SECS = 3600;
/** The node checks its sensors (and pushes) once a minute (SENSOR_READ_INTERVAL_SECS). */
export const PUSH_CHECK_INTERVAL_SECS = 60;

/** LPP types the node's threshold check misreads as of firmware 1.19:
 *  humidity and polyline are sized differently from the reading, and the
 *  three-axis accelerometer/gyrometer lose their X axis
 *  (meshcore-ts Protocol.LPP_TYPES_UNWATCHABLE). */
export const LPP_TYPES_UNWATCHABLE: ReadonlySet<number> = new Set([104, 113, 134, 240]);

interface WatchType {
  /** Firmware LPPData bytes (LPPDataHelpers.h getDataSize). */
  size: number;
  /** Firmware LPPData multiplier: the threshold's resolution is 1/mult. */
  mult: number;
  /** A default threshold in the type's unit. */
  delta: number;
  /** Unit of `delta`, for the input. */
  unit: string;
}

/**
 * The types coresense offers to watch, with firmware sizing (pinned to the
 * library by a unit test) and a starting threshold. Left out on purpose: the
 * unwatchable four, unix time and colour (no meaningful threshold), and GPS
 * except on sensors (repeaters have no movement detection; a 1.19 sensor reads
 * a GPS delta as metres moved).
 */
export const WATCH_TYPES: Readonly<Record<number, WatchType>> = {
  0: { size: 1, mult: 1, delta: 0, unit: '' }, // digital input
  1: { size: 1, mult: 1, delta: 0, unit: '' }, // digital output
  2: { size: 2, mult: 100, delta: 0.1, unit: '' }, // analog input
  3: { size: 2, mult: 100, delta: 0.1, unit: '' }, // analog output
  100: { size: 4, mult: 1, delta: 10, unit: '' }, // generic sensor (gas Ω, IAQ)
  101: { size: 2, mult: 1, delta: 50, unit: 'lx' }, // luminosity
  102: { size: 1, mult: 1, delta: 0, unit: '' }, // presence
  103: { size: 2, mult: 10, delta: 0.5, unit: '°C' }, // temperature
  115: { size: 2, mult: 10, delta: 1, unit: 'hPa' }, // barometric pressure
  116: { size: 2, mult: 100, delta: 0.05, unit: 'V' }, // voltage
  117: { size: 2, mult: 1000, delta: 0.05, unit: 'A' }, // current
  118: { size: 4, mult: 1, delta: 1, unit: 'Hz' }, // frequency
  120: { size: 1, mult: 1, delta: 5, unit: '%' }, // percentage
  121: { size: 2, mult: 1, delta: 5, unit: 'm' }, // altitude
  125: { size: 2, mult: 1, delta: 50, unit: 'ppm' }, // concentration
  128: { size: 2, mult: 1, delta: 1, unit: 'W' }, // power
  130: { size: 4, mult: 1000, delta: 0.1, unit: 'm' }, // distance
  131: { size: 4, mult: 1000, delta: 0.01, unit: 'kWh' }, // energy
  132: { size: 2, mult: 1, delta: 10, unit: '°' }, // direction
  136: { size: 9, mult: 1, delta: 50, unit: 'm' }, // GPS (sensor movement, metres)
  142: { size: 1, mult: 1, delta: 0, unit: '' }, // switch
};

/** Bytes one watched entry takes on the wire: `[ch][type][value]`. */
export function watchBytes(type: number): number {
  return 2 + (WATCH_TYPES[type]?.size ?? 1);
}

/** Bytes a set of thresholds takes. */
export function watchSetBytes(watches: readonly Pick<TelemetryWatch, 'type'>[]): number {
  return watches.reduce((n, w) => n + watchBytes(w.type), 0);
}

/** The threshold the node will hold: truncated to the type's resolution, as
 *  firmware LPPData::putFloat does (meshcore-ts 0.12.0). A product within float
 *  noise of a whole step counts as that step. */
export function truncatedDelta(type: number, delta: number): number {
  const mult = WATCH_TYPES[type]?.mult ?? 1;
  const scaled = delta * mult;
  const near = Math.round(scaled);
  const steps = Math.abs(scaled - near) < 1e-6 ? near : Math.floor(scaled);
  return steps / mult;
}

export type WatchUnavailableReason =
  /** The firmware's threshold check misreads this type. */
  | 'unwatchable'
  /** Comes after a humidity reading, so the node's lookup never finds it. */
  | 'afterHumidity'
  /** Only the first reading of a type on a channel can be watched. */
  | 'duplicate'
  /** Unix time, colour, or GPS on a repeater: nothing to threshold. */
  | 'unsupported';

export interface WatchCandidate {
  channel: number;
  type: number;
  /** The node's latest value, when known. */
  value: number | null;
  /** Null when it can be watched; else why not. */
  unavailable: WatchUnavailableReason | null;
  /** Default threshold (WATCH_TYPES), 0 when unavailable. */
  defaultDelta: number;
}

/**
 * Which of a node's readings can carry a threshold, in the node's own order.
 * The node looks a watched value up by walking its reading record by record
 * with LPPData sizes (simple_repeater/MyMesh.cpp findTelemValue), so:
 * - a humidity record knocks the walk one byte off, and every record after it
 *   is never found (read as 0) — a threshold there never triggers;
 * - the walk returns the first record matching (ch, type), so only the first
 *   of two temperatures on channel 1 (sensor, then MCU) can be watched.
 * `isSensor`: a 1.19 sensor reads a GPS threshold as metres moved; a repeater
 * has no movement detection.
 */
export function watchCandidates(readings: readonly Reading[], isSensor: boolean): WatchCandidate[] {
  const out: WatchCandidate[] = [];
  const seen = new Set<string>();
  let afterHumidity = false;
  for (const r of [...readings].sort((a, b) => a.offset - b.offset)) {
    const id = `${r.ch}:${r.typeId}`;
    const value = typeof r.value === 'number' ? r.value : null;
    let unavailable: WatchUnavailableReason | null = null;
    if (LPP_TYPES_UNWATCHABLE.has(r.typeId)) unavailable = 'unwatchable';
    else if (!(r.typeId in WATCH_TYPES) || (r.typeId === LPP_GPS && !isSensor)) unavailable = 'unsupported';
    else if (afterHumidity) unavailable = 'afterHumidity';
    else if (seen.has(id)) unavailable = 'duplicate';
    seen.add(id);
    if (r.typeId === LPP_RELATIVE_HUMIDITY) afterHumidity = true;
    out.push({
      channel: r.ch,
      type: r.typeId,
      value,
      unavailable,
      defaultDelta: unavailable ? 0 : (WATCH_TYPES[r.typeId]?.delta ?? 0),
    });
  }
  return out;
}

/** Thresholds to start from with nothing chosen yet: the node's battery
 *  voltage, which every repeater and sensor reports first on channel 1. */
export function defaultWatches(): TelemetryWatch[] {
  return [{ channel: TELEM_CHANNEL_SELF, type: LPP_VOLTAGE, delta: WATCH_TYPES[LPP_VOLTAGE].delta }];
}

/** Why a threshold set can't be sent, or null when it can. Main validates
 *  again with the library's own encoder. */
export function watchSetProblem(watches: readonly TelemetryWatch[]): string | null {
  if (watches.length === 0) return 'Pick at least one reading to watch';
  const ids = new Set<string>();
  for (const w of watches) {
    if (LPP_TYPES_UNWATCHABLE.has(w.type)) return `LPP type ${w.type} can’t be watched`;
    if (!(w.type in WATCH_TYPES)) return `LPP type ${w.type} isn’t offered for live updates`;
    if (!Number.isInteger(w.channel) || w.channel < 0 || w.channel > 255) return 'Channel must be 0–255';
    if (!Number.isFinite(w.delta) || w.delta < 0) return 'Thresholds must be 0 or more';
    const id = `${w.channel}:${w.type}`;
    if (ids.has(id)) return 'Each reading can be watched once';
    ids.add(id);
  }
  const bytes = watchSetBytes(watches);
  if (bytes < WATCH_MIN_BYTES || bytes > WATCH_MAX_BYTES) {
    return `Too many readings: ${bytes} bytes of thresholds, the node takes at most ${WATCH_MAX_BYTES}`;
  }
  return null;
}
