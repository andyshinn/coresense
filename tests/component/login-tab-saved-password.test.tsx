import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SESSION = {
  contactKey: 'c:x',
  role: 'admin' as const,
  mode: 'remote' as const,
  permissionsBits: 0,
  aclPermissionsBits: null,
  firmwareVerLevel: null,
  loggedInAt: 1_700_000_000_000,
};

const repeaterLogin = vi.fn(async (_c: unknown, _key: string, _password: string | null, _opts?: unknown) => ({
  ok: true as const,
  session: SESSION,
  login: { effective: 'flood' as const },
}));
const repeaterSavedPassword = vi.fn(async (_c: unknown, _key: string) => ({ saved: false, available: true }));
const forgetRepeaterPassword = vi.fn(async (_c: unknown, _key: string) => ({ saved: false, available: true }));

vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));
vi.mock('../../src/renderer/lib/api', () => ({
  api: {
    repeaterLogin: (...a: unknown[]) => repeaterLogin(...(a as Parameters<typeof repeaterLogin>)),
    repeaterSavedPassword: (...a: unknown[]) => repeaterSavedPassword(...(a as Parameters<typeof repeaterSavedPassword>)),
    forgetRepeaterPassword: (...a: unknown[]) => forgetRepeaterPassword(...(a as Parameters<typeof forgetRepeaterPassword>)),
  },
}));

import { LoginTab } from '../../src/renderer/panels/repeater-admin/LoginTab';
import type { Contact } from '../../src/shared/types';
import { TEST_CLIENT as client } from '../support/apiClient';
import { renderWithClient } from '../support/renderWithClient';

const repeater: Contact = {
  key: `c:${'aa'.repeat(32)}`,
  publicKeyHex: 'aa'.repeat(32),
  name: 'Repeater A',
  kind: 'repeater',
  outPathHex: undefined,
};

const render = () => renderWithClient(<LoginTab contact={repeater} session={null} onSession={() => {}} />);
const field = () => screen.getByLabelText('Password') as HTMLInputElement;

beforeEach(() => {
  repeaterSavedPassword.mockResolvedValue({ saved: false, available: true });
});
afterEach(() => {
  repeaterLogin.mockClear();
  repeaterSavedPassword.mockReset();
  forgetRepeaterPassword.mockClear();
});

describe('LoginTab — saved password', () => {
  it('with a saved password: locks the field, keeps the normal label, logs in with the saved one', async () => {
    repeaterSavedPassword.mockResolvedValue({ saved: true, available: true });
    render();
    await waitFor(() => expect(field().disabled).toBe(true));
    expect(field().placeholder).toBe('Password saved');
    expect(screen.queryByText('Remember password')).toBeNull();
    const button = screen.getByRole('button', { name: /^Log In · / });
    expect(button.textContent).not.toMatch(/saved|without/i);

    fireEvent.click(button);
    await waitFor(() => expect(repeaterLogin).toHaveBeenCalledTimes(1));
    expect(repeaterLogin).toHaveBeenCalledWith(client, repeater.key, null, { remember: false });
  });

  it('Forget unlocks the field and brings back Remember', async () => {
    repeaterSavedPassword.mockResolvedValue({ saved: true, available: true });
    render();
    fireEvent.click(await screen.findByText('Forget saved password'));
    await waitFor(() => expect(field().disabled).toBe(false));
    expect(forgetRepeaterPassword).toHaveBeenCalledWith(client, repeater.key);
    expect(screen.getByText('Remember password')).toBeTruthy();
    expect(screen.queryByText('Forget saved password')).toBeNull();
  });

  it('Remember is disabled while the field is blank, and sends remember with a typed password', async () => {
    render();
    const box = (await screen.findByLabelText('Remember password')) as HTMLInputElement;
    expect(box.disabled).toBe(true);

    fireEvent.change(field(), { target: { value: 'hunter2' } });
    expect(box.disabled).toBe(false);
    fireEvent.click(box);
    repeaterSavedPassword.mockResolvedValue({ saved: true, available: true });
    fireEvent.click(screen.getByRole('button', { name: /^Log In · / }));

    await waitFor(() => expect(repeaterLogin).toHaveBeenCalledTimes(1));
    expect(repeaterLogin).toHaveBeenCalledWith(client, repeater.key, 'hunter2', { remember: true });
    // The saved state is re-read, so the field locks.
    await waitFor(() => expect(field().disabled).toBe(true));
  });

  it('locks the field after a remembered login fails, since it was saved on submit', async () => {
    repeaterLogin.mockRejectedValueOnce(new Error('login timed out'));
    render();
    fireEvent.change(field(), { target: { value: 'typo' } });
    fireEvent.click(await screen.findByLabelText('Remember password'));
    repeaterSavedPassword.mockResolvedValue({ saved: true, available: true });
    fireEvent.click(screen.getByRole('button', { name: /^Log In · / }));
    await waitFor(() => expect(field().disabled).toBe(true));
  });

  it('holds the Login button until the saved-password lookup answers', async () => {
    let answer!: (v: { saved: boolean; available: boolean }) => void;
    repeaterSavedPassword.mockReturnValue(
      new Promise((r) => {
        answer = r;
      }),
    );
    render();
    const button = screen.getByRole('button', { name: /Log In/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(repeaterLogin).not.toHaveBeenCalled();
    answer({ saved: true, available: true });
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it('a failed lookup still allows a typed login, without Remember', async () => {
    repeaterSavedPassword.mockRejectedValue(new Error('offline'));
    render();
    const button = screen.getByRole('button', { name: /Log In/ }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(screen.queryByText('Remember password')).toBeNull();
    expect(field().disabled).toBe(false);
  });

  it('hides Remember when OS encryption is unavailable', async () => {
    repeaterSavedPassword.mockResolvedValue({ saved: false, available: false });
    render();
    await waitFor(() => expect(repeaterSavedPassword).toHaveBeenCalled());
    expect(screen.queryByText('Remember password')).toBeNull();
    expect(field().disabled).toBe(false);
  });
});
