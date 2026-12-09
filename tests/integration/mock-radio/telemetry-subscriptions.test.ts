import type { RepeaterNode, SensorNode } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { afterEach, beforeEach, describe } from 'vitest';
import { telemetryStore } from '../../../src/main/storage/telemetry';
import { meshLockHolder, resetMeshLock } from '../../../src/main/telemetry/meshLock';
import { resetTelemetrySubscriptions } from '../../../src/main/telemetry/subscriptions';
import type { TelemetrySubscriptionStatus } from '../../../src/shared/telemetry/subscriptions';
import { connectApp, DEFAULT_LINK, keyOf, type Mesh, type MockApp, mockRadioTest, pathKey } from '../../support/mock-radio';

// Live telemetry (SUBSCRIBE / UNSUBSCRIBE and the 60 s push) end to end
// against the mock's simple_sensor (1.18+) and simple_repeater (1.19+)
// models. Both grant only with a default flood-scope region. Renewal timing
// and backoff are covered by the fake-session suite in
// tests/integration/telemetry/subscriptions.test.ts.

const PASSWORD = 'password';
const BATTERY = [{ channel: 1, type: 116, delta: 0.05 }];
const MINUTE = 60_000;

type Kind = 'sensor' | 'repeater';

function withNode({ world, radio }: Mesh, kind: Kind, opts: { defaultRegion?: string } = {}) {
  const region = opts.defaultRegion ? { regions: [opts.defaultRegion], defaultRegion: opts.defaultRegion } : {};
  const node =
    kind === 'sensor'
      ? world.sensor({ name: 'Weather', battMv: 3900, ...opts })
      : world.repeater({ name: 'Hilltop', password: PASSWORD, battMv: 3900, ...region });
  world.link(radio, node, DEFAULT_LINK);
  radio.knows(node);
  return node;
}

async function setUp(mesh: Mesh, kind: Kind, opts: { defaultRegion?: string } = {}) {
  const node = withNode(mesh, kind, opts);
  const app = await connectApp(mesh.transport);
  return { app, node, key: pathKey(node), pk: keyOf(node).slice(2) };
}

const login = async (app: MockApp, key: string) => {
  const res = await app.settle(app.post(`/api/repeater/${key}/login`, { password: PASSWORD }), 20_000);
  if (res.status !== 200) throw new Error(`login → ${res.status}`);
};

async function status(app: MockApp, key: string): Promise<TelemetrySubscriptionStatus | null> {
  const res = await app.get(`/api/telemetry/${key}/subscription`);
  return (res.body as { subscription: TelemetrySubscriptionStatus | null }).subscription;
}

/** Set the node's battery: a sensor exposes it on the node, a repeater in its state. */
function setBattery(node: ReturnType<typeof withNode>, kind: Kind, mv: number) {
  if (kind === 'repeater') (node as RepeaterNode).state.battMv = mv;
  else (node as SensorNode).battMv = mv;
}

const pushes = (pk: string) => telemetryStore.list(pk).filter((r) => r.trigger === 'push');

beforeEach(() => resetMeshLock());
afterEach(() => resetTelemetrySubscriptions());

// Nodes that answer SUBSCRIBE: sensors from 1.18, repeaters from 1.19.
const ANSWERING: Array<[profile: 'fw-1.19' | 'fw-1.18', kind: Kind]> = [
  ['fw-1.19', 'repeater'],
  ['fw-1.19', 'sensor'],
  ['fw-1.18', 'sensor'],
];

describe.each(ANSWERING)('live telemetry over a mock radio (%s %s)', (profile, kind) => {
  const test = mockRadioTest(profile);

  test('waits for a login, subscribes once, holds the lease and saves pushes', async ({ world, radio, transport }) => {
    const mesh = { world, radio, transport };
    const { app, node, key, pk } = await setUp(mesh, kind, { defaultRegion: 'austin' });

    const put = await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ wanted: true, phase: 'waitingLogin' });
    await app.advance(10_000);
    expect(radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');

    await login(app, key);
    await app.advance(20_000);

    const sub = await status(app, key);
    expect(sub).toMatchObject({ phase: 'active', lastError: null, lease: { grantedSecs: 3600, scopeName: 'austin' } });
    expect(radio).toHaveReceivedCommand('SEND_BINARY_REQ');
    expect(meshLockHolder()).toBeNull();

    // The first check sees 3.9 V against a zero snapshot, so it pushes.
    await app.advance(2 * MINUTE);
    expect(pushes(pk)).toHaveLength(1);
    const first = (await status(app, key))?.lastPushAt;
    expect(first).toEqual(expect.any(Number));

    // A move under the threshold stays quiet; one over it pushes again.
    setBattery(node, kind, 3930);
    await app.advance(2 * MINUTE);
    expect(pushes(pk)).toHaveLength(1);
    setBattery(node, kind, 3700);
    await app.advance(2 * MINUTE);
    expect(pushes(pk)).toHaveLength(2);
    expect((await status(app, key))?.lastPushAt).toBeGreaterThan(first as number);
    expect(meshLockHolder()).toBeNull();
  });

  test('a node with no flood-scope region refuses, and the app stops asking', async ({ world, radio, transport }) => {
    const { app, key } = await setUp({ world, radio, transport }, kind);
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });

    await login(app, key);
    await app.advance(20_000);

    const sub = await status(app, key);
    expect(sub).toMatchObject({ wanted: true, phase: 'stopped', lease: null, lastError: { code: 'refused' } });
    expect(meshLockHolder()).toBeNull();
  });

  test('turning live updates off unsubscribes, forgets the node and ends the pushes', async ({
    world,
    radio,
    transport,
  }) => {
    const { app, node, key, pk } = await setUp({ world, radio, transport }, kind, { defaultRegion: 'austin' });
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });
    await login(app, key);
    await app.advance(20_000);
    expect((await status(app, key))?.phase).toBe('active');

    const off = await app.del(`/api/telemetry/${key}/subscription`);
    expect(off.status).toBe(200);
    await app.advance(20_000);

    expect(await status(app, key)).toBeNull();
    expect(meshLockHolder()).toBeNull();
    const before = pushes(pk).length;
    setBattery(node, kind, 3000);
    await app.advance(3 * MINUTE);
    expect(pushes(pk)).toHaveLength(before);
  });
});

describe('live telemetry over a mock radio (fw-1.18 repeater)', () => {
  const test = mockRadioTest('fw-1.18');

  test('a pre-1.19 repeater never answers, so the first subscribe stops with noReply', async ({
    world,
    radio,
    transport,
  }) => {
    const { app, key } = await setUp({ world, radio, transport }, 'repeater', { defaultRegion: 'austin' });
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });

    await login(app, key);
    await app.advance(60_000);

    expect(await status(app, key)).toMatchObject({ phase: 'stopped', lease: null, lastError: { code: 'noReply' } });
    expect(meshLockHolder()).toBeNull();
  });
});

describe('live telemetry over a mock radio (fw-1.17)', () => {
  const test = mockRadioTest('fw-1.17');

  test('a pre-1.18 companion drops pushes, so the app never subscribes', async ({ world, radio, transport }) => {
    const { app, key } = await setUp({ world, radio, transport }, 'sensor', { defaultRegion: 'austin' });
    await app.put(`/api/telemetry/${key}/subscription`, { minDeltas: BATTERY });

    await login(app, key);
    await app.advance(20_000);

    expect(await status(app, key)).toMatchObject({ phase: 'stopped', lastError: { code: 'companionTooOld' } });
    expect(radio).not.toHaveReceivedCommand('SEND_BINARY_REQ');
    expect(meshLockHolder()).toBeNull();
  });
});
