import { EventEmitter } from 'node:events';
import { errorMessage } from '../../shared/errors';
import type { BridgeStatus, RawPacket, TransportState } from '../../shared/types';
import { bus, emit } from '../events/bus';
import { child } from '../log';
import { transportManager } from '../transport/manager';
import { APP_OWNER, CLIENT_TURN_WAIT_MS, LinkBusyError, type NotedCommand, replyRouter } from '../transport/replyRouter';
import { withTimeout } from '../util/async';
import { BridgeDmMirror } from './dmMirror';
import { InboxRouter } from './drain';
import { BridgeMeshRequests } from './meshRequests';

const logger = child('bridge:hub');
const inboxLogger = child('bridge:inbox');

export type ClientKind = 'tcp';

export interface BridgeClient {
  id: string;
  kind: ClientKind;
  remoteAddr: string;
  remoteIp: string | null;
  send(payload: Buffer): void;
  close(reason?: string): void;
}

const SEND_QUEUE_MAX = 100;
// Defense in depth: even if a transport's sendBytes() promise hangs, this
// per-item cap keeps the worker moving so the queue can't fill behind it.
// Transports should have their own (tighter) write timeout; this is the
// backstop. Kept generously above the BLE write timeout (15s) so a healthy
// but slow write isn't pre-empted by the hub.
const SEND_ITEM_TIMEOUT_MS = 20_000;

interface QueuedSend {
  payload: Buffer;
  client: BridgeClient;
}

export class BridgeHub extends EventEmitter {
  private clients = new Set<BridgeClient>();
  private sendQueue: QueuedSend[] = [];
  private workerRunning = false;
  private radioConnected = false;
  private bindAddress = '';
  private lanAddress: string | null = null;
  private tcpPort: number | null = null;
  private mdnsServiceName: string | null = null;
  private portConflict: string | null = null;
  private readonly inboxRouter: InboxRouter;
  private readonly meshRequests = new BridgeMeshRequests({ warn: (msg) => logger.warn(msg) });
  private readonly dmMirror = new BridgeDmMirror({ debug: (msg) => logger.debug(msg) });
  private closed = false;

  constructor() {
    super();
    this.inboxRouter = new InboxRouter({
      forwardToDevice: (client, payload) => this.enqueueToDevice(client, payload),
      log: {
        trace: (msg) => inboxLogger.trace(msg),
        debug: (msg) => inboxLogger.debug(msg),
      },
    });
    bus.on('packet', this.onPacket);
    bus.on('transportState', this.onTransportState);
    bus.on('contacts', this.onContacts);
  }

  setListeners(opts: {
    bindAddress: string;
    lanAddress: string | null;
    tcpPort: number | null;
    mdnsServiceName: string | null;
    portConflict?: string | null;
  }): void {
    this.bindAddress = opts.bindAddress;
    this.lanAddress = opts.lanAddress;
    this.tcpPort = opts.tcpPort;
    this.mdnsServiceName = opts.mdnsServiceName;
    this.portConflict = opts.portConflict ?? null;
    this.emit('statusChanged');
  }

  setMdnsServiceName(name: string | null): void {
    this.mdnsServiceName = name;
    this.emit('statusChanged');
  }

  add(client: BridgeClient): void {
    this.clients.add(client);
    logger.debug(`client added ${client.kind} ${client.remoteAddr} id=${client.id} (total=${this.clients.size})`);
    this.inboxRouter.addClient(client);
    this.emit('statusChanged');
  }

  remove(client: BridgeClient): void {
    if (this.clients.delete(client)) {
      this.inboxRouter.removeClient(client);
      logger.debug(`client removed ${client.kind} ${client.remoteAddr} id=${client.id} (total=${this.clients.size})`);
      this.emit('statusChanged');
    }
  }

  handleClientFrame(client: BridgeClient, payload: Buffer): void {
    if (this.inboxRouter.handleClientFrame(client, payload) === 'handled') {
      return;
    }
    this.enqueueToDevice(client, payload);
  }

  private enqueueToDevice(client: BridgeClient, payload: Buffer): void {
    if (this.sendQueue.length >= SEND_QUEUE_MAX) {
      logger.warn(`send queue full; dropped ${payload.length}B from ${client.remoteAddr} (queue=${this.sendQueue.length})`);
      emit.error(`Bridge: send queue full; dropped ${payload.length} bytes from ${client.remoteAddr}`);
      return;
    }
    logger.trace(
      `queue ← ${client.kind} ${client.remoteAddr} ${payload.length}B cmd=0x${(payload[0] ?? 0).toString(16).padStart(2, '0')} (queue=${this.sendQueue.length + 1})`,
    );
    this.sendQueue.push({ payload, client });
    void this.runWorker();
  }

  getStatus(): BridgeStatus {
    return {
      tcpPort: this.tcpPort,
      bindAddress: this.bindAddress,
      lanAddress: this.lanAddress,
      tcpClients: this.clients.size,
      mdnsServiceName: this.mdnsServiceName,
      radioConnected: this.radioConnected,
      portConflict: this.portConflict,
    };
  }

  close(): void {
    this.closed = true;
    this.meshRequests.close();
    bus.off('packet', this.onPacket);
    bus.off('transportState', this.onTransportState);
    bus.off('contacts', this.onContacts);
    this.sendQueue = [];
    for (const c of this.clients) {
      try {
        c.close('bridge shutting down');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.removeAllListeners();
  }

  private onPacket = (p: RawPacket) => {
    const buf = Buffer.from(p.bytes);
    const code = buf[0] ?? 0;
    // Whose command this frame answers (null: a push, or nobody's). Routing
    // also keeps a client's reply away from coresense's session.
    let owner = replyRouter.route(p);
    if (owner === null) {
      // A mesh request's reply push belongs to whoever holds the lock for it.
      const pushOwner = this.meshRequests.pushOwner(buf);
      if (pushOwner !== null) {
        replyRouter.claim(p, pushOwner);
        owner = pushOwner;
      }
    }
    this.meshRequests.onFrame(buf);
    this.dmMirror.onFrame(buf);
    if (this.inboxRouter.handleDeviceFrame(code, buf) === 'consumed') {
      return;
    }
    // A reply goes to whoever asked: coresense's own are none of the clients'
    // business, and one client's would be taken by another as its own.
    if (owner === APP_OWNER) return;
    const targets = owner === null ? [...this.clients] : [...this.clients].filter((c) => c.id === owner);
    if (targets.length === 0) return;
    logger.trace(
      `radio → fanout ${buf.length}B kind=${p.kind} code=0x${code.toString(16).padStart(2, '0')} clients=${targets.length}`,
    );
    for (const client of targets) {
      try {
        client.send(buf);
      } catch (err) {
        logger.warn(`fanout to ${client.remoteAddr} failed: ${errorMessage(err)}`);
        emit.error(`Bridge: send to ${client.remoteAddr} failed: ${errorMessage(err)}`);
      }
    }
  };

  private onContacts = () => {
    this.dmMirror.onContacts();
  };

  private onTransportState = (state: TransportState) => {
    const next = state === 'connected';
    if (next !== this.radioConnected) {
      this.radioConnected = next;
      if (next) this.inboxRouter.reset();
      // A request the old link carried will never be answered.
      this.meshRequests.reset();
      this.emit('statusChanged');
    }
  };

  private async runWorker(): Promise<void> {
    if (this.workerRunning) return;
    this.workerRunning = true;
    try {
      while (this.sendQueue.length > 0) {
        const item = this.sendQueue.shift();
        if (!item) break;
        if (!this.clients.has(item.client)) continue;
        if (!transportManager.getTransport()) {
          this.dropNoRadio(item);
          continue;
        }
        // A mesh request waits its turn for the radio's one pending slot…
        const meshHold = await this.meshRequests.acquire(item.payload, item.client.id);
        // …and every command waits until nobody else is owed a reply, so its
        // own reply can't land among theirs. Checked again after the waits:
        // a client that hung up meanwhile gets nothing sent on its behalf.
        let write: { noted: NotedCommand | null; sending: Promise<void> } | null;
        try {
          write = await replyRouter.takeTurn(item.client.id, item.payload, Date.now() + CLIENT_TURN_WAIT_MS, () => {
            const transport = transportManager.getTransport();
            if (this.closed || !transport || !this.clients.has(item.client)) return null;
            const mirrorReply = this.dmMirror.onSend(item.payload);
            const noted = replyRouter.noteCommand(item.client.id, item.payload, (reply) => {
              meshHold?.onReply(reply);
              mirrorReply?.(reply);
            });
            meshHold?.writing();
            logger.trace(
              `→ radio ${item.payload.length}B from ${item.client.remoteAddr} cmd=0x${(item.payload[0] ?? 0).toString(16).padStart(2, '0')}`,
            );
            let sending: Promise<void>;
            try {
              sending = transport.sendBytes(item.payload);
            } catch (err) {
              sending = Promise.reject(err);
            }
            return { noted, sending };
          });
        } catch (err) {
          if (!(err instanceof LinkBusyError)) throw err;
          // Sending it now could put its reply among someone else's.
          meshHold?.release();
          logger.warn(`dropped ${item.payload.length}B from ${item.client.remoteAddr}: radio link stayed busy`);
          emit.error(`Bridge: dropped a command from ${item.client.remoteAddr} (radio busy)`);
          this.inboxRouter.commandDropped(item.client, item.payload);
          continue;
        }
        if (!write) {
          meshHold?.release();
          if (!this.closed && this.clients.has(item.client)) this.dropNoRadio(item);
          continue;
        }
        try {
          await withTimeout(write.sending, SEND_ITEM_TIMEOUT_MS, 'hub send-worker');
          replyRouter.written(write.noted);
        } catch (err) {
          replyRouter.forget(write.noted);
          meshHold?.release();
          logger.warn(`radio send failed for ${item.client.remoteAddr}: ${errorMessage(err)}`);
          emit.error(`Bridge: send to radio failed for ${item.client.remoteAddr}: ${errorMessage(err)}`);
        }
      }
    } finally {
      this.workerRunning = false;
    }
  }

  private dropNoRadio(item: QueuedSend): void {
    logger.warn(`no radio attached; dropped ${item.payload.length}B from ${item.client.remoteAddr}`);
    emit.error(`Bridge: dropped ${item.payload.length} bytes from ${item.client.remoteAddr} (no radio)`);
    this.inboxRouter.commandDropped(item.client, item.payload);
  }
}
