import { Errors, Features, Models } from '@andyshinn/meshcore-ts';
import { describe, expect, it, vi } from 'vitest';
import {
  type CompanionCliSession,
  classifyCliError,
  readCompanionSettings,
  runLocalCli,
  writeCompanionSetting,
} from '../../../../src/main/device/companionCli';
import {
  LOCAL_CLI_MAX_COMMAND_BYTES,
  LOCAL_CLI_TIMEOUT_MS,
  LOCAL_CLI_UNKNOWN_COMMAND,
  MAX_COMPANION_BLE_NAME_BYTES,
  UNSUPPORTED_REASON,
} from '../../../../src/shared/companion';

// The radio's own CLI and its 1.19 settings over a fake session: the 1.19
// happy paths the mock radio (a 1.18 model) can't reach, and the error mapping.

const unknown = (command: string) => new Errors.CompanionCliError(command, 'Unknown command');
const refused = (command: string, reply: string) => new Errors.CompanionCliError(command, reply);

/** A 1.19 radio with a buzzer and an adjustable ADC, unless overridden. */
function session119(over: Partial<CompanionCliSession> = {}) {
  return {
    runCli: vi.fn(async (_c: string) => '> 0.0'),
    requestCustomVars: vi.fn(async (_key?: string) => ({})),
    reboot: vi.fn(async () => ({ ok: true })),
    getCompanionTzOffset: vi.fn(async () => 5.5),
    setCompanionTzOffset: vi.fn(async (_h: number) => {}),
    getCompanionBleName: vi.fn(async () => 'MeshCore-Base'),
    setCompanionBleName: vi.fn(async (name: string | null) => ({
      name: name ?? 'MeshCore-Base',
      rebootRequired: true as const,
    })),
    getCompanionAdcMultiplier: vi.fn(async () => 1.85),
    setCompanionAdcMultiplier: vi.fn(async (_v: number) => {}),
    getCompanionBuzzer: vi.fn(async () => true),
    setCompanionBuzzer: vi.fn(async (_on: boolean) => {}),
    ...over,
  } satisfies CompanionCliSession;
}

const V119 = { firmwareVerCode: 14, firmwareVersion: 'v1.19.0' };
const V118 = { firmwareVerCode: 14, firmwareVersion: 'v1.18.0' };
const V117 = { firmwareVerCode: 13, firmwareVersion: 'v1.17.1' };

describe('shared constants mirror the library', () => {
  it('pins each mirrored value', () => {
    expect(LOCAL_CLI_MAX_COMMAND_BYTES).toBe(Features.LOCAL_CLI_MAX_COMMAND_BYTES);
    expect(LOCAL_CLI_UNKNOWN_COMMAND).toBe(Features.LOCAL_CLI_UNKNOWN_COMMAND);
    expect(MAX_COMPANION_BLE_NAME_BYTES).toBe(Features.MAX_COMPANION_BLE_NAME_BYTES);
    expect(LOCAL_CLI_TIMEOUT_MS).toBe(Models.LOCAL_CLI_TIMEOUT_MS);
  });
});

describe('runLocalCli', () => {
  it('resolves the reply verbatim, Unknown command included', async () => {
    const s = session119({ runCli: vi.fn(async () => 'Unknown command') });
    await expect(runLocalCli(s, 14, 'get nothing')).resolves.toBe('Unknown command');
    expect(s.runCli).toHaveBeenCalledWith('get nothing', { signal: undefined });
  });

  it('re-reads the custom vars after a line that can flip the GPS', async () => {
    const s = session119({ runCli: vi.fn(async () => 'OK') });
    for (const line of ['gps on', 'gps off', 'gps once -s', 'gps period 600', 'ab|gps period 60']) {
      await runLocalCli(s, 14, line);
    }
    expect(s.requestCustomVars).toHaveBeenCalledTimes(5);
    // A read, a refusal, or a command the radio didn't know changes nothing.
    await runLocalCli(s, 14, 'gps period');
    await runLocalCli(s, 14, 'gps firstfix 60');
    vi.mocked(s.runCli).mockResolvedValueOnce('Error, gps provider not found');
    await runLocalCli(s, 14, 'gps on');
    vi.mocked(s.runCli).mockResolvedValueOnce('Unknown command');
    await runLocalCli(s, 14, 'gps on');
    // A tagged refusal comes back under the caller's tag; it is still a refusal.
    vi.mocked(s.runCli).mockResolvedValueOnce('ab|Unknown command');
    await expect(runLocalCli(s, 14, 'ab|gps on')).resolves.toBe('ab|Unknown command');
    vi.mocked(s.runCli).mockResolvedValueOnce('ab|Error, gps provider not found');
    await runLocalCli(s, 14, 'ab|gps period 60');
    expect(s.requestCustomVars).toHaveBeenCalledTimes(5);
    // Best effort: a failed re-read still answers the line's reply.
    vi.mocked(s.requestCustomVars).mockRejectedValueOnce(new Error('timeout'));
    await expect(runLocalCli(s, 14, 'gps off')).resolves.toBe('OK');
  });

  it('sends a multibyte-tagged reboot as CMD_REBOOT too', async () => {
    const s = session119();
    await runLocalCli(s, 14, 'é|reboot');
    expect(s.reboot).toHaveBeenCalledTimes(1);
    expect(s.runCli).not.toHaveBeenCalled();
  });

  it('refuses before sending on firmware older than 1.18', async () => {
    const s = session119();
    await expect(runLocalCli(s, 13, 'ver')).rejects.toMatchObject({ kind: 'unsupported' });
    expect(s.runCli).not.toHaveBeenCalled();
  });

  it('sends when the ver code is not known yet (0)', async () => {
    const s = session119();
    await runLocalCli(s, 0, 'ver');
    expect(s.runCli).toHaveBeenCalled();
  });

  it('reboots through CMD_REBOOT, with or without a caller prefix', async () => {
    const s = session119();
    await expect(runLocalCli(s, 14, 'reboot')).resolves.toBe('');
    await expect(runLocalCli(s, 14, '  ab|reboot')).resolves.toBe('');
    expect(s.reboot).toHaveBeenCalledTimes(2);
    expect(s.runCli).not.toHaveBeenCalled();
  });

  it('classifies what the library throws', async () => {
    const cases: Array<[unknown, string]> = [
      [new RangeError('command must be 2-172 UTF-8 bytes'), 'invalid'],
      [new Errors.ProtocolTimeoutError(29), 'timeout'],
      [new Errors.ProtocolError(1, 'CLI command unsupported by this firmware: UNSUPPORTED_CMD'), 'unsupported'],
      [new Errors.ProtocolError(6, 'CLI command rejected by radio: ILLEGAL_ARG'), 'refused'],
      [new Error('runCli needs firmware ver code 14 (v1.18) or later; …'), 'unsupported'],
      [new Error('transport disconnected'), 'transport'],
      [unknown('get buzzer'), 'unsupported'],
      [refused('set tz.offset 5.5', 'Error, must be from -12 to +14'), 'refused'],
      [refused('set adc.multiplier 2', 'Error: unsupported'), 'unsupported'],
    ];
    for (const [err, kind] of cases) {
      const s = session119({
        runCli: vi.fn(async () => {
          throw err;
        }),
      });
      await expect(runLocalCli(s, 14, 'x x')).rejects.toMatchObject({ kind });
    }
  });

  it('a refusal carries the radio reply as its message', () => {
    expect(classifyCliError(refused('set adc.multiplier 3', 'Error: unsupported')).message).toBe('Error: unsupported');
  });
});

describe('readCompanionSettings', () => {
  it('reads all four on a 1.19 radio', async () => {
    const s = session119();
    const r = await readCompanionSettings(s, V119, () => 42);
    expect(r).toEqual({
      tzOffset: { state: 'ok', value: 5.5 },
      tzWholeHoursOnly: false,
      bleName: { state: 'ok', value: 'MeshCore-Base' },
      adcMultiplier: { state: 'ok', value: 1.85 },
      buzzer: { state: 'ok', value: true },
      readAt: 42,
    });
  });

  it('1.19 without a buzzer or adjustable ADC says which', async () => {
    const s = session119({
      getCompanionBuzzer: vi.fn(async () => {
        throw unknown('get buzzer');
      }),
      getCompanionAdcMultiplier: vi.fn(async () => {
        throw refused('get adc.multiplier', 'Error: unsupported');
      }),
    });
    const r = await readCompanionSettings(s, V119);
    expect(r.buzzer).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.noBuzzer });
    expect(r.adcMultiplier).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.noAdc });
  });

  it('1.18: ble.name unknown means whole-hour tz, and ADC/buzzer are not asked', async () => {
    const s = session119({
      getCompanionTzOffset: vi.fn(async () => 5),
      getCompanionBleName: vi.fn(async () => {
        throw unknown('get ble.name');
      }),
    });
    const r = await readCompanionSettings(s, V118);
    expect(r.tzWholeHoursOnly).toBe(true);
    expect(r.bleName).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.needs119 });
    expect(r.adcMultiplier).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.needs119 });
    expect(r.buzzer).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.needs119 });
    expect(s.getCompanionAdcMultiplier).not.toHaveBeenCalled();
    expect(s.getCompanionBuzzer).not.toHaveBeenCalled();
  });

  it('before 1.18 sends nothing', async () => {
    const s = session119();
    const r = await readCompanionSettings(s, V117);
    expect(r.tzOffset).toEqual({ state: 'unsupported', reason: UNSUPPORTED_REASON.needs118 });
    expect([r.bleName.state, r.adcMultiplier.state, r.buzzer.state]).toEqual(['unsupported', 'unsupported', 'unsupported']);
    expect(s.getCompanionTzOffset).not.toHaveBeenCalled();
  });

  it('stops after a timeout instead of waiting out four', async () => {
    const s = session119({
      getCompanionTzOffset: vi.fn(async () => {
        throw new Errors.ProtocolTimeoutError(29);
      }),
    });
    const r = await readCompanionSettings(s, V119);
    expect(r.tzOffset.state).toBe('error');
    expect(r.bleName.state).toBe('error');
    expect(r.tzWholeHoursOnly).toBe(false);
    expect(s.getCompanionBleName).not.toHaveBeenCalled();
  });

  it('a failed ble.name read falls back to the version string', async () => {
    const s = session119({
      getCompanionBleName: vi.fn(async () => {
        throw new Error('garbled');
      }),
    });
    const r118 = await readCompanionSettings(s, V118);
    expect(r118.tzWholeHoursOnly).toBe(true);
    expect(r118.bleName.state).toBe('error');
    const r119 = await readCompanionSettings(s, V119);
    expect(r119.tzWholeHoursOnly).toBe(false);
    expect(r119.buzzer.state).toBe('ok');
  });
});

describe('writeCompanionSetting', () => {
  it('writes each field through its helper', async () => {
    const s = session119();
    await expect(writeCompanionSetting(s, 14, { tzOffset: 5.75 })).resolves.toEqual({ rebootRequired: false });
    await expect(writeCompanionSetting(s, 14, { bleName: 'Field Unit' })).resolves.toEqual({ rebootRequired: true });
    await writeCompanionSetting(s, 14, { bleName: '' });
    await writeCompanionSetting(s, 14, { adcMultiplier: 0 });
    await writeCompanionSetting(s, 14, { buzzer: false });
    expect(s.setCompanionTzOffset).toHaveBeenCalledWith(5.75);
    expect(vi.mocked(s.setCompanionBleName).mock.calls).toEqual([['Field Unit'], [null]]);
    expect(s.setCompanionAdcMultiplier).toHaveBeenCalledWith(0);
    expect(s.setCompanionBuzzer).toHaveBeenCalledWith(false);
  });

  it('maps the library rejections', async () => {
    const s = session119({
      setCompanionTzOffset: vi.fn(async () => {
        throw refused('set tz.offset 5.5', '> 5');
      }),
      setCompanionBuzzer: vi.fn(async () => {
        throw unknown('set buzzer on');
      }),
    });
    await expect(writeCompanionSetting(s, 14, { tzOffset: 5.5 })).rejects.toMatchObject({ kind: 'refused' });
    await expect(writeCompanionSetting(s, 14, { buzzer: true })).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(writeCompanionSetting(s, 13, { buzzer: true })).rejects.toMatchObject({ kind: 'unsupported' });
  });

  it('refuses a fractional offset on 1.18 before writing it', async () => {
    const s = session119({
      getCompanionBleName: vi.fn(async () => {
        throw unknown('get ble.name');
      }),
    });
    await expect(writeCompanionSetting(s, 14, { tzOffset: 5.5 })).rejects.toMatchObject({ kind: 'unsupported' });
    expect(s.setCompanionTzOffset).not.toHaveBeenCalled();
    // Whole hours need no probe.
    await writeCompanionSetting(s, 14, { tzOffset: 5 });
    expect(s.getCompanionBleName).toHaveBeenCalledTimes(1);
    expect(s.setCompanionTzOffset).toHaveBeenCalledWith(5);
  });
});
