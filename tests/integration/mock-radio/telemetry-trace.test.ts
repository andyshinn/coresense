import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe } from 'vitest';
import { resetMeshLock } from '../../../src/main/telemetry/meshLock';
import { captureBus } from '../../support/bus';
import {
  connectApp,
  DEFAULT_LINK,
  type Mesh,
  type MockApp,
  mockRadioTest,
  PROFILES,
  pathKey,
  repeaterChain,
} from '../../support/mock-radio';

// Saved telemetry requests against a simple_sensor, and path traces through
// repeaters: /api/telemetry and /api/repeater/:key/trace over a real session.

/** The sensor firmware's default admin password. */
const SENSOR_PASSWORD = 'password';
/** Long enough for a mesh round trip or the request's own deadline. */
const ROUND_TRIP_MS = 60_000;

describe.each(PROFILES)('telemetry and trace over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  beforeEach(() => {
    resetMeshLock();
  });

  /** A sensor `relays` repeaters away that the radio knows, optionally logged in to. */
  async function withSensor({ world, radio, transport }: Mesh, relays: number, opts: { login: boolean }) {
    const sensor = world.sensor({
      name: 'Weather',
      battMv: 3900,
      telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 18.5 }],
    });
    repeaterChain(world, radio, sensor, relays, DEFAULT_LINK);
    radio.knows(sensor);
    const app = await connectApp(transport);
    const key = pathKey(sensor);
    if (opts.login) {
      const login = await app.settle(app.post(`/api/repeater/${key}/login`, { password: SENSOR_PASSWORD }), 20_000);
      if (login.status !== 200) throw new Error(`sensor login → ${login.status}`);
    }
    return { app, sensor, key };
  }

  /** A repeater one relay away, logged in as admin. A repeater, not the
   *  sensor: only repeaters answer status requests. */
  async function withRepeater({ world, radio, transport }: Mesh) {
    const node = world.repeater({ name: 'Summit', password: SENSOR_PASSWORD, battMv: 4020 });
    repeaterChain(world, radio, node, 1, DEFAULT_LINK);
    radio.knows(node);
    const app = await connectApp(transport);
    const key = pathKey(node);
    const login = await app.settle(app.post(`/api/repeater/${key}/login`, { password: SENSOR_PASSWORD }), 20_000);
    if (login.status !== 200) throw new Error(`repeater login → ${login.status}`);
    return { app, key };
  }

  const requestTelemetry = (app: MockApp, key: string) => app.post(`/api/telemetry/${key}/request`);

  describe('sensor telemetry', () => {
    test.for([0, 1, 2])(
      'a logged-in request over %i relay(s) is saved with the sensor’s readings',
      async (relays, { world, radio, transport }) => {
        const { app, key } = await withSensor({ world, radio, transport }, relays, { login: true });

        const res = await app.settle(requestTelemetry(app, key), ROUND_TRIP_MS);
        const saved = await app.get(`/api/telemetry/${key}`);

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          source: 'repeater',
          outcome: 'ok',
          aclRole: 'admin',
          hops: relays,
          route: 'direct',
        });
        expect((res.body.readings as { ch: number; value: number }[]).map((r) => [r.ch, r.value])).toEqual([
          [1, 3.9],
          [2, 18.5],
        ]);
        expect(saved.body).toEqual([expect.objectContaining({ id: res.body.id })]);
      },
    );

    test('a request without logging in goes unanswered and is saved as a timeout', async ({ world, radio, transport }) => {
      const { app, key } = await withSensor({ world, radio, transport }, 1, { login: false });

      const res = await app.settle(requestTelemetry(app, key), ROUND_TRIP_MS);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'timeout', repliedAt: null, readings: [] });
      expect(world.warnings).toEqual([]);
    });

    test('a second request for the same node while one is pending joins it', async ({ world, radio, transport }) => {
      const { app, key } = await withSensor({ world, radio, transport }, 1, { login: true });

      const first = requestTelemetry(app, key);
      const second = requestTelemetry(app, key);
      const [a, b] = [await app.settle(first, ROUND_TRIP_MS), await second];
      const saved = await app.get(`/api/telemetry/${key}`);

      expect([a.body.outcome, b.body.id]).toEqual(['ok', a.body.id]);
      expect(saved.body).toHaveLength(1);
      // One request went to the radio (the login was a SEND_LOGIN).
      expect(radio.frames.filter((f) => f.kind === 'command' && f.type === 'SEND_BINARY_REQ')).toHaveLength(1);
    });

    // #78: the radio tracks one pending mesh request at a time, so a status
    // request takes the mesh lock like telemetry does and holds it until its
    // reply. Whichever comes second is refused 409 `radio_busy` instead of
    // silently replacing the first. Against a repeater: the sensor firmware
    // doesn't answer status requests.
    test('a status request made while telemetry is pending does not cost the telemetry reply', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, key } = await withRepeater({ world, radio, transport });

      const telemetry = requestTelemetry(app, key);
      const status = app.post(`/api/repeater/${key}/status`);
      const res = await app.settle(telemetry, ROUND_TRIP_MS);

      expect(res.body).toMatchObject({ outcome: 'ok' });
      expect(await status).toMatchObject({ status: 409, body: { code: 'radio_busy', owner: 'telemetry' } });
    });

    test('a telemetry request made while a status request is pending does not cost the status reply', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, key } = await withRepeater({ world, radio, transport });
      const statuses = captureBus('repeaterStatus');

      const status = await app.post(`/api/repeater/${key}/status`);
      const telemetry = await app.settle(requestTelemetry(app, key), ROUND_TRIP_MS);

      expect(status.status).toBe(200);
      expect(telemetry).toMatchObject({ status: 409, body: { code: 'radio_busy', owner: 'status' } });
      expect(statuses.values).toHaveLength(1);
    });

    test('the status reply frees the radio for a telemetry request', async ({ world, radio, transport }) => {
      const { app, key } = await withRepeater({ world, radio, transport });
      const statuses = captureBus('repeaterStatus');

      await app.settle(app.post(`/api/repeater/${key}/status`), ROUND_TRIP_MS);
      const telemetry = await app.settle(requestTelemetry(app, key), ROUND_TRIP_MS);

      expect(statuses.values).toHaveLength(1);
      expect(telemetry.body).toMatchObject({ outcome: 'ok' });
    });
  });

  describe('trace', () => {
    const hash = (node: { publicKey: Uint8Array }) => toHex(node.publicKey).slice(0, 2);

    test('a trace out to a second repeater and back reports the SNR of every hop', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hill' });
      const top = world.repeater({ name: 'Top' });
      world.link(radio, hill, DEFAULT_LINK);
      world.link(hill, top, { snr: 3, rssi: -100 });
      radio.knows(hill, top);
      const app = await connectApp(transport);

      const near = await app.settle(app.post(`/api/repeater/${pathKey(hill)}/trace`, { tag: 1, pathHex: hash(hill) }));
      const far = await app.settle(
        app.post(`/api/repeater/${pathKey(top)}/trace`, { tag: 2, pathHex: hash(hill) + hash(top) + hash(hill) }),
      );

      expect(near).toEqual({
        status: 200,
        body: { ok: true, trace: expect.objectContaining({ hops: [{ hashHex: hash(hill), snrDb: 8 }], finalSnrDb: 8 }) },
      });
      expect(far.body.trace).toMatchObject({
        pathHashSize: 1,
        hops: [
          { hashHex: hash(hill), snrDb: 8 },
          { hashHex: hash(top), snrDb: 3 },
          { hashHex: hash(hill), snrDb: 3 },
        ],
        finalSnrDb: 8,
      });
    });

    test('a trace along a path that is broken times out and frees the radio', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hill' });
      const top = world.repeater({ name: 'Top' });
      world.link(radio, hill, DEFAULT_LINK);
      radio.knows(hill, top);
      const app = await connectApp(transport);

      const broken = await app.settle(
        app.post(`/api/repeater/${pathKey(top)}/trace`, { tag: 3, pathHex: hash(hill) + hash(top) + hash(hill) }),
        ROUND_TRIP_MS,
      );
      const after = await app.settle(app.post(`/api/repeater/${pathKey(hill)}/trace`, { tag: 4, pathHex: hash(hill) }));

      expect(broken.status).toBe(503);
      expect(broken.body.error).toMatch(/timed out after/);
      expect(after.status).toBe(200);
    });
  });
});
