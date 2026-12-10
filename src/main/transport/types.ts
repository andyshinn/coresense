import type { Ports } from '@andyshinn/meshcore-ts';

/** How the radio is attached: Bluetooth LE, or TCP to a WiFi companion. */
export type TransportKind = 'ble' | 'tcp';

export interface ITransport {
  readonly type: TransportKind;
  // The lib Transport the MeshCoreSession consumes. Every transport exposes the
  // lib Transport the session is built over.
  readonly libTransport: Ports.Transport;
  connect(deviceId: string): Promise<void>;
  disconnect(): Promise<void>;
  scan?(): Promise<void>;
  stopScan?(): Promise<void>;
  sendBytes(bytes: Buffer): Promise<void>;
  // Optional teardown invoked at app shutdown. Distinct from disconnect()
  // because it may release native resources that can't be re-initialized.
  shutdown?(): Promise<void>;
}
