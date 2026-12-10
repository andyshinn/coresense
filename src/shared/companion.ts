// The connected radio's own CLI (CMD_RUN_CLI_COMMAND, firmware 1.18+) and the
// companion settings only that CLI reaches (firmware 1.19). Shared by the
// server's routes, the My Node console and the Companion settings card, so the
// same limits and messages apply on both sides.
//
// meshcore-ts is main-process only, so its constants are mirrored here; a unit
// test pins each one to the library's value.

import type { Checked } from './radio';

/** First FIRMWARE_VER_CODE with CMD_RUN_CLI_COMMAND: companion v1.18.0
 *  (companion_radio/MyMesh.cpp:68 "v14+"). 1.19 still reports 14, so a 1.19-only
 *  key can only be told apart by the radio answering `Unknown command`. */
export const LOCAL_CLI_MIN_VER_CODE = 14;

/** Longest command the session sends, leading spaces dropped: one frame holds
 *  175 bytes and the session's `XX|` reply tag takes 3
 *  (`Features.LOCAL_CLI_MAX_COMMAND_BYTES`). */
export const LOCAL_CLI_MAX_COMMAND_BYTES = 172;

/** Shortest command the firmware runs (`len >= 3`: the code byte and 2 bytes). */
export const LOCAL_CLI_MIN_COMMAND_BYTES = 2;

/** How long the session waits for the radio's CLI reply
 *  (`Models.LOCAL_CLI_TIMEOUT_MS`). The radio answers at once; nothing goes on air. */
export const LOCAL_CLI_TIMEOUT_MS = 5_000;

/** The radio's reply to a command its CLI doesn't handle
 *  (`Features.LOCAL_CLI_UNKNOWN_COMMAND`). */
export const LOCAL_CLI_UNKNOWN_COMMAND = 'Unknown command';

/** Longest BLE name the firmware keeps (`char ble_name[32]`;
 *  `Features.MAX_COMPANION_BLE_NAME_BYTES`). An RP2040 board advertises at most
 *  29 bytes of it. */
export const MAX_COMPANION_BLE_NAME_BYTES = 31;

/** `set tz.offset` range, hours east of UTC (companion_radio/MyMesh.cpp `set tz.offset`). */
export const TZ_OFFSET_RANGE = { min: -12, max: 14 } as const;

/** `set adc.multiplier` range; 0 returns to the board default. */
export const ADC_MULTIPLIER_RANGE = { min: 0, max: 10 } as const;

/** Whether the radio can run CLI commands, from the firmware ver code it
 *  reported. 0 means not reported yet on this connection: the library then
 *  sends anyway and older firmware refuses, so that counts as supported. */
export function localCliSupported(firmwareVerCode: number): boolean {
  return firmwareVerCode === 0 || firmwareVerCode >= LOCAL_CLI_MIN_VER_CODE;
}

export function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** A line's own `XX|` reply tag, or null. The library's `tagCommand` rule, in
 *  UTF-8 bytes: after leading spaces, the 3rd byte is `|` and the line is
 *  more than 4 bytes (so `é|` is a tag too). A continuation byte is never `|`,
 *  so the first 3 bytes are always whole characters. */
export function cliCallerTag(line: string): string | null {
  const bytes = new TextEncoder().encode(line.replace(/^ +/, ''));
  return bytes.length > 4 && bytes[2] === 0x7c ? new TextDecoder().decode(bytes.subarray(0, 3)) : null;
}

/** Refuse a console line the library would throw on before sending. */
export function validateCliCommand(raw: string): Checked<string> {
  const command = raw.replace(/^ +/, '');
  if (command.includes('\u0000')) return { ok: false, error: 'Command must not contain NUL' };
  const bytes = utf8Bytes(command);
  if (bytes < LOCAL_CLI_MIN_COMMAND_BYTES) return { ok: false, error: 'Command is too short' };
  // A caller's own `XX|` prefix is overwritten by the session's tag, so it may use the 3 tag bytes.
  const max = cliCallerTag(command) ? LOCAL_CLI_MAX_COMMAND_BYTES + 3 : LOCAL_CLI_MAX_COMMAND_BYTES;
  if (bytes > max) return { ok: false, error: `Command must be at most ${max} bytes (it is ${bytes})` };
  return { ok: true, value: command };
}

// `AdvertDataParser::isValidName`: [ ] \ : , ? *
const BLE_NAME_REFUSED = /[[\]\\:,?*]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Validate a BLE name before sending. Empty means "back to the default". */
export function validateBleName(raw: string): Checked<string> {
  const name = raw.trim();
  if (name === '') return { ok: true, value: '' };
  if (CONTROL_CHARS.test(name)) return { ok: false, error: 'Name must not contain control characters' };
  const bad = BLE_NAME_REFUSED.exec(name);
  if (bad) return { ok: false, error: `Name must not contain ${bad[0]} (the radio refuses [ ] \\ : , ? *)` };
  const bytes = utf8Bytes(name);
  if (bytes > MAX_COMPANION_BLE_NAME_BYTES) {
    return { ok: false, error: `Name must be at most ${MAX_COMPANION_BLE_NAME_BYTES} bytes (it is ${bytes})` };
  }
  return { ok: true, value: name };
}

/** Validate a timezone offset. `wholeHoursOnly` on firmware 1.18, which
 *  truncates a fraction and still answers OK. */
export function validateTzOffset(hours: number, wholeHoursOnly: boolean): Checked<number> {
  if (!Number.isFinite(hours)) return { ok: false, error: 'Offset must be a number of hours' };
  if (hours < TZ_OFFSET_RANGE.min || hours > TZ_OFFSET_RANGE.max) {
    return { ok: false, error: `Offset must be from ${TZ_OFFSET_RANGE.min} to +${TZ_OFFSET_RANGE.max} hours` };
  }
  if (wholeHoursOnly && !Number.isInteger(hours)) {
    return { ok: false, error: 'This firmware keeps whole hours only; fractional offsets need firmware 1.19' };
  }
  return { ok: true, value: hours };
}

export function validateAdcMultiplier(value: number): Checked<number> {
  if (!Number.isFinite(value) || value < ADC_MULTIPLIER_RANGE.min || value > ADC_MULTIPLIER_RANGE.max) {
    return { ok: false, error: `Multiplier must be from ${ADC_MULTIPLIER_RANGE.min} to ${ADC_MULTIPLIER_RANGE.max}` };
  }
  return { ok: true, value };
}

// ---- Settings snapshot -------------------------------------------------------

/** One CLI-only setting as the radio answered it.
 *  - `ok`: read; `value` is the radio's.
 *  - `unsupported`: this firmware or board doesn't have it (`reason` says which).
 *  - `error`: the read failed (timeout, link, unparseable reply). */
export type CompanionSetting<T> =
  | { state: 'ok'; value: T }
  | { state: 'unsupported'; reason: string }
  | { state: 'error'; message: string };

export interface CompanionSettings {
  /** Hours east of UTC, at the precision the radio prints. 1.18+. */
  tzOffset: CompanionSetting<number>;
  /** True when the radio keeps only whole hours (firmware 1.18). */
  tzWholeHoursOnly: boolean;
  /** The configured BLE name, or `MeshCore-<node name>` when none is set. 1.19+. */
  bleName: CompanionSetting<string>;
  /** Battery ADC multiplier in use. 1.19+, boards with an adjustable ADC. */
  adcMultiplier: CompanionSetting<number>;
  /** Buzzer on. 1.19+, boards built with a buzzer. */
  buzzer: CompanionSetting<boolean>;
  /** Epoch ms of the read. */
  readAt: number;
}

/** PUT /api/device/companion-settings: exactly one field. `bleName` null or ''
 *  resets to `MeshCore-<node name>`; `adcMultiplier` 0 to the board default. */
export type CompanionSettingPatch =
  | { tzOffset: number }
  | { bleName: string | null }
  | { adcMultiplier: number }
  | { buzzer: boolean };

export interface CompanionSettingsWriteResponse {
  ok: true;
  /** The radio's settings re-read after the write. */
  settings: CompanionSettings;
  /** The change applies only after the radio reboots (BLE name). */
  rebootRequired?: true;
}

/** POST /api/device/cli */
export interface LocalCliRequest {
  command: string;
}

/** The radio's reply, verbatim: `''` when it wrote none, `Unknown command`
 *  when its CLI doesn't handle the command. */
export interface LocalCliResponse {
  reply: string;
}

/** Reasons a setting is unavailable, worded for the UI. */
export const UNSUPPORTED_REASON = {
  needs118: 'Needs companion firmware 1.18 or later',
  needs119: 'Needs companion firmware 1.19 or later',
  noBuzzer: 'This radio has no buzzer',
  noAdc: "This board's battery reading can't be calibrated",
} as const;
