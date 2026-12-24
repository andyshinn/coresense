import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

// NeighboursTab (imported by the RepeaterAdmin index) transitively pulls in
// maplibre through MapCanvas, which can't boot in jsdom. We never navigate to
// the Neighbours tab here, so stub the map components to inert nodes.
vi.mock('../../src/renderer/components/map/MapCanvas', () => ({
  MapCanvas: () => null,
}));
vi.mock('../../src/renderer/components/map/NeighbourMapLayer', () => ({
  NeighbourMapLayer: () => null,
}));

vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));

// Owner-info fetch returns data scoped to whichever repeater key was asked for,
// so a stale render is unambiguous: "A-FW" must never appear while viewing B.
vi.mock('../../src/renderer/lib/api', () => ({
  api: {
    repeaterSavedPassword: vi.fn(async () => ({ saved: false, available: false })),
    repeaterSession: vi.fn(async () => ({ session: null })),
    repeaterOwner: vi.fn(async (_c: unknown, key: string) => ({
      ok: true,
      info: {
        firmwareVersion: key.includes('aa') ? 'A-FW-1.0' : 'B-FW-2.0',
        nodeName: key.includes('aa') ? 'node-A' : 'node-B',
        ownerInfo: key.includes('aa') ? 'owner-A' : 'owner-B',
      },
    })),
  },
}));

import { api } from '../../src/renderer/lib/api';
import { useStore } from '../../src/renderer/lib/store';
import { RepeaterAdmin } from '../../src/renderer/panels/repeater-admin';
import type { Contact } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';

const repeaterA: Contact = {
  key: `c:${'aa'.repeat(32)}`,
  publicKeyHex: 'aa'.repeat(32),
  name: 'Repeater A',
  kind: 'repeater',
};
const repeaterB: Contact = {
  key: `c:${'bb'.repeat(32)}`,
  publicKeyHex: 'bb'.repeat(32),
  name: 'Repeater B',
  kind: 'repeater',
};

afterEach(() => {
  (api.repeaterSession as Mock).mockImplementation(async () => ({ session: null }));
  useStore.setState({ transportState: 'idle' });
  useStore.getState().setRepeaterAdminTab(null);
  useStore.getState().setRepeaterAdminActiveTab(null);
});

describe('RepeaterAdmin — switching repeaters clears the previous one’s tab data', () => {
  it('does not show repeater A’s fetched owner info after switching to repeater B', async () => {
    const { rerender } = renderWithClient(<RepeaterAdmin contact={repeaterA} />);

    // Go to the Owner tab and fetch A's owner info.
    fireEvent.click(screen.getByRole('button', { name: 'Owner' }));
    fireEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    await waitFor(() => expect(screen.getByText('A-FW-1.0')).toBeTruthy());

    // Switch the panel to a different repeater in the same slot (prop change,
    // no remount from the parent) — exactly what the left-nav does.
    rerender(<RepeaterAdmin contact={repeaterB} />);

    // The stale owner info from A must be gone; B hasn't been fetched yet.
    expect(screen.queryByText('A-FW-1.0')).toBeNull();
    expect(screen.queryByText('owner-A')).toBeNull();
  });
});

describe('RepeaterAdmin — the radio link ending ends the shown session (#72)', () => {
  it('stops showing "admin" once the link drops, by re-reading main’s cleared session', async () => {
    const session = (api.repeaterSession as Mock).mockImplementation(async () => ({
      session: {
        contactKey: repeaterA.key,
        publicKeyHex: repeaterA.publicKeyHex,
        role: 'admin',
        mode: 'remote',
        permissionsBits: 1,
        aclPermissionsBits: 3,
        aclRole: 'admin',
        firmwareVerLevel: 2,
        loggedInAt: 1,
      },
    }));
    act(() => useStore.setState({ transportState: 'connected' }));
    renderWithClient(<RepeaterAdmin contact={repeaterA} />);
    await screen.findByText(/Admin \(remote\)/);

    session.mockImplementation(async () => ({ session: null }));
    act(() => useStore.setState({ transportState: 'idle' }));

    await waitFor(() => expect(screen.queryByText(/Admin \(remote\)/)).toBeNull());
  });
});
