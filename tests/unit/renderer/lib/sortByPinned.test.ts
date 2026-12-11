import { describe, expect, it } from 'vitest';
import { sortByPinned } from '../../../../src/renderer/lib/sortByPinned';

interface Item {
  id: string;
  pinned?: boolean;
  unread?: boolean;
  ord?: number;
}

const sort = (items: Item[], opts: Partial<Parameters<typeof sortByPinned<Item>>[1]> = {}) =>
  sortByPinned(items, {
    key: (i) => i.id,
    isPinned: (i) => !!i.pinned,
    label: (i) => i.id,
    ...opts,
  }).map((i) => i.id);

describe('sortByPinned', () => {
  it('orders unread first, then pinned, then by label', () => {
    const items: Item[] = [{ id: 'b' }, { id: 'a', pinned: true }, { id: 'c', unread: true }];
    expect(sort(items, { isUnread: (i) => !!i.unread })).toEqual(['c', 'a', 'b']);
  });

  it('honors an explicit pinnedOrder', () => {
    const items: Item[] = [
      { id: 'x', pinned: true },
      { id: 'y', pinned: true },
    ];
    expect(sort(items, { pinnedOrder: ['y', 'x'] })).toEqual(['y', 'x']);
  });

  it('sorts pinned items missing from pinnedOrder after ordered ones, then by label (#47)', () => {
    // A radio favourite is pinned-tier without being in the local pin order;
    // two of them used to compare equal (both ?? 0) and keep input order.
    const items: Item[] = [
      { id: 'zed', pinned: true },
      { id: 'mid', pinned: true },
      { id: 'alpha', pinned: true },
      { id: 'plain' },
    ];
    expect(sort(items, { pinnedOrder: ['mid'] })).toEqual(['mid', 'alpha', 'zed', 'plain']);
    expect(sort([...items].reverse(), { pinnedOrder: ['mid'] })).toEqual(['mid', 'alpha', 'zed', 'plain']);
  });

  it('breaks identical labels by key so input order never decides (#47)', () => {
    const items: Item[] = [
      { id: 'k2', pinned: true },
      { id: 'k1', pinned: true },
    ];
    const opts = { pinnedOrder: [], label: () => 'Relay' };
    expect(sort(items, opts)).toEqual(['k1', 'k2']);
    expect(sort([...items].reverse(), opts)).toEqual(['k1', 'k2']);
  });

  it('falls back to ascending order() then label', () => {
    const items: Item[] = [
      { id: 'b', ord: 2 },
      { id: 'a', ord: 1 },
    ];
    expect(sort(items, { order: (i) => i.ord })).toEqual(['a', 'b']);
  });

  it('sorts by label when nothing else differs', () => {
    expect(sort([{ id: 'banana' }, { id: 'apple' }, { id: 'cherry' }])).toEqual(['apple', 'banana', 'cherry']);
  });

  it('does not mutate the input array', () => {
    const items: Item[] = [{ id: 'b' }, { id: 'a' }];
    sort(items);
    expect(items.map((i) => i.id)).toEqual(['b', 'a']);
  });
});
