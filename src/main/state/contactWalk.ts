/** Tracking for a CMD_GET_CONTACTS *walk* — the radio streaming its entire
 *  contact store at us, one RESP_CONTACT frame at a time.
 *
 *  Through meshcore-ts 0.11 two walks could overlap: the library kept ONE
 *  global iterator, so walk #1's END_OF_CONTACTS reconciled against walk #2's
 *  partial list and deleted every contact #2 hadn't reached yet, and
 *  getContacts() could resolve mid-stream on a fixed 10 s timeout. Since 0.12.0
 *  the library runs walks one at a time and getContacts() resolves when its
 *  walk ends. This guard still keeps a refresh from queueing a whole second
 *  walk behind one already streaming (the handshake's, typically), and tells
 *  the refresh button "already syncing". RESP_END_OF_CONTACTS reaches us as the
 *  lib's `contactsSynced` event; an incomplete walk emits nothing, which is why
 *  the stale timer exists.
 *
 *  This lives in its own dependency-free module because both ends need it: the
 *  refresh entry point (state/contactRefresh.ts) reads it to refuse a second
 *  walk, and the session wiring (protocol/adapterEvents.ts) writes it from the
 *  frames themselves. Putting it in either would close an import cycle.
 */

/** Longest we hold the guard without hearing END_OF_CONTACTS. A 500-contact
 *  radio walks in ~25s, so this is far past any plausible real walk; it exists
 *  only so a radio that stops streaming mid-list can't wedge the refresh button
 *  into "already syncing" for the rest of the session. */
export const CONTACT_WALK_STALE_MS = 120_000;

let inFlight = false;
let staleTimer: ReturnType<typeof setTimeout> | null = null;
/** Callers parked in contactWalkEnded(), released by the next endContactWalk. */
let waiters: Array<() => void> = [];

function armStaleTimer(): void {
  if (staleTimer) clearTimeout(staleTimer);
  staleTimer = setTimeout(endContactWalk, CONTACT_WALK_STALE_MS);
  staleTimer.unref?.();
}

/** We have just asked the radio for its contact list. */
export function beginContactWalk(): void {
  inFlight = true;
  armStaleTimer();
}

/** A RESP_CONTACT frame arrived — the radio is mid-walk right now. Also covers
 *  a walk we did NOT start (the handshake's, or the library's re-sync after an
 *  advert), which syncProgress.phase does not report. */
export function noteContactWalkStreaming(): void {
  inFlight = true;
  armStaleTimer();
}

/** The walk is over: RESP_END_OF_CONTACTS, a failed request, or a dropped link. */
export function endContactWalk(): void {
  inFlight = false;
  if (staleTimer) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  const release = waiters;
  waiters = [];
  for (const w of release) w();
}

export function isContactWalkInFlight(): boolean {
  return inFlight;
}

/** Resolves when the walk in flight ends — END_OF_CONTACTS, a dropped link or
 *  the stale timeout, whichever comes first (so never later than
 *  CONTACT_WALK_STALE_MS after the last frame). Resolves at once when no walk
 *  is in flight. Never rejects. */
export function contactWalkEnded(): Promise<void> {
  if (!inFlight) return Promise.resolve();
  return new Promise((resolve) => waiters.push(resolve));
}
