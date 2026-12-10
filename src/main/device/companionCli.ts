// The connected radio's own CLI (CMD_RUN_CLI_COMMAND, companion firmware
// 1.18+) and the settings firmware 1.19 put behind it: timezone offset, BLE
// name, battery ADC multiplier and buzzer.
//
// Nothing here goes on the air: the radio runs each command locally and
// answers at once. The library tags every command (`XX|`) so a late reply is
// never taken for the next command's; coresense leaves that to it.
//
// Firmware gating: a radio that reported ver code < 14 has no CLI at all
// (refused here, before sending). 1.18 and 1.19 both report 14, so a 1.19 key
// is told apart only by the radio answering `Unknown command`, which the typed
// helpers reject as `CompanionCliError` with `unknownCommand: true`.

import { Errors, type MeshCoreSession } from '@andyshinn/meshcore-ts';
import {
  type CompanionSetting,
  type CompanionSettingPatch,
  type CompanionSettings,
  cliCallerTag,
  LOCAL_CLI_MIN_VER_CODE,
  LOCAL_CLI_UNKNOWN_COMMAND,
  localCliSupported,
  UNSUPPORTED_REASON,
} from '../../shared/companion';
import { errorMessage } from '../../shared/errors';
import { child } from '../log';

const log = child('companion-cli');

/** The session methods this module drives. */
export type CompanionCliSession = Pick<
  MeshCoreSession,
  | 'runCli'
  | 'requestCustomVars'
  | 'reboot'
  | 'getCompanionTzOffset'
  | 'setCompanionTzOffset'
  | 'getCompanionBleName'
  | 'setCompanionBleName'
  | 'getCompanionAdcMultiplier'
  | 'setCompanionAdcMultiplier'
  | 'getCompanionBuzzer'
  | 'setCompanionBuzzer'
>;

/** Why a CLI call failed, for the route's status code.
 *  - `unsupported`: the firmware has no CLI (or, for a setting, not this key).
 *  - `invalid`: refused before sending (bad length, NUL, out of range).
 *  - `timeout`: no reply in `LOCAL_CLI_TIMEOUT_MS`.
 *  - `refused`: the radio answered with an error.
 *  - `transport`: the link failed or no radio is attached. */
export type CliFailureKind = 'unsupported' | 'invalid' | 'timeout' | 'refused' | 'transport';

export class CompanionCliFailure extends Error {
  readonly kind: CliFailureKind;
  constructor(kind: CliFailureKind, message: string) {
    super(message);
    this.name = 'CompanionCliFailure';
    this.kind = kind;
  }
}

export function needsFirmwareMessage(verCode: number): string {
  return `The radio's CLI needs companion firmware 1.18 or later (ver code ${LOCAL_CLI_MIN_VER_CODE}); this radio reports ver code ${verCode}`;
}

/** Map anything the library throws onto a failure kind. */
export function classifyCliError(err: unknown): CompanionCliFailure {
  if (err instanceof CompanionCliFailure) return err;
  const message = errorMessage(err);
  if (err instanceof RangeError) return new CompanionCliFailure('invalid', message);
  if (err instanceof Errors.ProtocolTimeoutError) {
    return new CompanionCliFailure('timeout', 'The radio did not answer the CLI command in time');
  }
  if (err instanceof Errors.CompanionCliError) {
    // "Error: unsupported": a 1.19 board without the hardware (e.g. no adjustable ADC).
    const missing = err.unknownCommand || /^error:? unsupported$/i.test(err.reply.trim());
    return new CompanionCliFailure(missing ? 'unsupported' : 'refused', err.reply || message);
  }
  if (err instanceof Errors.ProtocolError) {
    // Firmware before 1.18 answers CMD_RUN_CLI_COMMAND with ERR_CODE_UNSUPPORTED_CMD.
    return new CompanionCliFailure(/unsupported/i.test(message) ? 'unsupported' : 'refused', message);
  }
  // The library's own pre-send firmware check (a ver code below 14).
  if (/needs firmware ver code/i.test(message)) return new CompanionCliFailure('unsupported', message);
  return new CompanionCliFailure('transport', message);
}

/** The command with any caller `XX|` prefix and leading spaces removed. */
function bareCommand(command: string): string {
  const c = command.replace(/^ +/, '');
  const tag = cliCallerTag(c);
  return tag ? c.slice(tag.length) : c;
}

/**
 * Run one line on the radio's CLI and resolve its reply verbatim (`''` for no
 * reply, `Unknown command` for one the CLI doesn't handle).
 *
 * `reboot` goes through CMD_REBOOT instead: the radio reboots without replying,
 * so over the CLI it would only time out.
 */
export async function runLocalCli(
  session: CompanionCliSession,
  firmwareVerCode: number,
  command: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string> {
  if (!localCliSupported(firmwareVerCode)) {
    throw new CompanionCliFailure('unsupported', needsFirmwareMessage(firmwareVerCode));
  }
  try {
    if (bareCommand(command) === 'reboot') {
      const r = await session.reboot();
      if (!r.ok) throw new CompanionCliFailure('transport', r.error ?? 'reboot failed');
      return '';
    }
    const reply = await session.runCli(command, { signal: opts.signal });
    const tag = cliCallerTag(command);
    // The library restores a caller's tag on the reply: classify what follows it.
    const body = tag && reply.startsWith(tag) ? reply.slice(tag.length) : reply;
    await followGpsSwitch(session, bareCommand(command), body);
    return reply;
  } catch (err) {
    throw classifyCliError(err);
  }
}

/** `gps on|off|once`, `gps period <n>`: lines that can turn the radio's GPS on
 *  or off (CommonGpsPrefs.cpp; `period <n>` and `once` turn it on). */
const GPS_SWITCHING = /^gps\s+(on|off|once\b|period\s+\S)/i;

/** A raw CLI line can flip the GPS, which the library's GpsConfig mirror
 *  doesn't learn from. Re-read the custom vars, as the typed GPS routes do, so
 *  every GPS switch follows at once and a click doesn't act on stale state.
 *  Best effort: the line ran, and its reply is what the caller asked for. */
async function followGpsSwitch(session: CompanionCliSession, line: string, reply: string): Promise<void> {
  if (!GPS_SWITCHING.test(line) || reply === LOCAL_CLI_UNKNOWN_COMMAND || /^error\b/i.test(reply)) return;
  try {
    await session.requestCustomVars();
  } catch (err) {
    log.warn(`custom vars re-read after "${line}" failed: ${errorMessage(err)}`);
  }
}

// ---- Typed settings ----------------------------------------------------------

const unsupported = <T>(reason: string): CompanionSetting<T> => ({ state: 'unsupported', reason });

/** A failed read as a setting state. `is119` decides what a missing key means. */
function failedRead<T>(err: unknown, onUnknown: string, onBoardRefusal?: string): CompanionSetting<T> {
  if (err instanceof Errors.CompanionCliError) {
    if (err.unknownCommand) return unsupported(onUnknown);
    // A 1.19 board without the hardware answers "Error: unsupported".
    if (onBoardRefusal && /unsupported/i.test(err.reply)) return unsupported(onBoardRefusal);
  }
  const f = classifyCliError(err);
  return { state: 'error', message: f.message };
}

/** A failure that means the radio won't answer the next read either. */
function linkDown(s: CompanionSetting<unknown>, err: unknown): boolean {
  if (s.state !== 'error') return false;
  const kind = classifyCliError(err).kind;
  return kind === 'timeout' || kind === 'transport';
}

/** `v1.19.0` → 1.19 or later. Null when the string doesn't say. */
function versionAtLeast119(firmwareVersion: string): boolean | null {
  const m = /(\d+)\.(\d+)/.exec(firmwareVersion);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 1 || (major === 1 && minor >= 19);
}

/**
 * Read the four CLI-only settings, one command at a time. Never rejects: each
 * setting carries its own state. On a radio without the CLI nothing is sent.
 *
 * Whether the radio is 1.19 is learned from `get ble.name`, which every 1.19
 * build has and 1.18 doesn't; the firmware version string is the fallback when
 * that read fails. On 1.18, ADC and buzzer are reported unsupported without
 * asking.
 */
export async function readCompanionSettings(
  session: CompanionCliSession,
  device: { firmwareVerCode: number; firmwareVersion: string },
  now: () => number = Date.now,
): Promise<CompanionSettings> {
  if (!localCliSupported(device.firmwareVerCode)) {
    return {
      tzOffset: unsupported(UNSUPPORTED_REASON.needs118),
      tzWholeHoursOnly: true,
      bleName: unsupported(UNSUPPORTED_REASON.needs119),
      adcMultiplier: unsupported(UNSUPPORTED_REASON.needs119),
      buzzer: unsupported(UNSUPPORTED_REASON.needs119),
      readAt: now(),
    };
  }

  let tzOffset: CompanionSetting<number>;
  let tzErr: unknown = null;
  try {
    tzOffset = { state: 'ok', value: await session.getCompanionTzOffset() };
  } catch (err) {
    tzErr = err;
    tzOffset = failedRead(err, UNSUPPORTED_REASON.needs118);
  }
  if (linkDown(tzOffset, tzErr)) {
    const message = tzOffset.state === 'error' ? tzOffset.message : '';
    const down = { state: 'error', message } as const;
    return {
      tzOffset,
      tzWholeHoursOnly: versionAtLeast119(device.firmwareVersion) === false,
      bleName: down,
      adcMultiplier: down,
      buzzer: down,
      readAt: now(),
    };
  }

  let bleName: CompanionSetting<string>;
  let is119: boolean | null;
  try {
    bleName = { state: 'ok', value: await session.getCompanionBleName() };
    is119 = true;
  } catch (err) {
    bleName = failedRead(err, UNSUPPORTED_REASON.needs119);
    is119 = err instanceof Errors.CompanionCliError ? !err.unknownCommand : versionAtLeast119(device.firmwareVersion);
  }

  let adcMultiplier: CompanionSetting<number>;
  let buzzer: CompanionSetting<boolean>;
  if (is119 === false) {
    adcMultiplier = unsupported(UNSUPPORTED_REASON.needs119);
    buzzer = unsupported(UNSUPPORTED_REASON.needs119);
  } else {
    try {
      adcMultiplier = { state: 'ok', value: await session.getCompanionAdcMultiplier() };
    } catch (err) {
      adcMultiplier = failedRead(err, UNSUPPORTED_REASON.needs119, UNSUPPORTED_REASON.noAdc);
    }
    try {
      buzzer = { state: 'ok', value: await session.getCompanionBuzzer() };
    } catch (err) {
      // On 1.19 `get buzzer` exists only on boards built with PIN_BUZZER.
      buzzer = failedRead(err, is119 ? UNSUPPORTED_REASON.noBuzzer : UNSUPPORTED_REASON.needs119);
    }
  }

  return { tzOffset, tzWholeHoursOnly: is119 === false, bleName, adcMultiplier, buzzer, readAt: now() };
}

async function requireFractionalTz(session: CompanionCliSession): Promise<void> {
  try {
    await session.getCompanionBleName();
  } catch (err) {
    if (err instanceof Errors.CompanionCliError && err.unknownCommand) {
      throw new CompanionCliFailure('unsupported', 'Fractional offsets need companion firmware 1.19 or later');
    }
    throw err;
  }
}

/** Write one setting. Resolves `rebootRequired` for the BLE name, which the
 *  firmware applies only on reboot. Rejects `CompanionCliFailure`. */
export async function writeCompanionSetting(
  session: CompanionCliSession,
  firmwareVerCode: number,
  patch: CompanionSettingPatch,
): Promise<{ rebootRequired: boolean }> {
  if (!localCliSupported(firmwareVerCode)) {
    throw new CompanionCliFailure('unsupported', needsFirmwareMessage(firmwareVerCode));
  }
  try {
    if ('tzOffset' in patch) {
      // 1.18 stores a fractional offset truncated to whole hours and only then
      // fails the library's read-back, so the radio would be left changed.
      // `get ble.name` tells 1.19 from 1.18 (both report ver code 14) first.
      if (!Number.isInteger(patch.tzOffset)) await requireFractionalTz(session);
      await session.setCompanionTzOffset(patch.tzOffset);
      return { rebootRequired: false };
    }
    if ('bleName' in patch) {
      const r = await session.setCompanionBleName(patch.bleName === '' ? null : patch.bleName);
      return { rebootRequired: r.rebootRequired };
    }
    if ('adcMultiplier' in patch) {
      await session.setCompanionAdcMultiplier(patch.adcMultiplier);
      return { rebootRequired: false };
    }
    await session.setCompanionBuzzer(patch.buzzer);
    return { rebootRequired: false };
  } catch (err) {
    throw classifyCliError(err);
  }
}
