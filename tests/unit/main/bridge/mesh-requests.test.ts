import { Buffer } from 'node:buffer';
import { Protocol } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BridgeMeshRequests, LOCK_WAIT_MAX_MS, meshRequestSpec } from '../../../../src/main/bridge/meshRequests';
import { meshLockHolder, resetMeshLock, tryAcquireMeshLock } from '../../../../src/main/telemetry/meshLock';
import { APP_OWNER } from '../../../../src/main/transport/replyRouter';

const { CMD, RESP, PUSH } = Protocol;

const KEY = Array.from({ length: 32 }, (_, i) => i + 1);
const KEY_HEX = Buffer.from(KEY).toString('hex');
const login = Uint8Array.from([CMD.SEND_LOGIN, ...KEY, ...Buffer.from('pw')]);
const binaryReq = Uint8Array.from([CMD.SEND_BINARY_REQ, ...KEY, 0x01]);

/** RESP_SENT: [06][flood][tag 4][est_timeout 4 LE]. */
function sent(tag: number[], estimateMs: number): Buffer {
  const frame = Buffer.alloc(10);
  frame[0] = RESP.SENT;
  Buffer.from(tag).copy(frame, 2);
  frame.writeUInt32LE(estimateMs, 6);
  return frame;
}

afterEach(() => {
  resetMeshLock();
  vi.useRealTimers();
});

function gate() {
  const warnings: string[] = [];
  return { requests: new BridgeMeshRequests({ warn: (m) => warnings.push(m) }), warnings };
}

describe('meshRequestSpec', () => {
  it('knows the requests that take the radio’s one pending slot', () => {
    for (const frame of [
      login,
      [CMD.SEND_STATUS_REQ, ...KEY],
      [CMD.SEND_TELEMETRY_REQ, 0, 0, 0, ...KEY],
      binaryReq,
      [CMD.SEND_ANON_REQ, ...KEY, 1],
      [CMD.SEND_PATH_DISCOVERY_REQ, 0, ...KEY],
    ]) {
      expect(meshRequestSpec(Uint8Array.from(frame)), `cmd ${frame[0]}`).not.toBeNull();
    }
  });

  it('leaves other commands, and the radio’s own telemetry, alone', () => {
    for (const frame of [
      [CMD.SEND_TXT_MSG, 0, 0, 0, 0, 0, 0, ...KEY.slice(0, 6), 104, 105],
      [CMD.SEND_TELEMETRY_REQ, 0, 0, 0],
      [CMD.SEND_TRACE_PATH, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [CMD.GET_DEVICE_TIME],
      [CMD.SEND_LOGIN, ...KEY.slice(0, 10)],
    ]) {
      expect(meshRequestSpec(Uint8Array.from(frame)), `cmd ${frame[0]}`).toBeNull();
    }
  });
});

describe('BridgeMeshRequests', () => {
  it('takes the mesh lock for a client’s login and keeps it until the login reply is pushed', async () => {
    const { requests } = gate();
    const hold = await requests.acquire(login, 'phone');
    expect(meshLockHolder()).toMatchObject({ owner: 'bridge', nodeKey: KEY_HEX });

    hold?.writing();
    hold?.onReply(sent([1, 2, 3, 4], 3000));
    requests.onFrame(Buffer.from([PUSH.STATUS_RESPONSE, 0]));
    expect(meshLockHolder()).not.toBeNull();
    requests.onFrame(Buffer.from([PUSH.LOGIN_SUCCESS, 1, ...KEY.slice(0, 6)]));
    expect(meshLockHolder()).toBeNull();
  });

  it('gives the lock up when the radio refuses the request', async () => {
    const { requests } = gate();
    const hold = await requests.acquire(login, 'phone');
    hold?.onReply(Buffer.from([RESP.ERR, 2]));
    expect(meshLockHolder()).toBeNull();
  });

  it('ignores a reply push that arrives before RESP_SENT', async () => {
    const { requests } = gate();
    await requests.acquire(login, 'phone');
    requests.onFrame(Buffer.from([PUSH.LOGIN_SUCCESS, 1, ...KEY.slice(0, 6)]));
    expect(meshLockHolder()).not.toBeNull();
  });

  it('matches a binary reply by RESP_SENT’s tag', async () => {
    const { requests } = gate();
    const hold = await requests.acquire(binaryReq, 'phone');
    hold?.onReply(sent([9, 8, 7, 6], 3000));
    requests.onFrame(Buffer.from([PUSH.BINARY_RESPONSE, 0, 1, 1, 1, 1, 0xaa]));
    expect(meshLockHolder()).not.toBeNull();
    requests.onFrame(Buffer.from([PUSH.BINARY_RESPONSE, 0, 9, 8, 7, 6, 0xaa]));
    expect(meshLockHolder()).toBeNull();
  });

  it('gives the lock up once the request’s own round-trip estimate runs out', async () => {
    vi.useFakeTimers();
    const { requests } = gate();
    const hold = await requests.acquire(login, 'phone');
    hold?.onReply(sent([1, 2, 3, 4], 20_000));
    await vi.advanceTimersByTimeAsync(24_999);
    expect(meshLockHolder()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(meshLockHolder()).toBeNull();
  });

  it('gives the lock up when the radio never answers the command, counting from its write', async () => {
    vi.useFakeTimers();
    const { requests } = gate();
    const hold = await requests.acquire(login, 'phone');
    // Waiting for its turn on the link does not use up the reply wait.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(meshLockHolder()).not.toBeNull();
    hold?.writing();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(meshLockHolder()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(meshLockHolder()).toBeNull();
  });

  it('waits for coresense’s own request to finish first', async () => {
    const release = tryAcquireMeshLock('login', 'ab');
    const { requests } = gate();
    let held = false;
    const acquiring = requests.acquire(login, 'phone').then((hold) => {
      held = true;
      return hold;
    });
    await Promise.resolve();
    expect(held).toBe(false);
    release?.();
    expect(await acquiring).not.toBeNull();
    expect(meshLockHolder()).toMatchObject({ owner: 'bridge' });
  });

  it('sends anyway, unlocked, when the lock is never freed', async () => {
    vi.useFakeTimers();
    tryAcquireMeshLock('telemetry', 'ab');
    const { requests, warnings } = gate();
    const acquiring = requests.acquire(login, 'phone');
    await vi.advanceTimersByTimeAsync(LOCK_WAIT_MAX_MS);
    expect(await acquiring).toBeNull();
    expect(meshLockHolder()).toMatchObject({ owner: 'telemetry' });
    expect(warnings).toHaveLength(1);
  });

  it('frees the lock when the link resets or the bridge closes', async () => {
    const { requests } = gate();
    await requests.acquire(login, 'phone');
    requests.reset();
    expect(meshLockHolder()).toBeNull();
    await requests.acquire(login, 'phone');
    requests.close();
    expect(meshLockHolder()).toBeNull();
    expect(await requests.acquire(login, 'phone')).toBeNull();
  });

  it('ignores another node’s push of the same kind', async () => {
    const { requests } = gate();
    const hold = await requests.acquire(Uint8Array.from([CMD.SEND_TELEMETRY_REQ, 0, 0, 0, ...KEY]), 'phone');
    hold?.onReply(sent([1, 2, 3, 4], 3000));
    // The radio's own telemetry, read by coresense meanwhile.
    requests.onFrame(Buffer.from([PUSH.TELEMETRY_RESPONSE, 0, 0xee, 0xee, 0xee, 0xee, 0xee, 0xee, 1]));
    expect(meshLockHolder()).not.toBeNull();
    requests.onFrame(Buffer.from([PUSH.TELEMETRY_RESPONSE, 0, ...KEY.slice(0, 6), 1]));
    expect(meshLockHolder()).toBeNull();
  });

  describe('pushOwner', () => {
    const loginOk = Buffer.from([PUSH.LOGIN_SUCCESS, 1, ...KEY.slice(0, 6)]);

    it('gives a client’s reply push to that client', async () => {
      const { requests } = gate();
      const hold = await requests.acquire(login, 'phone');
      expect(requests.pushOwner(loginOk)).toBeNull();
      hold?.onReply(sent([1, 2, 3, 4], 3000));
      expect(requests.pushOwner(loginOk)).toBe('phone');
      expect(requests.pushOwner(Buffer.from([PUSH.LOGIN_SUCCESS, 1, 9, 9, 9, 9, 9, 9]))).toBeNull();
    });

    it('gives coresense the reply push for the node it holds the lock for', () => {
      const { requests } = gate();
      tryAcquireMeshLock('login', KEY_HEX);
      expect(requests.pushOwner(loginOk)).toBe(APP_OWNER);
      expect(requests.pushOwner(Buffer.from([PUSH.LOGIN_FAIL, 0, 9, 9, 9, 9, 9, 9]))).toBeNull();
      expect(requests.pushOwner(Buffer.from([PUSH.SEND_CONFIRMED, 1, 2, 3, 4]))).toBeNull();
    });

    it('leaves a push everyone’s when nobody holds the lock', () => {
      const { requests } = gate();
      expect(requests.pushOwner(loginOk)).toBeNull();
    });
  });

  it('takes no lock for a command that is not a mesh request', async () => {
    const { requests } = gate();
    expect(await requests.acquire(Uint8Array.from([CMD.GET_DEVICE_TIME]), 'phone')).toBeNull();
    expect(meshLockHolder()).toBeNull();
  });
});
