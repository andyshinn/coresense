import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { removeBlockRule, updateBlockRule } = vi.hoisted(() => ({
  removeBlockRule: vi.fn(),
  updateBlockRule: vi.fn(),
}));

vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', () => ({ api: { removeBlockRule, updateBlockRule } }));

import { useStore } from '@/lib/store';
import { BlockedSection } from '@/panels/settings/blocked/BlockedSection';
import type { BlockRule } from '../../src/shared/types';
import { TEST_CLIENT as client } from '../support/apiClient';
import { resetNotifyMock } from '../support/notifyMock';
import { renderWithClient } from '../support/renderWithClient';

const PK = 'ab'.repeat(32);

function stored(id: string, over: Partial<BlockRule> & Pick<BlockRule, 'type' | 'pattern'>): BlockRule {
  return { id, createdAt: 1_700_000_000_000, tsFrom: 0, enabled: true, matchCount: 0, ...over };
}

// A contact blocked from the Contact Manager is two rules (its key, its name)
// sharing a groupId; a standalone rule sits beside it.
const KEY_RULE = stored('k', { type: 'pubkey', pattern: PK, groupId: `contact:${PK}`, matchCount: 2 });
const NAME_RULE = stored('n', { type: 'name', pattern: 'Mallory', groupId: `contact:${PK}`, matchCount: 3 });
const SPAM_RULE = stored('s', { type: 'nameRegex', pattern: '^spam', createdAt: 1_600_000_000_000 });

beforeEach(() => {
  removeBlockRule.mockReset().mockResolvedValue({ ok: true });
  updateBlockRule.mockReset().mockResolvedValue({});
  resetNotifyMock();
  useStore.getState().applyBlockRules([KEY_RULE, NAME_RULE, SPAM_RULE]);
});

/** The table's body rows, as rendered. */
const bodyRows = () => screen.getAllByRole('row').slice(1);

describe('Settings → Blocked senders', () => {
  it('lists a contact’s linked key and name rules as one sender', () => {
    renderWithClient(<BlockedSection />);

    const [contact, spam] = bodyRows();
    expect(bodyRows()).toHaveLength(2);
    expect(contact.textContent).toContain('pubkey');
    expect(contact.textContent).toContain('name');
    expect(contact.textContent).toContain('Mallory');
    expect(contact.textContent).toContain(`${PK.slice(0, 8)}…${PK.slice(-4)}`);
    // Matches: what the sender's rules hid between them.
    expect(contact.textContent).toContain('5');
    expect(spam.textContent).toContain('^spam');
  });

  it('unblocking the sender removes both of its rules', async () => {
    renderWithClient(<BlockedSection />);

    fireEvent.click(within(bodyRows()[0]).getByTitle('Unblock'));

    await waitFor(() => expect(removeBlockRule).toHaveBeenCalledTimes(2));
    expect(removeBlockRule.mock.calls.map((c) => [c[0], c[1]]).sort()).toEqual([
      [client, 'k'],
      [client, 'n'],
    ]);
  });

  it('disabling the sender disables both of its rules', async () => {
    renderWithClient(<BlockedSection />);

    fireEvent.click(within(bodyRows()[0]).getByTitle('Disable'));

    await waitFor(() => expect(updateBlockRule).toHaveBeenCalledTimes(2));
    expect(updateBlockRule.mock.calls.map((c) => [c[1], c[2]]).sort()).toEqual([
      ['k', { enabled: false }],
      ['n', { enabled: false }],
    ]);
  });

  it('a standalone rule is unblocked on its own', async () => {
    renderWithClient(<BlockedSection />);

    fireEvent.click(within(bodyRows()[1]).getByTitle('Unblock'));

    await waitFor(() => expect(removeBlockRule).toHaveBeenCalledTimes(1));
    expect(removeBlockRule).toHaveBeenCalledWith(client, 's');
  });

  it('the filter finds a sender by any of its rules', () => {
    renderWithClient(<BlockedSection />);

    fireEvent.change(screen.getByPlaceholderText(/Filter/), { target: { value: 'mallory' } });

    expect(bodyRows()).toHaveLength(1);
    expect(bodyRows()[0].textContent).toContain('pubkey');
  });
});
