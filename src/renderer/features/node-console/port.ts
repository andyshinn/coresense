// The console's port onto the app: the store's mirror of the radio for reads,
// and the same API routes the rest of the app uses for writes.

import { type ApiClient, api } from '../../lib/api';
import { useStore } from '../../lib/store';
import type { ConsolePort, ConsoleState } from './types';

/** The store's view of the connected radio, read fresh on every call so a
 *  command sees what the last one changed. */
export function storeConsoleState(): ConsoleState {
  const s = useStore.getState();
  return {
    connected: s.transportState === 'connected',
    deviceInfo: s.deviceInfo,
    deviceIdentity: s.deviceIdentity,
    radioSettings: s.radioSettings,
    radioLimits: s.radioLimits,
  };
}

export function apiConsolePort(client: ApiClient, getState: () => ConsoleState = storeConsoleState): ConsolePort {
  return {
    getState,
    sendAdvert: async (flood) => {
      await api.sendAdvert(client, flood);
    },
    putDeviceIdentity: async (patch) => {
      await api.putDeviceIdentity(client, patch);
    },
    putDeviceRadio: async (patch) => {
      await api.putDeviceRadio(client, patch);
    },
    getDeviceStats: () => api.getDeviceStats(client),
    getDeviceClockSecs: async () => (await api.getDeviceClock(client)).epochSecs,
    runCli: async (command) => (await api.runDeviceCli(client, command)).reply,
    reboot: async () => {
      await api.rebootDevice(client);
    },
    now: () => Date.now(),
  };
}
