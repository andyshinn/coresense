import type { CompanionSettings } from '../../../shared/companion';
import type { SliceCreator } from './coreState';

/** The connected radio's CLI-only settings (tz offset, BLE name, ADC
 *  multiplier, buzzer), as last read over its CLI. The firmware never pushes
 *  these, so they are read on demand (My Node's Companion card) rather than
 *  hydrated: there is no WS event for them. */
export interface CompanionSlice {
  companionSettings: CompanionSettings | null;
  /** The radio (public key hex) `companionSettings` was read from. A read for
   *  another radio is never shown as this one's. */
  companionSettingsOwner: string | null;
  setCompanionSettings: (owner: string | null, settings: CompanionSettings | null) => void;
}

export const createCompanionSlice: SliceCreator<CompanionSlice> = (set) => ({
  companionSettings: null,
  companionSettingsOwner: null,
  setCompanionSettings: (owner, settings) => set(() => ({ companionSettings: settings, companionSettingsOwner: owner })),
});
