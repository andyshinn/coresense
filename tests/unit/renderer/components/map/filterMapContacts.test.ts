import { describe, expect, it } from 'vitest';
import { filterMapContacts } from '../../../../../src/renderer/components/map/cluster/filterMapContacts';
import type { Contact } from '../../../../../src/shared/types';
import { DEFAULT_MAP_SETTINGS } from '../../../../../src/shared/types/map';

const node = (name: string, extra: Partial<Contact> = {}): Contact => ({
  key: `c:${name}`,
  publicKeyHex: name,
  name,
  kind: 'repeater',
  gpsLat: 30.27,
  gpsLon: -97.74,
  ...extra,
});

const names = (cs: Contact[]) => cs.map((c) => c.name);

describe('filterMapContacts', () => {
  const contacts = [node('fav', { favourite: true }), node('plain'), node('unfav', { favourite: false })];

  it('"Favourites only" keeps radio favourites (Contact.favourite), not everything or nothing (#47)', () => {
    const settings = { ...DEFAULT_MAP_SETTINGS, favouritesOnly: true };
    expect(names(filterMapContacts(contacts, settings, Date.now()))).toEqual(['fav']);
  });

  it('shows every located contact with the toggle off', () => {
    const settings = { ...DEFAULT_MAP_SETTINGS, favouritesOnly: false };
    expect(names(filterMapContacts(contacts, settings, Date.now()))).toEqual(['fav', 'plain', 'unfav']);
  });

  it('still drops contacts without a fix or of a hidden kind', () => {
    const settings = {
      ...DEFAULT_MAP_SETTINGS,
      favouritesOnly: true,
      kindFilters: { ...DEFAULT_MAP_SETTINGS.kindFilters, sensor: false },
    };
    const more = [
      node('nofix', { favourite: true, gpsLat: undefined, gpsLon: undefined }),
      node('sensor', { favourite: true, kind: 'sensor' }),
      ...contacts,
    ];
    expect(names(filterMapContacts(more, settings, Date.now()))).toEqual(['fav']);
  });
});
