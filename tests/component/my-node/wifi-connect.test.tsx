import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The Radio connection card's WiFi·TCP tab: dialing a WiFi radio by address,
// picking one mDNS found, and remembering the address.

const { api } = vi.hoisted(() => ({
  api: { discoverWifiRadios: vi.fn() },
}));
vi.mock('../../../src/renderer/lib/api', async (orig) => ({
  ...(await orig<typeof import('../../../src/renderer/lib/api')>()),
  api,
}));
vi.mock('../../../src/renderer/lib/notify', () => import('../../support/notifyMock'));

import { useRememberLastDevice } from '../../../src/renderer/features/connection/ConnectionParts';
import { loadLastDevice, saveLastDevice } from '../../../src/renderer/lib/lastDevice';
import { RadioConnectionCard } from '../../../src/renderer/panels/my-node/cards/RadioConnectionCard';
import type { Owner, TransportState } from '../../../src/shared/types';
import { notify, resetNotifyMock } from '../../support/notifyMock';
import { renderHookWithClient, renderWithClient } from '../../support/renderWithClient';

function renderCard(state: TransportState = 'idle', busy = false) {
  const onConnect = vi.fn();
  const onScan = vi.fn();
  renderWithClient(<RadioConnectionCard state={state} devices={[]} busy={busy} onScan={onScan} onConnect={onConnect} />);
  return { onConnect, onScan };
}

const wifiTab = () => screen.getByRole('tab', { name: /WiFi·TCP/ });
const address = () => screen.getByLabelText('Radio address') as HTMLInputElement;

describe('Radio connection card, WiFi·TCP tab', () => {
  beforeEach(() => {
    localStorage.clear();
    resetNotifyMock();
    api.discoverWifiRadios.mockReset();
  });
  afterEach(() => {
    localStorage.clear();
  });

  it('opens on BLE, and the WiFi tab swaps the BLE scan for an address field', () => {
    renderCard();
    expect(screen.getByText('Scan for radios')).toBeTruthy();
    expect(screen.queryByLabelText('Radio address')).toBeNull();

    fireEvent.click(wifiTab());

    expect(wifiTab().getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByText('Scan for radios')).toBeNull();
    expect(address().value).toBe('');
  });

  it('connects to the address typed, with the default port when none is given', () => {
    const { onConnect } = renderCard();
    fireEvent.click(wifiTab());

    fireEvent.change(address(), { target: { value: ' 192.168.1.50 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    fireEvent.change(address(), { target: { value: 'radio.lan:4403' } });
    fireEvent.submit(address());

    expect(onConnect.mock.calls).toEqual([['tcp:192.168.1.50:5000'], ['tcp:radio.lan:4403']]);
  });

  it('says what is wrong with an address it cannot dial, and clears it on the next edit', () => {
    const { onConnect } = renderCard();
    fireEvent.click(wifiTab());

    fireEvent.change(address(), { target: { value: 'http://radio:5000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(onConnect).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/host or IP/);
    expect(address().getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(address(), { target: { value: 'radio' } });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cannot connect while a connection is in progress', () => {
    renderCard('connecting');
    fireEvent.click(wifiTab());
    fireEvent.change(address(), { target: { value: '10.0.0.7' } });
    expect((screen.getByRole('button', { name: 'Connect' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('lists the radios found on the network and connects to the one picked', async () => {
    api.discoverWifiRadios.mockResolvedValueOnce({
      radios: [
        { id: 'tcp:192.168.1.50:5000', name: 'Base Camp', host: '192.168.1.50', port: 5000, firmwareVersion: 'v1.19.0' },
      ],
    });
    const { onConnect } = renderCard();
    fireEvent.click(wifiTab());

    fireEvent.click(screen.getByRole('button', { name: 'Find on network' }));

    const list = await screen.findByRole('list', { name: 'WiFi radios found' });
    expect(within(list).getByText('Base Camp')).toBeTruthy();
    expect(within(list).getByText('192.168.1.50:5000 · v1.19.0')).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: 'Connect to Base Camp' }));
    expect(onConnect).toHaveBeenCalledWith('tcp:192.168.1.50:5000');
  });

  it('says so when no radio answers, and points at typing the address', async () => {
    api.discoverWifiRadios.mockResolvedValueOnce({ radios: [] });
    renderCard();
    fireEvent.click(wifiTab());

    fireEvent.click(screen.getByRole('button', { name: 'Find on network' }));

    expect(await screen.findByText(/No WiFi radios answered/)).toBeTruthy();
  });

  it('reports a failed search', async () => {
    api.discoverWifiRadios.mockRejectedValueOnce(new Error('multicast blocked'));
    renderCard();
    fireEvent.click(wifiTab());

    fireEvent.click(screen.getByRole('button', { name: 'Find on network' }));

    await waitFor(() => expect(notify.failure).toHaveBeenCalledWith('Find WiFi radios', expect.any(Error)));
    expect((screen.getByRole('button', { name: 'Find on network' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens on the WiFi tab, address filled in, when the remembered radio is a WiFi one', () => {
    saveLastDevice({ id: 'tcp:[fe80::1]:4403', name: 'Attic' });
    const { onConnect } = renderCard();

    expect(wifiTab().getAttribute('aria-selected')).toBe('true');
    expect(address().value).toBe('[fe80::1]:4403');
    expect(screen.getByText('Attic')).toBeTruthy();
    // The Remembered row reconnects in one click, as for BLE.
    fireEvent.click(screen.getAllByRole('button', { name: 'Connect' })[0]);
    expect(onConnect).toHaveBeenCalledWith('tcp:[fe80::1]:4403');
  });

  it('keeps the last WiFi address after a BLE radio becomes the remembered one', () => {
    saveLastDevice({ id: 'tcp:10.0.0.7:5000', name: 'Attic' });
    saveLastDevice({ id: 'a4c138f0e1d2', name: 'Pocket' });
    renderCard();

    expect(wifiTab().getAttribute('aria-selected')).toBe('false');
    fireEvent.click(wifiTab());
    expect(address().value).toBe('10.0.0.7:5000');
  });

  const owner = (name: string): Owner => ({ name, publicKeyHex: `${name}-key`, publicKeyShort: name });

  /** Drive the hook through a sequence of (state, device, owner) renders. */
  function rememberHook(initial: { state: TransportState; id: string | undefined; owner: Owner | null }) {
    let props = initial;
    const view = renderHookWithClient(() => useRememberLastDevice(props.state, props.id, [], props.owner));
    return (next: Partial<typeof initial>) => {
      props = { ...props, ...next };
      view.rerender();
    };
  }

  it('remembers a WiFi radio once it is connected, under the node name it reports', () => {
    const update = rememberHook({ state: 'connecting', id: 'tcp:10.0.0.7:5000', owner: null });
    update({ state: 'connected' });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: null });

    update({ owner: owner('Attic') });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: 'Attic' });
  });

  it('never names a WiFi radio after the radio the app was on before it', () => {
    const update = rememberHook({ state: 'connected', id: 'a4c138f0e1d2', owner: owner('Pocket') });
    saveLastDevice({ id: 'a4c138f0e1d2', name: 'Pocket' });

    // Switch: the store still holds Pocket's owner while the WiFi radio dials.
    update({ state: 'connecting', id: 'tcp:10.0.0.7:5000' });
    update({ state: 'connected' });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: null });
    // …and the link drops before the radio identifies itself.
    update({ state: 'idle' });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: null });
  });

  it('keeps a reconnected WiFi radio’s remembered name until its node name arrives', () => {
    saveLastDevice({ id: 'tcp:10.0.0.7:5000', name: 'Attic' });
    rememberHook({ state: 'connected', id: 'tcp:10.0.0.7:5000', owner: null });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: 'Attic' });
  });

  it('credits the owner already loaded to the live link when My Node opens', () => {
    rememberHook({ state: 'connected', id: 'tcp:10.0.0.7:5000', owner: owner('Attic') });
    expect(loadLastDevice()).toEqual({ id: 'tcp:10.0.0.7:5000', name: 'Attic' });
  });
});
