// Telemetry subscriptions ("live updates"): a repeater on firmware 1.19+ or a
// sensor on 1.18+ pushes its telemetry when a watched reading moves by more
// than a threshold (meshcore-ts `subscribeTelemetry`, 0.12.0).
//
// What the user wants is persisted (storage/telemetrySubscriptions.ts): which
// nodes, with which thresholds. What the node granted lives on one connection
// only. This module reconciles the two, one node at a time:
//
// - **Login first, and only the user's.** A node answers a SUBSCRIBE only from
//   a client logged in as read-only or better, and a lease never survives a
//   reconnect. coresense keeps no passwords and never logs in on its own, so a
//   wanted node waits (`waitingLogin`) until the user logs in to it; that
//   login's success (routes/repeater.ts → noteRepeaterLogin) restores it. One
//   login, at most one SUBSCRIBE: there is nothing here that could storm.
//
// - **Under the mesh lock.** A SUBSCRIBE or UNSUBSCRIBE is a binary request.
//   The companion keeps one pending request slot and clears it on every send
//   (companion_radio/MyMesh.cpp clearPendingReqs), and it matches a pending
//   login or status reply by the node's key prefix alone, so the node's answer
//   to a SUBSCRIBE can be taken as the login's (Errors.TelemetryPushAsLoginError).
//   Every request here holds the radio-wide mesh lock (meshLock.ts) until its
//   reply lands: no login, status, telemetry or other admin request goes out
//   meanwhile, and a user's click gets the usual 409. These are automatic, so
//   they queue for the lock (acquireMeshLock) rather than taking a 409.
//
// - **Renewal is ours, not the library's `autoRenew`.** The library renews
//   from its own timer, outside the mesh lock: a renewal could clear a pending
//   login, status or telemetry request the user is waiting on, and its reply
//   could be taken for that login. So coresense renews by calling
//   subscribeTelemetry again (same push tag, which also holds back the
//   library's expiry while the reply is out) under the lock, on the library's
//   schedule: 20 % of the grant before expiry, at most 5 minutes early, and
//   every 30 s after a failure while the lease lasts. It also lets a change of
//   thresholds and a renewal share one request, and stops renewing the moment
//   the user logs out.
//
// - **Failures.** Refused (no flood-scope region), no reply on the first try
//   (a guest login, or firmware without subscriptions) and the like need the
//   user, so the node stops (`stopped`) until they log in again or re-save.
//   Anything after a grant on this connection is treated as transient: a
//   renewal retries every 30 s while the lease lasts, and a lapsed lease is
//   retried with backoff.
//
// Pushes are saved through the same store and retention as requested samples
// (persist.ts), marked `trigger: 'push'`, whether or not this connection holds
// the lease (a refused re-subscribe still routes an older lease's pushes).

import { Errors, Protocol } from '@andyshinn/meshcore-ts';
import { normalizeNodeKey } from '../../shared/telemetry/dto';
import { hexToBytes } from '../../shared/telemetry/lpp';
import {
  LPP_GPS,
  SUBSCRIBE_MAX_SECS,
  type TelemetrySubscriptionEndReason,
  type TelemetrySubscriptionErrorCode,
  type TelemetrySubscriptionLease,
  type TelemetrySubscriptionPhase,
  type TelemetrySubscriptionStatus,
  type TelemetryWatch,
  watchSetProblem,
} from '../../shared/telemetry/subscriptions';
import { adminSessions } from '../bridge/adminSession';
import { emit } from '../events/bus';
import { child } from '../log';
import { stateHolder } from '../state/holder';
import { telemetryStore } from '../storage/telemetry';
import { telemetrySubscriptionStore } from '../storage/telemetrySubscriptions';
import { transportManager } from '../transport/manager';
import { acquireMeshLock } from './meshLock';
import { findTelemetryContact, recordTelemetryPush } from './persist';

const log = child('telemetry');

/** Renew this long before expiry: 20 % of the grant, at most 5 minutes
 *  (the library's own autoRenew lead). */
export const RENEW_LEAD_FRACTION = 0.2;
export const RENEW_LEAD_MAX_MS = 5 * 60_000;
/** Retry a failed renewal this often while the lease lasts (the library's
 *  TELEMETRY_RENEW_RETRY_MS). */
export const RENEW_RETRY_MS = 30_000;
/** Retry a lapsed lease after these waits, then every last one. */
export const LAPSED_RETRY_MS = [60_000, 120_000, 300_000, 600_000, 900_000] as const;
/** Companion firmware before v1.18 (ver code 14) has no branch for responses
 *  it can't match, so it drops every push (companion_radio/MyMesh.cpp
 *  onContactResponse; the `else` that forwards them landed in 1.18.0). */
export const MIN_COMPANION_VER_CODE = 14;

const COPY: Record<Exclude<TelemetrySubscriptionErrorCode, 'failed' | 'unsubscribeFailed'>, string> = {
  refused:
    'The node refused: it needs a default flood-scope region (region default <name>), and a sensor refuses GPS alerts to a shared read-only login',
  noReply: 'No reply: live updates need repeater firmware 1.19+ or sensor firmware 1.18+, and a read-only or admin login',
  guestLogin: 'Guest logins can’t subscribe: log in with the read-only or admin password',
  companionTooOld: 'Your radio’s firmware is older than v1.18 and drops pushed telemetry: update it to use live updates',
  notOnRadio: 'The node isn’t on your radio',
};

/** What the reconciler needs from the session (SessionAdapter). */
export interface SubscriptionSession {
  subscribeTelemetry(
    key: string,
    opts: { minDeltas: TelemetryWatch[]; timeoutSecs?: number; autoRenew?: boolean },
  ): Promise<{
    grantedSecs: number;
    scopeName: string;
    subscribedAt: number;
    expiresAt: number;
    minDeltas: TelemetryWatch[];
  }>;
  unsubscribeTelemetry(key: string): Promise<void>;
  getTelemetrySubscription(key: string): unknown;
  hasRadioContact(key: string): boolean;
}

let getSession: (() => SubscriptionSession) | null = null;

/** Wired by protocol/index.ts (an import would close a cycle through adapterEvents). */
export function wireTelemetrySubscriptionSession(get: () => SubscriptionSession): void {
  getSession = get;
}

interface Entry {
  nodeKey: string;
  wanted: boolean;
  minDeltas: TelemetryWatch[];
  lease: TelemetrySubscriptionLease | null;
  lastPushAt: number | null;
  lastEnd: TelemetrySubscriptionStatus['lastEnd'];
  lastError: TelemetrySubscriptionStatus['lastError'];
  nextAttemptAt: number | null;
  /** Waits used so far after a lapse (index into LAPSED_RETRY_MS). */
  lapses: number;
  /** Needs the user: a new login or a re-save clears it. */
  stopped: boolean;
  /** The node granted at least once on this connection, so a later silence
   *  is the mesh, not the firmware or the login. */
  grantedThisLink: boolean;
  /** An UNSUBSCRIBE should go out. */
  unsubscribe: boolean;
  /** A SUBSCRIBE went unanswered: the node may have applied it and lost
   *  only the reply, so it may push until then (ms) without a lease we can
   *  see. Turning live updates off unsubscribes while this lasts. */
  unconfirmedUntil: number | null;
  /** The last try found no login: nothing is due until one arrives. */
  needsLogin: boolean;
  /** The request in progress (waiting for the lock or the reply). */
  busy: 'subscribing' | 'renewing' | 'unsubscribing' | null;
  running: boolean;
  again: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();
let loaded = false;
/** Aborted when the link drops, so a request still queued for the lock gives up. */
let link = new AbortController();

function load(): void {
  if (loaded) return;
  loaded = true;
  for (const w of telemetrySubscriptionStore.list()) {
    const e = newEntry(w.nodeKey);
    e.wanted = true;
    e.minDeltas = w.minDeltas;
    entries.set(w.nodeKey, e);
  }
}

function newEntry(nodeKey: string): Entry {
  let lastPushAt: number | null = null;
  try {
    lastPushAt = telemetryStore.lastPushAt(nodeKey);
  } catch {
    // A status without its last push beats no status.
  }
  return {
    nodeKey,
    wanted: false,
    minDeltas: [],
    lease: null,
    lastPushAt,
    lastEnd: null,
    lastError: null,
    nextAttemptAt: null,
    lapses: 0,
    stopped: false,
    grantedThisLink: false,
    unsubscribe: false,
    unconfirmedUntil: null,
    needsLogin: false,
    busy: null,
    running: false,
    again: false,
    timer: null,
  };
}

function entryFor(nodeKey: string): Entry {
  load();
  let e = entries.get(nodeKey);
  if (!e) {
    e = newEntry(nodeKey);
    entries.set(nodeKey, e);
  }
  return e;
}

function isConnected(): boolean {
  return transportManager.getState().state === 'connected';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The library's teardown reasons, or an abort from our link controller. */
function isDisconnectError(err: unknown): boolean {
  const message = errorMessage(err);
  return (
    message === 'transport disconnected' ||
    message === 'session stopped' ||
    /no radio attached|not started/i.test(message) ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function isTimeoutError(err: unknown): boolean {
  return (err instanceof Error && err.name === 'ProtocolTimeoutError') || /timed? ?out/i.test(errorMessage(err));
}

function phaseOf(e: Entry): TelemetrySubscriptionPhase {
  if (e.busy) return e.busy;
  if (e.wanted && e.stopped) return 'stopped';
  if (e.nextAttemptAt !== null && (e.wanted || e.lease)) return 'retrying';
  if (e.lease) return 'active';
  return 'waitingLogin';
}

function statusOf(e: Entry): TelemetrySubscriptionStatus {
  return {
    nodeKey: e.nodeKey,
    wanted: e.wanted,
    minDeltas: e.minDeltas.map((w) => ({ ...w })),
    phase: phaseOf(e),
    lease: e.lease ? { ...e.lease, minDeltas: e.lease.minDeltas.map((w) => ({ ...w })) } : null,
    lastPushAt: e.lastPushAt,
    nextAttemptAt: e.nextAttemptAt,
    lastEnd: e.lastEnd,
    lastError: e.lastError,
  };
}

/** Every tracked node: the wanted ones, plus any whose lease or unsubscribe
 *  is still running out. Also served in the app snapshot. */
export function telemetrySubscriptionsSnapshot(): TelemetrySubscriptionStatus[] {
  load();
  return [...entries.values()].map(statusOf);
}

/** One node's status, or null when it isn't tracked. */
export function telemetrySubscriptionStatus(nodeKey: string): TelemetrySubscriptionStatus | null {
  load();
  const e = entries.get(nodeKey);
  return e ? statusOf(e) : null;
}

function publish(): void {
  emit.telemetrySubscriptions({ subscriptions: telemetrySubscriptionsSnapshot() });
}

/** Drop an entry nothing wants and nothing is running out on. */
/** An unwanted node whose UNSUBSCRIBE failed while an unanswered SUBSCRIBE
 *  may still be live: kept, so the failure stays visible until then. */
function holdsFailedStop(e: Entry, now = Date.now()): boolean {
  return !e.wanted && e.lastError?.code === 'unsubscribeFailed' && e.unconfirmedUntil !== null && e.unconfirmedUntil > now;
}

function gc(e: Entry): void {
  if (e.wanted || e.lease || e.unsubscribe || e.busy || e.running || holdsFailedStop(e)) return;
  if (e.timer) clearTimeout(e.timer);
  entries.delete(e.nodeKey);
}

function renewAt(lease: TelemetrySubscriptionLease): number {
  return lease.expiresAt - Math.min(RENEW_LEAD_MAX_MS, lease.grantedSecs * 1000 * RENEW_LEAD_FRACTION);
}

function sameWatches(a: readonly TelemetryWatch[], b: readonly TelemetryWatch[]): boolean {
  return (
    a.length === b.length && a.every((w, i) => w.channel === b[i].channel && w.type === b[i].type && w.delta === b[i].delta)
  );
}

type Action = 'subscribe' | 'unsubscribe';

/** What the node needs next, or null. */
function decide(e: Entry, now: number): Action | null {
  if (!isConnected()) return null;
  if (e.unsubscribe) return 'unsubscribe';
  if (!e.wanted || e.stopped) return null;
  if (e.nextAttemptAt !== null && now < e.nextAttemptAt) return null;
  if (!e.lease) return 'subscribe';
  if (!sameWatches(e.lease.minDeltas, e.minDeltas)) return 'subscribe';
  return now >= renewAt(e.lease) ? 'subscribe' : null;
}

type Preflight = 'go' | 'wait' | { code: TelemetrySubscriptionErrorCode; message: string };

/** Checks before a SUBSCRIBE leaves: nothing that would only time out or be
 *  dropped is sent. */
function preflight(e: Entry): Preflight {
  const verCode = stateHolder().getDeviceInfo().firmwareVerCode;
  // 0 is "not reported yet"; the handshake reads it long before any login.
  if (verCode > 0 && verCode < MIN_COMPANION_VER_CODE) return { code: 'companionTooOld', message: COPY.companionTooOld };
  const login = adminSessions.getSession(`c:${e.nodeKey}`) ?? adminSessions.getSession(e.nodeKey);
  if (!login) return 'wait';
  const role = login.aclRole ?? (login.role === 'admin' ? 'admin' : null);
  // A legacy login reply carries no ACL byte (null): let the node decide.
  if (role === 'guest') return { code: 'guestLogin', message: COPY.guestLogin };
  if (!getSession?.().hasRadioContact(`c:${e.nodeKey}`)) return { code: 'notOnRadio', message: COPY.notOnRadio };
  return 'go';
}

function stop(e: Entry, code: TelemetrySubscriptionErrorCode, message: string): void {
  e.stopped = true;
  e.nextAttemptAt = null;
  e.lastError = { code, message, at: Date.now() };
  log.info(`telemetry subscription to ${e.nodeKey.slice(0, 12)} stopped: ${code}`);
}

/** Schedule the next try after a transient failure: within the lease, the
 *  renewal cadence; after it, backoff. */
function retryLater(e: Entry, now: number): void {
  if (e.lease && now + RENEW_RETRY_MS < e.lease.expiresAt) {
    e.nextAttemptAt = now + RENEW_RETRY_MS;
    return;
  }
  e.nextAttemptAt = now + LAPSED_RETRY_MS[Math.min(e.lapses, LAPSED_RETRY_MS.length - 1)];
  e.lapses += 1;
}

/** Run the node's reconciler, or note that it must run again. */
function schedule(e: Entry): void {
  if (e.running) {
    e.again = true;
    return;
  }
  e.running = true;
  if (e.timer) {
    clearTimeout(e.timer);
    e.timer = null;
  }
  void reconcile(e)
    .catch((err) => log.error(`telemetry subscription for ${e.nodeKey.slice(0, 12)} threw: ${errorMessage(err)}`))
    .finally(() => {
      e.running = false;
      if (e.again) {
        e.again = false;
        schedule(e);
        return;
      }
      arm(e);
      gc(e);
      publish();
    });
}

/** Wake the reconciler when the next renewal or retry is due. */
function arm(e: Entry): void {
  if (e.timer) clearTimeout(e.timer);
  e.timer = null;
  if (isConnected() && holdsFailedStop(e)) {
    // Forget the node once the unanswered SUBSCRIBE can no longer be live.
    e.timer = setTimeout(
      () => {
        e.timer = null;
        e.unconfirmedUntil = null;
        gc(e);
        publish();
      },
      Math.max(0, (e.unconfirmedUntil as number) - Date.now()),
    );
    e.timer.unref?.();
    return;
  }
  if (!isConnected() || !e.wanted || e.stopped || e.needsLogin) return;
  const at = e.nextAttemptAt ?? (e.lease ? renewAt(e.lease) : null);
  if (at === null) return;
  e.timer = setTimeout(
    () => {
      e.timer = null;
      schedule(e);
    },
    Math.max(0, at - Date.now()),
  );
  e.timer.unref?.();
}

async function reconcile(e: Entry): Promise<void> {
  const action = decide(e, Date.now());
  if (!action) return;
  if (action === 'subscribe') {
    const pre = preflight(e);
    e.needsLogin = pre === 'wait';
    if (pre === 'wait') return;
    if (pre !== 'go') {
      stop(e, pre.code, pre.message);
      return;
    }
  }
  e.busy = action === 'unsubscribe' ? 'unsubscribing' : e.lease ? 'renewing' : 'subscribing';
  e.nextAttemptAt = null;
  publish();
  let release: () => void;
  try {
    release = await acquireMeshLock('subscribe', e.nodeKey, link.signal);
  } catch {
    // The link dropped while queued; onLinkDown has reset the node.
    e.busy = null;
    return;
  }
  try {
    // Things may have moved while we queued (a toggle, a logout).
    if (decide(e, Date.now()) !== action) {
      e.again = true;
      return;
    }
    if (action === 'subscribe') {
      const pre = preflight(e);
      e.needsLogin = pre === 'wait';
      if (pre === 'wait') return;
      if (pre !== 'go') {
        stop(e, pre.code, pre.message);
        return;
      }
      await subscribeNow(e);
    } else {
      await unsubscribeNow(e);
    }
    // Whatever happened, look again: a toggle during the request, say.
    e.again = true;
  } finally {
    e.busy = null;
    release();
  }
}

async function subscribeNow(e: Entry): Promise<void> {
  const session = getSession?.();
  if (!session) return;
  const minDeltas = e.minDeltas.map((w) => ({ ...w }));
  const now = Date.now();
  try {
    // autoRenew stays off: renewals go through the mesh lock (see the header).
    const sub = await session.subscribeTelemetry(`c:${e.nodeKey}`, {
      minDeltas,
      timeoutSecs: SUBSCRIBE_MAX_SECS,
      autoRenew: false,
    });
    e.lease = {
      grantedSecs: sub.grantedSecs,
      scopeName: sub.scopeName,
      subscribedAt: sub.subscribedAt,
      expiresAt: sub.expiresAt,
      minDeltas: sub.minDeltas.map((w) => ({ channel: w.channel, type: w.type, delta: w.delta })),
    };
    e.lastError = null;
    e.lapses = 0;
    e.grantedThisLink = true;
    // The grant replaces whatever an unanswered SUBSCRIBE set up.
    e.unconfirmedUntil = null;
    log.info(
      `telemetry subscription to ${e.nodeKey.slice(0, 12)}: ${sub.grantedSecs} s under "${sub.scopeName}" (${minDeltas.length} watched)`,
    );
  } catch (err) {
    if (!isConnected()) return;
    if (isDisconnectError(err)) {
      // The library saw the link go before we did; don't spin on it.
      e.nextAttemptAt = Date.now() + RENEW_RETRY_MS;
      return;
    }
    const message = errorMessage(err);
    log.warn(`telemetry subscription to ${e.nodeKey.slice(0, 12)} failed: ${message}`);
    if (isTimeoutError(err)) {
      // Only the reply may have been lost: the node may hold the lease,
      // started any time up to now (as the library counts it).
      e.unconfirmedUntil = Math.max(e.unconfirmedUntil ?? 0, Date.now() + SUBSCRIBE_MAX_SECS * 1000);
    }
    if (err instanceof Errors.TelemetrySubscribeRefusedError) {
      stop(e, 'refused', COPY.refused);
    } else if (err instanceof Errors.UnknownContactError || /unknown contact/i.test(message)) {
      stop(e, 'notOnRadio', COPY.notOnRadio);
    } else if (err instanceof RangeError) {
      stop(e, 'failed', message);
    } else if (isTimeoutError(err) && !e.grantedThisLink) {
      stop(e, 'noReply', COPY.noReply);
    } else {
      e.lastError = { code: isTimeoutError(err) ? 'noReply' : 'failed', message, at: now };
      retryLater(e, Date.now());
    }
  }
}

async function unsubscribeNow(e: Entry): Promise<void> {
  const session = getSession?.();
  e.unsubscribe = false;
  if (!session) return;
  try {
    await session.unsubscribeTelemetry(`c:${e.nodeKey}`);
    // The library's `telemetrySubscriptionEnded` ('unsubscribed') clears the
    // lease when it tracked one; a node it didn't track has none here either.
    e.lease = null;
    e.unconfirmedUntil = null;
    e.lastError = null;
  } catch (err) {
    if (!isConnected() || isDisconnectError(err)) return;
    const message = errorMessage(err);
    log.warn(`telemetry unsubscribe from ${e.nodeKey.slice(0, 12)} failed: ${message}`);
    // The node keeps its lease (and pushing) until it ends.
    e.lastError = {
      code: 'unsubscribeFailed',
      message: isTimeoutError(err) ? 'The node didn’t confirm: it may keep pushing until its lease ends' : message,
      at: Date.now(),
    };
  }
}

// ---- Commands ---------------------------------------------------------------

export type SetSubscriptionResult =
  | { status: 'ok'; subscription: TelemetrySubscriptionStatus }
  | { status: 'invalid'; message: string }
  /** Not a repeater or sensor the app knows. */
  | { status: 'unsupportedNode'; message: string };

/** Validate thresholds the way the node will read them: the shared rules,
 *  then the library's own encoder (sizes, ranges, unwatchable types). */
export function telemetryWatchProblem(minDeltas: readonly TelemetryWatch[]): string | null {
  const problem = watchSetProblem(minDeltas);
  if (problem) return problem;
  try {
    Protocol.encodeTelemetryMinDeltas(minDeltas);
  } catch (err) {
    return errorMessage(err);
  }
  return null;
}

/**
 * Want live telemetry from a node, with these thresholds (persisted). Starts
 * it now when this connection is logged in to the node, else when the user
 * next logs in. Returns at once; progress and outcome arrive as
 * `telemetrySubscriptions` pushes.
 */
export function setTelemetrySubscription(nodeKey: string, minDeltas: readonly TelemetryWatch[]): SetSubscriptionResult {
  const contact = findTelemetryContact(nodeKey);
  if (contact?.kind !== 'repeater' && contact?.kind !== 'sensor') {
    return { status: 'unsupportedNode', message: 'Live updates need a repeater or sensor contact' };
  }
  if (contact.kind === 'repeater' && minDeltas.some((w) => w.type === LPP_GPS)) {
    return { status: 'invalid', message: 'Repeaters can’t watch GPS: only a 1.19 sensor detects movement' };
  }
  const problem = telemetryWatchProblem(minDeltas);
  if (problem) return { status: 'invalid', message: problem };
  const watches = minDeltas.map((w) => ({ channel: w.channel, type: w.type, delta: w.delta }));
  telemetrySubscriptionStore.put(nodeKey, watches);
  const e = entryFor(nodeKey);
  e.wanted = true;
  e.minDeltas = watches;
  e.stopped = false;
  e.needsLogin = false;
  e.unsubscribe = false;
  e.nextAttemptAt = null;
  e.lapses = 0;
  if (e.lastError?.code !== 'unsubscribeFailed') e.lastError = null;
  schedule(e);
  publish();
  return { status: 'ok', subscription: statusOf(e) };
}

/** Stop live telemetry from a node: forget it, and unsubscribe when this
 *  connection holds (or may be about to hold) a lease. Returns at once. */
export function clearTelemetrySubscription(nodeKey: string): TelemetrySubscriptionStatus | null {
  telemetrySubscriptionStore.delete(nodeKey);
  load();
  const e = entries.get(nodeKey);
  if (!e) return null;
  e.wanted = false;
  e.stopped = false;
  e.nextAttemptAt = null;
  e.lastError = null;
  const tracked = isConnected() && getSession?.().getTelemetrySubscription(`c:${nodeKey}`) != null;
  const unconfirmed = e.unconfirmedUntil !== null && e.unconfirmedUntil > Date.now();
  e.unsubscribe = isConnected() && (e.lease !== null || e.busy !== null || tracked || unconfirmed);
  if (e.unsubscribe || e.running) schedule(e);
  else gc(e);
  publish();
  return entries.has(nodeKey) ? statusOf(e) : null;
}

/** A login to the node succeeded (routes/repeater.ts): restore its live
 *  updates. Clears a stop, since the login may be the fix (a better role). */
export function noteRepeaterLogin(contactKey: string): void {
  const nodeKey = normalizeNodeKey(contactKey);
  if (!nodeKey) return;
  load();
  const e = entries.get(nodeKey);
  if (!e?.wanted) return;
  e.stopped = false;
  e.needsLogin = false;
  e.nextAttemptAt = null;
  e.lapses = 0;
  schedule(e);
  publish();
}

// ---- Library events ---------------------------------------------------------

export interface TelemetryPushLike {
  contactKey: string;
  receivedAt: number;
  payloadHex: string;
}

/** `telemetryPush`: save it as a pushed sample. */
export function onTelemetryPush(push: TelemetryPushLike): void {
  const nodeKey = normalizeNodeKey(push.contactKey);
  const raw = hexToBytes(push.payloadHex);
  if (!nodeKey || !raw) return;
  recordTelemetryPush(nodeKey, raw, push.receivedAt);
  // Not loaded yet: nothing tracked, and a later load reads lastPushAt from the store.
  const e = loaded ? entries.get(nodeKey) : undefined;
  if (e) {
    e.lastPushAt = push.receivedAt;
    publish();
  }
}

/** `telemetrySubscriptionEnded`: the library stopped tracking a lease. */
export function onTelemetrySubscriptionEnded(ev: {
  contactKey: string;
  reason: TelemetrySubscriptionEndReason;
  error?: string;
}): void {
  const nodeKey = normalizeNodeKey(ev.contactKey);
  // Nothing is tracked before the first load, so there's nothing to end.
  if (!nodeKey || !loaded) return;
  const e = entries.get(nodeKey);
  if (!e) return;
  const now = Date.now();
  e.lease = null;
  e.lastEnd = { reason: ev.reason, at: now, ...(ev.error !== undefined ? { error: ev.error } : {}) };
  if (ev.reason === 'expired' && e.wanted && !e.stopped && !e.busy) {
    // Renewals didn't get through in time: keep trying, with backoff.
    if (e.nextAttemptAt === null || e.nextAttemptAt <= now) retryLater(e, now);
    if (ev.error) e.lastError = { code: isTimeoutError(ev.error) ? 'noReply' : 'failed', message: ev.error, at: now };
  }
  if (ev.reason === 'unsubscribed' && e.lastError?.code === 'unsubscribeFailed') e.lastError = null;
  if (!e.running) {
    arm(e);
    gc(e);
  }
  publish();
}

/** The radio link went down: every lease and queued request belongs to it.
 *  Wanted nodes wait for the next login on the next connection. */
export function onTelemetryLinkDown(): void {
  link.abort();
  link = new AbortController();
  // Nothing loaded means nothing tracked: and no DB reads from a teardown.
  if (!loaded) return;
  for (const e of [...entries.values()]) {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    e.lease = null;
    e.grantedThisLink = false;
    e.unsubscribe = false;
    e.unconfirmedUntil = null;
    e.nextAttemptAt = null;
    e.lapses = 0;
    if (!e.running) gc(e);
  }
  publish();
}

/** Subscribe to the library's subscription events. Called from
 *  adapterEvents.wireSessionEvents. */
export function wireTelemetrySubscriptionEvents(events: {
  on(event: 'telemetryPush', fn: (p: TelemetryPushLike) => void): unknown;
  on(
    event: 'telemetrySubscriptionEnded',
    fn: (e: { contactKey: string; reason: TelemetrySubscriptionEndReason; error?: string }) => void,
  ): unknown;
  on(event: 'transportState', fn: (state: string) => void): unknown;
}): void {
  events.on('telemetryPush', (p) => {
    try {
      onTelemetryPush(p);
    } catch (err) {
      log.warn(`telemetry push not saved: ${errorMessage(err)}`);
    }
  });
  events.on('telemetrySubscriptionEnded', onTelemetrySubscriptionEnded);
  events.on('transportState', (state) => {
    if (state !== 'connected') onTelemetryLinkDown();
  });
}

/** Test seam: forget everything in memory (the store is per test DB). */
export function resetTelemetrySubscriptions(): void {
  for (const e of entries.values()) if (e.timer) clearTimeout(e.timer);
  entries.clear();
  loaded = false;
  link.abort();
  link = new AbortController();
}
