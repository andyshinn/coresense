import { useEffect, useSyncExternalStore } from 'react';
import { claimRadioSettingsWatch } from '../lib/radioSettingsWatch';
import { useStore } from '../lib/store';

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}
const pageVisible = () => document.visibilityState === 'visible';
const serverVisible = () => true;

/** Whether the page is on screen (not a hidden or minimised window). */
export function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, pageVisible, serverVisible);
}

/**
 * Keep main polling the radio's settings while this GPS control is on screen,
 * so a GPS toggle made on the radio itself shows here (within a minute).
 * `shown` is the caller's own visibility (mounted is assumed); the claim also
 * needs the page visible and a radio that may have GPS. A radio that reported
 * no GPS module (`deviceCapabilities.gps === false`) is never polled.
 */
export function useRadioSettingsWatch(shown: boolean): void {
  const visible = usePageVisible();
  const mayHaveGps = useStore((s) => s.deviceCapabilities.gps !== false);
  const active = shown && visible && mayHaveGps;
  useEffect(() => {
    if (!active) return;
    return claimRadioSettingsWatch();
  }, [active]);
}
