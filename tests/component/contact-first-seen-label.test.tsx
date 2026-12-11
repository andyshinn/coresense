import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', () => ({
  api: { refreshContacts: vi.fn(), addToRadio: vi.fn(), removeFromRadio: vi.fn(), clearDiscovered: vi.fn() },
}));

import { useStore } from '@/lib/store';
import { ContactManager } from '@/panels/contacts/ContactManager';
import { ContactDetail } from '@/shell/rightrail/sections/ContactDetail';
import type { DiscoveredContact } from '../../src/shared/contacts/discovered';
import { renderWithClient } from '../support/renderWithClient';

// #45 follow-up: `firstHeardMs` is when THIS INSTALL first saw the node — a
// contact-list sync counts — not when it was first heard on air. Every label
// for that field says "First seen" so it doesn't claim an over-the-air event.

const PK = 'e7'.repeat(32);

const row: DiscoveredContact = {
  key: `c:${PK}`,
  publicKeyHex: PK,
  name: 'Grace',
  kind: 'chat',
  firstHeardMs: 1_750_000_000_000,
  onRadio: true,
  favourite: false,
  blocked: false,
};

beforeEach(() => {
  useStore.setState({ discovered: [row], contacts: [] });
});

describe('"First seen" labelling', () => {
  it('names the Contact Manager column and sort option "First seen"', () => {
    useStore.setState((s) => ({ contactManager: { ...s.contactManager, layout: 'table', sortField: 'firstHeard' } }));
    renderWithClient(<ContactManager />);

    // The sort Select shows the selected option's label in its trigger.
    const sortTriggers = screen.getAllByRole('combobox').filter((el) => el.textContent === 'First seen');
    expect(sortTriggers).toHaveLength(1);
    // And the table column header, with the tooltip saying what it measures.
    expect(screen.getByRole('button', { name: 'First seen' }).getAttribute('title')).toMatch(/first recorded this contact/i);
    expect(screen.queryByText(/First heard/i)).toBeNull();
  });

  it('names the right-rail row "First seen"', () => {
    render(<ContactDetail publicKeyHex={PK} showPath={false} />);

    expect(screen.getByText('First seen')).toBeTruthy();
    expect(screen.queryByText(/First heard/i)).toBeNull();
  });
});
