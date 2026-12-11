import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// GPS controls on a radio that has no GPS module (deviceCapabilities.gps ===
// false), the radio-settings poll claim the controls take while shown, and the
// GPS receiver block (the 1.19 companion CLI) in the Location card.

const { api } = vi.hoisted(() => ({
  api: {
    putDeviceIdentity: vi.fn(async () => ({ ok: true })),
    putGpsConfig: vi.fn(async () => ({ ok: true })),
    getGpsReceiver: vi.fn(),
    getGpsDiag: vi.fn(async () => ({ text: 'req:1 nmea:ok' })),
    setGpsPeriod: vi.fn(async () => ({ ok: true })),
    setGpsFirstFixTimeout: vi.fn(async () => ({ ok: true })),
    gpsOnce: vi.fn(async () => ({ state: 'waking gps' })),
    gpsSync: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock('maplibre-gl', () => ({ Marker: class {} }));
vi.mock('../../../src/renderer/components/map/MapCanvas', () => ({ MapCanvas: () => null }));
vi.mock('../../../src/renderer/lib/api', async (orig) => ({
  ...(await orig<typeof import('../../../src/renderer/lib/api')>()),
  api,
}));
vi.mock('../../../src/renderer/lib/notify', () => import('../../support/notifyMock'));

import { QuickActions } from '../../../src/renderer/features/quick-actions/QuickActions';
import { ApiError } from '../../../src/renderer/lib/api';
import {
  attachRadioSettingsWatchSender,
  resetRadioSettingsWatchForTests,
} from '../../../src/renderer/lib/radioSettingsWatch';
import { useStore } from '../../../src/renderer/lib/store';
import { LocationCard } from '../../../src/renderer/panels/my-node/cards/LocationCard';
import { PositionSection } from '../../../src/renderer/panels/settings/radio/Position';
import { OwnerCardPopover } from '../../../src/renderer/shell/leftnav/OwnerCardPopover';
import type { GpsReceiverSnapshot } from '../../../src/shared/api/contract';
import {
  DEFAULT_DEVICE_CAPABILITIES,
  DEFAULT_DEVICE_INFO,
  GPS_UNAVAILABLE_REASON,
  type WsClientMessage,
} from '../../../src/shared/types';
import { notify, resetNotifyMock } from '../../support/notifyMock';
import { renderWithClient } from '../../support/renderWithClient';
import { seedRadio } from '../my-radio/helpers';

const SNAPSHOT: GpsReceiverSnapshot = {
  status: { enabled: true, activity: 'active', satellites: 7, lastFixAgeSec: 0, periodSec: 300 },
  fix: { current: true, latitude: 30.267153, longitude: -97.743057, satellites: 7 },
  firstFixTimeoutSec: 120,
  fixStats: { lastTtffSec: 45, maxTtffSec: 120, consecutiveFixes: 3, consecutiveMisses: 0 },
  readAt: 1,
};

function seed({ gps, verCode = 14, gpsOn = false }: { gps?: boolean; verCode?: number; gpsOn?: boolean } = {}) {
  seedRadio();
  useStore.setState((s) => ({
    mapManifest: { missing: true } as never,
    deviceCapabilities: gps === undefined ? { ...DEFAULT_DEVICE_CAPABILITIES } : { ...DEFAULT_DEVICE_CAPABILITIES, gps },
    deviceInfo: { ...DEFAULT_DEVICE_INFO, firmwareVerCode: verCode },
    gpsConfig: { ...s.gpsConfig, enabled: gpsOn },
  }));
}

/** What this window has told main about the radio-settings poll. */
function watchMessages() {
  const sent: boolean[] = [];
  attachRadioSettingsWatchSender((msg: WsClientMessage) => sent.push(msg.payload.watching));
  return sent;
}

beforeEach(() => {
  resetNotifyMock();
  resetRadioSettingsWatchForTests();
  for (const fn of Object.values(api)) fn.mockClear();
  api.getGpsReceiver.mockResolvedValue(SNAPSHOT);
});

afterEach(() => {
  useStore.getState().setLocationDirty(false);
  resetRadioSettingsWatchForTests();
});

describe('GPS controls on a radio without a GPS module', () => {
  it('the Location card disables its GPS switch, says why, and reads nothing from the receiver', () => {
    seed({ gps: false, gpsOn: true });
    renderWithClient(<LocationCard />);

    const sw = screen.getByRole('switch', { name: 'GPS' });
    expect(sw).toHaveProperty('disabled', true);
    expect(sw.closest('[title]')?.getAttribute('title')).toBe(GPS_UNAVAILABLE_REASON);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(new RegExp(GPS_UNAVAILABLE_REASON.slice(0, 30)))).toBeTruthy();
    // Without a module, the pin stays editable: the radio can't be setting it.
    expect((screen.getByLabelText('Latitude') as HTMLInputElement).disabled).toBe(false);
    expect(screen.queryByTestId('gps-receiver')).toBeNull();
    expect(api.getGpsReceiver).not.toHaveBeenCalled();
  });

  it('the GPS quick action is disabled with the reason as its tooltip and never fires', async () => {
    seed({ gps: false });
    renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} />);

    const button = screen.getByRole('button', { name: 'Toggle GPS' });
    expect(button).toHaveProperty('disabled', true);
    fireEvent.pointerMove(button.parentElement as HTMLElement, { pointerType: 'mouse' });
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe(GPS_UNAVAILABLE_REASON));
    fireEvent.click(button);
    expect(api.putGpsConfig).not.toHaveBeenCalled();
  });

  it('Settings → Position disables the toggle and interval and explains', () => {
    seed({ gps: false });
    renderWithClient(<PositionSection />);

    expect(screen.getByText(GPS_UNAVAILABLE_REASON)).toBeTruthy();
    expect(screen.getByRole('checkbox')).toHaveProperty('disabled', true);
    expect(screen.getByRole('spinbutton')).toHaveProperty('disabled', true);
  });

  it('the owner popover says there is no GPS module', () => {
    seed({ gps: false, gpsOn: true });
    render(<OwnerCardPopover />);
    expect(screen.getByText('no GPS module')).toBeTruthy();
  });

  it('an unknown capability still allows the controls', () => {
    seed({ gps: undefined });
    renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} />);
    expect(screen.getByRole('button', { name: 'Toggle GPS' })).toHaveProperty('disabled', false);
  });
});

describe('radio-settings poll claim', () => {
  it('a shown GPS control claims the poll and lets it go when it unmounts', () => {
    seed();
    const sent = watchMessages();

    const view = renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} />);
    const whileShown = [...sent];
    view.unmount();

    expect(whileShown).toEqual([true]);
    expect(sent).toEqual([true, false]);
  });

  it('several GPS controls make one claim', () => {
    seed();
    const sent = watchMessages();

    const a = renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} />);
    const b = renderWithClient(<PositionSection />);
    a.unmount();
    const afterOne = [...sent];
    b.unmount();

    expect(afterOne).toEqual([true]);
    expect(sent).toEqual([true, false]);
  });

  it('nothing is claimed for a bar without the GPS action, a hidden bar, or a radio without GPS', () => {
    seed();
    const sent = watchMessages();

    renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['flood']} />);
    renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} shown={false} />);
    expect(sent).toEqual([]);

    seed({ gps: false });
    renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['gps']} />);
    expect(sent).toEqual([]);
  });

  it('a hidden page lets the claim go and a visible one takes it back', () => {
    seed();
    const sent = watchMessages();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    renderWithClient(<PositionSection />);

    visibility.mockReturnValue('hidden');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockReturnValue('visible');
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockRestore();

    expect(sent).toEqual([true, false, true]);
  });

  it('claims only while the control is scrolled into view', () => {
    const observers: Array<{ cb: IntersectionObserverCallback; el: Element | null }> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private rec: { cb: IntersectionObserverCallback; el: Element | null };
        constructor(cb: IntersectionObserverCallback) {
          this.rec = { cb, el: null };
          observers.push(this.rec);
        }
        observe(el: Element) {
          this.rec.el = el;
        }
        disconnect() {}
      },
    );
    const scroll = (isIntersecting: boolean) =>
      act(() => {
        for (const o of observers) o.cb([{ isIntersecting, target: o.el } as IntersectionObserverEntry], {} as never);
      });
    try {
      seed();
      const sent = watchMessages();
      renderWithClient(<PositionSection />);
      const beforeInView = [...sent];

      scroll(true);
      scroll(false);

      expect(beforeInView).toEqual([]);
      expect(sent).toEqual([true, false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the quick-action bar claims only while the GPS button itself is in view', () => {
    const observed = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private cb: IntersectionObserverCallback) {}
        observe(el: Element) {
          observed.set(el, this.cb);
        }
        disconnect() {}
      },
    );
    const scroll = (el: Element, isIntersecting: boolean) =>
      act(() => observed.get(el)?.([{ isIntersecting, target: el } as IntersectionObserverEntry], {} as never));
    try {
      seed();
      const sent = watchMessages();
      renderWithClient(<QuickActions owner={useStore.getState().owner} idsOverride={['flood', 'gps']} />);
      const flood = screen.getByRole('button', { name: 'Flood advert' });
      const gps = screen.getByRole('button', { name: 'Toggle GPS' });
      scroll(flood, true);
      const floodOnly = [...sent];
      scroll(gps, true);
      scroll(gps, false);

      expect(floodOnly).toEqual([]);
      expect(sent).toEqual([true, false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a reconnected socket is told about a standing claim', () => {
    seed();
    const first = watchMessages();
    renderWithClient(<PositionSection />);

    const second = watchMessages();

    expect(first).toEqual([true]);
    expect(second).toEqual([true]);
  });
});

describe('GPS receiver block', () => {
  it('shows state, fix, period, first-fix timeout and time-to-fix stats', async () => {
    seed();
    renderWithClient(<LocationCard />);

    await screen.findByTestId('gps-receiver');
    expect(screen.getByText('On · active · every 5 m')).toBeTruthy();
    expect(screen.getByText('30.267153, -97.743057')).toBeTruthy();
    expect(screen.getByText('Current · 7 sats')).toBeTruthy();
    expect(screen.getByText('last 45 s, max 2 m · 3 ok · 0 missed')).toBeTruthy();
    expect((screen.getAllByRole('spinbutton') as HTMLInputElement[]).map((i) => i.value)).toEqual(['300', '120']);
  });

  it('says firmware before 1.19 has no receiver details', async () => {
    seed();
    api.getGpsReceiver.mockRejectedValue(new ApiError('no gps commands', 501, 'gps_cli_unsupported'));
    renderWithClient(<LocationCard />);

    expect(await screen.findByText(/need companion firmware 1.19/)).toBeTruthy();
  });

  it('does not ask a radio whose firmware has no CLI at all', () => {
    seed({ verCode: 13 });
    renderWithClient(<LocationCard />);

    expect(screen.getByText(/need companion firmware 1.19/)).toBeTruthy();
    expect(api.getGpsReceiver).not.toHaveBeenCalled();
  });

  it('shows a failed read with Retry', async () => {
    seed();
    api.getGpsReceiver.mockRejectedValueOnce(new ApiError('timed out', 503, null));
    renderWithClient(<LocationCard />);

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await screen.findByTestId('gps-receiver');
  });

  it('"Get a fix now" starts an acquisition, reports the firmware state and reads again', async () => {
    seed();
    renderWithClient(<LocationCard />);
    await screen.findByTestId('gps-receiver');

    fireEvent.click(screen.getByRole('button', { name: 'Get a fix now' }));

    await waitFor(() => expect(notify.success).toHaveBeenCalledWith('GPS: waking gps'));
    expect(api.gpsOnce).toHaveBeenCalledOnce();
    await waitFor(() => expect(api.getGpsReceiver).toHaveBeenCalledTimes(2));
  });

  it('sets the update period from its field', async () => {
    seed();
    renderWithClient(<LocationCard />);
    await screen.findByTestId('gps-receiver');

    const [period] = screen.getAllByRole('spinbutton');
    fireEvent.change(period, { target: { value: '600' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Set' })[0]);

    await waitFor(() => expect(api.setGpsPeriod).toHaveBeenCalledWith(expect.anything(), 600));
  });

  it('a refused action toasts the firmware reply', async () => {
    seed();
    const refused = new ApiError('gps hw switch off', 422, 'gps_cli_refused');
    api.gpsOnce.mockRejectedValueOnce(refused);
    renderWithClient(<LocationCard />);
    await screen.findByTestId('gps-receiver');

    fireEvent.click(screen.getByRole('button', { name: 'Get a fix now' }));

    await waitFor(() => expect(notify.failure).toHaveBeenCalledWith('Get a fix', refused));
  });

  it('shows diagnostics on request', async () => {
    seed();
    renderWithClient(<LocationCard />);
    await screen.findByTestId('gps-receiver');

    fireEvent.click(screen.getByRole('button', { name: 'Show diagnostics' }));

    expect(await screen.findByText('req:1 nmea:ok')).toBeTruthy();
  });
});
