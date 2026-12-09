// Follows settings changed on the radio itself (its GPS button), which the
// firmware never pushes. meshcore-ts polls CMD_GET_CUSTOM_VARS for them, but
// only while someone holds a `watchRadioSettings()` subscription, and the user
// wants that poll kept to a minimum: it runs only while some window shows a
// GPS control.
//
// Each WS client says whether it shows one (WsClientMessage
// `watchRadioSettings`). Main holds ONE library subscription while at least
// one client does and the radio may have GPS, and lets it go when the last
// client stops, its socket closes (window closed, renderer reloaded) or the
// radio reports no GPS module. The library itself pauses the timer while the
// link is down and resumes it on reconnect, so a connect/disconnect needs
// nothing here beyond the capability change it brings.

import { bus } from '../events/bus';
import { child } from '../log';
import { protocolSession, type SessionAdapter } from '../protocol';
import { stateHolder } from '../state/holder';

const log = child('settings-watch');

/** Poll period while a GPS control is shown: the library's default (and its
 *  liveness poll's), so a device-side toggle shows within a minute. */
export const RADIO_SETTINGS_POLL_MS = 60_000;

export interface RadioSettingsWatchDeps {
  /** The session to subscribe on. Re-read on every sync, so a swapped session
   *  (tests) moves the subscription with it. */
  session: () => Pick<SessionAdapter, 'watchRadioSettings'>;
  /** The radio's GPS capability; `false` means no module, so nothing to poll. */
  gpsCapability: () => boolean | undefined;
}

export class RadioSettingsWatch {
  private readonly holders = new Set<unknown>();
  private sub: { session: unknown; stop: () => void } | null = null;

  constructor(private readonly deps: RadioSettingsWatchDeps) {}

  /** Set whether `holder` (a WS socket) shows a GPS control. Idempotent. */
  set(holder: unknown, watching: boolean): void {
    if (watching) this.holders.add(holder);
    else this.holders.delete(holder);
    this.sync();
  }

  /** Drop `holder` entirely (its socket closed). */
  release(holder: unknown): void {
    this.set(holder, false);
  }

  /** Re-evaluate after a capability change. */
  sync(): void {
    const want = this.holders.size > 0 && this.deps.gpsCapability() !== false;
    const session = want ? this.deps.session() : null;
    if (this.sub && this.sub.session !== session) {
      this.sub.stop();
      this.sub = null;
      log.debug('radio settings poll stopped');
    }
    if (session && !this.sub) {
      this.sub = { session, stop: session.watchRadioSettings({ intervalMs: RADIO_SETTINGS_POLL_MS }) };
      log.debug('radio settings poll started');
    }
  }

  /** Whether the library subscription is held (tests, diagnostics). */
  isWatching(): boolean {
    return this.sub !== null;
  }

  /** How many clients show a GPS control. */
  holderCount(): number {
    return this.holders.size;
  }

  /** Release every holder and the subscription (server close). */
  clear(): void {
    this.holders.clear();
    this.sync();
  }
}

let instance: RadioSettingsWatch | null = null;
let unwire: (() => void) | null = null;

/** The app's watch, bound to the protocol session and the state holder, and
 *  re-evaluated whenever the radio's capabilities change. */
export function radioSettingsWatch(): RadioSettingsWatch {
  if (!instance) {
    const watch = new RadioSettingsWatch({
      session: protocolSession,
      gpsCapability: () => stateHolder().getDeviceCapabilities().gps,
    });
    const onCaps = () => watch.sync();
    bus.on('deviceCapabilities', onCaps);
    unwire = () => bus.off('deviceCapabilities', onCaps);
    instance = watch;
  }
  return instance;
}

/** Release a client from the app's watch, if there is one. Never builds it,
 *  so a socket closing after the server has shut down leaves nothing behind. */
export function releaseRadioSettingsWatch(holder: unknown): void {
  instance?.release(holder);
}

/** Drop the singleton and its bus listener after letting the poll go (server
 *  close; tests). The next radioSettingsWatch() builds a fresh one. */
export function resetRadioSettingsWatch(): void {
  instance?.clear();
  unwire?.();
  instance = null;
  unwire = null;
}
