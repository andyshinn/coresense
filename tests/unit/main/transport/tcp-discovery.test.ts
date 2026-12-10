import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type DiscoveredService,
  discoverWifiRadios,
  type ServiceBrowser,
  toWifiRadio,
} from '../../../../src/main/transport/tcpDiscovery';

function fakeBrowser(services: DiscoveredService[]) {
  let up: ((s: DiscoveredService) => void) | null = null;
  let error: ((err: Error) => void) | null = null;
  const stop = vi.fn();
  const browser: ServiceBrowser = {
    onUp: (cb) => {
      up = cb;
    },
    onError: (cb) => {
      error = cb;
    },
    stop,
  };
  return {
    browse: () => browser,
    stop,
    announce: () => {
      for (const s of services) up?.(s);
    },
    fail: (err: Error) => error?.(err),
  };
}

const RADIO: DiscoveredService = {
  name: 'MeshCore-a1b2c3',
  host: 'meshcore-a1b2c3.local',
  port: 5000,
  addresses: ['fe80::1', '192.168.1.50'],
  txt: { 'node-name': 'Base Camp', 'firmware-version': 'v1.19.0' },
};

describe('WiFi radio discovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('names a radio by its node name and dials its IPv4 address', () => {
    expect(toWifiRadio(RADIO)).toEqual({
      id: 'tcp:192.168.1.50:5000',
      name: 'Base Camp',
      host: '192.168.1.50',
      port: 5000,
      firmwareVersion: 'v1.19.0',
    });
  });

  it('falls back to the instance name and the .local host when the radio gives no TXT or IPv4', () => {
    expect(
      toWifiRadio({ name: 'MeshCore-ff', host: 'meshcore-ff.local.', port: 4403, addresses: ['fe80::2'], txt: {} }),
    ).toEqual({
      id: 'tcp:meshcore-ff.local:4403',
      name: 'MeshCore-ff',
      host: 'meshcore-ff.local',
      port: 4403,
      firmwareVersion: null,
    });
  });

  it('reads TXT values that arrive as bytes', () => {
    const radio = toWifiRadio({ ...RADIO, txt: { 'node-name': new TextEncoder().encode('Hilltop') } });
    expect(radio.name).toBe('Hilltop');
  });

  it('lists every radio that answered within the window, once each, by name, then stops browsing', async () => {
    vi.useFakeTimers();
    const other: DiscoveredService = { ...RADIO, addresses: ['192.168.1.51'], txt: { 'node-name': 'Attic' } };
    const fake = fakeBrowser([RADIO, other, RADIO]);
    const found = discoverWifiRadios({ windowMs: 2_000, browse: fake.browse });
    fake.announce();
    expect(fake.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);

    expect((await found).map((r) => [r.name, r.id])).toEqual([
      ['Attic', 'tcp:192.168.1.51:5000'],
      ['Base Camp', 'tcp:192.168.1.50:5000'],
    ]);
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it('fails, and stops browsing, when the multicast socket errors mid-window', async () => {
    vi.useFakeTimers();
    const fake = fakeBrowser([RADIO]);
    const found = discoverWifiRadios({ windowMs: 2_000, browse: fake.browse });
    const failed = expect(found).rejects.toThrow('bind EADDRINUSE 0.0.0.0:5353');
    fake.announce();
    fake.fail(Object.assign(new Error('bind EADDRINUSE 0.0.0.0:5353'), { code: 'EADDRINUSE' }));
    await failed;
    expect(fake.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers an empty list when nothing announces itself', async () => {
    vi.useFakeTimers();
    const fake = fakeBrowser([]);
    const found = discoverWifiRadios({ windowMs: 2_000, browse: fake.browse });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await found).toEqual([]);
  });
});
