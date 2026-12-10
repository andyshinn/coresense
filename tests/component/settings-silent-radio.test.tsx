import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Settings › App › Behavior › "Reset a silent radio after": the minutes a
// connected BLE radio may leave a write unanswered before the link is reset.

const { api, notify } = vi.hoisted(() => ({
  api: { putAppSettings: vi.fn(async () => ({ ok: true })) },
  notify: { success: vi.fn(), info: vi.fn(), error: vi.fn(), failure: vi.fn() },
}));
vi.mock('../../src/renderer/lib/notify', () => ({ notify }));
vi.mock('../../src/renderer/lib/api', async (orig) => ({
  ...(await orig<typeof import('../../src/renderer/lib/api')>()),
  api,
}));

import { useStore } from '../../src/renderer/lib/store';
import { BehaviorSection } from '../../src/renderer/panels/settings/app';
import { type AppSettings, DEFAULT_APP_SETTINGS } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';

const sentThreshold = () =>
  ((api.putAppSettings.mock.calls.at(-1) as unknown[])[1] as AppSettings).connection.silentRadioResetMin;

/** The threshold's number input: the one in the row the label heads. */
function thresholdInput(): HTMLInputElement {
  const label = screen.getByText('Reset a silent radio after');
  let row: HTMLElement | null = label;
  while (row && !row.querySelector('input[type="number"]')) row = row.parentElement;
  const input = row?.querySelector('input[type="number"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('no threshold input');
  return input;
}

async function save() {
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });
}

beforeEach(() => {
  api.putAppSettings.mockClear();
  useStore.setState({ appSettings: { ...DEFAULT_APP_SETTINGS } });
});

describe('Settings › App › silent-radio threshold', () => {
  it('shows the default of 3 minutes with its bounds', () => {
    renderWithClient(<BehaviorSection />);
    const input = thresholdInput();

    expect(input.value).toBe('3');
    expect(input.min).toBe('2');
    expect(input.max).toBe('60');
    expect(screen.getAllByText('min').length).toBeGreaterThan(0);
  });

  it('shows a saved value, and saves a change with the rest of the section', async () => {
    useStore.setState({ appSettings: { ...DEFAULT_APP_SETTINGS, connection: { silentRadioResetMin: 7 } } });
    renderWithClient(<BehaviorSection />);
    const input = thresholdInput();
    expect(input.value).toBe('7');

    fireEvent.change(input, { target: { value: '15' } });
    expect(input.value).toBe('15');
    await save();

    expect(api.putAppSettings).toHaveBeenCalledTimes(1);
    expect(sentThreshold()).toBe(15);
  });

  // Typing "10" passes through "1": the draft keeps it, and only the save
  // clamps, so the second digit still lands.
  it('lets a value be typed through a digit below the minimum', () => {
    renderWithClient(<BehaviorSection />);
    const input = thresholdInput();

    fireEvent.change(input, { target: { value: '1' } });
    expect(input.value).toBe('1');
    fireEvent.change(input, { target: { value: '10' } });
    expect(input.value).toBe('10');
  });

  it.each([
    ['1', 2],
    ['90', 60],
  ])('clamps %p into range on save, and shows what was saved', async (typed, saved) => {
    renderWithClient(<BehaviorSection />);
    const input = thresholdInput();

    fireEvent.change(input, { target: { value: typed } });
    await save();

    expect(sentThreshold()).toBe(saved);
    expect(input.value).toBe(String(saved));
  });
});
