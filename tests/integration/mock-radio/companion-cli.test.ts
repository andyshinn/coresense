import { expect } from '@andyshinn/meshcore-mock-radio/vitest';
import { describe } from 'vitest';
import type { CompanionSettings, CompanionSettingsWriteResponse } from '../../../src/shared/companion';
import { connectApp, mockRadioTest } from '../../support/mock-radio';

// The radio's own CLI (CMD_RUN_CLI_COMMAND) through the real main-process
// stack. The mock models the companion CLI of firmware 1.18: radio prefs,
// name, pin, board, ver and whole-hour tz.offset; 1.19 keys answer
// `Unknown command`, as they do on a real 1.18 radio. fw-1.17 has no CLI.

describe('the radio CLI on a mock radio (fw-1.18)', () => {
  const test = mockRadioTest('fw-1.18');

  test('runs a line and answers the reply verbatim', async ({ transport }) => {
    const app = await connectApp(transport);

    const tz = await app.settle(app.post('/api/device/cli', { command: 'get tz.offset' }), 1_000);
    expect(tz).toEqual({ status: 200, body: { reply: '> 0' } });

    const unknown = await app.settle(app.post('/api/device/cli', { command: 'get ble.name' }), 1_000);
    expect(unknown).toEqual({ status: 200, body: { reply: 'Unknown command' } });

    const radio = await app.settle(app.post('/api/device/cli', { command: 'get radio' }), 1_000);
    expect(radio.status).toBe(200);
    expect(radio.body.reply).toMatch(/^> [\d.]+,[\d.]+,\d+,\d+$/);
  });

  test('refuses a line the radio could not take, before sending', async ({ transport }) => {
    const app = await connectApp(transport);
    const tooLong = await app.post('/api/device/cli', { command: `set name ${'x'.repeat(170)}` });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_body');
  });

  test('reads the settings: tz on 1.18, the 1.19 keys unsupported without asking twice', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.get('/api/device/companion-settings'), 2_000);

    expect(res.status).toBe(200);
    const s = res.body as CompanionSettings;
    expect(s.tzOffset).toEqual({ state: 'ok', value: 0 });
    expect(s.tzWholeHoursOnly).toBe(true);
    expect(s.bleName).toEqual({ state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' });
    expect(s.adcMultiplier).toEqual({ state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' });
    expect(s.buzzer).toEqual({ state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' });
  });

  test('writes a whole-hour offset and answers the re-read', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.put('/api/device/companion-settings', { tzOffset: -5 }), 2_000);

    expect(res.status).toBe(200);
    const body = res.body as unknown as CompanionSettingsWriteResponse;
    expect(body.settings.tzOffset).toEqual({ state: 'ok', value: -5 });
    expect(body.rebootRequired).toBeUndefined();
    const cli = await app.settle(app.post('/api/device/cli', { command: 'get tz.offset' }), 1_000);
    expect(cli.body).toEqual({ reply: '> -5' });
  });

  // 1.18 truncates 5.5 to 5 and still answers OK; the library's read-back
  // catches it. The radio then holds 5, which a re-read shows.
  test('a fractional offset on 1.18 is refused after the radio truncated it', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.put('/api/device/companion-settings', { tzOffset: 5.5 }), 2_000);

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('cli_refused');
    const after = await app.settle(app.get('/api/device/companion-settings'), 2_000);
    expect((after.body as CompanionSettings).tzOffset).toEqual({ state: 'ok', value: 5 });
  });

  test('a 1.19 setting is refused as unsupported', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.put('/api/device/companion-settings', { buzzer: true }), 2_000);

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('cli_unsupported');
  });

  test('an out-of-range value is refused before sending', async ({ transport }) => {
    const app = await connectApp(transport);
    const res = await app.put('/api/device/companion-settings', { tzOffset: 15 });
    expect(res.status).toBe(400);
    const two = await app.put('/api/device/companion-settings', { tzOffset: 1, buzzer: true });
    expect(two.status).toBe(400);
  });
});

describe('the radio CLI on a mock radio (fw-1.17)', () => {
  const test = mockRadioTest('fw-1.17');

  test('the CLI is refused before sending', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.post('/api/device/cli', { command: 'ver' });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('cli_unsupported');
  });

  test('every setting reads as unsupported, and none is sent', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.get('/api/device/companion-settings');

    expect(res.status).toBe(200);
    const s = res.body as CompanionSettings;
    expect(s.tzOffset).toEqual({ state: 'unsupported', reason: 'Needs companion firmware 1.18 or later' });
    expect(s.bleName.state).toBe('unsupported');
    expect(s.adcMultiplier.state).toBe('unsupported');
    expect(s.buzzer.state).toBe('unsupported');
    const write = await app.put('/api/device/companion-settings', { tzOffset: 1 });
    expect(write.status).toBe(501);
  });
});

// The fw-1.19 mock models a build with no buzzer, no adjustable ADC and no
// GPS provider, a float tz.offset and ble.name.
describe('the radio CLI on a mock radio (fw-1.19)', () => {
  const test = mockRadioTest('fw-1.19');

  test('reads the settings and says which ones this board lacks', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.get('/api/device/companion-settings'), 2_000);

    expect(res.status).toBe(200);
    const s = res.body as CompanionSettings;
    expect(s.tzOffset).toEqual({ state: 'ok', value: 0 });
    expect(s.tzWholeHoursOnly).toBe(false);
    expect(s.bleName).toEqual({ state: 'ok', value: 'MeshCore-Base' });
    expect(s.adcMultiplier).toEqual({ state: 'unsupported', reason: "This board's battery reading can't be calibrated" });
    expect(s.buzzer).toEqual({ state: 'unsupported', reason: 'This radio has no buzzer' });
  });

  test('keeps a fractional offset', async ({ transport }) => {
    const app = await connectApp(transport);

    const res = await app.settle(app.put('/api/device/companion-settings', { tzOffset: 5.75 }), 2_000);

    expect(res.status).toBe(200);
    expect((res.body as unknown as CompanionSettingsWriteResponse).settings.tzOffset).toEqual({ state: 'ok', value: 5.75 });
    const cli = await app.settle(app.post('/api/device/cli', { command: 'get tz.offset' }), 1_000);
    expect(cli.body).toEqual({ reply: '> 5.75' });
  });

  test('sets and resets the BLE name, which needs a reboot', async ({ transport }) => {
    const app = await connectApp(transport);

    const set = await app.settle(app.put('/api/device/companion-settings', { bleName: 'Field Unit' }), 2_000);
    expect(set.status).toBe(200);
    const body = set.body as unknown as CompanionSettingsWriteResponse;
    expect(body.rebootRequired).toBe(true);
    expect(body.settings.bleName).toEqual({ state: 'ok', value: 'Field Unit' });

    const reset = await app.settle(app.put('/api/device/companion-settings', { bleName: null }), 2_000);
    expect((reset.body as unknown as CompanionSettingsWriteResponse).settings.bleName).toEqual({
      state: 'ok',
      value: 'MeshCore-Base',
    });
  });

  test('a setting the board lacks is refused as unsupported', async ({ transport }) => {
    const app = await connectApp(transport);

    const adc = await app.settle(app.put('/api/device/companion-settings', { adcMultiplier: 2 }), 2_000);
    expect(adc.status).toBe(501);
    expect(adc.body).toMatchObject({ code: 'cli_unsupported', error: 'Error: unsupported' });

    const buzzer = await app.settle(app.put('/api/device/companion-settings', { buzzer: true }), 2_000);
    expect(buzzer.status).toBe(501);
  });

  test('a GPS command on a build without GPS answers its error verbatim', async ({ transport }) => {
    const app = await connectApp(transport);
    const res = await app.settle(app.post('/api/device/cli', { command: 'gps' }), 1_000);
    expect(res.body).toEqual({ reply: 'Error, gps provider not found' });
  });
});
