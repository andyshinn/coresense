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
  // and her discovered row — so a button that looked her name up (to add a
  // name rule) would find it, and this test would catch that change.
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
  // other rules (e.g. a name rule, so channel posts get hidden too), this fails
  // — update the helper, and the integration pin follows.
  it('posts exactly the rules contactManagerBlockRules describes', async () => {
    renderWithClient(<ContactManagerRailBody />);

    fireEvent.click(screen.getByRole('button', { name: /Block selected/ }));

    await waitFor(() => expect(addBlockRules).toHaveBeenCalledTimes(1));
    expect(addBlockRules).toHaveBeenCalledWith(client, contactManagerBlockRules(MALLORY));
  });
});
