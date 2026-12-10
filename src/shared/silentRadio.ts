import type { AppSettings } from './types';

// How long a connected radio may leave a write unanswered before the BLE
// transport resets the link (src/main/transport/ble.ts). User-set in
// Settings › App › Behavior, in whole minutes.

export const SILENT_RADIO_RESET_DEFAULT_MIN = 3;
/** The session's liveness poll writes once a minute, so the window must span
 *  at least one more poll and its reply: at 1 minute a single lost reply could
 *  fire it just as the next poll's reply is arriving. */
export const SILENT_RADIO_RESET_BOUNDS_MIN = { min: 2, max: 60 } as const;

/** Clamp into SILENT_RADIO_RESET_BOUNDS_MIN; garbage (missing, NaN, a string
 *  from a hand-edited app-settings.json) falls back to `fallback`. */
export function clampSilentRadioResetMin(value: unknown, fallback: number = SILENT_RADIO_RESET_DEFAULT_MIN): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(SILENT_RADIO_RESET_BOUNDS_MIN.max, Math.max(SILENT_RADIO_RESET_BOUNDS_MIN.min, n));
}

/** AppSettings with `connection` normalised, for values entering main from
 *  disk (loadAppSettings): a hand-edited `"connection": null` or an
 *  out-of-range value never reaches the holder. */
export function normalizeConnectionSettings(settings: AppSettings): AppSettings {
  return {
    ...settings,
    connection: { ...settings.connection, silentRadioResetMin: silentRadioResetMinOf(settings) },
  };
}

/** The threshold in force for a settings object, in minutes. The `?.` covers
 *  settings that predate the field. */
export function silentRadioResetMinOf(settings: AppSettings): number {
  return clampSilentRadioResetMin(settings.connection?.silentRadioResetMin);
}
