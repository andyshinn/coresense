import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// LoginTab calls api.repeaterLogin and notify on submit — stub both.
const repeaterLogin = vi.fn(async (_c: unknown, _key: string, _password: string | null, _opts?: unknown) => ({
  ok: true as const,
  session: {
    contactKey: 'c:x',
    role: 'guest' as const,
    mode: 'remote' as const,
    permissionsBits: 0,
    aclPermissionsBits: null,
    firmwareVerLevel: null,
    loggedInAt: 1_700_000_000_000,
  },
  login: { effective: 'flood' as const },
}));

vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));
vi.mock('../../src/renderer/lib/api', () => ({
  api: {
    repeaterLogin: (...a: unknown[]) => repeaterLogin(...(a as Parameters<typeof repeaterLogin>)),
    repeaterSavedPassword: async () => ({ saved: false, available: false }),
  },
}));

import { LoginTab } from '../../src/renderer/panels/repeater-admin/LoginTab';
import type { Contact } from '../../src/shared/types';
import { TEST_CLIENT as client } from '../support/apiClient';
import { renderWithClient } from '../support/renderWithClient';

// A flood-routed repeater (no out_path yet) — the case the guest login bootstraps.
const floodRepeater: Contact = {
  key: `c:${'aa'.repeat(32)}`,
  publicKeyHex: 'aa'.repeat(32),
  name: 'Repeater A',
  kind: 'repeater',
  outPathHex: undefined,
};

afterEach(() => repeaterLogin.mockClear());

describe('LoginTab — guest (empty-password) login', () => {
  it('leaves the login button enabled with a blank password', async () => {
    renderWithClient(<LoginTab contact={floodRepeater} session={null} onSession={() => {}} />);
    const button = screen.getByRole('button', { name: /Log In/i }) as HTMLButtonElement;
    // Enabled once the saved-password lookup has answered.
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it('submits an empty password as a guest login', async () => {
    renderWithClient(<LoginTab contact={floodRepeater} session={null} onSession={() => {}} />);
    const button = screen.getByRole('button', { name: /Log In/i }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(repeaterLogin).toHaveBeenCalledTimes(1));
    expect(repeaterLogin).toHaveBeenCalledWith(client, floodRepeater.key, '', { remember: false });
  });

  it('labels the button as a password-less login while the password is blank (a saved ACL role wins over guest)', () => {
    renderWithClient(<LoginTab contact={floodRepeater} session={null} onSession={() => {}} />);
    expect(screen.getByRole('button', { name: /Log In without Password/ })).toBeTruthy();
  });
});
