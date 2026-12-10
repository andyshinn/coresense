// The radio's GPS receiver as its own CLI reports it (companion firmware
// 1.19+, CommonGpsPrefs::handleCommand). Mirrors meshcore-ts's
// Features.CompanionGps* types, which the renderer can't import. Durations are
// seconds, rounded DOWN to the single unit the firmware printed ("45s", "12m",
// "3h"), so 59 min 59 s arrives as 3540.

/** The CLI's GPS commands need CMD_RUN_CLI_COMMAND, which arrived with ver
 *  code 14 (v1.18). 1.19 reports the same ver code, so a 1.18 radio is told
 *  apart only by its "Unknown command" reply. */
export const GPS_CLI_MIN_VER_CODE = 14;

/** `gps`: requested state, receiver activity, last fix and mode. */
export interface GpsReceiverStatus {
  /** The requested state (the same pref as the `gps` custom var). */
  enabled: boolean;
  /** While enabled: "active", "inactive", "waiting" (periodic mode, between
   *  acquisitions) or "off(hw)" (the board's hardware switch is off). */
  activity?: string;
  /** Satellites of the last valid fix, while enabled and one exists. */
  satellites?: number;
  /** Age of the last valid fix. */
  lastFixAgeSec?: number;
  /** Acquisition period; 0 = continuous. */
  periodSec: number;
}

/** `gps fix`: the current or last fix. The firmware prints no altitude. */
export interface GpsReceiverFix {
  /** True while the receiver holds a current fix; false for the last fix
   *  (`ageSec` set) or none yet. */
  current: boolean;
  /** Degrees, 6 decimals as printed. Absent with no fix yet. */
  latitude?: number;
  longitude?: number;
  satellites?: number;
  /** Age of the last fix (absent for a current fix). */
  ageSec?: number;
  /** How long the running receiver has been acquiring. */
  acquiringSec?: number;
}

/** `gps fix_stats`: time-to-first-fix statistics. */
export interface GpsReceiverFixStats {
  /** Last and longest time to first fix; absent until a start got a fix. */
  lastTtffSec?: number;
  maxTtffSec?: number;
  /** Consecutive starts that got a fix / that did not. */
  consecutiveFixes: number;
  consecutiveMisses: number;
}

/** GET /api/device/gps/receiver: one read of the receiver. */
export interface GpsReceiverSnapshot {
  status: GpsReceiverStatus;
  fix: GpsReceiverFix;
  /** `gps firstfix`: how long a start waits for its first fix; 0 = no limit. */
  firstFixTimeoutSec: number;
  fixStats: GpsReceiverFixStats;
  /** When main read it, epoch ms. */
  readAt: number;
}

/** Longest first-fix timeout the firmware accepts (a day). */
export const GPS_FIRST_FIX_TIMEOUT_MAX_SEC = 86_400;
/** Longest acquisition period this app sends. The firmware takes any uint32;
 *  a day keeps the field sane and matches the first-fix limit. */
export const GPS_PERIOD_MAX_SEC = 86_400;

/** Why the GPS controls are disabled when `deviceCapabilities.gps === false`.
 *  Shown as the tooltip / description on every GPS control. */
export const GPS_UNAVAILABLE_REASON =
  'No GPS module detected on this radio. Modules are detected when the radio boots, so restart it after attaching one.';
