import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireMeshLock,
  meshLockHolder,
  radioBusyBody,
  resetMeshLock,
  tryAcquireMeshLock,
} from '../../../../src/main/telemetry/meshLock';

afterEach(() => resetMeshLock());

describe('acquireMeshLock', () => {
  it('takes a free lock at once', async () => {
    const release = await acquireMeshLock('subscribe', 'aa');
    expect(meshLockHolder()).toMatchObject({ owner: 'subscribe', nodeKey: 'aa' });
    release();
    expect(meshLockHolder()).toBeNull();
  });

  it('hands the lock to waiters in order, never leaving it free for a 409-taker in between', async () => {
    const first = tryAcquireMeshLock('status', 'aa');
    const order: string[] = [];
    const a = acquireMeshLock('subscribe', 'a').then((rel) => {
      order.push('a');
      return rel;
    });
    const b = acquireMeshLock('subscribe', 'b').then((rel) => {
      order.push('b');
      return rel;
    });

    first?.();
    // Handed over synchronously: a user request racing it still gets busy.
    expect(meshLockHolder()).toMatchObject({ owner: 'subscribe', nodeKey: 'a' });
    expect(tryAcquireMeshLock('login', 'zz')).toBeNull();
    (await a)();
    expect(meshLockHolder()?.nodeKey).toBe('b');
    (await b)();
    expect(order).toEqual(['a', 'b']);
    expect(meshLockHolder()).toBeNull();
  });

  it('an aborted waiter leaves the queue', async () => {
    const first = tryAcquireMeshLock('status', 'aa');
    const ctrl = new AbortController();
    const waiting = acquireMeshLock('subscribe', 'a', ctrl.signal);
    ctrl.abort(new Error('link down'));
    await expect(waiting).rejects.toThrow('link down');
    first?.();
    expect(meshLockHolder()).toBeNull();
  });

  it('names a subscription in the busy body', () => {
    expect(radioBusyBody({ owner: 'subscribe', nodeKey: null, since: 0 }).error).toBe('Waiting for telemetry subscription');
  });
});
