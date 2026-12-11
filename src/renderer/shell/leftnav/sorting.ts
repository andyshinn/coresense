import { sortByPinned as sortByPinnedGeneric } from '../../lib/sortByPinned';

/** Generic pinned-then-alphabetical sort preserving the original call-site shape.
 *  `alsoPinned` widens the pin tier beyond the local pin set (contacts pass the
 *  radio favourite flag); such items sort after the locally ordered pins. */
export function sortByPinned<T extends { key: string }>(
  items: T[],
  pinSet: Set<string>,
  pinnedOrder: string[],
  fallbackSort: (item: T) => string,
  unreadByKey: Record<string, number> | null,
  alsoPinned?: (item: T) => boolean,
): T[] {
  return sortByPinnedGeneric(items, {
    key: (item) => item.key,
    isPinned: (item) => pinSet.has(item.key) || (alsoPinned?.(item) ?? false),
    pinnedOrder,
    isUnread: unreadByKey ? (item) => (unreadByKey[item.key] ?? 0) > 0 : undefined,
    label: fallbackSort,
  });
}
