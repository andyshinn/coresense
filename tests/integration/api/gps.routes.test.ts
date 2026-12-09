import { Errors } from '@andyshinn/meshcore-ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionAdapter } from '../../../src/main/protocol/sessionAdapter';
import { stateHolder } from '../../../src/main/state/holder';
import { transportManager } from '../../../src/main/transport/manager';
import type { ApiErrorBody, GpsReceiverSnapshot } from '../../../src/shared/api/contract';
import { DEFAULT_DEVICE_CAPABILITIES, DEFAULT_DEVICE_INFO, GPS_UNAVAILABLE_REASON } from '../../../src/shared/types';
import { installSessionStub, json, testRoutes } from '../../support/api';

const get = (path: string) => testRoutes().request(path);
const put = (path: string, body: unknown) => testRoutes().request(path, json('PUT', body));
const post = (path: string, body?: unknown) =>
  testRoutes().request(path, body === undefined ? { method: 'POST' } : json('POST', body));

const cliError = (command: string, reply: string) => new Errors.CompanionCliError(command, reply);

/** A 1.19 radio with a GPS receiver, as the typed helpers report it. */
function gpsSession(overrides: Partial<SessionAdapter> = {}) {
  const stub = {
    getCompanionGpsStatus: vi.fn(async () => ({
      enabled: true,
      activity: 'active',
      satellites: 7,
      lastFixAgeSec: 0,
      periodSec: 300,
    })),
    getCompanionGpsFix: vi.fn(async () => ({ current: true, latitude: 30.267153, longitude: -97.743057, satellites: 7 })),
    getCompanionGpsFirstFixTimeout: vi.fn(async () => 120),
    getCompanionGpsFixStats: vi.fn(async () => ({
      lastTtffSec: 45,
      maxTtffSec: 120,
      consecutiveFixes: 3,
      consecutiveMisses: 0,
    })),
    getCompanionGpsDiag: vi.fn(async () => 'req:1 nmea:ok'),
    setCompanionGpsPeriod: vi.fn(async (_s: number) => {}),
    setCompanionGpsFirstFixTimeout: vi.fn(async (_s: number) => {}),
    companionGpsOnce: vi.fn(async (_o?: { syncClock?: boolean }) => 'waking gps'),
    companionGpsSync: vi.fn(async () => {}),
    requestCustomVars: vi.fn(async (_key?: string) => ({ gps: '1' })),
  };
  // The returned spies are the defaults; an override replaces one on the stub.
  installSessionStub({ ...stub, ...overrides });
  return stub;
}

beforeEach(() => {
  stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES });
  stateHolder().setDeviceInfo({ ...DEFAULT_DEVICE_INFO, firmwareVerCode: 14 });
  transportManager.setState('connected');
});

describe('GET /api/device/gps/receiver', () => {
  it('reads state, fix, first-fix timeout and fix stats in one answer', async () => {
    const session = gpsSession();

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(200);
    const body = (await res.json()) as GpsReceiverSnapshot;
    expect(body).toMatchObject({
      status: { enabled: true, activity: 'active', satellites: 7, periodSec: 300 },
      fix: { current: true, latitude: 30.267153, longitude: -97.743057, satellites: 7 },
      firstFixTimeoutSec: 120,
      fixStats: { lastTtffSec: 45, maxTtffSec: 120, consecutiveFixes: 3, consecutiveMisses: 0 },
    });
    expect(typeof body.readAt).toBe('number');
    expect(session.getCompanionGpsStatus).toHaveBeenCalledOnce();
  });

  it('answers 501 gps_cli_unsupported after one command on firmware without the GPS commands (1.18)', async () => {
    const session = gpsSession({
      getCompanionGpsStatus: vi.fn(async () => Promise.reject(cliError('gps', 'Unknown command'))),
    });

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(501);
    expect(((await res.json()) as ApiErrorBody).code).toBe('gps_cli_unsupported');
    expect(session.getCompanionGpsFix).not.toHaveBeenCalled();
  });

  it('answers 501 without sending on firmware older than ver code 14', async () => {
    stateHolder().setDeviceInfo({ ...DEFAULT_DEVICE_INFO, firmwareVerCode: 13 });
    const session = gpsSession();

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(501);
    expect(((await res.json()) as ApiErrorBody).code).toBe('gps_cli_unsupported');
    expect(session.getCompanionGpsStatus).not.toHaveBeenCalled();
  });

  it('answers 501 gps_no_provider for a build without a location provider', async () => {
    gpsSession({
      getCompanionGpsStatus: vi.fn(async () => Promise.reject(cliError('gps', 'Error, gps provider not found'))),
    });

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(501);
    expect(((await res.json()) as ApiErrorBody).code).toBe('gps_no_provider');
  });

  it('answers 409 gps_unavailable without sending when the radio reports no GPS module', async () => {
    stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES, gps: false });
    const session = gpsSession();

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(409);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: GPS_UNAVAILABLE_REASON, code: 'gps_unavailable' });
    expect(session.getCompanionGpsStatus).not.toHaveBeenCalled();
  });

  it('answers 503 with no radio attached', async () => {
    transportManager.setState('idle');
    const session = gpsSession();

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(503);
    expect(session.getCompanionGpsStatus).not.toHaveBeenCalled();
  });

  it('answers 503 when the radio does not answer', async () => {
    gpsSession({ getCompanionGpsFix: vi.fn(async () => Promise.reject(new Errors.ProtocolTimeoutError(29))) });

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(503);
  });

  it('answers 422 gps_cli_refused with the reply for one it cannot parse', async () => {
    gpsSession({
      getCompanionGpsFix: vi.fn(async () =>
        Promise.reject(new Errors.CompanionCliError('gps fix', '> garbled', 'unexpected reply')),
      ),
    });

    const res = await get('/api/device/gps/receiver');

    expect(res.status).toBe(422);
    const body = (await res.json()) as ApiErrorBody;
    expect(body.code).toBe('gps_cli_refused');
    expect(body.error).toContain('garbled');
  });
});

describe('GPS receiver actions', () => {
  it('sets the period and the first-fix timeout in whole seconds', async () => {
    const session = gpsSession();

    const period = await put('/api/device/gps/period', { seconds: 600 });
    const firstFix = await put('/api/device/gps/first-fix-timeout', { seconds: 0 });

    expect([period.status, firstFix.status]).toEqual([200, 200]);
    expect(session.setCompanionGpsPeriod).toHaveBeenCalledWith(600);
    expect(session.setCompanionGpsFirstFixTimeout).toHaveBeenCalledWith(0);
  });

  it('re-reads the custom vars after a period change, which also turns GPS on', async () => {
    const session = gpsSession();

    const res = await put('/api/device/gps/period', { seconds: 600 });

    expect(res.status).toBe(200);
    expect(session.requestCustomVars).toHaveBeenCalledOnce();
    expect(session.setCompanionGpsPeriod.mock.invocationCallOrder[0]).toBeLessThan(
      session.requestCustomVars.mock.invocationCallOrder[0],
    );
  });

  it('a failed re-read does not fail a period change the radio accepted', async () => {
    gpsSession({ requestCustomVars: vi.fn(async () => Promise.reject(new Error('timeout'))) });

    const res = await put('/api/device/gps/period', { seconds: 600 });

    expect(res.status).toBe(200);
  });

  it('a refused period change is not followed by a re-read', async () => {
    const session = gpsSession({
      setCompanionGpsPeriod: vi.fn(async () => Promise.reject(cliError('gps period 5', 'Error, invalid gps period'))),
    });

    const res = await put('/api/device/gps/period', { seconds: 5 });

    expect(res.status).toBe(422);
    expect(session.requestCustomVars).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/device/gps/period', { seconds: -1 }],
    ['/api/device/gps/period', { seconds: 1.5 }],
    ['/api/device/gps/first-fix-timeout', { seconds: 86_401 }],
    ['/api/device/gps/first-fix-timeout', {}],
  ])('rejects %s %j before sending', async (path, body) => {
    const session = gpsSession();

    const res = await put(path, body);

    expect(res.status).toBe(400);
    expect(session.setCompanionGpsPeriod).not.toHaveBeenCalled();
    expect(session.setCompanionGpsFirstFixTimeout).not.toHaveBeenCalled();
  });

  it('starts an acquisition and returns the firmware state text', async () => {
    const session = gpsSession();

    const plain = await post('/api/device/gps/once', {});
    const withClock = await post('/api/device/gps/once', { syncClock: true });

    expect(await plain.json()).toEqual({ state: 'waking gps' });
    expect(withClock.status).toBe(200);
    expect(session.companionGpsOnce.mock.calls).toEqual([[{ syncClock: false }], [{ syncClock: true }]]);
  });

  it('passes on the firmware refusal of "gps once" with the hardware switch off', async () => {
    gpsSession({ companionGpsOnce: vi.fn(async () => Promise.reject(cliError('gps once', 'Error, gps hw switch off'))) });

    const res = await post('/api/device/gps/once', {});

    expect(res.status).toBe(422);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'gps hw switch off', code: 'gps_cli_refused' });
  });

  it('requests a clock sync and reads diagnostics', async () => {
    const session = gpsSession();

    const sync = await post('/api/device/gps/sync');
    const diag = await get('/api/device/gps/diag');

    expect(sync.status).toBe(200);
    expect(session.companionGpsSync).toHaveBeenCalledOnce();
    expect(await diag.json()).toEqual({ text: 'req:1 nmea:ok' });
  });

  it('refuses every action on a radio with no GPS module', async () => {
    stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES, gps: false });
    const session = gpsSession();

    const statuses = [
      (await put('/api/device/gps/period', { seconds: 60 })).status,
      (await put('/api/device/gps/first-fix-timeout', { seconds: 60 })).status,
      (await post('/api/device/gps/once', {})).status,
      (await post('/api/device/gps/sync')).status,
      (await get('/api/device/gps/diag')).status,
    ];

    expect(statuses).toEqual([409, 409, 409, 409, 409]);
    expect(session.setCompanionGpsPeriod).not.toHaveBeenCalled();
    expect(session.companionGpsOnce).not.toHaveBeenCalled();
  });
});
