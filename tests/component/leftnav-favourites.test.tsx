import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarProvider } from '@/components/ui/sidebar';
import type { ApiClient } from '@/lib/api';
import { ApiClientProvider } from '@/lib/apiClientContext';
import { useStore } from '@/lib/store';
import { LeftNav } from '@/shell/leftnav';
import type { Contact, TransportState } from '../../src/shared/types';

// #47: a radio favourite (Contact.favourite, synced from the radio) must show
// in the left nav — pin-tier sorting plus its own glyph, distinct from the
// app-local pin (ui.pinned) — and be toggleable from the row's context menu.

const setFavourite = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>();
  return { ...real, api: { ...real.api, setFavourite } };
});

const PK = { a: 'a1'.repeat(32), b: 'b2'.repeat(32), c: 'c3'.repeat(32), d: 'd4'.repeat(32) };
const contact = (pk: string, name: string, favourite?: boolean): Contact => ({
  key: `c:${pk}`,
  publicKeyHex: pk,
  name,
  kind: 'chat',
  favourite,
});

const client = {} as ApiClient;

function seed({ pinned = [] as string[], transport = 'connected' as TransportState } = {}) {
  const s = useStore.getState();
  useStore.setState({
    channels: [],
    contacts: [contact(PK.a, 'Alice'), contact(PK.b, 'Bob', true), contact(PK.c, 'Carol'), contact(PK.d, 'Dave', true)],
    channelPresence: new Set(),
    messagesByKey: {},
    transportState: transport,
    searchQuery: '',
    ui: { ...s.ui, activeKey: 'tool:unreads', pinned: pinned as typeof s.ui.pinned },
    appSettings: {
      ...s.appSettings,
      contactGrouping: 'nested',
      leftNavCollapseLists: { enabled: false, limit: 10 },
    },
  });
}

const renderNav = () =>
  render(
    <ApiClientProvider client={client}>
      <SidebarProvider>
        <LeftNav />
      </SidebarProvider>
    </ApiClientProvider>,
  );

const NAME_BY_KEY: Record<string, string> = {
  [`c:${PK.a}`]: 'Alice',
  [`c:${PK.b}`]: 'Bob',
  [`c:${PK.c}`]: 'Carol',
  [`c:${PK.d}`]: 'Dave',
};
const navOrder = () =>
  screen.getAllByTestId('contact-nav-item').map((el) => NAME_BY_KEY[el.getAttribute('data-contact-key') ?? '']);

const row = (name: string) => {
  const el = screen.getAllByTestId('contact-nav-item').find((b) => b.textContent?.includes(name));
  if (!el) throw new Error(`no nav row for ${name}`);
  return el;
};

beforeEach(() => {
  setFavourite.mockReset();
  setFavourite.mockResolvedValue({ ok: true });
  seed();
});

describe('LeftNav radio favourites (#47)', () => {
  it('sorts radio favourites into the pin tier, alphabetically, with local pins first', () => {
    seed({ pinned: [`c:${PK.c}`] });
    renderNav();
    expect(navOrder()).toEqual(['Carol', 'Bob', 'Dave', 'Alice']);
  });

  it('marks a favourite with its own glyph, distinct from the local pin glyph', () => {
    seed({ pinned: [`c:${PK.c}`, `c:${PK.d}`] });
    renderNav();
    const bob = row('Bob');
    expect(bob.querySelector('[data-testid="contact-favourite-indicator"]')).not.toBeNull();
    expect(bob.querySelector('[data-testid="contact-pin-indicator"]')).toBeNull();

    const carol = row('Carol');
    expect(carol.querySelector('[data-testid="contact-pin-indicator"]')).not.toBeNull();
    expect(carol.querySelector('[data-testid="contact-favourite-indicator"]')).toBeNull();

    // Both: pinned locally AND a radio favourite.
    const dave = row('Dave');
    expect(dave.querySelector('[data-testid="contact-pin-indicator"]')).not.toBeNull();
    expect(dave.querySelector('[data-testid="contact-favourite-indicator"]')).not.toBeNull();

    const alice = row('Alice');
    expect(alice.querySelector('[data-testid="contact-pin-indicator"]')).toBeNull();
    expect(alice.querySelector('[data-testid="contact-favourite-indicator"]')).toBeNull();
  });

  it('favourites a contact on the radio from the context menu', async () => {
    renderNav();
    fireEvent.contextMenu(row('Alice'));
    await act(async () => {
      fireEvent.click(screen.getByText('Favourite on radio'));
    });
    expect(setFavourite).toHaveBeenCalledWith(client, PK.a, true);
  });

  it('removes a radio favourite from the context menu', async () => {
    renderNav();
    fireEvent.contextMenu(row('Bob'));
    await act(async () => {
      fireEvent.click(screen.getByText('Remove radio favourite'));
    });
    expect(setFavourite).toHaveBeenCalledWith(client, PK.b, false);
  });

  it('disables the favourite toggle for a prefix-only contact the radio cannot update', () => {
    const s = useStore.getState();
    useStore.setState({
      contacts: [...s.contacts, { key: 'c:abcdef123456', publicKeyHex: 'abcdef123456', name: 'Stranger', kind: 'chat' }],
    });
    renderNav();
    fireEvent.contextMenu(row('Stranger'));
    expect(screen.getByText('Favourite on radio').closest('[role="menuitem"]')?.hasAttribute('data-disabled')).toBe(true);
  });

  it('disables the favourite toggle while disconnected', () => {
    seed({ transport: 'idle' });
    renderNav();
    fireEvent.contextMenu(row('Alice'));
    const item = screen.getByText('Favourite on radio').closest('[role="menuitem"]');
    expect(item?.hasAttribute('data-disabled')).toBe(true);
    fireEvent.click(screen.getByText('Favourite on radio'));
    expect(setFavourite).not.toHaveBeenCalled();
  });
});
