import type { Models, Ports } from '@andyshinn/meshcore-ts';
import { isTcpDeviceId } from '../../shared/tcpTarget';
import { child } from '../log';
import type { ITransport, TransportKind } from './types';

const logger = child('transport');

export interface SwitchingTransportFactories {
  /** Built on first BLE use, so a WiFi-only session never loads noble. */
  ble: () => Promise<ITransport>;
  tcp: () => ITransport;
}

/** Which transport a device id names: `tcp:host:port` is a WiFi radio,
 *  anything else a BLE peripheral id. */
export function transportKindFor(deviceId: string): TransportKind {
  return isTcpDeviceId(deviceId) ? 'tcp' : 'ble';
}

/**
 * The one transport the app installs: it routes each connect to BLE or TCP by
 * the device id and keeps a single lib Transport in front of both, because
 * the SessionAdapter's MeshCoreSession is built once, over one Transport, for
 * the life of the process.
 *
 * One radio at a time: connecting to a radio of the other kind disconnects
 * the current one first (which also cancels its pending auto-reconnect), the
 * same as picking a second BLE radio replaces the first.
 */
export class SwitchingTransport implements ITransport {
  private readonly factories: SwitchingTransportFactories;
  private readonly built: Partial<Record<TransportKind, ITransport>> = {};
  private bleLoading: Promise<ITransport> | null = null;
  private active: ITransport | null = null;

  private dataCb: ((bytes: Uint8Array) => void) | null = null;
  private stateCb: ((s: Models.TransportState) => void) | null = null;

  readonly libTransport: Ports.Transport = {
    send: (bytes) => {
      if (!this.active) return Promise.reject(new Error('Not connected'));
      return this.active.libTransport.send(bytes);
    },
    onData: (cb) => {
      this.dataCb = cb;
    },
    onStateChange: (cb) => {
      this.stateCb = cb;
    },
    getState: () => this.active?.libTransport.getState() ?? 'idle',
  };

  constructor(factories: SwitchingTransportFactories) {
    this.factories = factories;
  }

  /** The kind of the radio last connected (or being connected), or 'ble' when
   *  none has been yet. */
  get type(): TransportKind {
    return this.active?.type ?? 'ble';
  }

  async connect(deviceId: string): Promise<void> {
    const next = await this.get(transportKindFor(deviceId));
    await this.activate(next);
    await next.connect(deviceId);
  }

  async disconnect(): Promise<void> {
    if (this.active) await this.active.disconnect();
  }

  async scan(): Promise<void> {
    const ble = await this.get('ble');
    if (this.active && this.active !== ble) {
      const state = this.active.libTransport.getState();
      if (state === 'connected' || state === 'connecting') {
        throw new Error('Connected to a WiFi radio — disconnect before scanning');
      }
    }
    await this.activate(ble);
    await ble.scan?.();
  }

  async stopScan(): Promise<void> {
    await this.built.ble?.stopScan?.();
  }

  async sendBytes(bytes: Buffer): Promise<void> {
    if (!this.active) throw new Error('Not connected');
    await this.active.sendBytes(bytes);
  }

  async shutdown(): Promise<void> {
    for (const t of Object.values(this.built)) {
      if (t.shutdown) await t.shutdown();
      else await t.disconnect();
    }
  }

  /** Make `next` the transport behind libTransport, disconnecting the other
   *  one first so its link (or its reconnect timer) can't outlive the switch. */
  private async activate(next: ITransport): Promise<void> {
    const prev = this.active;
    if (prev === next) return;
    if (prev) {
      logger.info(`switching transport ${prev.type} → ${next.type}`);
      // A scan window still open would close later with its own 'idle',
      // over the new radio's state; disconnect() cancels a connect or
      // reconnect still in progress.
      await prev.stopScan?.();
      await prev.disconnect();
    }
    this.active = next;
  }

  private async get(kind: TransportKind): Promise<ITransport> {
    const have = this.built[kind];
    if (have) return have;
    if (kind === 'tcp') return this.adopt('tcp', this.factories.tcp());
    this.bleLoading ??= this.factories.ble().then((t) => this.adopt('ble', t));
    return this.bleLoading;
  }

  /** Forward an inner transport's frames and states — only while it is the
   *  active one, so a transport we switched away from can't speak for the
   *  session. */
  private adopt(kind: TransportKind, t: ITransport): ITransport {
    this.built[kind] = t;
    t.libTransport.onData((bytes) => {
      if (this.active === t) this.dataCb?.(bytes);
    });
    t.libTransport.onStateChange((s) => {
      if (this.active === t) this.stateCb?.(s);
    });
    return t;
  }
}
