import { Errors } from '@andyshinn/meshcore-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_LOCK_HOLD_MS } from '../../../src/main/api/routes/repeater';
import { type AdminSessionState, adminSessions } from '../../../src/main/bridge/adminSession';
import { emit } from '../../../src/main/events/bus';
import { protocolSession } from '../../../src/main/protocol';
import type { SessionAdapter } from '../../../src/main/protocol/sessionAdapter';
import { getSavedPassword, savePassword } from '../../../src/main/repeater-admin/savedPasswords';
import { setSecretStore } from '../../../src/main/runtime/secretStore';
import { stateHolder } from '../../../src/main/state/holder';
import { meshLockHolder, resetMeshLock, tryAcquireMeshLock } from '../../../src/main/telemetry/meshLock';
import {
  clearTelemetrySubscription,
  resetTelemetrySubscriptions,
  setTelemetrySubscription,
  telemetrySubscriptionStatus,
} from '../../../src/main/telemetry/subscriptions';
import { transportManager } from '../../../src/main/transport/manager';
import type {
  ApiErrorBody,
  OkResponse,
  RepeaterAclResponse,
  RepeaterLoginResponse,
  RepeaterNeighboursResponse,
  RepeaterOwnerResponse,
  RepeaterSavedPasswordResponse,
  RepeaterSessionResponse,
} from '../../../src/shared/api/contract';
import type { Contact } from '../../../src/shared/types';
import { installSessionStub, json, testRoutes } from '../../support/api';
import { makeTestSession } from '../../support/session-harness';

const PK = 'cc'.repeat(32);
const KEY = `c:${PK}`;
const BASE = `/api/repeater/c%3A${PK}`;

type LibLogin = Awaited<ReturnType<SessionAdapter['session']['repeaterLogin']>>;

const LOGIN: LibLogin = {
  permissions: 1,
  role: 'admin',
  pubKeyPrefixHex: PK.slice(0, 12),
  serverTagHex: null,
  aclPermissions: 0x03,
  firmwareVerLevel: 2,
  isAdmin: true,
  mode: 'remote',
  effective: 'flood',
};

const SESSION: AdminSessionState = {
  contactKey: KEY,
  publicKeyHex: PK,
  mode: 'remote',
  role: 'admin',
  permissionsBits: 1,
  aclPermissionsBits: 3,
  aclRole: 'admin',
  firmwareVerLevel: 2,
  loggedInAt: 1_750_000_000_000,
};

const post = (path: string, init: RequestInit = { method: 'POST' }) => testRoutes().request(path, init);

/** A real SessionAdapter over a loopback transport, installed as
 *  protocolSession(), so the adapter's own adminSessions bookkeeping runs.
 *  Only the library call is replaced. */
function realAdapter() {
  const { adapter } = makeTestSession({ installAsProtocolSession: true });
  return adapter.session;
}

beforeEach(() => {
  adminSessions.clearSession(KEY);
  resetMeshLock();
});

describe('GET /api/repeater/:key/session', () => {
  it('answers null before any login', async () => {
    const res = await testRoutes().request(`${BASE}/session`);

    expect(res.status).toBe(200);
    expect((await res.json()) as RepeaterSessionResponse).toEqual({ session: null });
  });

  it('serves the recorded admin session', async () => {
    adminSessions.setSession(SESSION);

    const res = await testRoutes().request(`${BASE}/session`);

    expect((await res.json()) as RepeaterSessionResponse).toEqual({ session: SESSION });
  });
});

describe('POST /api/repeater/:key/login', () => {
  it('logs in and answers with the recorded session and the login result', async () => {
    const lib = realAdapter();
    const login = vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as RepeaterLoginResponse;
    expect(login).toHaveBeenCalledWith(KEY, 'hunter2');
    expect(body.ok).toBe(true);
    expect(body.login).toEqual(LOGIN);
    expect(body.session).toMatchObject({ contactKey: KEY, publicKeyHex: PK, role: 'admin', aclRole: 'admin' });
    expect(adminSessions.getSession(KEY)).toEqual(body.session);
  });

  it('accepts an empty password (a guest login)', async () => {
    const lib = realAdapter();
    const login = vi.spyOn(lib, 'repeaterLogin').mockResolvedValue({ ...LOGIN, isAdmin: false, role: 'guest' });

    const res = await post(`${BASE}/login`, json('POST', { password: '' }));

    expect(res.status).toBe(200);
    expect(login).toHaveBeenCalledWith(KEY, '');
    expect(adminSessions.getSession(KEY)?.role).toBe('guest');
  });

  it('answers 503 and records no session when the login fails', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockRejectedValue(new Error('login timed out'));

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'login timed out' });
    expect(adminSessions.getSession(KEY)).toBeNull();
  });
});

describe('saved repeater password', () => {
  const savedOverHttp = async () =>
    (await (await testRoutes().request(`${BASE}/saved-password`)).json()) as RepeaterSavedPasswordResponse;

  it('remember saves the typed password on submit and reports it', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2', remember: true }));

    expect(res.status).toBe(200);
    expect(((await res.json()) as RepeaterLoginResponse).passwordSaved).toBe(true);
    expect(await getSavedPassword(KEY)).toBe('hunter2');
    expect(await savedOverHttp()).toEqual({ saved: true, available: true });
  });

  it('keeps the remembered password when the login itself fails', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockRejectedValue(new Error('login timed out'));

    const res = await post(`${BASE}/login`, json('POST', { password: 'typo', remember: true }));

    expect(res.status).toBe(503);
    expect(await getSavedPassword(KEY)).toBe('typo');
  });

  it('does not save without remember, nor a blank password', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const plain = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));
    expect(((await plain.json()) as RepeaterLoginResponse).passwordSaved).toBeUndefined();
    await post(`${BASE}/login`, json('POST', { password: '', remember: true }));

    expect(await savedOverHttp()).toEqual({ saved: false, available: true });
  });

  it('useSaved logs in with the saved password', async () => {
    await savePassword(KEY, 'hunter2');
    const lib = realAdapter();
    const login = vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const res = await post(`${BASE}/login`, json('POST', { useSaved: true }));

    expect(res.status).toBe(200);
    expect(login).toHaveBeenCalledWith(KEY, 'hunter2');
  });

  it('useSaved without a saved password answers 404 and sends nothing', async () => {
    const lib = realAdapter();
    const login = vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const res = await post(`${BASE}/login`, json('POST', { useSaved: true }));

    expect(res.status).toBe(404);
    expect(((await res.json()) as ApiErrorBody).code).toBe('no_saved_password');
    expect(login).not.toHaveBeenCalled();
  });

  it('still logs in, reporting passwordSaved: false, when OS encryption is unavailable', async () => {
    setSecretStore({
      available: async () => false,
      encryptString: async () => {
        throw new Error('unreachable');
      },
      decryptString: async () => {
        throw new Error('unreachable');
      },
    });
    const lib = realAdapter();
    const login = vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2', remember: true }));

    expect(res.status).toBe(200);
    expect(((await res.json()) as RepeaterLoginResponse).passwordSaved).toBe(false);
    expect(login).toHaveBeenCalledWith(KEY, 'hunter2');
    expect(await savedOverHttp()).toEqual({ saved: false, available: false });
  });

  it('DELETE forgets it', async () => {
    await savePassword(KEY, 'hunter2');

    const res = await testRoutes().request(`${BASE}/saved-password`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect((await res.json()) as RepeaterSavedPasswordResponse).toEqual({ saved: false, available: true });
    expect(await getSavedPassword(KEY)).toBeNull();
  });

  it('never returns the plaintext', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);
    const bodies = [
      await (await post(`${BASE}/login`, json('POST', { password: 'hunter2', remember: true }))).text(),
      await (await post(`${BASE}/login`, json('POST', { useSaved: true }))).text(),
      await (await testRoutes().request(`${BASE}/saved-password`)).text(),
      await (await testRoutes().request(`${BASE}/session`)).text(),
    ];
    for (const b of bodies) expect(b).not.toContain('hunter2');
  });
});

describe('POST /api/repeater/:key/logout', () => {
  it('logs out and clears the recorded session', async () => {
    const lib = realAdapter();
    const logout = vi.spyOn(lib, 'repeaterLogout').mockResolvedValue();
    adminSessions.setSession(SESSION);

    const res = await post(`${BASE}/logout`);

    expect(res.status).toBe(200);
    expect((await res.json()) as OkResponse).toEqual({ ok: true });
    expect(logout).toHaveBeenCalledWith(KEY);
    expect(adminSessions.getSession(KEY)).toBeNull();
  });

  it('answers 503 and keeps the session when the logout fails', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogout').mockRejectedValue(new Error('not connected'));
    adminSessions.setSession(SESSION);

    const res = await post(`${BASE}/logout`);

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'not connected' });
    expect(adminSessions.getSession(KEY)).toEqual(SESSION);
  });
});

describe('an admin session ends with the radio link that authenticated it (#72)', () => {
  const OTHER_PK = 'dd'.repeat(32);
  const OTHER_KEY = `c:${OTHER_PK}`;

  /** A real SessionAdapter whose library transport is up, logged in to KEY
   *  through the route (only the library's login round-trip is stubbed). */
  async function loggedInOverLink() {
    const t = makeTestSession({ installAsProtocolSession: true });
    t.transport.setState('connected');
    vi.spyOn(t.adapter.session, 'repeaterLogin').mockResolvedValue(LOGIN);
    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));
    expect(res.status).toBe(200);
    expect(adminSessions.getSession(KEY)).not.toBeNull();
    return t;
  }

  const sessionOverHttp = async () =>
    ((await (await testRoutes().request(`${BASE}/session`)).json()) as RepeaterSessionResponse).session;

  beforeEach(() => adminSessions.clearSession(OTHER_KEY));

  it('a dropped link ends the session, in the store and through the route', async () => {
    const { transport } = await loggedInOverLink();
    expect(await sessionOverHttp()).not.toBeNull();

    transport.setState('idle');

    expect(adminSessions.getSession(KEY)).toBeNull();
    expect(await sessionOverHttp()).toBeNull();
  });

  it('ends every repeater’s session, not just one', async () => {
    const { transport } = await loggedInOverLink();
    adminSessions.setSession({ ...SESSION, contactKey: OTHER_KEY, publicKeyHex: OTHER_PK });

    transport.setState('error');

    expect(adminSessions.getSession(KEY)).toBeNull();
    expect(adminSessions.getSession(OTHER_KEY)).toBeNull();
  });

  it('the next link — to this radio or a different one — starts with no session', async () => {
    const { transport } = await loggedInOverLink();

    transport.setState('idle');
    // The connect edge clears on its own account, not only on the drop before
    // it: anything recorded while the link was down does not carry over to
    // whichever radio comes up next.
    adminSessions.setSession(SESSION);
    transport.setState('connected');

    expect(adminSessions.getSession(KEY)).toBeNull();
    expect(await sessionOverHttp()).toBeNull();
  });

  it('a repeated "connected" on a live link is not an edge and keeps the session', async () => {
    const { transport } = await loggedInOverLink();

    transport.setState('connected');

    expect(adminSessions.getSession(KEY)).toMatchObject({ contactKey: KEY, role: 'admin' });
  });

  it('stopping the session ends it too', async () => {
    const { adapter } = await loggedInOverLink();

    adapter.stop();

    expect(adminSessions.getSession(KEY)).toBeNull();
    expect(await sessionOverHttp()).toBeNull();
  });
});

describe('POST /api/repeater/:key/status', () => {
  it.each([['status', 'sendStatusReq']] as const)('%s: acknowledges the accepted request', async (path, method) => {
    const send = vi.fn((_key: string) => Promise.resolve({ ok: true }));
    installSessionStub({ [method]: send });

    const res = await post(`${BASE}/${path}`);

    expect(res.status).toBe(200);
    expect((await res.json()) as OkResponse).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(KEY);
  });

  it.each([['status', 'sendStatusReq']] as const)(
    '%s: answers 503 with the radio error when the request is refused',
    async (path, method) => {
      installSessionStub({ [method]: () => Promise.resolve({ ok: false, error: 'unknown contact' }) });

      const res = await post(`${BASE}/${path}`);

      expect(res.status).toBe(503);
      expect((await res.json()) as ApiErrorBody).toEqual({ error: 'unknown contact' });
      expect(meshLockHolder()).toBeNull();
    },
  );

  // #78: the radio keeps one pending mesh request, so the status request holds
  // the mesh lock until its reply rather than racing telemetry for the slot.
  const statusSnap = (contactKey: string) => ({ contactKey, receivedAt: 1, payloadHex: '', fields: [] });

  it('answers 409 radio_busy and sends nothing while another mesh request holds the radio', async () => {
    const send = vi.fn((_key: string) => Promise.resolve({ ok: true }));
    installSessionStub({ sendStatusReq: send });
    tryAcquireMeshLock('telemetry', PK);

    const res = await post(`${BASE}/status`);

    expect(res.status).toBe(409);
    expect((await res.json()) as ApiErrorBody).toMatchObject({ code: 'radio_busy', owner: 'telemetry' });
    expect(send).not.toHaveBeenCalled();
  });

  it('holds the lock past the 200 until that node’s status reply arrives', async () => {
    installSessionStub({ sendStatusReq: () => Promise.resolve({ ok: true }) });

    await post(`${BASE}/status`);
    expect(meshLockHolder()).toMatchObject({ owner: 'status', nodeKey: PK });

    emit.repeaterStatus(statusSnap(`c:${'dd'.repeat(32)}`));
    expect(meshLockHolder()).toMatchObject({ owner: 'status' });

    emit.repeaterStatus(statusSnap(KEY));
    expect(meshLockHolder()).toBeNull();
  });

  it('frees the lock when no reply comes in time', async () => {
    vi.useFakeTimers();
    try {
      installSessionStub({ sendStatusReq: () => Promise.resolve({ ok: true }) });

      await post(`${BASE}/status`);
      vi.advanceTimersByTime(STATUS_LOCK_HOLD_MS - 1);
      expect(meshLockHolder()).toMatchObject({ owner: 'status' });
      vi.advanceTimersByTime(1);
      expect(meshLockHolder()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('frees the lock when the link drops', async () => {
    installSessionStub({ sendStatusReq: () => Promise.resolve({ ok: true }) });

    await post(`${BASE}/status`);
    emit.transportState('idle');

    expect(meshLockHolder()).toBeNull();
  });

  it('answers 503 and frees the lock when the send throws', async () => {
    installSessionStub({ sendStatusReq: () => Promise.reject(new Error('link closed')) });

    const res = await post(`${BASE}/status`);

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'link closed' });
    expect(meshLockHolder()).toBeNull();
  });
});

describe('POST /api/repeater/:key/acl', () => {
  it('answers with the ACL entries', async () => {
    const entries = [
      { pubKeyPrefixHex: '010101010101', permissions: 3, role: 'admin', isAdmin: true, isGuest: false },
    ] as const;
    const requestAcl = vi.fn((_key: string) => Promise.resolve([...entries]));
    installSessionStub({ repeaterRequestAcl: requestAcl });

    const res = await post(`${BASE}/acl`);

    expect(res.status).toBe(200);
    expect((await res.json()) as RepeaterAclResponse).toEqual({ ok: true, entries });
    expect(requestAcl).toHaveBeenCalledWith(KEY);
  });

  it('answers 503 with the message when the request fails', async () => {
    installSessionStub({ repeaterRequestAcl: () => Promise.reject(new Error('not logged in')) });

    const res = await post(`${BASE}/acl`);

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'not logged in' });
  });
});

describe('POST /api/repeater/:key/neighbours', () => {
  const PAGE = { total: 1, neighbours: [{ pubKeyPrefixHex: '0a0b0c0d', heardSecsAgo: 30, snrDb: 7.5 }] };

  function neighboursStub() {
    const request = vi.fn((_key: string, _opts: Parameters<SessionAdapter['repeaterRequestNeighbours']>[1]) =>
      Promise.resolve(PAGE),
    );
    installSessionStub({ repeaterRequestNeighbours: request });
    return request;
  }

  it('passes the paging options through and answers with the page', async () => {
    const request = neighboursStub();

    const res = await post(`${BASE}/neighbours`, json('POST', { count: 10, offset: 20, orderBy: 1, prefixLen: 4 }));

    expect(res.status).toBe(200);
    expect((await res.json()) as RepeaterNeighboursResponse).toEqual({ ok: true, page: PAGE });
    expect(request).toHaveBeenCalledWith(KEY, { count: 10, offset: 20, orderBy: 1, prefixLen: 4 });
  });

  it('answers 503 with the message when the request fails', async () => {
    installSessionStub({ repeaterRequestNeighbours: () => Promise.reject(new Error('timed out')) });

    const res = await post(`${BASE}/neighbours`);

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'timed out' });
  });
});

describe('POST /api/repeater/:key/owner', () => {
  it('answers with the owner info', async () => {
    const info = { firmwareVersion: 'v1.15.0', nodeName: 'Hilltop', ownerInfo: 'ops@example' };
    const request = vi.fn((_key: string) => Promise.resolve(info));
    installSessionStub({ repeaterRequestOwnerInfo: request });

    const res = await post(`${BASE}/owner`);

    expect(res.status).toBe(200);
    expect((await res.json()) as RepeaterOwnerResponse).toEqual({ ok: true, info });
    expect(request).toHaveBeenCalledWith(KEY);
  });

  it('answers 503 with the message when the request fails', async () => {
    installSessionStub({ repeaterRequestOwnerInfo: () => Promise.reject(new Error('timed out')) });

    const res = await post(`${BASE}/owner`);

    expect(res.status).toBe(503);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'timed out' });
  });
});

describe('login and live telemetry (slice 4)', () => {
  const NODE: Contact = { key: `c:${PK}`, publicKeyHex: PK, name: 'Hilltop', kind: 'repeater' };

  beforeEach(() => {
    stateHolder().setContacts([NODE]);
    transportManager.setState('connected');
  });
  afterEach(() => {
    clearTelemetrySubscription(PK);
    resetTelemetrySubscriptions();
    stateHolder().setContacts([]);
    transportManager.setState('idle');
  });

  it('maps a telemetry push that answered the login to 409 telemetry_push_as_login', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockRejectedValue(new Errors.TelemetryPushAsLoginError(KEY, '01020304', 'push'));

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));

    expect(res.status).toBe(409);
    expect(((await res.json()) as ApiErrorBody).code).toBe('telemetry_push_as_login');
    expect(adminSessions.getSession(KEY)).toBeNull();
  });

  it('subscribes a wanted node once its login succeeds, after the login releases the mesh lock', async () => {
    const lib = realAdapter();
    vi.spyOn(lib, 'repeaterLogin').mockResolvedValue(LOGIN);
    const adapter = protocolSession();
    vi.spyOn(adapter, 'hasRadioContact').mockReturnValue(true);
    vi.spyOn(adapter, 'getTelemetrySubscription').mockReturnValue(null);
    const subscribe = vi.spyOn(adapter, 'subscribeTelemetry').mockResolvedValue({
      contactKey: KEY,
      pushTagHex: '01020380',
      autoRenew: false,
      grantedSecs: 3600,
      scopeName: 'austin',
      subscribedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      minDeltas: [{ channel: 1, type: 116, delta: 0.05 }],
    });
    expect(setTelemetrySubscription(PK, [{ channel: 1, type: 116, delta: 0.05 }]).status).toBe('ok');
    expect(subscribe).not.toHaveBeenCalled();

    const res = await post(`${BASE}/login`, json('POST', { password: 'hunter2' }));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(telemetrySubscriptionStatus(PK)?.phase).toBe('active'));

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith(KEY, expect.objectContaining({ autoRenew: false, timeoutSecs: 3600 }));
    expect(meshLockHolder()).toBeNull();
  });
});
