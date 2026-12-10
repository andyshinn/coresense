import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionSettingPatch, CompanionSettings } from '../../../shared/companion';
import { errorMessage } from '../../../shared/errors';
import { type ApiClient, api } from '../../lib/api';
import { useStore } from '../../lib/store';

export interface CompanionSettingsView {
  /** The radio's settings, or null before the first read of this radio. */
  settings: CompanionSettings | null;
  /** A read is in flight. */
  loading: boolean;
  /** The last read failed as a whole (no radio, link down). */
  loadError: string | null;
  refresh: () => void;
  /** Write one setting. Resolves whether a reboot is needed; rejects with the
   *  server's message (the radio's reply for a refusal). */
  save: (patch: CompanionSettingPatch) => Promise<{ rebootRequired: boolean }>;
}

/**
 * The connected radio's CLI-only settings, read when the card mounts (and
 * when the radio changes), and re-read after every write. Kept in the store
 * per radio, so leaving and re-entering My Node shows the last read at once
 * while a fresh one runs.
 */
export function useCompanionSettings(client: ApiClient | null, owner: string | null): CompanionSettingsView {
  const stored = useStore((s) => (s.companionSettingsOwner === owner ? s.companionSettings : null));
  const setCompanionSettings = useStore((s) => s.setCompanionSettings);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Drops a read that finishes after the radio changed or the card unmounted.
  const generation = useRef(0);

  const refresh = useCallback(() => {
    if (!client || !owner) return;
    const gen = ++generation.current;
    setLoading(true);
    setLoadError(null);
    api
      .getCompanionSettings(client)
      .then((settings) => {
        if (gen === generation.current) setCompanionSettings(owner, settings);
      })
      .catch((err: unknown) => {
        if (gen === generation.current) setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (gen === generation.current) setLoading(false);
      });
  }, [client, owner, setCompanionSettings]);

  useEffect(() => {
    refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);

  const save = useCallback(
    async (patch: CompanionSettingPatch) => {
      if (!client || !owner) throw new Error('no radio connected');
      const gen = ++generation.current;
      try {
        const res = await api.putCompanionSetting(client, patch);
        if (gen === generation.current) {
          setCompanionSettings(owner, res.settings);
          // A read this write superseded never clears its own spinner.
          setLoading(false);
          setLoadError(null);
        }
        return { rebootRequired: res.rebootRequired === true };
      } catch (err) {
        // A refused write can still have changed the radio (1.18 truncates a
        // fractional tz offset, then the read-back refuses): show what it holds.
        refresh();
        throw err;
      }
    },
    [client, owner, setCompanionSettings, refresh],
  );

  return { settings: stored, loading, loadError, refresh, save };
}
