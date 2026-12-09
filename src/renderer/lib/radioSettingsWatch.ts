import type { WsClientMessage } from '../../shared/types';

// This window's share of main's radio-settings poll (main/device/
// radioSettingsWatch.ts). Every GPS control on screen takes a claim; main is
// told `watching: true` while there is at least one and `false` when the last
// goes. Main ties the subscription to the socket, so a new socket (reconnect)
// starts from nothing: attach() re-sends `true` when claims are standing.

type Send = (msg: WsClientMessage) => void;

let claims = 0;
let send: Send | null = null;
/** What main was last told on the current socket. */
let told = false;

function flush(): void {
  const want = claims > 0;
  if (!send || want === told) return;
  send({ type: 'watchRadioSettings', payload: { watching: want } });
  told = want;
}

/** A socket opened: main knows nothing of this window's claims yet. */
export function attachRadioSettingsWatchSender(next: Send): void {
  send = next;
  told = false;
  flush();
}

/** The socket closed: main has already dropped this window's claim. */
export function detachRadioSettingsWatchSender(): void {
  send = null;
  told = false;
}

/** Claim the poll while a GPS control is shown. Returns an idempotent
 *  release. */
export function claimRadioSettingsWatch(): () => void {
  claims += 1;
  flush();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    claims -= 1;
    flush();
  };
}

/** Test seam. */
export function resetRadioSettingsWatchForTests(): void {
  claims = 0;
  send = null;
  told = false;
}
