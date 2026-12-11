import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Issue #64: owner-card quick-action buttons showed no hover tooltip unless
// they were a lit toggle. Chromium's native `title` tooltip was unreliable on
// the unlit buttons, so every button now shows its label through the app's
// Radix tooltip instead. These tests hover the button and expect that tooltip.

vi.mock('../../src/renderer/lib/notify', () => import('../support/notifyMock'));

import { QuickActions } from '../../src/renderer/features/quick-actions/QuickActions';
import { useStore } from '../../src/renderer/lib/store';
import { DEFAULT_DEVICE_CAPABILITIES, GPS_UNAVAILABLE_REASON } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';
import { seedRadio } from './my-radio/helpers';

const hover = (el: Element) => fireEvent.pointerMove(el, { pointerType: 'mouse' });
const tooltip = () => screen.queryByRole('tooltip');

function render(ids: Parameters<typeof QuickActions>[0]['idsOverride']) {
  return renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={ids} />);
}

beforeEach(() => {
  seedRadio();
  useStore.setState((s) => ({
    deviceCapabilities: { ...DEFAULT_DEVICE_CAPABILITIES, gps: true },
    gpsConfig: { ...s.gpsConfig, enabled: false },
  }));
});

describe('quick-action hover tooltips (#64)', () => {
  it('hovering an unlit primary button shows its label', async () => {
    render(['flood']);
    const button = screen.getByRole('button', { name: 'Flood advert' });
    expect(tooltip()).toBeNull();

    hover(button);
    await waitFor(() => expect(tooltip()?.textContent).toBe('Flood advert'));
  });

  it('hovering an unlit icon-only secondary button shows its label', async () => {
    render(['flood', 'gps', 'disconnect']);
    hover(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(tooltip()?.textContent).toBe('Disconnect'));
  });

  it('an unlit toggle shows its label too', async () => {
    render(['flood', 'gps']);
    hover(screen.getByRole('button', { name: 'Toggle GPS' }));
    await waitFor(() => expect(tooltip()?.textContent).toBe('Toggle GPS'));
  });

  it('the confirm variant (Reboot) shows its label on hover and still opens its popover on click', async () => {
    render(['flood', 'reboot']);
    const button = screen.getByRole('button', { name: 'Reboot radio' });
    hover(button);
    await waitFor(() => expect(tooltip()?.textContent).toBe('Reboot radio'));

    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy());
  });

  it('a disabled button shows why on hover, and keeps its aria-label', async () => {
    useStore.setState({ deviceCapabilities: { ...DEFAULT_DEVICE_CAPABILITIES, gps: false } });
    render(['flood', 'gps']);
    const button = screen.getByRole('button', { name: 'Toggle GPS' });
    expect(button).toHaveProperty('disabled', true);

    // Disabled buttons get no pointer events; the hover lands on the wrapper.
    hover(button.parentElement as HTMLElement);
    await waitFor(() => expect(tooltip()?.textContent).toBe(GPS_UNAVAILABLE_REASON));
  });

  it('the configure gear shows its label on hover', async () => {
    render(['flood']);
    hover(screen.getByRole('button', { name: 'Configure quick actions' }));
    await waitFor(() => expect(tooltip()?.textContent).toBe('Configure quick actions'));
  });
});
