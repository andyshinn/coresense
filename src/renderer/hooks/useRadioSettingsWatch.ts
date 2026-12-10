import { useEffect, useState, useSyncExternalStore } from 'react';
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
 * Whether the element is on screen: intersecting the viewport after its
 * scrolling ancestors clip it. `display: none` (an icon-collapsed sidebar)
 * never intersects. Returns a callback ref to put on the element. Without
 * IntersectionObserver (jsdom) the element counts as on screen.
 */
export function useOnScreen<T extends Element>(): [(el: T | null) => void, boolean] {
  const [el, setEl] = useState<T | null>(null);
  const [onScreen, setOnScreen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) setOnScreen(last.isIntersecting);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      setOnScreen(false);
    };
  }, [el]);
  return [setEl, onScreen];
}

/**
 * Keep main polling the radio's settings while this GPS control is on screen,
 * so a GPS toggle made on the radio itself shows here (within a minute).
 * `shown` is the caller's own visibility, normally useOnScreen() on the
 * control itself, so a control scrolled out of view lets go; the claim also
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
