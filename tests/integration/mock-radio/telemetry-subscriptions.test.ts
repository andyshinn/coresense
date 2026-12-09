import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { afterEach, beforeEach, describe } from 'vitest';
import { meshLockHolder, resetMeshLock } from '../../../src/main/telemetry/meshLock';
import { resetTelemetrySubscriptions } from '../../../src/main/telemetry/subscriptions';
import type { TelemetrySubscriptionStatus } from '../../../src/shared/telemetry/subscriptions';
import { connectApp, DEFAULT_LINK, type Mesh, type MockApp, mockRadioTest, pathKey } from '../../support/mock-radio';

// Live telemetry (SUBSCRIBE / UNSUBSCRIBE) end to end against the mock's
// simple_sensor model. The mock answers both requests on fw-1.18 and grants
// only with a default flood-scope region; it never pushes, and has no 1.19
// repeater, so pushes, renewal and expiry are covered by the fake-session
// suite in tests/integration/telemetry/subscriptions.test.ts.

const SENSOR_PASSWORD = 'password';
const BATTERY = [{ channel: 1, type: 116, delta: 0.05 }];

async function withSensor({ world, radio, transport }: Mesh, opts: { defaultRegion?: string } = {}) {
  const sensor = world.sensor({ name: 'Weather', battMv: 3900, ...opts });
  world.link(radio, sensor, DEFAULT_LINK);
  radio.knows(sensor);
  const app = await connectApp(transport);
  return { app, sensor, key: pathKey(sensor) };
}

const login = async (app: MockApp, key: string) => {
  const res = await app.settle(app.post(`/api/repeater/${key}/login`, { password: SENSOR_PASSWORD }), 20_000);
  if (res.status !== 200) throw new Error(`sensor login → ${res.status}`);
};

async function status(app: MockApp, key: string): Promise<TelemetrySubscriptionStatus | null> {
  const res = await app.get(`/api/telemetry/${key}/subscription`);
  return (res.body as { subscription: TelemetrySubscriptionStatus | null }).subscription;
}

beforeEach(() => resetMeshLock());
afterEach(() => resetTelemetrySubscriptions());

describe('live telemetry over a mock radio (fw-1.18)', () => {
  const test = mockRadioTest('fw-1.18');

  test('waits for a login, then subscribes once and holds the granted lease', async ({ world, radio, transport }) => {
    const mesh = { world, radio, transport };
    const { app, sensor, key } = await withSensor(mesh, { defaultRegion: 'austin' });

    const put = await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ wanted: true, phase: 'waitingLogin' });
    await app.advance(10_000);
    expect(mesh.radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');

    await login(app, key);
    await app.advance(20_000);

    const sub = await status(app, key);
    expect(sub).toMatchObject({ phase: 'active', lastError: null, lease: { grantedSecs: 3600, scopeName: 'austin' } });
    expect(mesh.radio).toHaveReceivedCommand('SEND_BINARY_REQ');
    expect(sensor.clients[0]?.sensor?.expiryTimestamp).toBeGreaterThan(0);
    expect(meshLockHolder()).toBeNull();
  });

  test('a sensor with no flood-scope region refuses, and the app stops asking', async ({ world, radio, transport }) => {
    const mesh = { world, radio, transport };
    const { app, key } = await withSensor(mesh);
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });

    await login(app, key);
    await app.advance(20_000);

    const sub = await status(app, key);
    expect(sub).toMatchObject({ wanted: true, phase: 'stopped', lease: null, lastError: { code: 'refused' } });
    expect(meshLockHolder()).toBeNull();
  });

  test('turning live updates off unsubscribes and forgets the node', async ({ world, radio, transport }) => {
    const mesh = { world, radio, transport };
    const { app, sensor, key } = await withSensor(mesh, { defaultRegion: 'austin' });
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });
    await login(app, key);
    await app.advance(20_000);
    expect((await status(app, key))?.phase).toBe('active');

    const off = await app.del(`/api/telemetry/${key}/subscription`);
    expect(off.status).toBe(200);
    await app.advance(20_000);

    expect(await status(app, key)).toBeNull();
    expect(sensor.clients[0]?.sensor?.expiryTimestamp ?? 0).toBe(0);
    expect(meshLockHolder()).toBeNull();
  });
});

describe('live telemetry over a mock radio (fw-1.17)', () => {
  const test = mockRadioTest('fw-1.17');

  test('a pre-1.18 companion drops pushes, so the app never subscribes', async ({ world, radio, transport }) => {
    const mesh = { world, radio, transport };
    const { app, key } = await withSensor(mesh, { defaultRegion: 'austin' });
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });

    await login(app, key);
    await app.advance(20_000);

    expect(await status(app, key)).toMatchObject({ phase: 'stopped', lastError: { code: 'companionTooOld' } });
    expect(mesh.radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');
    expect(meshLockHolder()).toBeNull();
  });
});
