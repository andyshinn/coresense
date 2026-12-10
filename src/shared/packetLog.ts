import { clampFiniteInt } from './math';
import { DEFAULT_PACKET_LOG_SETTINGS, PACKET_LOG_BOUNDS, type UiState } from './types';

/**
 * Normalise a persisted packetLog config. The retention sizes are clamped into
 * PACKET_LOG_BOUNDS before they size a disk write or a `recent()` read, and
 * `hideSensitive` is coerced to a boolean. Settings persist to a
 * hand-editable ui-state.json — the renderer's slider clamps on the way in,
 * but a corrupted or manually-edited file (e.g. a huge storedHistorySize)
 * would otherwise drive unbounded disk growth or a full-table read into main
 * memory. Non-numeric/garbage values fall back to the shipped defaults rather
 * than clamping garbage into a bound.
 *
 * Lives in shared/ so main can normalise UiState where it ENTERS — loadUiState
 * (disk) and PUT /api/ui-state (clients) — without the settings store pulling in
 * the SQLite packet store. Normalising only at the use sites left main holding,
 * serving and re-broadcasting the raw value, which the renderer then read.
 */
export function normalizePacketLog(packetLog: Partial<UiState['packetLog']> | null | undefined): UiState['packetLog'] {
  // mergeDefaults keeps a stored `"packetLog": null` as null. Tolerate it here
  // rather than throwing: this runs in the snapshot route on every launch.
  return {
    liveBufferSize: clampFiniteInt(
      packetLog?.liveBufferSize,
      PACKET_LOG_BOUNDS.liveBufferSize.min,
      PACKET_LOG_BOUNDS.liveBufferSize.max,
      DEFAULT_PACKET_LOG_SETTINGS.liveBufferSize,
    ),
    storedHistorySize: clampFiniteInt(
      packetLog?.storedHistorySize,
      PACKET_LOG_BOUNDS.storedHistorySize.min,
      PACKET_LOG_BOUNDS.storedHistorySize.max,
      DEFAULT_PACKET_LOG_SETTINGS.storedHistorySize,
    ),
    // Only a real `true` turns it on: a garbage value can't flip a privacy
    // setting the user never chose.
    hideSensitive: packetLog?.hideSensitive === true,
  };
}
