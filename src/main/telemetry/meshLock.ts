// Radio-wide mesh-request lock.
//
// The companion firmware keeps ONE pending mesh request per radio:
// `clearPendingReqs()` (companion_radio/MyMesh.h) runs on every login, status,
// telemetry, binary-request and path-discovery send, so a second request
// silently kills the reply the first is still waiting for — which the app then
// records as a timeout that was really its own doing. So the awaited requests
// take turns: telemetry, and the admin routes the user waits on (login, ACL,
// neighbours, owner, CLI), plus the status request. The loser of a race gets
// 409 `radio_busy` rather than a queue slot — the UI disables those buttons
// while telemetry holds the lock, so a 409 means a race, not a normal flow.
//
// The status request answers its HTTP call at once and its reply later through
// a WS push, so it holds the lock past its own response: until the reply
// arrives or a deadline passes (routes/repeater.ts, #78).
//
// Telemetry subscriptions (telemetry/subscriptions.ts) take it too, as
// 'subscribe': a SUBSCRIBE / UNSUBSCRIBE is a binary request, which clears the
// pending slot like any other, and while one is out its reply can be taken for
// a login or status reply to the same node. Being automatic (restores after a
// login, renewals), they don't take a 409: acquireMeshLock() queues them and a
// release hands the lock straight to the oldest waiter, so a user's request
// racing the hand-over still gets its 409 rather than slipping in between.
//
// A bridge client's mesh requests take it too, as 'bridge' (bridge/
// meshRequests.ts): the client shares this radio's one pending slot. Like
// subscriptions they queue, since the companion protocol has no "busy" answer
// to give the client, and they hold the lock until the radio pushes the
// request's reply or its own estimate of the round trip runs out.
//
// Not covered: the library's own background traffic. CLI and trace are covered although firmware doesn't clear the
// pending slot for them: through meshcore-ts 0.8.x every RESP_SENT is offered
// to the admin FIFO first, so a CLI send or a trace racing a telemetry request
// can swap their RESP_SENTs (a swapped trace resolves telemetry's waiter with
// its TRACE_DATA and fails with "superseded").

export type MeshLockOwner =
  | 'telemetry'
  | 'status'
  | 'login'
  | 'acl'
  | 'neighbours'
  | 'owner'
  | 'cli'
  | 'trace'
  | 'subscribe'
  | 'bridge';

export interface MeshLockHolder {
  owner: MeshLockOwner;
  /** Bare 64-hex key of the node the request went to; null when not known. */
  nodeKey: string | null;
  since: number;
}

let held: (MeshLockHolder & { token: number }) | null = null;
let nextToken = 1;

interface Waiter {
  owner: MeshLockOwner;
  nodeKey: string | null;
  grant: (release: () => void) => void;
}
/** acquireMeshLock() callers, oldest first. */
const waiters: Waiter[] = [];

function take(owner: MeshLockOwner, nodeKey: string | null): () => void {
  const token = nextToken++;
  held = { owner, nodeKey, since: Date.now(), token };
  return () => {
    if (held?.token !== token) return;
    held = null;
    // Hand over before anyone else can see the lock free.
    const next = waiters.shift();
    if (next) next.grant(take(next.owner, next.nodeKey));
  };
}

/** Take the lock, or return null when someone else holds it. The returned
 *  release is idempotent and only ever frees the acquisition it came from, so
 *  a late release after a reset can't free a newer holder. */
export function tryAcquireMeshLock(owner: MeshLockOwner, nodeKey: string | null = null): (() => void) | null {
  if (held) return null;
  return take(owner, nodeKey);
}

/** Wait for the lock, first come first served. Rejects with the signal's
 *  reason if it aborts first (the waiter leaves the queue). */
export function acquireMeshLock(
  owner: MeshLockOwner,
  nodeKey: string | null = null,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!held) return Promise.resolve(take(owner, nodeKey));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const at = waiters.indexOf(waiter);
      if (at >= 0) waiters.splice(at, 1);
      reject(signal?.reason);
    };
    const waiter: Waiter = {
      owner,
      nodeKey,
      grant: (release) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(release);
      },
    };
    waiters.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Who holds the lock right now, or null. */
export function meshLockHolder(): MeshLockHolder | null {
  if (!held) return null;
  const { token: _token, ...holder } = held;
  return holder;
}

/** Run `fn` under the lock. Resolves `{ busy }` without running it when the
 *  lock is held; otherwise `fn`'s value, releasing however `fn` settles. */
export async function withMeshLock<T>(
  owner: MeshLockOwner,
  nodeKey: string | null,
  fn: () => Promise<T>,
): Promise<{ busy: MeshLockHolder } | { busy: null; value: T }> {
  const release = tryAcquireMeshLock(owner, nodeKey);
  if (!release) return { busy: meshLockHolder() as MeshLockHolder };
  try {
    return { busy: null, value: await fn() };
  } finally {
    release();
  }
}

/** The 409 body for a request refused because the lock is held. The message is
 *  the hint the UI shows on the disabled buttons while telemetry holds it. */
export function radioBusyBody(holder: MeshLockHolder): { error: string; code: 'radio_busy'; owner: MeshLockOwner } {
  return {
    error:
      holder.owner === 'telemetry'
        ? 'Waiting for telemetry request'
        : holder.owner === 'subscribe'
          ? 'Waiting for telemetry subscription'
          : 'Waiting for another mesh request',
    code: 'radio_busy',
    owner: holder.owner,
  };
}

/** Test seam: drop any holder and every waiter (they never settle). */
export function resetMeshLock(): void {
  held = null;
  waiters.length = 0;
}
