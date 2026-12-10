import type { ITransport } from './types';

interface TransportSink {
  setTransport(t: ITransport): void;
}

/**
 * Choose and install the startup transport from the environment. When
 * CORESENSE_FAKE_TRANSPORT names a replay fixture, install the env-gated
 * FileReplayTransport; otherwise install the SwitchingTransport, which routes
 * each connect to BLE or to a WiFi radio over TCP by its device id. The
 * transport is installed but NOT connected here — the caller triggers
 * connect() after the bus subscribers are wired, so the replayed
 * transportState/packets have listeners. Modules load via dynamic import so
 * an unused path's native deps (noble for BLE) never load: BLE is built on
 * its first scan or connect.
 */
export async function installStartupTransport(env: NodeJS.ProcessEnv, manager: TransportSink): Promise<ITransport> {
  const fixture = env.CORESENSE_FAKE_TRANSPORT;
  if (fixture) {
    const { FileReplayTransport } = await import('./replay');
    const transport = new FileReplayTransport(fixture);
    manager.setTransport(transport);
    return transport;
  }
  const [{ SwitchingTransport }, { TcpTransport }] = await Promise.all([import('./switching'), import('./tcp')]);
  const transport = new SwitchingTransport({
    ble: async () => new (await import('./ble')).BleTransport(),
    tcp: () => new TcpTransport(),
  });
  manager.setTransport(transport);
  return transport;
}
