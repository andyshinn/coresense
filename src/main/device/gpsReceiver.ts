// The radio's GPS receiver over its own CLI (companion firmware 1.19,
// CommonGpsPrefs::handleCommand), through meshcore-ts's typed helpers. Nothing
// here goes on air: CMD_RUN_CLI_COMMAND is answered by the companion itself.
//
// Gating, cheapest first:
// - no radio → 503;
// - the radio reports no GPS module (`deviceCapabilities.gps === false`) → 409
//   `gps_unavailable`, nothing sent;
// - ver code below 14 (no CMD_RUN_CLI_COMMAND) → 501 `gps_cli_unsupported`,
//   nothing sent;
// - 1.18 shares ver code 14 with 1.19 but has no `gps` commands: its
//   "Unknown command" (CompanionCliError.unknownCommand) → the same 501;
// - a build with no location provider ("Error, gps provider not found") →
//   501 `gps_no_provider`;
// - any other error reply → 422 `gps_cli_refused` carrying the firmware's text.

import { Errors } from '@andyshinn/meshcore-ts';
import type { ApiErrorBody } from '../../shared/api/contract';
import { errorMessage } from '../../shared/errors';
import {
  GPS_CLI_MIN_VER_CODE,
  GPS_UNAVAILABLE_REASON,
  type GpsReceiverFix,
  type GpsReceiverFixStats,
  type GpsReceiverSnapshot,
  type GpsReceiverStatus,
} from '../../shared/types';
import { child } from '../log';
import type { SessionAdapter } from '../protocol';
import { stateHolder } from '../state/holder';
import { transportManager } from '../transport/manager';

const log = child('gps');

export type GpsCliStatus = 400 | 409 | 422 | 501 | 503;

/** A failed GPS CLI call, shaped for the route to answer as-is. */
export class GpsCliFailure extends Error {
  constructor(
    readonly status: GpsCliStatus,
    readonly body: ApiErrorBody,
  ) {
    super(body.error);
    this.name = 'GpsCliFailure';
  }
}

export const GPS_CLI_UNSUPPORTED_MESSAGE =
  "This radio's firmware has no GPS commands on its CLI. They need companion firmware 1.19 or later.";
export const GPS_NO_PROVIDER_MESSAGE = 'This firmware build has no GPS support.';

/** The failure to answer before sending anything, or null to go ahead. */
export function gpsCliGate(): GpsCliFailure | null {
  if (!transportManager.isConnected()) return new GpsCliFailure(503, { error: 'no radio attached' });
  const holder = stateHolder();
  if (holder.getDeviceCapabilities().gps === false) {
    return new GpsCliFailure(409, { error: GPS_UNAVAILABLE_REASON, code: 'gps_unavailable' });
  }
  // 0 = DEVICE_INFO not in yet; the library lets runCli through then too.
  const ver = holder.getDeviceInfo().firmwareVerCode;
  if (ver !== 0 && ver < GPS_CLI_MIN_VER_CODE) {
    return new GpsCliFailure(501, { error: GPS_CLI_UNSUPPORTED_MESSAGE, code: 'gps_cli_unsupported' });
  }
  return null;
}

/** "Error, gps provider not found" / "Error, gps toggle not found": the build
 *  has no LocationProvider (CommonGpsPrefs.cpp). */
const NO_PROVIDER_REPLY = /^Error, gps (provider|toggle) not found$/;

/** Map a rejection from a GPS helper to the route's answer. */
export function classifyGpsCliError(err: unknown): GpsCliFailure {
  if (err instanceof GpsCliFailure) return err;
  if (err instanceof Errors.CompanionCliError) {
    if (err.unknownCommand) {
      return new GpsCliFailure(501, { error: GPS_CLI_UNSUPPORTED_MESSAGE, code: 'gps_cli_unsupported' });
    }
    if (NO_PROVIDER_REPLY.test(err.reply)) {
      return new GpsCliFailure(501, { error: GPS_NO_PROVIDER_MESSAGE, code: 'gps_no_provider' });
    }
    // An "Error, …" reply is the firmware's own words; an unparseable reply
    // keeps the helper's message, which quotes it.
    const error = err.reply.startsWith('Error') ? err.reply.replace(/^Error[,:]\s*/, '') : err.message;
    return new GpsCliFailure(422, { error, code: 'gps_cli_refused' });
  }
  // The helpers' own range checks; the body schemas should catch these first.
  if (err instanceof RangeError) return new GpsCliFailure(400, { error: err.message, code: 'invalid_body' });
  return new GpsCliFailure(503, { error: errorMessage(err) });
}

type GpsSession = Pick<
  SessionAdapter,
  | 'getCompanionGpsStatus'
  | 'getCompanionGpsFix'
  | 'getCompanionGpsFirstFixTimeout'
  | 'getCompanionGpsFixStats'
  | 'getCompanionGpsDiag'
  | 'setCompanionGpsPeriod'
  | 'setCompanionGpsFirstFixTimeout'
  | 'companionGpsOnce'
  | 'companionGpsSync'
  | 'requestCustomVars'
>;

/** Gate, run, and classify any rejection. */
async function gated<T>(run: () => Promise<T>): Promise<T> {
  const blocked = gpsCliGate();
  if (blocked) throw blocked;
  try {
    return await run();
  } catch (err) {
    throw classifyGpsCliError(err);
  }
}

/** One read of the receiver: `gps`, `gps fix`, `gps firstfix`, `gps
 *  fix_stats`, one after another (four CLI round trips, none on air). The
 *  period comes with `gps`, so `gps period` isn't asked separately. `gps`
 *  goes first: on 1.18 its "Unknown command" ends the read after one frame. */
export function readGpsReceiver(session: GpsSession, now: () => number = Date.now): Promise<GpsReceiverSnapshot> {
  return gated(async () => {
    const status: GpsReceiverStatus = { ...(await session.getCompanionGpsStatus()) };
    const fix: GpsReceiverFix = { ...(await session.getCompanionGpsFix()) };
    const firstFixTimeoutSec = await session.getCompanionGpsFirstFixTimeout();
    const fixStats: GpsReceiverFixStats = { ...(await session.getCompanionGpsFixStats()) };
    return { status, fix, firstFixTimeoutSec, fixStats, readAt: now() };
  });
}

/** `gps diag`: the driver's diagnostics line, unparsed. */
export function readGpsDiag(session: GpsSession): Promise<string> {
  return gated(() => session.getCompanionGpsDiag());
}

/** `gps period <s>`; 0 = continuous. The firmware also turns GPS on
 *  (CommonGpsPrefs.cpp `gps period <n>` → setGpsEnabled(true)), which the
 *  library's GpsConfig mirror doesn't learn from a CLI write. Re-read the
 *  custom vars so `gpsConfig` and every GPS switch follow at once rather than
 *  at the next settings poll. That re-read is best effort: the period is set. */
export async function setGpsPeriod(session: GpsSession, seconds: number): Promise<void> {
  await gated(() => session.setCompanionGpsPeriod(seconds));
  try {
    await session.requestCustomVars();
  } catch (err) {
    log.warn(`custom vars re-read after gps period failed: ${errorMessage(err)}`);
  }
}

/** `gps firstfix <s>`, 0..86400; 0 = no limit. */
export function setGpsFirstFixTimeout(session: GpsSession, seconds: number): Promise<void> {
  return gated(() => session.setCompanionGpsFirstFixTimeout(seconds));
}

/** `gps once [-s]`: start an acquisition now. Resolves the firmware's state
 *  text ("turning on and acquiring", "waking gps", "gps already on"). */
export function gpsOnce(session: GpsSession, syncClock: boolean): Promise<string> {
  return gated(() => session.companionGpsOnce({ syncClock }));
}

/** `gps sync`: set the radio's clock from the next GPS time. */
export function gpsSync(session: GpsSession): Promise<void> {
  return gated(() => session.companionGpsSync());
}
