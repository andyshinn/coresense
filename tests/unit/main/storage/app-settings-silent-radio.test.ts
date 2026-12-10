import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { setAppInfo } from '../../../../src/main/runtime/appInfo';
import { setUserDataDir } from '../../../../src/main/runtime/userData';
import { flushSettings, settingsStore } from '../../../../src/main/storage/settings';
import { clampSilentRadioResetMin } from '../../../../src/shared/silentRadio';

let dir: string;

const write = (value: unknown) => writeFileSync(join(dir, 'app-settings.json'), JSON.stringify(value), 'utf8');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coresense-app-silent-radio-'));
  setUserDataDir(dir);
  setAppInfo({ isPackaged: true, appPath: process.cwd() });
});

afterEach(async () => {
  await flushSettings();
  setAppInfo(null);
  setUserDataDir(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('AppSettings.connection.silentRadioResetMin on load', () => {
  test('defaults to 3 minutes when the file predates the field', () => {
    write({ messageStyle: 'compact' });
    expect(settingsStore.loadAppSettings().connection).toEqual({ silentRadioResetMin: 3 });
  });

  test('keeps a saved value in range', () => {
    write({ connection: { silentRadioResetMin: 15 } });
    expect(settingsStore.loadAppSettings().connection.silentRadioResetMin).toBe(15);
  });

  test.each([
    [999, 60],
    [1, 2],
    [0, 2],
    [-5, 2],
    [7.4, 7],
    ['10', 3],
    [null, 3],
  ])('normalises a hand-edited %p to %p', (stored, expected) => {
    write({ connection: { silentRadioResetMin: stored } });
    expect(settingsStore.loadAppSettings().connection.silentRadioResetMin).toBe(expected);
  });

  test('survives a stored `"connection": null`', () => {
    write({ connection: null });
    expect(settingsStore.loadAppSettings().connection).toEqual({ silentRadioResetMin: 3 });
  });
});

describe('clampSilentRadioResetMin', () => {
  test('falls back for garbage rather than clamping it', () => {
    expect(clampSilentRadioResetMin(Number.NaN)).toBe(3);
    expect(clampSilentRadioResetMin(undefined)).toBe(3);
    expect(clampSilentRadioResetMin(Number.POSITIVE_INFINITY)).toBe(3);
    expect(clampSilentRadioResetMin(undefined, 9)).toBe(9);
    expect(clampSilentRadioResetMin(2)).toBe(2);
    expect(clampSilentRadioResetMin(60)).toBe(60);
  });
});
