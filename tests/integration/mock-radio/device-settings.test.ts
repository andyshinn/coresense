import { toHex } from '@andyshinn/meshcore-mock-radio';
import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { beforeEach, describe } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { DEFAULT_GPS_CONFIG } from '../../../src/shared/types';
import { connectApp, DEFAULT_LINK, mockRadioTest, PROFILES } from '../../support/mock-radio';

// The radio's own settings end to end: what the My Node and Settings screens
// write through /api/device, /api/transport and /api/telemetry/self must land
// in the radio's prefs, and change what it then does on air.

describe.each(PROFILES)('device settings on a mock radio (%s)', (profile) => {
  const test = mockRadioTest(profile);

  beforeEach(() => {
    // The state holder outlives a test; GPS state is not re-read on connect
    // (see the #63 pin below), so start every test from the default.
    stateHolder().setGpsConfig({ ...DEFAULT_GPS_CONFIG });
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

    // BUG (meshcore-ts#60, encodeSetRadioParams): the frequency is written in Hz,
    // but firmware reads that field in kHz (it reports 915000 in SELF_INFO,
    // which the library multiplies up to frequencyHz) and refuses anything
    // outside 300000..2500000. So every radio-parameter change — spreading
    // factor, bandwidth, repeat mode — is answered ERR_CODE_ILLEGAL_ARG.
    test.fails('changing one radio parameter keeps the others as the radio holds them', async ({ radio, transport }) => {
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
    test('GPS can be switched on where the board has one', async ({ world }) => {
      const radio = world.radio({ id: 'gps', name: 'Gps', customVars: { gps: '0' } });
      const app = await connectApp(radio.connectInProcess());

      const res = await app.settle(app.put('/api/device/gps', { enabled: true, intervalSec: 300 }));
      const vars = await app.settle(app.get('/api/device/custom-vars'));

      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect(radio.state.customVars.get('gps')).toBe('1');
      expect(vars).toEqual({ status: 200, body: { gps: '1' } });
      expect(stateHolder().getGpsConfig().enabled).toBe(true);
    });

    test('a board without GPS refuses and the setting stays off', async ({ transport }) => {
      const app = await connectApp(transport);

      const res = await app.settle(app.put('/api/device/gps', { enabled: true, intervalSec: 300 }));
      const vars = await app.settle(app.get('/api/device/custom-vars'));

      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/refused the GPS change/);
      expect(vars).toEqual({ status: 200, body: {} });
      expect(stateHolder().getGpsConfig().enabled).toBe(false);
    });

    // BUG (coresense #63): GPS state is never read on connect — only the
    // manual device refresh sends GET_CUSTOM_VARS — so the app shows whatever
    // was last set from here, even on a radio where GPS is already on.
    test.fails('connecting to a radio whose GPS is already on shows it on', async ({ world }) => {
      const radio = world.radio({ id: 'gps', name: 'Gps', customVars: { gps: '1' } });

      const app = await connectApp(radio.connectInProcess());
      await app.advance(60_000);

      expect(stateHolder().getGpsConfig().enabled).toBe(true);
    });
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
