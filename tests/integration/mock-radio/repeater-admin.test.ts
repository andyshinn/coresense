import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe } from 'vitest';
import { adminSessions } from '../../../src/main/bridge/adminSession';
import { meshLockHolder, resetMeshLock } from '../../../src/main/telemetry/meshLock';
import { isRefusalReply } from '../../../src/renderer/panels/repeater-admin/cli/lib/send';
import { featureAccess } from '../../../src/shared/repeater-admin/access';
import { decodeErrEvents, ERR_EVENTS_FIELD, formatDupCounter } from '../../../src/shared/repeater-admin/status';
import { unknownCommandReply } from '../../../src/shared/repeater-cli/catalog';
import { captureBus } from '../../support/bus';
import {
  connectApp,
  keyOf,
  type Mesh,
  type MockApp,
  mockRadioTest,
  PROFILES,
  repeaterChain,
} from '../../support/mock-radio';

// Repeater admin end to end: the /api/repeater routes drive a real
// MeshCoreSession against a mock radio whose mesh holds simple_repeater
// models (login, ACL, status, neighbours, owner info, remote CLI).

const LINK = { snr: 9.5, rssi: -72 };
const DUP_FIELD = 'Direct dups';
const ADMIN = 'hunter2';

/** Run an awaited admin request to completion: fire it, advance fake time
 *  until it settles (a mesh round-trip, or the library's timeout). */
async function settle<T>(app: MockApp, request: Promise<T>, ms = 30_000): Promise<T> {
  await app.advance(ms);
  return request;
}

function admin(app: MockApp, key: string, op: string, body?: unknown, ms?: number) {
  return settle(app, app.post(`/api/repeater/${key}/${op}`, body), ms);
}

describe.each(PROFILES)('repeater admin over a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  beforeEach(() => {
    resetMeshLock();
  });

  describe('login', () => {
    test('the admin password logs in as admin and the session is readable', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);

      const res = await admin(app, key, 'login', { password: ADMIN });

      expect(res.status).toBe(200);
      expect(res.body.session).toMatchObject({ contactKey: key, role: 'admin', aclRole: 'admin' });
      expect(radio).toHaveReceivedCommand('SEND_LOGIN');
      expect(radio).toHavePushed('LOGIN_SUCCESS');
      expect(hill.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);
      const session = await app.api.request(`/api/repeater/${key}/session`);
      expect(((await session.json()) as { session: unknown }).session).toMatchObject({ role: 'admin' });
      expect(meshLockHolder()).toBeNull();
    });

    test('a blank password logs in as guest', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);

      const res = await admin(app, key, 'login', { password: '' });

      expect(res.status).toBe(200);
      expect(res.body.session).toMatchObject({ role: 'guest' });
    });

    test('the read-only password logs in read-only on 1.19, and is just a wrong password before it', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN, guestPassword: 'visitor', roPassword: 'reader' });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);

      const res = await admin(app, key, 'login', { password: 'reader' }, 60_000);

      if (profile === 'fw-1.19') {
        expect(res.status).toBe(200);
        expect(res.body.session).toMatchObject({ role: 'readOnly' });
        expect(featureAccess('repeater', 'readOnly', 'cli').allowed).toBe(false);
      } else {
        expect(res.status).toBe(503);
        expect(adminSessions.getSession(key)).toBeNull();
      }
    });

    test('a wrong password times out as an error, leaves no session and frees the radio', async ({
      world,
      radio,
      transport,
    }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN, guestPassword: 'visitor' });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);

      const res = await admin(app, key, 'login', { password: 'nope' }, 60_000);

      expect(res.status).toBe(503);
      expect(adminSessions.getSession(key)).toBeNull();
      expect(meshLockHolder()).toBeNull();
      // …and a correct login straight after works.
      const ok = await admin(app, key, 'login', { password: ADMIN });
      expect(ok.status).toBe(200);
    });

    test.for([1, 3])('login through %i relay(s) works', async (hops, { world, radio, transport }) => {
      const far = world.repeater({ name: 'Far', password: ADMIN });
      repeaterChain(world, radio, far, hops, LINK);
      radio.knows(far);
      const app = await connectApp(transport);
      const key = keyOf(far);

      const res = await admin(app, key, 'login', { password: ADMIN }, 60_000);

      expect(res.status).toBe(200);
      expect(res.body.session).toMatchObject({ role: 'admin' });
    });

    test('a second request while a login is in flight gets 409 radio_busy', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);

      const login = app.post(`/api/repeater/${key}/login`, { password: 'nope' });
      await app.advance(500);
      const second = await app.post(`/api/repeater/${key}/owner`);
      await app.advance(60_000);

      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'radio_busy', owner: 'login' });
      expect((await login).status).toBe(503);
    });

    test('logout clears the session', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);
      await admin(app, key, 'login', { password: ADMIN });

      const res = await admin(app, key, 'logout', undefined, 5_000);

      expect(res.status).toBe(200);
      expect(adminSessions.getSession(key)).toBeNull();
    });

    // coresense #72: adminSessions used to outlive the link, so GET /session
    // kept reporting "logged in as admin" after the radio dropped. The
    // SessionAdapter now clears it on every transport edge.
    test('a dropped link ends the admin session', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);
      await admin(app, key, 'login', { password: ADMIN });
      expect(adminSessions.getSession(key)).not.toBeNull();

      transport.faults.disconnect();
      await app.advance(1_000);
      expect(adminSessions.getSession(key)).toBeNull();
    });
  });

  describe('requests after login', () => {
    async function loggedIn({ world, radio, transport }: Mesh, opts: Parameters<Mesh['world']['repeater']>[0] = {}) {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN, owner: 'Ops|ops@example.com', ...opts });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);
      const login = await admin(app, key, 'login', { password: ADMIN });
      expect(login.status).toBe(200);
      return { hill, app, key };
    }

    test('CLI get / set round-trips against the repeater’s prefs', async ({ world, radio, transport }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport });

      const ver = await admin(app, key, 'cli', { command: 'ver' });
      const set = await admin(app, key, 'cli', { command: 'set name Summit' });
      const get = await admin(app, key, 'cli', { command: 'get name' });

      expect(ver.status).toBe(200);
      expect(String(ver.body.reply)).toMatch(/v1\.1[789]/);
      expect(set).toMatchObject({ status: 200, body: { reply: 'OK' } });
      expect(get).toMatchObject({ status: 200, body: { reply: '> Summit' } });
      expect(hill.cli('get name')).toBe('> Summit');
      expect(meshLockHolder()).toBeNull();
    });

    test('a CLI command the repeater never answers is a 504 cli_timeout and frees the radio', async ({
      world,
      radio,
      transport,
    }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport });
      hill.onCli('neighbors', null);

      const res = await admin(app, key, 'cli', { command: 'neighbors' }, 120_000);

      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({ code: 'cli_timeout' });
      expect(meshLockHolder()).toBeNull();
      // The next command still works.
      const next = await admin(app, key, 'cli', { command: 'get name' });
      expect(next).toMatchObject({ status: 200, body: { reply: '> Hilltop' } });
    });

    // Firmware CLI replies carry no request tag, so a reply is matched to
    // whatever command is pending for that repeater. Fixed in meshcore-ts
    // 0.10.1 (#55) for the case below: a reply that lands sooner after a new
    // command than the repeater could possibly have answered it (500 ms) is
    // taken to be the late reply still owed to the timed-out one.
    test('a CLI reply arriving after its command timed out is not given to the next command', async ({
      world,
      radio,
      transport,
    }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport });
      hill.onCli('ver', { reply: 'LATE', delay: '40s' });

      // `ver` times out at 30 s and its reply reaches the radio at ~41.2 s:
      // 200 ms after the next command goes out (41.0 s), a full second before
      // that command's own reply (~42.2 s).
      const first = await admin(app, key, 'cli', { command: 'ver' }, 41_000);
      const second = await admin(app, key, 'cli', { command: 'get name' });

      expect(first.status).toBe(504);
      expect(second).toMatchObject({ status: 200, body: { reply: '> Hilltop' } });
    });

    test('a fire-and-forget CLI command answers 202 without waiting', async ({ world, radio, transport }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport });

      const res = await admin(app, key, 'cli', { command: 'set name Quiet', expectReply: false }, 5_000);

      expect(res.status).toBe(202);
      expect(hill.cli('get name')).toBe('> Quiet');
    });

    test('owner info, ACL and neighbours come back parsed', async ({ world, radio, transport }) => {
      const other = world.repeater({ name: 'Other' });
      const { app, key } = await loggedIn(
        { world, radio, transport },
        {
          neighbours: [{ node: other, snr: 7.5, heardAgo: '90s' }],
        },
      );

      const owner = await admin(app, key, 'owner');
      const acl = await admin(app, key, 'acl');
      const neighbours = await admin(app, key, 'neighbours', {});

      expect(owner).toMatchObject({
        status: 200,
        body: { info: { nodeName: 'Hilltop', ownerInfo: 'Ops\nops@example.com' } },
      });
      expect(acl.status).toBe(200);
      expect(acl.body.entries).toEqual([
        expect.objectContaining({ pubKeyPrefixHex: toHex(radio.publicKey).slice(0, 12), role: 'admin', isAdmin: true }),
      ]);
      expect(neighbours.status).toBe(200);
      expect(neighbours.body.page).toMatchObject({
        total: 1,
        neighbours: [{ pubKeyPrefixHex: toHex(other.publicKey).slice(0, 12), snrDb: 7.5 }],
      });
    });

    test('a status request is accepted and the repeater’s answer is broadcast decoded', async ({
      world,
      radio,
      transport,
    }) => {
      const { app, key } = await loggedIn({ world, radio, transport }, { battMv: 4020 });

      const statuses = captureBus('repeaterStatus');

      const res = await admin(app, key, 'status', undefined, 10_000);

      expect(res.status).toBe(200);
      expect(radio).toHavePushed('STATUS_RESPONSE');
      expect(statuses.values).toHaveLength(1);
      expect(statuses.last()).toMatchObject({ contactKey: key });
      expect(statuses.last()?.fields).toContainEqual({ name: 'Battery', value: 4.02, unit: 'V' });
    });

    test('the status counters read the way this firmware sends them: 1.19 saturates dups, older wraps', async ({
      world,
      radio,
      transport,
    }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport });
      hill.seedStats({ directDups: 70_000, errFlags: 0x102 });
      const statuses = captureBus('repeaterStatus');

      const res = await admin(app, key, 'status', undefined, 10_000);

      expect(res.status).toBe(200);
      const fields = statuses.last()?.fields ?? [];
      const value = (name: string) => fields.find((f) => f.name === name)?.value;
      const dups = value(DUP_FIELD) as number;
      expect(dups).toBe(profile === 'fw-1.19' ? 65535 : 70_000 & 0xffff);
      expect(formatDupCounter(dups).saturated).toBe(profile === 'fw-1.19');
      expect(decodeErrEvents(value(ERR_EVENTS_FIELD) as number).flags.map((f) => f.key)).toEqual(['CAD_TIMEOUT', 'DIAG1']);
    });

    test('ro.password is a 1.19 command; older firmware answers it as unknown', async ({ world, radio, transport }) => {
      const { app, key } = await loggedIn({ world, radio, transport });

      const res = await admin(app, key, 'cli', { command: 'set ro.password reader' });

      expect(res.status).toBe(200);
      const reply = String(res.body.reply);
      if (profile === 'fw-1.19') {
        expect(reply).toBe('OK');
        expect(isRefusalReply(reply)).toBe(false);
      } else {
        expect(unknownCommandReply(reply)).toBe(true);
        expect(isRefusalReply(reply)).toBe(true);
      }
    });

    test('a telemetry request is saved with the repeater’s readings', async ({ world, radio, transport }) => {
      const { app, key } = await loggedIn(
        { world, radio, transport },
        {
          battMv: 4020,
          telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
        },
      );

      const res = await settle(app, app.post(`/api/telemetry/${key}/request`), 60_000);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: 'ok', source: 'repeater' });
      expect(res.body.readings).toEqual([
        expect.objectContaining({ ch: 1, value: 4.02 }),
        expect.objectContaining({ ch: 2, value: 21.5 }),
      ]);
    });

    test('an admin CLI command from a guest goes unanswered and changes nothing', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hilltop', password: ADMIN });
      world.link(radio, hill, LINK);
      radio.knows(hill);
      const app = await connectApp(transport);
      const key = keyOf(hill);
      await admin(app, key, 'login', { password: '' });

      const res = await admin(app, key, 'cli', { command: 'set name Pwned' }, 120_000);

      // The repeater drops it silently, so the app sees a timeout, not a refusal.
      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({ code: 'cli_timeout' });
      expect(hill.cli('get name')).toBe('> Hilltop');
    });

    test('a repeater reboot mid-session: commands time out, then work again after re-login', async ({
      world,
      radio,
      transport,
    }) => {
      const { hill, app, key } = await loggedIn({ world, radio, transport }, { rebootDelay: '30s' });

      hill.reboot();
      const during = await admin(app, key, 'cli', { command: 'get name' }, 40_000);
      await app.advance(30_000);
      const relog = await admin(app, key, 'login', { password: ADMIN }, 60_000);
      const after = await admin(app, key, 'cli', { command: 'get name' });

      expect(during.status).toBe(504);
      expect(relog.status).toBe(200);
      expect(after).toMatchObject({ status: 200, body: { reply: '> Hilltop' } });
    });

    test('admin requests to two repeaters do not cross-talk', async ({ world, radio, transport }) => {
      const north = world.repeater({ name: 'North', password: ADMIN });
      const south = world.repeater({ name: 'South', password: ADMIN });
      world.link(radio, north, LINK);
      world.link(radio, south, LINK);
      radio.knows(north, south);
      const app = await connectApp(transport);
      for (const r of [north, south]) {
        expect((await admin(app, keyOf(r), 'login', { password: ADMIN })).status).toBe(200);
      }

      const a = await admin(app, keyOf(north), 'cli', { command: 'get name' });
      const b = await admin(app, keyOf(south), 'cli', { command: 'get name' });

      expect(a.body.reply).toBe('> North');
      expect(b.body.reply).toBe('> South');
    });

    test('a DM arriving mid-CLI does not disturb the CLI reply or the DM', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, LINK);
      radio.knows(alice);
      const { app, key } = await loggedIn({ world, radio, transport });
      // radio.knows() after connect is invisible to the app until a re-sync.
      await settle(app, app.post('/api/contacts/refresh'), 15_000);

      const cli = app.post(`/api/repeater/${key}/cli`, { command: 'get name' });
      alice.dm(radio, 'interrupting');
      await app.advance(30_000);

      expect(await cli).toMatchObject({ status: 200, body: { reply: '> Hilltop' } });
      expect(app.dms(alice).map((m) => m.body)).toEqual(['interrupting']);
    });
  });
});
