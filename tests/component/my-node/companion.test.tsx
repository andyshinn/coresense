import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionSettings } from '../../../src/shared/companion';

// My Node's Companion card: the CLI-only settings, read on mount, each row a
// control or the reason it has none, and one write at a time.

const { api } = vi.hoisted(() => ({
  api: {
    getCompanionSettings: vi.fn(),
    putCompanionSetting: vi.fn(),
  },
}));
vi.mock('../../../src/renderer/lib/api', async (orig) => ({
  ...(await orig<typeof import('../../../src/renderer/lib/api')>()),
  api,
}));
vi.mock('../../../src/renderer/lib/notify', () => import('../../support/notifyMock'));

import { ApiError } from '../../../src/renderer/lib/api';
import { useStore } from '../../../src/renderer/lib/store';
import { CompanionCard, fmtTz } from '../../../src/renderer/panels/my-node/cards/CompanionCard';
import { renderWithClient } from '../../support/renderWithClient';
import { OWN, seedRadio } from '../my-radio/helpers';

const V119: CompanionSettings = {
  tzOffset: { state: 'ok', value: 5.5 },
  tzWholeHoursOnly: false,
  bleName: { state: 'ok', value: 'MeshCore-Base' },
  adcMultiplier: { state: 'ok', value: 1.85 },
  buzzer: { state: 'ok', value: true },
  readAt: 0,
};

const V118: CompanionSettings = {
  tzOffset: { state: 'ok', value: 5 },
  tzWholeHoursOnly: true,
  bleName: { state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' },
  adcMultiplier: { state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' },
  buzzer: { state: 'unsupported', reason: 'Needs companion firmware 1.19 or later' },
  readAt: 0,
};

const row = (label: string) => document.querySelector(`[data-setting="${label}"]`) as HTMLElement;

beforeEach(() => {
  api.getCompanionSettings.mockReset();
  api.putCompanionSetting.mockReset();
  seedRadio();
  useStore.getState().setCompanionSettings(null, null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CompanionCard', () => {
  it('formats offsets', () => {
    expect(fmtTz(5.5)).toBe('UTC+5.5');
    expect(fmtTz(-3)).toBe('UTC−3');
    expect(fmtTz(0)).toBe('UTC±0');
  });

  it('reads on mount and shows every 1.19 setting', async () => {
    api.getCompanionSettings.mockResolvedValue(V119);
    renderWithClient(<CompanionCard />);
    expect(screen.getByText('Reading from the radio…')).toBeTruthy();

    expect(await screen.findByDisplayValue('MeshCore-Base')).toBeTruthy();
    expect(screen.getByDisplayValue('5.5')).toBeTruthy();
    expect(screen.getByDisplayValue('1.85')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Buzzer' }).getAttribute('aria-checked')).toBe('true');
    expect(useStore.getState().companionSettingsOwner).toBe(OWN);
  });

  it('on 1.18 says why the 1.19 rows have no control, and keeps whole hours', async () => {
    api.getCompanionSettings.mockResolvedValue(V118);
    renderWithClient(<CompanionCard />);

    await screen.findByDisplayValue('5');
    expect(within(row('Bluetooth name')).getByText('Needs companion firmware 1.19 or later')).toBeTruthy();
    expect(within(row('Buzzer')).queryByRole('switch')).toBeNull();
    expect(within(row('Timezone')).getByText(/Whole hours on this firmware/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Timezone offset, hours'), { target: { value: '5.5' } });
    expect(within(row('Timezone')).getByText(/fractional offsets need firmware 1.19/)).toBeTruthy();
    expect(within(row('Timezone')).getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
  });

  it('saves one field and shows the re-read', async () => {
    api.getCompanionSettings.mockResolvedValue(V119);
    api.putCompanionSetting.mockResolvedValue({
      ok: true,
      settings: { ...V119, bleName: { state: 'ok', value: 'Field Unit' } },
      rebootRequired: true,
    });
    renderWithClient(<CompanionCard />);
    const input = await screen.findByLabelText('Bluetooth name');

    fireEvent.change(input, { target: { value: 'Field Unit' } });
    fireEvent.click(within(row('Bluetooth name')).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(api.putCompanionSetting).toHaveBeenCalledWith(expect.anything(), { bleName: 'Field Unit' }));
    expect(await screen.findByText(/advertises the new name after it reboots/)).toBeTruthy();
  });

  it('holds Read again while a save runs, so an older read cannot land after it', async () => {
    api.getCompanionSettings.mockResolvedValue(V119);
    let finish: (v: unknown) => void = () => {};
    api.putCompanionSetting.mockReturnValue(new Promise((r) => (finish = r)));
    renderWithClient(<CompanionCard />);
    const input = await screen.findByLabelText('Bluetooth name');
    const reread = screen.getByRole('button', { name: 'Read again from the radio' });
    await waitFor(() => expect(reread).toHaveProperty('disabled', false));

    fireEvent.change(input, { target: { value: 'Field Unit' } });
    fireEvent.click(within(row('Bluetooth name')).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(reread).toHaveProperty('disabled', true));
    finish({ ok: true, settings: V119 });
    await waitFor(() => expect(reread).toHaveProperty('disabled', false));
  });

  it('refuses a bad BLE name before sending', async () => {
    api.getCompanionSettings.mockResolvedValue(V119);
    renderWithClient(<CompanionCard />);
    const input = await screen.findByLabelText('Bluetooth name');

    fireEvent.change(input, { target: { value: 'a:b' } });

    expect(within(row('Bluetooth name')).getByText(/must not contain :/)).toBeTruthy();
    expect(within(row('Bluetooth name')).getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true);
  });

  it('shows a refused write under its row and re-reads', async () => {
    api.getCompanionSettings.mockResolvedValue(V119);
    api.putCompanionSetting.mockRejectedValue(new ApiError('Error: unsupported', 422, 'cli_refused'));
    renderWithClient(<CompanionCard />);

    fireEvent.click(await screen.findByRole('switch', { name: 'Buzzer' }));

    expect(await within(row('Buzzer')).findByRole('alert')).toHaveProperty('textContent', 'Error: unsupported');
    await waitFor(() => expect(api.getCompanionSettings).toHaveBeenCalledTimes(2));
  });

  it('says so when the read fails', async () => {
    api.getCompanionSettings.mockRejectedValue(new ApiError('no radio attached', 503, 'transport'));
    renderWithClient(<CompanionCard />);
    expect(await screen.findByText(/Couldn't read the radio's settings: no radio attached/)).toBeTruthy();
  });

  it('a row the read failed on says so', async () => {
    api.getCompanionSettings.mockResolvedValue({ ...V119, buzzer: { state: 'error', message: 'timed out' } });
    renderWithClient(<CompanionCard />);
    expect(await screen.findByText("Couldn't read: timed out")).toBeTruthy();
    expect(within(row('Buzzer')).queryByRole('switch')).toBeNull();
  });
});
