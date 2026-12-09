import { Errors } from '@andyshinn/meshcore-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AdminSessionState, adminSessions } from '../../../src/main/bridge/adminSession';
import { bus } from '../../../src/main/events/bus';
import { stateHolder } from '../../../src/main/state/holder';
import { telemetryStore } from '../../../src/main/storage/telemetry';
import { telemetrySubscriptionStore } from '../../../src/main/storage/telemetrySubscriptions';
import { meshLockHolder, tryAcquireMeshLock } from '../../../src/main/telemetry/meshLock';
import {
  clearTelemetrySubscription,
  LAPSED_RETRY_MS,
  noteRepeaterLogin,
  onTelemetryLinkDown,
  onTelemetryPush,
  onTelemetrySubscriptionEnded,
  RENEW_RETRY_MS,
  resetTelemetrySubscriptions,
  type SubscriptionSession,
  setTelemetrySubscription,
  telemetrySubscriptionStatus,
  wireTelemetrySubscriptionSession,
} from '../../../src/main/telemetry/subscriptions';
import { transportManager } from '../../../src/main/transport/manager';
import type { TelemetryWatch } from '../../../src/shared/telemetry/subscriptions';
import type { TelemetrySavedPayload } from '../../../src/shared/telemetry/types';
import type { Contact, RepeaterAclRole } from '../../../src/shared/types';

const PK = 'ab'.repeat(32);
const KEY = `c:${PK}` as const;
const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const BATTERY: TelemetryWatch[] = [{ channel: 1, type: 116, delta: 0.05 }];
const HOUR = 3_600_000;

const node = (over: Partial<Contact> = {}): Contact => ({
  key: KEY,
  publicKeyHex: PK,
  name: 'Hilltop',
  kind: 'repeater',
  ...over,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Grant = Awaited<ReturnType<SubscriptionSession['subscribeTelemetry']>>;

/** A session double whose subscribe/unsubscribe calls wait for the test. */
function fakeSession() {
  const subscribes: Array<{ opts: Parameters<SubscriptionSession['subscribeTelemetry']>[1]; reply: Deferred<Grant> }> = [];
  const unsubscribes: Array<Deferred<void>> = [];
  let tracked = false;
  const session: SubscriptionSession = {
    subscribeTelemetry: vi.fn((_key, opts) => {
      const reply = deferred<Grant>();
      subscribes.push({ opts, reply });
      return reply.promise;
    }),
    unsubscribeTelemetry: vi.fn(() => {
      const reply = deferred<void>();
      unsubscribes.push(reply);
      return reply.promise;
    }),
    getTelemetrySubscription: () => (tracked ? {} : null),
    hasRadioContact: () => true,
  };
  wireTelemetrySubscriptionSession(() => session);
  /** Answer the newest SUBSCRIBE with a grant sent now. */
  const grant = (secs = 3600, minDeltas = BATTERY) => {
    const at = Date.now();
    tracked = true;
    subscribes.at(-1)?.reply.resolve({
      grantedSecs: secs,
      scopeName: 'austin',
      subscribedAt: at,
      expiresAt: at + secs * 1000,
      minDeltas,
    });
  };
  return { session, subscribes, unsubscribes, grant, untrack: () => (tracked = false) };
}

function logIn(role: RepeaterAclRole = 'admin') {
  adminSessions.setSession({
    contactKey: KEY,
    publicKeyHex: PK,
    mode: 'remote',
    role: role === 'admin' ? 'admin' : 'guest',
    permissionsBits: 0,
    aclPermissionsBits: 0,
    aclRole: role,
    firmwareVerLevel: 2,
    loggedInAt: Date.now(),
  });
}

/** Let promise chains (lock hand-over, reconcile) run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  transportManager.setState('connected');
  stateHolder().setContacts([node()]);
});

afterEach(() => {
  resetTelemetrySubscriptions();
  vi.useRealTimers();
  stateHolder().setContacts([]);
  stateHolder().setDeviceInfo?.({ ...stateHolder().getDeviceInfo(), firmwareVerCode: 0 });
  adminSessions.clearAll();
  wireTelemetrySubscriptionSession(() => {
    throw new Error('no session');
  });
});

describe('wanting live updates', () => {
  it('persists the thresholds and waits for a login before sending anything', async () => {
    const fake = fakeSession();

    const res = setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(res).toMatchObject({ status: 'ok', subscription: { wanted: true, phase: 'waitingLogin' } });
    expect(telemetrySubscriptionStore.list()).toEqual([expect.objectContaining({ nodeKey: PK, minDeltas: BATTERY })]);
    expect(fake.session.subscribeTelemetry).not.toHaveBeenCalled();
  });

  it('subscribes once the user logs in, under the mesh lock, renewing by itself rather than autoRenew', async () => {
    const fake = fakeSession();
    setTelemetrySubscription(PK, BATTERY);
    logIn('readOnly');

    noteRepeaterLogin(KEY);
    await flush();

    expect(fake.subscribes).toHaveLength(1);
    expect(fake.subscribes[0].opts).toEqual({ minDeltas: BATTERY, timeoutSecs: 3600, autoRenew: false });
    expect(meshLockHolder()).toMatchObject({ owner: 'subscribe', nodeKey: PK });
    expect(telemetrySubscriptionStatus(PK)?.phase).toBe('subscribing');

    fake.grant();
    await flush();

    expect(meshLockHolder()).toBeNull();
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({
      phase: 'active',
      lease: { grantedSecs: 3600, scopeName: 'austin', expiresAt: T0 + HOUR },
      lastError: null,
    });
  });

  it('subscribes at once when already logged in', async () => {
    const fake = fakeSession();
    logIn();

    setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(fake.subscribes).toHaveLength(1);
  });

  it('queues behind another mesh request instead of sending over it', async () => {
    const fake = fakeSession();
    logIn();
    const release = tryAcquireMeshLock('status', PK);

    setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(fake.subscribes).toHaveLength(0);
    expect(telemetrySubscriptionStatus(PK)?.phase).toBe('subscribing');
    release?.();
    await flush();
    expect(fake.subscribes).toHaveLength(1);
  });

  it('refuses thresholds the node cannot take', () => {
    fakeSession();
    expect(setTelemetrySubscription(PK, [{ channel: 2, type: 104, delta: 1 }])).toMatchObject({ status: 'invalid' });
    expect(setTelemetrySubscription(PK, [])).toMatchObject({ status: 'invalid' });
    expect(setTelemetrySubscription(PK, [{ channel: 1, type: 136, delta: 50 }])).toMatchObject({ status: 'invalid' });
    expect(
      setTelemetrySubscription(
        PK,
        [2, 3, 4, 5].map((ch) => ({ channel: ch, type: 103, delta: 0.5 })),
      ),
    ).toMatchObject({ status: 'invalid' });
    expect(telemetrySubscriptionStore.list()).toEqual([]);
  });

  it('refuses a chat contact', () => {
    fakeSession();
    stateHolder().setContacts([node({ kind: 'chat' })]);
    expect(setTelemetrySubscription(PK, BATTERY)).toMatchObject({ status: 'unsupportedNode' });
  });
});

describe('constraints checked before sending', () => {
  it('does not send for a guest login, and says why', async () => {
    const fake = fakeSession();
    logIn('guest');

    setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(fake.subscribes).toHaveLength(0);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'stopped', lastError: { code: 'guestLogin' } });
  });

  it('does not send through a companion older than v1.18, which drops pushes', async () => {
    const fake = fakeSession();
    stateHolder().setDeviceInfo({ ...stateHolder().getDeviceInfo(), firmwareVerCode: 13 });
    logIn();

    setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(fake.subscribes).toHaveLength(0);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'stopped', lastError: { code: 'companionTooOld' } });
  });
});

describe('failures', () => {
  it('stops on a refusal and tries again on the next login', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();

    fake.subscribes[0].reply.reject(new Errors.TelemetrySubscribeRefusedError(KEY));
    await flush();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(fake.subscribes).toHaveLength(1);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'stopped', lastError: { code: 'refused' } });

    noteRepeaterLogin(KEY);
    await flush();
    expect(fake.subscribes).toHaveLength(2);
  });

  it('stops when the first subscribe gets no reply (guest, or firmware without subscriptions)', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();

    fake.subscribes[0].reply.reject(new Error('binary request timed out after 20000ms'));
    await flush();

    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'stopped', lastError: { code: 'noReply' } });
  });
});

describe('lease and renewal', () => {
  async function active() {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    fake.grant();
    await flush();
    return fake;
  }

  it('renews 5 minutes before an hour lease ends, under the lock', async () => {
    const fake = await active();

    await vi.advanceTimersByTimeAsync(HOUR - 5 * 60_000 - 1);
    expect(fake.subscribes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.subscribes).toHaveLength(2);
    expect(telemetrySubscriptionStatus(PK)?.phase).toBe('renewing');
    expect(meshLockHolder()?.owner).toBe('subscribe');

    fake.grant();
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'active', lease: { expiresAt: Date.now() + HOUR } });
  });

  it('renews a short lease at 80 % of the grant', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    fake.grant(600);
    await flush();

    await vi.advanceTimersByTimeAsync(480_000);
    expect(fake.subscribes).toHaveLength(2);
  });

  it('retries a failed renewal every 30 s while the lease lasts, then backs off after it lapses', async () => {
    const fake = await active();
    await vi.advanceTimersByTimeAsync(HOUR - 5 * 60_000);
    fake.subscribes[1].reply.reject(new Error('binary request timed out after 20000ms'));
    await flush();

    // A timeout after a grant is the mesh, not the firmware: keep trying.
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({
      phase: 'retrying',
      nextAttemptAt: Date.now() + RENEW_RETRY_MS,
    });
    await vi.advanceTimersByTimeAsync(RENEW_RETRY_MS);
    expect(fake.subscribes).toHaveLength(3);

    // The library ends the lease at expiry.
    fake.subscribes[2].reply.reject(new Error('binary request timed out after 20000ms'));
    await flush();
    await vi.advanceTimersByTimeAsync(T0 + HOUR - Date.now());
    onTelemetrySubscriptionEnded({ contactKey: KEY, reason: 'expired', error: 'timed out' });
    // Drain the 30 s retries that were still due inside the lease.
    for (const s of fake.subscribes.slice(3)) s.reply.reject(new Error('timed out'));
    await flush();

    const st = telemetrySubscriptionStatus(PK);
    expect(st).toMatchObject({ phase: 'retrying', lease: null, lastEnd: { reason: 'expired' } });
    expect(st?.nextAttemptAt).toBeGreaterThan(Date.now());
    expect((st?.nextAttemptAt ?? 0) - Date.now()).toBeLessThanOrEqual(LAPSED_RETRY_MS.at(-1) as number);
  });

  it('re-subscribes with new thresholds instead of waiting for the renewal', async () => {
    const fake = await active();
    const both: TelemetryWatch[] = [...BATTERY, { channel: 2, type: 103, delta: 0.5 }];

    setTelemetrySubscription(PK, both);
    await flush();

    expect(fake.subscribes).toHaveLength(2);
    expect(fake.subscribes[1].opts.minDeltas).toEqual(both);
  });

  it('stops renewing once the login is gone', async () => {
    const fake = await active();
    adminSessions.clearAll();

    await vi.advanceTimersByTimeAsync(HOUR - 1);

    expect(fake.subscribes).toHaveLength(1);
  });
});

describe('stopping', () => {
  it('unsubscribes a held lease and forgets the node once the node confirms', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    fake.grant();
    await flush();

    clearTelemetrySubscription(PK);
    await flush();
    expect(telemetrySubscriptionStore.list()).toEqual([]);
    expect(fake.unsubscribes).toHaveLength(1);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ wanted: false, phase: 'unsubscribing' });

    fake.untrack();
    fake.unsubscribes[0].resolve();
    onTelemetrySubscriptionEnded({ contactKey: KEY, reason: 'unsubscribed' });
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toBeNull();
  });

  it('keeps showing the lease when the node does not confirm the unsubscribe', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    fake.grant();
    await flush();

    clearTelemetrySubscription(PK);
    await flush();
    fake.unsubscribes[0].reject(new Error('binary request timed out after 20000ms'));
    await flush();

    expect(telemetrySubscriptionStatus(PK)).toMatchObject({
      wanted: false,
      lease: { expiresAt: T0 + HOUR },
      lastError: { code: 'unsubscribeFailed' },
    });
    onTelemetrySubscriptionEnded({ contactKey: KEY, reason: 'expired' });
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toBeNull();
  });

  it('forgets a node with no lease without sending anything', async () => {
    const fake = fakeSession();
    setTelemetrySubscription(PK, BATTERY);
    await flush();

    expect(clearTelemetrySubscription(PK)).toBeNull();
    expect(fake.unsubscribes).toHaveLength(0);
  });
});

describe('stopping after an unanswered subscribe', () => {
  /** A node that may have applied the SUBSCRIBE and lost only its reply. */
  async function unanswered() {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    // The node may apply it any time before the timeout is seen.
    await vi.advanceTimersByTimeAsync(20_000);
    fake.subscribes[0].reply.reject(new Error('binary request timed out after 20000ms'));
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ phase: 'stopped', lastError: { code: 'noReply' } });
    return fake;
  }

  it('still sends UNSUBSCRIBE, then forgets the node', async () => {
    const fake = await unanswered();

    clearTelemetrySubscription(PK);
    await flush();
    expect(fake.session.unsubscribeTelemetry).toHaveBeenCalledWith(KEY);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ wanted: false, phase: 'unsubscribing' });

    fake.unsubscribes[0].resolve();
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toBeNull();
  });

  it('reports a failed UNSUBSCRIBE until the unanswered lease would have ended', async () => {
    const fake = await unanswered();
    clearTelemetrySubscription(PK);
    await flush();

    fake.unsubscribes[0].reject(new Error('binary request timed out after 20000ms'));
    await flush();
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ wanted: false, lastError: { code: 'unsubscribeFailed' } });

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(telemetrySubscriptionStatus(PK)).toBeNull();
  });

  it('counts the unanswered lease from the timeout, not the send', async () => {
    const fake = await unanswered();
    // An hour after the send, but inside an hour of the timeout.
    await vi.advanceTimersByTimeAsync(HOUR - 10_000);

    clearTelemetrySubscription(PK);
    await flush();
    expect(fake.session.unsubscribeTelemetry).toHaveBeenCalledWith(KEY);
  });

  it('sends nothing once the unanswered lease would have ended', async () => {
    const fake = await unanswered();
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(clearTelemetrySubscription(PK)).toBeNull();
    await flush();
    expect(fake.session.unsubscribeTelemetry).not.toHaveBeenCalled();
  });
});

describe('disconnects and restarts', () => {
  it('drops the lease on a link drop and waits for the next login, not the reconnect', async () => {
    const fake = fakeSession();
    logIn();
    setTelemetrySubscription(PK, BATTERY);
    await flush();
    fake.grant();
    await flush();

    transportManager.setState('idle');
    adminSessions.clearAll();
    onTelemetrySubscriptionEnded({ contactKey: KEY, reason: 'disconnected' });
    onTelemetryLinkDown();
    transportManager.setState('connected');
    await vi.advanceTimersByTimeAsync(HOUR);

    expect(fake.subscribes).toHaveLength(1);
    expect(telemetrySubscriptionStatus(PK)).toMatchObject({
      phase: 'waitingLogin',
      lease: null,
      lastEnd: { reason: 'disconnected' },
    });

    logIn();
    noteRepeaterLogin(KEY);
    await flush();
    expect(fake.subscribes).toHaveLength(2);
  });

  it('gives up a subscribe still queued for the lock when the link drops', async () => {
    const fake = fakeSession();
    logIn();
    const release = tryAcquireMeshLock('telemetry', PK);
    setTelemetrySubscription(PK, BATTERY);
    await flush();

    transportManager.setState('idle');
    onTelemetryLinkDown();
    release?.();
    await flush();

    expect(fake.subscribes).toHaveLength(0);
    expect(meshLockHolder()).toBeNull();
  });

  it('restores what was wanted after an app restart, waiting for a login', async () => {
    fakeSession();
    setTelemetrySubscription(PK, BATTERY);
    resetTelemetrySubscriptions();

    expect(telemetrySubscriptionStatus(PK)).toMatchObject({ wanted: true, minDeltas: BATTERY, phase: 'waitingLogin' });
  });

  it('one login per node: logins to several wanted nodes send one subscribe each, in turn', async () => {
    const fake = fakeSession();
    const other = 'cd'.repeat(32);
    stateHolder().setContacts([node(), node({ key: `c:${other}`, publicKeyHex: other, name: 'Valley', kind: 'sensor' })]);
    setTelemetrySubscription(PK, BATTERY);
    setTelemetrySubscription(other, BATTERY);
    logIn();
    adminSessions.setSession({
      ...(adminSessions.getSession(KEY) as AdminSessionState),
      contactKey: `c:${other}`,
      publicKeyHex: other,
    });

    noteRepeaterLogin(KEY);
    noteRepeaterLogin(`c:${other}`);
    await flush();
    expect(fake.subscribes).toHaveLength(1);
    fake.grant();
    await flush();
    expect(fake.subscribes).toHaveLength(2);
  });
});

describe('pushes', () => {
  it('saves a push as a pushed sample through the request store and notes it on the status', async () => {
    fakeSession();
    setTelemetrySubscription(PK, BATTERY);
    const saved: TelemetrySavedPayload[] = [];
    bus.on('telemetrySaved', (p: TelemetrySavedPayload) => saved.push(p));

    onTelemetryPush({ contactKey: KEY, receivedAt: T0 + 5_000, payloadHex: '017401a90000' });

    expect(saved).toHaveLength(1);
    expect(saved[0].request).toMatchObject({
      nodeKey: PK,
      trigger: 'push',
      outcome: 'ok',
      requestedAt: T0 + 5_000,
      roundTripMs: null,
      route: null,
      readings: [expect.objectContaining({ ch: 1, typeId: 116, value: 4.25 })],
    });
    expect(telemetryStore.list(PK)[0]).toMatchObject({ trigger: 'push' });
    expect(telemetrySubscriptionStatus(PK)?.lastPushAt).toBe(T0 + 5_000);
  });

  it('saves a push from a node it does not track (an older lease still pushing)', () => {
    onTelemetryPush({ contactKey: KEY, receivedAt: T0, payloadHex: '017401a9' });
    expect(telemetryStore.list(PK)).toHaveLength(1);
    expect(telemetrySubscriptionStatus(PK)).toBeNull();
  });
});
