import { hasValidFix } from '../../../../shared/geo';
import { HOUR_MS } from '../../../../shared/time';
import type { Contact } from '../../../../shared/types';
import type { MapSettings } from '../../../../shared/types/map';

/** The contacts the map plots: a valid fix, an enabled kind, a radio favourite
 *  when "Favourites only" is on (#47), and — with stale fade off — heard
 *  within `lastHeardHours`. */
export function filterMapContacts(
  contacts: readonly Contact[],
  settings: Pick<MapSettings, 'kindFilters' | 'favouritesOnly' | 'lastHeardHours' | 'staleFadeEnabled'>,
  now: number,
): Contact[] {
  const cutoff = settings.lastHeardHours > 0 ? settings.lastHeardHours * HOUR_MS : Number.POSITIVE_INFINITY;
  return contacts.filter((c) => {
    if (!hasValidFix(c)) return false;
    if (!settings.kindFilters[c.kind]) return false;
    if (settings.favouritesOnly && c.favourite !== true) return false;
    if (!settings.staleFadeEnabled) {
      // Stale fade off → hide anything older than the cutoff.
      if (typeof c.lastSeenMs === 'number' && now - c.lastSeenMs > cutoff) return false;
    }
    return true;
  });
}
