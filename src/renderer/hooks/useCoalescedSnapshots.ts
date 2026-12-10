import { useEffect, useRef, useState } from 'react';

/** How often a burst of live rows may publish a new snapshot to the list. */
export const SNAPSHOT_COALESCE_MS = 100;

/**
 * Coalesce a growing live feed (logs, packets) into at most one snapshot per
 * `SNAPSHOT_COALESCE_MS`, for a controlled VirtuosoMessageList.
 *
 * Since message-list 1.19 the list applies each controlled data snapshot only
 * after the previous one's follow scroll settles, so publishing every row
 * under steady traffic built a queue of stale snapshots: the list fell seconds
 * behind the feed, and a Clear waited behind all of them.
 *
 * A shrink (Clear, or anything else that drops rows) publishes immediately: it
 * must never wait behind a pending trailing update. So does the first fill of
 * an empty feed, so rows arriving right after a Clear aren't held back. Growth
 * otherwise publishes on the
 * leading edge when the window is open, and otherwise once, at its end, with
 * whatever is newest by then.
 */
export function useCoalescedSnapshots<T>(entries: T[], ms = SNAPSHOT_COALESCE_MS): T[] {
  const [shown, setShown] = useState(entries);
  const shownRef = useRef(entries);
  const latestRef = useRef(entries);
  const lastPublishRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  latestRef.current = entries;

  useEffect(() => {
    if (entries === shownRef.current) return;
    const publish = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      lastPublishRef.current = Date.now();
      shownRef.current = latestRef.current;
      setShown(latestRef.current);
    };
    if (entries.length < shownRef.current.length || shownRef.current.length === 0) {
      publish();
      return;
    }
    if (timerRef.current) return;
    const wait = lastPublishRef.current + ms - Date.now();
    if (wait <= 0) publish();
    else timerRef.current = setTimeout(publish, wait);
  }, [entries, ms]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  return shown;
}
