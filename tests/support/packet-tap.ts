import { Protocol } from '@andyshinn/meshcore-ts';
import { emit } from '../../src/main/events/bus';
import { toRawPacket } from '../../src/main/transport/rawPacket';

interface FrameSource {
  onData(cb: (chunk: Uint8Array) => void): void;
}

/** Put a mock radio's transport on coresense's packet bus, the way
 *  BleTransport.onData does for a real radio (src/main/transport/ble.ts): every
 *  frame the radio sends is parsed, stamped with the receive time and emitted
 *  as a `packet` BEFORE the session sees it. The Packet Log's store and live
 *  broadcast hang off that bus (src/main/server.ts `onPacket`), so a suite that
 *  wants them also boots the server (`bootTestServer`).
 *
 *  Call it before `connectApp`: the transport keeps a single onData callback,
 *  and the tap wraps whichever one the session registers. Returns the same
 *  transport, so faults and reconnect() keep working. */
export function tapPacketBus<T extends FrameSource>(transport: T): T {
  const register = transport.onData.bind(transport);
  transport.onData = (cb) =>
    register((chunk) => {
      const frame = Buffer.from(chunk);
      const parsed = Protocol.parseCompanionFrame(frame);
      // Like BLE, a frame that does not parse reaches neither the log nor the session.
      if (!parsed) return;
      emit.packet(toRawPacket(frame, parsed, { timestamp: Date.now(), transportType: 'ble' }));
      cb(Uint8Array.from(frame));
    });
  return transport;
}
