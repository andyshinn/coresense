import { KeyRound, LocateFixed, type LucideIcon, MapPin, Megaphone, PowerOff, Radio, RotateCcw } from 'lucide-react';
import { GPS_UNAVAILABLE_REASON, type Owner } from '../../../shared/types';
import { type ApiClient, api } from '../../lib/api';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';
import type { QuickActionId } from './ids';

type StoreState = ReturnType<typeof useStore.getState>;

export interface QuickActionCtx {
  client: ApiClient | null;
  owner: Owner | null;
}

export interface QuickActionDef {
  id: QuickActionId;
  /** Full label — primary button + picker menu. */
  label: string;
  /** Compact label — secondary buttons / a11y. */
  short: string;
  icon: LucideIcon;
  kind: 'action' | 'toggle' | 'danger';
  /** Disabled + dimmed when not connected. `copyKey` is false (needs only an owner). */
  requiresConnection: boolean;
  /** Toggles only — live on/off read from the store for the state dot. */
  getState?: (s: StoreState) => boolean;
  /** Why the radio can't do this, or null when it can. When set, the button
   *  is disabled and the reason is its tooltip. */
  unavailableReason?: (s: StoreState) => string | null;
  /** When set, the button confirms via a shadcn Popover before running. */
  confirm?: { title: string; body?: string; confirmLabel: string };
  run: (ctx: QuickActionCtx) => void | Promise<void>;
}

const ok = (msg: string) => () => notify.success(msg);

/** The radio reported no GPS module; `undefined` (not asked yet) allows. */
export const gpsUnavailableReason = (s: StoreState): string | null =>
  s.deviceCapabilities.gps === false ? GPS_UNAVAILABLE_REASON : null;
const fail = (label: string) => (err: unknown) => notify.failure(label, err);

// Keyed by id so a QuickActionId without a def (or a def under the wrong key)
// fails to compile instead of crashing QuickActionButton at runtime.
export const QUICK_ACTIONS_BY_ID: { [K in QuickActionId]: QuickActionDef & { id: K } } = {
  flood: {
    id: 'flood',
    label: 'Flood advert',
    short: 'Flood',
    icon: Megaphone,
    kind: 'action',
    requiresConnection: true,
    run: ({ client }) => {
      if (!client) return;
      return api.sendAdvert(client, true).then(ok('Flood advert sent'), fail('Flood advert'));
    },
  },
  direct: {
    id: 'direct',
    label: 'Direct advert',
    short: 'Direct',
    icon: Radio,
    kind: 'action',
    requiresConnection: true,
    run: ({ client }) => {
      if (!client) return;
      return api.sendAdvert(client, false).then(ok('Direct advert sent'), fail('Direct advert'));
    },
  },
  gps: {
    id: 'gps',
    label: 'Toggle GPS',
    short: 'GPS',
    icon: LocateFixed,
    kind: 'toggle',
    requiresConnection: true,
    // A radio with no GPS module can't be running one, whatever the saved copy says.
    getState: (s) => s.gpsConfig.enabled && s.deviceCapabilities.gps !== false,
    unavailableReason: gpsUnavailableReason,
    run: ({ client }) => {
      if (!client) return;
      const state = useStore.getState();
      if (gpsUnavailableReason(state)) return;
      const gps = state.gpsConfig;
      return api
        .putGpsConfig(client, { ...gps, enabled: !gps.enabled })
        .then(ok(gps.enabled ? 'GPS turned off' : 'GPS turned on'), fail('Toggle GPS'));
    },
  },
  shareLoc: {
    id: 'shareLoc',
    label: 'Share location in advert',
    short: 'Adv loc',
    icon: MapPin,
    kind: 'toggle',
    requiresConnection: true,
    getState: (s) => s.deviceIdentity.sharePositionInAdvert,
    run: ({ client }) => {
      if (!client) return;
      const cur = useStore.getState().deviceIdentity.sharePositionInAdvert;
      return api
        .putDeviceIdentity(client, { sharePositionInAdvert: !cur })
        .then(ok(cur ? 'Location no longer shared in advert' : 'Location shared in advert'), fail('Update share-location'));
    },
  },
  copyKey: {
    id: 'copyKey',
    label: 'Copy public key',
    short: 'Key',
    icon: KeyRound,
    kind: 'action',
    requiresConnection: false,
    run: ({ owner }) => {
      if (!owner) return;
      return navigator.clipboard.writeText(owner.publicKeyHex).then(ok('Public key copied'), fail('Copy'));
    },
  },
  reboot: {
    id: 'reboot',
    label: 'Reboot radio',
    short: 'Reboot',
    icon: RotateCcw,
    kind: 'action',
    requiresConnection: true,
    confirm: {
      title: 'Reboot radio?',
      body: 'The radio will be unavailable for a few seconds.',
      confirmLabel: 'Reboot',
    },
    run: ({ client }) => {
      if (!client) return;
      return api.rebootDevice(client).then(ok('Reboot requested'), fail('Reboot'));
    },
  },
  disconnect: {
    id: 'disconnect',
    label: 'Disconnect',
    short: 'Unplug',
    icon: PowerOff,
    kind: 'danger',
    requiresConnection: true,
    confirm: { title: 'Disconnect radio?', confirmLabel: 'Disconnect' },
    run: ({ client }) => {
      if (!client) return;
      return api.disconnect(client).then(ok('Disconnected'), fail('Disconnect'));
    },
  },
};
