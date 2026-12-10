import { Buffer } from 'node:buffer';
import net from 'node:net';
import { type Models, type Ports, Transports } from '@andyshinn/meshcore-ts';
import { errorMessage } from '../../shared/errors';
import { formatHostPort, parseTcpDeviceId } from '../../shared/tcpTarget';
import { emit } from '../events/bus';
import { child } from '../log';
import { announceTransportState, tapInboundFrame } from './packetTap';
import type { ITransport } from './types';

const logger = child('transport:tcp');

const noop = (): void => {
  /* no-op */
};

// A WiFi radio on the LAN answers a SYN in milliseconds; a host that is off or
// unroutable never answers at all, so bound the dial rather than waiting for
// the OS's minutes-long SYN retry budget.
export const TCP_CONNECT_TIMEOUT_MS = 10_000;
// A socket write's callback fires once Node has handed the bytes to the
// kernel. It stays pending only while the kernel send buffer is full, which on
// a LAN link means the peer stopped reading (radio wedged, or gone without a
// FIN/RST). As on BLE, a stalled write is the cue the link is dead.
export const TCP_WRITE_TIMEOUT_MS = 15_000;
// OS keepalive probes, so a radio that loses power (no FIN, no RST) is noticed
// eventually even when we are not writing.
const KEEPALIVE_INITIAL_DELAY_MS = 10_000;
// Reconnect backoff, the same shape as BleTransport's: doubles per failure,
// capped, plus up to 1 s of jitter.
export const TCP_RECONNECT_BASE_DELAY_MS = 3_000;
export const TCP_RECONNECT_MAX_DELAY_MS = 60_000;

/** The node:net Socket members this transport touches — a real Socket, or a
 *  test double. */
export interface NodeSocketLike {
  write(bytes: Uint8Array, cb?: (err?: Error | null) => void): unknown;
  destroy(): unknown;
  readonly destroyed?: boolean;
  setNoDelay?(noDelay?: boolean): unknown;
  setKeepAlive?(enable?: boolean, initialDelay?: number): unknown;
  on(event: 'connect' | 'close', cb: () => void): unknown;
  on(event: 'data', cb: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
}

export interface TcpTransportDeps {
  /** Build and start dialing a socket. Default `net.createConnection`. */
  createSocket?: (host: string, port: number) => NodeSocketLike;
  /** Jitter source for the reconnect backoff. Default Math.random. */
  random?: () => number;
}

/**
 * A MeshCore companion radio served over TCP — the WiFi builds of the
 * companion firmware. The wire protocol is the serial one (`<`/`>` + uint16
 * LE length + frame); meshcore-ts's `Transports.Tcp` owns the dial, the
 * framing and the connect timeout, one instance per dial. This class adds what
 * coresense's transports share: the transportState bus events, the packet
 * tap, a bounded write, and BLE's reconnect-with-backoff when the link drops
 * on its own.
 *
 * Device ids are `tcp:<host>:<port>` (see shared/tcpTarget).
 */
export class TcpTransport implements ITransport {
  readonly type = 'tcp' as const;

  private readonly createSocket: (host: string, port: number) => NodeSocketLike;
  private readonly random: () => number;

  /** The lib transport of the current dial, or null when there is none. */
  private link: Transports.Tcp | null = null;
  private socket: NodeSocketLike | null = null;
  private deviceId: string | null = null;
  private userDisconnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  /** Write callbacks still pending, each with its stall timer. */
  private readonly pendingWrites = new Set<NodeJS.Timeout>();

  private state: Models.TransportState = 'idle';
  private dataCb: ((bytes: Uint8Array) => void) | null = null;
  private stateCb: ((s: Models.TransportState) => void) | null = null;

  /** Stable across dials: the session is built once, over this. */
  readonly libTransport: Ports.Transport = {
    send: (bytes) => this.sendBytes(Buffer.from(bytes)),
    onData: (cb) => {
      this.dataCb = cb;
    },
    onStateChange: (cb) => {
      this.stateCb = cb;
    },
    getState: () => this.state,
  };

  constructor(deps: TcpTransportDeps = {}) {
    this.createSocket = deps.createSocket ?? ((host, port) => net.createConnection({ host, port }));
    this.random = deps.random ?? Math.random;
  }

  async connect(deviceId: string): Promise<void> {
    const target = parseTcpDeviceId(deviceId);
    if (!target) throw new Error(`Not a WiFi radio address: ${deviceId}`);
    this.userDisconnected = false;
    this.clearReconnectTimer();
    // A second connect while a link is up (or dialing) replaces it.
    const replaced = this.link;
    if (replaced) {
      this.dropLink();
      void replaced.close().catch(noop);
      if (this.state !== 'idle') announceTransportState('idle', this.deviceId ?? undefined, this.setLibState);
    }
    this.deviceId = deviceId;
    const where = formatHostPort(target);
    logger.info(`connecting to ${where}`);
    emit.transportState('connecting', deviceId);

    const link = Transports.createTcp({
      host: target.host,
      port: target.port,
      connectTimeoutMs: TCP_CONNECT_TIMEOUT_MS,
      createSocket: (host, port) => this.openSocket(host, port),
    });
    this.link = link;
    link.onData((frame) => this.onFrame(link, frame));
    link.onStateChange((s) => this.onLinkState(link, s));
    try {
      await link.connect();
      // disconnect() (or another connect) landed while we were dialing.
      if (this.link !== link) throw new Error(`Connect to ${where} was cancelled`);
    } catch (err) {
      if (this.link === link) {
        this.link = null;
        this.socket = null;
      }
      void link.close().catch(noop);
      logger.warn(`connect to ${where} failed: ${errorMessage(err)}`);
      emit.transportState('idle');
      throw err;
    }
    this.reconnectAttempts = 0;
    logger.info(`connected ${where}`);
    announceTransportState('connected', deviceId, this.setLibState);
  }

  async disconnect(): Promise<void> {
    this.userDisconnected = true;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    const link = this.link;
    this.dropLink();
    if (link) await link.close().catch(noop);
    announceTransportState('idle', undefined, this.state !== 'idle' ? this.setLibState : null);
  }

  async shutdown(): Promise<void> {
    await this.disconnect();
  }

  async sendBytes(bytes: Buffer): Promise<void> {
    const link = this.link;
    if (!link || this.state !== 'connected') throw new Error('Not connected');
    logger.trace(
      `TCP_TX ${bytes.length}B cmd=0x${(bytes[0] ?? 0).toString(16).padStart(2, '0')} hex=${bytes.toString('hex')}`,
    );
    await link.send(Uint8Array.from(bytes));
  }

  /** Dial, with socket options set and writes bounded. Handed to the lib as
   *  its createSocket seam: it owns the socket's events, we own its writes. */
  private openSocket(host: string, port: number): NodeSocketLike {
    const socket = this.createSocket(host, port);
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, KEEPALIVE_INITIAL_DELAY_MS);
    this.socket = socket;
    return {
      write: (bytes) => this.boundedWrite(socket, bytes),
      destroy: () => socket.destroy(),
      get destroyed() {
        return socket.destroyed;
      },
      on: socket.on.bind(socket) as NodeSocketLike['on'],
    };
  }

  private boundedWrite(socket: NodeSocketLike, bytes: Uint8Array): void {
    const timer = setTimeout(() => {
      this.pendingWrites.delete(timer);
      if (this.socket !== socket) return;
      logger.warn(`TCP write stalled for ${TCP_WRITE_TIMEOUT_MS}ms; assuming the link is dead`);
      // The lib sees the socket close and reports 'idle'; onLinkState takes
      // it from there (drop + reconnect).
      socket.destroy();
    }, TCP_WRITE_TIMEOUT_MS);
    this.pendingWrites.add(timer);
    socket.write(bytes, () => {
      clearTimeout(timer);
      this.pendingWrites.delete(timer);
    });
  }

  private onFrame(link: Transports.Tcp, frame: Uint8Array): void {
    if (link !== this.link) return;
    const data = Buffer.from(frame);
    const parsed = tapInboundFrame(data, 'tcp');
    if (!parsed) {
      logger.trace(`TCP_RX ${data.length}B (unparsed) hex=${data.toString('hex')}`);
      return;
    }
    logger.trace(`TCP_RX ${data.length}B kind=${parsed.kind} hex=${data.toString('hex')}`);
    this.dataCb?.(Uint8Array.from(data));
  }

  /** The lib's view of the socket. Only a fall from 'connected' matters here:
   *  the dial's own outcomes are connect()'s to handle. */
  private onLinkState(link: Transports.Tcp, s: Models.TransportState): void {
    if (link !== this.link || this.state !== 'connected') return;
    if (s !== 'idle' && s !== 'error') return;
    const deviceId = this.deviceId;
    logger.warn(`link to ${deviceId} dropped (${s}) userInitiated=${this.userDisconnected}`);
    this.dropLink();
    void link.close().catch(noop);
    announceTransportState('idle', deviceId ?? undefined, this.setLibState);
    if (this.userDisconnected || !deviceId) return;
    this.scheduleReconnect(deviceId);
  }

  /** Forget the current link. The caller announces the state. */
  private dropLink(): void {
    this.link = null;
    this.socket = null;
    for (const timer of this.pendingWrites) clearTimeout(timer);
    this.pendingWrites.clear();
  }

  private readonly setLibState = (s: Models.TransportState): void => {
    this.state = s;
    this.stateCb?.(s);
  };

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(deviceId: string): void {
    this.clearReconnectTimer();
    const attempt = this.reconnectAttempts;
    const exp = Math.min(TCP_RECONNECT_BASE_DELAY_MS * 2 ** attempt, TCP_RECONNECT_MAX_DELAY_MS);
    const delay = exp + Math.floor(this.random() * 1000);
    this.reconnectAttempts = attempt + 1;
    logger.info(`reconnect to ${deviceId} scheduled in ${delay}ms (attempt ${attempt + 1})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.userDisconnected) return;
      this.connect(deviceId).catch((err) => {
        logger.warn(`reconnect to ${deviceId} failed: ${errorMessage(err)}`);
        emit.error(`Reconnect to ${deviceId} failed: ${errorMessage(err)}`);
        if (!this.userDisconnected) this.scheduleReconnect(deviceId);
      });
    }, delay);
  }
}
