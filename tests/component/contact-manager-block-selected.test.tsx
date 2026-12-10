import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addBlockRules } = vi.hoisted(() => ({ addBlockRules: vi.fn() }));

vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', () => ({
  api: { addBlockRules, addToRadio: vi.fn(), removeFromRadio: vi.fn(), setFavourite: vi.fn() },
}));

import { useStore } from '@/lib/store';
import { ContactManagerRailBody } from '@/shell/rightrail/sections/ContactManagerRail';
import { contactKey } from '../../src/shared/conversationKey';
import { TEST_CLIENT as client } from '../support/apiClient';
import { contactManagerBlockRules } from '../support/contactManagerBlock';
import { resetNotifyMock } from '../support/notifyMock';
import { renderWithClient } from '../support/renderWithClient';

const MALLORY = { publicKeyHex: 'ab'.repeat(32), name: 'Mallory' };
const key = contactKey(MALLORY.publicKeyHex);

beforeEach(() => {
  addBlockRules.mockReset();
  addBlockRules.mockResolvedValue({ rules: [] });
  resetNotifyMock();
  // Everything the renderer knows about Mallory — a saved contact on the radio
  // and her discovered row — which the button looks her name up in, for the
  // name rule that hides her channel posts.
  const s = useStore.getState();
  s.applyContacts([{ key, publicKeyHex: MALLORY.publicKeyHex, name: MALLORY.name, kind: 'chat' }]);
  s.applyDiscovered([
    {
      key,
      publicKeyHex: MALLORY.publicKeyHex,
      name: MALLORY.name,
      kind: 'chat',
      firstHeardMs: 1_700_000_000_000,
      lastHeardMs: 1_700_000_000_000,
      onRadio: true,
      favourite: false,
      blocked: false,
    },
  ]);
  s.setCmSelected([MALLORY.publicKeyHex]);
});

describe('Contact Manager “Block selected”', () => {
  // The integration suite (tests/integration/mock-radio/blocks.test.ts) posts
  // contactManagerBlockRules() to a live session to show what this button's
  // block hides. This keeps that helper honest: if the button starts sending
  // other rules, this fails — update the helper, and the integration suite
  // follows.
  it('posts exactly the rules contactManagerBlockRules describes', async () => {
    renderWithClient(<ContactManagerRailBody />);

    fireEvent.click(screen.getByRole('button', { name: /Block selected/ }));

    await waitFor(() => expect(addBlockRules).toHaveBeenCalledTimes(1));
    expect(addBlockRules).toHaveBeenCalledWith(client, contactManagerBlockRules(MALLORY));
  });

  it('blocks a contact the pool lists under its key prefix (no advertised name) by key alone', async () => {
    const pk = 'cd'.repeat(32);
    useStore.getState().applyDiscovered([
      {
        key: contactKey(pk),
        publicKeyHex: pk,
        // What the pool shows for a node that advertised no name.
        name: pk.slice(0, 12),
        kind: 'chat',
        firstHeardMs: 1_700_000_000_000,
        lastHeardMs: 1_700_000_000_000,
        onRadio: false,
        favourite: false,
        blocked: false,
      },
    ]);
    // meshcore-ts lists a nameless contact under the same label.
    useStore.getState().applyContacts([{ key: contactKey(pk), publicKeyHex: pk, name: pk.slice(0, 12), kind: 'chat' }]);
    useStore.getState().setCmSelected([pk]);
    renderWithClient(<ContactManagerRailBody />);

    fireEvent.click(screen.getByRole('button', { name: /Block selected/ }));

    await waitFor(() => expect(addBlockRules).toHaveBeenCalledTimes(1));
    expect(addBlockRules).toHaveBeenCalledWith(client, [
      { type: 'pubkey', pattern: pk, tsFrom: 0, enabled: true, groupId: `contact:${pk}` },
    ]);
  });
});
