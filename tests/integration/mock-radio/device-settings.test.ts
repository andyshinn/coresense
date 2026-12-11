import { gpsSensorSettings, toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe } from 'vitest';
import {
  RADIO_SETTINGS_POLL_MS,
  radioSettingsWatch,
  resetRadioSettingsWatch,
} from '../../../src/main/device/radioSettingsWatch';
import { stateHolder } from '../../../src/main/state/holder';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { DEFAULT_DEVICE_CAPABILITIES, DEFAULT_GPS_CONFIG } from '../../../src/shared/types';
import { connectApp, DEFAULT_LINK, mockRadioTest, PROFILES } from '../../support/mock-radio';
import { deferTeardown } from '../../support/teardown';

// The radio's own settings end to end: what the My Node and Settings screens
// write through /api/device, /api/transport and /api/telemetry/self must land
// in the radio's prefs, and change what it then does on air.

describe.each(PROFILES)('device settings on a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  beforeEach(() => {
    // The state holder outlives a test, and a radio that doesn't list `gps`
    // leaves it as it was, so start every test from the default.
    stateHolder().setGpsConfig({ ...DEFAULT_GPS_CONFIG });
    stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES });
  });

  describe('adverts', () => {
    test('a flood advert is relayed onward; a zero-hop advert is not', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hill' });
      world.link(radio, hill, DEFAULT_LINK);
      const app = await connectApp(transport);
      const adverts = () => world.onAir.filter((p) => p.payloadType === 'ADVERT').map((p) => [p.from, p.relays]);

      const flood = await app.settle(app.post('/api/transport/advert', { flood: true }));
      const afterFlood = adverts();
      const zeroHop = await app.settle(app.post('/api/transport/advert', { flood: false }));

      expect([flood.status, zeroHop.status]).toEqual([200, 200]);
      expect(afterFlood).toEqual([
        [radio.id, 0],
        [hill.id, 1],
      ]);
      expect(adverts().slice(2)).toEqual([[radio.id, 0]]);
    });

    test('the advert link is the radio’s own signed advert', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const res = await app.settle(app.get('/api/device/advert-link'));

      const { hex, uri } = res.body as { hex: string; uri: string };
      expect(res.status).toBe(200);
      expect(uri).toBe(`meshcore://${hex}`);
      expect(hex).toContain(toHex(radio.publicKey));
      expect(hex.endsWith(Buffer.from('Base').toString('hex'))).toBe(true);
    });
  });

  describe('identity and radio parameters', () => {
    test('a new name and position are written to the radio and survive a reboot', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const renamed = await app.settle(app.put('/api/device/identity', { name: 'Hilltop Base', lat: 30.5, lon: -97.5 }));
      const prefs = { ...radio.state.prefs };
      const reboot = await app.settle(app.post('/api/device/reboot'));
      const linkAfterReboot = transport.getState();
      await app.advance(30_000);
      await connectApp(radio.connectInProcess());

      expect([renamed.status, reboot.status]).toEqual([200, 200]);
      expect([prefs.nodeName, prefs.nodeLat, prefs.nodeLon]).toEqual(['Hilltop Base', 30.5, -97.5]);
      // The reboot drops the link; the next connection reads the saved name back.
      expect(linkAfterReboot).not.toBe('connected');
      expect(stateHolder().getOwner()).toMatchObject({ name: 'Hilltop Base' });
    });

    // Was pinned on meshcore-ts#60 (frequency written in Hz where firmware
    // reads kHz, so every change was refused ILLEGAL_ARG); fixed in 0.11.0.
    test('changing one radio parameter keeps the others as the radio holds them', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const res = await app.settle(app.put('/api/device/radio', { spreadingFactor: 9 }));

      expect(res).toEqual({ status: 200, body: { ok: true } });
      const { sf, freqMhz, bwKhz, cr, txPowerDbm } = radio.state.prefs;
      expect({ sf, freqMhz, bwKhz, cr, txPowerDbm }).toEqual({ sf: 9, freqMhz: 915, bwKhz: 250, cr: 5, txPowerDbm: 20 });
      expect(stateHolder().getRadioSettings()).toMatchObject({ spreadingFactor: 9, frequencyHz: 915_000_000 });
    });

    test('with two-byte path hashes set, our own posts carry two-byte hops', async ({ world, radio, transport }) => {
      const hill = world.repeater({ name: 'Hill' });
      world.link(radio, hill, DEFAULT_LINK);
      const app = await connectApp(transport);

      const res = await app.settle(app.put('/api/radio/path-hash-mode', { size: 2 }));
      await app.send('ch:Public', 'wide hashes');
      await app.advance(5_000);

      expect(res.status).toBe(200);
      expect(radio.state.prefs.pathHashMode).toBe(1); // firmware stores size - 1
      const [row] = app.channelMessages('Public');
      expect(row.state).toBe('heard');
      expect(row.meta?.paths?.[0]).toMatchObject({ hashMode: 2 });
      expect(row.meta?.paths?.[0].hops[1]).toMatchObject({ kind: 'hop', shortId: toHex(hill.publicKey).slice(0, 4) });
    });

    test('the radio’s clock and its packet counters are readable', async ({ world, radio, transport }) => {
      const alice = world.companion({ name: 'Alice' });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(transport);
      await world.play((s) => s.channelPost({ from: alice, channel: 'Public', text: 'count me' }).wait('3s'));
      await app.send('ch:Public', 'and me');
      await app.advance(3_000);

      const radioTime = radio.rtc.now();
      const clock = await app.settle(app.get('/api/device/clock'));
      const stats = await app.settle(app.post('/api/device/stats'));

      expect(clock).toEqual({ status: 200, body: { epochSecs: radioTime } });
      expect(stats.status).toBe(200);
      expect(stats.body).toMatchObject({
        core: { battMv: 4100, errFlags: 0 },
        radio: { lastRssi: -80, lastSnrDb: 8 },
        packets: { recv: 1, sent: 1, nRecvFlood: 1, nSentFlood: 1 },
      });
    });
  });

  describe('contact and telemetry policy', () => {
    test('auto-add settings decide what a new advert becomes, and are read back on reconnect', async ({
      world,
      radio,
      transport,
    }) => {
      const carol = world.companion({ name: 'Carol' });
      const rep = world.repeater({ name: 'Rep' });
      world.link(radio, carol, DEFAULT_LINK);
      world.link(radio, rep, DEFAULT_LINK);
      const app = await connectApp(transport);
      const current = (await app.get('/api/device/auto-add')).body as Record<string, unknown>;
      const wanted = { ...current, mode: 'selected', repeater: true, chat: false, radioMaxHops: 3 };

      const res = await app.settle(app.put('/api/device/auto-add', wanted));
      await world.play((s) => s.advert({ from: carol }).advert({ from: rep }).wait('5s'));
      const contacts = stateHolder()
        .getContacts()
        .map((c) => c.name);
      const pool = discoveredStore
        .list([])
        .map((d) => [d.name, d.onRadio])
        .sort();
      app.adapter.stop();
      await connectApp(radio.connectInProcess());

      expect(res.status).toBe(200);
      expect(radio.state.prefs).toMatchObject({ manualAddContacts: 1, autoaddMaxHops: 3 });
      // Only the repeater is auto-added; the chat node waits in the pool.
      expect(contacts).toEqual(['Rep']);
      expect(pool).toEqual([
        ['Carol', false],
        ['Rep', true],
      ]);
      expect(stateHolder().getAutoAddConfig()).toMatchObject({
        mode: 'selected',
        repeater: true,
        chat: false,
        radioMaxHops: 3,
        manualAddContacts: 1,
      });
    });

    test('saving telemetry or share-position leaves the radio in manual-add mode (#45)', async ({ world }) => {
      const radio = world.radio({ id: 'manual', name: 'Manual', prefs: { manualAddContacts: 1 } });
      const app = await connectApp(radio.connectInProcess());
      const otherParams = () => radio.frames.filter((f) => f.kind === 'command' && f.type === 'SET_OTHER_PARAMS').length;

      // Byte 1 of SET_OTHER_PARAMS is the radio's auto-add master switch. Both
      // saves send that frame, and once forced it to 0 (auto-add everything).
      // Each save is checked on its own, so one frame cannot cover both.
      const sent0 = otherParams();
      const policy = await app.settle(app.put('/api/device/telemetry-policy', { base: 2 }));
      const afterPolicy = { sent: otherParams() - sent0, manual: radio.state.prefs.manualAddContacts };
      const sent1 = otherParams();
      const identity = await app.settle(app.put('/api/device/identity', { sharePositionInAdvert: true }));
      const afterIdentity = { sent: otherParams() - sent1, manual: radio.state.prefs.manualAddContacts };

      expect([policy.status, identity.status]).toEqual([200, 200]);
      expect(afterPolicy).toEqual({ sent: 1, manual: 1 });
      expect(afterIdentity).toEqual({ sent: 1, manual: 1 });
      // Each frame also did the job it was sent for.
      expect(radio.state.prefs.telemetryModes.base).toBe(2);
      expect(radio.state.prefs.advertLocPolicy).toBe(1);
      expect(stateHolder().getAutoAddConfig()).toMatchObject({ mode: 'selected', manualAddContacts: 1 });
    });

    test('a partial telemetry-policy change keeps the fields it did not name', async ({ radio, transport }) => {
      const app = await connectApp(transport);
      await app.settle(app.put('/api/device/telemetry-policy', { base: 2, env: 1 }));

      const res = await app.settle(app.put('/api/device/telemetry-policy', { loc: 1, multiAcks: 1 }));

      expect(res.status).toBe(200);
      expect(radio.state.prefs.telemetryModes).toEqual({ base: 2, loc: 1, env: 1 });
      expect(radio.state.prefs.multiAcks).toBe(1);
      expect(stateHolder().getTelemetryPolicy()).toEqual({ base: 2, loc: 1, env: 1, multiAcks: 1 });
    });
  });

  describe('GPS', () => {
    const customVarReads = (radio: { frames: readonly { kind: string; type: string }[] }) =>
      radio.frames.filter((f) => f.kind === 'command' && f.type === 'GET_CUSTOM_VARS').length;
    const commands = (radio: { frames: readonly { kind: string; type: string }[] }, type: string) =>
      radio.frames.filter((f) => f.kind === 'command' && f.type === type).length;
    /** Stands in for a WS client showing a GPS control. */
    const showGpsControl = (on: boolean) => {
      const holder = { name: 'test client' };
      // Before the session's own teardown, so stop() isn't racing a held poll.
      deferTeardown(resetRadioSettingsWatch);
      radioSettingsWatch().set(holder, on);
      return holder;
    };

    test('GPS can be switched on where the board has one', async ({ world }) => {
      // A GPS board as firmware's EnvironmentSensorManager models it: `gps`
      // listed, `gps_interval` write-only.
      const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true, active: false }) });
      const app = await connectApp(radio.connectInProcess());

      const res = await app.settle(app.put('/api/device/gps', { enabled: true, intervalSec: 300 }));
      const vars = await app.settle(app.get('/api/device/custom-vars'));

      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect(radio.state.sensors.get()).toContainEqual({ name: 'gps', value: '1' });
      expect(vars).toEqual({ status: 200, body: { gps: '1' } });
      expect(stateHolder().getGpsConfig().enabled).toBe(true);
    });

    test('the radio reports whether it has a GPS module', async ({ world, transport }) => {
      const withGps = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true }) });

      await connectApp(transport);
      const without = stateHolder().getDeviceCapabilities().gps;
      await connectApp(withGps.connectInProcess());
      const withModule = stateHolder().getDeviceCapabilities().gps;

      expect([without, withModule]).toEqual([false, true]);
    });

    test('a board without a GPS module is refused without asking the radio', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const res = await app.settle(app.put('/api/device/gps', { enabled: true, intervalSec: 300 }));

      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/No GPS module detected/);
      expect(commands(radio, 'SET_CUSTOM_VAR')).toBe(0);
      expect(stateHolder().getGpsConfig().enabled).toBe(false);
    });

    // Was pinned on coresense #63 (GPS state never read on connect). Since
    // meshcore-ts 0.12.0 the handshake sends CMD_GET_CUSTOM_VARS, and its
    // `gpsConfig` lands in the holder through adapterEvents.
    test('connecting to a radio whose GPS is already on shows it on', async ({ world }) => {
      const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true, active: true }) });

      await connectApp(radio.connectInProcess());

      expect(stateHolder().getGpsConfig().enabled).toBe(true);
    });

    test('a GPS toggle made on the radio shows up while a GPS control is shown', async ({ world }) => {
      const gps = gpsSensorSettings({ detected: true, active: false });
      const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gps });
      const app = await connectApp(radio.connectInProcess());
      showGpsControl(true);

      gps.active = true; // the radio's own GPS button
      await app.advance(RADIO_SETTINGS_POLL_MS);

      expect(stateHolder().getGpsConfig().enabled).toBe(true);
    });

    test('the radio is polled only while a GPS control is shown', async ({ world }) => {
      const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true }) });
      const app = await connectApp(radio.connectInProcess());
      const afterConnect = customVarReads(radio);

      await app.advance(5 * RADIO_SETTINGS_POLL_MS);
      const hidden = customVarReads(radio) - afterConnect;
      const holder = showGpsControl(true);
      await app.advance(2 * RADIO_SETTINGS_POLL_MS);
      const shown = customVarReads(radio) - afterConnect;
      radioSettingsWatch().release(holder);
      await app.advance(5 * RADIO_SETTINGS_POLL_MS);
      const released = customVarReads(radio) - afterConnect;

      expect([hidden, shown, released]).toEqual([0, 2, 2]);
    });

    test('a radio with no GPS module is never polled', async ({ radio, transport }) => {
      const app = await connectApp(transport);
      const afterConnect = customVarReads(radio);

      showGpsControl(true);
      await app.advance(3 * RADIO_SETTINGS_POLL_MS);

      expect(radioSettingsWatch().isWatching()).toBe(false);
      expect(customVarReads(radio)).toBe(afterConnect);
    });

    test('the GPS receiver needs the 1.19 CLI and a location provider', async ({ world }) => {
      const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true }) });
      const app = await connectApp(radio.connectInProcess());

      const res = await app.settle(app.get('/api/device/gps/receiver'));

      // 1.19 knows `gps` but the mock's build has no location provider; 1.18
      // answers "Unknown command"; 1.17 has no CLI command, so nothing is sent.
      const expected = {
        'fw-1.19': { status: 501, code: 'gps_no_provider', frames: 1 },
        'fw-1.18': { status: 501, code: 'gps_cli_unsupported', frames: 1 },
        'fw-1.17': { status: 501, code: 'gps_cli_unsupported', frames: 0 },
      }[profile];
      expect({
        status: res.status,
        code: (res.body as { code?: string }).code,
        frames: commands(radio, 'RUN_CLI_COMMAND'),
      }).toEqual(expected);
    });

    test.skipIf(profile !== 'fw-1.19')(
      'a GPS period the 1.19 firmware refuses is reported in its words and not followed by a re-read',
      async ({ world }) => {
        const radio = world.radio({ id: 'gps', name: 'Gps', sensors: gpsSensorSettings({ detected: true }) });
        const app = await connectApp(radio.connectInProcess());
        const reads = customVarReads(radio);

        const res = await app.settle(app.put('/api/device/gps/period', { seconds: 600 }));

        expect(res.status).toBe(501);
        expect((res.body as { code?: string }).code).toBe('gps_no_provider');
        expect(customVarReads(radio)).toBe(reads);
      },
    );
  });

  describe('channel slots', () => {
    test('a channel removed from the radio stops receiving and cannot be posted to', async ({ world }) => {
      const radio = world.radio({ id: 'two', name: 'Two', channels: ['Public', '#ops'] });
      const alice = world.companion({ name: 'Alice', channels: ['Public', '#ops'] });
      world.link(radio, alice, DEFAULT_LINK);
      const app = await connectApp(radio.connectInProcess());

      const removed = await app.settle(app.post(`/api/channels/${encodeURIComponent('ch:#ops')}/remove-from-device`));
      await world.play((s) =>
        s
          .channelPost({ from: alice, channel: '#ops', text: 'anyone there' })
          .channelPost({ from: alice, channel: 'Public', text: 'still here' })
          .wait('5s'),
      );
      const sent = await app.send('ch:#ops', 'into the void');

      expect(removed).toEqual({ status: 200, body: { ok: true } });
      expect(radio.state.channels.filter((c) => c.name).map((c) => c.name)).toEqual(['Public']);
      // Kept in the app without a slot, so it can be pushed again later.
      expect(
        stateHolder()
          .getChannels()
          .map((c) => [c.name, c.idx]),
      ).toEqual([
        ['Public', 0],
        ['#ops', undefined],
      ]);
      expect(app.channelMessages('#ops').map((m) => [m.body, m.state])).toEqual([['into the void', 'failed']]);
      expect(app.channelMessages('Public').map((m) => m.body)).toEqual(['still here']);
      expect(sent).toEqual({ status: 503, body: { error: 'no slot index known for ch:#ops' } });
    });
  });

  describe('the radio’s own telemetry', () => {
    test('a live reading shows the battery and can be saved as a snapshot', async ({ radio, transport }) => {
      const app = await connectApp(transport);

      const live = await app.settle(app.post('/api/telemetry/self/live'));
      const snapshot = await app.post('/api/telemetry/self/snapshot');
      const saved = await app.get(`/api/telemetry/${toHex(radio.publicKey)}`);

      expect(live.status).toBe(200);
      expect(live.body.readings).toEqual([expect.objectContaining({ ch: 1, value: 4.1 })]);
      expect(snapshot.body).toMatchObject({ source: 'companion', outcome: 'ok', route: 'local' });
      expect(saved.body).toEqual([expect.objectContaining({ id: snapshot.body.id })]);
    });
  });
});
