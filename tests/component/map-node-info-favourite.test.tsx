import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '@/lib/store';
import { NodeInfoCard } from '@/panels/map/NodeInfoCard';
import type { Contact } from '../../src/shared/types';
import { TEST_CLIENT } from '../support/apiClient';
import { renderWithClient } from '../support/renderWithClient';

// #47: the map card's star used to read the never-written Contact.pinned (so it
// never showed set) while writing the nav pin. It now reflects and toggles the
// radio favourite, the same flag the map's "Favourites only" filter reads.

const setFavourite = vi.hoisted(() => vi.fn());
vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/api')>();
  return { ...real, api: { ...real.api, setFavourite } };
});

const PK = 'e5'.repeat(32);
const node = (favourite?: boolean): Contact => ({
  key: `c:${PK}`,
  publicKeyHex: PK,
  name: 'Ridge',
  kind: 'repeater',
  favourite,
});

beforeEach(() => {
  setFavourite.mockReset();
  setFavourite.mockResolvedValue({ ok: true });
  const s = useStore.getState();
  useStore.setState({ transportState: 'connected', ui: { ...s.ui, pinned: [] } });
});

describe('NodeInfoCard star (#47)', () => {
  it('shows a radio favourite as set', () => {
    renderWithClient(<NodeInfoCard contact={node(true)} />);
    const star = screen.getByRole('button', { name: 'Remove radio favourite' });
    expect(star.getAttribute('aria-pressed')).toBe('true');
  });

  it('favourites on the radio rather than pinning in the nav', async () => {
    renderWithClient(<NodeInfoCard contact={node()} />);
    const star = screen.getByRole('button', { name: 'Favourite on radio' });
    expect(star.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      fireEvent.click(star);
    });
    expect(setFavourite).toHaveBeenCalledWith(TEST_CLIENT, PK, true);
    expect(useStore.getState().ui.pinned).toEqual([]);
  });

  it('is disabled while disconnected', () => {
    useStore.setState({ transportState: 'idle' });
    renderWithClient(<NodeInfoCard contact={node()} />);
    expect((screen.getByRole('button', { name: 'Favourite on radio' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
