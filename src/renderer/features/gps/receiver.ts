import { fmtDuration } from '../../../shared/telemetry/format';
import {
  GPS_CLI_MIN_VER_CODE,
  type GpsReceiverFix,
  type GpsReceiverFixStats,
  type GpsReceiverSnapshot,
  type GpsReceiverStatus,
} from '../../../shared/types';
import { ApiError } from '../../lib/api';

/** What the GPS receiver block shows. */
export type GpsReceiverView =
  | { kind: 'loading' }
  | { kind: 'ready'; snapshot: GpsReceiverSnapshot }
  /** Firmware before 1.19: the radio's CLI has no `gps` commands. */
  | { kind: 'unsupported'; message: string }
  /** A 1.19 build with no GPS location provider. */
  | { kind: 'noProvider'; message: string }
  | { kind: 'error'; message: string };

export const GPS_CLI_UNSUPPORTED_TEXT = 'GPS receiver details need companion firmware 1.19 or later.';

/** Known before asking: firmware below ver code 14 has no CLI at all. 0 means
 *  DEVICE_INFO hasn't arrived, so ask. */
export function preGateGpsReceiver(firmwareVerCode: number): GpsReceiverView | null {
  return firmwareVerCode !== 0 && firmwareVerCode < GPS_CLI_MIN_VER_CODE
    ? { kind: 'unsupported', message: GPS_CLI_UNSUPPORTED_TEXT }
    : null;
}

/** A failed read, as the block shows it. */
export function viewForError(err: unknown): GpsReceiverView {
  if (err instanceof ApiError) {
    if (err.code === 'gps_cli_unsupported') return { kind: 'unsupported', message: GPS_CLI_UNSUPPORTED_TEXT };
    if (err.code === 'gps_no_provider') return { kind: 'noProvider', message: err.message };
  }
  return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
}

/** Seconds as the firmware's single-unit durations allow: "45 s", "12 m". */
export const fmtSecs = (sec: number): string => fmtDuration(sec * 1000);

/** "On · active · every 5 m", "Off · continuous". */
export function describeStatus(s: GpsReceiverStatus): string {
  const mode = s.periodSec === 0 ? 'continuous' : `every ${fmtSecs(s.periodSec)}`;
  return [s.enabled ? 'On' : 'Off', s.enabled ? s.activity : undefined, mode].filter(Boolean).join(' · ');
}

/** "30.267153, -97.743057" or "No fix yet". */
export function describeFixPosition(fix: GpsReceiverFix): string {
  if (fix.latitude === undefined || fix.longitude === undefined) return 'No fix yet';
  return `${fix.latitude.toFixed(6)}, ${fix.longitude.toFixed(6)}`;
}

/** "Current · 7 sats", "12 m old · 5 sats · acquiring 30 s", "Acquiring 45 s". */
export function describeFixDetail(fix: GpsReceiverFix): string {
  const parts: string[] = [];
  if (fix.latitude !== undefined) {
    parts.push(fix.current ? 'Current' : fix.ageSec !== undefined ? `${fmtSecs(fix.ageSec)} old` : 'Last fix');
  }
  if (fix.satellites !== undefined) parts.push(`${fix.satellites} sats`);
  if (fix.acquiringSec !== undefined) parts.push(`acquiring ${fmtSecs(fix.acquiringSec)}`);
  if (parts.length === 0) return '—';
  const text = parts.join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "last 45 s, max 2 m · 3 ok · 0 missed" or "no fix yet · 0 ok · 2 missed". */
export function describeFixStats(s: GpsReceiverFixStats): string {
  const ttff =
    s.lastTtffSec === undefined || s.maxTtffSec === undefined
      ? 'no fix yet'
      : `last ${fmtSecs(s.lastTtffSec)}, max ${fmtSecs(s.maxTtffSec)}`;
  return `${ttff} · ${s.consecutiveFixes} ok · ${s.consecutiveMisses} missed`;
}
